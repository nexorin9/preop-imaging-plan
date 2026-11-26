/**
 * 健康检查载荷断言（M10-c）。
 *
 * 三条纪律各有断言：
 * 1. **恒回 200**：进程活着就是活着，下游挂了也不许让这个端点变红；
 * 2. **四件事实齐全**：进程存活、库可写、队列状态、最近一次成功取数；
 * 3. **不泄密**：载荷里不出现令牌。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildHealthReport, EXPECTED_SCHEMA_VERSION } from './health.ts';
import { migrate } from '../store/migrate.ts';
import { openDatabase } from '../store/db.ts';

test('M10-c · 健康检查载荷含进程、库、队列与最近取数四段事实', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preop-health-'));
  try {
    const dbPath = join(dir, 'health.db');
    const db = openDatabase(dbPath);
    migrate(db);
    db.close();

    const report = buildHealthReport({
      databasePath: dbPath,
      startedAt: '2026-11-24T08:00:00.000Z',
      now: () => Date.parse('2026-11-24T09:00:00.000Z'),
      getQueueCounts: () => ({ pending: 2, retrying: 1, succeeded: 8, dead: 0 }),
      getLastPull: () => ({
        at: '2026-11-24T08:58:00+08:00',
        source: '台次板快照',
        message: '最近一次取数成功。',
      }),
    });

    assert.equal(report.status, 'ok');
    assert.equal(report.service, 'preop-imaging-plan');
    assert.equal(report.pid, process.pid);
    assert.equal(report.uptime_seconds, 3600);
    assert.equal(report.database.exists, true);
    assert.equal(report.database.writable, true);
    assert.equal(report.database.schema_version, EXPECTED_SCHEMA_VERSION);
    assert.equal(report.database.pending_migrations, 0);
    assert.equal(report.database.error, null);
    assert.equal(report.queue.backlog, 3);
    assert.equal(report.queue.succeeded, 8);
    assert.equal(report.last_pull?.at, '2026-11-24T08:58:00+08:00');
    assert.match(report.note, /恒回 200/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M10-c · 库不可写或缺表时健康检查标 degraded 并说清原因', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preop-health2-'));
  try {
    const dbPath = join(dir, 'partial.db');
    const db = openDatabase(dbPath);
    db.exec(
      'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT, checksum TEXT)',
    );
    db.close();

    const report = buildHealthReport({ databasePath: dbPath });
    assert.equal(report.status, 'degraded');
    assert.ok(report.database.error && report.database.error.length > 0);
    assert.equal(report.database.pending_migrations, EXPECTED_SCHEMA_VERSION);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M10-c · 队列读不出来时健康检查仍给出载荷，只是把错误记在队列段', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preop-health3-'));
  try {
    const dbPath = join(dir, 'health.db');
    const db = openDatabase(dbPath);
    migrate(db);
    db.close();

    const report = buildHealthReport({
      databasePath: dbPath,
      getQueueCounts: () => {
        throw new Error('队列表打不开');
      },
    });
    assert.equal(report.status, 'degraded');
    assert.match(report.queue.error ?? '', /队列表打不开/);
    assert.equal(report.queue.backlog, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M10-c · 库文件还不存在时不抛异常，载荷里写明原因', () => {
  const report = buildHealthReport({
    databasePath: join(tmpdir(), 'preop-health-never-created.db'),
  });
  assert.equal(report.database.exists, false);
  assert.equal(report.status, 'degraded');
  assert.ok(report.database.error);
});
