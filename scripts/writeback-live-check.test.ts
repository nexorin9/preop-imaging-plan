import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { runWritebackLiveCheck } from './writeback-live-check.ts';
import { WRITEBACK_BODY_FIELDS, WRITEBACK_ENTRY_FIELDS } from '../server/src/writeback/body.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('写回端到端真实路径：环境变量凭据 → 真实 HTTP POST → 排台侧收到幂等键与写回契约', async () => {
  const outPath = join(PROJECT_ROOT, 'reports', 'writeback-live-check.json');
  const result = await runWritebackLiveCheck({
    planPath: join(PROJECT_ROOT, 'tests', 'samples', 'plan-sample-cn.json'),
    outPath,
  });

  assert.equal(result.exit_code, 0, `命令行失败：${result.stderr}`);
  assert.equal(result.requests.length, 1);

  const request = result.requests[0];
  assert.ok(request);
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/api/v1/surgery-plans');
  // 凭据只经环境变量传入，并随真实请求发出。
  assert.equal(request.headers.authorization, `Bearer ${result.token}`);
  // 幂等键由台次与版本派生，版本取自方案对象。
  assert.equal(request.headers['idempotency-key'], 'plan/TK20261124001/1');
  assert.equal(request.headers['content-type'], 'application/json');

  const body = request.body as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), [...WRITEBACK_BODY_FIELDS].sort());
  assert.equal(body.case_id, 'TK20261124001');
  assert.equal(body.encounter_no, 'ZY20261124001');
  assert.equal(body.plan_version, 1);
  assert.equal(body.status, 'pending_confirm');
  assert.equal(body.confirmed_by, 'D0017');

  const entries = body.entries as Array<Record<string, unknown>>;
  assert.equal(entries.length, 3);
  for (const entry of entries) {
    assert.deepEqual(Object.keys(entry).sort(), [...WRITEBACK_ENTRY_FIELDS].sort());
  }
  // 每条条目都带序列 UID；实例级条目带层号，序列级条目层号为空但标了粒度。
  const instanceLevel = entries.filter((entry) => entry.granularity === 'instance');
  assert.equal(instanceLevel.length, 2);
  assert.ok(instanceLevel.every((entry) => typeof entry.frame_number === 'number'));
  const seriesLevel = entries.filter((entry) => entry.granularity === 'series');
  assert.equal(seriesLevel.length, 1);
  assert.equal(seriesLevel[0]?.frame_number, null);
  assert.ok(entries.every((entry) => typeof entry.series_instance_uid === 'string'));

  // 排台侧回执号回到命令行输出里。
  assert.match(result.stdout, /RC-LIVE-0001/);
  // 令牌不出现在命令行输出与报告里。
  assert.ok(!result.stdout.includes(result.token));
  assert.ok(!result.stderr.includes(result.token));

  const report = JSON.parse(readFileSync(outPath, 'utf8')) as Record<string, unknown>;
  assert.equal(report.mode, 'live');
  const resultSection = report.result as Record<string, unknown>;
  assert.equal(resultSection.receipt_code, 'RC-LIVE-0001');
  assert.equal(resultSection.http_status, 200);
  assert.equal(resultSection.duplicate, false);
  assert.equal(resultSection.idempotency_key, 'plan/TK20261124001/1');
  assert.ok(!readFileSync(outPath, 'utf8').includes(result.token));
});

test('中文列名与英文列名两次写回的请求体逐字段相等', async () => {
  const cn = await runWritebackLiveCheck({
    planPath: join(PROJECT_ROOT, 'tests', 'samples', 'plan-sample-cn.json'),
    outPath: join(PROJECT_ROOT, 'reports', 'writeback-live-check-cn.json'),
  });
  const en = await runWritebackLiveCheck({
    planPath: join(PROJECT_ROOT, 'tests', 'samples', 'plan-sample.json'),
    outPath: join(PROJECT_ROOT, 'reports', 'writeback-live-check-en.json'),
  });

  assert.equal(cn.exit_code, 0, `中文列名写回失败：${cn.stderr}`);
  assert.equal(en.exit_code, 0, `英文列名写回失败：${en.stderr}`);
  const cnBody = cn.requests[0]?.body;
  const enBody = en.requests[0]?.body;
  assert.deepEqual(cnBody, enBody);
  assert.equal(cn.requests[0]?.headers['idempotency-key'], en.requests[0]?.headers['idempotency-key']);
});
