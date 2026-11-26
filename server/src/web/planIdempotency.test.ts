/**
 * 幂等台账查询接口的断言（只读路由）。
 *
 * 这一组测试盯三件事：
 * 1. 载荷答得出「这一台次上有几份方案、某个键投递了几次、首次结果是什么」；
 * 2. 路由**只读**：没有一条 HTTP 写入口能改台账（占键 / 补回执是业务动作）；
 * 3. 缺台次号 → 400 + 可读错误码，不是 500；版本链路由不被本路由吞掉。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';

import { PlanIdempotencyStore } from '../store/planIdempotency.ts';
import { createRequestHandler } from './handler.ts';
import { PLAN_IDEMPOTENCY_PREFIX, createPlanIdempotencyHandler } from './planIdempotency.ts';

const CASE_ID = 'TK20261124001';
const AT = '2026-11-24T09:00:00+08:00';

async function withServer(
  store: PlanIdempotencyStore,
  run: (base: string) => Promise<void>,
): Promise<void> {
  const handler = createRequestHandler({
    webRoot: join(process.cwd(), 'web'),
    getSlice: () => ({ case_id: CASE_ID, entries: [], warnings: [] }),
    planIdempotency: createPlanIdempotencyHandler({ getStore: () => store }),
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('幂等台账查询接口：台账行、投递次数、首次结果与这一台次上的方案份数', async () => {
  const store = new PlanIdempotencyStore({ now: () => AT });
  try {
    const claim = store.claimPlanSubmission({
      case_id: CASE_ID,
      plan_version: 1,
      content_digest: 'digest-A',
      actor: 'D0017',
      at: AT,
    });
    store.completePlanSubmission(claim.record.idempotency_key, {
      case_id: CASE_ID,
      plan_version: 1,
      idempotency_key: claim.record.idempotency_key,
      status: 'draft',
      status_label: '草稿',
      receipt_code: null,
      confirmed_by: null,
      confirmed_at: null,
      created_by: 'D0017',
      created_at: AT,
      entry_count: 7,
    });
    store.attachReceipt(claim.record.idempotency_key, {
      receipt_code: 'RC-20261125-0011',
      http_status: 200,
    });
    store.attachConfirmation(claim.record.idempotency_key, {
      confirmed_by: 'D0017',
      confirmed_at: '2026-11-24T10:20:00+08:00',
    });
    // 重复投递一次：计数 +1，首次结果不动。
    store.claimPlanSubmission({
      case_id: CASE_ID,
      plan_version: 1,
      content_digest: 'digest-A',
      actor: 'D0018',
      at: '2026-11-24T09:30:00+08:00',
    });

    await withServer(store, async (base) => {
      const response = await fetch(`${base}${PLAN_IDEMPOTENCY_PREFIX}${CASE_ID}/plans/idempotency`);
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        case_id: string;
        count: number;
        plan_count: number;
        ledger: Array<{
          idempotency_key: string;
          idempotency_key_label: string;
          plan_version: number;
          claim_state: string;
          submission_count: number;
          receipt_code: string | null;
          confirmed_by: string | null;
          confirmed_at: string | null;
          first_result: { created_by: string; entry_count: number } | null;
        }>;
      };
      assert.equal(body.case_id, CASE_ID);
      assert.equal(body.count, 1);
      // 这一台次上有几份方案：同键重投之后仍然是 1。
      assert.equal(body.plan_count, 1);
      assert.equal(body.ledger.length, 1);
      const row = body.ledger[0];
      assert.equal(row?.idempotency_key, 'plan/TK20261124001/1');
      assert.ok(row?.idempotency_key_label.includes('台次 TK20261124001 第 1 版'));
      assert.equal(row?.claim_state, 'completed');
      assert.equal(row?.submission_count, 2);
      assert.equal(row?.receipt_code, 'RC-20261125-0011');
      assert.equal(row?.confirmed_by, 'D0017');
      assert.equal(row?.confirmed_at, '2026-11-24T10:20:00+08:00');
      assert.equal(row?.first_result?.created_by, 'D0017');
      assert.equal(row?.first_result?.entry_count, 7);
    });
  } finally {
    store.close();
  }
});

test('幂等台账路由只读：POST 不改台账；缺台次号回 400', async () => {
  const store = new PlanIdempotencyStore({ now: () => AT });
  try {
    const claim = store.claimPlanSubmission({
      case_id: CASE_ID,
      plan_version: 1,
      content_digest: 'digest-A',
      actor: 'D0017',
      at: AT,
    });
    store.completePlanSubmission(claim.record.idempotency_key, {
      case_id: CASE_ID,
      plan_version: 1,
      idempotency_key: claim.record.idempotency_key,
      status: 'draft',
      status_label: '草稿',
      receipt_code: null,
      confirmed_by: null,
      confirmed_at: null,
      created_by: 'D0017',
      created_at: AT,
      entry_count: 7,
    });
    const before = store.listPlansByCase(CASE_ID);

    await withServer(store, async (base) => {
      const post = await fetch(`${base}${PLAN_IDEMPOTENCY_PREFIX}${CASE_ID}/plans/idempotency`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idempotency_key: 'plan/OTHER/9' }),
      });
      assert.equal(post.status, 405);
      const postBody = (await post.json()) as { error: string };
      assert.equal(postBody.error, 'PLAN_IDEMPOTENCY_ROUTE_READ_ONLY');

      // 缺台次号 → 400（不是 500）。
      const missing = await fetch(`${base}${PLAN_IDEMPOTENCY_PREFIX}/plans/idempotency`);
      assert.equal(missing.status, 400);
      const missingBody = (await missing.json()) as { error: string };
      assert.equal(missingBody.error, 'PLAN_IDEMPOTENCY_CASE_ID_MISSING');
    });

    assert.deepEqual(store.listPlansByCase(CASE_ID), before);
  } finally {
    store.close();
  }
});
