import assert from 'node:assert/strict';
import { test } from 'node:test';

import { flattenSteps, resolveTemplate } from './protocol.ts';
import {
  ALL_MEASUREMENT_TOOLS,
  availableStepsForTool,
  availableToolsForStep,
  buildToolAvailabilityMatrix,
  isToolAvailable,
  TOOL_LABELS,
  toolAvailability,
} from './toolMatrix.ts';

const STEPS = flattenSteps(resolveTemplate('FEMUR_NECK', '3', { deptCode: 'ORTHO' }).protocol);

test('工具矩阵：每个步骤一行，每种工具一格，量测步四种测量工具全开', () => {
  const matrix = buildToolAvailabilityMatrix(STEPS);
  assert.equal(matrix.steps.length, 3);
  assert.deepEqual(matrix.tools, ['length', 'bidirectional', 'arrow', 'elliptical_roi']);

  const measure = matrix.steps.find((row) => row.step_id === 'measure');
  assert.ok(measure);
  assert.equal(measure.tools.length, 4);
  assert.deepEqual(measure.allowed_tools, ALL_MEASUREMENT_TOOLS);
  assert.ok(measure.tools.every((item) => item.available));
  assert.match(measure.tools[0]?.reason ?? '', /本步骤「量测」已开放长度测量/);
});

test('工具矩阵：长度工具在量测步可用，原因写明产出的是带序列引用与层号的方案条目', () => {
  const matrix = buildToolAvailabilityMatrix(STEPS);
  const length = toolAvailability(matrix, 'measure', 'length');
  assert.equal(length?.available, true);
  assert.equal(length?.tool_label, TOOL_LABELS.length);
  assert.match(length?.reason ?? '', /带序列引用与层号的方案条目/);
  // 源产品工具栏按钮口径（对齐 getWorkflowSettings.ts 的 toolbarButtons 分组）
  assert.equal(length?.toolbar_button, 'Length');
  assert.equal(length?.toolbar_section, 'MeasurementTools');
});

test('工具矩阵：双向夹角工具在量测步可用', () => {
  const matrix = buildToolAvailabilityMatrix(STEPS);
  const bidirectional = toolAvailability(matrix, 'measure', 'bidirectional');
  assert.equal(bidirectional?.available, true);
  assert.equal(bidirectional?.toolbar_button, 'Bidirectional');
});

test('工具矩阵：箭头标注工具在量测步可用', () => {
  const matrix = buildToolAvailabilityMatrix(STEPS);
  const arrow = toolAvailability(matrix, 'measure', 'arrow');
  assert.equal(arrow?.available, true);
  assert.equal(arrow?.toolbar_button, 'ArrowAnnotate');
});

test('工具矩阵：椭圆 ROI 工具在量测步可用', () => {
  const matrix = buildToolAvailabilityMatrix(STEPS);
  const roi = toolAvailability(matrix, 'measure', 'elliptical_roi');
  assert.equal(roi?.available, true);
  assert.equal(roi?.toolbar_button, 'EllipticalROI');
});

test('工具矩阵：核对步与确认步不开放任何测量工具，原因指出该工具在哪一步可用', () => {
  const matrix = buildToolAvailabilityMatrix(STEPS);
  for (const stepId of ['review', 'confirm']) {
    const row = matrix.steps.find((item) => item.step_id === stepId);
    assert.ok(row);
    assert.deepEqual(row.allowed_tools, []);
    assert.ok(row.tools.every((item) => !item.available));
    assert.match(row.tools[0]?.reason ?? '', /本步骤「(核对|确认)」不产出新测量/);
    assert.match(row.tools[0]?.reason ?? '', /长度测量在步骤「量测」可用/);
  }
});

test('工具矩阵：反查工具 → 开放该工具的步骤，四种测量工具都只在量测步开放', () => {
  const matrix = buildToolAvailabilityMatrix(STEPS);
  for (const tool of ALL_MEASUREMENT_TOOLS) {
    assert.deepEqual(availableStepsForTool(matrix, tool), ['measure']);
  }
});

test('工具矩阵：查询助手按 (step_id, tool) 取可用性与可用工具清单', () => {
  const matrix = buildToolAvailabilityMatrix(STEPS);
  assert.equal(isToolAvailable(matrix, 'measure', 'length'), true);
  assert.equal(isToolAvailable(matrix, 'review', 'length'), false);
  assert.equal(isToolAvailable(matrix, 'not-a-step', 'length'), false);
  assert.deepEqual(availableToolsForStep(matrix, 'measure'), ALL_MEASUREMENT_TOOLS);
  assert.deepEqual(availableToolsForStep(matrix, 'confirm'), []);
  assert.deepEqual(availableToolsForStep(matrix, 'not-a-step'), []);
});
