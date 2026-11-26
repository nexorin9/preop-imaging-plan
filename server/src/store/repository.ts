/**
 * 存储层基础读写：**台次快照 upsert、方案版本追加、队列入队、审计追加**。
 *
 * 这一层是「界面与后台任务真正落库」的入口。
 * 上面那些 store（`planVersions` / `writebackQueue` / `audit` …）各有各的业务校验，
 * 底层 SQL 却是同一段——所以那段 SQL 抽成模块级函数放在各自的模块里，
 * 本文件**调用**它们，不另写一份。「同一份方案怎么落库」只能有一个口径，
 * 两处各写一遍，早晚会长成两个库。
 *
 * 四条纪律：
 *
 * 1. **连接由调用方给**。本层不自己开连接——
 *    事务边界、审计与业务同事务（WADO 那条纪律）都由调用方的连接决定。
 * 2. **台次快照不落患者姓名**（R7：明细默认不导出）。
 *    快照会进方案卡与导出，患者姓名不该出现在里面。
 * 3. **写入失败要能看懂**。统一抛 `RepositoryError`，带错误码与中文说明，
 *    界面拿得到能直接显示的话。
 * 4. **快照是外部事实，不是本系统的状态**。
 *    `cases.status` 原样留影排台那边的词表；本系统的状态机口径在 `case_states`。
 */

import type { DatabaseSync } from 'node:sqlite';
import type { AuditEntryInput, AuditRecord } from '../domain/audit.ts';
import type { CaseRecord, PlanEntry } from '../domain/types.ts';
import { appendAuditRow } from './audit.ts';
import {
  PlanVersionError,
  buildVersionIdempotencyKey,
  digestPlanEntries,
  nextPlanVersion,
} from '../domain/planVersion.ts';
import type { PlanVersionSummary } from '../domain/planVersion.ts';
import { listVersionRows, writePlanVersionRows } from './planVersions.ts';
import type { WritebackQueueEnqueueInput, WritebackQueueEnqueueResult, WritebackQueueRecord } from './writebackQueue.ts';
import { enqueueWritebackRow, findQueueRowByKey } from './writebackQueue.ts';
import { appendEventPartitionRow, recordPartitionWriteFailure } from './retention.ts';

/** 存储层错误码。 */
export const REPOSITORY_ERROR_CODES = [
  'REPOSITORY_CASE_ID_MISSING',
  'REPOSITORY_CASE_NOT_FOUND',
  'REPOSITORY_PLAN_VERSION_INVALID',
] as const;

export type RepositoryErrorCode = (typeof REPOSITORY_ERROR_CODES)[number];

/** 存储层错误：带错误码与面向用户的原因。 */
export class RepositoryError extends Error {
  readonly code: RepositoryErrorCode;

  constructor(code: RepositoryErrorCode, message: string) {
    super(message);
    this.name = 'RepositoryError';
    this.code = code;
  }
}

/** 库里的一行台次快照。 */
export interface CaseSnapshotRow {
  case_id: string;
  encounter_no: string;
  patient_id: string;
  dept_code: string;
  operation_level: string;
  body_part: string;
  scheduled_at: string;
  surgeon_code: string;
  surgeon_name: string;
  status: string;
  snapshot_at: string;
  updated_at: string;
}

/** 台次快照查询条件。 */
export interface CaseSnapshotFilter {
  /** 按快照状态过滤（排台那边的原样词表）。 */
  status?: string;
  /** 排台时间下界（含）。 */
  scheduled_from?: string;
  /** 排台时间上界（含）。 */
  scheduled_to?: string;
  /** 最多返回多少条。 */
  limit?: number;
}

/** 事件行（实时推送 T44 的事件流）。 */
export interface EventRow {
  event_id: number;
  event_type: string;
  case_id: string | null;
  plan_version: number | null;
  payload_json: string;
  created_by: string | null;
  occurred_at: string;
}

/** 事件查询条件。 */
export interface EventFilter {
  case_id?: string;
  event_type?: string;
  /** 只取比这个 id 大的（增量拉取）。 */
  after_id?: number;
  limit?: number;
}

/** 方案版本追加的输入。 */
export interface PlanVersionAppendInput {
  case_id: string;
  plan_version: number;
  entries: PlanEntry[];
  /** 提交人（工号）。 */
  actor: string;
  note?: string;
  /** 提交时刻（ISO）；缺省取当前时间。 */
  at?: string;
  /** 判据版本号（`rv-0001` 形态）。 */
  rule_set_version?: string;
}

/** 方案版本追加的结果。 */
export interface PlanVersionAppendResult {
  record: PlanVersionSummary;
  /** 本次写入的条目数。 */
  entry_count: number;
}

interface CaseSnapshotDbRow {
  case_id: string;
  encounter_no: string;
  patient_id: string;
  dept_code: string;
  operation_level: string;
  body_part: string;
  scheduled_at: string;
  surgeon_code: string;
  surgeon_name: string;
  status: string;
  snapshot_at: string;
  updated_at: string;
}

/**
 * 台次快照 upsert。
 *
 * 同一个 `case_id` 重复拉取只更新那一行，不产生第二份——
 * 台次板上的同一台台次只能有一条快照。
 *
 * **不落患者姓名**：`CaseRecord.patient_name` 在这里被丢掉（R7）。
 */
export function upsertCaseSnapshot(
  conn: DatabaseSync,
  record: CaseRecord,
  options: { now?: () => string } = {},
): CaseSnapshotRow {
  const caseId = (record.case_id ?? '').trim();
  if (caseId === '') {
    throw new RepositoryError('REPOSITORY_CASE_ID_MISSING', '台次快照必须带台次标识（case_id）');
  }
  const now = options.now ?? (() => new Date().toISOString());
  const at = now();
  conn
    .prepare(
      `INSERT INTO cases
         (case_id, encounter_no, patient_id, dept_code, operation_level, body_part,
          scheduled_at, surgeon_code, surgeon_name, status, snapshot_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(case_id) DO UPDATE SET
         encounter_no = excluded.encounter_no,
         patient_id = excluded.patient_id,
         dept_code = excluded.dept_code,
         operation_level = excluded.operation_level,
         body_part = excluded.body_part,
         scheduled_at = excluded.scheduled_at,
         surgeon_code = excluded.surgeon_code,
         surgeon_name = excluded.surgeon_name,
         status = excluded.status,
         snapshot_at = excluded.snapshot_at,
         updated_at = excluded.updated_at`,
    )
    .run(
      caseId,
      record.encounter_no ?? '',
      record.patient_id ?? '',
      record.dept_code ?? '',
      record.operation_level ?? '',
      record.body_part ?? '',
      record.scheduled_at ?? '',
      record.surgeon_code ?? '',
      record.surgeon_name ?? '',
      String(record.status ?? ''),
      at,
      at,
    );
  const row = getCaseSnapshot(conn, caseId);
  if (!row) {
    throw new RepositoryError('REPOSITORY_CASE_NOT_FOUND', `台次快照写入后读不回来：${caseId}`);
  }
  return row;
}

/** 读一台次的快照。 */
export function getCaseSnapshot(conn: DatabaseSync, caseId: string): CaseSnapshotRow | null {
  const id = (caseId ?? '').trim();
  if (id === '') return null;
  const row = conn.prepare('SELECT * FROM cases WHERE case_id = ?').get(id) as
    | CaseSnapshotDbRow
    | undefined;
  return row ? toCaseSnapshot(row) : null;
}

/** 列出台次快照（按排台时间升序）。 */
export function listCaseSnapshots(
  conn: DatabaseSync,
  filter: CaseSnapshotFilter = {},
): CaseSnapshotRow[] {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.status !== undefined && filter.status !== '') {
    clauses.push('status = ?');
    params.push(filter.status);
  }
  if (filter.scheduled_from) {
    clauses.push('scheduled_at >= ?');
    params.push(filter.scheduled_from);
  }
  if (filter.scheduled_to) {
    clauses.push('scheduled_at <= ?');
    params.push(filter.scheduled_to);
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
  const limit = filter.limit !== undefined && filter.limit > 0 ? ` LIMIT ${Math.floor(filter.limit)}` : '';
  const rows = conn
    .prepare(`SELECT * FROM cases${where} ORDER BY scheduled_at, case_id${limit}`)
    .all(...(params as never[])) as CaseSnapshotDbRow[];
  return rows.map(toCaseSnapshot);
}

/**
 * 追加一版方案（版本行 + 条目行 + 当前版本指针，同事务）。
 *
 * 判定在落库之前：版本号必须是链上下一个（跳号拒），
 * 同一版本号重复提交且内容一致时**不新建第二份**（返回既有那一版）。
 */
export function appendPlanVersion(
  conn: DatabaseSync,
  input: PlanVersionAppendInput,
  options: { now?: () => string } = {},
): PlanVersionAppendResult {
  const caseId = (input.case_id ?? '').trim();
  if (caseId === '') {
    throw new RepositoryError('REPOSITORY_CASE_ID_MISSING', '追加方案版本必须带台次标识（case_id）');
  }
  const planVersion = input.plan_version;
  if (!Number.isInteger(planVersion) || planVersion <= 0) {
    throw new RepositoryError(
      'REPOSITORY_PLAN_VERSION_INVALID',
      `方案版本号必须是正整数，收到的是「${String(input.plan_version)}」`,
    );
  }
  const actor = (input.actor ?? '').trim();
  if (actor === '') {
    throw new RepositoryError('REPOSITORY_PLAN_VERSION_INVALID', '追加方案版本必须带提交人（工号）');
  }
  const now = options.now ?? (() => new Date().toISOString());
  const at = input.at ?? now();
  const entries = input.entries ?? [];
  const chain = listVersionRows(conn, caseId);
  const digest = digestPlanEntries(entries);

  const existing = chain.find((item) => item.plan_version === planVersion);
  if (existing) {
    if (existing.content_digest === digest) {
      return { record: existing, entry_count: existing.entry_count };
    }
    throw new PlanVersionError(
      'PLAN_VERSION_CONFLICT',
      `第 ${planVersion} 版已存在且内容不同：历史版本不许被顶掉`,
      planVersion,
    );
  }
  const expected = nextPlanVersion(chain);
  if (planVersion !== expected) {
    throw new PlanVersionError(
      'PLAN_VERSION_NOT_CONTIGUOUS',
      `版本号必须连续递增：本台次当前最大版本是第 ${expected - 1} 版，下一版应为第 ${expected} 版，` +
        `收到的是第 ${planVersion} 版`,
      planVersion,
    );
  }

  const record: PlanVersionSummary = {
    case_id: caseId,
    plan_version: planVersion,
    idempotency_key: buildVersionIdempotencyKey(caseId, planVersion),
    kind: 'normal',
    cancel_target_version: null,
    entry_count: entries.length,
    created_at: at,
    created_by: actor,
    note: input.note ?? '',
    content_digest: digest,
    rule_set_version: (input.rule_set_version ?? '').trim(),
  };

  conn.exec('BEGIN IMMEDIATE');
  try {
    writePlanVersionRows(conn, record, entries, actor, at);
    conn.exec('COMMIT');
  } catch (error) {
    try {
      conn.exec('ROLLBACK');
    } catch {
      // 回滚本身失败时保留原始错误，不覆盖根因。
    }
    throw error;
  }
  return { record, entry_count: entries.length };
}

/** 队列入队（幂等：同一幂等键不新建第二行）。 */
export function enqueueWriteback(
  conn: DatabaseSync,
  input: WritebackQueueEnqueueInput,
  options: { now?: () => string } = {},
): WritebackQueueEnqueueResult {
  const now = options.now ?? (() => new Date().toISOString());
  return enqueueWritebackRow(conn, input, now);
}

/** 按幂等键查队列行。 */
export function getQueuedWriteback(
  conn: DatabaseSync,
  idempotencyKey: string,
): WritebackQueueRecord | undefined {
  return findQueueRowByKey(conn, idempotencyKey);
}

/** 追加一行审计（只追加；表上有触发器兜底）。 */
export function appendAudit(
  conn: DatabaseSync,
  input: AuditEntryInput,
  options: { now?: () => string } = {},
): AuditRecord {
  const now = options.now ?? (() => new Date().toISOString());
  return appendAuditRow(conn, input, now);
}

/** 追加一条事件（给实时推送当事件流）。 */
export function appendEvent(
  conn: DatabaseSync,
  event: {
    event_type: string;
    case_id?: string | null;
    plan_version?: number | null;
    payload?: unknown;
    created_by?: string | null;
    occurred_at?: string;
  },
  options: { now?: () => string } = {},
): EventRow {
  const now = options.now ?? (() => new Date().toISOString());
  const occurredAt = event.occurred_at ?? now();
  const payloadJson = JSON.stringify(event.payload ?? {});
  conn
    .prepare(
      `INSERT INTO events (event_type, case_id, plan_version, payload_json, created_by, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      event.event_type,
      event.case_id ?? null,
      event.plan_version ?? null,
      payloadJson,
      event.created_by ?? null,
      occurredAt,
    );
  const row = conn
    .prepare('SELECT * FROM events WHERE event_id = last_insert_rowid()')
    .get() as EventRow | undefined;
  if (!row) {
    throw new RepositoryError('REPOSITORY_CASE_NOT_FOUND', '事件写入后读不回来');
  }

  // 年度分区表同步写一份（M8-b）：跨年时自动建 `events_2027` 这样的新表。
  // 失败不阻断事件写入（行已在实时表，滚动归档会补搬），但要看得见。
  try {
    appendEventPartitionRow(conn, event, occurredAt, row.event_id);
  } catch (error) {
    recordPartitionWriteFailure({
      kind: 'events',
      at: occurredAt,
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  return row;
}

/** 读事件（增量：按 `after_id` 往后取）。 */
export function listEvents(conn: DatabaseSync, filter: EventFilter = {}): EventRow[] {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.case_id) {
    clauses.push('case_id = ?');
    params.push(filter.case_id);
  }
  if (filter.event_type) {
    clauses.push('event_type = ?');
    params.push(filter.event_type);
  }
  if (filter.after_id !== undefined) {
    clauses.push('event_id > ?');
    params.push(filter.after_id);
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
  const limit = filter.limit !== undefined && filter.limit > 0 ? ` LIMIT ${Math.floor(filter.limit)}` : '';
  return conn
    .prepare(`SELECT * FROM events${where} ORDER BY event_id${limit}`)
    .all(...(params as never[])) as EventRow[];
}

function toCaseSnapshot(row: CaseSnapshotDbRow): CaseSnapshotRow {
  return {
    case_id: row.case_id,
    encounter_no: row.encounter_no,
    patient_id: row.patient_id,
    dept_code: row.dept_code,
    operation_level: row.operation_level,
    body_part: row.body_part,
    scheduled_at: row.scheduled_at,
    surgeon_code: row.surgeon_code,
    surgeon_name: row.surgeon_name,
    status: row.status,
    snapshot_at: row.snapshot_at,
    updated_at: row.updated_at,
  };
}
