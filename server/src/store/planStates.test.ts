/**
 * 方案状态 store 的断言（落库口径 + 审计行口径）。
 *
 * 这一组测试盯三件事：
 * 1. **判定在落库之前**：非法跳转被拒后，库里当前状态与历史行数**一行都不动**。
 * 2. **状态与历史同事务**：状态变了历史没留、或历史留了状态没变，都是半拉子。
 * 3. **审计行答得出「谁 / 何时 / 依据哪一版」**：迁移前后状态、触发者、时间、
 *    `plan_version`、幂等键、回执码与响应码全部落库。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  PLAN_ACTOR_ROLES,
  PLAN_TRANSITION_TRIGGERS,
  PlanStateError,
} from '../domain/planState.ts';
import { PlanStateStore } from './planStates.ts';

const CASE_ID = 'TK20261124001';

function newStore(): PlanStateStore {
  return new PlanStateStore({ now: () => '2026-11-24T09:00:00+08:00' });
}

test('登记方案：初始为草稿，幂等登记不覆盖已有状态', () => {
  const store = newStore();
  try {
    const created = store.ensurePlan(CASE_ID, 1);
    assert.equal(created.status, 'draft');
    assert.equal(created.status_label, '草稿');
    assert.equal(created.idempotency_key, 'plan/TK20261124001/1');

    store.advancePlanState(CASE_ID, 1, 'pending_confirm', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
      role: PLAN_ACTOR_ROLES.SURGEON,
      actor: 'D0017',
      case_id: CASE_ID,
      plan_version: 1,
    });

    // 再登记一次：状态不得被重置回草稿。
    const again = store.ensurePlan(CASE_ID, 1);
    assert.equal(again.status, 'pending_confirm');
    assert.equal(store.countPlans(), 1);
  } finally {
    store.close();
  }
});

test('非法跳转被拒：当前状态与历史行数一行都不动', () => {
  const store = newStore();
  try {
    store.ensurePlan(CASE_ID, 1);
    const before = store.getPlanState(CASE_ID, 1);
    const historyBefore = store.countHistory(CASE_ID);

    let caught: unknown;
    try {
      store.advancePlanState(CASE_ID, 1, 'written_back', {
        trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_SUCCEEDED,
        role: PLAN_ACTOR_ROLES.SYSTEM,
        actor: 'writeback-queue',
        case_id: CASE_ID,
        plan_version: 1,
        confirmed_by: 'D0017',
        receipt: {
          receipt_code: 'RC-20261124-0001',
          http_status: 200,
          received_at: '2026-11-24T09:04:58+08:00',
        },
      });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof PlanStateError);
    assert.equal(caught.code, 'PLAN_INVALID_TRANSITION');

    const after = store.getPlanState(CASE_ID, 1);
    assert.equal(after?.status, before?.status);
    assert.equal(store.countHistory(CASE_ID), historyBefore);
  } finally {
    store.close();
  }
});

test('推进成功：状态更新与历史追加同事务，历史行带全审计上下文', () => {
  const store = newStore();
  try {
    store.ensurePlan(CASE_ID, 1);
    const result = store.advancePlanState(CASE_ID, 1, 'pending_confirm', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
      role: PLAN_ACTOR_ROLES.SURGEON,
      actor: 'D0017',
      case_id: CASE_ID,
      plan_version: 1,
      at: '2026-11-24T09:00:00+08:00',
    });
    assert.equal(result.to, 'pending_confirm');

    const state = store.getPlanState(CASE_ID, 1);
    assert.equal(state?.status, 'pending_confirm');
    assert.equal(state?.updated_by, 'D0017');

    const history = store.listPlanStateHistory({ case_id: CASE_ID });
    assert.equal(history.length, 1);
    const row = history[0]!;
    assert.equal(row.from_status, 'draft');
    assert.equal(row.to_status, 'pending_confirm');
    assert.equal(row.from_label, '草稿');
    assert.equal(row.to_label, '待确认');
    assert.equal(row.actor, 'D0017');
    assert.equal(row.trigger, 'plan_submitted_for_confirm');
    assert.equal(row.trigger_label, '术者提交方案待确认');
    assert.equal(row.occurred_at, '2026-11-24T09:00:00+08:00');
    assert.equal(row.plan_version, 1);
    assert.equal(row.idempotency_key, 'plan/TK20261124001/1');
  } finally {
    store.close();
  }
});

test('写回成功与写回失败两条路径都留下回执码与响应码', () => {
  const store = newStore();
  try {
    store.ensurePlan(CASE_ID, 1);
    store.advancePlanState(CASE_ID, 1, 'pending_confirm', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
      role: PLAN_ACTOR_ROLES.SURGEON,
      actor: 'D0017',
      case_id: CASE_ID,
      plan_version: 1,
    });
    store.advancePlanState(CASE_ID, 1, 'write_failed', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_FAILED,
      role: PLAN_ACTOR_ROLES.SYSTEM,
      actor: 'writeback-queue',
      case_id: CASE_ID,
      plan_version: 1,
      at: '2026-11-24T09:05:00+08:00',
      receipt: {
        receipt_code: 'ERR-SCHED-503',
        http_status: 503,
        received_at: '2026-11-24T09:04:58+08:00',
        error_code: 'SCHED_UNAVAILABLE',
      },
    });
    store.advancePlanState(CASE_ID, 1, 'pending_confirm', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_RETRIED,
      role: PLAN_ACTOR_ROLES.SYSTEM,
      actor: 'writeback-queue',
      case_id: CASE_ID,
      plan_version: 1,
      at: '2026-11-24T09:12:00+08:00',
      attempt: 2,
    });
    store.advancePlanState(CASE_ID, 1, 'written_back', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_SUCCEEDED,
      role: PLAN_ACTOR_ROLES.SYSTEM,
      actor: 'writeback-queue',
      case_id: CASE_ID,
      plan_version: 1,
      at: '2026-11-24T09:20:00+08:00',
      confirmed_by: 'D0017',
      confirmed_at: '2026-11-24T09:19:30+08:00',
      receipt: {
        receipt_code: 'RC-20261124-0002',
        http_status: 200,
        received_at: '2026-11-24T09:19:58+08:00',
        idempotency_key: 'plan/TK20261124001/1',
      },
    });

    assert.equal(store.getPlanState(CASE_ID, 1)?.status, 'written_back');

    const history = store.listPlanStateHistory({ case_id: CASE_ID });
    assert.equal(history.length, 4);
    assert.deepEqual(
      history.map((row) => row.to_status),
      ['pending_confirm', 'write_failed', 'pending_confirm', 'written_back'],
    );

    const failedRow = history[1]!;
    assert.equal(failedRow.receipt_code, 'ERR-SCHED-503');
    assert.equal(failedRow.receipt_status, 503);
    assert.equal(failedRow.receipt_error_code, 'SCHED_UNAVAILABLE');

    const retryRow = history[2]!;
    assert.equal(retryRow.attempt, 2);

    const writtenRow = history[3]!;
    assert.equal(writtenRow.receipt_code, 'RC-20261124-0002');
    assert.equal(writtenRow.receipt_status, 200);
    assert.equal(writtenRow.confirmed_by, 'D0017');
    assert.equal(writtenRow.confirmed_at, '2026-11-24T09:19:30+08:00');
    assert.equal(writtenRow.idempotency_key, 'plan/TK20261124001/1');
  } finally {
    store.close();
  }
});

test('历史可按台次 / 版本 / 操作人 / 角色四个维度筛选', () => {
  const store = newStore();
  try {
    store.ensurePlan(CASE_ID, 1);
    store.ensurePlan(CASE_ID, 2);
    store.ensurePlan('TK20261124002', 1);
    store.advancePlanState(CASE_ID, 1, 'pending_confirm', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
      role: PLAN_ACTOR_ROLES.SURGEON,
      actor: 'D0017',
      case_id: CASE_ID,
      plan_version: 1,
    });
    store.advancePlanState(CASE_ID, 2, 'pending_confirm', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
      role: PLAN_ACTOR_ROLES.SURGEON,
      actor: 'D0031',
      case_id: CASE_ID,
      plan_version: 2,
    });

    assert.equal(store.listPlanStateHistory({ case_id: CASE_ID }).length, 2);
    assert.equal(store.listPlanStateHistory({ case_id: CASE_ID, plan_version: 2 }).length, 1);
    assert.equal(store.listPlanStateHistory({ actor: 'D0031' }).length, 1);
    assert.equal(store.listPlanStateHistory({ role: PLAN_ACTOR_ROLES.SURGEON }).length, 2);
    assert.equal(store.listPlanStateHistory({ case_id: 'TK20261124002' }).length, 0);

    // 版本列表按版本号升序。
    const states = store.listPlanStates(CASE_ID);
    assert.deepEqual(states.map((item) => item.plan_version), [1, 2]);
    assert.equal(store.countPlans(), 3);
  } finally {
    store.close();
  }
});

test('未登记的版本不得推进；登记与推进的空标识当场报错', () => {
  const store = newStore();
  try {
    let caught: unknown;
    try {
      store.advancePlanState(CASE_ID, 9, 'pending_confirm', {
        trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
        role: PLAN_ACTOR_ROLES.SURGEON,
        actor: 'D0017',
        case_id: CASE_ID,
        plan_version: 9,
      });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof PlanStateError);
    assert.equal(caught.code, 'PLAN_STATUS_UNKNOWN');

    assert.throws(
      () => store.ensurePlan('', 1),
      (error: unknown) => error instanceof PlanStateError && error.code === 'PLAN_CASE_ID_MISSING',
    );
    assert.throws(
      () => store.ensurePlan(CASE_ID, 0),
      (error: unknown) => error instanceof PlanStateError && error.code === 'PLAN_VERSION_INVALID',
    );
  } finally {
    store.close();
  }
});
