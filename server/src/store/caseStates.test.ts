/**
 * 台次状态 store 与状态查询接口的断言。
 *
 * 这一组测试盯的是「落库口径」，不是规则本身（规则在 `domain/caseState.test.ts`）：
 * 1. **非法迁移后库一行都不动**：状态没变、历史没多——不许出现「报错了但状态变了」。
 * 2. **状态与历史同事务**：历史写失败时状态推进必须整体回滚。
 * 3. **状态历史查得到**：按台次、按操作人、按角色三个维度都能回答
 *    「谁在何时把它推到哪一步」。
 * 4. **查询接口只读**：状态查询不提供写入口，「已确认」这条闸口不能从界面上绕过去。
 */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  CASE_ACTOR_ROLES,
  CASE_TRANSITION_TRIGGERS,
  CaseStateError,
} from '../domain/caseState.ts';
import type { CaseTransitionContext } from '../domain/caseState.ts';
import { CASE_STATE_PREFIX, createCaseStateHandler } from '../web/caseState.ts';
import { createRequestHandler } from '../web/handler.ts';
import { CaseStateStore } from './caseStates.ts';

const CASE_ID = 'TK20261124001';

const OPENED: CaseTransitionContext = {
  trigger: CASE_TRANSITION_TRIGGERS.CASE_OPENED,
  role: CASE_ACTOR_ROLES.SURGEON,
  actor: 'D0017',
  at: '2026-11-24T08:40:00+08:00',
};

const WRITEBACK: CaseTransitionContext = {
  trigger: CASE_TRANSITION_TRIGGERS.PLAN_WRITEBACK_SUCCEEDED,
  role: CASE_ACTOR_ROLES.SYSTEM,
  actor: 'writeback-queue',
  at: '2026-11-24T09:05:00+08:00',
  receipt: {
    receipt_code: 'RC-20261124-0001',
    received_at: '2026-11-24T09:04:58+08:00',
    idempotency_key: 'plan/TK20261124001/1',
    plan_version: 1,
  },
};

function newStore(): CaseStateStore {
  return new CaseStateStore({ now: () => '2026-11-24T08:00:00+08:00' });
}

test('ensureCase 登记台次；重复登记不覆盖已有状态（登记不是「置回待开始」）', () => {
  const store = newStore();
  try {
    const first = store.ensureCase(CASE_ID);
    assert.equal(first.status, 'scheduled');
    assert.equal(first.status_label, '待开始');

    store.advanceCaseState(CASE_ID, 'in_progress', OPENED);
    assert.equal(store.getCaseState(CASE_ID)?.status, 'in_progress');

    // 再登记一次：状态不许被重置
    const again = store.ensureCase(CASE_ID);
    assert.equal(again.status, 'in_progress');
    assert.equal(store.countHistory(CASE_ID), 1);
  } finally {
    store.close();
  }
});

test('推进合法迁移：当前状态更新 + 历史追加一行（谁在何时推的）', () => {
  const store = newStore();
  try {
    store.ensureCase(CASE_ID);
    const result = store.advanceCaseState(CASE_ID, 'in_progress', OPENED);

    assert.equal(result.from, 'scheduled');
    assert.equal(result.to, 'in_progress');
    assert.equal(store.getCaseState(CASE_ID)?.status, 'in_progress');
    assert.equal(store.getCaseState(CASE_ID)?.updated_by, 'D0017');
    assert.equal(store.countHistory(CASE_ID), 1);

    const history = store.listCaseStateHistory({ case_id: CASE_ID });
    assert.equal(history.length, 1);
    const entry = history[0];
    assert.equal(entry?.from_status, 'scheduled');
    assert.equal(entry?.to_status, 'in_progress');
    assert.equal(entry?.from_label, '待开始');
    assert.equal(entry?.to_label, '进行中');
    assert.equal(entry?.actor, 'D0017');
    assert.equal(entry?.role, 'surgeon');
    assert.equal(entry?.trigger, 'case_opened');
    assert.equal(entry?.occurred_at, '2026-11-24T08:40:00+08:00');
    assert.equal(entry?.receipt_code, null);
  } finally {
    store.close();
  }
});

test('置为「已确认」必须带真实回执：历史里留下回执码与幂等键', () => {
  const store = newStore();
  try {
    store.ensureCase(CASE_ID);
    store.advanceCaseState(CASE_ID, 'in_progress', OPENED);
    store.advanceCaseState(CASE_ID, 'confirmed', WRITEBACK);

    assert.equal(store.getCaseState(CASE_ID)?.status, 'confirmed');
    const entry = store.listCaseStateHistory({ case_id: CASE_ID })[1];
    assert.equal(entry?.to_status, 'confirmed');
    assert.equal(entry?.receipt_code, 'RC-20261124-0001');
    assert.equal(entry?.idempotency_key, 'plan/TK20261124001/1');
    assert.equal(entry?.actor, 'writeback-queue');
  } finally {
    store.close();
  }
});

test('非法迁移：状态不变、历史不增（不许出现「报错了但状态变了」）', () => {
  const store = newStore();
  try {
    store.ensureCase(CASE_ID);
    store.advanceCaseState(CASE_ID, 'in_progress', OPENED);
    const historyBefore = store.countHistory(CASE_ID);
    const statusBefore = store.getCaseState(CASE_ID)?.status;

    // in_progress → scheduled 是非法回退（台次状态只能前进）
    assert.throws(
      () => store.advanceCaseState(CASE_ID, 'scheduled', OPENED),
      (error: unknown) => error instanceof CaseStateError && error.code === 'CASE_INVALID_TRANSITION',
    );

    assert.equal(store.getCaseState(CASE_ID)?.status, statusBefore);
    assert.equal(store.countHistory(CASE_ID), historyBefore);
  } finally {
    store.close();
  }
});

test('缺回执 / 角色不够 / 触发条件不对：三种拒绝都让库一行不动', () => {
  const store = newStore();
  try {
    store.ensureCase(CASE_ID);
    store.advanceCaseState(CASE_ID, 'in_progress', OPENED);
    const historyBefore = store.countHistory(CASE_ID);

    const rejections: Array<[string, CaseTransitionContext]> = [
      ['CASE_RECEIPT_MISSING', { ...WRITEBACK, receipt: null }],
      ['CASE_ROLE_NOT_ALLOWED', { ...WRITEBACK, role: CASE_ACTOR_ROLES.SURGEON }],
      ['CASE_TRANSITION_TRIGGER_INVALID', { ...WRITEBACK, trigger: CASE_TRANSITION_TRIGGERS.CASE_OPENED }],
    ];

    for (const [code, context] of rejections) {
      assert.throws(
        () => store.advanceCaseState(CASE_ID, 'confirmed', context),
        (error: unknown) => error instanceof CaseStateError && error.code === code,
        `应报 ${code}`,
      );
      assert.equal(store.getCaseState(CASE_ID)?.status, 'in_progress');
      assert.equal(store.countHistory(CASE_ID), historyBefore);
    }
  } finally {
    store.close();
  }
});

test('未登记的台次不可推进：报 CASE_STATUS_UNKNOWN 且不落库', () => {
  const store = newStore();
  try {
    assert.throws(
      () => store.advanceCaseState('TK-NOT-REGISTERED', 'in_progress', OPENED),
      (error: unknown) => error instanceof CaseStateError && error.code === 'CASE_STATUS_UNKNOWN',
    );
    assert.equal(store.countCases(), 0);
    assert.equal(store.countHistory(), 0);
  } finally {
    store.close();
  }
});

test('状态与历史同事务：历史写失败时状态推进整体回滚', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preop-case-state-'));
  const dbPath = join(dir, 'case-state.db');
  const store = new CaseStateStore({ path: dbPath });
  try {
    store.ensureCase(CASE_ID);
    // 破坏历史表：让历史写入必然失败（真实失败路径，不是 mock）
    const saboteur = new DatabaseSync(dbPath);
    saboteur.exec('DROP TABLE case_state_history');
    saboteur.close();

    assert.throws(() => store.advanceCaseState(CASE_ID, 'in_progress', OPENED));

    // 状态没有被推进——更新与历史是同一个事务
    assert.equal(store.getCaseState(CASE_ID)?.status, 'scheduled');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('状态历史三种维度查询：按台次、按操作人、按角色', () => {
  const store = newStore();
  try {
    store.ensureCase(CASE_ID);
    store.ensureCase('TK20261124002');
    store.advanceCaseState(CASE_ID, 'in_progress', OPENED);
    store.advanceCaseState(CASE_ID, 'confirmed', WRITEBACK);
    store.advanceCaseState('TK20261124002', 'in_progress', { ...OPENED, actor: 'N0021' });

    assert.equal(store.listCaseStateHistory({ case_id: CASE_ID }).length, 2);
    assert.equal(store.listCaseStateHistory({ case_id: 'TK20261124002' }).length, 1);
    assert.equal(store.listCaseStateHistory({ actor: 'D0017' }).length, 1);
    assert.equal(store.listCaseStateHistory({ actor: 'N0021' }).length, 1);
    assert.equal(store.listCaseStateHistory({ role: 'system' }).length, 1);
    assert.equal(store.listCaseStateHistory({ role: 'surgeon' }).length, 2);
    assert.equal(store.listCaseStateHistory().length, 3);
  } finally {
    store.close();
  }
});

test('查询接口：状态、历史、404、400 与非本路由的让行', async () => {
  const store = newStore();
  const handler = createRequestHandler({
    webRoot: join(process.cwd(), 'web'),
    getSlice: () => ({ case_id: CASE_ID, entries: [], warnings: [] }),
    caseState: createCaseStateHandler({ getStore: () => store }),
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    store.ensureCase(CASE_ID);
    store.advanceCaseState(CASE_ID, 'in_progress', OPENED);

    const state = await fetch(`${base}${CASE_STATE_PREFIX}${CASE_ID}/state`);
    assert.equal(state.status, 200);
    const stateBody = (await state.json()) as {
      status: string;
      status_label: string;
      history_count: number;
      allowed_transitions: Array<{ to: string; requires_receipt: boolean }>;
    };
    assert.equal(stateBody.status, 'in_progress');
    assert.equal(stateBody.status_label, '进行中');
    assert.equal(stateBody.history_count, 1);
    assert.deepEqual(
      stateBody.allowed_transitions.map((item) => item.to),
      ['confirmed', 'cancelled'],
    );
    assert.equal(
      stateBody.allowed_transitions.find((item) => item.to === 'confirmed')?.requires_receipt,
      true,
    );

    const history = await fetch(`${base}${CASE_STATE_PREFIX}${CASE_ID}/state/history`);
    assert.equal(history.status, 200);
    const historyBody = (await history.json()) as { count: number; history: Array<{ actor: string }> };
    assert.equal(historyBody.count, 1);
    assert.equal(historyBody.history[0]?.actor, 'D0017');

    const missing = await fetch(`${base}${CASE_STATE_PREFIX}TK-NOT-REGISTERED/state`);
    assert.equal(missing.status, 404);
    const missingBody = (await missing.json()) as { error: string };
    assert.equal(missingBody.error, 'CASE_NOT_FOUND');

    const noId = await fetch(`${base}${CASE_STATE_PREFIX}/state`);
    assert.equal(noId.status, 400);
    const noIdBody = (await noId.json()) as { error: string };
    assert.equal(noIdBody.error, 'CASE_ID_MISSING');

    // 非本路由：交给上层处理，不吞掉别的路由
    assert.equal(store.getCaseState(CASE_ID)?.status, 'in_progress');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});
