/**
 * 方案版本链 store：版本 + 逐版条目 + 当前版本指针。
 *
 * 与 `store/planStates.ts` 的分工：
 * - `store/planStates.ts` 管**状态**（这一版走到哪一步、谁推的、什么时候）；
 * - 本模块管**版本**（这一台次的方案长了几版、每版量了什么、这次改了什么）。
 *
 * 两者落在同一个库文件里（`store/db.ts` 的路径解析是唯一真源），
 * 按 `(case_id, plan_version)` 互相咬合：方案板的版本列表能把状态和条目拼起来看。
 *
 * 四条硬纪律：
 *
 * 1. **版本号连续递增且不重复**：提交版本先过 `domain/planVersion.ts` 的链校验，
 *    跳号当场拒（`PLAN_VERSION_NOT_CONTIGUOUS`）——
 *    链断了，「这一版是从哪一版改出来的」就答不上来。
 * 2. **重复提交不产生第二份**：同版本号 + 同内容 → 返回首次那一版（`duplicate=true`）；
 *    同版本号 + 不同内容 → 拒（`PLAN_VERSION_CONFLICT`），历史版本不许被顶掉。
 * 3. **不物理删除**：本模块**没有** delete 方法。撤销靠提交更高版本表达，
 *    旧版本的条目、状态、审计行一律留着（质控与内审要查得到改过几次）。
 * 4. **判定在落库之前**：链校验不通过时，版本表、条目表、指针表**一行都不动**。
 *
 * 表结构：
 * - `plan_versions`：版本链（一台次一版一行）。
 * - `plan_entries`：逐版条目（一版一条目一行，JSON 存全文 + 关键列可查）。
 * - `plan_version_pointer`：当前版本指针（一台次一行）。
 *
 * 状态不在这三张表里重复存：某一版的状态以 `plan_states` 为准
 * （`readVersionStatus` 在那张表存在时读它，不存在时返回 null）。
 */

import type { PlanEntry, PlanStatus } from '../domain/types.ts';
import {
  PlanVersionError,
  assertCancelIntent,
  assertVersionChainIntegrity,
  buildVersionIdempotencyKey,
  digestPlanEntries,
  diffPlanEntries,
  nextPlanVersion,
} from '../domain/planVersion.ts';
import type { PlanEntryDiff, PlanVersionKind, PlanVersionSummary, VersionChainIntegrity } from '../domain/planVersion.ts';
import { currentRuleSetVersionLabel } from '../rules/version.ts';
import { openDatabase } from './db.ts';
import { ensureSchema } from './migrate.ts';

export interface PlanVersionStoreOptions {
  /** 数据库文件路径；缺省取环境变量 `PREOP_DB_PATH`，再缺省为内存库。 */
  path?: string;
  /** 时钟注入（测试用，保证版本时间可复现）。 */
  now?: () => string;
  /**
   * 判据版本登记表路径。
   *
   * 提交时若没显式给判据版本号，本模块要替这一版记下「当时在用的那版规则」——
   * 从哪本账上查，必须与回看时查的是同一本，所以路径在这里配一次。
   */
  registry_path?: string;
}

/** 提交一版的输入。 */
export interface PlanVersionSubmission {
  case_id: string;
  plan_version: number;
  /** 本版条目；撤销版必须为空数组。 */
  entries: PlanEntry[];
  /** 本版性质；缺省 normal。 */
  kind?: PlanVersionKind;
  /** 撤销版指向被撤销的版本号。 */
  cancel_target_version?: number | null;
  /** 提交人（工号）。 */
  actor: string;
  /** 备注（写进版本行，质控调阅时能看到「这一版为什么改」）。 */
  note?: string;
  /** 提交时间；缺省取当前时间。 */
  at?: string;
  /**
   * 本版判定时所用的判据版本（`rv-0001` 形态）。
   *
   * 缺省取**当前**判据版本（提交那一刻在用的那版规则）；
   * 回放历史提交时要显式给出历史版本号，否则会被记成当前版本——
   * 那会让「当时按哪版判的」这个答案变成错的。
   */
  rule_set_version?: string;
}

/** 提交结果。 */
export interface PlanVersionSubmitResult {
  record: PlanVersionSummary;
  /** true = 这一版此前已存在且内容一致，本次未新建（重复提交不产生第二份）。 */
  duplicate: boolean;
}

interface VersionRow {
  case_id: string;
  plan_version: number;
  idempotency_key: string;
  kind: string;
  cancel_target_version: number | null;
  entry_count: number;
  created_at: string;
  created_by: string;
  note: string | null;
  content_digest: string;
  rule_set_version: string | null;
}

interface EntryRow {
  entry_index: number;
  entry_json: string;
}

/**
 * 方案版本链 store。
 *
 * 生命周期：`submitVersion`（提交一版 / 撤销一版）→
 * `listVersions`（版本链）→ `getVersion` / `listEntries`（某一版明细）→
 * `diffVersions`（两版差异）→ `chainIntegrity`（链完整性体检）。
 */
export class PlanVersionStore {
  private readonly db: ReturnType<typeof openDatabase>;
  private readonly now: () => string;
  /** 判据版本登记表路径（提交时补判据版本号用）。 */
  private readonly registryPath: string | undefined;
  /** `plan_states` 表是否存在（T23 的表；不存在时状态读不出来，返回 null）。 */
  private hasPlanStates: boolean;

  constructor(options: PlanVersionStoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.registryPath = options.registry_path;
    this.db = openDatabase(options.path);
    // 建表交给版本化迁移（store/schema.ts 是 DDL 唯一真源）——
    // 跑第二遍直接跳过，不重复建表。
    ensureSchema(this.db);
    this.migrateRuleSetVersionColumn();
    this.hasPlanStates = this.tableExists('plan_states');
  }

  /**
   * 补齐 `rule_set_version` 列（老库迁移）。
   *
   * `CREATE TABLE IF NOT EXISTS` **不会**给已存在的表补列——
   * 判据版本追踪上线之前落库的版本行没有这一列，读出来会是 undefined。
   * 这里查一次列清单，缺就补一列（老行补空串：那些版本落库时确实还没有判据版本概念，
   * 空串比编一个版本号诚实）。
   */
  private migrateRuleSetVersionColumn(): void {
    const columns = this.db.prepare('PRAGMA table_info(plan_versions)').all() as { name: string }[];
    if (columns.some((column) => column.name === 'rule_set_version')) return;
    this.db.exec("ALTER TABLE plan_versions ADD COLUMN rule_set_version TEXT NOT NULL DEFAULT ''");
  }

  /** 关闭底层连接（测试收尾与进程退出用）。 */
  close(): void {
    this.db.close();
  }

  private tableExists(name: string): boolean {
    const row = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) as { name: string } | undefined;
    return row !== undefined;
  }

  /**
   * 提交一版。
   *
   * 判定顺序：
   * 1. 台次标识、版本号、提交人是否齐备合法；
   * 2. 该版本号**已存在**？——内容一致则返回首次那一版（不新建第二份）；
   *    内容不同则拒（`PLAN_VERSION_CONFLICT`）；
   * 3. 版本号是否**连续**（下一个必须是链上最大版本 + 1）——跳号拒
   *    （`PLAN_VERSION_NOT_CONTIGUOUS`）；
   * 4. 撤销版的四条语义（被撤销版本在链上、必须是当前版、撤销版更高、撤销版不带条目）。
   *
   * 判定全过才落库：版本行、条目行、指针行同事务。
   */
  submitVersion(submission: PlanVersionSubmission): PlanVersionSubmitResult {
    const caseId = (submission.case_id ?? '').trim();
    if (caseId === '') {
      throw new PlanVersionError('PLAN_VERSION_CASE_ID_MISSING', '提交方案版本必须带台次标识（case_id）');
    }
    const planVersion = submission.plan_version;
    if (!Number.isInteger(planVersion) || planVersion <= 0) {
      throw new PlanVersionError(
        'PLAN_VERSION_INVALID',
        `方案版本号必须是正整数，收到的是「${String(submission.plan_version)}」`,
        Number.isInteger(planVersion) ? planVersion : null,
      );
    }
    const actor = (submission.actor ?? '').trim();
    if (actor === '') {
      throw new PlanVersionError(
        'PLAN_VERSION_ACTOR_MISSING',
        '提交方案版本必须带提交人（工号）：版本链要回答「这一版是谁提交的」',
        planVersion,
      );
    }

    const kind: PlanVersionKind = submission.kind ?? 'normal';
    const entries = submission.entries ?? [];
    const chain = this.listVersions(caseId);
    const digest = digestPlanEntries(entries);

    // 第 2 步：版本号已存在。
    const existing = chain.find((item) => item.plan_version === planVersion);
    if (existing) {
      if (existing.content_digest === digest) {
        return { record: existing, duplicate: true };
      }
      throw new PlanVersionError(
        'PLAN_VERSION_CONFLICT',
        `第 ${planVersion} 版已存在且内容不同：版本链里的历史版本不允许被后来的内容顶掉` +
          `（原内容指纹 ${existing.content_digest.slice(0, 12)}…，本次 ${digest.slice(0, 12)}…）`,
        planVersion,
      );
    }

    // 第 3 步：版本号必须连续。
    const expected = nextPlanVersion(chain);
    if (planVersion !== expected) {
      throw new PlanVersionError(
        'PLAN_VERSION_NOT_CONTIGUOUS',
        `版本号必须连续递增：本台次当前最大版本是第 ${expected - 1} 版，下一版应为第 ${expected} 版，` +
          `收到的是第 ${planVersion} 版`,
        planVersion,
      );
    }

    // 第 4 步：撤销语义。
    let cancelTarget: number | null = null;
    if (kind === 'cancel') {
      if (entries.length > 0) {
        throw new PlanVersionError(
          'PLAN_VERSION_CANCEL_ENTRIES_PRESENT',
          `撤销版不带方案条目（本次带了 ${entries.length} 条）：撤销是撤销标记，不是又一份方案`,
          planVersion,
        );
      }
      const targetVersion = submission.cancel_target_version ?? null;
      if (targetVersion === null) {
        throw new PlanVersionError(
          'PLAN_VERSION_INVALID',
          '撤销版必须写明撤销的是哪一版（cancel_target_version）',
          planVersion,
        );
      }
      const intent = assertCancelIntent(
        {
          case_id: caseId,
          plan_version: planVersion,
          cancel_target_version: targetVersion,
          actor,
          ...(submission.note ? { note: submission.note } : {}),
        },
        chain,
      );
      cancelTarget = intent.target.plan_version;
    }

    const at = submission.at ?? this.now();
    const record: PlanVersionSummary = {
      case_id: caseId,
      plan_version: planVersion,
      idempotency_key: buildVersionIdempotencyKey(caseId, planVersion),
      kind,
      cancel_target_version: cancelTarget,
      entry_count: entries.length,
      created_at: at,
      created_by: actor,
      note: submission.note ?? '',
      content_digest: digest,
      rule_set_version: (
        submission.rule_set_version ??
        currentRuleSetVersionLabel(
          this.registryPath ? { registry_path: this.registryPath } : {},
        )
      ).trim(),
    };

    this.db.exec('BEGIN IMMEDIATE');
    try {
      writePlanVersionRows(this.db, record, entries, actor, at);
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 回滚本身失败时保留原始错误，不覆盖根因。
      }
      throw error;
    }

    return { record, duplicate: false };
  }

  /** 版本链（一台次的全部版本，按版本号升序）。 */
  listVersions(caseId: string): PlanVersionSummary[] {
    const id = (caseId ?? '').trim();
    if (id === '') return [];
    const rows = this.db
      .prepare('SELECT * FROM plan_versions WHERE case_id = ? ORDER BY plan_version')
      .all(id) as VersionRow[];
    return rows.map(toSummary);
  }

  /** 某一版；不存在返回 undefined。 */
  getVersion(caseId: string, planVersion: number): PlanVersionSummary | undefined {
    const id = (caseId ?? '').trim();
    if (id === '') return undefined;
    const row = this.db
      .prepare('SELECT * FROM plan_versions WHERE case_id = ? AND plan_version = ?')
      .get(id, planVersion) as VersionRow | undefined;
    return row ? toSummary(row) : undefined;
  }

  /** 某一版的条目（按版本内顺序返回）。 */
  listEntries(caseId: string, planVersion: number): PlanEntry[] {
    const id = (caseId ?? '').trim();
    if (id === '') return [];
    const rows = this.db
      .prepare(
        'SELECT entry_json FROM plan_entries WHERE case_id = ? AND plan_version = ? ORDER BY entry_index',
      )
      .all(id, planVersion) as EntryRow[];
    return rows.map((row) => JSON.parse(row.entry_json) as PlanEntry);
  }

  /** 当前版本指针；未提交过任何版本返回 undefined。 */
  getCurrentVersion(caseId: string): number | undefined {
    const id = (caseId ?? '').trim();
    if (id === '') return undefined;
    const row = this.db
      .prepare('SELECT current_version FROM plan_version_pointer WHERE case_id = ?')
      .get(id) as { current_version: number } | undefined;
    return row?.current_version;
  }

  /**
   * 某一版的状态（以 `plan_states` 为准；那张表不存在时返回 null）。
   *
   * 状态只存一份——`plan_states`（T23）。版本链不重复存状态，
   * 免得两处状态打架，最后没人知道该信哪个。
   */
  readVersionStatus(caseId: string, planVersion: number): PlanStatus | null {
    // `plan_states` 由台次 / 方案状态 store 建；两个 store 打开同一个库文件，
    // 谁先建表不确定，所以这里惰性复查一次（查不到就当没有状态）。
    if (!this.hasPlanStates) {
      this.hasPlanStates = this.tableExists('plan_states');
      if (!this.hasPlanStates) return null;
    }
    const id = (caseId ?? '').trim();
    if (id === '') return null;
    const row = this.db
      .prepare('SELECT status FROM plan_states WHERE case_id = ? AND plan_version = ?')
      .get(id, planVersion) as { status: string } | undefined;
    return row ? (row.status as PlanStatus) : null;
  }

  /** 两版差异（条目增删改）。 */
  diffVersions(caseId: string, fromVersion: number, toVersion: number): PlanEntryDiff {
    const id = (caseId ?? '').trim();
    if (id === '') {
      throw new PlanVersionError('PLAN_VERSION_CASE_ID_MISSING', '对比版本差异必须带台次标识（case_id）');
    }
    if (!this.getVersion(id, fromVersion)) {
      throw new PlanVersionError(
        'PLAN_VERSION_NOT_FOUND',
        `找不到方案 ${id} 第 ${fromVersion} 版（该版本尚未提交）`,
        fromVersion,
      );
    }
    if (!this.getVersion(id, toVersion)) {
      throw new PlanVersionError(
        'PLAN_VERSION_NOT_FOUND',
        `找不到方案 ${id} 第 ${toVersion} 版（该版本尚未提交）`,
        toVersion,
      );
    }
    return diffPlanEntries(
      fromVersion,
      toVersion,
      this.listEntries(id, fromVersion),
      this.listEntries(id, toVersion),
    );
  }

  /** 版本链完整性体检（连续 / 唯一 / 撤销指向合法）。 */
  chainIntegrity(caseId: string): VersionChainIntegrity {
    return assertVersionChainIntegrity(this.listVersions(caseId));
  }

  /** 版本数（一台次）。 */
  countVersions(caseId: string): number {
    const id = (caseId ?? '').trim();
    if (id === '') return 0;
    const row = this.db
      .prepare('SELECT COUNT(*) AS total FROM plan_versions WHERE case_id = ?')
      .get(id) as { total: number } | undefined;
    return row?.total ?? 0;
  }

  /** 条目总数（一台次全部版本）。 */
  countEntries(caseId: string): number {
    const id = (caseId ?? '').trim();
    if (id === '') return 0;
    const row = this.db
      .prepare('SELECT COUNT(*) AS total FROM plan_entries WHERE case_id = ?')
      .get(id) as { total: number } | undefined;
    return row?.total ?? 0;
  }
}

/**
 * 写入一版方案（模块级实现）。
 *
 * store 与 `store/repository.ts` 共用这一段 SQL——
 * 「一版方案怎么落库」只能有一个口径，否则两条路径会写出不一样的库。
 *
 * 三张表在**同一个事务**里落（调用方负责 BEGIN/COMMIT）：
 * `plan_versions`（版本行）、`plan_entries`（条目行）、`plan_version_pointer`（当前版本指针）。
 * 少了任何一张，这一版就是半截的——版本链断了、条目查不到、或者指针指着不存在的版本。
 */
export function writePlanVersionRows(
  conn: ReturnType<typeof openDatabase>,
  record: PlanVersionSummary,
  entries: PlanEntry[],
  actor: string,
  at: string,
): void {
  conn
    .prepare(
      `INSERT INTO plan_versions
         (case_id, plan_version, idempotency_key, kind, cancel_target_version,
          entry_count, created_at, created_by, note, content_digest, rule_set_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      record.case_id,
      record.plan_version,
      record.idempotency_key,
      record.kind,
      record.cancel_target_version,
      record.entry_count,
      record.created_at,
      record.created_by,
      record.note,
      record.content_digest,
      record.rule_set_version,
    );
  const insertEntry = conn.prepare(
    `INSERT INTO plan_entries
       (case_id, plan_version, entry_index, measurement_id, param_name,
        value, unit, tool_name, study_instance_uid, series_instance_uid,
        sop_instance_uid, frame_number, granularity, entry_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  entries.forEach((entry, index) => {
    insertEntry.run(
      record.case_id,
      record.plan_version,
      index,
      entry.measurement_id ?? '',
      entry.param_name ?? '',
      entry.value ?? null,
      entry.unit ?? null,
      entry.tool_name ?? null,
      entry.study_instance_uid ?? null,
      entry.series_instance_uid ?? null,
      entry.sop_instance_uid ?? null,
      entry.frame_number ?? null,
      entry.granularity ?? null,
      JSON.stringify(entry),
    );
  });
  conn
    .prepare(
      `INSERT INTO plan_version_pointer (case_id, current_version, updated_at, updated_by)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(case_id) DO UPDATE SET
         current_version = excluded.current_version,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
    )
    .run(record.case_id, record.plan_version, at, actor);
}

/** 读一台次的版本链（模块级；store 与 repository 共用）。 */
export function listVersionRows(
  conn: ReturnType<typeof openDatabase>,
  caseId: string,
): PlanVersionSummary[] {
  const id = (caseId ?? '').trim();
  if (id === '') return [];
  const rows = conn
    .prepare('SELECT * FROM plan_versions WHERE case_id = ? ORDER BY plan_version')
    .all(id) as VersionRow[];
  return rows.map(toSummary);
}

/** 读一台次的方案条目（模块级；条目表的唯一真源是 `plan_entries`）。 */
export function listPlanEntryRows(
  conn: ReturnType<typeof openDatabase>,
  caseId: string,
  planVersion: number,
): PlanEntry[] {
  const id = (caseId ?? '').trim();
  if (id === '') return [];
  const rows = conn
    .prepare(
      'SELECT entry_json FROM plan_entries WHERE case_id = ? AND plan_version = ? ORDER BY entry_index',
    )
    .all(id, planVersion) as { entry_json: string }[];
  return rows.map((row) => JSON.parse(row.entry_json) as PlanEntry);
}

function toSummary(row: VersionRow): PlanVersionSummary {
  return {
    case_id: row.case_id,
    plan_version: row.plan_version,
    idempotency_key: row.idempotency_key,
    kind: row.kind as PlanVersionKind,
    cancel_target_version: row.cancel_target_version,
    entry_count: row.entry_count,
    created_at: row.created_at,
    created_by: row.created_by,
    note: row.note ?? '',
    content_digest: row.content_digest,
    rule_set_version: row.rule_set_version ?? '',
  };
}
