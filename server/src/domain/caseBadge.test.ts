/**
 * 台次状态徽标的断言（spec.md §2.14 徽标口径）。
 *
 * 这一组测试盯三件事：
 * 1. **五态 + 已取消**：徽标只有六种取值，中文标签与色调逐个写死；
 * 2. **「已写回」只认真回执**：没有回执码就**不许**显示已写回——
 *    这是本产品最要紧的一条不变量（宁可显示红色，也不能显示绿色而实际未写）；
 * 3. **状态合并不回退**：排台系统侧事实与本产品状态机事实合并时取更靠后的一档，
 *    取消是终态。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CASE_BADGE_LABELS,
  CASE_BADGE_RULES,
  CASE_BADGE_STATES,
  CASE_BADGE_TONES,
  caseBadgeLabel,
  caseBadgeTone,
  deriveCaseBadge,
  mergeCaseStatusFacts,
} from './caseBadge.ts';

test('徽标状态清单恰好六个：五个进度态 + 已取消', () => {
  assert.deepEqual([...CASE_BADGE_STATES], [
    'not_started',
    'measuring',
    'pending_confirm',
    'written_back',
    'write_failed',
    'cancelled',
  ]);
});

test('六个徽标的中文标签逐字写死', () => {
  assert.equal(CASE_BADGE_LABELS.not_started, '未开始');
  assert.equal(CASE_BADGE_LABELS.measuring, '测量中');
  assert.equal(CASE_BADGE_LABELS.pending_confirm, '待确认');
  assert.equal(CASE_BADGE_LABELS.written_back, '已写回');
  assert.equal(CASE_BADGE_LABELS.write_failed, '写回失败');
  assert.equal(CASE_BADGE_LABELS.cancelled, '已取消');
  assert.equal(caseBadgeLabel('written_back'), '已写回');
});

test('六个徽标的语义色调逐个写死（不靠颜色单独承载含义）', () => {
  assert.equal(CASE_BADGE_TONES.not_started, 'muted');
  assert.equal(CASE_BADGE_TONES.measuring, 'info');
  assert.equal(CASE_BADGE_TONES.pending_confirm, 'warning');
  assert.equal(CASE_BADGE_TONES.written_back, 'success');
  assert.equal(CASE_BADGE_TONES.write_failed, 'danger');
  assert.equal(CASE_BADGE_TONES.cancelled, 'muted');
  assert.equal(caseBadgeTone('write_failed'), 'danger');
});

test('规则表覆盖五个进度态 + 已取消，且每条都带编号与理由', () => {
  const ruleIds = CASE_BADGE_RULES.map((rule) => rule.rule_id);
  for (const expected of ['B1', 'B2', 'B3', 'B3F', 'B4', 'B5', 'B6', 'B6F', 'B7', 'B8']) {
    assert.ok(ruleIds.includes(expected), `规则表缺 ${expected}`);
  }
  for (const rule of CASE_BADGE_RULES) {
    assert.ok(rule.reason.length > 10, `规则 ${rule.rule_id} 的理由太短`);
    assert.ok(CASE_BADGE_STATES.includes(rule.state));
  }
});

test('未开始：台次待手术且没有方案', () => {
  const badge = deriveCaseBadge({ case_status: 'scheduled', plan_status: null });
  assert.equal(badge.state, 'not_started');
  assert.equal(badge.label, '未开始');
  assert.equal(badge.rule_id, 'B8');
  assert.equal(badge.receipt_driven, false);
});

test('测量中：台次已打开（进行中）', () => {
  const badge = deriveCaseBadge({ case_status: 'in_progress', plan_status: 'draft' });
  assert.equal(badge.state, 'measuring');
  assert.equal(badge.label, '测量中');
  assert.equal(badge.rule_id, 'B7');
});

test('待确认：方案已提交待术者本人确认', () => {
  const badge = deriveCaseBadge({ case_status: 'in_progress', plan_status: 'pending_confirm' });
  assert.equal(badge.state, 'pending_confirm');
  assert.equal(badge.label, '待确认');
  assert.equal(badge.rule_id, 'B5');
});

test('已写回：方案状态为已写回且带真实回执码', () => {
  const badge = deriveCaseBadge({
    case_status: 'in_progress',
    plan_status: 'written_back',
    receipt_code: 'RC-20261125-0011',
  });
  assert.equal(badge.state, 'written_back');
  assert.equal(badge.label, '已写回');
  assert.equal(badge.rule_id, 'B3');
  assert.equal(badge.receipt_driven, true);
});

test('不变量：方案状态为已写回但查不到回执码 → 降级为写回失败，不显示已写回', () => {
  const badge = deriveCaseBadge({
    case_status: 'in_progress',
    plan_status: 'written_back',
    receipt_code: '',
  });
  assert.equal(badge.state, 'write_failed');
  assert.equal(badge.label, '写回失败');
  assert.equal(badge.rule_id, 'B3F');
  assert.equal(badge.receipt_driven, false);
  assert.ok(badge.note.includes('回执'), '降级说明要写清缺回执');
});

test('写回失败：排台系统回了失败回执', () => {
  const badge = deriveCaseBadge({
    case_status: 'in_progress',
    plan_status: 'write_failed',
    receipt_code: 'RC-20261125-0007',
  });
  assert.equal(badge.state, 'write_failed');
  assert.equal(badge.rule_id, 'B4');
});

test('已取消：台次取消是终态，优先于方案状态', () => {
  const badge = deriveCaseBadge({
    case_status: 'cancelled',
    plan_status: 'written_back',
    receipt_code: 'RC-20261125-0011',
  });
  assert.equal(badge.state, 'cancelled');
  assert.equal(badge.rule_id, 'B1');
});

test('方案作废也算已取消（排在已写回之前）', () => {
  const badge = deriveCaseBadge({ case_status: 'scheduled', plan_status: 'cancelled' });
  assert.equal(badge.state, 'cancelled');
  assert.equal(badge.rule_id, 'B2');
});

test('台次已确认且带回执 → 已写回', () => {
  const badge = deriveCaseBadge({
    case_status: 'confirmed',
    plan_status: null,
    receipt_code: 'RC-20261125-0011',
  });
  assert.equal(badge.state, 'written_back');
  assert.equal(badge.rule_id, 'B6');
  assert.equal(badge.receipt_driven, true);
});

test('台次已确认但查不到回执 → 降级为写回失败', () => {
  const badge = deriveCaseBadge({ case_status: 'confirmed', plan_status: null, receipt_code: '' });
  assert.equal(badge.state, 'write_failed');
  assert.equal(badge.rule_id, 'B6F');
});

test('排台系统侧已确认（源里 status=confirmed）→ 已写回，不必另带回执码', () => {
  const badge = deriveCaseBadge({
    case_status: 'confirmed',
    plan_status: null,
    receipt_code: '',
    confirmed_by_source: true,
  });
  assert.equal(badge.state, 'written_back');
  assert.equal(badge.rule_id, 'B6');
});

test('认不出的状态值按未开始显示，并说明「不猜」', () => {
  const badge = deriveCaseBadge({ case_status: 'some_unknown_state', plan_status: null });
  assert.equal(badge.state, 'not_started');
  assert.ok(badge.basis.includes('不猜'));
});

test('状态合并：取更靠后的一档，取消是终态', () => {
  assert.equal(mergeCaseStatusFacts('scheduled', 'in_progress'), 'in_progress');
  assert.equal(mergeCaseStatusFacts('in_progress', 'scheduled'), 'in_progress');
  assert.equal(mergeCaseStatusFacts('scheduled', 'confirmed'), 'confirmed');
  assert.equal(mergeCaseStatusFacts('cancelled', 'in_progress'), 'cancelled');
  assert.equal(mergeCaseStatusFacts('in_progress', 'cancelled'), 'cancelled');
  assert.equal(mergeCaseStatusFacts('scheduled', null), 'scheduled');
  assert.equal(mergeCaseStatusFacts('', ''), 'scheduled');
});

test('状态合并：认不出的状态值原样留着，不悄悄变成待开始', () => {
  assert.equal(mergeCaseStatusFacts('weird_state', 'in_progress'), 'in_progress');
  assert.equal(mergeCaseStatusFacts('weird_state', 'scheduled'), 'weird_state');
});
