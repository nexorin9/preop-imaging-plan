import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describeMatch, matchSummary, matchTemplate, TEMPLATE_MATCH_LABELS } from './match.ts';

test('匹配三态·命中：部位与手术级别都命中 → outcome=matched，说明写明模板名', () => {
  const match = matchTemplate('FEMUR_NECK', '3', { deptCode: 'ORTHO' });
  assert.equal(match.outcome, 'matched');
  assert.equal(match.outcome_label, TEMPLATE_MATCH_LABELS.matched);
  assert.equal(match.detail_state, 'matched');
  assert.equal(match.matched, true);
  assert.equal(match.degraded, false);
  assert.equal(match.template_picker_visible, true);
  assert.equal(match.protocol_id, 'femoral-neck');
  assert.match(match.message, /已匹配入路模板「股骨颈入路模板」/);
  assert.equal(match.suggested_action, '');
  assert.equal(match.measurement_allowed, true);
  assert.match(match.measurement_note, /量测按本步开放的工具进行/);
});

test('匹配三态·未配置：注册表为空 → outcome=not_configured，模板选择隐藏但量测不被禁用', () => {
  const match = matchTemplate('FEMUR_NECK', '3', { protocols: [] });
  assert.equal(match.outcome, 'not_configured');
  assert.equal(match.outcome_label, '未配置');
  assert.equal(match.detail_state, 'not_configured');
  assert.equal(match.degraded, true);
  // 界面不展示模板选择：给不出可选模板就别给清单
  assert.equal(match.template_picker_visible, false);
  // 但量测照常可用
  assert.equal(match.measurement_allowed, true);
  assert.match(match.measurement_note, /量测照常可用/);
  assert.ok(match.suggested_action.length > 0);
  assert.match(match.notes[0] ?? '', /TEMPLATE_NOT_CONFIGURED/);

  const measureStep = match.protocol.stages[0]?.steps.find((step) => step.id === 'measure');
  assert.deepEqual(measureStep?.toolIds, ['length', 'bidirectional', 'arrow', 'elliptical_roi']);
});

test('匹配三态·不匹配：部位对不上 → outcome=mismatch，写清原因与建议动作，且不静默禁用量测', () => {
  const match = matchTemplate('SPINE_Lumbar', '3', { deptCode: 'ORTHO' });
  assert.equal(match.outcome, 'mismatch');
  assert.equal(match.outcome_label, '不匹配');
  assert.equal(match.detail_state, 'body_part_mismatch');
  assert.equal(match.degraded, true);
  assert.equal(match.template_picker_visible, true);
  assert.match(match.message, /未匹配到部位/);
  assert.match(match.suggested_action, /补充部位编码/);
  assert.match(match.notes[0] ?? '', /TEMPLATE_BODY_PART_MISMATCH/);

  // 关键断言：不匹配不等于不能量——工具白名单齐全，只标注降级原因
  assert.equal(match.measurement_allowed, true);
  assert.match(match.measurement_note, /未匹配到入路模板.*量测照常可用/);
  const measureStep = match.protocol.stages[0]?.steps.find((step) => step.id === 'measure');
  assert.deepEqual(measureStep?.toolIds, ['length', 'bidirectional', 'arrow', 'elliptical_roi']);
});

test('手术级别不覆盖也归入不匹配三态，细化状态保留 level_mismatch 供追因', () => {
  const match = matchTemplate('FEMUR_NECK', '1', { deptCode: 'ORTHO' });
  assert.equal(match.outcome, 'mismatch');
  assert.equal(match.detail_state, 'level_mismatch');
  assert.equal(match.protocol_id, 'femoral-neck');
  assert.match(match.message, /未覆盖手术级别/);
  assert.equal(match.measurement_allowed, true);
});

test('matchSummary：纯数据视图字段齐全，落报告与接口载荷不丢口径', () => {
  const summary = matchSummary(matchTemplate('SPINE_Lumbar', '3', { deptCode: 'ORTHO' }));
  assert.equal(summary.outcome, 'mismatch');
  assert.equal(summary.measurement_allowed, true);
  assert.equal(summary.template_picker_visible, true);
  assert.ok(summary.suggested_action.length > 0);
  assert.ok(summary.protocol_id.length > 0);
});

test('describeMatch：一行中文小结带三态标签', () => {
  const text = describeMatch(matchTemplate('FEMUR_NECK', '3', { deptCode: 'ORTHO' }));
  assert.match(text, /^\[命中]/);
  assert.match(text, /已匹配入路模板/);
});
