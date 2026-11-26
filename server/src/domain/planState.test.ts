/**
 * 方案状态机的断言（spec.md §2.4 / §6 业务状态生命周期；plan.md §5.2 状态迁移）。
 *
 * 这一组测试盯四件事：
 * 1. **迁移表穷举**：5 个状态共 25 种 from×to 组合，合法 8 条 + 非法 17 条
 *    恰好覆盖，一条不多一条不少。少写一条 = 线上放行一次。
 * 2. **非法跳转逐条拒绝**：17 条非法迁移逐条断言错误码与拒绝理由。
 * 3. **「已写回」只认真实回执**：2xx / 409 才置位；本地推测、无回执、
 *    回执码为空、成功回执记成失败，全部当场拒下。
 * 4. **闸口各自独立**：触发条件、角色、操作人、版本号、幂等键、术者确认，
 *    每道闸口各有独立用例，不允许一条用例糊过两道。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  PLAN_ACTOR_ROLES,
  PLAN_ILLEGAL_TRANSITIONS,
  PLAN_STATUSES,
  PLAN_STATUS_LABELS,
  PLAN_TRANSITION_RULES,
  PLAN_TRANSITION_TRIGGERS,
  PlanStateError,
  allowedPlanTargets,
  assertPlanTransitionTableComplete,
  buildPlanIdempotencyKey,
  defaultPlanRoleFor,
  describePlanTransitionTable,
  findLegalPlanRule,
  isAcceptedWritebackStatus,
  isPlanStatus,
  transitionPlan,
} from './planState.ts';
import type { PlanStatus, PlanTransitionContext } from './planState.ts';

const CASE_ID = 'TK20261124001';

const SUBMIT: PlanTransitionContext = {
  trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
  role: PLAN_ACTOR_ROLES.SURGEON,
  actor: 'D0017',
  case_id: CASE_ID,
  plan_version: 1,
  at: '2026-11-24T09:00:00+08:00',
};

const WRITEBACK_OK: PlanTransitionContext = {
  trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_SUCCEEDED,
  role: PLAN_ACTOR_ROLES.SYSTEM,
  actor: 'writeback-queue',
  case_id: CASE_ID,
  plan_version: 1,
  confirmed_by: 'D0017',
  confirmed_at: '2026-11-24T09:04:50+08:00',
  receipt: {
    receipt_code: 'RC-20261124-0001',
    http_status: 200,
    received_at: '2026-11-24T09:04:58+08:00',
    idempotency_key: 'plan/TK20261124001/1',
    plan_version: 1,
  },
  at: '2026-11-24T09:05:00+08:00',
};

const WRITEBACK_FAIL: PlanTransitionContext = {
  trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_FAILED,
  role: PLAN_ACTOR_ROLES.SYSTEM,
  actor: 'writeback-queue',
  case_id: CASE_ID,
  plan_version: 1,
  receipt: {
    receipt_code: 'ERR-SCHED-503',
    http_status: 503,
    received_at: '2026-11-24T09:04:58+08:00',
    error_code: 'SCHED_UNAVAILABLE',
  },
  at: '2026-11-24T09:05:00+08:00',
};

const RETRY: PlanTransitionContext = {
  trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_RETRIED,
  role: PLAN_ACTOR_ROLES.SYSTEM,
  actor: 'writeback-queue',
  case_id: CASE_ID,
  plan_version: 1,
  attempt: 2,
  at: '2026-11-24T09:12:00+08:00',
};

const CANCEL: PlanTransitionContext = {
  trigger: PLAN_TRANSITION_TRIGGERS.PLAN_CANCELLED,
  role: PLAN_ACTOR_ROLES.SURGEON,
  actor: 'D0017',
  case_id: CASE_ID,
  plan_version: 1,
  at: '2026-11-24T09:20:00+08:00',
};

/** 断言某次迁移被拒，且错误码符合预期。 */
function assertRejected(
  fn: () => unknown,
  code: string,
  messagePart?: string,
): PlanStateError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof PlanStateError, `应当抛 PlanStateError，实际：${String(caught)}`);
  assert.equal(caught.code, code);
  if (messagePart !== undefined) {
    assert.ok(
      caught.message.includes(messagePart),
      `拒绝理由应含「${messagePart}」，实际：${caught.message}`,
    );
  }
  return caught;
}

test('迁移表穷举：25 种 from×to 组合恰好被合法表与非法表覆盖，无重复无遗漏', () => {
  const report = assertPlanTransitionTableComplete();
  assert.equal(report.total, 25);
  assert.equal(report.legal, 8);
  assert.equal(report.illegal, 17);
  assert.deepEqual(report.problems, []);
  assert.equal(report.complete, true);

  // 合法表里不得出现自迁移。
  for (const rule of PLAN_TRANSITION_RULES) {
    assert.notEqual(rule.from, rule.to, `自迁移不该出现在合法表：${rule.from} → ${rule.to}`);
  }
  // 两条最要紧的「捷径」必须不在合法表里。
  assert.equal(findLegalPlanRule('draft', 'written_back'), undefined);
  assert.equal(findLegalPlanRule('write_failed', 'written_back'), undefined);
  assert.equal(findLegalPlanRule('written_back', 'draft'), undefined);
});

test('合法迁移逐条推进成功，结果带全审计上下文（前后状态 / 触发者 / 时间 / 版本 / 幂等键）', () => {
  const submitted = transitionPlan('draft', 'pending_confirm', SUBMIT);
  assert.equal(submitted.from, 'draft');
  assert.equal(submitted.to, 'pending_confirm');
  assert.equal(submitted.from_label, PLAN_STATUS_LABELS.draft);
  assert.equal(submitted.to_label, PLAN_STATUS_LABELS.pending_confirm);
  assert.equal(submitted.actor, 'D0017');
  assert.equal(submitted.role_label, '术者');
  assert.equal(submitted.trigger_label, '术者提交方案待确认');
  assert.equal(submitted.at, '2026-11-24T09:00:00+08:00');
  assert.equal(submitted.case_id, CASE_ID);
  assert.equal(submitted.plan_version, 1);
  assert.equal(submitted.idempotency_key, 'plan/TK20261124001/1');

  const written = transitionPlan('pending_confirm', 'written_back', WRITEBACK_OK);
  assert.equal(written.to, 'written_back');
  assert.equal(written.receipt?.receipt_code, 'RC-20261124-0001');
  assert.equal(written.receipt?.http_status, 200);
  assert.equal(written.confirmed_by, 'D0017');

  const failed = transitionPlan('pending_confirm', 'write_failed', WRITEBACK_FAIL);
  assert.equal(failed.to, 'write_failed');
  assert.equal(failed.receipt?.http_status, 503);
  assert.equal(failed.receipt?.error_code, 'SCHED_UNAVAILABLE');

  const retried = transitionPlan('write_failed', 'pending_confirm', RETRY);
  assert.equal(retried.from, 'write_failed');
  assert.equal(retried.to, 'pending_confirm');
  assert.equal(retried.attempt, 2);

  const cancelled = transitionPlan('draft', 'cancelled', CANCEL);
  assert.equal(cancelled.to, 'cancelled');
});

test('写回失败后重试：write_failed → pending_confirm 合法，且重试次数只记录不判上限', () => {
  const rule = findLegalPlanRule('write_failed', 'pending_confirm');
  assert.ok(rule);
  assert.equal(rule.trigger, PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_RETRIED);
  assert.equal(rule.receipt_kind, 'none');

  // 第 9 次重试同样放行——上限由队列任务（T29）控制，本模块不越权拦截。
  const result = transitionPlan('write_failed', 'pending_confirm', { ...RETRY, attempt: 9 });
  assert.equal(result.attempt, 9);
  assert.equal(result.to, 'pending_confirm');
});

test('非法迁移逐条拒绝：17 条全部带错误码与可读理由', () => {
  for (const item of PLAN_ILLEGAL_TRANSITIONS) {
    const context: PlanTransitionContext = {
      ...SUBMIT,
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_CANCELLED,
    };
    assertRejected(
      () => transitionPlan(item.from, item.to, context),
      'PLAN_INVALID_TRANSITION',
      item.reason,
    );
  }
  // 逐条点名的两条：写回成功后不得回草稿；草稿不得直达已写回。
  assertRejected(
    () => transitionPlan('written_back', 'draft', { ...SUBMIT, trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM }),
    'PLAN_INVALID_TRANSITION',
    '已写回的版本不得改回草稿',
  );
  assertRejected(
    () => transitionPlan('draft', 'written_back', WRITEBACK_OK),
    'PLAN_INVALID_TRANSITION',
    '不得跳过「待确认」',
  );
});

test('「已写回」只认真实回执：2xx 与 409 才置位', () => {
  assert.equal(isAcceptedWritebackStatus(200), true);
  assert.equal(isAcceptedWritebackStatus(201), true);
  assert.equal(isAcceptedWritebackStatus(299), true);
  assert.equal(isAcceptedWritebackStatus(409), true);
  assert.equal(isAcceptedWritebackStatus(400), false);
  assert.equal(isAcceptedWritebackStatus(500), false);
  assert.equal(isAcceptedWritebackStatus(0), false);
  assert.equal(isAcceptedWritebackStatus(Number.NaN), false);

  // 409（排台侧已存过同一份方案）按已写回处理。
  const conflict = transitionPlan('pending_confirm', 'written_back', {
    ...WRITEBACK_OK,
    receipt: { ...WRITEBACK_OK.receipt!, http_status: 409 },
  });
  assert.equal(conflict.to, 'written_back');
});

test('缺回执 / 回执码为空 / 非 2xx 回执：一律不得置为「已写回」', () => {
  assertRejected(
    () => transitionPlan('pending_confirm', 'written_back', { ...WRITEBACK_OK, receipt: null }),
    'PLAN_RECEIPT_MISSING',
  );
  assertRejected(
    () => transitionPlan('pending_confirm', 'written_back', { ...WRITEBACK_OK, receipt: undefined }),
    'PLAN_RECEIPT_MISSING',
  );
  assertRejected(
    () =>
      transitionPlan('pending_confirm', 'written_back', {
        ...WRITEBACK_OK,
        receipt: { ...WRITEBACK_OK.receipt!, receipt_code: '   ' },
      }),
    'PLAN_RECEIPT_MISSING',
  );
  assertRejected(
    () =>
      transitionPlan('pending_confirm', 'written_back', {
        ...WRITEBACK_OK,
        receipt: { ...WRITEBACK_OK.receipt!, http_status: 500 },
      }),
    'PLAN_RECEIPT_REJECTED',
  );
  assertRejected(
    () =>
      transitionPlan('pending_confirm', 'written_back', {
        ...WRITEBACK_OK,
        receipt: { ...WRITEBACK_OK.receipt!, http_status: 0 },
      }),
    'PLAN_RECEIPT_REJECTED',
  );
});

test('成功回执不得记成写回失败；失败回执必须带真实失败凭据', () => {
  // 触发条件对（写回失败），但回执显示 200 成功 → 当场拒下。
  assertRejected(
    () => transitionPlan('pending_confirm', 'write_failed', { ...WRITEBACK_FAIL, receipt: WRITEBACK_OK.receipt }),
    'PLAN_RECEIPT_REJECTED',
    '不得记为「写回失败」',
  );
  // 触发条件也不对时，先被触发条件闸口拦下（顺序即规则）。
  assertRejected(
    () => transitionPlan('pending_confirm', 'write_failed', WRITEBACK_OK),
    'PLAN_TRANSITION_TRIGGER_INVALID',
  );
  assertRejected(
    () => transitionPlan('pending_confirm', 'write_failed', { ...WRITEBACK_FAIL, receipt: null }),
    'PLAN_RECEIPT_MISSING',
  );
  // 网络中断（无响应码）记 0，属于失败回执，放行。
  const networkDown = transitionPlan('pending_confirm', 'write_failed', {
    ...WRITEBACK_FAIL,
    receipt: { receipt_code: 'ERR-NETWORK', http_status: 0, received_at: '2026-11-24T09:04:58+08:00' },
  });
  assert.equal(networkDown.to, 'write_failed');
});

test('本地推测不得置为「已写回」：人手动推进被角色闸口挡住', () => {
  assertRejected(
    () => transitionPlan('pending_confirm', 'written_back', { ...WRITEBACK_OK, role: PLAN_ACTOR_ROLES.SURGEON }),
    'PLAN_ROLE_NOT_ALLOWED',
  );
  assertRejected(
    () => transitionPlan('pending_confirm', 'written_back', { ...WRITEBACK_OK, role: PLAN_ACTOR_ROLES.SCHEDULER }),
    'PLAN_ROLE_NOT_ALLOWED',
  );
  // 术者提交待确认是术者的事；排台岗不得替术者提交。
  assertRejected(
    () => transitionPlan('draft', 'pending_confirm', { ...SUBMIT, role: PLAN_ACTOR_ROLES.SCHEDULER }),
    'PLAN_ROLE_NOT_ALLOWED',
  );
});

test('触发条件闸口：与迁移不匹配的触发条件一律拒绝', () => {
  assertRejected(
    () => transitionPlan('draft', 'pending_confirm', { ...SUBMIT, trigger: PLAN_TRANSITION_TRIGGERS.PLAN_CANCELLED }),
    'PLAN_TRANSITION_TRIGGER_INVALID',
  );
  assertRejected(
    () => transitionPlan('pending_confirm', 'written_back', { ...WRITEBACK_OK, trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_FAILED }),
    'PLAN_TRANSITION_TRIGGER_INVALID',
  );
});

test('操作人闸口：空操作人不许推进（状态历史要回答「谁在何时把它推到哪一步」）', () => {
  assertRejected(
    () => transitionPlan('draft', 'pending_confirm', { ...SUBMIT, actor: '' }),
    'PLAN_ACTOR_MISSING',
  );
  assertRejected(
    () => transitionPlan('draft', 'pending_confirm', { ...SUBMIT, actor: '   ' }),
    'PLAN_ACTOR_MISSING',
  );
});

test('版本号与台次标识闸口：缺台次或版本号非法一律拒绝', () => {
  assertRejected(
    () => transitionPlan('draft', 'pending_confirm', { ...SUBMIT, case_id: '' }),
    'PLAN_CASE_ID_MISSING',
  );
  assertRejected(
    () => transitionPlan('draft', 'pending_confirm', { ...SUBMIT, plan_version: 0 }),
    'PLAN_VERSION_INVALID',
  );
  assertRejected(
    () => transitionPlan('draft', 'pending_confirm', { ...SUBMIT, plan_version: 1.5 }),
    'PLAN_VERSION_INVALID',
  );
  assertRejected(
    () => transitionPlan('draft', 'pending_confirm', { ...SUBMIT, plan_version: Number.NaN }),
    'PLAN_VERSION_INVALID',
  );
});

test('幂等键闸口：键必须是 plan/{case_id}/{plan_version}，给了不符的一律拒绝', () => {
  assert.equal(buildPlanIdempotencyKey('TK20261124001', 2), 'plan/TK20261124001/2');
  // 缺省时由状态机按唯一形态生成。
  const generated = transitionPlan('draft', 'pending_confirm', SUBMIT);
  assert.equal(generated.idempotency_key, 'plan/TK20261124001/1');
  // 给了对的，照单全收。
  const matched = transitionPlan('draft', 'pending_confirm', {
    ...SUBMIT,
    idempotency_key: 'plan/TK20261124001/1',
  });
  assert.equal(matched.idempotency_key, 'plan/TK20261124001/1');
  // 给了错的 → 拒绝。
  assertRejected(
    () => transitionPlan('draft', 'pending_confirm', { ...SUBMIT, idempotency_key: 'plan/TK20261124001/9' }),
    'PLAN_IDEMPOTENCY_KEY_MISMATCH',
  );
  // 回执里带的键同样要对得上。
  assertRejected(
    () =>
      transitionPlan('pending_confirm', 'written_back', {
        ...WRITEBACK_OK,
        receipt: { ...WRITEBACK_OK.receipt!, idempotency_key: 'plan/TK20261124001/7' },
      }),
    'PLAN_IDEMPOTENCY_KEY_MISMATCH',
  );
});

test('术者确认闸口：方案未确认却收到写回成功回执 → 拒绝', () => {
  assertRejected(
    () => transitionPlan('pending_confirm', 'written_back', { ...WRITEBACK_OK, confirmed_by: '' }),
    'PLAN_CONFIRMATION_MISSING',
  );
  assertRejected(
    () => transitionPlan('pending_confirm', 'written_back', { ...WRITEBACK_OK, confirmed_by: null }),
    'PLAN_CONFIRMATION_MISSING',
  );
  assertRejected(
    () => transitionPlan('pending_confirm', 'written_back', { ...WRITEBACK_OK, confirmed_by: undefined }),
    'PLAN_CONFIRMATION_MISSING',
  );
});

test('状态取值闸口：不认识的状态当场报错，不按兜底放行', () => {
  assert.equal(isPlanStatus('draft'), true);
  assert.equal(isPlanStatus('written_back'), true);
  assert.equal(isPlanStatus('archived'), false);
  assert.equal(isPlanStatus(42), false);
  assertRejected(
    () => transitionPlan('archived' as PlanStatus, 'draft', SUBMIT),
    'PLAN_STATUS_UNKNOWN',
  );
  assertRejected(
    () => transitionPlan('draft', 'archived' as PlanStatus, SUBMIT),
    'PLAN_STATUS_UNKNOWN',
  );
});

test('可推进目标与迁移表快照：界面能据此回答「现在还能推到哪、为什么不能」', () => {
  const targets = allowedPlanTargets('pending_confirm').map((rule) => rule.to);
  assert.deepEqual(targets.sort(), ['cancelled', 'write_failed', 'written_back']);
  assert.deepEqual(allowedPlanTargets('cancelled'), []);
  assert.deepEqual(allowedPlanTargets('written_back').map((rule) => rule.to), ['cancelled']);

  const table = describePlanTransitionTable();
  assert.equal(table.statuses.length, 5);
  assert.equal(table.legal.length, 8);
  assert.equal(table.illegal.length, 17);
  assert.ok(table.legal.every((rule) => rule.role_labels.length > 0));

  assert.equal(defaultPlanRoleFor('written_back'), PLAN_ACTOR_ROLES.SYSTEM);
  assert.equal(defaultPlanRoleFor('write_failed'), PLAN_ACTOR_ROLES.SYSTEM);
  assert.equal(defaultPlanRoleFor('pending_confirm'), PLAN_ACTOR_ROLES.SURGEON);
  assert.equal(defaultPlanRoleFor('cancelled'), PLAN_ACTOR_ROLES.SURGEON);
});

test('状态标签齐备：五个状态都有中文标签（界面徽标与方案卡共用）', () => {
  for (const status of PLAN_STATUSES) {
    assert.equal(typeof PLAN_STATUS_LABELS[status], 'string');
    assert.ok(PLAN_STATUS_LABELS[status].length > 0);
  }
  assert.equal(PLAN_STATUS_LABELS.draft, '草稿');
  assert.equal(PLAN_STATUS_LABELS.pending_confirm, '待确认');
  assert.equal(PLAN_STATUS_LABELS.written_back, '已写回');
  assert.equal(PLAN_STATUS_LABELS.write_failed, '写回失败');
  assert.equal(PLAN_STATUS_LABELS.cancelled, '已作废');
});
