import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BUILTIN_PROTOCOLS,
  DEFAULT_PROTOCOL,
  flattenSteps,
  resolveTemplate,
  stageGrid,
  summarizeProtocol,
} from './protocol.ts';

test('模板命中：股骨颈 + 三级手术 → 两个阶段三个步骤，正位/侧位双视口 + 关键切面单视口', () => {
  const resolution = resolveTemplate('FEMUR_NECK', '3', { deptCode: 'ORTHO' });
  assert.equal(resolution.state, 'matched');
  assert.equal(resolution.matched, true);
  assert.equal(resolution.degraded, false);
  assert.equal(resolution.protocol.protocolId, 'femoral-neck');
  assert.equal(resolution.protocol.name, '股骨颈入路模板');

  assert.deepEqual(resolution.protocol.stages.map((stage) => stage.stageId), ['localization', 'key-slice']);
  assert.deepEqual(resolution.protocol.stages.map((stage) => stage.layout.shape), ['dual', 'single']);
  assert.deepEqual(resolution.protocol.stages.map((stage) => stage.viewports.length), [2, 1]);

  const steps = flattenSteps(resolution.protocol);
  assert.deepEqual(steps.map((step) => step.id), ['measure', 'review', 'confirm']);
  assert.deepEqual(steps.map((step) => step.label), ['量测', '核对', '确认']);
  assert.deepEqual(steps.map((step) => step.hangingProtocol.stageId), ['localization', 'key-slice', 'key-slice']);
  assert.deepEqual(steps.map((step) => step.hangingProtocol.protocolId), ['femoral-neck', 'femoral-neck', 'femoral-neck']);
  assert.deepEqual(steps[0]?.toolIds, ['length', 'bidirectional', 'arrow', 'elliptical_roi']);
  assert.deepEqual(steps[1]?.toolIds, []);
  assert.deepEqual(steps[0]?.visibleViewports, ['ap', 'lateral']);
});

test('模板命中：膝关节模板带三视口联合排版，视口数量按布局展开', () => {
  const resolution = resolveTemplate('KNEE', '3', { deptCode: 'ORTHO' });
  assert.equal(resolution.state, 'matched');
  assert.deepEqual(resolution.protocol.stages.map((stage) => stage.layout.shape), ['dual', 'triple', 'single']);
  assert.deepEqual(resolution.protocol.stages.map((stage) => stage.viewports.length), [2, 3, 1]);

  const triple = stageGrid(resolution.protocol, 'triple');
  assert.equal(triple.cells.length, 3);
  assert.deepEqual(triple.cells.map((cell) => cell.label), ['正位', '侧位', '冠状位']);

  const steps = flattenSteps(resolution.protocol);
  assert.deepEqual(steps.map((step) => step.id), ['measure', 'review', 'confirm']);
  assert.deepEqual(steps[1]?.visibleViewports, ['ap', 'lateral', 'comparison']);
});

test('模板命中：部位也可以用中文名匹配，部位与级别都归一（去空格 + 大写）', () => {
  const byLabel = resolveTemplate(' 股骨颈 ', '3', { deptCode: 'ortho' });
  assert.equal(byLabel.state, 'matched');
  assert.equal(byLabel.normalizedBodyPart, '股骨颈');

  const byCode = resolveTemplate(' femur_neck ', '3', { deptCode: 'ORTHO' });
  assert.equal(byCode.state, 'matched');
  assert.equal(byCode.normalizedBodyPart, 'FEMUR_NECK');
});

test('模板未配置：注册表为空时降级为单视口默认排版，并写明未匹配入路模板', () => {
  const resolution = resolveTemplate('FEMUR_NECK', '3', { protocols: [] });
  assert.equal(resolution.state, 'not_configured');
  assert.equal(resolution.matched, false);
  assert.equal(resolution.degraded, true);
  assert.equal(resolution.protocol.protocolId, DEFAULT_PROTOCOL.protocolId);
  assert.equal(resolution.protocol.stages[0]?.layout.columns, 1);
  assert.match(resolution.message, /未配置任何入路模板/);
  assert.equal(resolution.notes.length, 1);
  assert.match(resolution.notes[0] ?? '', /TEMPLATE_NOT_CONFIGURED/);
  assert.ok(resolution.suggestedAction.length > 0);
});

test('部位不匹配：降级为单视口默认排版，降级原因写进 notes，三步引导仍完整', () => {
  const resolution = resolveTemplate('SPINE_Lumbar', '3', { deptCode: 'ORTHO' });
  assert.equal(resolution.state, 'body_part_mismatch');
  assert.equal(resolution.matched, false);
  assert.equal(resolution.degraded, true);
  assert.equal(resolution.protocol.protocolId, DEFAULT_PROTOCOL.protocolId);
  assert.equal(resolution.protocol.stages[0]?.layout.shape, 'single');
  assert.match(resolution.message, /未匹配到部位/);
  assert.match(resolution.notes[0] ?? '', /TEMPLATE_BODY_PART_MISMATCH/);
  assert.deepEqual(flattenSteps(resolution.protocol).map((step) => step.id), ['measure', 'review', 'confirm']);
});

test('部位不匹配：科室不匹配同样走降级，且降级模板不阻断测量（工具白名单齐全）', () => {
  const resolution = resolveTemplate('FEMUR_NECK', '3', { deptCode: 'UROLOGY' });
  assert.equal(resolution.state, 'body_part_mismatch');
  assert.equal(resolution.degraded, true);
  const measureStep = flattenSteps(resolution.protocol).find((step) => step.id === 'measure');
  assert.deepEqual(measureStep?.toolIds, ['length', 'bidirectional', 'arrow', 'elliptical_roi']);
});

test('手术级别不覆盖：保留部位模板但显式标注例外，不静默当成命中', () => {
  const resolution = resolveTemplate('FEMUR_NECK', '1', { deptCode: 'ORTHO' });
  assert.equal(resolution.state, 'level_mismatch');
  assert.equal(resolution.matched, false);
  assert.equal(resolution.degraded, true);
  assert.equal(resolution.protocol.protocolId, 'femoral-neck');
  assert.match(resolution.message, /未覆盖手术级别/);
  assert.match(resolution.notes[0] ?? '', /TEMPLATE_LEVEL_MISMATCH/);
});

test('台次没带部位编码：走未配置口径降级，不猜部位', () => {
  const resolution = resolveTemplate(undefined, '3', { deptCode: 'ORTHO' });
  assert.equal(resolution.state, 'body_part_mismatch');
  assert.equal(resolution.degraded, true);
  assert.equal(resolution.normalizedBodyPart, '');
});

test('summarizeProtocol：摘要里带阶段数、步骤数与每个视口的职责', () => {
  const resolution = resolveTemplate('FEMUR_NECK', '3', { deptCode: 'ORTHO' });
  const summary = summarizeProtocol(resolution.protocol);
  assert.equal(summary.protocol_id, 'femoral-neck');
  assert.equal(summary.stage_count, 2);
  assert.equal(summary.step_count, 3);
  assert.equal(summary.stages[0]?.viewport_count, 2);
  assert.equal(summary.stages[0]?.viewports[0]?.label, '正位');
  assert.equal(summary.stages[1]?.steps.length, 2);
});

test('内置模板清单：五个骨科入路模板，部位编码互不重叠', () => {
  assert.deepEqual(
    BUILTIN_PROTOCOLS.map((protocol) => protocol.protocolId),
    ['femoral-neck', 'intertrochanteric', 'tibial-plateau', 'knee-joint', 'shoulder'],
  );
  const codes = BUILTIN_PROTOCOLS.flatMap((protocol) => protocol.bodyPartCodes);
  assert.equal(new Set(codes).size, codes.length);
  for (const protocol of BUILTIN_PROTOCOLS) {
    const steps = flattenSteps(protocol);
    assert.deepEqual(steps.map((step) => step.id), ['measure', 'review', 'confirm']);
  }
});
