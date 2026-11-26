import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { MeasurementRecord } from '../domain/types.ts';
import {
  GeometryError,
  measureAngle,
  measureDirection,
  measureLength,
  measureRoi,
  resolveLengthUnit,
} from './geometry.ts';

test('长度算子取两端点欧氏距离', () => {
  assert.equal(measureLength([{ x: 120.5, y: 240.25 }, { x: 208.5, y: 240.25 }]), 88);
  assert.equal(measureLength([{ x: 0, y: 0 }, { x: 3, y: 4 }]), 5);
});

test('双向算子取两线段夹角，归一到 0.1 度', () => {
  const right = measureAngle([
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 0, y: 0 },
    { x: 0, y: 10 },
  ]);
  assert.equal(right, 90);
  const sixty = measureAngle([
    { x: 120, y: 150 },
    { x: 220, y: 150 },
    { x: 150, y: 120 },
    { x: 190, y: 206.603 },
  ]);
  assert.ok(Math.abs(sixty - 65.2) < 0.1, `实际 ${sixty}`);
});

test('椭圆 ROI 算子取包围盒长短径', () => {
  const roi = measureRoi([
    { x: 80, y: 80 },
    { x: 180, y: 80 },
    { x: 80, y: 140 },
    { x: 180, y: 140 },
  ]);
  assert.equal(roi.longest, 100);
  assert.equal(roi.shortest, 60);
});

test('方向标记给方位角', () => {
  assert.equal(measureDirection([{ x: 0, y: 0 }, { x: 0, y: 10 }]), 90);
});

test('点数不足时给出明确拒绝码，不产生 NaN 测值', () => {
  assert.throws(
    () => measureLength([{ x: 1, y: 1 }]),
    (error: unknown) => error instanceof GeometryError && error.code === 'GEOMETRY_INSUFFICIENT_POINTS',
  );
});

function measurement(id: string, unit: string, tool: MeasurementRecord['tool_name'] = 'length'): MeasurementRecord {
  return {
    measurement_id: id,
    tool_name: tool,
    points: [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ],
    unit,
    created_by: 'D0017',
    created_at: '2026-11-24T09:12:00+08:00',
    revision: 1,
  };
}

test('单位口径冲突被显式识别，不静默换算', () => {
  const resolution = resolveLengthUnit([measurement('M001', 'mm'), measurement('M006', 'cm')]);
  assert.equal(resolution.unit, 'mm');
  assert.equal(resolution.conflicts.length, 1);
  assert.equal(resolution.conflicts[0]?.measurement_id, 'M006');
});

test('夹角类测量不参与长度单位口径判定', () => {
  const resolution = resolveLengthUnit([measurement('M001', 'mm'), measurement('M003', '°', 'bidirectional')]);
  assert.equal(resolution.unit, 'mm');
  assert.equal(resolution.conflicts.length, 0);
});
