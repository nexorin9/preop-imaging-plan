/**
 * 健康检查载荷（`GET /healthz`）。
 *
 * 口径：**进程活着就是活着**——这个端点永远回 200，不因为归档挂了、
 * 排台挂了、库写不了就回 5xx。院内监控与容器编排都盯着这个端点，
 * 一旦它跟着下游故障一起红，排障的人就分不清「本产品挂了」还是「归档挂了」。
 *
 * 因此这里把「进程活着」与「依赖健康」分成两层：
 * - `status`：进程与本地库的状态（ok / degraded）；
 * - `database` / `queue` / `last_pull`：依赖侧的实况，供人判断。
 *
 * 这份载荷由运维通道（doctor）复用：doctor 看的是「缺什么、怎么补」，
 * healthz 看的是「现在什么状态」，两者读同一批事实，不各写一份。
 */

import { existsSync } from 'node:fs';

import { currentSchemaVersion, MIGRATIONS } from '../store/migrate.ts';
import { openDatabase } from '../store/db.ts';
import { probeDatabaseWritable } from './doctor.ts';
import type { WritebackQueueState } from '../store/writebackQueue.ts';

/** 期望的库结构版本（代码里最高的一版迁移）。 */
export const EXPECTED_SCHEMA_VERSION = MIGRATIONS.reduce(
  (max, item) => (item.version > max ? item.version : max),
  0,
);

/** 库状态。 */
export interface HealthDatabase {
  path: string;
  exists: boolean;
  writable: boolean;
  /** 库里已迁移到的版本；读不到时为 null。 */
  schema_version: number | null;
  /** 代码期望的版本。 */
  expected_schema_version: number;
  /** 还差几版迁移。 */
  pending_migrations: number | null;
  error: string | null;
}

/** 队列状态。 */
export interface HealthQueue {
  pending: number;
  retrying: number;
  succeeded: number;
  dead: number;
  /** 待投递 + 重试中。 */
  backlog: number;
  error: string | null;
}

/** 最近一次成功取数。 */
export interface HealthLastPull {
  /** 成功时刻（ISO）。 */
  at: string | null;
  /** 来源：台次板快照 / 轮询拉取 / 归档检索。 */
  source: string;
  /** 面向人的一句话。 */
  message: string;
}

/** 健康检查载荷。 */
export interface HealthReport {
  /** 进程与本地库的整体状态。 */
  status: 'ok' | 'degraded';
  service: string;
  node_version: string;
  pid: number;
  started_at: string;
  uptime_seconds: number;
  time: string;
  database: HealthDatabase;
  queue: HealthQueue;
  last_pull: HealthLastPull | null;
  /** 监控接入说明（人看的）。 */
  note: string;
}

/** 组装健康检查载荷的选项。 */
export interface HealthOptions {
  serviceName?: string;
  /** 库路径。 */
  databasePath: string;
  /** 队列状态提供者（读不到时留 null，内部兜底）。 */
  getQueueCounts?: () => Record<string, number>;
  /** 最近一次成功取数（由台次板 / 轮询 / 归档跟踪器提供）。 */
  getLastPull?: () => HealthLastPull | null;
  /** 服务启动时刻。 */
  startedAt?: string;
  /** 取时函数。 */
  now?: () => number;
}

function readSchemaVersion(dbPath: string): number | null {
  let db;
  try {
    db = openDatabase(dbPath);
  } catch {
    return null;
  }
  try {
    return currentSchemaVersion(db);
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      /* 关闭失败不影响结论 */
    }
  }
}

/**
 * 组装健康检查载荷。
 *
 * 任何一项读不出来都只体现在该子项的 `error` 里，**整个载荷照常返回**。
 */
export function buildHealthReport(options: HealthOptions): HealthReport {
  const now = options.now ?? (() => Date.now());
  const startedAt = options.startedAt ?? new Date(now()).toISOString();
  const dbPath = options.databasePath;
  const exists = existsSync(dbPath);
  const writable = exists ? probeDatabaseWritable(dbPath).writable : false;
  const schemaVersion = exists ? readSchemaVersion(dbPath) : null;

  const pendingMigrations =
    schemaVersion === null ? null : Math.max(0, EXPECTED_SCHEMA_VERSION - schemaVersion);
  const database: HealthDatabase = {
    path: dbPath,
    exists,
    writable,
    schema_version: schemaVersion,
    expected_schema_version: EXPECTED_SCHEMA_VERSION,
    pending_migrations: pendingMigrations,
    error: !exists
      ? '库文件还不存在：服务启动时会自动创建；若持续存在，说明数据目录不可写。'
      : !writable
        ? '库文件不可写：测量、台次状态与审计都写不进去。'
        : pendingMigrations !== null && pendingMigrations > 0
          ? `库结构落后 ${pendingMigrations} 版：服务启动时会自动迁移。`
          : null,
  };

  let queue: HealthQueue = {
    pending: 0,
    retrying: 0,
    succeeded: 0,
    dead: 0,
    backlog: 0,
    error: null,
  };
  if (options.getQueueCounts) {
    try {
      const counts = options.getQueueCounts();
      const pending = Number(counts.pending ?? 0);
      const retrying = Number(counts.retrying ?? 0);
      queue = {
        pending,
        retrying,
        succeeded: Number(counts.succeeded ?? 0),
        dead: Number(counts.dead ?? 0),
        backlog: pending + retrying,
        error: null,
      };
    } catch (error) {
      queue = {
        pending: 0,
        retrying: 0,
        succeeded: 0,
        dead: 0,
        backlog: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  let lastPull: HealthLastPull | null = null;
  if (options.getLastPull) {
    try {
      lastPull = options.getLastPull() ?? null;
    } catch {
      lastPull = null;
    }
  }

  const degraded =
    !exists ||
    !writable ||
    (schemaVersion !== null && schemaVersion < EXPECTED_SCHEMA_VERSION) ||
    queue.error !== null;

  return {
    status: degraded ? 'degraded' : 'ok',
    service: options.serviceName ?? 'preop-imaging-plan',
    node_version: process.version,
    pid: process.pid,
    started_at: startedAt,
    uptime_seconds: Math.max(0, Math.round((now() - Date.parse(startedAt)) / 1000)),
    time: new Date(now()).toISOString(),
    database,
    queue,
    last_pull: lastPull,
    note: '本端点恒回 200：进程活着就是活着。下游（归档 / 排台）故障请看 doctor 报告。',
  };
}

/** 队列状态字段名（与队列模块的状态枚举对齐）。 */
export const HEALTH_QUEUE_STATES: readonly WritebackQueueState[] = [
  'pending',
  'retrying',
  'succeeded',
  'dead',
];
