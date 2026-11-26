/**
 * 存储用量查询接口（**只读**）：
 * - `GET /api/v1/storage/usage` → 逐表行数与占用字节、年度分区表清单、保留策略与清理日志
 *
 * 为什么只读：这条路由回答的是「库现在多大、哪些表在长、保留策略是什么」。
 * 它**不做**任何删除动作——归档任务由命令行 / 定时作业触发（`npm run retention`），
 * 留一条能删表的 HTTP 路由，等于把「谁都能按一下就删库」这件事摆到接口层。
 *
 * 与审计路由同一条纪律：非 GET / HEAD 的请求当场回 405，
 * 带错误码 `STORAGE_ROUTE_READ_ONLY`。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import type { CleanupLogEntry, StorageUsage } from '../store/retention.ts';

export const STORAGE_USAGE_PATH = '/api/v1/storage/usage';

export interface StorageHandlerOptions {
  /** 取存储用量快照。 */
  getUsage: () => StorageUsage;
  /** 取清理日志（可选）。 */
  getCleanupLog?: () => CleanupLogEntry[];
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload, null, 2));
}

/**
 * 生成存储用量接口处理器。
 *
 * 命中路径 → 处理并返回 true；不是本路由 → 返回 false，交给上层继续匹配。
 */
export function createStorageHandler(
  options: StorageHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => boolean {
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const rawUrl = req.url ?? '';
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, 'http://localhost');
    } catch {
      return false;
    }
    if (parsed.pathname !== STORAGE_USAGE_PATH) {
      return false;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, {
        error: 'STORAGE_ROUTE_READ_ONLY',
        message: '存储用量路由只读：归档清理由命令行 / 定时作业触发，不开放接口删除',
      });
      return true;
    }

    try {
      const usage = options.getUsage();
      const cleanupLog = options.getCleanupLog?.() ?? [];
      const live = usage.tables.filter((item) => item.kind === 'live');
      const partitions = usage.tables.filter((item) => item.kind === 'partition');
      const sumBytes = (items: typeof usage.tables): number =>
        items.reduce((total, item) => total + item.bytes, 0);

      sendJson(res, 200, {
        generated_at: usage.generated_at,
        database_bytes: usage.total_bytes,
        page_size: usage.page_size,
        page_count: usage.page_count,
        tables: usage.tables,
        summary: {
          live_tables: live.length,
          live_bytes: sumBytes(live),
          partition_tables: partitions.length,
          partition_bytes: sumBytes(partitions),
          partition_rows: partitions.reduce((total, item) => total + item.rows, 0),
          partition_write_failures: usage.partition_write_failures.length,
        },
        partitions: usage.partitions,
        cleanup_log: cleanupLog,
        note: '归档保留策略：年度分区表按年落表，保留最近 N 年（默认 3），到期整表删除并逐表留痕。',
      });
    } catch (error) {
      sendJson(res, 500, { error: String(error) });
    }
    return true;
  };
}
