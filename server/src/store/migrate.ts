/**
 * 版本化迁移：启动即跑，跑第二遍不报错也不重复建表。
 *
 * 为什么不用「各 store 自己建自己的表」那种老办法：
 * 那种办法在**空库**上没问题，在**跑过的老库**上是灾难——
 * `CREATE TABLE IF NOT EXISTS` 不会给已有的表补列，
 * 于是新代码读老库会拿到 undefined，而没人知道缺的是哪一列。
 * 迁移台账（`schema_migrations`）把这件事变成可回答的：
 * 「这个库现在是第几版结构、每版什么时候落的」有表可查。
 *
 * 三条纪律：
 *
 * 1. **一版一事务**：每个迁移在 `BEGIN IMMEDIATE` 里跑，
 *    台账行在**同一个事务**里写进去——
 *    迁移成功但台账没记（或反过来），下次启动会重跑，这次可能就出事了。
 * 2. **重复执行不报错**：已记过的版本直接跳过，不碰表。
 *    「启动时跑迁移」因此可以是每次都跑，不是一次性动作。
 * 3. **改结构要加版本，不要改旧版**：旧版迁移的 SQL 改了，
 *    台账里记的指纹就对不上（`drifted`），这时正确做法是**加一版新迁移**，
 *    而不是改旧版的 SQL——改了旧版，老库就永远补不上那一列。
 *    指纹对不上**不报错**（老库不该因为代码更新而起不来），
 *    但要报出来，让人知道该补一版迁移。
 */

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ARCHIVE_CLEANUP_LOG_TABLE_SQL,
  BASE_TABLES_SQL,
  EXPORT_CONSENTS_TABLE_SQL,
  INBOUND_EVENTS_TABLE_SQL,
  PLAN_ENTRIES_TABLE_SQL,
  SCHEMA_MIGRATIONS_TABLE_SQL,
  SCHEMA_VERSION,
} from './schema.ts';

/** 迁移结果的一行。 */
export interface MigrationOutcome {
  version: number;
  name: string;
  /** 本次是否真的动了结构。 */
  changed: boolean;
  /** 面向人的说明（建了什么、搬了多少行）。 */
  detail: string;
}

/** 一次迁移的定义。 */
export interface Migration {
  version: number;
  name: string;
  /** 本版迁移施加的 SQL（用于算指纹）。 */
  sql: string;
  /** 执行迁移；返回本次实际做了什么。 */
  up: (conn: DatabaseSync) => Omit<MigrationOutcome, 'version' | 'name'>;
}

/** 迁移整体结果。 */
export interface MigrationResult {
  /** 迁移前的版本号（空库为 0）。 */
  from_version: number;
  /** 迁移后的版本号。 */
  to_version: number;
  /** 本次真正执行的迁移。 */
  applied: MigrationOutcome[];
  /** 已在台账里、本次跳过的版本。 */
  skipped: { version: number; name: string }[];
  /**
   * 指纹对不上的已执行版本。
   *
   * 说明有人改了旧版迁移的 SQL——老库因此拿不到新结构，
   * 正确做法是**加一版新迁移**。
   */
  drifted: { version: number; name: string; recorded: string; current: string }[];
}

/** 迁移选项。 */
export interface MigrationOptions {
  /** 时钟注入（测试用，保证落库时间可复现）。 */
  now?: () => string;
}

/** SHA-256 指纹（十六进制前 16 位，够用且好读）。 */
export function fingerprint(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex').slice(0, 16);
}

/** 表是否存在。 */
export function tableExists(conn: DatabaseSync, name: string): boolean {
  const row = conn
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { name: string } | undefined;
  return row !== undefined;
}

/** 索引是否存在。 */
export function indexExists(conn: DatabaseSync, name: string): boolean {
  const row = conn
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get(name) as { name: string } | undefined;
  return row !== undefined;
}

/** 触发器是否存在。 */
export function triggerExists(conn: DatabaseSync, name: string): boolean {
  const row = conn
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?")
    .get(name) as { name: string } | undefined;
  return row !== undefined;
}

/**
 * v1：基线结构。
 *
 * 建全库除方案条目表以外的所有表。老库上这些 `IF NOT EXISTS` 是空操作，
 * 所以老库跑完 v1 也不会丢数据。
 */
const MIGRATION_V1_BASE: Migration = {
  version: 1,
  name: 'base_schema',
  sql: BASE_TABLES_SQL.join('\n'),
  up: (conn) => {
    const before = countTables(conn);
    for (const sql of BASE_TABLES_SQL) {
      conn.exec(sql);
    }
    const after = countTables(conn);
    return {
      changed: after > before,
      detail: `基线结构就位：表 ${before} → ${after} 张`,
    };
  },
};

/**
 * v2：方案条目表落地。
 *
 * 老库里这张表叫 `plan_version_entries`（JSON 全文 + 两列可查）；
 * 这一版把它换成 `plan_entries`，并补上查询要用的列式字段
 * （序列 UID、层号、证据粒度、单位、工具、测值）——
 * 台次板要按序列筛条目，不该每次去解 JSON。
 * 搬行在 JS 里做（逐行 JSON.parse），不依赖 SQLite 的 JSON1 扩展。
 */
const MIGRATION_V2_PLAN_ENTRIES: Migration = {
  version: 2,
  name: 'plan_entries_table',
  sql: PLAN_ENTRIES_TABLE_SQL,
  up: (conn) => {
    const hasLegacy = tableExists(conn, 'plan_version_entries');
    conn.exec(PLAN_ENTRIES_TABLE_SQL);
    if (!hasLegacy) {
      return { changed: true, detail: '新建方案条目表 plan_entries' };
    }
    const legacyRows = conn
      .prepare(
        `SELECT case_id, plan_version, entry_index, measurement_id, param_name, entry_json
           FROM plan_version_entries
          ORDER BY case_id, plan_version, entry_index`,
      )
      .all() as {
      case_id: string;
      plan_version: number;
      entry_index: number;
      measurement_id: string;
      param_name: string;
      entry_json: string;
    }[];
    const insert = conn.prepare(
      `INSERT OR REPLACE INTO plan_entries
         (case_id, plan_version, entry_index, measurement_id, param_name,
          value, unit, tool_name, study_instance_uid, series_instance_uid,
          sop_instance_uid, frame_number, granularity, entry_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of legacyRows) {
      const entry = parseEntryJson(row.entry_json);
      insert.run(
        row.case_id,
        row.plan_version,
        row.entry_index,
        row.measurement_id,
        row.param_name,
        entry.value ?? null,
        entry.unit ?? null,
        entry.tool_name ?? null,
        entry.study_instance_uid ?? null,
        entry.series_instance_uid ?? null,
        entry.sop_instance_uid ?? null,
        entry.frame_number ?? null,
        entry.granularity ?? null,
        row.entry_json,
      );
    }
    conn.exec('DROP TABLE plan_version_entries');
    return {
      changed: true,
      detail: `方案条目表换名 plan_version_entries → plan_entries，搬行 ${legacyRows.length} 条`,
    };
  },
};

/** 老条目 JSON 里要抽成列的字段。 */
interface LegacyEntryFields {
  value?: number | null;
  unit?: string | null;
  tool_name?: string | null;
  study_instance_uid?: string | null;
  series_instance_uid?: string | null;
  sop_instance_uid?: string | null;
  frame_number?: number | null;
  granularity?: string | null;
}

/** 解析条目 JSON；解析失败不当场炸，返回空字段（原文仍进 `entry_json`）。 */
function parseEntryJson(raw: string): LegacyEntryFields {
  try {
    const parsed = JSON.parse(raw) as LegacyEntryFields;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * v3：归档清理日志表。
 *
 * M8-b 要按年落分区表（`events_2026` / `audit_2026`），保留期外的整表删除
 * 必须逐表留痕——「库为什么变小」这件事得能回答，不能靠人记得。
 *
 * 这张表**只追加**（与审计表同一条纪律），所以不建 UPDATE / DELETE 触发器，
 * 改表结构的动作本来也不该出现在归档日志里。
 */
const MIGRATION_V3_ARCHIVE_CLEANUP_LOG: Migration = {
  version: 3,
  name: 'archive_cleanup_log',
  sql: ARCHIVE_CLEANUP_LOG_TABLE_SQL,
  up: (conn) => {
    const before = countTables(conn);
    conn.exec(ARCHIVE_CLEANUP_LOG_TABLE_SQL);
    const after = countTables(conn);
    return {
      changed: after > before,
      detail: `归档清理日志表就位：表 ${before} → ${after} 张`,
    };
  },
};

/**
 * v4：入站事件去重台账。
 *
 * T44 的入站双模式（排台回调 / 轮询拉取）都走同一条去重口径：
 * 事件指纹落主键，同一指纹第二次到达插不进去 → 判重复 → 不重复刷新与写回。
 *
 * 老库上这句 `IF NOT EXISTS` 是空操作，跑完不丢数据。
 */
const MIGRATION_V4_INBOUND_EVENTS: Migration = {
  version: 4,
  name: 'inbound_events',
  sql: INBOUND_EVENTS_TABLE_SQL,
  up: (conn) => {
    const before = countTables(conn);
    conn.exec(INBOUND_EVENTS_TABLE_SQL);
    const after = countTables(conn);
    return {
      changed: after > before,
      detail: `入站事件去重台账就位：表 ${before} → ${after} 张`,
    };
  },
};

/**
 * v5：导出授权台账。
 *
 * R7 的「含姓名或住院号须显式勾选并记审计」要有地方记这次勾选：
 * 授权台账记**放行了什么**（字段、谁、何时、到什么时候失效），
 * 审计行记**这次勾选发生过**（谁点的、点了哪些字段、为什么）。
 *
 * 老库上这句 `IF NOT EXISTS` 是空操作，跑完不丢数据。
 */
const MIGRATION_V5_EXPORT_CONSENTS: Migration = {
  version: 5,
  name: 'export_consents',
  sql: EXPORT_CONSENTS_TABLE_SQL,
  up: (conn) => {
    const before = countTables(conn);
    conn.exec(EXPORT_CONSENTS_TABLE_SQL);
    const after = countTables(conn);
    return {
      changed: after > before,
      detail: `导出授权台账就位：表 ${before} → ${after} 张`,
    };
  },
};

/** 迁移清单（按版本号升序执行）。 */
export const MIGRATIONS: readonly Migration[] = [
  MIGRATION_V1_BASE,
  MIGRATION_V2_PLAN_ENTRIES,
  MIGRATION_V3_ARCHIVE_CLEANUP_LOG,
  MIGRATION_V4_INBOUND_EVENTS,
  MIGRATION_V5_EXPORT_CONSENTS,
];

/** 库里现有多少张表（不含 SQLite 内部表）。 */
function countTables(conn: DatabaseSync): number {
  const row = conn
    .prepare("SELECT COUNT(*) AS total FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .get() as { total: number };
  return row.total;
}

/** 当前库已迁移到的版本号（空库为 0）。 */
export function currentSchemaVersion(conn: DatabaseSync): number {
  if (!tableExists(conn, 'schema_migrations')) return 0;
  const row = conn.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as
    | { version: number | null }
    | undefined;
  return row?.version ?? 0;
}

/** 已执行迁移的台账行。 */
function readLedger(conn: DatabaseSync): { version: number; name: string; checksum: string }[] {
  if (!tableExists(conn, 'schema_migrations')) return [];
  return conn
    .prepare('SELECT version, name, checksum FROM schema_migrations ORDER BY version')
    .all() as { version: number; name: string; checksum: string }[];
}

/**
 * 执行迁移（幂等）。
 *
 * 同一版本重复执行不报错、不重复建表：已在台账里的版本直接跳过。
 */
export function migrate(conn: DatabaseSync, options: MigrationOptions = {}): MigrationResult {
  const now = options.now ?? (() => new Date().toISOString());
  // 台账表本身要先在：不然连「跑过哪些版本」都记不住。
  conn.exec(SCHEMA_MIGRATIONS_TABLE_SQL);

  const fromVersion = currentSchemaVersion(conn);
  const ledger = new Map(readLedger(conn).map((row) => [row.version, row]));
  const applied: MigrationOutcome[] = [];
  const skipped: { version: number; name: string }[] = [];
  const drifted: MigrationResult['drifted'] = [];

  for (const migration of MIGRATIONS) {
    const recorded = ledger.get(migration.version);
    if (recorded) {
      skipped.push({ version: migration.version, name: migration.name });
      const current = fingerprint(migration.sql);
      if (recorded.checksum !== current) {
        drifted.push({
          version: migration.version,
          name: migration.name,
          recorded: recorded.checksum,
          current,
        });
      }
      continue;
    }
    const at = now();
    conn.exec('BEGIN IMMEDIATE');
    try {
      const outcome = migration.up(conn);
      conn
        .prepare('INSERT INTO schema_migrations (version, name, applied_at, checksum) VALUES (?, ?, ?, ?)')
        .run(migration.version, migration.name, at, fingerprint(migration.sql));
      conn.exec('COMMIT');
      applied.push({ version: migration.version, name: migration.name, ...outcome });
    } catch (error) {
      try {
        conn.exec('ROLLBACK');
      } catch {
        // 回滚本身失败时保留原始错误，不覆盖根因。
      }
      throw error;
    }
  }

  return {
    from_version: fromVersion,
    to_version: currentSchemaVersion(conn),
    applied,
    skipped,
    drifted,
  };
}

/**
 * 保证库结构就位（各 store 打开连接后调它）。
 *
 * 幂等：跑第二遍直接跳过，不重复建表。
 */
export function ensureSchema(conn: DatabaseSync, options: MigrationOptions = {}): MigrationResult {
  return migrate(conn, options);
}

/** 全库应有的表名清单（用于自检：库结构是不是齐了）。 */
export const EXPECTED_TABLES: readonly string[] = [
  'schema_migrations',
  'cases',
  'plans',
  'plan_versions',
  'plan_entries',
  'plan_version_pointer',
  'writeback_queue',
  'audit_log',
  'events',
  'measurements',
  'measurement_revisions',
  'measurement_events',
  'case_states',
  'case_state_history',
  'plan_states',
  'plan_state_history',
  'consult_notes',
  'consult_note_queue',
  'archive_cleanup_log',
  'inbound_events',
  'export_consents',
];

/** 全库应有的关键索引（任务要求的四个 + 方案条目查询索引）。 */
export const EXPECTED_INDEXES: readonly string[] = [
  'idx_cases_status_scheduled',
  'idx_plans_case_version',
  'idx_audit_log_case_created',
  'idx_writeback_queue_state',
  'idx_plan_entries_series',
];
