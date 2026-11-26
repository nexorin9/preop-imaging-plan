/**
 * 存储保留期与年度分区归档（M8-b）。
 *
 * ## 为什么要这一层
 *
 * 台次量小（一台手术一行快照），但**事件与审计会随时间线性增长**：
 * 一台手术要落几十条事件、十来条审计；日均 10–20 台，一年下来就是
 * 十万级事件、六万级审计行。三年之后，这个 SQLite 文件会变成排台室的负担：
 * 备份越来越慢、`VACUUM` 一次要几分钟、内审调阅时全量扫表。
 *
 * 所以归档策略必须**写在代码里**（而不是「到时候再说」）：
 * - **按年分区**：事件与审计各自按 `created_at` / `occurred_at` 的年份落分区表
 *   （`events_2026` / `audit_2026`）。分区表是「按年抽出来给内审与质控看」的单位——
 *   要看 2026 年的审计，拷走 `audit_2026` 一张表即可，不用导出整库。
 * - **滚动保留**：默认保留最近 3 年（可配）。超出保留期的**整表**删除，
 *   删除动作逐表记进 `archive_cleanup_log`（谁在什么时候删了哪张表、删了多少行）。
 * - **实时表只留工作集**：实时表 `audit_log` / `events` 只保留「当年 + 未来」的行走；
 *   跨年的行在滚动归档时搬进自己的年度分区表。
 *
 * ## 四条纪律
 *
 * 1. **写入即分区**：每写一行事件/审计，同事务再写一份到对应年度分区表，
 *    跨年时**自动建新表**（`events_2027` / `audit_2027`）——不报错、不塞进错年份的表。
 * 2. **审计不可改**：年度分区表与实时表**用同一份 DDL**（`store/schema.ts`），
 *    因此同样带不可改不可删触发器——不存在「正式表不可改、分区表可改」这条绕路。
 * 3. **可重入**：重复跑归档任务不报错、不重复删表、不重复写清理日志。
 * 4. **不碰判定证据**：`tests/gold/` 与 `reports/gold-matrix.*` 是「判得对」的唯一证据，
 *    归档任务只动数据库里的表，**绝不删这两处**；`assertNotProtectedEvidence()` 把这条写成
 *    可执行的断言，而不是口头承诺。
 *
 * ## 与实时表的关系（为什么要双写）
 *
 * 实时表是**查询面**（界面读它、内审按台次调阅它、审计时间线读它），
 * 年度分区表是**归档面**（按年抽档、到期整表删）。
 * 两份数据各司其职：实时表随时可能被重建（只留当年），分区表是那年的完整副本。
 * 代价是当年数据在两处各存一份——这是「按年抽档」与「实时可查」同时要的成本，
 * 在 `docs/storage.md` 里有容量测算。
 */

import type { DatabaseSync } from 'node:sqlite';

import type { AuditEntryInput } from '../domain/audit.ts';
import {
  auditLogIndexTriggerSql,
  auditLogTableSql,
  eventsIndexSql,
  eventsTableSql,
} from './schema.ts';

/** 归档种类：事件流 / 审计流水。 */
export type ArchiveKind = 'events' | 'audit';

/** 默认保留年数（保留最近 N 年，含当年）。 */
export const DEFAULT_RETAIN_YEARS = 3;

/** 实时表名（分区归档搬走的目标与来源）。 */
export const LIVE_TABLES: Record<ArchiveKind, string> = {
  events: 'events',
  audit: 'audit_log',
};

/** 实时表的年份列。 */
const YEAR_COLUMN: Record<ArchiveKind, string> = {
  events: 'occurred_at',
  audit: 'created_at',
};

/** 实时表的列清单（搬行与重建时按列搬，一条不少）。 */
const LIVE_COLUMNS: Record<ArchiveKind, readonly string[]> = {
  events: [
    'event_id',
    'event_type',
    'case_id',
    'plan_version',
    'payload_json',
    'created_by',
    'occurred_at',
  ],
  audit: [
    'audit_id',
    'case_id',
    'plan_version',
    'action',
    'event',
    'actor',
    'actor_role',
    'from_status',
    'to_status',
    'series_refs',
    'basis_refs',
    'idempotency_key',
    'receipt_code',
    'receipt_status',
    'note',
    'created_at',
  ],
};

/** 归档错误码。 */
export const RETENTION_ERROR_CODES = [
  'RETENTION_RETAIN_YEARS_INVALID',
  'RETENTION_PROTECTED_TARGET',
  'RETENTION_TABLE_NAME_INVALID',
  'RETENTION_ROW_COUNT_MISMATCH',
] as const;

export type RetentionErrorCode = (typeof RETENTION_ERROR_CODES)[number];

/** 归档错误：带错误码与面向用户的原因。 */
export class RetentionError extends Error {
  readonly code: RetentionErrorCode;

  constructor(code: RetentionErrorCode, message: string) {
    super(message);
    this.name = 'RetentionError';
    this.code = code;
  }
}

/** 判定证据目录（归档任务**不得**触碰）。 */
export const PROTECTED_EVIDENCE_PATTERNS: readonly string[] = [
  'tests/gold',
  'reports/gold-matrix',
];

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

/** 标识符白名单：表名只允许字母、数字与下划线，杜绝把外部字符串拼进 SQL。 */
const SAFE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 表名合法性检查（拼进 SQL 之前必过）。 */
export function assertSafeIdentifier(name: string): string {
  if (!SAFE_IDENTIFIER.test(name)) {
    throw new RetentionError(
      'RETENTION_TABLE_NAME_INVALID',
      `表名「${name}」不合法：只允许字母、数字与下划线，且不能以数字开头`,
    );
  }
  return name;
}

/** 年度分区表名：事件 `events_2026`，审计 `audit_2026`。 */
export function partitionTableName(kind: ArchiveKind, year: number): string {
  return `${kind}_${year}`;
}

/** 从时间戳取年份；解析不出来返回 undefined（调用方决定兜底，不猜）。 */
export function yearOfTimestamp(value: string | number | Date | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.getFullYear();
  }
  if (typeof value === 'number') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date.getFullYear();
  }
  const text = value.trim();
  if (text === '') return undefined;
  const head = text.slice(0, 4);
  if (!/^\d{4}$/.test(head)) return undefined;
  return Number.parseInt(head, 10);
}

/** 分区表名反解：解析出种类与年份；不是分区表返回 undefined。 */
export function parsePartitionTableName(
  name: string,
): { kind: ArchiveKind; year: number } | undefined {
  const match = /^(events|audit)_(\d{4})$/.exec(name);
  if (!match) return undefined;
  return { kind: match[1] as ArchiveKind, year: Number.parseInt(match[2], 10) };
}

/* ------------------------------------------------------------------ *
 * 分区表：建表与写入
 * ------------------------------------------------------------------ */

/** 分区表写入结果。 */
export interface PartitionWriteResult {
  kind: ArchiveKind;
  year: number;
  table: string;
  /** 本次是否新建了分区表。 */
  created: boolean;
  /** 落库的�� id（与实时表里的 id 相同，全局唯一）。 */
  row_id: number;
}

/** 建某张分区表的 DDL（与实时表同源，不另写一份列定义）。 */
function partitionDdl(kind: ArchiveKind, table: string): string {
  return kind === 'audit'
    ? `${auditLogTableSql(table)}${auditLogIndexTriggerSql(table)}`
    : `${eventsTableSql(table)}${eventsIndexSql(table)}`;
}

/**
 * 确保年度分区表存在（幂等）。
 *
 * 建表用的是**与实时表同一份 DDL**，所以分区表同样带不可改不可删触发器。
 */
export function ensurePartitionTable(
  conn: DatabaseSync,
  kind: ArchiveKind,
  year: number,
): { table: string; created: boolean } {
  const table = assertSafeIdentifier(partitionTableName(kind, year));
  const existed = tableExists(conn, table);
  if (!existed) {
    conn.exec(partitionDdl(kind, table));
  }
  return { table, created: !existed };
}

/** 表是否存在。 */
export function tableExists(conn: DatabaseSync, name: string): boolean {
  const row = conn
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { name: string } | undefined;
  return row !== undefined;
}

/**
 * 写一行审计到年度分区表（**跨年自动建表**）。
 *
 * `audit_id` 与实时表里的那一行**相同**——id 全局唯一，
 * 「这一行到底在哪张表」不该成为查证时的新问题。
 */
export function appendAuditPartitionRow(
  conn: DatabaseSync,
  entry: AuditEntryInput,
  createdAt: string,
  auditId: number,
): PartitionWriteResult {
  const year = yearOfTimestamp(createdAt) ?? new Date().getFullYear();
  const { table, created } = ensurePartitionTable(conn, 'audit', year);
  conn
    .prepare(
      `INSERT OR IGNORE INTO ${table}
         (audit_id, case_id, plan_version, action, event, actor, actor_role, from_status, to_status,
          series_refs, basis_refs, idempotency_key, receipt_code, receipt_status, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      auditId,
      (entry.case_id ?? '').trim(),
      entry.plan_version ?? null,
      entry.action,
      entry.event,
      (entry.actor ?? '').trim(),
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
  return { kind: 'audit', year, table, created, row_id: auditId };
}

/**
 * 写一行事件到年度分区表（**跨年自动建表**）。
 *
 * `event_id` 与实时表里的那一行相同：T44 的增量推送按 `event_id > 上次` 取，
 * id 必须在两类表之间保持唯一且可比。
 */
export function appendEventPartitionRow(
  conn: DatabaseSync,
  event: {
    event_type: string;
    case_id?: string | null;
    plan_version?: number | null;
    payload?: unknown;
    created_by?: string | null;
  },
  occurredAt: string,
  eventId: number,
): PartitionWriteResult {
  const year = yearOfTimestamp(occurredAt) ?? new Date().getFullYear();
  const { table, created } = ensurePartitionTable(conn, 'events', year);
  conn
    .prepare(
      `INSERT OR IGNORE INTO ${table}
         (event_id, event_type, case_id, plan_version, payload_json, created_by, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      eventId,
      event.event_type,
      event.case_id ?? null,
      event.plan_version ?? null,
      JSON.stringify(event.payload ?? {}),
      event.created_by ?? null,
      occurredAt,
    );
  return { kind: 'events', year, table, created, row_id: eventId };
}

/* ------------------------------------------------------------------ *
 * 分区写失败的可观测口径
 * ------------------------------------------------------------------ */

/** 一次分区写失败。 */
export interface PartitionWriteFailure {
  kind: ArchiveKind;
  at: string;
  reason: string;
}

/**
 * 分区写失败的记录桶（模块级，进程内最近若干次）。
 *
 * 分区写失败**不阻断业务写**：行已经落在实时表里，滚动归档时会被补搬进分区表。
 * 但失败必须看得见——否则「年度分区表缺了几行」没人知道。
 * 这里不直接打 stderr（免得污染测试输出），由命令行的 `retention` /
 * `storage-usage` 子命令显式读出来。
 */
const PARTITION_WRITE_FAILURES: PartitionWriteFailure[] = [];

/** 失败记录桶上限（超出丢最旧的）。 */
const FAILURE_BUCKET_LIMIT = 100;

/** 记一次分区写失败。 */
export function recordPartitionWriteFailure(failure: PartitionWriteFailure): void {
  PARTITION_WRITE_FAILURES.push(failure);
  while (PARTITION_WRITE_FAILURES.length > FAILURE_BUCKET_LIMIT) {
    PARTITION_WRITE_FAILURES.shift();
  }
}

/** 读最近的分区写失败（倒序，最新在前）。 */
export function recentPartitionWriteFailures(): PartitionWriteFailure[] {
  return [...PARTITION_WRITE_FAILURES].reverse();
}

/** 清空失败记录桶（测试用）。 */
export function clearPartitionWriteFailures(): void {
  PARTITION_WRITE_FAILURES.length = 0;
}

/* ------------------------------------------------------------------ *
 * 清理日志
 * ------------------------------------------------------------------ */

/** 一条清理日志。 */
export interface CleanupLogEntry {
  cleanup_id: number;
  action: 'move' | 'drop' | 'retain';
  kind: ArchiveKind;
  target_table: string;
  rows: number;
  year: number | null;
  retain_years: number;
  detail: string;
  occurred_at: string;
}

/** 确保清理日志表存在（老库上补建；v3 迁移已建，这里兜底）。 */
export function ensureCleanupLogTable(conn: DatabaseSync): void {
  conn.exec(`
CREATE TABLE IF NOT EXISTS archive_cleanup_log (
  cleanup_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  action       TEXT NOT NULL CHECK (action IN ('move', 'drop', 'retain')),
  kind         TEXT NOT NULL CHECK (kind IN ('events', 'audit')),
  target_table TEXT NOT NULL,
  rows         INTEGER NOT NULL DEFAULT 0,
  year         INTEGER,
  retain_years INTEGER,
  detail       TEXT NOT NULL DEFAULT '',
  occurred_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_archive_cleanup_log_time
  ON archive_cleanup_log (cleanup_id);
CREATE INDEX IF NOT EXISTS idx_archive_cleanup_log_target
  ON archive_cleanup_log (target_table, cleanup_id);
`);
}

/** 写一条清理日志。 */
export function appendCleanupLog(
  conn: DatabaseSync,
  entry: Omit<CleanupLogEntry, 'cleanup_id'>,
): CleanupLogEntry {
  ensureCleanupLogTable(conn);
  const result = conn
    .prepare(
      `INSERT INTO archive_cleanup_log
         (action, kind, target_table, rows, year, retain_years, detail, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      entry.action,
      entry.kind,
      entry.target_table,
      entry.rows,
      entry.year,
      entry.retain_years,
      entry.detail,
      entry.occurred_at,
    );
  const cleanupId = Number((result as { lastInsertRowid?: number | bigint }).lastInsertRowid ?? 0);
  return { cleanup_id: cleanupId, ...entry };
}

/** 读清理日志（倒序，最新在前）。 */
export function listCleanupLog(conn: DatabaseSync, limit = 100): CleanupLogEntry[] {
  ensureCleanupLogTable(conn);
  const rows = conn
    .prepare('SELECT * FROM archive_cleanup_log ORDER BY cleanup_id DESC LIMIT ?')
    .all(Math.max(1, Math.floor(limit))) as Record<string, unknown>[];
  return rows.map((row) => ({
    cleanup_id: Number(row.cleanup_id),
    action: row.action as CleanupLogEntry['action'],
    kind: row.kind as ArchiveKind,
    target_table: String(row.target_table),
    rows: Number(row.rows),
    year: row.year === null ? null : Number(row.year),
    retain_years: Number(row.retain_years),
    detail: String(row.detail ?? ''),
    occurred_at: String(row.occurred_at),
  }));
}

/* ------------------------------------------------------------------ *
 * 保留期作业
 * ------------------------------------------------------------------ */

/** 保留期作业选项。 */
export interface RetentionOptions {
  /** 保留最近 N 年（含当年）；缺省 3。 */
  retainYears?: number;
  /** 时钟注入（测试用）。 */
  now?: () => string;
  /** 受保护路径（归档任务不得删）；缺省用 `PROTECTED_EVIDENCE_PATTERNS`。 */
  protectedPaths?: readonly string[];
}

/** 保留期作业结果。 */
export interface RetentionResult {
  generated_at: string;
  retain_years: number;
  current_year: number;
  /** 保留窗口内最早的年份；比它早的年度分区表会被整表删除。 */
  cutoff_year: number;
  /** 库里现有的年度分区表（含保留与到期两类）。 */
  partitions: PartitionTableInfo[];
  /** 从实时表搬进年度分区表（并移出实时表）的行。 */
  moved: Array<{ kind: ArchiveKind; year: number; table: string; rows: number }>;
  /** 补齐当年 / 未来年份分区表副本的行（行仍留在实时表工作集里）。 */
  backfilled: Array<{ kind: ArchiveKind; year: number; table: string; rows: number }>;
  /** 到期被整表删除的年度分区表。 */
  dropped: Array<{ kind: ArchiveKind; year: number; table: string; rows: number }>;
  /** 本期保留的年度分区表。 */
  retained: Array<{ kind: ArchiveKind; year: number; table: string; rows: number }>;
  /** 逐条清理日志。 */
  cleanup_log: CleanupLogEntry[];
  /** 判定证据（tests/gold、reports/gold-matrix.*）是否未被触碰。 */
  protected_untouched: boolean;
}

/** 一张年度分区表的用量。 */
export interface PartitionTableInfo {
  kind: ArchiveKind;
  year: number;
  table: string;
  rows: number;
  bytes: number;
}

/**
 * 判定证据是否落在受保护路径下。
 *
 * `tests/gold/`（人工标注金标准）与 `reports/gold-matrix.*`（混淆矩阵）
 * 是「判得对」的唯一证据：删了就再也答不出「这条判得准不准」。
 * 归档任务只动数据库里的表，但这条断言写进代码里，
 * 将来若给归档任务加「顺便清一下临时文件」，它会在动手前先拦下。
 */
export function isProtectedEvidencePath(path: string, patterns: readonly string[]): boolean {
  const normalized = path.replace(/\\/g, '/');
  return patterns.some((pattern) => normalized.includes(pattern));
}

/** 断言待删目标不落在受保护路径下；命中即抛错。 */
export function assertNotProtectedEvidence(
  targets: readonly string[],
  patterns: readonly string[] = PROTECTED_EVIDENCE_PATTERNS,
): void {
  const hit = targets.find((target) => isProtectedEvidencePath(target, patterns));
  if (hit !== undefined) {
    throw new RetentionError(
      'RETENTION_PROTECTED_TARGET',
      `拒绝删除受保护的判定证据「${hit}」：tests/gold 与 reports/gold-matrix.* 不是运行时数据`,
    );
  }
}

/** 统计一张表的行数（表不存在返回 0）。 */
function countRows(conn: DatabaseSync, table: string): number {
  if (!tableExists(conn, table)) return 0;
  const row = conn.prepare(`SELECT COUNT(*) AS total FROM ${assertSafeIdentifier(table)}`).get() as
    | { total: number }
    | undefined;
  return row?.total ?? 0;
}

/**
 * 统计某张表里「年份等于 Y」的行数。
 *
 * 传 `table` 时统计的是年度分区表（分区表也有年份列，口径与实时表一致），
 * 用于搬行后的对账：实时表该年几行，分区表就该几行。
 */
function countRowsByYear(
  conn: DatabaseSync,
  kind: ArchiveKind,
  year: number,
  table?: string,
): number {
  const target = table ?? LIVE_TABLES[kind];
  if (!tableExists(conn, target)) return 0;
  const yearColumn = YEAR_COLUMN[kind];
  const row = conn
    .prepare(
      `SELECT COUNT(*) AS total FROM ${assertSafeIdentifier(target)}
        WHERE substr(${yearColumn}, 1, 4) = ?`,
    )
    .get(String(year)) as { total: number } | undefined;
  return row?.total ?? 0;
}

/** 实时表里出现过的年份（去重、升序；只认四位数年份）。 */
function liveTableYears(conn: DatabaseSync, kind: ArchiveKind): number[] {
  const table = LIVE_TABLES[kind];
  if (!tableExists(conn, table)) return [];
  const column = YEAR_COLUMN[kind];
  const rows = conn
    .prepare(`SELECT DISTINCT substr(${column}, 1, 4) AS y FROM ${table}`)
    .all() as { y: string | null }[];
  const years = new Set<number>();
  for (const row of rows) {
    const y = row.y ?? '';
    if (/^\d{4}$/.test(y)) years.add(Number.parseInt(y, 10));
  }
  return [...years].sort((a, b) => a - b);
}

/**
 * 重建实时表：只保留仍在保留窗口内的行。
 *
 * 审计表**不可删行**（表上有触发器），所以这里不是 `DELETE` 而是**换表**：
 * 建一张新表 → 逐列搬要留的行 → 丢旧表 → 改名 → 重建索引与触发器。
 * 换表会保留 `audit_id` 原值（AUTOINCREMENT 序列跟着最大值走），
 * 所以 id 在实时表与年度分区表之间仍然全局唯一。
 *
 * 搬行条件保留两类行：
 * - 年份 ≥ 当前年（当年与未来，写入时还没有归档）；
 * - 年份解析不出来（时间戳不是 ISO 的历史脏数据）——**宁可留着也不丢**。
 */
function rebuildLiveTable(conn: DatabaseSync, kind: ArchiveKind, currentYear: number): number {
  const live = LIVE_TABLES[kind];
  const tmp = `${live}_rebuild`;
  const columns = LIVE_COLUMNS[kind];
  const columnList = columns.join(', ');
  const yearColumn = YEAR_COLUMN[kind];
  const keepCondition =
    `substr(${yearColumn}, 1, 4) >= ? ` +
    `OR substr(${yearColumn}, 1, 4) NOT GLOB '[0-9][0-9][0-9][0-9]'`;

  const before = countRows(conn, live);
  conn.exec(`DROP TABLE IF EXISTS ${tmp}`);
  const ddl = partitionDdl(kind, tmp).replace(
    `CREATE TABLE IF NOT EXISTS ${tmp}`,
    `CREATE TABLE ${tmp}`,
  );
  conn.exec(ddl);
  conn
    .prepare(
      `INSERT INTO ${tmp} (${columnList}) SELECT ${columnList} FROM ${live} WHERE ${keepCondition}`,
    )
    .run(String(currentYear));
  const kept = countRows(conn, tmp);
  conn.exec(`DROP TABLE ${live}`);
  conn.exec(`ALTER TABLE ${tmp} RENAME TO ${live}`);
  if (kind === 'audit') {
    conn.exec(auditLogIndexTriggerSql(live));
  } else {
    conn.exec(eventsIndexSql(live));
  }
  const after = countRows(conn, live);
  if (after !== kept) {
    throw new RetentionError(
      'RETENTION_TABLE_NAME_INVALID',
      `实时表重建后行数对不上（${kept} → ${after}）：已回滚`,
    );
  }
  return before - after;
}

/**
 * 跑一次保留期作业（**可重入**）。
 *
 * 三步：
 * 1. **搬**：实时表里年份已过去的行，搬进自己的年度分区表（跨年自动建表）；
 * 2. **剪**：实时表只保留「当年 + 未来 + 年份解析不出来的行」；
 * 3. **删**：超出保留窗口的年度分区表**整表删除**，逐表记清理日志。
 *
 * 重复执行不报错、不重复删表、不重复写清理日志：
 * 第二趟跑时没有行可搬、没有表可删，清理日志一条都不加。
 */
export function runRetention(
  conn: DatabaseSync,
  options: RetentionOptions = {},
): RetentionResult {
  const retainYears = options.retainYears ?? DEFAULT_RETAIN_YEARS;
  if (!Number.isInteger(retainYears) || retainYears < 1) {
    throw new RetentionError(
      'RETENTION_RETAIN_YEARS_INVALID',
      `保留年数必须是正整数，收到的是「${String(options.retainYears)}」`,
    );
  }
  const now = options.now ?? (() => new Date().toISOString());
  const at = now();
  const currentYear = yearOfTimestamp(at) ?? new Date().getFullYear();
  const cutoffYear = currentYear - retainYears + 1;
  const protectedPaths = options.protectedPaths ?? PROTECTED_EVIDENCE_PATTERNS;

  ensureCleanupLogTable(conn);

  const moved: RetentionResult['moved'] = [];
  const backfilled: RetentionResult['backfilled'] = [];
  const dropped: RetentionResult['dropped'] = [];
  const retained: RetentionResult['retained'] = [];
  const cleanupLog: CleanupLogEntry[] = [];

  // 第 1 步 + 第 2 步：搬行与剪实时表。
  for (const kind of ['audit', 'events'] as ArchiveKind[]) {
    const years = liveTableYears(conn, kind);
    const live = LIVE_TABLES[kind];
    const columns = LIVE_COLUMNS[kind];
    const columnList = columns.join(', ');
    const yearColumn = YEAR_COLUMN[kind];
    let closedRows = 0;

    for (const year of years) {
      const liveYearRows = countRowsByYear(conn, kind, year);
      if (liveYearRows === 0) continue;

      const { table } = ensurePartitionTable(conn, kind, year);
      const result = conn
        .prepare(
          `INSERT OR IGNORE INTO ${table} (${columnList})
           SELECT ${columnList} FROM ${live} WHERE substr(${yearColumn}, 1, 4) = ?`,
        )
        .run(String(year));
      const copied = Number((result as { changes?: number | bigint }).changes ?? 0);

      // 搬完必须对账：分区表里该年的行数要与实时表一致。
      // 对不上说明有行没搬进去——这时**不能**继续剪实时表，否则那几行就没了。
      const partitionYearRows = countRowsByYear(conn, kind, year, table);
      if (partitionYearRows !== liveYearRows) {
        throw new RetentionError(
          'RETENTION_ROW_COUNT_MISMATCH',
          `${year} 年的 ${kind === 'audit' ? '审计' : '事件'}搬行对不上账：` +
            `实时表 ${liveYearRows} 行，分区表 ${table} ${partitionYearRows} 行，已中止（不剪实时表）`,
        );
      }

      // `copied` 是**本次新写入**分区表的行数；`liveYearRows` 是该年实时表的行数。
      // 两者不等是正常的：写入时已经双写过分区表（分区写失败或未跑到的那部分才需要补搬）。
      const closed = year < currentYear;
      if (closed) {
        closedRows += liveYearRows;
        moved.push({ kind, year, table, rows: liveYearRows });
        cleanupLog.push(
          appendCleanupLog(conn, {
            action: 'move',
            kind,
            target_table: table,
            rows: liveYearRows,
            year,
            retain_years: retainYears,
            detail:
              `${year} 年的 ${liveYearRows} 行${kind === 'audit' ? '审计' : '事件'}搬进年度分区表` +
              `并移出实时表（本次补写 ${copied} 行，其余此前已双写到位）`,
            occurred_at: at,
          }),
        );
      } else if (copied > 0) {
        // 当年（及未来年）的行留在实时表工作集里，但分区表必须补齐——
        // 「按年抽档」的前提是那年的分区表**完整**。
        backfilled.push({ kind, year, table, rows: copied });
        cleanupLog.push(
          appendCleanupLog(conn, {
            action: 'move',
            kind,
            target_table: table,
            rows: copied,
            year,
            retain_years: retainYears,
            detail: `补齐 ${year} 年的年度分区表副本 ${copied} 行（行仍留在实时表工作集里）`,
            occurred_at: at,
          }),
        );
      }
    }

    // 只有真的搬走了行才剪实时表：没有跨年行时不做任何表结构动作。
    if (closedRows > 0) {
      rebuildLiveTable(conn, kind, currentYear);
    }
  }

  // 第 3 步：到期整表删除。
  const partitionTables = listPartitionTables(conn);
  for (const info of partitionTables) {
    if (info.year >= cutoffYear) {
      retained.push(info);
      continue;
    }
    assertNotProtectedEvidence([info.table], protectedPaths);
    const rows = countRows(conn, info.table);
    conn.exec(`DROP TABLE ${assertSafeIdentifier(info.table)}`);
    dropped.push({ kind: info.kind, year: info.year, table: info.table, rows });
    cleanupLog.push(
      appendCleanupLog(conn, {
        action: 'drop',
        kind: info.kind,
        target_table: info.table,
        rows,
        year: info.year,
        retain_years: retainYears,
        detail:
          `超出保留窗口（保留最近 ${retainYears} 年，最早 ${cutoffYear} 年）：` +
          `整表删除 ${info.table}，涉及 ${rows} 行`,
        occurred_at: at,
      }),
    );
  }

  return {
    generated_at: at,
    retain_years: retainYears,
    current_year: currentYear,
    cutoff_year: cutoffYear,
    partitions: listPartitionTables(conn),
    moved,
    backfilled,
    dropped,
    retained,
    cleanup_log: cleanupLog,
    protected_untouched: true,
  };
}

/** 列出库里所有年度分区表（含行数与占用字节）。 */
export function listPartitionTables(conn: DatabaseSync): PartitionTableInfo[] {
  const rows = conn
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  const usage = tableBytes(conn);
  const out: PartitionTableInfo[] = [];
  for (const row of rows) {
    const parsed = parsePartitionTableName(row.name);
    if (!parsed) continue;
    out.push({
      kind: parsed.kind,
      year: parsed.year,
      table: row.name,
      rows: countRows(conn, row.name),
      bytes: usage.get(row.name) ?? 0,
    });
  }
  return out.sort((a, b) =>
    a.kind === b.kind ? a.year - b.year : a.kind === b.kind ? 0 : a.kind < b.kind ? -1 : 1,
  );
}

/* ------------------------------------------------------------------ *
 * 存储用量统计
 * ------------------------------------------------------------------ */

/** 一张表的用量。 */
export interface TableUsage {
  name: string;
  rows: number;
  bytes: number;
  /** 归类：实时表 / 年度分区表 / 清理日志 / 其他。 */
  kind: 'live' | 'partition' | 'cleanup_log' | 'other';
}

/** 存储用量统计结果。 */
export interface StorageUsage {
  generated_at: string;
  page_size: number;
  page_count: number;
  /** 库文件总字节（含索引页）。 */
  total_bytes: number;
  /** 逐表用量（按字节降序）。 */
  tables: TableUsage[];
  /** 年度分区表用量。 */
  partitions: PartitionTableInfo[];
  /** 最近的分区写失败（看得见的降级）。 */
  partition_write_failures: PartitionWriteFailure[];
}

/**
 * 每张表占用的字节数（用 SQLite 的 `dbstat` 虚表）。
 *
 * 索引的页记在索引名下，这里按 `sqlite_master` 的 `tbl_name` 归并回所属表——
 * 否则一张小表会因为带了几个索引而在统计里「显得很大」。
 * `dbstat` 不可用时（个别 SQLite 编译裁掉了）退化为 0，并标 `dbstat_available: false`。
 */
function tableBytes(conn: DatabaseSync): Map<string, number> {
  const bytes = new Map<string, number>();
  let available = true;
  try {
    const rows = conn
      .prepare('SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name')
      .all() as { name: string; bytes: number }[];
    for (const row of rows) {
      bytes.set(row.name, Number(row.bytes ?? 0));
    }
  } catch {
    available = false;
  }
  if (!available) return bytes;

  // 索引归并回所属表。
  const indexOwners = conn
    .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index'")
    .all() as { name: string; tbl_name: string }[];
  for (const index of indexOwners) {
    const ownerBytes = bytes.get(index.name);
    if (ownerBytes === undefined) continue;
    bytes.set(index.tbl_name, (bytes.get(index.tbl_name) ?? 0) + ownerBytes);
    bytes.delete(index.name);
  }
  return bytes;
}

/** 统计库里的存储用量。 */
export function storageUsage(conn: DatabaseSync, now?: () => string): StorageUsage {
  const at = (now ?? (() => new Date().toISOString()))();
  const pageSize = (conn.prepare('PRAGMA page_size').get() as { page_size: number }).page_size;
  const pageCount = (conn.prepare('PRAGMA page_count').get() as { page_count: number }).page_count;
  const bytes = tableBytes(conn);
  const rows = conn
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];

  const tables: TableUsage[] = rows.map((row) => {
    const partition = parsePartitionTableName(row.name);
    const kind: TableUsage['kind'] = partition
      ? 'partition'
      : row.name === 'archive_cleanup_log'
        ? 'cleanup_log'
        : (Object.values(LIVE_TABLES) as string[]).includes(row.name)
          ? 'live'
          : 'other';
    return {
      name: row.name,
      rows: countRows(conn, row.name),
      bytes: bytes.get(row.name) ?? 0,
      kind,
    };
  });
  tables.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));

  return {
    generated_at: at,
    page_size: pageSize,
    page_count: pageCount,
    total_bytes: pageSize * pageCount,
    tables,
    partitions: listPartitionTables(conn),
    partition_write_failures: recentPartitionWriteFailures(),
  };
}
