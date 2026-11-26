import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { MeasurementRecord, ToolName } from '../domain/types.ts';
import { flattenSteps, resolveTemplate } from './protocol.ts';
import { markMeasurementsForStep, queryMeasurementMark, replayWorkflow } from './replay.ts';
import type { ReplayMeasurementMark } from './replay.ts';
import { WorkflowStepsService } from './steps.ts';

const STEPS = flattenSteps(resolveTemplate('FEMUR_NECK', '3', { deptCode: 'ORTHO' }).protocol);

function stepAt(index: number) {
  const step = STEPS[index];
  if (!step) {
    throw new Error(`模板没有第 ${index} 个步骤`);
  }
  return step;
}

function measurement(id: string, tool: ToolName, createdAt: string): MeasurementRecord {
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
    created_at: createdAt,
    revision: 1,
  };
}

const ENTERED_AT = '2026-11-24T09:00:00+08:00';

test('回放·本步新增：创建时间不早于本步进入时刻 → current_step_new', () => {
  const marked = markMeasurementsForStep(
    [measurement('M-1', 'length', '2026-11-24T09:12:00+08:00')],
    stepAt(0),
    STEPS,
    { step_id: 'measure', entered_at: ENTERED_AT, visit: 1 },
  );
  assert.equal(marked[0]?.step_mark, 'current_step_new');
  assert.equal(marked[0]?.step_mark_label, '本步新增');
  assert.equal(marked[0]?.produced_by_step_id, 'measure');
  assert.match(marked[0]?.mark_reason ?? '', /本步新增/);
  assert.match(marked[0]?.mark_reason ?? '', /不早于本步进入/);
});

test('回放·其他步骤产生：工具不在本步白名单内 → other_step，产出来源步骤写进原因', () => {
  const marked = markMeasurementsForStep(
    [measurement('M-1', 'length', '2026-11-24T09:12:00+08:00')],
    stepAt(1),
    STEPS,
    { step_id: 'review', entered_at: '2026-11-24T09:40:00+08:00', visit: 1 },
  );
  assert.equal(marked[0]?.step_mark, 'other_step');
  assert.equal(marked[0]?.step_mark_label, '其他步骤产生');
  assert.equal(marked[0]?.produced_by_step_id, 'measure');
  assert.equal(marked[0]?.produced_by_step_label, '量测');
  assert.match(marked[0]?.mark_reason ?? '', /由步骤「量测」产出/);
  assert.match(marked[0]?.mark_reason ?? '', /当前步骤为「核对」/);
});

test('回放·待核对：创建时间早于本步进入时刻 → pending_review（上一版残留不自动算本步产出）', () => {
  const marked = markMeasurementsForStep(
    [measurement('M-OLD', 'length', '2026-11-23T16:20:00+08:00')],
    stepAt(0),
    STEPS,
    { step_id: 'measure', entered_at: ENTERED_AT, visit: 1 },
  );
  assert.equal(marked[0]?.step_mark, 'pending_review');
  assert.equal(marked[0]?.step_mark_label, '待核对');
  assert.match(marked[0]?.mark_reason ?? '', /早于本步进入时刻/);
  assert.match(marked[0]?.mark_reason ?? '', /请核对后计入方案/);
});

test('回放·没记录到本步进入时刻：一律待核对，不假装本步新增', () => {
  const marked = markMeasurementsForStep(
    [measurement('M-1', 'length', '2026-11-24T09:12:00+08:00')],
    stepAt(0),
    STEPS,
  );
  assert.equal(marked[0]?.step_mark, 'pending_review');
  assert.match(marked[0]?.mark_reason ?? '', /未记录本步进入时刻/);
});

test('回放：切换步骤时既有测量一条都不丢，只换标注（三步共 3 条测量）', () => {
  const measurements = [
    measurement('M-1', 'length', '2026-11-24T09:12:00+08:00'),
    measurement('M-2', 'elliptical_roi', '2026-11-24T09:26:00+08:00'),
    measurement('M-OLD', 'arrow', '2026-11-23T16:20:00+08:00'),
  ];
  const frames = replayWorkflow(STEPS, measurements, {
    activations: [
      { step_id: 'measure', entered_at: ENTERED_AT, visit: 1 },
      { step_id: 'review', entered_at: '2026-11-24T09:40:00+08:00', visit: 1 },
      { step_id: 'confirm', entered_at: '2026-11-24T09:50:00+08:00', visit: 1 },
    ],
  });

  assert.equal(frames.length, 3);
  for (const frame of frames) {
    assert.equal(frame.measurements.length, 3);
  }

  // 量测步：本步新增 2 条（09:12 与 09:26 均晚于 09:00），待核对 1 条（上一版残留）
  assert.deepEqual(frames[0]?.mark_counts, { current_step_new: 2, other_step: 0, pending_review: 1 });
  // 核对步与确认步只回看：三条都算其他步骤产生
  assert.deepEqual(frames[1]?.mark_counts, { current_step_new: 0, other_step: 3, pending_review: 0 });
  assert.deepEqual(frames[2]?.mark_counts, { current_step_new: 0, other_step: 3, pending_review: 0 });
  assert.match(frames[0]?.summary ?? '', /本步新增 2 条.*待核对 1 条/);
});

test('回放帧：带可见视口、工具可用性与工具白名单，界面按帧渲染工具栏', () => {
  const frames = replayWorkflow(STEPS, []);
  assert.deepEqual(frames[0]?.visible_viewports, ['ap', 'lateral']);
  assert.deepEqual(frames[0]?.available_tools, ['length', 'bidirectional', 'arrow', 'elliptical_roi']);
  assert.equal(frames[0]?.tool_availability.length, 4);
  assert.deepEqual(frames[1]?.available_tools, []);
  assert.ok(frames[1]?.tool_availability.every((item) => !item.available));
});

test('回放查询：按 measurement_id 取该步骤上的标注', () => {
  const frames = replayWorkflow(STEPS, [measurement('M-1', 'length', '2026-11-24T09:12:00+08:00')], {
    activations: [{ step_id: 'measure', entered_at: ENTERED_AT, visit: 1 }],
  });
  const frame = frames[0];
  assert.ok(frame);
  assert.equal(queryMeasurementMark(frame, 'M-1')?.step_mark, 'current_step_new');
  assert.equal(queryMeasurementMark(frame, 'M-NOT-EXIST'), undefined);
});

test('步骤服务：切换步骤记录进入时刻，回放据此判定本步新增与待核对', () => {
  const service = new WorkflowStepsService({ clock: () => '2026-11-24T09:00:00+08:00' });
  service.addWorkflowSteps(STEPS);
  service.setActiveWorkflowStep('measure');
  service.setActiveWorkflowStep('review');

  const activations = service.getStepActivations();
  assert.equal(activations.length, 2);
  assert.deepEqual(activations.map((item) => item.step_id), ['measure', 'review']);
  assert.equal(activations[0]?.entered_at, '2026-11-24T09:00:00+08:00');
  assert.equal(activations[0]?.visit, 1);
  assert.equal(service.getLatestActivation('measure')?.entered_at, '2026-11-24T09:00:00+08:00');
  assert.equal(service.getLatestActivation('confirm'), undefined);
});

test('步骤服务：同一步骤重复进入，visit 递增，最近一次进入时刻可回查', () => {
  const service = new WorkflowStepsService({ clock: () => '2026-11-24T09:00:00+08:00' });
  service.addWorkflowSteps(STEPS);
  service.setActiveWorkflowStep('measure');
  service.setActiveWorkflowStep('review');
  service.setActiveWorkflowStep('measure', '2026-11-24T10:00:00+08:00');

  const activations = service.getStepActivations();
  assert.equal(activations.length, 3);
  assert.equal(activations[2]?.visit, 2);
  assert.equal(service.getLatestActivation('measure')?.entered_at, '2026-11-24T10:00:00+08:00');
});

test('回放：按步骤进入时刻切分，第二次进入量测步后旧测量改判待核对', () => {
  const service = new WorkflowStepsService({ clock: () => '2026-11-24T09:00:00+08:00' });
  service.addWorkflowSteps(STEPS);
  service.setActiveWorkflowStep('measure');
  service.setActiveWorkflowStep('measure', '2026-11-24T09:30:00+08:00');

  const frames = replayWorkflow(STEPS, [measurement('M-1', 'length', '2026-11-24T09:12:00+08:00')], {
    activations: service.getStepActivations(),
  });
  const mark: ReplayMeasurementMark | undefined = frames[0]?.measurements[0]?.step_mark;
  assert.equal(mark, 'pending_review');
});
