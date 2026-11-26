/**
 * 审计 store：**只追加**的全链路审计表。
 *
 * 质控与内审调阅的是一条链：某台次的方案是什么时候、由谁确认的、
 * 依据哪条序列、哪一版。本表把这四个问题变成一行可查的记录。
 *
 * 四条硬纪律：
 *
 * 1. **只追加**：不提供 update / delete 方法，**并且**在表上挂 SQLite 触发器，
 *    连裸 SQL 的 `UPDATE` / `DELETE` 都会被 `RAISE(ABORT)` 挡下。
 *    「审计可以改」等于「审计没有」——一旦允许改，就再也说不清哪条是原始记录。
 * 2. **与业务动作同事务**：状态机推进时，状态行、状态历史、审计行三者
 *    在**同一个事务**里落（`appendAuditRow` 复用调用方的连接）。
 *    审计写不进去时，业务动作整体回滚——不留「只有一半有审计的动作」。
 * 3. **一个动作一行**：状态迁移、确认、写回、导出、重放各落一行，
 *    不重复记。同一件事记两行，事后对不上账，比少记一行更难查。
 * 4. **凭据与患者可识别明细不入表**：审计行只带 UID、层号、参数名与工号，
 *    不带归档令牌、不带姓名住院号（R7：患者诊疗信息使用遵循合法依规正当必要）。
 *
 * 表结构：
 * - `audit_log`：审计流水（只追加）。
 *
 * 与 `store/caseStates.ts` / `store/planStates.ts` 的分工：
 * 那两张表只记**各自那一条线**（台次状态迁移 / 方案状态迁移），
 * 本表记**全链路动作**（确认、写回、导出、重放也在内）。
 * 两表按 `case_id` 互相印证，不合并——合并就把「状态迁移」和「业务动作」混成一锅粥。
 */

import type {
  AuditAction,
  AuditBasisRef,
  AuditEntryInput,
  AuditEvent,
  AuditFilter,
  AuditRecord,
  AuditSeriesRef,
} from '../domain/audit.ts';
import { AUDIT_ACTION_LABELS, AUDIT_EVENT_ACTIONS } from '../domain/audit.ts';
import { buildAuditTimeline } from '../domain/auditView.ts';
import { openDatabase } from './db.ts';
import {
  AUDIT_LOG_INDEX_TRIGGER_SQL as SCHEMA_AUDIT_INDEX_TRIGGER_SQL,
  AUDIT_LOG_TABLE_SQL,
  auditLogTableSql,
} from './schema.ts';
import { appendAuditPartitionRow, recordPartitionWriteFailure } from './retention.ts';

/**
 * 在给定连接上查某台次某一版**最近一次确认**审计。
 *
 * 供状态机做幂等判定用：同台次同版本重复确认时回放首次那一行，
 * 不新增第二行（与 R9「同台次同版本重复提交不得产生第二份」同一口径）。
 */
export function queryLatestConfirmation(
  conn: AuditConnection,
  caseId: string,
  planVersion: number,
): AuditRecord | undefined {
  const row = conn
    .prepare(
      `SELECT * FROM audit_log
        WHERE case_id = ? AND plan_version = ? AND action = 'confirmation'
        ORDER BY audit_id DESC LIMIT 1`,
    )
    .get((caseId ?? '').trim(), planVersion) as AuditRow | undefined;
  return row ? toAuditRecord(row) : undefined;
}

/**
 * 最小连接接口：与 `node:sqlite` 的 `DatabaseSync` 结构兼容。
 *
 * 状态机把自己的连接传进来，审计行就能与状态行落进**同一个事务**——
 * 这是「不留只有一半有审计的动作」能成立的前提。
 */
export interface AuditConnection {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
}

/**
 * 审计表结构。
 *
 * 触发器是这张表**不可改不可删**的执行保证：光靠「没有 update 方法」
 * 只能约束走 API 的人，约束不住直接开库执行 SQL 的人。
 */
/**
 * 审计表建表语句（动作类别的 CHECK 约束在这里）。
 *
 * DDL 的**唯一真源**在 `store/schema.ts`——这里只是把它按原名再导出一次，
 * 免得别处（测试、换表迁移）跟着搬家。
 */
export const AUDIT_TABLE_SQL = AUDIT_LOG_TABLE_SQL;

/** 审计表的索引与只追加触发器（DDL 唯一真源在 `store/schema.ts`）。 */
export const AUDIT_INDEX_TRIGGER_SQL = SCHEMA_AUDIT_INDEX_TRIGGER_SQL;

export const AUDIT_SCHEMA_SQL = `${AUDIT_TABLE_SQL}
${AUDIT_INDEX_TRIGGER_SQL}`;

/**
 * 审计表结构迁移：新增动作类别时把旧表的 CHECK 约束换成新的。
 *
 * 审计表是「只追加」的，正常不做 ALTER；但**动作类别的 CHECK 约束写在建表语句里**，
 * 新增一个类别（比如「术前讨论结论回写」）就必然要换约束。
 * SQLite 改不了既有表的 CHECK，只能换表：建新表 → 逐行搬 → 换名 → 重建索引与触发器。
 *
 * 三条纪律：
 * 1. **行一条不少**：搬完逐行核对行数，对不上就整体回滚；
 * 2. **只追加的触发器照旧**：换完立刻重建，行照样改不了、删不了；
 * 3. **迁移时不写审计**：审计行本身不记「迁移了」，迁移是结构动作不是业务动作。
 */
export interface AuditSchemaMigration {
  /** 本次是否真的换了表。 */
  migrated: boolean;
  /** 换表前的行数。 */
  rows_before: number;
  /** 换表后的行数。 */
  rows_after: number;
  /** 没换表时的原因。 */
  reason: string;
}

/** 既有表的 CHECK 约束是否已包含某个动作类别。 */
export function auditTableSupportsAction(
  conn: AuditConnection,
  action: string,
): boolean {
  const row = conn
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='audit_log'")
    .get() as { sql: string | null } | undefined;
  const sql = row?.sql ?? '';
  if (sql === '') return true; // 表还不存在：建表时就是新的
  return sql.includes(`'${action}'`);
}

/**
 * 保证审计表存在且约束是新的（幂等；老库会被换表一次）。
 *
 * 所有 store 在建自己的表之前都先调它——审计表是全库共用的，
 * 谁先打开谁负责把它摆平。
 */
export function ensureAuditSchema(conn: AuditConnection): AuditSchemaMigration {
  conn.exec(AUDIT_TABLE_SQL);
  conn.exec(AUDIT_INDEX_TRIGGER_SQL);

  if (auditTableSupportsAction(conn, 'consult_note')) {
    return { migrated: false, rows_before: 0, rows_after: 0, reason: '约束已是最新' };
  }

  const countBefore = (
    conn.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }
  ).n;

  conn.exec('BEGIN IMMEDIATE');
  try {
    conn.exec(`
      DROP TABLE IF EXISTS audit_log_new;
      ${auditLogTableSql('audit_log_new').replace('CREATE TABLE IF NOT EXISTS audit_log_new', 'CREATE TABLE audit_log_new')}
      INSERT INTO audit_log_new SELECT * FROM audit_log;
      DROP TABLE audit_log;
      ALTER TABLE audit_log_new RENAME TO audit_log;
    `);
    conn.exec(AUDIT_INDEX_TRIGGER_SQL);
    const countAfter = (
      conn.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }
    ).n;
    if (countAfter !== countBefore) {
      conn.exec('ROLLBACK');
      throw new Error(
        `AUDIT_SCHEMA_MIGRATION_ROW_LOSS：审计表换表前后行数不一致（${countBefore} → ${countAfter}），已回滚`,
      );
    }
    conn.exec('COMMIT');
    return { migrated: true, rows_before: countBefore, rows_after: countAfter, reason: '动作类别约束已换新' };
  } catch (error) {
    try {
      conn.exec('ROLLBACK');
    } catch {
      // 已经不在事务里：保留原始错误。
    }
    throw error;
  }
}

/** 审计 store 的错误码。 */
export const AUDIT_ERROR_CODES = [
  'AUDIT_CASE_ID_MISSING',
  'AUDIT_ACTOR_MISSING',
  'AUDIT_ACTION_INVALID',
  'AUDIT_EVENT_ACTION_MISMATCH',
  'AUDIT_EVENT_INVALID',
] as const;

export type AuditErrorCode = (typeof AUDIT_ERROR_CODES)[number];

/** 审计错误：带错误码与面向用户的原因。 */
export class AuditError extends Error {
  readonly code: AuditErrorCode;

  constructor(code: AuditErrorCode, message: string) {
    super(message);
    this.name = 'AuditError';
    this.code = code;
  }
}

interface AuditRow {
  audit_id: number;
  case_id: string;
  plan_version: number | null;
  action: string;
  event: string;
  actor: string;
  actor_role: string | null;
  from_status: string | null;
  to_status: string | null;
  series_refs: string;
  basis_refs: string;
  idempotency_key: string | null;
  receipt_code: string | null;
  receipt_status: number | null;
  note: string | null;
  created_at: string;
}

/** JSON 解析失败时退回空数组——审计读不出来时宁可少展示，也不要整个接口挂掉。 */
function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/** 把一行数据库记录转成领域对象。 */
function toAuditRecord(row: AuditRow): AuditRecord {
  return {
    audit_id: row.audit_id,
    case_id: row.case_id,
    plan_version: row.plan_version,
    action: row.action as AuditAction,
    event: row.event as AuditEvent,
    actor: row.actor,
    actor_role: row.actor_role,
    from_status: row.from_status,
    to_status: row.to_status,
    series_refs: parseJsonArray<AuditSeriesRef>(row.series_refs),
    basis_refs: parseJsonArray<AuditBasisRef>(row.basis_refs),
    idempotency_key: row.idempotency_key,
    receipt_code: row.receipt_code,
    receipt_status: row.receipt_status,
    note: row.note,
    created_at: row.created_at,
  };
}

/**
 * 校验一行审计的必填项与「事件 ↔ 动作」一致性。
 *
 * 事件与动作打架说明写审计的代码走错了分支——当场拒，
 * 不让这种行混进库里（事后没人说得清哪一列才是真的）。
 */
function assertEntryShape(entry: AuditEntryInput): void {
  const caseId = (entry.case_id ?? '').trim();
  if (caseId === '') {
    throw new AuditError('AUDIT_CASE_ID_MISSING', '写审计必须带台次标识（case_id）');
  }
  const actor = (entry.actor ?? '').trim();
  if (actor === '') {
    throw new AuditError(
      'AUDIT_ACTOR_MISSING',
      '写审计必须带操作人（工号）：审计要回答「谁在何时做了什么」，没有人的记录等于没有记录',
    );
  }
  const expectedAction = AUDIT_EVENT_ACTIONS[entry.event];
  if (expectedAction === undefined) {
    throw new AuditError('AUDIT_EVENT_INVALID', `未登记的审计事件「${String(entry.event)}」`);
  }
  if (expectedAction !== entry.action) {
    throw new AuditError(
      'AUDIT_EVENT_ACTION_MISMATCH',
      `审计事件「${entry.event}」属于「${AUDIT_ACTION_LABELS[expectedAction]}」类，` +
        `与本次写入的动作「${AUDIT_ACTION_LABELS[entry.action] ?? entry.action}」不符`,
    );
  }
}

/**
 * 在**给定连接**上追加一行审计（内部写入口）。
 *
 * 状态机在推进状态的事务里调它，审计行因此与状态行、状态历史同生共死：
 * 审计写失败 → 整个事务回滚 → 状态没变、审计也没留。
 */
export function appendAuditRow(
  conn: AuditConnection,
  entry: AuditEntryInput,
  now: () => string,
): AuditRecord {
  assertEntryShape(entry);
  const caseId = (entry.case_id ?? '').trim();
  const actor = (entry.actor ?? '').trim();
  const createdAt = entry.created_at ?? now();

  const result = conn
    .prepare(
      `INSERT INTO audit_log
         (case_id, plan_version, action, event, actor, actor_role, from_status, to_status,
          series_refs, basis_refs, idempotency_key, receipt_code, receipt_status, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      caseId,
      entry.plan_version ?? null,
      entry.action,
      entry.event,
      actor,
      entry.actor_role ?? null,
      entry.from_status ?? null,
      entry.to_status ?? null,
      JSON.stringify(entry.series_refs ?? []),
      JSON.stringify(entry.basis_refs ?? []),
      entry.idempotency_key ?? null,
      entry.receipt_code ?? null,
      entry.receipt_status ?? null,
      entry.note ?? null,
      createdAt,
    );

  const auditId = Number((result as { lastInsertRowid?: number | bigint }).lastInsertRowid ?? 0);

  // 年度分区表同步写一份（M8-b）：跨年时自动建 `audit_2027` 这样的新表。
  // 分区写失败**不阻断**这一行审计——它已经在实时表里了，滚动归档时会补搬；
  // 但失败必须看得见，所以记进失败桶（`storage-usage` 与 `retention` 会读出来）。
  try {
    appendAuditPartitionRow(conn, entry, createdAt, auditId);
  } catch (error) {
    recordPartitionWriteFailure({
      kind: 'audit',
      at: createdAt,
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  return {
    audit_id: auditId,
    case_id: caseId,
    plan_version: entry.plan_version ?? null,
    action: entry.action,
    event: entry.event,
    actor,
    actor_role: entry.actor_role ?? null,
    from_status: entry.from_status ?? null,
    to_status: entry.to_status ?? null,
    series_refs: entry.series_refs ?? [],
    basis_refs: entry.basis_refs ?? [],
    idempotency_key: entry.idempotency_key ?? null,
    receipt_code: entry.receipt_code ?? null,
    receipt_status: entry.receipt_status ?? null,
    note: entry.note ?? null,
    created_at: createdAt,
  };
}

export interface AuditStoreOptions {
  /** 数据库文件路径；缺省取环境变量 `PREOP_DB_PATH`，再缺省为内存库。 */
  path?: string;
  /** 时钟注入（测试用，保证审计时间可复现）。 */
  now?: () => string;
}

/** 一台次一个版本的审计分组。 */
export interface AuditVersionGroup {
  plan_version: number | null;
  count: number;
  records: AuditRecord[];
  /** 该版本涉及的全部序列引用（去重，按出现顺序）。 */
  series_refs: AuditSeriesRef[];
  /** 该版本命中的全部条款依据（去重，按出现顺序）。 */
  basis_refs: AuditBasisRef[];
}

/** 一台次的审计可读视图。 */
export interface CaseAuditTrail {
  case_id: string;
  generated_at: string;
  count: number;
  /**
   * 逐行时间线（**倒序**：最近发生的在前）。
   *
   * 口径与 `domain/auditView.ts` 的 `buildAuditTimeline` 一致：
   * 先按发生时间倒序，同一时刻再按写入顺序倒序（后写的在前）。
   * 倒序是因为调阅的人问得最多的是「最近发生了什么」——
   * 正序适合讲故事，不适合查账。
   */
  timeline: Array<AuditRecord & { action_label: string; event_label: string; summary: string }>;
  /** 按版本分组。 */
  versions: AuditVersionGroup[];
  /** 本台次涉及的全部序列引用（去重）。 */
  series_refs: AuditSeriesRef[];
  /** 本台次命中的全部条款依据（去重）。 */
  basis_refs: AuditBasisRef[];
  /** 出现过的操作人（去重）。 */
  actors: string[];
  /** 出现过的动作类别（去重）。 */
  actions: AuditAction[];
}

/**
 * 审计 store。
 *
 * 生命周期：`append*`（追加一行）→ `list` / `listByCase` / `listByAction` / `listByActor`
 * （三个查询维度）→ `buildCaseTrail`（可读视图）。
 */
export class AuditStore {
  private readonly db: ReturnType<typeof openDatabase>;
  private readonly now: () => string;

  constructor(options: AuditStoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.db = openDatabase(options.path);
    ensureAuditSchema(this.db);
  }

  /** 关闭底层连接（测试收尾与进程退出用）。 */
  close(): void {
    this.db.close();
  }

  /**
   * 追加一行审计（通用入口）。
   *
   * 只追加：本类**没有** update / delete 方法，表上另有触发器兜底。
   */
  append(entry: AuditEntryInput): AuditRecord {
    return appendAuditRow(this.db, entry, this.now);
  }

  /**
   * 追加一条「术者本人确认」审计（一次确认恰好一行）。
   *
   * 确认不改方案状态——状态由写回真实回执推进；
   * 但「谁在何时确认了哪一版」必须当场留痕，否则内审问起就答不上。
   */
  appendConfirmation(input: {
    case_id: string;
    plan_version: number;
    actor: string;
    actor_role?: string | null;
    at?: string;
    series_refs?: AuditSeriesRef[];
    basis_refs?: AuditBasisRef[];
    idempotency_key?: string | null;
    note?: string | null;
  }): AuditRecord {
    return this.append({
      case_id: input.case_id,
      plan_version: input.plan_version,
      action: 'confirmation',
      event: 'plan_confirmed',
      actor: input.actor,
      actor_role: input.actor_role ?? 'surgeon',
      from_status: 'pending_confirm',
      to_status: 'pending_confirm',
      series_refs: input.series_refs ?? [],
      basis_refs: input.basis_refs ?? [],
      idempotency_key: input.idempotency_key ?? null,
      note: input.note ?? '术者本人确认本版方案，确认后方可写回排台',
      created_at: input.at,
    });
  }

  /**
   * 追加一条「写回请求已发出」审计。
   *
   * 出站调用**之前**落这一行：写回卡住或进程被杀时，
   * 事后仍能看出「曾经投出去过一次」——只记结果不记发起，
   * 现场排障时会把「没投出去」误判成「投了但没回」。
   */
  appendWritebackAttempt(input: {
    case_id: string;
    plan_version: number;
    actor: string;
    actor_role?: string | null;
    at?: string;
    idempotency_key?: string | null;
    attempt?: number | null;
    series_refs?: AuditSeriesRef[];
    note?: string | null;
  }): AuditRecord {
    return this.append({
      case_id: input.case_id,
      plan_version: input.plan_version,
      action: 'writeback',
      event: 'writeback_attempted',
      actor: input.actor,
      actor_role: input.actor_role ?? 'system',
      series_refs: input.series_refs ?? [],
      idempotency_key: input.idempotency_key ?? null,
      note: input.note ?? (input.attempt ? `第 ${input.attempt} 次写回请求已发出` : '写回请求已发出'),
      created_at: input.at,
    });
  }

  /** 追加一条「导出」审计。 */
  appendExport(input: {
    case_id: string;
    plan_version?: number | null;
    event: 'plan_card_exported' | 'measurements_exported';
    actor: string;
    actor_role?: string | null;
    at?: string;
    row_count?: number | null;
    series_refs?: AuditSeriesRef[];
    basis_refs?: AuditBasisRef[];
    note?: string | null;
  }): AuditRecord {
    return this.append({
      case_id: input.case_id,
      plan_version: input.plan_version ?? null,
      action: 'export',
      event: input.event,
      actor: input.actor,
      actor_role: input.actor_role ?? 'surgeon',
      series_refs: input.series_refs ?? [],
      basis_refs: input.basis_refs ?? [],
      note: input.note ?? (input.row_count ? `导出 ${input.row_count} 行` : '导出产物'),
      created_at: input.at,
    });
  }

  /** 追加一条「写回重放」审计（人工重投死信）。 */
  appendReplay(input: {
    case_id: string;
    plan_version: number;
    actor: string;
    actor_role?: string | null;
    at?: string;
    idempotency_key?: string | null;
    attempt?: number | null;
    series_refs?: AuditSeriesRef[];
    note?: string | null;
  }): AuditRecord {
    return this.append({
      case_id: input.case_id,
      plan_version: input.plan_version,
      action: 'replay',
      event: 'writeback_replayed',
      actor: input.actor,
      actor_role: input.actor_role ?? 'scheduler',
      series_refs: input.series_refs ?? [],
      idempotency_key: input.idempotency_key ?? null,
      note: input.note ?? (input.attempt ? `人工重投第 ${input.attempt} 次` : '人工重投'),
      created_at: input.at,
    });
  }

  /**
   * 审计查询（三个维度：台次 / 动作 / 操作人，可叠加）。
   *
   * 维度口径与 `store/caseStates.ts` / `store/planStates.ts` 的历史查询一致：
   * 按发生顺序返回（最旧在前），内审调阅与界面时间线都按这个顺序读。
   */
  list(filter: AuditFilter = {}): AuditRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.case_id !== undefined) {
      clauses.push('case_id = ?');
      params.push(filter.case_id);
    }
    if (filter.action !== undefined) {
      clauses.push('action = ?');
      params.push(filter.action);
    }
    if (filter.event !== undefined) {
      clauses.push('event = ?');
      params.push(filter.event);
    }
    if (filter.actor !== undefined) {
      clauses.push('actor = ?');
      params.push(filter.actor);
    }
    if (filter.plan_version !== undefined) {
      clauses.push('plan_version = ?');
      params.push(filter.plan_version);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM audit_log${where} ORDER BY audit_id`)
      .all(...params) as AuditRow[];
    return rows.map(toAuditRecord);
  }

  /** 按台次查全部审计。 */
  listByCase(caseId: string): AuditRecord[] {
    return this.list({ case_id: (caseId ?? '').trim() });
  }

  /** 按动作类别查。 */
  listByAction(action: AuditAction): AuditRecord[] {
    return this.list({ action });
  }

  /** 按操作人查。 */
  listByActor(actor: string): AuditRecord[] {
    return this.list({ actor: (actor ?? '').trim() });
  }

  /** 审计行数（供「非法动作后审计行数不变」的断言核对）。 */
  count(filter: AuditFilter = {}): number {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.case_id !== undefined) {
      clauses.push('case_id = ?');
      params.push(filter.case_id);
    }
    if (filter.action !== undefined) {
      clauses.push('action = ?');
      params.push(filter.action);
    }
    if (filter.actor !== undefined) {
      clauses.push('actor = ?');
      params.push(filter.actor);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    const row = this.db.prepare(`SELECT COUNT(*) AS total FROM audit_log${where}`).get(...params) as
      | { total: number }
      | undefined;
    return row?.total ?? 0;
  }

  /** 取某台次某一版最近一次「术者本人确认」审计。 */
  findLatestConfirmation(caseId: string, planVersion: number): AuditRecord | undefined {
    const rows = this.list({
      case_id: (caseId ?? '').trim(),
      plan_version: planVersion,
      action: 'confirmation',
    });
    return rows.length > 0 ? rows[rows.length - 1] : undefined;
  }

  /**
   * 构造一台次的**审计可读视图**。
   *
   * 视图回答四件事，每一件都有对应字段：
   * - 谁 / 何时 → `timeline[].actor` 与 `timeline[].created_at`；
   * - 依据哪条序列 → `series_refs[]`（每条带 UID 三元组、层号与可点击定位串）；
   * - 哪一版 → `versions[]`（按 `plan_version` 分组）；
   * - 依据哪条条款 → `basis_refs[]`（文件 + 文号 + 条款 + 原文摘录）。
   */
  buildCaseTrail(caseId: string): CaseAuditTrail {
    const id = (caseId ?? '').trim();
    const records = this.listByCase(id);
    const seriesRefs: AuditSeriesRef[] = [];
    const basisRefs: AuditBasisRef[] = [];
    const seenSeries = new Set<string>();
    const seenBasis = new Set<string>();
    const versionGroups = new Map<string, AuditVersionGroup>();
    const actors = new Set<string>();
    const actions = new Set<AuditAction>();

    for (const record of records) {
      for (const ref of record.series_refs) {
        const key = `${ref.study_instance_uid}|${ref.series_instance_uid}|${ref.sop_instance_uid ?? ''}|${ref.frame_number ?? ''}`;
        if (!seenSeries.has(key)) {
          seenSeries.add(key);
          seriesRefs.push(ref);
        }
      }
      for (const basis of record.basis_refs) {
        if (!seenBasis.has(basis.pointer)) {
          seenBasis.add(basis.pointer);
          basisRefs.push(basis);
        }
      }
      const versionKey = record.plan_version === null ? 'case' : String(record.plan_version);
      const group = versionGroups.get(versionKey) ?? {
        plan_version: record.plan_version,
        count: 0,
        records: [],
        series_refs: [],
        basis_refs: [],
      };
      group.count += 1;
      group.records.push(record);
      group.series_refs.push(...record.series_refs);
      group.basis_refs.push(...record.basis_refs);
      versionGroups.set(versionKey, group);
      actors.add(record.actor);
      actions.add(record.action);
    }

    const versions = [...versionGroups.values()].sort((a, b) => {
      if (a.plan_version === null) return 1;
      if (b.plan_version === null) return -1;
      return a.plan_version - b.plan_version;
    });

    return {
      case_id: id,
      generated_at: this.now(),
      count: records.length,
      timeline: buildAuditTimeline(records).map((item) => ({
        ...item,
        action_label: item.action_label,
        event_label: item.event_label,
        summary: item.summary,
      })),
      versions,
      series_refs: seriesRefs,
      basis_refs: basisRefs,
      actors: [...actors],
      actions: [...actions],
    };
  }
}
