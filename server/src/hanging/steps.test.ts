import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { MeasurementRecord } from '../domain/types.ts';
import { flattenSteps, resolveTemplate } from './protocol.ts';
import type { WorkflowStep } from './protocol.ts';
import {
  findProducingStep,
  markMeasurementsByStep,
  replaySteps,
  WorkflowStepsError,
  WorkflowStepsService,
} from './steps.ts';

function measurement(id: string, tool: MeasurementRecord['tool_name']): MeasurementRecord {
  return {
    measurement_id: id,
    tool_name: tool,
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ],
    unit: tool === 'bidirectional' ? '°' : 'mm',
    length: 10,
    study_instance_uid: '1.2.840.10008.1.1',
    reference_series_uid: 'S-CT-1',
    sop_instance_uid: 'S-CT-1.1',
    frame_number: 12,
    created_by: 'S001',
    created_at: '2026-11-24T08:30:00+08:00',
    revision: 1,
  };
}

const TEMPLATE = resolveTemplate('FEMUR_NECK', '3', { deptCode: 'ORTHO' }).protocol;
const STEPS = flattenSteps(TEMPLATE);

/** 取第 n 个步骤（模板内步骤 id 固定，越界即测试写错）。 */
function stepAt(index: number): WorkflowStep {
  const step = STEPS[index];
  if (!step) {
    throw new Error(`模板 ${TEMPLATE.protocolId} 没有第 ${index} 个步骤`);
  }
  return step;
}

test('步骤表：addWorkflowSteps 累积追加，setActiveWorkflowStep 切换到存在的步骤', () => {
  const service = new WorkflowStepsService();
  service.addWorkflowSteps([stepAt(0), stepAt(1)]);
  assert.equal(service.getWorkflowSteps().length, 2);
  service.addWorkflowSteps([stepAt(2)]);
  assert.equal(service.getWorkflowSteps().length, 3);
  assert.equal(service.getActiveWorkflowStep(), undefined);

  service.setActiveWorkflowStep('measure');
  assert.equal(service.getActiveStepId(), 'measure');
  assert.equal(service.getActiveWorkflowStep()?.label, '量测');
});

test('步骤表：切换到不存在的步骤显式报错，不静默留在旧步骤', () => {
  const service = new WorkflowStepsService();
  service.addWorkflowSteps(STEPS);
  service.setActiveWorkflowStep('measure');
  assert.throws(
    () => service.setActiveWorkflowStep('not-a-step'),
    (error: unknown) => error instanceof WorkflowStepsError && error.code === 'WORKFLOW_STEP_NOT_FOUND',
  );
  assert.equal(service.getActiveStepId(), 'measure');
});

test('步骤表：同 id 步骤后加覆盖先加的，不会出现两份同 id 步骤', () => {
  const service = new WorkflowStepsService();
  service.addWorkflowSteps(STEPS);
  service.addWorkflowSteps([{ ...stepAt(0), label: '量测（改）' }]);
  assert.equal(service.getWorkflowSteps().length, 3);
  assert.equal(service.getWorkflowSteps()[0]?.label, '量测（改）');
});

test('反查产出步骤：按工具白名单定位产出该测量的步骤', () => {
  const producer = findProducingStep(STEPS, 'length');
  assert.equal(producer?.id, 'measure');
  assert.equal(findProducingStep(STEPS, 'arrow')?.id, 'measure');
  assert.equal(findProducingStep(STEPS, 'bidirectional')?.id, 'measure');
});

test('切换步骤：非当前步骤的测量被标出，产出来源步骤写进原因', () => {
  const measurements = [measurement('M-1', 'length'), measurement('M-2', 'elliptical_roi')];
  const measureStep = stepAt(0);
  const reviewStep = stepAt(1);

  const onMeasure = markMeasurementsByStep(measurements, measureStep, STEPS);
  assert.deepEqual(onMeasure.map((item) => item.step_mark), ['current', 'current']);
  assert.match(onMeasure[0]?.mark_reason ?? '', /当前步骤「量测」/);

  const onReview = markMeasurementsByStep(measurements, reviewStep, STEPS);
  assert.deepEqual(onReview.map((item) => item.step_mark), ['other_step', 'other_step']);
  assert.equal(onReview[0]?.produced_by_step_id, 'measure');
  assert.match(onReview[0]?.mark_reason ?? '', /由步骤「量测」产出/);
  assert.match(onReview[0]?.mark_reason ?? '', /当前步骤为「核对」/);
});

test('回放：三步各出一帧，帧里带可见视口、可用工具与测量标注', () => {
  const measurements = [measurement('M-1', 'length')];
  const frames = replaySteps(STEPS, measurements);
  assert.equal(frames.length, 3);
  assert.deepEqual(frames.map((frame) => frame.step_id), ['measure', 'review', 'confirm']);
  assert.deepEqual(frames[0]?.visible_viewports, ['ap', 'lateral']);
  assert.deepEqual(frames[0]?.available_tools, ['length', 'bidirectional', 'arrow', 'elliptical_roi']);
  assert.deepEqual(frames[1]?.available_tools, []);
  assert.equal(frames[0]?.measurements[0]?.step_mark, 'current');
  assert.equal(frames[1]?.measurements[0]?.step_mark, 'other_step');
  assert.equal(frames[2]?.measurements[0]?.step_mark, 'other_step');
  assert.deepEqual(frames.map((frame) => frame.stage_id), ['localization', 'key-slice', 'key-slice']);
});
