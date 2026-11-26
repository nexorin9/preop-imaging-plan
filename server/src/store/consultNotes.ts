/**
 * 术前讨论结论的**本地台账**与**待写队列**（R2 的落点）。
 *
 * 一句话职责：**「结论到底记进病历了没有」这件事，落在库里，不在内存里。**
 *
 * 两张表分工：
 * - `consult_notes`（台账）：**已记入病历**的结论一行一条。主键是回执里的
 *   `consult_note_id`——它是院内给的那张病历的凭据，本地只存一份副本。
 *   台账里查得到，才算「已记入」（条款 R2 的口径）；
 * - `consult_note_queue`（待写队列）：**还没记进去**的结论，一行一个幂等键
 *   （`consult/{case_id}/{plan_version}`）。同一版结论重复入队只会命中同一行，
 *   天然不会出现「第二份结论」。
 *
 * 为什么失败不报错、而是排队：
 * 结论回写失败多半是院内接口在忙、不是谁做错了。术者这时已经站在手术台边上了，
 * 让他等一个接口恢复不现实。所以结论进队列、界面标「待写」，
 * **方案确认与开台照常**（理由见 `rules/hints.ts` 的 R2 说明）。
 *
 * 与 `store/writebackQueue.ts` 的分工：那张表排的是**方案挂回排台**，
 * 这张表排的是**讨论结论记入病历**——两件事的失败后果不一样，不混一张表。
 *
 * 表结构（与方案状态、审计表共用同一个库文件）：
 * - `consult_notes`：已记入病历的结论台账；
 * - `consult_note_queue`：待写队列。
 */

import { openDatabase } from './db.ts';
import { ensureSchema } from './migrate.ts';
import { appendAuditRow, ensureAuditSchema } from './audit.ts';
import type { AuditEntryInput } from '../domain/audit.ts';

/** 待写队列状态。 */
export type ConsultNoteQueueState = 'pending' | 'retrying' | 'succeeded' | 'dead';

/** 待写队列状态取值清单。 */
export const CONSULT_NOTE_QUEUE_STATES: readonly ConsultNoteQueueState[] = [
  'pending',
  'retrying',
  'succeeded',
  'dead',
];

/** 待写队列状态中文标签（台次板徽标与命令行报告共用）。 */
export const CONSULT_NOTE_QUEUE_STATE_LABELS: Record<ConsultNoteQueueState, string> = {
  pending: '待投递',
  retrying: '投递中',
  succeeded: '已记入病历',
  dead: '进死信待人工处理',
};

/** 台账里的一行（已记入病历的结论）。 */
export interface ConsultNoteRecord {
  /** 回执里的病历号（主键）。 */
  consult_note_id: string;
  case_id: string;
  plan_version: number;
  /** 结论正文。 */
  conclusion: string;
  surgeon_code: string | null;
  /** 院内记录的记入时间。 */
  recorded_at: string;
  /** 来源：live = 院内真实回执；manual = 人工补记；replay = 重放送达。 */
  source: 'live' | 'manual' | 'replay';
  /** 幂等键（= `consult/{case_id}/{plan_version}`）。 */
  idempotency_key: string;
  /** 结论条目数。 */
  entry_count: number;
  /** 本地落库时间。 */
  created_at: string;
}

/** 库里的一行待写队列记录。 */
export interface ConsultNoteQueueRecord {
  /** 行标识（= 幂等键）。 */
  queue_id: string;
  case_id: string;
  plan_version: number;
  idempotency_key: string;
  queue_state: ConsultNoteQueueState;
  attempt_count: number;
  retry_count: number;
  max_retries: number;
  next_attempt_at: string | null;
  last_error_code: string | null;
  last_http_status: number | null;
  /** 待送出的结论体（JSON 原文，重投时原样送出）。 */
  payload_json: string;
  entry_count: number;
  conclusion: string;
  enqueued_at: string;
  updated_at: string;
  last_attempt_at: string | null;
  succeeded_at: string | null;
  dead_at: string | null;
  dead_reason: string | null;
}

export interface ConsultNoteStoreOptions {
  /** 数据库文件路径；缺省取环境变量 `PREOP_DB_PATH`，再缺省为内存库。 */
  path?: string;
  /** 时钟注入（测试用）。 */
  now?: () => string;
}

/** 落台账的输入。 */
export interface RecordConsultNoteInput {
  /** 回执里的病历号。 */
  consult_note_id: string;
  case_id: string;
  plan_version: number;
  conclusion: string;
  surgeon_code?: string | null;
  /** 院内记录的记入时间；缺省取本地时间。 */
  recorded_at?: string | null;
  source?: 'live' | 'manual' | 'replay';
  idempotency_key: string;
  entry_count: number;
  /** 审计操作人。 */
  actor?: string | null;
}

/** 落台账的结果。 */
export interface RecordConsultNoteResult {
  record: ConsultNoteRecord;
  /** true = 首次落库；false = 命中既有行（重复送达，不新建第二条）。 */
  first_record: boolean;
}

/** 入队输入。 */
export interface EnqueueConsultNoteInput {
  idempotency_key: string;
  case_id: string;
  plan_version: number;
  /** 待送出的结论体（JSON 字符串）。 */
  payload_json: string;
  conclusion: string;
  entry_count: number;
  max_retries?: number;
  /** 第一次失败的原因（写清是超时、网络还是契约不成立）。 */
  last_error_code?: string | null;
  last_http_status?: number | null;
  /** 审计操作人。 */
  actor?: string | null;
}

/** 入队结果。 */
export interface EnqueueConsultNoteResult {
  record: ConsultNoteQueueRecord;
  /** true = 首次入队；false = 命中既有行。 */
  first_enqueue: boolean;
}

/** 队列行可改字段。 */
export interface ConsultNoteQueuePatch {
  queue_state?: ConsultNoteQueueState;
  attempt_count?: number;
  retry_count?: number;
  next_attempt_at?: string | null;
  last_error_code?: string | null;
  last_http_status?: number | null;
  last_attempt_at?: string | null;
  succeeded_at?: string | null;
  dead_at?: string | null;
  dead_reason?: string | null;
}

interface ConsultNoteRow {
  consult_note_id: string;
  case_id: string;
  plan_version: number;
  conclusion: string;
  surgeon_code: string | null;
  recorded_at: string;
  source: string;
  idempotency_key: string;
  entry_count: number;
  created_at: string;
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
  payload_json: string;
  entry_count: number;
  conclusion: string;
  enqueued_at: string;
  updated_at: string;
  last_attempt_at: string | null;
  succeeded_at: string | null;
  dead_at: string | null;
  dead_reason: string | null;
}

function toRecord(row: ConsultNoteRow): ConsultNoteRecord {
  return {
    consult_note_id: row.consult_note_id,
    case_id: row.case_id,
    plan_version: row.plan_version,
    conclusion: row.conclusion,
    surgeon_code: row.surgeon_code,
    recorded_at: row.recorded_at,
    source: row.source as ConsultNoteRecord['source'],
    idempotency_key: row.idempotency_key,
    entry_count: row.entry_count,
    created_at: row.created_at,
  };
}

function toQueueRecord(row: QueueRow): ConsultNoteQueueRecord {
  return {
    queue_id: row.queue_id,
    case_id: row.case_id,
    plan_version: row.plan_version,
    idempotency_key: row.idempotency_key,
    queue_state: row.queue_state as ConsultNoteQueueState,
    attempt_count: row.attempt_count,
    retry_count: row.retry_count,
    max_retries: row.max_retries,
    next_attempt_at: row.next_attempt_at,
    last_error_code: row.last_error_code,
    last_http_status: row.last_http_status,
    payload_json: row.payload_json,
    entry_count: row.entry_count,
    conclusion: row.conclusion,
    enqueued_at: row.enqueued_at,
    updated_at: row.updated_at,
    last_attempt_at: row.last_attempt_at,
    succeeded_at: row.succeeded_at,
    dead_at: row.dead_at,
    dead_reason: row.dead_reason,
  };
}

/**
 * 术前讨论结论 store：台账 + 待写队列。
 *
 * 生命周期：`recordConsultNote`（已记入病历）↔ `enqueuePending`（未记入，排队）。
 * 两个动作都写审计行：内审常问「这份讨论结论到底有没有进病历」。
 */
export class ConsultNoteStore {
  private readonly db: ReturnType<typeof openDatabase>;
  private readonly now: () => string;

  constructor(options: ConsultNoteStoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.db = openDatabase(options.path);
    // 建表交给版本化迁移（DDL 唯一真源在 store/schema.ts）。
    ensureSchema(this.db);
    // 审计表与这两张表落在同一个连接上：台账行 / 队列行与审计行同事务落库。
    ensureAuditSchema(this.db);
  }

  /** 落一条「已记入病历」的结论（幂等：同 `consult_note_id` 不写第二条）。 */
  recordConsultNote(input: RecordConsultNoteInput): RecordConsultNoteResult {
    const noteId = (input.consult_note_id ?? '').trim();
    if (noteId === '') {
      throw new Error('CONSULT_NOTE_ID_MISSING：回执里没有 consult_note_id，不能落台账');
    }
    const at = this.now();
    const existing = this.db
      .prepare('SELECT * FROM consult_notes WHERE consult_note_id = ?')
      .get(noteId) as ConsultNoteRow | undefined;
    if (existing) {
      return { record: toRecord(existing), first_record: false };
    }

    const record: ConsultNoteRecord = {
      consult_note_id: noteId,
      case_id: (input.case_id ?? '').trim(),
      plan_version: input.plan_version,
      conclusion: (input.conclusion ?? '').trim(),
      surgeon_code: input.surgeon_code ?? null,
      recorded_at: (input.recorded_at ?? '').trim() || at,
      source: input.source ?? 'live',
      idempotency_key: (input.idempotency_key ?? '').trim(),
      entry_count: input.entry_count ?? 0,
      created_at: at,
    };

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO consult_notes
             (consult_note_id, case_id, plan_version, conclusion, surgeon_code,
              recorded_at, source, idempotency_key, entry_count, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.consult_note_id,
          record.case_id,
          record.plan_version,
          record.conclusion,
          record.surgeon_code,
          record.recorded_at,
          record.source,
          record.idempotency_key,
          record.entry_count,
          record.created_at,
        );
      const audit: AuditEntryInput = {
        case_id: record.case_id,
        plan_version: record.plan_version,
        action: 'consult_note',
        event: 'consult_note_recorded',
        actor: (input.actor ?? '').trim() || record.surgeon_code || 'system',
        actor_role: 'system',
        idempotency_key: record.idempotency_key,
        receipt_code: record.consult_note_id,
        note: `术前讨论结论已记入病历（${record.consult_note_id}）`,
        created_at: at,
      };
      appendAuditRow(this.db, audit, () => at);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }

    const row = this.db
      .prepare('SELECT * FROM consult_notes WHERE consult_note_id = ?')
      .get(noteId) as ConsultNoteRow;
    return { record: toRecord(row), first_record: true };
  }

  /** 查某台次某一版的结论台账。 */
  findConsultNote(caseId: string, planVersion: number): ConsultNoteRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM consult_notes WHERE case_id = ? AND plan_version = ?')
      .get((caseId ?? '').trim(), planVersion) as ConsultNoteRow | undefined;
    return row ? toRecord(row) : undefined;
  }

  /** 某台次某一版的结论是否已记入病历（台账里查得到才算）。 */
  hasConsultNote(caseId: string, planVersion: number): boolean {
    return this.findConsultNote(caseId, planVersion) !== undefined;
  }

  /** 台账行数（报告与测试用）。 */
  countNotes(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM consult_notes').get() as { n: number };
    return row.n;
  }

  /** 把一条未记入的结论放进待写队列（幂等：同幂等键不新建第二行）。 */
  enqueuePending(input: EnqueueConsultNoteInput): EnqueueConsultNoteResult {
    const key = (input.idempotency_key ?? '').trim();
    if (key === '') {
      throw new Error('CONSULT_NOTE_KEY_MISSING：待写队列的幂等键为空');
    }
    const existing = this.db
      .prepare('SELECT * FROM consult_note_queue WHERE idempotency_key = ?')
      .get(key) as QueueRow | undefined;
    if (existing) {
      return { record: toQueueRecord(existing), first_enqueue: false };
    }

    const at = this.now();
    const record: ConsultNoteQueueRecord = {
      queue_id: key,
      case_id: (input.case_id ?? '').trim(),
      plan_version: input.plan_version,
      idempotency_key: key,
      queue_state: 'pending',
      attempt_count: 0,
      retry_count: 0,
      max_retries: input.max_retries ?? 3,
      next_attempt_at: at,
      last_error_code: input.last_error_code ?? null,
      last_http_status: input.last_http_status ?? null,
      payload_json: input.payload_json,
      entry_count: input.entry_count ?? 0,
      conclusion: (input.conclusion ?? '').trim(),
      enqueued_at: at,
      updated_at: at,
      last_attempt_at: null,
      succeeded_at: null,
      dead_at: null,
      dead_reason: null,
    };

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO consult_note_queue
             (queue_id, case_id, plan_version, idempotency_key, queue_state,
              attempt_count, retry_count, max_retries, next_attempt_at,
              last_error_code, last_http_status, payload_json, entry_count,
              conclusion, enqueued_at, updated_at, last_attempt_at,
              succeeded_at, dead_at, dead_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.queue_id,
          record.case_id,
          record.plan_version,
          record.idempotency_key,
          record.queue_state,
          record.attempt_count,
          record.retry_count,
          record.max_retries,
          record.next_attempt_at,
          record.last_error_code,
          record.last_http_status,
          record.payload_json,
          record.entry_count,
          record.conclusion,
          record.enqueued_at,
          record.updated_at,
          record.last_attempt_at,
          record.succeeded_at,
          record.dead_at,
          record.dead_reason,
        );
      const audit: AuditEntryInput = {
        case_id: record.case_id,
        plan_version: record.plan_version,
        action: 'consult_note',
        event: 'consult_note_pending',
        actor: (input.actor ?? '').trim() || 'system',
        actor_role: 'system',
        idempotency_key: record.idempotency_key,
        note: `术前讨论结论待写（${record.last_error_code ?? '未回执'}）`,
        created_at: at,
      };
      appendAuditRow(this.db, audit, () => at);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }

    const row = this.db
      .prepare('SELECT * FROM consult_note_queue WHERE idempotency_key = ?')
      .get(key) as QueueRow;
    return { record: toQueueRecord(row), first_enqueue: true };
  }

  /** 按幂等键查队列行。 */
  getQueue(idempotencyKey: string): ConsultNoteQueueRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM consult_note_queue WHERE idempotency_key = ?')
      .get((idempotencyKey ?? '').trim()) as QueueRow | undefined;
    return row ? toQueueRecord(row) : undefined;
  }

  /** 列队列（可按状态筛）。 */
  listQueue(state?: ConsultNoteQueueState): ConsultNoteQueueRecord[] {
    const rows = (
      state
        ? this.db
            .prepare('SELECT * FROM consult_note_queue WHERE queue_state = ? ORDER BY queue_id')
            .all(state)
        : this.db.prepare('SELECT * FROM consult_note_queue ORDER BY queue_id').all()
    ) as QueueRow[];
    return rows.map(toQueueRecord);
  }

  /** 推进队列行。 */
  patchQueue(idempotencyKey: string, patch: ConsultNoteQueuePatch): ConsultNoteQueueRecord {
    const key = (idempotencyKey ?? '').trim();
    const current = this.getQueue(key);
    if (!current) {
      throw new Error(`CONSULT_NOTE_QUEUE_NOT_FOUND：待写队列里没有 ${key}`);
    }
    const next: ConsultNoteQueueRecord = {
      ...current,
      ...patch,
      updated_at: this.now(),
    };
    this.db
      .prepare(
        `UPDATE consult_note_queue
            SET queue_state = ?, attempt_count = ?, retry_count = ?, next_attempt_at = ?,
                last_error_code = ?, last_http_status = ?, last_attempt_at = ?,
                succeeded_at = ?, dead_at = ?, dead_reason = ?, updated_at = ?
          WHERE idempotency_key = ?`,
      )
      .run(
        next.queue_state,
        next.attempt_count,
        next.retry_count,
        next.next_attempt_at,
        next.last_error_code,
        next.last_http_status,
        next.last_attempt_at,
        next.succeeded_at,
        next.dead_at,
        next.dead_reason,
        next.updated_at,
        key,
      );
    return next;
  }

  /** 队列行数（报告与测试用）。 */
  countQueue(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM consult_note_queue').get() as {
      n: number;
    };
    return row.n;
  }

  /** 关闭连接（脚本与测试收尾用）。 */
  close(): void {
    this.db.close();
  }
}
