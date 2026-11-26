/**
 * 全库 schema 的**唯一真源**。
 *
 * 为什么要有这一层：T6–T41 的各个 store 各自带着一段建表语句，
 * 「哪个 store 建哪张表」靠人记——结果就是「库结构长什么样」这件事
 * 没有任何一处能答全，内审调阅时说不出「这个库到底有哪些表、哪张表归谁」，
 * 老库升级更是无从下手（`CREATE TABLE IF NOT EXISTS` 不会给已有的表补列）。
 *
 * 这里的分工：
 * - **本文件**只放 DDL（建表 / 建索引 / 建触发器），不放任何读写逻辑；
 * - `store/migrate.ts` 负责**版本化执行**（启动即跑，跑第二遍不重复建表）；
 * - `store/repository.ts` 负责**基础读写**（台次快照 upsert、方案版本追加、
 *   队列入队、审计追加）。
 *
 * 全库一张表清单（表名 → 归谁 → 干什么）：
 *
 * | 表 | 归谁 | 干什么 |
 * |---|---|---|
 * | `cases` | repository | 台次快照：排台那边此刻长什么样（外部事实的留影） |
 * | `plans` | planIdempotency | 方案主表：一版一行，唯一键 `(case_id, plan_version)`，幂等键为主键 |
 * | `plan_versions` | planVersions | 版本链：内容指纹、撤销语义、当前版本指针 |
 * | `plan_entries` | planVersions | 方案条目：一版一条目一行，带序列引用与证据粒度 |
 * | `writeback_queue` | writebackQueue | 待写队列：唯一键 `idempotency_key`，重试与死信都在这里 |
 * | `audit_log` | audit | 审计追加表：表上有触发器兜底，行改不了也删不了 |
 * | `events` | repository | 事件表：给实时推送（T44）当事件流 |
 * | `measurements` / `measurement_revisions` / `measurement_events` | measurements | 测量记录、版本快照、增删改事件 |
 * | `case_states` / `case_state_history` | caseStates | 台次状态机当前态与历史 |
 * | `plan_states` / `plan_state_history` | planStates | 方案状态机当前态与历史 |
 * | `consult_notes` / `consult_note_queue` | consultNotes | 术前讨论结论与它的写回队列 |
 * | `schema_migrations` | migrate | 迁移台账：记已执行的版本号，重复执行靠它跳过 |
 *
 * 三条纪律：
 *
 * 1. **DDL 只在这里改**。别处要加列，走 `store/migrate.ts` 加一版迁移，
 *    不要在 store 里塞 `ALTER TABLE`（那样老库和新库会长成两个样）。
 * 2. **建表语句一律 `IF NOT EXISTS`**。迁移要在「空库」和「跑了好几年的老库」上
 *    都跑得动，老库上这句是空操作，新库上这句才真正建表。
 * 3. **状态不重复存**：`cases.status` 是排台那边的原样留影（词表由外部系统定），
 *    本系统的状态机口径在 `case_states`；两处各管一段，不互相覆盖。
 */

/** 当前 schema 版本号（与 `store/migrate.ts` 的迁移清单一一对应）。 */
export const SCHEMA_VERSION = 5;

/** 迁移台账表：记「哪一版迁移在什么时候落过库」。 */
export const SCHEMA_MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  checksum   TEXT NOT NULL
);
`;

/**
 * 台次快照表。
 *
 * 这是**排台系统的原样留影**，不是本系统的状态机：
 * - `status` 用外部系统自己的词表（所以不加 CHECK 约束——
 *   排台那边把台次叫「待接台」还是「scheduled」是它的事，
 *   强加约束只会让快照写不进去；本系统的口径在 `case_states`）；
 * - **不落患者姓名**：台次快照要进方案卡与导出，R7 要求明细默认不导出，
 *   快照里就不该有可识别明细（`patient_id` 是标识，不是明细）。
 */
export const CASES_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS cases (
  case_id         TEXT PRIMARY KEY,
  encounter_no    TEXT NOT NULL,
  patient_id      TEXT NOT NULL,
  dept_code       TEXT NOT NULL,
  operation_level TEXT NOT NULL,
  body_part       TEXT NOT NULL,
  scheduled_at    TEXT NOT NULL,
  surgeon_code    TEXT NOT NULL,
  surgeon_name    TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL,
  snapshot_at     TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cases_status_scheduled
  ON cases (status, scheduled_at);
`;

/**
 * 方案主表：一版一行。
 *
 * 唯一键 `(case_id, plan_version)` 是 R9（同一台次同一版本只认一次）的落点；
 * 幂等键 `plan/{case_id}/{plan_version}` 是主键。
 */
export const PLANS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS plans (
  idempotency_key    TEXT PRIMARY KEY,
  case_id            TEXT NOT NULL,
  plan_version       INTEGER NOT NULL CHECK (plan_version > 0),
  claim_state        TEXT NOT NULL CHECK (claim_state IN ('pending', 'completed')),
  content_digest     TEXT NOT NULL,
  first_seen_at      TEXT NOT NULL,
  last_seen_at       TEXT NOT NULL,
  completed_at       TEXT,
  submitted_by       TEXT NOT NULL CHECK (length(trim(submitted_by)) > 0),
  receipt_code       TEXT,
  receipt_status     INTEGER,
  receipt_error_code TEXT,
  confirmed_by       TEXT,
  confirmed_at       TEXT,
  result_json        TEXT,
  submission_count   INTEGER NOT NULL DEFAULT 1
);

-- 唯一键 (case_id, plan_version)：同台次同版本只能有一份方案。
-- 这一条同时覆盖了「按台次查方案」——前导列就是 case_id，
-- 所以不再另建一个同列的普通索引（重复索引只会拖慢写入）。
CREATE UNIQUE INDEX IF NOT EXISTS idx_plans_case_version
  ON plans (case_id, plan_version);
`;

/**
 * 方案条目表：一版一条目一行。
 *
 * 列式字段（`series_instance_uid` / `frame_number` / `granularity` …）是给查询用的：
 * 台次板要按序列筛条目、方案卡要按粒度分组，都不该去解 JSON。
 * `entry_json` 存全文——方案卡要能重现测量方式，靠的就是这份快照。
 */
export const PLAN_ENTRIES_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS plan_entries (
  case_id             TEXT NOT NULL,
  plan_version        INTEGER NOT NULL,
  entry_index         INTEGER NOT NULL,
  measurement_id      TEXT NOT NULL,
  param_name          TEXT NOT NULL,
  value               REAL,
  unit                TEXT,
  tool_name           TEXT,
  study_instance_uid  TEXT,
  series_instance_uid TEXT,
  sop_instance_uid    TEXT,
  frame_number        INTEGER,
  granularity         TEXT,
  entry_json          TEXT NOT NULL,
  PRIMARY KEY (case_id, plan_version, entry_index)
);

CREATE INDEX IF NOT EXISTS idx_plan_entries_measurement
  ON plan_entries (case_id, plan_version, measurement_id);
CREATE INDEX IF NOT EXISTS idx_plan_entries_series
  ON plan_entries (series_instance_uid);
`;

/**
 * 待写队列表。
 *
 * 唯一键 `idempotency_key`：同一份方案重投多少次都只占一行，
 * 「重试不产生第二份方案」在数据库层面挡死，不靠应用层自觉。
 */
export const WRITEBACK_QUEUE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS writeback_queue (
  queue_id        TEXT PRIMARY KEY,
  case_id         TEXT NOT NULL,
  plan_version    INTEGER NOT NULL CHECK (plan_version > 0),
  idempotency_key TEXT NOT NULL UNIQUE,
  queue_state     TEXT NOT NULL CHECK (queue_state IN ('pending', 'retrying', 'succeeded', 'dead')),
  attempt_count   INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  retry_count     INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  max_retries     INTEGER NOT NULL CHECK (max_retries >= 0),
  next_attempt_at TEXT,
  last_error_code TEXT,
  last_http_status INTEGER,
  last_receipt_code TEXT,
  payload_json    TEXT NOT NULL,
  entry_count     INTEGER NOT NULL DEFAULT 0,
  confirmed_by    TEXT,
  confirmed_at    TEXT,
  enqueued_at     TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  last_attempt_at TEXT,
  succeeded_at    TEXT,
  dead_at         TEXT,
  dead_reason     TEXT,
  plan_state_error TEXT
);

-- 索引前导列是 queue_state：按状态取件（到期重投、死信清理）走这条索引。
CREATE INDEX IF NOT EXISTS idx_writeback_queue_state
  ON writeback_queue (queue_state, next_attempt_at);
`;

/**
 * 审计追加表。
 *
 * 触发器是这张表**不可改不可删**的执行保证：
 * 光靠「没有 update 方法」只能约束走 API 的人，约束不住直接开库执行 SQL 的人。
 *
 * 动作类别的 CHECK 约束写在建表语句里，所以新增类别时**只能换表**——
 * 这就是 `auditLogTableSql()` 要接受表名的原因：换表时用同一个 DDL 造新表，
 * 不会出现「正式表和换表用的临时表两套列」。
 */
export function auditLogTableSql(tableName: string): string {
  return `
CREATE TABLE IF NOT EXISTS ${tableName} (
  audit_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id         TEXT NOT NULL CHECK (length(trim(case_id)) > 0),
  plan_version    INTEGER CHECK (plan_version IS NULL OR plan_version > 0),
  action          TEXT NOT NULL CHECK (action IN ('state_transition', 'confirmation', 'writeback', 'export', 'replay', 'consult_note')),
  event           TEXT NOT NULL,
  actor           TEXT NOT NULL CHECK (length(trim(actor)) > 0),
  actor_role      TEXT,
  from_status     TEXT,
  to_status       TEXT,
  series_refs     TEXT NOT NULL DEFAULT '[]',
  basis_refs      TEXT NOT NULL DEFAULT '[]',
  idempotency_key TEXT,
  receipt_code    TEXT,
  receipt_status  INTEGER,
  note            TEXT,
  created_at      TEXT NOT NULL
);
`;
}

/** 审计追加表的建表语句。 */
export const AUDIT_LOG_TABLE_SQL = auditLogTableSql('audit_log');

/**
 * 审计表的索引与只追加触发器（**按表名参数化**）。
 *
 * 为什么参数化：M8-b 要按年落分区表（`audit_2026`），分区表必须带**同样的**
 * 不可改触发器——否则「正式表不可改、分区表可改」就成了一条绕过审计的路。
 * 参数化之后，正式表与分区表的 DDL 是同一份，不会长成两个样。
 *
 * 注意：`auditLogIndexTriggerSql('audit_log')` 生成的文本与参数化前**逐字节相同**，
 * 所以老库的迁移台账指纹不变（改了就会报 `drifted`，老库永远补不上新结构）。
 */
export function auditLogIndexTriggerSql(tableName: string): string {
  return `
CREATE INDEX IF NOT EXISTS idx_${tableName}_case
  ON ${tableName} (case_id, audit_id);
CREATE INDEX IF NOT EXISTS idx_${tableName}_action
  ON ${tableName} (action, audit_id);
CREATE INDEX IF NOT EXISTS idx_${tableName}_actor
  ON ${tableName} (actor, audit_id);
CREATE INDEX IF NOT EXISTS idx_${tableName}_version
  ON ${tableName} (case_id, plan_version, audit_id);
-- 台次维度的「按时间顺序调阅」走这条：(case_id, created_at) 才是审计调阅的排序键。
CREATE INDEX IF NOT EXISTS idx_${tableName}_case_created
  ON ${tableName} (case_id, created_at);

CREATE TRIGGER IF NOT EXISTS trg_${tableName}_no_update
BEFORE UPDATE ON ${tableName}
BEGIN
  SELECT RAISE(ABORT, 'AUDIT_LOG_IMMUTABLE: 审计行只追加，不可修改');
END;

CREATE TRIGGER IF NOT EXISTS trg_${tableName}_no_delete
BEFORE DELETE ON ${tableName}
BEGIN
  SELECT RAISE(ABORT, 'AUDIT_LOG_IMMUTABLE: 审计行只追加，不可删除');
END;
`;
}

/** 审计表索引与只追加触发器。 */
export const AUDIT_LOG_INDEX_TRIGGER_SQL = auditLogIndexTriggerSql('audit_log');

/**
 * 事件表：给实时推送（T44）当事件流。
 *
 * 只追加，不改不删：事件流的价值就在于「发生过的事查得到」。
 * `payload_json` 存事件载荷（行内容），`event_id` 单调递增，
 * 推送端靠 `event_id > 上次收到的最大 id` 增量取，不重复也不漏。
 *
 * 与审计表一样**按表名参数化**：M8-b 的年度分区表 `events_2026` 用同一份 DDL。
 * `eventsTableSql('events') + eventsIndexSql('events')` 与参数化前逐字节相同，
 * 老库迁移台账指纹不变。
 */
export function eventsTableSql(tableName: string): string {
  return `
CREATE TABLE IF NOT EXISTS ${tableName} (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type   TEXT NOT NULL,
  case_id      TEXT,
  plan_version INTEGER,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_by   TEXT,
  occurred_at  TEXT NOT NULL
);
`;
}

/** 事件表索引（按表名参数化）。 */
export function eventsIndexSql(tableName: string): string {
  return `
CREATE INDEX IF NOT EXISTS idx_${tableName}_case
  ON ${tableName} (case_id, event_id);
CREATE INDEX IF NOT EXISTS idx_${tableName}_type
  ON ${tableName} (event_type, event_id);
`;
}

export const EVENTS_TABLE_SQL = `${eventsTableSql('events')}${eventsIndexSql('events')}`;

/**
 * 归档清理日志表（M8-b 新增，v3 迁移建）。
 *
 * **谁在什么时候删了哪张年度分区表、删了多少行**，逐表一行。
 * 这张表本身也是只追加的：清理动作一旦做过就抹不掉，
 * 「库为什么变小」这件事必须能回答，不能靠人记得。
 *
 * 它记的是**表**的处置，不是行级改动：
 * - `action`：`move`（行从实时表搬进年度分区表）/ `drop`（整表删除）/ `retain`（本期保留）；
 * - `target_table`：被处置的表名（`audit_2023` / `events_2023` …）；
 * - `rows`：处置涉及的行数；
 * - `detail`：面向人的说明（为什么删、依据哪条保留策略）。
 */
export const ARCHIVE_CLEANUP_LOG_TABLE_SQL = `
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
`;

/** 测量记录三张表（`measurements/store.ts` 用）。 */
export const MEASUREMENTS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS measurements (
  measurement_id           TEXT PRIMARY KEY,
  case_id                 TEXT NOT NULL,
  tool_name               TEXT NOT NULL,
  points_json             TEXT NOT NULL,
  unit                    TEXT NOT NULL,
  param_name              TEXT,
  length                  REAL,
  shortest_diameter       REAL,
  longest_diameter        REAL,
  study_instance_uid      TEXT,
  reference_series_uid    TEXT,
  sop_instance_uid        TEXT,
  frame_number            INTEGER,
  display_set_instance_uid TEXT,
  created_by              TEXT NOT NULL,
  created_at              TEXT NOT NULL,
  revision                INTEGER NOT NULL CHECK (revision >= 1),
  status                  TEXT NOT NULL CHECK (status IN ('active', 'removed')),
  updated_at              TEXT NOT NULL,
  removed_at              TEXT,
  removed_by              TEXT,
  removed_reason          TEXT
);

CREATE TABLE IF NOT EXISTS measurement_revisions (
  measurement_id TEXT NOT NULL,
  revision       INTEGER NOT NULL,
  payload_json   TEXT NOT NULL,
  actor          TEXT NOT NULL CHECK (length(trim(actor)) > 0),
  changed_at     TEXT NOT NULL,
  PRIMARY KEY (measurement_id, revision)
);

CREATE TABLE IF NOT EXISTS measurement_events (
  event_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  measurement_id TEXT NOT NULL,
  case_id        TEXT NOT NULL,
  event_type     TEXT NOT NULL CHECK (event_type IN ('ADDED', 'UPDATED', 'REMOVED')),
  revision       INTEGER NOT NULL,
  actor          TEXT NOT NULL CHECK (length(trim(actor)) > 0),
  occurred_at    TEXT NOT NULL,
  payload_json   TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_measurement_events_rev
  ON measurement_events (measurement_id, revision);
CREATE INDEX IF NOT EXISTS idx_measurements_case
  ON measurements (case_id, status);
-- 按序列收窄方案条目（M3-g 压测证明走索引而非全表扫描）：
-- 方案面板、CSV 导出、审计调阅三处都要按 reference_series_uid 筛，
-- 没有索引时这条查询退化为全表扫描，条目量涨上去就线性变慢。
CREATE INDEX IF NOT EXISTS idx_measurements_series
  ON measurements (reference_series_uid);
`;

/** 台次状态机两张表（`store/caseStates.ts` 用）。 */
export const CASE_STATES_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS case_states (
  case_id    TEXT PRIMARY KEY,
  status     TEXT NOT NULL CHECK (status IN ('scheduled', 'in_progress', 'confirmed', 'cancelled')),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL CHECK (length(trim(updated_by)) > 0)
);

CREATE TABLE IF NOT EXISTS case_state_history (
  history_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id         TEXT NOT NULL,
  from_status     TEXT NOT NULL CHECK (from_status IN ('scheduled', 'in_progress', 'confirmed', 'cancelled')),
  to_status       TEXT NOT NULL CHECK (to_status IN ('scheduled', 'in_progress', 'confirmed', 'cancelled')),
  trigger         TEXT NOT NULL,
  role            TEXT NOT NULL,
  actor           TEXT NOT NULL CHECK (length(trim(actor)) > 0),
  occurred_at     TEXT NOT NULL,
  receipt_code    TEXT,
  idempotency_key TEXT,
  note            TEXT
);

CREATE INDEX IF NOT EXISTS idx_case_state_history_case
  ON case_state_history (case_id, history_id);
`;

/** 方案状态机两张表（`store/planStates.ts` 用）。 */
export const PLAN_STATES_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS plan_states (
  case_id         TEXT NOT NULL,
  plan_version    INTEGER NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('draft', 'pending_confirm', 'written_back', 'write_failed', 'cancelled')),
  idempotency_key TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  updated_by      TEXT NOT NULL CHECK (length(trim(updated_by)) > 0),
  PRIMARY KEY (case_id, plan_version)
);

CREATE TABLE IF NOT EXISTS plan_state_history (
  history_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id          TEXT NOT NULL,
  plan_version     INTEGER NOT NULL,
  from_status      TEXT NOT NULL CHECK (from_status IN ('draft', 'pending_confirm', 'written_back', 'write_failed', 'cancelled')),
  to_status        TEXT NOT NULL CHECK (to_status IN ('draft', 'pending_confirm', 'written_back', 'write_failed', 'cancelled')),
  trigger          TEXT NOT NULL,
  role             TEXT NOT NULL,
  actor            TEXT NOT NULL CHECK (length(trim(actor)) > 0),
  occurred_at      TEXT NOT NULL,
  receipt_code     TEXT,
  receipt_status   INTEGER,
  receipt_error_code TEXT,
  idempotency_key  TEXT NOT NULL,
  confirmed_by     TEXT,
  confirmed_at     TEXT,
  attempt          INTEGER,
  note             TEXT
);

CREATE INDEX IF NOT EXISTS idx_plan_state_history_case
  ON plan_state_history (case_id, plan_version, history_id);
`;

/**
 * 方案版本链三张表（`store/planVersions.ts` 用）。
 *
 * 条目表叫 `plan_entries`——它就是方案条目表，与 `store/schema.ts` 的
 * `PLAN_ENTRIES_TABLE_SQL` 是同一张表（v2 迁移把旧名 `plan_version_entries` 换成了它）。
 */
export const PLAN_VERSIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS plan_versions (
  case_id              TEXT NOT NULL,
  plan_version         INTEGER NOT NULL CHECK (plan_version > 0),
  idempotency_key      TEXT NOT NULL,
  kind                 TEXT NOT NULL CHECK (kind IN ('normal', 'cancel')),
  cancel_target_version INTEGER,
  entry_count          INTEGER NOT NULL DEFAULT 0,
  created_at           TEXT NOT NULL,
  created_by           TEXT NOT NULL CHECK (length(trim(created_by)) > 0),
  note                 TEXT,
  content_digest       TEXT NOT NULL,
  rule_set_version     TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (case_id, plan_version)
);

CREATE TABLE IF NOT EXISTS plan_version_pointer (
  case_id         TEXT PRIMARY KEY,
  current_version INTEGER NOT NULL CHECK (current_version > 0),
  updated_at      TEXT NOT NULL,
  updated_by      TEXT NOT NULL
);
`;

/** 术前讨论结论与它的写回队列（`store/consultNotes.ts` 用）。 */
export const CONSULT_NOTES_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS consult_notes (
  consult_note_id TEXT PRIMARY KEY,
  case_id         TEXT NOT NULL,
  plan_version    INTEGER NOT NULL CHECK (plan_version > 0),
  conclusion      TEXT NOT NULL,
  surgeon_code    TEXT,
  recorded_at     TEXT NOT NULL,
  source          TEXT NOT NULL CHECK (source IN ('live', 'manual', 'replay')),
  idempotency_key TEXT NOT NULL UNIQUE,
  entry_count     INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_consult_notes_case
  ON consult_notes (case_id, plan_version);

CREATE TABLE IF NOT EXISTS consult_note_queue (
  queue_id         TEXT PRIMARY KEY,
  case_id          TEXT NOT NULL,
  plan_version     INTEGER NOT NULL CHECK (plan_version > 0),
  idempotency_key  TEXT NOT NULL UNIQUE,
  queue_state      TEXT NOT NULL CHECK (queue_state IN ('pending', 'retrying', 'succeeded', 'dead')),
  attempt_count    INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  retry_count      INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  max_retries      INTEGER NOT NULL DEFAULT 0 CHECK (max_retries >= 0),
  next_attempt_at  TEXT,
  last_error_code  TEXT,
  last_http_status INTEGER,
  payload_json     TEXT NOT NULL,
  entry_count      INTEGER NOT NULL DEFAULT 0,
  conclusion       TEXT NOT NULL,
  enqueued_at      TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  last_attempt_at  TEXT,
  succeeded_at     TEXT,
  dead_at          TEXT,
  dead_reason      TEXT
);

CREATE INDEX IF NOT EXISTS idx_consult_note_queue_state
  ON consult_note_queue (queue_state, next_attempt_at);
`;

/**
 * 入站事件去重台账（T44 新增，v4 迁移建）。
 *
 * 排台侧的台次变更会**重复到达**：回调重投、轮询与回调双通道撞车、
 * 服务重启后上游重发。去重口径是**事件指纹**
 * （台次号 + 事件类型 + 上游事件号 + 载荷摘要，见 `events/types.ts`）。
 *
 * 指纹落主键：同一指纹第二次到达时插不进去 → 判定为重复 →
 * **不重复触发刷新与写回**。
 *
 * 这张表**只追加**（与事件表同一条纪律）：去重台账被改了就等于去重失效，
 * 所以不提供 UPDATE / DELETE 路径。
 */
export const INBOUND_EVENTS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS inbound_events (
  fingerprint       TEXT PRIMARY KEY,
  case_id           TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  upstream_event_id TEXT,
  channel           TEXT NOT NULL,
  payload_json      TEXT NOT NULL DEFAULT '{}',
  event_id          INTEGER,
  received_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_inbound_events_case
  ON inbound_events (case_id, received_at);
`;

/**
 * v5：导出授权台账（`export_consents`）。
 *
 * R7 有一条容易被做漏的：**「含姓名或住院号须显式勾选并记审计」**。
 * 光有审计行不够——审计行回答的是「发生过什么」，
 * 导出这一侧还需要「这一次授权放行了哪些字段、到什么时候失效」，
 * 否则导出时无从判断「这次带明细是不是有人勾过」。
 *
 * 所以这张表是**授权台账**，审计行是**授权的旁证**：
 * 两者成对落库（`store/exportConsents.ts` 的 `grant()` 先写授权、再写审计；
 * 审计写失败则撤销授权——**没有审计行的授权不存在**）。
 *
 * 这张表**只追加**（与审计表同一条纪律）：
 * 授权不许改期、不许追认，失效了就失效，重新勾一次。
 */
export const EXPORT_CONSENTS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS export_consents (
  consent_id      TEXT PRIMARY KEY,
  case_id         TEXT NOT NULL,
  actor           TEXT NOT NULL,
  granted_fields  TEXT NOT NULL,
  reason          TEXT NOT NULL,
  granted_at      TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  audit_id        INTEGER
);

CREATE INDEX IF NOT EXISTS idx_export_consents_case
  ON export_consents (case_id, granted_at);
`;

/**
 * v1 基线迁移要建的表（**不含** `plan_entries`）。
 *
 * 条目表单独放在 v2：老库里那张表叫 `plan_version_entries`，
 * 换名 + 补列是一次真实的数据迁移，混进 v1 会让「基线」名不副实。
 */
export const BASE_TABLES_SQL: readonly string[] = [
  SCHEMA_MIGRATIONS_TABLE_SQL,
  CASES_TABLE_SQL,
  PLANS_TABLE_SQL,
  PLAN_VERSIONS_TABLE_SQL,
  WRITEBACK_QUEUE_TABLE_SQL,
  AUDIT_LOG_TABLE_SQL,
  AUDIT_LOG_INDEX_TRIGGER_SQL,
  EVENTS_TABLE_SQL,
  MEASUREMENTS_TABLE_SQL,
  CASE_STATES_TABLE_SQL,
  PLAN_STATES_TABLE_SQL,
  CONSULT_NOTES_TABLE_SQL,
];
