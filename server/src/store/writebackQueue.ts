/**
 * 写回队列 store：待写回条目的落库与读取。
 *
 * 一句话职责：**「这一版方案还没挂回台次」这件事，落在库里，不在内存里。**
 *
 * 为什么要落库（而不是内存数组）：
 * 1. **进程重启不丢**。写回是院内业务状态变更，服务重启、发布、机器重启都可能在
 *    投递途中发生；条目只在内存里就等于「这一版方案没人再投了」——
 *    术者以为挂回去了，器械岗按一份不存在的方案备料。
 * 2. **重投不产生第二份**。队列行的主键就是**幂等键**
 *    （`plan/{case_id}/{plan_version}`）：同一版方案重复入队只会命中同一行，
 *    天然不会出现「第二份方案」。
 * 3. **退避时刻要跨进程对齐**。`next_attempt_at` 落在行里，
 *    重启后仍然按原来的时刻表退避，不会因为重启就立刻重投一轮。
 *
 * 与其它 store 的分工：
 * - `store/planStates.ts` 存**方案状态**（走到哪一步）；
 * - `store/planIdempotency.ts` 存**同一次提交只算一次**（首次结果回放）；
 * - 本表存**还没送出去的那一份**（队列位置 + 退避时刻 + 最后一次错在哪）。
 *
 * 表结构（与测量 store、方案状态 store 共用同一个库文件）：
 * - `writeback_queue`：待写回队列，一行 = 一个幂等键。
 */

import { openDatabase } from './db.ts';
import { ensureSchema } from './migrate.ts';
import { appendAuditRow, ensureAuditSchema } from './audit.ts';
import type { AuditEntryInput } from '../domain/audit.ts';

/** 队列状态。 */
export type WritebackQueueState = 'pending' | 'retrying' | 'succeeded' | 'dead';

/** 队列状态取值清单。 */
export const WRITEBACK_QUEUE_STATES: readonly WritebackQueueState[] = [
  'pending',
  'retrying',
  'succeeded',
  'dead',
];

/** 队列状态中文标签（台次板徽标与命令行报告共用）。 */
export const WRITEBACK_QUEUE_STATE_LABELS: Record<WritebackQueueState, string> = {
  pending: '待投递',
  retrying: '投递中',
  succeeded: '已挂回台次',
  dead: '进死信待人工处理',
};

/** 库里的一行队列记录。 */
export interface WritebackQueueRecord {
  /** 行标识（= 幂等键）。 */
  queue_id: string;
  case_id: string;
  plan_version: number;
  idempotency_key: string;
  queue_state: WritebackQueueState;
  /** 已发出的请求次数（含首次投递）。 */
  attempt_count: number;
  /** 已进入退避的次数（= 已安排过的重投次数）。 */
  retry_count: number;
  /** 本行允许的重试上限（入队时写死，之后不随全局配置漂移）。 */
  max_retries: number;
  /** 下次可投递时刻（ISO）；null = 现在就可投递。 */
  next_attempt_at: string | null;
  last_error_code: string | null;
  last_http_status: number | null;
  last_receipt_code: string | null;
  /** 待写回的方案体（JSON 原文，重投时原样送出）。 */
  payload_json: string;
  entry_count: number;
  confirmed_by: string | null;
  confirmed_at: string | null;
  enqueued_at: string;
  updated_at: string;
  last_attempt_at: string | null;
  succeeded_at: string | null;
  dead_at: string | null;
  /** 进死信的原因（中文）。 */
  dead_reason: string | null;
  /** 方案状态联动失败时的说明（如写回成功但状态机推进被拒）。 */
  plan_state_error: string | null;
}

export interface WritebackQueueStoreOptions {
  /** 数据库文件路径；缺省取环境变量 `PREOP_DB_PATH`，再缺省为内存库。 */
  path?: string;
  /** 时钟注入（测试用，保证退避时刻可复现）。 */
  now?: () => string;
}

/** 入队输入。 */
export interface WritebackQueueEnqueueInput {
  /** 幂等键（= `plan/{case_id}/{plan_version}`，行主键）。 */
  idempotency_key: string;
  case_id: string;
  plan_version: number;
  /** 待写回的方案体（JSON 字符串）。 */
  payload_json: string;
  /** 条目数（报告与界面用）。 */
  entry_count: number;
  /** 本行允许的重试上限。 */
  max_retries: number;
  /** 术者确认人（写回成功推进方案状态时要用）。 */
  confirmed_by?: string | null;
  /** 术者确认时间。 */
  confirmed_at?: string | null;
  /** 入队时刻（ISO）。 */
  at?: string;
  /** 首次可投递时刻（ISO）；缺省与入队时刻相同。 */
  next_attempt_at?: string | null;
}

/** 入队结果。 */
export interface WritebackQueueEnqueueResult {
  /** 队列行。 */
  record: WritebackQueueRecord;
  /** true = 本次首次入队；false = 命中既有行（同键重复入队，不新建）。 */
  first_enqueue: boolean;
}

interface QueueRow {
  queue_id: string;
  case_id: string;
  plan_version: number;
  idempotency_key: string;
  queue_state: string;
  attempt_count: number;
  retry_count: number;
  max_retries: number;
  next_attempt_at: string | null;
  last_error_code: string | null;
  last_http_status: number | null;
  last_receipt_code: string | null;
  payload_json: string;
  entry_count: number;
  confirmed_by: string | null;
  confirmed_at: string | null;
  enqueued_at: string;
  updated_at: string;
  last_attempt_at: string | null;
  succeeded_at: string | null;
  dead_at: string | null;
  dead_reason: string | null;
  plan_state_error: string | null;
}

/** 队列行可改字段。 */
export interface WritebackQueuePatch {
  queue_state?: WritebackQueueState;
  attempt_count?: number;
  retry_count?: number;
  next_attempt_at?: string | null;
  last_error_code?: string | null;
  last_http_status?: number | null;
  last_receipt_code?: string | null;
  last_attempt_at?: string | null;
  succeeded_at?: string | null;
  dead_at?: string | null;
  dead_reason?: string | null;
  plan_state_error?: string | null;
  confirmed_by?: string | null;
  confirmed_at?: string | null;
}

/** 认领「卡在投递中」的队列行时的输入。 */
export interface WritebackQueueRecoveryInput {
  /** 判定「卡住」的时长阈值（毫秒）：上次发出请求距今超过它即视为上个进程已退出。 */
  stale_after_ms: number;
  /** 判定时刻（ISO）；缺省取 store 的时钟。 */
  at?: string;
  /** 操作人（审计要回答「谁续跑的」）。 */
  actor?: string;
}

/** 一条被续跑的队列行。 */
export interface WritebackQueueRecovery {
  queue_id: string;
  case_id: string;
  plan_version: number;
  idempotency_key: string;
  /** 上次发出请求的时刻。 */
  last_attempt_at: string | null;
  /** 卡住的时长（毫秒）。 */
  stuck_ms: number;
  /** 已发出的请求次数（续跑**不清零**：崩溃不是一次新的退避重试）。 */
  attempt_count: number;
  /** 已排过的退避次数（续跑**不清零**）。 */
  retry_count: number;
  /** 续跑后的队列状态。 */
  queue_state: WritebackQueueState;
  /** 下次可投递时刻。 */
  next_attempt_at: string | null;
}

/**
 * 写回队列 store。
 *
 * 生命周期：`enqueue`（入队，幂等）→ `claimDue`（取出到期项）→
 * `patch`（推进队列状态）→ `listByState` / `listDead`（查队列与死信）。
 */
export class WritebackQueueStore {
  private readonly db: ReturnType<typeof openDatabase>;
  private readonly now: () => string;

  constructor(options: WritebackQueueStoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.db = openDatabase(options.path);
    // 建表交给版本化迁移（DDL 唯一真源在 store/schema.ts）。
    ensureSchema(this.db);
    // 审计表与队列表落在**同一个连接**上：队列行与审计行同事务落库，
    // 审计写不进去就整体回滚——不留「只有一半有审计的动作」。
    ensureAuditSchema(this.db);
  }

  /** 关闭底层连接（测试收尾与进程退出用）。 */
  close(): void {
    this.db.close();
  }

  /** 底层连接（写审计行用——审计与队列行落在同一个库文件里）。 */
  get connection(): ReturnType<typeof openDatabase> {
    return this.db;
  }

  /**
   * 入队（**幂等**）。
   *
   * 同一幂等键重复入队：命中既有行，**不新建**（这就是「重试不产生第二份方案」
   * 在队列层的落点——主键就是幂等键，数据库层面挡死）。
   */
  enqueue(input: WritebackQueueEnqueueInput): WritebackQueueEnqueueResult {
    return enqueueWritebackRow(this.db, input, this.now);
  }

  /** 按幂等键查一行。 */
  findByKey(idempotencyKey: string): WritebackQueueRecord | undefined {
    return findQueueRowByKey(this.db, idempotencyKey);
  }

  /** 按队列行标识查一行（行标识即幂等键）。 */
  get(queueId: string): WritebackQueueRecord | undefined {
    return this.findByKey(queueId);
  }

  /** 列出某台次的全部队列行（按版本号升序）。 */
  listByCase(caseId: string): WritebackQueueRecord[] {
    const id = (caseId ?? '').trim();
    if (id === '') return [];
    const rows = this.db
      .prepare('SELECT * FROM writeback_queue WHERE case_id = ? ORDER BY plan_version')
      .all(id) as QueueRow[];
    return rows.map(toRecord);
  }

  /** 按状态列出队列行。 */
  listByState(state: WritebackQueueState): WritebackQueueRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM writeback_queue WHERE queue_state = ? ORDER BY enqueued_at, queue_id')
      .all(state) as QueueRow[];
    return rows.map(toRecord);
  }

  /** 列出全部队列行。 */
  listAll(): WritebackQueueRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM writeback_queue ORDER BY enqueued_at, queue_id')
      .all() as QueueRow[];
    return rows.map(toRecord);
  }

  /**
   * 取出**到期**的待投递项（`pending` 且 `next_attempt_at` 已到）。
   *
   * 到期判定用行里的 `next_attempt_at` 与当前时刻比较——
   * 退避时刻落在行里，进程重启不会打乱节奏。
   */
  listDue(nowIso?: string): WritebackQueueRecord[] {
    const at = nowIso ?? this.now();
    const atMs = Date.parse(at);
    const rows = this.db
      .prepare("SELECT * FROM writeback_queue WHERE queue_state = 'pending' ORDER BY enqueued_at, queue_id")
      .all() as QueueRow[];
    return rows
      .filter((row) => {
        if (row.next_attempt_at === null) return true;
        const dueMs = Date.parse(row.next_attempt_at);
        return Number.isFinite(dueMs) ? dueMs <= atMs : true;
      })
      .map(toRecord);
  }

  /**
   * 改队列行的状态字段。
   *
   * 只改**明确给出的**字段；没给的字段一律保持原样
   * （避免一次局部更新把 `next_attempt_at` 之类抹成 null）。
   */
  patch(queueId: string, patch: WritebackQueuePatch): WritebackQueueRecord {
    const key = (queueId ?? '').trim();
    const existing = this.findByKey(key);
    if (!existing) {
      throw new Error(`找不到队列行「${key}」，无法更新`);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.applyPatch(existing, patch);
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 回滚本身失败时保留原始错误，不覆盖根因。
      }
      throw error;
    }
    return this.findByKey(key) as WritebackQueueRecord;
  }

  /**
   * 改队列行并**同事务**写一行审计。
   *
   * 与 `store/planStates.ts` 同一条纪律：**队列行与审计行同生共死**——
   * 审计写不进去就整体回滚，不留「队列推进了但没人知道」的半拉子状态。
   * 队列行卡在 `retrying` 比漏一行审计更糟（条目会永远卡住没人再投），
   * 所以审计是**同事务**而不是「事后补」。
   */
  patchWithAudit(
    queueId: string,
    patch: WritebackQueuePatch,
    auditEntry: AuditEntryInput | null,
  ): WritebackQueueRecord {
    const key = (queueId ?? '').trim();
    const existing = this.findByKey(key);
    if (!existing) {
      throw new Error(`找不到队列行「${key}」，无法更新`);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.applyPatch(existing, patch);
      if (auditEntry) {
        appendAuditRow(this.db, auditEntry, this.now);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 回滚本身失败时保留原始错误，不覆盖根因。
      }
      throw error;
    }
    return this.findByKey(key) as WritebackQueueRecord;
  }

  /** 私有：把补丁落到行上（调用方负责事务边界）。 */
  private applyPatch(existing: WritebackQueueRecord, patch: WritebackQueuePatch): void {
    const key = existing.queue_id;
    const at = this.now();
    this.db
      .prepare(
        `UPDATE writeback_queue
            SET queue_state = ?, attempt_count = ?, retry_count = ?, next_attempt_at = ?,
                last_error_code = ?, last_http_status = ?, last_receipt_code = ?,
                last_attempt_at = ?, succeeded_at = ?, dead_at = ?, dead_reason = ?,
                plan_state_error = ?, confirmed_by = ?, confirmed_at = ?, updated_at = ?
          WHERE queue_id = ?`,
      )
      .run(
        patch.queue_state ?? existing.queue_state,
        patch.attempt_count ?? existing.attempt_count,
        patch.retry_count ?? existing.retry_count,
        patch.next_attempt_at === undefined ? existing.next_attempt_at : patch.next_attempt_at,
        patch.last_error_code === undefined ? existing.last_error_code : patch.last_error_code,
        patch.last_http_status === undefined ? existing.last_http_status : patch.last_http_status,
        patch.last_receipt_code === undefined ? existing.last_receipt_code : patch.last_receipt_code,
        patch.last_attempt_at === undefined ? existing.last_attempt_at : patch.last_attempt_at,
        patch.succeeded_at === undefined ? existing.succeeded_at : patch.succeeded_at,
        patch.dead_at === undefined ? existing.dead_at : patch.dead_at,
        patch.dead_reason === undefined ? existing.dead_reason : patch.dead_reason,
        patch.plan_state_error === undefined ? existing.plan_state_error : patch.plan_state_error,
        patch.confirmed_by === undefined ? existing.confirmed_by : patch.confirmed_by,
        patch.confirmed_at === undefined ? existing.confirmed_at : patch.confirmed_at,
        at,
        key,
      );
  }

  /**
   * 认领**卡在「投递中」的队列行**（进程中断续跑）。
   *
   * 为什么要这条：写回投递的顺序是「先占住这一行（pending → retrying），
   * 再发请求」。进程在发请求途中退出时，这一行就停在 `retrying`——
   * 没有别的进程会再推它，等于**这份方案永远送不出去**，而术者以为
   * 它已经挂回台次了。器械岗按一份不存在的方案备料，是最坏的结果。
   *
   * 口径：
   * - **只认「卡住」**：上次发出请求距今超过 `stale_after_ms` 才认领，
   *   正在投递中的行（另一个进程还活着）不会被抢；
   * - **不清零计数**：`attempt_count` 与 `retry_count` 原样保留——
   *   崩溃不是一次新的退避重试，不能靠反复崩溃把重试上限刷穿；
   * - **退回「待投递」而不是直接投递**：续跑只把行放回队列，
   *   真正再投一次仍走正常的投递流程（仍带同一把幂等键）；
   * - **同事务写审计**：续跑这件事要能被内审看见（「谁在何时把哪一行
   *   从投递中接了回来」）。
   */
  recoverStuckRetrying(input: WritebackQueueRecoveryInput): WritebackQueueRecovery[] {
    const at = input.at ?? this.now();
    const atMs = Date.parse(at);
    const staleAfterMs = Math.max(0, Math.trunc(input.stale_after_ms));
    const actor = (input.actor ?? 'writeback-queue').trim() || 'writeback-queue';

    const stuck = this.listByState('retrying').filter((row) => {
      if (row.last_attempt_at === null) return true;
      const lastMs = Date.parse(row.last_attempt_at);
      if (!Number.isFinite(lastMs)) return true;
      return atMs - lastMs >= staleAfterMs;
    });

    const recovered: WritebackQueueRecovery[] = [];
    for (const row of stuck) {
      const stuckMs = row.last_attempt_at === null ? 0 : Math.max(0, atMs - Date.parse(row.last_attempt_at));
      const updated = this.patchWithAudit(
        row.queue_id,
        {
          queue_state: 'pending',
          next_attempt_at: at,
        },
        {
          case_id: row.case_id,
          plan_version: row.plan_version,
          action: 'writeback',
          event: 'writeback_queue_recovered',
          actor,
          actor_role: 'system',
          from_status: 'retrying',
          to_status: 'pending',
          idempotency_key: row.idempotency_key,
          receipt_code: row.last_receipt_code,
          receipt_status: row.last_http_status,
          note:
            `进程中断后续跑：这一行在「投递中」停了 ${stuckMs} 毫秒（超过 ${staleAfterMs} 毫秒阈值），` +
            `退回「待投递」并按同一把幂等键重投（已发出 ${row.attempt_count} 次，退避 ${row.retry_count} 次，计数不清零）`,
          created_at: at,
        },
      );
      recovered.push({
        queue_id: updated.queue_id,
        case_id: updated.case_id,
        plan_version: updated.plan_version,
        idempotency_key: updated.idempotency_key,
        last_attempt_at: row.last_attempt_at,
        stuck_ms: stuckMs,
        attempt_count: updated.attempt_count,
        retry_count: updated.retry_count,
        queue_state: updated.queue_state,
        next_attempt_at: updated.next_attempt_at,
      });
    }
    return recovered;
  }

  /** 各状态的条数（报告与界面徽标用）。 */
  countByState(): Record<WritebackQueueState, number> {
    const counts: Record<WritebackQueueState, number> = {
      pending: 0,
      retrying: 0,
      succeeded: 0,
      dead: 0,
    };
    const rows = this.db
      .prepare('SELECT queue_state, COUNT(*) AS total FROM writeback_queue GROUP BY queue_state')
      .all() as Array<{ queue_state: string; total: number }>;
    for (const row of rows) {
      if ((WRITEBACK_QUEUE_STATES as readonly string[]).includes(row.queue_state)) {
        counts[row.queue_state as WritebackQueueState] = row.total;
      }
    }
    return counts;
  }

  /** 队列总条数。 */
  countAll(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS total FROM writeback_queue').get() as
      | { total: number }
      | undefined;
    return row?.total ?? 0;
  }
}

/**
 * 按幂等键查一行队列记录（模块级）。
 *
 * store 与 `store/repository.ts` 共用同一段查询——
 * 「队列里有没有这一份」只有一个口径，不能两处各查一遍。
 */
export function findQueueRowByKey(
  conn: ReturnType<typeof openDatabase>,
  idempotencyKey: string,
): WritebackQueueRecord | undefined {
  const key = (idempotencyKey ?? '').trim();
  if (key === '') return undefined;
  const row = conn.prepare('SELECT * FROM writeback_queue WHERE idempotency_key = ?').get(key) as
    | QueueRow
    | undefined;
  return row ? toRecord(row) : undefined;
}

/**
 * 入队（**幂等**，模块级实现）。
 *
 * 同一幂等键重复入队命中既有行、不新建——「重试不产生第二份方案」在队列层的落点：
 * 主键就是幂等键，数据库层面挡死，不靠应用层自觉。
 */
export function enqueueWritebackRow(
  conn: ReturnType<typeof openDatabase>,
  input: WritebackQueueEnqueueInput,
  now: () => string,
): WritebackQueueEnqueueResult {
  const key = (input.idempotency_key ?? '').trim();
  if (key === '') {
    throw new Error('入队必须带幂等键：队列行的主键就是幂等键');
  }
  const existing = findQueueRowByKey(conn, key);
  if (existing) {
    return { record: existing, first_enqueue: false };
  }
  const at = input.at ?? now();
  conn
    .prepare(
      `INSERT INTO writeback_queue
         (queue_id, case_id, plan_version, idempotency_key, queue_state,
          attempt_count, retry_count, max_retries, next_attempt_at,
          payload_json, entry_count, confirmed_by, confirmed_at,
          enqueued_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', 0, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      key,
      input.case_id,
      input.plan_version,
      key,
      input.max_retries,
      input.next_attempt_at ?? at,
      input.payload_json,
      input.entry_count,
      input.confirmed_by ?? null,
      input.confirmed_at ?? null,
      at,
      at,
    );
  return { record: findQueueRowByKey(conn, key) as WritebackQueueRecord, first_enqueue: true };
}

function toRecord(row: QueueRow): WritebackQueueRecord {
  return {
    queue_id: row.queue_id,
    case_id: row.case_id,
    plan_version: row.plan_version,
    idempotency_key: row.idempotency_key,
    queue_state: row.queue_state as WritebackQueueState,
    attempt_count: row.attempt_count,
    retry_count: row.retry_count,
    max_retries: row.max_retries,
    next_attempt_at: row.next_attempt_at,
    last_error_code: row.last_error_code,
    last_http_status: row.last_http_status,
    last_receipt_code: row.last_receipt_code,
    payload_json: row.payload_json,
    entry_count: row.entry_count,
    confirmed_by: row.confirmed_by,
    confirmed_at: row.confirmed_at,
    enqueued_at: row.enqueued_at,
    updated_at: row.updated_at,
    last_attempt_at: row.last_attempt_at,
    succeeded_at: row.succeeded_at,
    dead_at: row.dead_at,
    dead_reason: row.dead_reason,
    plan_state_error: row.plan_state_error,
  };
}
