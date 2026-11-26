/**
 * 台次状态机的断言（spec.md §2.1 状态口径 / plan.md §5.2 状态迁移）。
 *
 * 这一组测试盯三件事：
 * 1. **迁移表穷举**：4 个状态共 16 种 from×to 组合，合法 5 条 + 非法 11 条
 *    恰好覆盖，一条不多一条不少。少写一条 = 线上放行一次。
 * 2. **非法跳转逐条拒绝**：11 条非法迁移逐条断言错误码与拒绝理由，
 *    且**原状态不变**。
 * 3. **推进由事实驱动**：`confirmed` 只认真实回执、只允许系统推进；
 *    触发条件、角色、操作人三道闸口各自有独立用例。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CASE_ACTOR_ROLES,
  CASE_ILLEGAL_TRANSITIONS,
  CASE_STATUSES,
  CASE_STATUS_LABELS,
  CASE_TRANSITION_RULES,
  CASE_TRANSITION_TRIGGERS,
  CaseStateError,
  allowedTargets,
  assertTransitionTableComplete,
  defaultRoleFor,
  describeTransitionTable,
  findLegalRule,
  isCaseStatus,
  transitionCase,
} from './caseState.ts';
import type { CaseStatus, CaseTransitionContext } from './caseState.ts';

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

const CANCELLED: CaseTransitionContext = {
  trigger: CASE_TRANSITION_TRIGGERS.CASE_CANCELLED,
  role: CASE_ACTOR_ROLES.SCHEDULER,
  actor: 'P0009',
  at: '2026-11-24T07:10:00+08:00',
};

test('迁移表穷举：16 种 from×to 组合恰好被合法表与非法表覆盖，无重复无遗漏', () => {
  const report = assertTransitionTableComplete();
  assert.equal(report.total, 16);
  assert.equal(report.legal, 5);
  assert.equal(report.illegal, 11);
  assert.deepEqual(report.problems, []);
  assert.equal(report.complete, true);

  // 合法表里不得出现自迁移，也不得出现回退（confirmed → in_progress）。
  for (const rule of CASE_TRANSITION_RULES) {
    assert.notEqual(rule.from, rule.to, `自迁移不该出现在合法表：${rule.from} → ${rule.to}`);
  }
  assert.equal(findLegalRule('confirmed', 'in_progress'), undefined);
  assert.equal(findLegalRule('scheduled', 'confirmed'), undefined);
});

test('合法迁移 1：scheduled → in_progress（打开台次详情，术者角色）', () => {
  const result = transitionCase('scheduled', 'in_progress', OPENED);
  assert.equal(result.from, 'scheduled');
  assert.equal(result.to, 'in_progress');
  assert.equal(result.from_label, '待开始');
  assert.equal(result.to_label, '进行中');
  assert.equal(result.trigger, 'case_opened');
  assert.equal(result.role, 'surgeon');
  assert.equal(result.actor, 'D0017');
  assert.equal(result.at, '2026-11-24T08:40:00+08:00');
  assert.equal(result.receipt, null);
  assert.ok(result.note.length > 0);
});

test('合法迁移 2：in_progress → confirmed（方案写回成功，真实回执驱动）', () => {
  const result = transitionCase('in_progress', 'confirmed', WRITEBACK);
  assert.equal(result.to, 'confirmed');
  assert.equal(result.to_label, '已确认');
  assert.equal(result.trigger, 'plan_writeback_succeeded');
  assert.equal(result.role, 'system');
  assert.ok(result.receipt);
  assert.equal(result.receipt?.receipt_code, 'RC-20261124-0001');
  assert.equal(result.receipt?.idempotency_key, 'plan/TK20261124001/1');
  assert.equal(result.receipt?.plan_version, 1);
});

test('合法迁移 3：confirmed → cancelled（已确认后手术改期，旧方案保留）', () => {
  const result = transitionCase('confirmed', 'cancelled', CANCELLED);
  assert.equal(result.from, 'confirmed');
  assert.equal(result.to, 'cancelled');
  assert.equal(result.to_label, '已取消');
  assert.equal(result.trigger, 'case_cancelled');
});

test('合法迁移 4：scheduled → cancelled（排台直接取消）', () => {
  const result = transitionCase('scheduled', 'cancelled', CANCELLED);
  assert.equal(result.to, 'cancelled');
  assert.equal(result.role, 'scheduler');
});

test('合法迁移 5：in_progress → cancelled（术前发现不能做）', () => {
  const result = transitionCase('in_progress', 'cancelled', CANCELLED);
  assert.equal(result.to, 'cancelled');
});

test('非法迁移表逐条拒绝：错误码一致、理由逐字可查、原状态不变', () => {
  assert.equal(CASE_ILLEGAL_TRANSITIONS.length, 11);
  for (const illegal of CASE_ILLEGAL_TRANSITIONS) {
    // 每条非法迁移都配一个「触发条件随便给」的上下文——
    // 拒绝必须发生在**迁移是否合法**这一步，而不是被别的闸口先挡下。
    const context: CaseTransitionContext = {
      trigger: CASE_TRANSITION_TRIGGERS.CASE_OPENED,
      role: CASE_ACTOR_ROLES.SURGEON,
      actor: 'D0017',
      at: '2026-11-24T10:00:00+08:00',
    };
    let caught: unknown;
    try {
      transitionCase(illegal.from, illegal.to, context);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof CaseStateError, `${illegal.from} → ${illegal.to} 应当被拒绝`);
    const error = caught as CaseStateError;
    assert.equal(error.code, 'CASE_INVALID_TRANSITION');
    assert.equal(error.from, illegal.from);
    assert.equal(error.to, illegal.to);
    assert.ok(
      error.message.includes(illegal.reason),
      `${illegal.from} → ${illegal.to} 的拒绝理由应写明「${illegal.reason}」，实际：${error.message}`,
    );
  }
});

test('已取消是终态：cancelled 之后的四种去向全部拒绝', () => {
  for (const to of CASE_STATUSES) {
    assert.throws(
      () => transitionCase('cancelled', to, CANCELLED),
      (error: unknown) => error instanceof CaseStateError && error.code === 'CASE_INVALID_TRANSITION',
      `cancelled → ${to} 应当被拒绝`,
    );
  }
});

test('闸口 1：触发条件与该迁移不符 → CASE_TRANSITION_TRIGGER_INVALID', () => {
  // 用「打开台次详情」去推「已确认」：目标合法但事实不对。
  assert.throws(
    () => transitionCase('in_progress', 'confirmed', { ...OPENED, role: CASE_ACTOR_ROLES.SYSTEM }),
    (error: unknown) =>
      error instanceof CaseStateError && error.code === 'CASE_TRANSITION_TRIGGER_INVALID',
  );
});

test('闸口 2：角色无权 → CASE_ROLE_NOT_ALLOWED（人工不得手工置为已确认）', () => {
  assert.throws(
    () => transitionCase('in_progress', 'confirmed', { ...WRITEBACK, role: CASE_ACTOR_ROLES.SURGEON }),
    (error: unknown) => error instanceof CaseStateError && error.code === 'CASE_ROLE_NOT_ALLOWED',
  );
  // 取消台次时护士长也不在名单外，但排台岗之外的「系统」角色不能取消。
  assert.throws(
    () => transitionCase('in_progress', 'cancelled', { ...CANCELLED, role: CASE_ACTOR_ROLES.SYSTEM }),
    (error: unknown) => error instanceof CaseStateError && error.code === 'CASE_ROLE_NOT_ALLOWED',
  );
});

test('闸口 3：置为「已确认」缺真实回执 → CASE_RECEIPT_MISSING（不接受手工置位）', () => {
  assert.throws(
    () => transitionCase('in_progress', 'confirmed', { ...WRITEBACK, receipt: null }),
    (error: unknown) => error instanceof CaseStateError && error.code === 'CASE_RECEIPT_MISSING',
  );
  assert.throws(
    () =>
      transitionCase('in_progress', 'confirmed', {
        ...WRITEBACK,
        receipt: { receipt_code: '   ', received_at: '2026-11-24T09:05:00+08:00' },
      }),
    (error: unknown) => error instanceof CaseStateError && error.code === 'CASE_RECEIPT_MISSING',
  );
});

test('闸口 4：操作人为空 → CASE_ACTOR_MISSING（状态历史要能回答「谁推的」）', () => {
  assert.throws(
    () => transitionCase('scheduled', 'in_progress', { ...OPENED, actor: '   ' }),
    (error: unknown) => error instanceof CaseStateError && error.code === 'CASE_ACTOR_MISSING',
  );
});

test('未知状态 → CASE_STATUS_UNKNOWN（原状态与目标状态两侧都判）', () => {
  assert.throws(
    () => transitionCase('deleted' as CaseStatus, 'in_progress', OPENED),
    (error: unknown) => error instanceof CaseStateError && error.code === 'CASE_STATUS_UNKNOWN',
  );
  assert.throws(
    () => transitionCase('scheduled', 'done' as CaseStatus, OPENED),
    (error: unknown) => error instanceof CaseStateError && error.code === 'CASE_STATUS_UNKNOWN',
  );
});

test('非法判定不产生任何副作用：纯函数，调用方拿不到「迁了一半」的中间态', () => {
  const before = { ...OPENED };
  let caught: unknown;
  try {
    transitionCase('scheduled', 'confirmed', before);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof CaseStateError);
  // 入参未被修改
  assert.deepEqual(before, OPENED);
});

test('allowedTargets 给出现在还能推进到哪（界面渲染按钮用）', () => {
  assert.deepEqual(
    allowedTargets('scheduled').map((rule) => rule.to),
    ['in_progress', 'cancelled'],
  );
  assert.deepEqual(
    allowedTargets('in_progress').map((rule) => rule.to),
    ['confirmed', 'cancelled'],
  );
  assert.deepEqual(
    allowedTargets('confirmed').map((rule) => rule.to),
    ['cancelled'],
  );
  assert.deepEqual(allowedTargets('cancelled'), []);
});

test('defaultRoleFor 给出各状态的默认推进角色（已确认默认系统，不给人）', () => {
  assert.equal(defaultRoleFor('in_progress'), 'surgeon');
  assert.equal(defaultRoleFor('confirmed'), 'system');
  assert.equal(defaultRoleFor('cancelled'), 'scheduler');
});

test('describeTransitionTable 同时给合法表与非法表（界面要能回答「为什么不能推进」）', () => {
  const table = describeTransitionTable();
  assert.equal(table.statuses.length, 4);
  assert.equal(table.legal.length, 5);
  assert.equal(table.illegal.length, 11);
  assert.equal(table.statuses[0]?.label, CASE_STATUS_LABELS.scheduled);
  const confirmedRule = table.legal.find((rule) => rule.to === 'confirmed');
  assert.equal(confirmedRule?.requires_receipt, true);
  assert.ok(confirmedRule?.role_labels.length === 1);
});

test('isCaseStatus 只认四个已知状态', () => {
  assert.equal(isCaseStatus('scheduled'), true);
  assert.equal(isCaseStatus('in_progress'), true);
  assert.equal(isCaseStatus('confirmed'), true);
  assert.equal(isCaseStatus('cancelled'), true);
  assert.equal(isCaseStatus('written_back'), false);
  assert.equal(isCaseStatus(''), false);
  assert.equal(isCaseStatus(null), false);
});
