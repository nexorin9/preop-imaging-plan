/**
 * 方案状态查询接口的断言（只读路由）。
 *
 * 这一组测试盯三件事：
 * 1. 路由**只读**：没有任何一条 HTTP 写入口能把方案点成「已写回」；
 * 2. 载荷答得出「这一版走到哪一步、谁推的、还能往前推吗」；
 * 3. 缺台次 / 缺版本 / 版本不存在 → 400 / 404 + 可读错误码，不是 500。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  PLAN_ACTOR_ROLES,
  PLAN_TRANSITION_TRIGGERS,
} from '../domain/planState.ts';
import { PlanStateStore } from '../store/planStates.ts';
import { createRequestHandler } from './handler.ts';
import { PLAN_STATE_PREFIX, createPlanStateHandler } from './planState.ts';

const CASE_ID = 'TK20261124001';

function newStore(): PlanStateStore {
  return new PlanStateStore({ now: () => '2026-11-24T09:00:00+08:00' });
}

test('方案状态查询接口：当前状态、可推进目标、历史、404 与 400', async () => {
  const store = newStore();
  const handler = createRequestHandler({
    webRoot: join(process.cwd(), 'web'),
    getSlice: () => ({ case_id: CASE_ID, entries: [], warnings: [] }),
    planState: createPlanStateHandler({ getStore: () => store }),
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    store.ensurePlan(CASE_ID, 1);
    store.advancePlanState(CASE_ID, 1, 'pending_confirm', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
      role: PLAN_ACTOR_ROLES.SURGEON,
      actor: 'D0017',
      case_id: CASE_ID,
      plan_version: 1,
      at: '2026-11-24T09:00:00+08:00',
    });

    const state = await fetch(`${base}${PLAN_STATE_PREFIX}${CASE_ID}/plans/1/state`);
    assert.equal(state.status, 200);
    const body = (await state.json()) as {
      status: string;
      status_label: string;
      idempotency_key: string;
      history_count: number;
      allowed_transitions: Array<{ to: string; receipt_kind: string; requires_confirmation: boolean }>;
    };
    assert.equal(body.status, 'pending_confirm');
    assert.equal(body.status_label, '待确认');
    assert.equal(body.idempotency_key, 'plan/TK20261124001/1');
    assert.equal(body.history_count, 1);
    // 待确认态可推进到「写回成功 / 写回失败 / 作废」，成功那条要术者已确认 + 真实回执。
    assert.deepEqual(
      body.allowed_transitions.map((item) => item.to).sort(),
      ['cancelled', 'write_failed', 'written_back'],
    );
    const writtenBack = body.allowed_transitions.find((item) => item.to === 'written_back');
    assert.equal(writtenBack?.receipt_kind, 'success');
    assert.equal(writtenBack?.requires_confirmation, true);

    const history = await fetch(`${base}${PLAN_STATE_PREFIX}${CASE_ID}/plans/1/state/history`);
    assert.equal(history.status, 200);
    const historyBody = (await history.json()) as {
      count: number;
      history: Array<{ actor: string; from_status: string; to_status: string }>;
    };
    assert.equal(historyBody.count, 1);
    assert.equal(historyBody.history[0]?.actor, 'D0017');
    assert.equal(historyBody.history[0]?.from_status, 'draft');
    assert.equal(historyBody.history[0]?.to_status, 'pending_confirm');

    // 版本不存在 → 404 + 可读错误码（不是 500）
    const missing = await fetch(`${base}${PLAN_STATE_PREFIX}${CASE_ID}/plans/9/state`);
    assert.equal(missing.status, 404);
    const missingBody = (await missing.json()) as { error: string };
    assert.equal(missingBody.error, 'PLAN_NOT_FOUND');

    // 版本号非法 → 400
    const badVersion = await fetch(`${base}${PLAN_STATE_PREFIX}${CASE_ID}/plans/abc/state`);
    assert.equal(badVersion.status, 400);
    const badVersionBody = (await badVersion.json()) as { error: string };
    assert.equal(badVersionBody.error, 'PLAN_VERSION_INVALID');

    // 缺台次 → 400
    const noId = await fetch(`${base}${PLAN_STATE_PREFIX}/plans/1/state`);
    assert.equal(noId.status, 400);
    const noIdBody = (await noId.json()) as { error: string };
    assert.equal(noIdBody.error, 'PLAN_CASE_ID_MISSING');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test('方案状态路由只读：POST 不改状态，也不新增历史行', async () => {
  const store = newStore();
  const handler = createRequestHandler({
    webRoot: join(process.cwd(), 'web'),
    getSlice: () => ({ case_id: CASE_ID, entries: [], warnings: [] }),
    planState: createPlanStateHandler({ getStore: () => store }),
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    store.ensurePlan(CASE_ID, 1);
    const before = store.getPlanState(CASE_ID, 1);
    const historyBefore = store.countHistory(CASE_ID);

    // 想靠 HTTP 把方案点成「已写回」：路由当场 405，状态与历史一行不动。
    const post = await fetch(`${base}${PLAN_STATE_PREFIX}${CASE_ID}/plans/1/state`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'written_back' }),
    });
    assert.equal(post.status, 405);
    const postBody = (await post.json()) as { error: string };
    assert.equal(postBody.error, 'PLAN_STATE_ROUTE_READ_ONLY');

    const after = store.getPlanState(CASE_ID, 1);
    assert.equal(after?.status, before?.status);
    assert.equal(store.countHistory(CASE_ID), historyBefore);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});
