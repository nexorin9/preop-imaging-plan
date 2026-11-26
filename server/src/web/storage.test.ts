/**
 * 存储用量接口断言（M8-b）。
 *
 * 这一组测试盯的是「用量说得清 + 路由不改数据」：
 * 1. `GET /api/v1/storage/usage` 回 200，载荷含逐表行数与字节、分区表清单、清理日志；
 * 2. 非 GET 请求回 405（这条路由**只读**，不开放接口删表）；
 * 3. 载荷里的行数与库里的真实行数一致（不是写死的数）。
 */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { IncomingMessage, ServerResponse } from 'node:http';

import { appendAuditRow } from '../store/audit.ts';
import { migrate } from '../store/migrate.ts';
import { listCleanupLog, storageUsage } from '../store/retention.ts';
import { STORAGE_USAGE_PATH, createStorageHandler } from './storage.ts';

interface Captured {
  status: number;
  body: string;
}

/** 起一个假请求，回调里把响应截下来。 */
function callHandler(
  handler: (req: IncomingMessage, res: ServerResponse) => boolean,
  method: string,
  url: string,
): Captured | undefined {
  let status = 0;
  let body = '';
  const req = { method, url, headers: {} } as unknown as IncomingMessage;
  const res = {
    writeHead(code: number) {
      status = code;
      return res;
    },
    end(chunk?: string) {
      body = chunk ?? '';
      return res;
    },
  } as unknown as ServerResponse;
  const handled = handler(req, res);
  return handled ? { status, body } : undefined;
}

test('M8-b · 存储用量接口回 200，载荷含逐表行数与字节', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preop-storage-web-'));
  const db = new DatabaseSync(join(dir, 'storage.db'));
  try {
    migrate(db);
    const at = '2026-03-05T09:12:00+08:00';
    appendAuditRow(
      db,
      {
        case_id: 'TK20261124001',
        plan_version: 1,
        action: 'confirmation',
        event: 'plan_confirmed',
        actor: 'D0017',
        created_at: at,
      },
      () => at,
    );

    const handler = createStorageHandler({
      getUsage: () => storageUsage(db, () => at),
      getCleanupLog: () => listCleanupLog(db),
    });

    const captured = callHandler(handler, 'GET', STORAGE_USAGE_PATH);
    assert.ok(captured, '这条路径必须被本路由接住');
    assert.equal(captured.status, 200);
    const payload = JSON.parse(captured.body) as {
      database_bytes: number;
      tables: Array<{ name: string; rows: number; bytes: number; kind: string }>;
      summary: { live_tables: number; partition_tables: number; partition_write_failures: number };
      partitions: Array<{ table: string }>;
      cleanup_log: unknown[];
    };

    assert.ok(payload.database_bytes > 0);
    const auditLive = payload.tables.find((item) => item.name === 'audit_log');
    const auditPartition = payload.tables.find((item) => item.name === 'audit_2026');
    assert.equal(auditLive?.rows, 1);
    assert.equal(auditPartition?.rows, 1);
    assert.ok((auditPartition?.bytes ?? 0) > 0);
    assert.equal(payload.summary.partition_tables, 1);
    assert.equal(payload.summary.partition_write_failures, 0);
    assert.ok(payload.partitions.some((item) => item.table === 'audit_2026'));
    assert.ok(Array.isArray(payload.cleanup_log));

    // 行数与库里的真实行数一致（不是写死的数）。
    const real = db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number };
    assert.equal(auditLive?.rows, real.n);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M8-b · 存储用量路由只读：非 GET 回 405，且不命中别的路径', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preop-storage-web-'));
  const db = new DatabaseSync(join(dir, 'storage.db'));
  try {
    migrate(db);
    const handler = createStorageHandler({
      getUsage: () => storageUsage(db, () => '2026-03-05T09:12:00+08:00'),
    });

    const posted = callHandler(handler, 'POST', STORAGE_USAGE_PATH);
    assert.ok(posted);
    assert.equal(posted.status, 405);
    const payload = JSON.parse(posted.body) as { error: string };
    assert.equal(payload.error, 'STORAGE_ROUTE_READ_ONLY');

    // 不是本路由的路径不接。
    assert.equal(callHandler(handler, 'GET', '/api/v1/audit'), undefined);
    assert.equal(callHandler(handler, 'GET', '/healthz'), undefined);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
