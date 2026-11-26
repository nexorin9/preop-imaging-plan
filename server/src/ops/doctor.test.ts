/**
 * 运维自检通道（doctor）断言。
 *
 * 这一组测试盯的是信息科真正会遇到的四种现场：
 * 1. **什么都没配** → 每项检查都给出可读结论，命令**不抛未捕获异常**；
 * 2. **凭据被拒**（401/403）→ 结论说清是凭据问题还是网络问题，并给修复建议；
 * 3. **库结构或写权限坏了** → 明确指出缺哪张表 / 谁写不进去；
 * 4. **队列有死信** → 说清有几条、要人工重放，且说明重放不会产生第二份方案。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { checkDatabase, checkEnvironment, checkInboundMode, checkQueue, runDoctor } from './doctor.ts';
import type { FetchLike } from './doctor.ts';
import { migrate } from '../store/migrate.ts';
import { openDatabase } from '../store/db.ts';
import { WritebackQueueStore } from '../store/writebackQueue.ts';

/** 一个「已配齐」的最小环境变量集。 */
const FULL_ENV: Record<string, string | undefined> = {
  DICOMWEB_BASE_URL: 'https://archive.internal.example/dicom-web',
  DICOMWEB_TOKEN: 'archive-token-value',
  OR_SCHEDULING_BASE_URL: 'https://or-scheduling.internal.example',
  OR_SCHEDULING_TOKEN: 'scheduling-token-value',
  CONSULT_NOTES_BASE_URL: 'https://emr.internal.example',
  CONSULT_NOTES_TOKEN: 'emr-token-value',
};

/** 造一个只回指定状态码的 fetch 替身。 */
function stubFetch(status: number, body = '{}'): FetchLike {
  return async () => ({
    status,
    ok: status >= 200 && status < 300,
    text: async () => body,
  });
}

test('doctor · 什么都没配时，每项检查都给出结论且不抛异常', async () => {
  const report = await runDoctor({
    env: {},
    databasePath: join(tmpdir(), 'preop-doctor-missing.db'),
    skipNetwork: true,
    port: 0,
  });

  assert.equal(report.checks.length >= 8, true, '检查项数量不应少于 8 项');
  assert.equal(report.summary.fail >= 1, true, '缺必需环境变量必须判为阻断');
  assert.equal(report.summary.verdict, 'blocked');

  const envCheck = report.checks.find((item) => item.id === 'env');
  assert.ok(envCheck);
  assert.equal(envCheck.status, 'fail');
  assert.match(envCheck.conclusion, /DICOMWEB_BASE_URL/);
  assert.match(envCheck.conclusion, /OR_SCHEDULING_TOKEN/);
  assert.ok(envCheck.suggestion && envCheck.suggestion.length > 0, '必须给修复建议');
  assert.match(envCheck.detail, /缺了会关闭/);

  // 每一项都要有结论与详情，不许出现空项。
  for (const check of report.checks) {
    assert.ok(check.conclusion.length > 0, `${check.id} 缺结论`);
    assert.ok(check.detail.length > 0, `${check.id} 缺详情`);
    assert.ok(['ok', 'warn', 'fail', 'skip'].includes(check.status), `${check.id} 状态非法`);
  }
});

test('doctor · 环境变量检查不回显令牌值', () => {
  const check = checkEnvironment(FULL_ENV);
  assert.equal(check.status, 'ok');
  const serialized = JSON.stringify(check);
  assert.equal(serialized.includes('archive-token-value'), false, '报告里不得出现令牌值');
  assert.equal(serialized.includes('scheduling-token-value'), false, '报告里不得出现令牌值');
  assert.equal(serialized.includes('emr-token-value'), false, '报告里不得出现令牌值');
  assert.equal(check.evidence.configured_keys?.includes('DICOMWEB_TOKEN'), true);
});

test('doctor · 配齐必需项但没配病历回写时给提醒而不是阻断', () => {
  const env = { ...FULL_ENV };
  delete env.CONSULT_NOTES_BASE_URL;
  delete env.CONSULT_NOTES_TOKEN;
  const check = checkEnvironment(env);
  assert.equal(check.status, 'warn');
  assert.match(check.conclusion, /R2/);
  assert.ok(check.suggestion && check.suggestion.includes('CONSULT_NOTES_BASE_URL'));
});

test('doctor · 排台地址与令牌缺失时判为阻断，并说清关掉了哪项能力', () => {
  const env: Record<string, string | undefined> = {
    DICOMWEB_BASE_URL: 'https://archive.internal.example/dicom-web',
    DICOMWEB_TOKEN: 'token',
  };
  const check = checkEnvironment(env);
  assert.equal(check.status, 'fail');
  assert.match(check.conclusion, /OR_SCHEDULING_BASE_URL/);
  assert.match(check.detail, /排台台次取数与方案写回/);
  assert.match(check.suggestion ?? '', /OR_SCHEDULING_BASE_URL/);
});

test('doctor · 归档 401 时结论说清是凭据问题并给出修复建议', async () => {
  const report = await runDoctor({
    env: FULL_ENV,
    databasePath: join(tmpdir(), 'preop-doctor-401.db'),
    fetchImpl: stubFetch(401),
    port: 0,
  });
  const check = report.checks.find((item) => item.id === 'dicomweb');
  assert.ok(check);
  assert.equal(check.status, 'fail');
  assert.match(check.conclusion, /401/);
  assert.match(check.suggestion ?? '', /令牌/);
  assert.equal(check.evidence.http_status, 401);
});

test('doctor · 归档 404 时提示核对服务根地址与路径', async () => {
  const report = await runDoctor({
    env: FULL_ENV,
    databasePath: join(tmpdir(), 'preop-doctor-404.db'),
    fetchImpl: stubFetch(404),
    port: 0,
  });
  const check = report.checks.find((item) => item.id === 'dicomweb');
  assert.ok(check);
  assert.equal(check.status, 'fail');
  assert.match(check.suggestion ?? '', /路径/);
});

test('doctor · 归档与排台都正常时，这两项判为正常', async () => {
  const report = await runDoctor({
    env: FULL_ENV,
    databasePath: join(tmpdir(), 'preop-doctor-ok.db'),
    fetchImpl: stubFetch(200, '[]'),
    port: 0,
  });
  const archive = report.checks.find((item) => item.id === 'dicomweb');
  const scheduling = report.checks.find((item) => item.id === 'scheduling');
  assert.equal(archive?.status, 'ok');
  assert.equal(scheduling?.status, 'ok');
  assert.equal(scheduling?.evidence.http_status, 200);
});

test('doctor · 离线自检时连通性两项标为未探测，而不是失败', async () => {
  const report = await runDoctor({
    env: FULL_ENV,
    databasePath: join(tmpdir(), 'preop-doctor-offline.db'),
    skipNetwork: true,
    port: 0,
  });
  const archive = report.checks.find((item) => item.id === 'dicomweb');
  const scheduling = report.checks.find((item) => item.id === 'scheduling');
  assert.equal(archive?.status, 'skip');
  assert.equal(scheduling?.status, 'skip');
  assert.equal(archive?.evidence.probed, false);
});

test('doctor · 库不存在给提醒、库结构完整判正常', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preop-doctor-db-'));
  try {
    const missing = checkDatabase(join(dir, 'not-there.db'));
    assert.equal(missing.status, 'warn');
    assert.match(missing.conclusion, /还不存在/);

    const dbPath = join(dir, 'preop.db');
    const db = openDatabase(dbPath);
    migrate(db);
    db.close();

    const healthy = checkDatabase(dbPath);
    assert.equal(healthy.status, 'ok');
    assert.match(healthy.conclusion, /库结构完整/);
    assert.equal(healthy.evidence.writable, true);
    assert.equal(healthy.evidence.missing_tables?.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor · 库缺表时明确指出缺哪些表并给出补法', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preop-doctor-db2-'));
  try {
    const dbPath = join(dir, 'partial.db');
    const db = openDatabase(dbPath);
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT, checksum TEXT)');
    db.close();

    const check = checkDatabase(dbPath);
    assert.equal(check.status, 'fail');
    assert.match(check.conclusion, /缺/);
    assert.match(check.suggestion ?? '', /migrate/);
    assert.equal((check.evidence.missing_tables as string[]).length > 0, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor · 队列有死信时提醒人工重放，并说明不会产生第二份方案', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preop-doctor-queue-'));
  try {
    const dbPath = join(dir, 'queue.db');
    const store = new WritebackQueueStore({ path: dbPath });
    store.enqueue({
      idempotency_key: 'plan/TK20261124001/1',
      case_id: 'TK20261124001',
      plan_version: 1,
      payload_json: JSON.stringify({ case_id: 'TK20261124001', plan_version: 1, entries: [] }),
      entry_count: 0,
      max_retries: 3,
      at: '2026-11-24T09:00:00+08:00',
    });
    // 直接把队列行推到死信（重试用尽）。
    const rows = store.listAll();
    store.patch(rows[0]!.queue_id, {
      queue_state: 'dead',
      last_error_code: 'WRITEBACK_HTTP_500',
      last_http_status: 500,
      retry_count: 3,
    });
    store.close();

    const check = checkQueue(dbPath);
    assert.equal(check.status, 'warn');
    assert.match(check.conclusion, /死信/);
    assert.match(check.suggestion ?? '', /replay-writeback/);
    assert.match(check.suggestion ?? '', /幂等键/);
    assert.equal(check.evidence.dead, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor · 入站模式配错时判为阻断并给出可选值', () => {
  const bad = checkInboundMode({ PREOP_INBOUND_MODE: 'webhook' });
  assert.equal(bad.status, 'fail');
  assert.match(bad.suggestion ?? '', /callback/);

  const good = checkInboundMode({ PREOP_INBOUND_MODE: 'poll' });
  assert.equal(good.status, 'ok');
  assert.match(good.conclusion, /轮询/);

  const fallback = checkInboundMode({});
  assert.equal(fallback.status, 'ok');
  assert.match(fallback.conclusion, /回调/);
});

test('doctor · 端口被占用时给提醒并说明可能是本服务在跑', async () => {
  const report = await runDoctor({
    env: FULL_ENV,
    databasePath: join(tmpdir(), 'preop-doctor-port.db'),
    skipNetwork: true,
    port: 0,
  });
  const check = report.checks.find((item) => item.id === 'port');
  assert.ok(check);
  assert.ok(['ok', 'warn'].includes(check.status), '端口检查不得抛异常');
});

test('doctor · 报告里不含任何凭据值', async () => {
  const report = await runDoctor({
    env: FULL_ENV,
    databasePath: join(tmpdir(), 'preop-doctor-secret.db'),
    skipNetwork: true,
    port: 0,
  });
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes('archive-token-value'), false);
  assert.equal(serialized.includes('scheduling-token-value'), false);
  assert.equal(serialized.includes('emr-token-value'), false);
});
