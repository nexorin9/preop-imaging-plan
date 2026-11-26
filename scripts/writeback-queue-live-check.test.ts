/**
 * 写回重投队列的端到端演练断言（`npm run check:writeback-queue-live`）。
 *
 * 断言的是**现场会出事的地方**：
 * - 第一次 503 之后条目没丢，方案状态没被误推进；
 * - 退避到期后第二次投递拿到 201，方案挂回台次；
 * - 两次请求带**同一把**幂等键、请求体逐字相同（重投不产生第二份方案）；
 * - 令牌不出现在命令行输出与报告里。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { runWritebackQueueLiveCheck } from './writeback-queue-live-check.ts';

test('端到端：503 → 退避 → 重投 201 → 方案挂回台次，重投带同一把幂等键', async () => {
  const result = await runWritebackQueueLiveCheck();

  // 两次命令都成功退出。
  assert.deepEqual(result.exit_codes, [0, 0]);

  // 排台侧收到两次请求：方法、路径、凭据、幂等键逐条核对。
  assert.equal(result.requests.length, 2);
  for (const request of result.requests) {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/api/v1/surgery-plans');
    assert.equal(request.idempotencyKey, 'plan/TK20261124001/1');
    assert.equal(request.authorization, `Bearer ${result.token}`);
  }
  // 请求体逐字相同：重投送的是同一份方案。
  assert.equal(result.requests[0].body, result.requests[1].body);
  const body = JSON.parse(result.requests[0].body) as Record<string, unknown>;
  assert.equal(body.case_id, 'TK20261124001');
  assert.equal(body.plan_version, 1);
  assert.equal(Array.isArray(body.entries), true);
  assert.equal((body.entries as unknown[]).length, 3);

  // 报告：队列终态「已挂回台次」，方案状态推进到「已写回」。
  const report = result.report as {
    run?: { deliveries?: Array<Record<string, unknown>> };
    queue?: { counts?: Record<string, number>; items?: Array<Record<string, unknown>> };
  } | null;
  assert.ok(report, '应当落盘命令行报告');
  const deliveries = report.run?.deliveries ?? [];
  assert.equal(deliveries.length, 1);
  const delivery = deliveries[0];
  assert.equal(delivery.queue_state, 'succeeded');
  assert.equal(delivery.written_back, true);
  assert.equal(delivery.receipt_class, 'accepted');
  assert.equal(delivery.http_status, 201);
  assert.equal(delivery.receipt_code, 'RC-20261124-0110');
  assert.equal(delivery.plan_status, 'written_back');
  assert.equal(delivery.retry_count, 1);

  // 队列里只有一行（同键不新建第二行）。
  assert.equal(report.queue?.counts?.succeeded, 1);
  assert.equal((report.queue?.items ?? []).length, 1);

  // 令牌不出现在命令行输出与报告里。
  assert.equal(result.stdout.join('\n').includes(result.token), false);
  assert.equal(JSON.stringify(report).includes(result.token), false);
});
