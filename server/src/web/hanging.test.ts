import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import type { MeasurementRecord } from '../domain/types.ts';
import { createHangingTemplateHandler } from './hanging.ts';
import { createRequestHandler } from './handler.ts';

const MEASUREMENT: MeasurementRecord = {
  measurement_id: 'M-1',
  tool_name: 'length',
  points: [
    { x: 120, y: 240 },
    { x: 208, y: 240 },
  ],
  unit: 'mm',
  length: 88,
  study_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750000001',
  reference_series_uid: '1.2.840.113619.2.55.3.604688435.782.1750010001',
  sop_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750010001.12',
  frame_number: 12,
  created_by: 'D0017',
  created_at: '2026-11-24T09:12:00+08:00',
  revision: 1,
};

async function withServer(
  run: (base: string) => Promise<void>,
): Promise<void> {
  const handler = createRequestHandler({
    webRoot: 'web',
    getSlice: () => ({ case_id: 'TK20261124001', entries: [], warnings: [] }),
    hangingTemplate: createHangingTemplateHandler({ getMeasurements: () => [MEASUREMENT] }),
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('挂片模板接口：返回三态匹配 + 工具可用性矩阵 + 三步回放（界面按此渲染，不写死在 DOM）', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/v1/hanging/template?body_part=FEMUR_NECK&level=3&dept=ORTHO`);
    assert.equal(response.status, 200);
    const payload = (await response.json()) as {
      match: { outcome: string; measurement_allowed: boolean; protocol_id: string };
      tool_matrix: { steps: Array<{ step_id: string; tools: Array<{ tool_name: string; available: boolean }> }> };
      replay: { step_count: number; frames: Array<{ step_id: string; mark_counts: Record<string, number> }> };
    };

    assert.equal(payload.match.outcome, 'matched');
    assert.equal(payload.match.measurement_allowed, true);
    assert.equal(payload.match.protocol_id, 'femoral-neck');

    assert.equal(payload.tool_matrix.steps.length, 3);
    const measureRow = payload.tool_matrix.steps.find((row) => row.step_id === 'measure');
    assert.equal(measureRow?.tools.filter((tool) => tool.available).length, 4);
    const reviewRow = payload.tool_matrix.steps.find((row) => row.step_id === 'review');
    assert.equal(reviewRow?.tools.filter((tool) => tool.available).length, 0);

    assert.equal(payload.replay.step_count, 3);
    assert.deepEqual(payload.replay.frames.map((frame) => frame.step_id), ['measure', 'review', 'confirm']);
    // 没记录进入时刻 → 一律待核对（不假装本步新增）
    assert.equal(payload.replay.frames[0]?.mark_counts.pending_review, 1);
    assert.equal(payload.replay.frames[0]?.mark_counts.current_step_new, 0);
  });
});

test('挂片模板接口：部位对不上时仍回 200，载荷里写明不匹配与建议动作（不是 500）', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/v1/hanging/template?body_part=SPINE_Lumbar&level=3&dept=ORTHO`);
    assert.equal(response.status, 200);
    const payload = (await response.json()) as {
      match: { outcome: string; degraded: boolean; suggested_action: string; measurement_allowed: boolean };
    };
    assert.equal(payload.match.outcome, 'mismatch');
    assert.equal(payload.match.degraded, true);
    assert.equal(payload.match.measurement_allowed, true);
    assert.ok(payload.match.suggested_action.length > 0);
  });
});
