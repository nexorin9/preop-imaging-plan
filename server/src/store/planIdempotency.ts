/**
 * 幂等台账 store：`plans` 表 —— 同一次方案提交只算一次。
 *
 * 这张表回答的是术者与排台岗反复问的一句话：
 * **「刚才那次提交到底成没成？我再点一次会不会多出一份方案？」**
 *
 * Excel 方案表答不上来：覆盖一格看不出改没改，重发一次看不出是不是两份。
 * 本表把「幂等键 → 首次提交结果」钉住，同键再来一次就回放首次结果，不新建。
 *
 * 四条纪律：
 *
 * 1. **唯一索引落在 `plans.idempotency_key` 上**（主键即唯一索引，
 *    另加 `UNIQUE(case_id, plan_version)` 兜住「同台次同版本换了个键」的绕路）。
 *    冲突时**读既有记录**，不是插入。
 * 2. **占用与完成分两步**：`claim`（占住键，状态 pending）→ 业务写完 → `complete`
 *    （落首次结果，状态 completed）。中间那段时间里到达的同键请求**等首次结果**，
 *    不自己再写一份。
 * 3. **并发靠数据库，不靠进程内锁**：`BEGIN IMMEDIATE` + 唯一索引 +
 *    SQLite 忙等（`timeout`）。两个进程同时提交同一个键时，
 *    一个 INSERT 成功，另一个 INSERT 冲突后**读既有记录**。
 * 4. **失败要释放**：业务写失败时 `release` 掉这次占用，
 *    否则一个失败就把这个键永久烧掉——重试再也提交不上去。
 *
 * 表结构：
 * - `plans`：幂等台账，一行 = 一个幂等键的首次提交结果。
 *
 * 与 `store/planVersions.ts`（版本链）、`store/planStates.ts`（方案状态）的分工：
 * 版本链存**内容**（这一版量了什么），状态机存**走到哪一步**，
 * 本表存**同一次提交只算一次**这条保证。三张表落在同一个库文件里，按
 * `(case_id, plan_version)` 与幂等键互相咬合。
 */

import { PlanIdempotencyError } from '../domain/idempotency.ts';
import { assertIdempotencyKeyMatches, describeIdempotencyKey } from '../domain/idempotency.ts';
import { openDatabase } from './db.ts';
import { ensureSchema } from './migrate.ts';

/** 台账里一次占用的状态。 */
export type PlanClaimState = 'pending' | 'completed';

/** 首次提交的结果快照（重复提交时回放的就是它）。 */
export interface PlanSubmissionResult {
  case_id: string;
  plan_version: number;
  idempotency_key: string;
  /** 首次提交后的方案状态。 */
  status: string;
  status_label: string;
  /** 首次拿到的写回回执码；还没写回时为 null。 */
  receipt_code: string | null;
  /** 首次的确认人 / 确认时间。 */
  confirmed_by: string | null;
  confirmed_at: string | null;
  /** 首次提交人与时间。 */
  created_by: string;
  created_at: string;
  entry_count: number;
}

/** `plans` 表的一行。 */
export interface PlanIdempotencyRecord {
  idempotency_key: string;
  case_id: string;
  plan_version: number;
  claim_state: PlanClaimState;
  content_digest: string;
  first_seen_at: string;
  last_seen_at: string;
  completed_at: string | null;
  submitted_by: string;
  receipt_code: string | null;
  receipt_status: number | null;
  receipt_error_code: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  result_json: string | null;
  /** 这个键被投递了几次（首次 + 重复）。 */
  submission_count: number;
}

export interface PlanIdempotencyStoreOptions {
  /** 数据库文件路径；缺省取环境变量 `PREOP_DB_PATH`，再缺省为内存库。 */
  path?: string;
  /** 时钟注入（测试用，保证时间可复现）。 */
  now?: () => string;
  /** 等首次结果的最长毫秒数；缺省 3000。 */
  wait_timeout_ms?: number;
}

/** 抢占一次幂等键的输入。 */
export interface PlanClaimInput {
  case_id: string;
  plan_version: number;
  /** 请求体带来的键；空串 / 不带表示由服务端派生。 */
  idempotency_key?: string | null;
  /** 本次提交的内容指纹。 */
  content_digest: string;
  /** 提交人（工号）。 */
  actor: string;
  /** 发生时间；缺省取当前时间。 */
  at?: string;
}

/** 抢占结果。 */
export interface PlanClaimResult {
  record: PlanIdempotencyRecord;
  /** true = 本次首次占用该键，调用方可以继续往下写内容。 */
  first_claim: boolean;
  /** true = 命中既有记录（重复提交）。 */
  duplicate: boolean;
  /** 首次提交的结果快照；重复提交时来自库里。 */
  first_result: PlanSubmissionResult | null;
}

interface PlanRow {
  idempotency_key: string;
  case_id: string;
  plan_version: number;
  claim_state: string;
  content_digest: string;
  first_seen_at: string;
  last_seen_at: string;
  completed_at: string | null;
  submitted_by: string;
  receipt_code: string | null;
  receipt_status: number | null;
  receipt_error_code: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  result_json: string | null;
  submission_count: number;
}

/** 同步等一小会儿（毫秒）。用于等首次提交完成。 */
function sleepSync(ms: number): void {
  if (ms <= 0) return;
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

/**
 * 幂等台账 store。
 *
 * 生命周期：`claimPlanSubmission`（占键 / 命中重复）→
 * `completePlanSubmission`（落首次结果）→ `releasePlanSubmission`（失败释放）→
 * `attachReceipt` / `attachConfirmation`（把回执与确认补进首次结果）→
 * `listPlansByCase` / `countPlansByCase`（查这台台上过几份方案）。
 */
export class PlanIdempotencyStore {
  private readonly db: ReturnType<typeof openDatabase>;
  private readonly now: () => string;
  private readonly waitTimeoutMs: number;

  constructor(options: PlanIdempotencyStoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.waitTimeoutMs = options.wait_timeout_ms ?? 3000;
    this.db = openDatabase(options.path);
    // 建表交给版本化迁移（DDL 唯一真源在 store/schema.ts）。
    ensureSchema(this.db);
  }

  /** 关闭底层连接（测试收尾与进程退出用）。 */
  close(): void {
    this.db.close();
  }

  /**
   * 抢占一次幂等键。
   *
   * 三种返回：
   * - `first_claim=true`：本次首次占住这个键，调用方继续往下写内容，
   *   写完记得 `completePlanSubmission`，写失败记得 `releasePlanSubmission`；
   * - `duplicate=true`：这个键此前已提交过，返回**首次**的结果快照，
   *   调用方不要再写第二份；
   * - 抛错：键格式不合 / 与台次版本对不上 / 首次提交长时间未完成。
   *
   * 并发口径：`BEGIN IMMEDIATE` 拿到写锁后 INSERT，冲突（唯一索引）即读既有记录。
   * 键已存在但**还没完成**时，等首次结果（最多 `wait_timeout_ms` 毫秒）。
   */
  claimPlanSubmission(input: PlanClaimInput): PlanClaimResult {
    const caseId = (input.case_id ?? '').trim();
    const expectedKey = assertIdempotencyKeyMatches({
      case_id: caseId,
      plan_version: input.plan_version,
      provided_key: input.idempotency_key,
    });
    const actor = (input.actor ?? '').trim();
    if (actor === '') {
      throw new PlanIdempotencyError('PLAN_IDEMPOTENCY_CASE_ID_MISSING', '占用幂等键必须带提交人（工号）');
    }
    const digest = input.content_digest;
    const at = input.at ?? this.now();
    const deadline = Date.now() + this.waitTimeoutMs;

    for (;;) {
      const existing = this.findPlanByKey(expectedKey);
      if (existing) {
        if (existing.claim_state === 'completed') {
          this.bumpSubmissionCount(expectedKey, at);
          return {
            record: this.findPlanByKey(expectedKey) as PlanIdempotencyRecord,
            first_claim: false,
            duplicate: true,
            first_result: parseResult(existing),
          };
        }
        // 已占用但还没完成：等首次结果，不自己再写一份。
        if (Date.now() >= deadline) {
          throw new PlanIdempotencyError(
            'PLAN_IDEMPOTENCY_CLAIM_PENDING',
            `${describeIdempotencyKey(expectedKey)}的首次提交仍未完成` +
              `（已等待 ${this.waitTimeoutMs} 毫秒）：本次不重复提交，请稍后重试`,
            { idempotency_key: expectedKey, case_id: caseId, plan_version: input.plan_version },
          );
        }
        sleepSync(20);
        continue;
      }

      // 抢占：拿写锁后 INSERT，唯一索引冲突即读既有记录。
      const inserted = this.tryInsert(expectedKey, caseId, input.plan_version, digest, actor, at);
      if (inserted) {
        return {
          record: this.findPlanByKey(expectedKey) as PlanIdempotencyRecord,
          first_claim: true,
          duplicate: false,
          first_result: null,
        };
      }
      // 没插进去 = 有人抢先了，回到循环读既有记录。
    }
  }

  /**
   * 落首次提交结果（把占用标成 completed）。
   *
   * 只在**首次占用的那一次**调用里写；重复提交不覆盖首次结果。
   */
  completePlanSubmission(idempotencyKey: string, result: PlanSubmissionResult): void {
    const key = (idempotencyKey ?? '').trim();
    const record = this.findPlanByKey(key);
    if (!record) {
      throw new PlanIdempotencyError(
        'PLAN_IDEMPOTENCY_CLAIM_PENDING',
        `找不到幂等键「${key}」的占用记录，无法落首次结果`,
        { idempotency_key: key },
      );
    }
    this.db
      .prepare(
        `UPDATE plans
            SET claim_state = 'completed',
                completed_at = ?,
                result_json = ?,
                receipt_code = COALESCE(?, receipt_code),
                receipt_status = COALESCE(?, receipt_status),
                confirmed_by = COALESCE(?, confirmed_by),
                confirmed_at = COALESCE(?, confirmed_at)
          WHERE idempotency_key = ?`,
      )
      .run(
        result.created_at,
        JSON.stringify(result),
        result.receipt_code,
        null,
        result.confirmed_by,
        result.confirmed_at,
        key,
      );
  }

  /**
   * 释放一次占用（业务写失败时调用）。
   *
   * 只删**还没完成**的占用：已完成的那份是首次结果，不能因为后续失败被抹掉。
   */
  releasePlanSubmission(idempotencyKey: string): boolean {
    const key = (idempotencyKey ?? '').trim();
    const result = this.db
      .prepare("DELETE FROM plans WHERE idempotency_key = ? AND claim_state = 'pending'")
      .run(key);
    return Number(result.changes) > 0;
  }

  /**
   * 补写回回执（写回队列拿到真实回执后调用）。
   *
   * 回执只补**首次**那一份的记录——重复提交回放的就是这份回执码。
   * 首次结果快照里的 `receipt_code` 一并补上，否则回放出来的快照是旧的。
   */
  attachReceipt(
    idempotencyKey: string,
    receipt: { receipt_code: string; http_status?: number | null; error_code?: string | null },
  ): void {
    const key = (idempotencyKey ?? '').trim();
    this.db
      .prepare(
        `UPDATE plans
            SET receipt_code = ?,
                receipt_status = ?,
                receipt_error_code = ?
          WHERE idempotency_key = ?`,
      )
      .run(receipt.receipt_code, receipt.http_status ?? null, receipt.error_code ?? null, key);
    this.patchResultJson(key, { receipt_code: receipt.receipt_code });
  }

  /** 补确认人与确认时间（术者本人确认后调用）。 */
  attachConfirmation(
    idempotencyKey: string,
    confirmation: { confirmed_by: string; confirmed_at: string },
  ): void {
    const key = (idempotencyKey ?? '').trim();
    this.db
      .prepare('UPDATE plans SET confirmed_by = ?, confirmed_at = ? WHERE idempotency_key = ?')
      .run(confirmation.confirmed_by, confirmation.confirmed_at, key);
    this.patchResultJson(key, {
      confirmed_by: confirmation.confirmed_by,
      confirmed_at: confirmation.confirmed_at,
    });
  }

  /** 按幂等键查一条。 */
  findPlanByKey(idempotencyKey: string): PlanIdempotencyRecord | undefined {
    const key = (idempotencyKey ?? '').trim();
    if (key === '') return undefined;
    const row = this.db.prepare('SELECT * FROM plans WHERE idempotency_key = ?').get(key) as
      | PlanRow
      | undefined;
    return row ? toRecord(row) : undefined;
  }

  /** 某台次的全部幂等台账（按版本号升序）。 */
  listPlansByCase(caseId: string): PlanIdempotencyRecord[] {
    const id = (caseId ?? '').trim();
    if (id === '') return [];
    const rows = this.db
      .prepare('SELECT * FROM plans WHERE case_id = ? ORDER BY plan_version')
      .all(id) as PlanRow[];
    return rows.map(toRecord);
  }

  /** 某台次上过几份方案（幂等键维度）。 */
  countPlansByCase(caseId: string): number {
    const id = (caseId ?? '').trim();
    if (id === '') return 0;
    const row = this.db.prepare('SELECT COUNT(*) AS total FROM plans WHERE case_id = ?').get(id) as
      | { total: number }
      | undefined;
    return row?.total ?? 0;
  }

  /** 首次提交结果快照；没有或还没完成返回 null。 */
  getFirstResult(idempotencyKey: string): PlanSubmissionResult | null {
    const record = this.findPlanByKey(idempotencyKey);
    return record ? parseResult(record) : null;
  }

  /** 私有：抢占用。返回 true = 抢到（本次首次），false = 有人抢先。 */
  private tryInsert(
    key: string,
    caseId: string,
    planVersion: number,
    digest: string,
    actor: string,
    at: string,
  ): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db
        .prepare(
          `INSERT INTO plans
             (idempotency_key, case_id, plan_version, claim_state, content_digest,
              first_seen_at, last_seen_at, submitted_by, submission_count)
           VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, 1)
           ON CONFLICT(idempotency_key) DO NOTHING`,
        )
        .run(key, caseId, planVersion, digest, at, at, actor);
      this.db.exec('COMMIT');
      return Number(result.changes) > 0;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 回滚本身失败时保留原始错误，不覆盖根因。
      }
      throw error;
    }
  }

  /** 私有：重复投递计数 +1（首次结果本身不被改动，`first_seen_at` 也不动）。 */
  private bumpSubmissionCount(key: string, at: string): void {
    this.db
      .prepare('UPDATE plans SET submission_count = submission_count + 1, last_seen_at = ? WHERE idempotency_key = ?')
      .run(at, key);
  }

  /** 私有：把回执 / 确认补进首次结果快照（回放时读的是快照，不是散列）。 */
  private patchResultJson(key: string, patch: Partial<PlanSubmissionResult>): void {
    const record = this.findPlanByKey(key);
    if (!record?.result_json) return;
    let current: PlanSubmissionResult;
    try {
      current = JSON.parse(record.result_json) as PlanSubmissionResult;
    } catch {
      return;
    }
    const merged = { ...current, ...patch };
    this.db.prepare('UPDATE plans SET result_json = ? WHERE idempotency_key = ?').run(JSON.stringify(merged), key);
  }
}

function toRecord(row: PlanRow): PlanIdempotencyRecord {
  return {
    idempotency_key: row.idempotency_key,
    case_id: row.case_id,
    plan_version: row.plan_version,
    claim_state: row.claim_state as PlanClaimState,
    content_digest: row.content_digest,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
    completed_at: row.completed_at,
    submitted_by: row.submitted_by,
    receipt_code: row.receipt_code,
    receipt_status: row.receipt_status,
    receipt_error_code: row.receipt_error_code,
    confirmed_by: row.confirmed_by,
    confirmed_at: row.confirmed_at,
    result_json: row.result_json,
    submission_count: row.submission_count,
  };
}

function parseResult(record: PlanIdempotencyRecord): PlanSubmissionResult | null {
  if (!record.result_json) return null;
  try {
    return JSON.parse(record.result_json) as PlanSubmissionResult;
  } catch {
    return null;
  }
}
