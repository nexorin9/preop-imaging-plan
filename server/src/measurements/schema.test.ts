import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { MeasurementRecord } from '../domain/types.ts';
import { GeometryError } from './geometry.ts';
import {
  MEASUREMENT_SCHEMA_KEYS,
  UnitCoercionError,
  UnitConflictError,
  assertUnitConsistency,
  coerceUnitBetweenRevisions,
  createMeasurementRecord,
  normalizeUnit,
  validateMeasurementRecord,
} from './schema.ts';

const BASE = {
  measurement_id: 'M001',
  created_by: 'D0017',
  created_at: '2026-11-24T09:12:00+08:00',
};

test('schema 字段口径与 spec.md §2.3 一致（15 个字段，顺序固定）', () => {
  assert.deepEqual(
    [...MEASUREMENT_SCHEMA_KEYS],
    [
      'measurement_id',
      'tool_name',
      'points',
      'unit',
      'length',
      'shortest_diameter',
      'longest_diameter',
      'study_instance_uid',
      'reference_series_uid',
      'sop_instance_uid',
      'frame_number',
      'display_set_instance_uid',
      'created_by',
      'created_at',
      'revision',
    ],
  );
});

test('长度算子：构造记录即得两端点欧氏距离', () => {
  const record = createMeasurementRecord({
    ...BASE,
    tool_name: 'length',
    unit: 'mm',
    points: [
      { x: 120.5, y: 240.25 },
      { x: 208.5, y: 240.25 },
    ],
  });
  assert.equal(record.length, 88);
  assert.equal(record.unit, 'mm');
  assert.equal(record.revision, 1);
  assert.equal(validateMeasurementRecord(record).ok, true);
});

test('双向算子：构造记录即得两线段夹角（0–180 度）', () => {
  const record = createMeasurementRecord({
    ...BASE,
    tool_name: 'bidirectional',
    unit: '°',
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 0, y: 0 },
      { x: 0, y: 10 },
    ],
  });
  assert.equal(record.length, 90);
});

test('椭圆 ROI 算子：构造记录即得长短径', () => {
  const record = createMeasurementRecord({
    ...BASE,
    tool_name: 'elliptical_roi',
    unit: 'mm',
    points: [
      { x: 80, y: 80 },
      { x: 180, y: 80 },
      { x: 80, y: 140 },
      { x: 180, y: 140 },
    ],
  });
  assert.equal(record.longest_diameter, 100);
  assert.equal(record.shortest_diameter, 60);
  assert.equal(record.length, 100);
});

test('单位口径冲突显式失败：给出冲突的两条单位与各自测值，coercion_path=none', () => {
  const base = createMeasurementRecord({
    ...BASE,
    measurement_id: 'M001',
    tool_name: 'length',
    unit: 'mm',
    points: [
      { x: 0, y: 0 },
      { x: 25, y: 0 },
    ],
  });
  const other = createMeasurementRecord({
    ...BASE,
    measurement_id: 'M006',
    tool_name: 'length',
    unit: 'cm',
    points: [
      { x: 0, y: 0 },
      { x: 30, y: 0 },
    ],
  });

  assert.throws(
    () => assertUnitConsistency([base, other]),
    (error: unknown) => {
      assert.ok(error instanceof UnitConflictError);
      assert.equal(error.code, 'UNIT_CONFLICT');
      assert.equal(error.coercion_path, 'none');
      assert.equal(error.details.length, 1);
      const detail = error.details[0];
      assert.equal(detail?.base_measurement_id, 'M001');
      assert.equal(detail?.base_unit, 'mm');
      assert.equal(detail?.base_value, 25);
      assert.equal(detail?.measurement_id, 'M006');
      assert.equal(detail?.unit, 'cm');
      assert.equal(detail?.value, 30);
      // 失败原因写明两条单位与各自测值，不给笼统的「单位不一致」
      assert.match(error.message, /25mm/);
      assert.match(error.message, /30cm/);
      return true;
    },
  );

  // 不静默换算：冲突的两条记录各自保持原单位与原测值
  assert.equal(base.unit, 'mm');
  assert.equal(base.length, 25);
  assert.equal(other.unit, 'cm');
  assert.equal(other.length, 30);
});

test('单位换算走显式路径：仅同一测量的历史版本之间，换算结果写进 revision 说明', () => {
  const previous = createMeasurementRecord({
    ...BASE,
    measurement_id: 'M002',
    tool_name: 'length',
    unit: 'mm',
    revision: 1,
    points: [
      { x: 0, y: 0 },
      { x: 25, y: 0 },
    ],
  });
  const next = createMeasurementRecord({
    ...BASE,
    measurement_id: 'M002',
    tool_name: 'length',
    unit: 'cm',
    revision: 2,
    points: [
      { x: 0, y: 0 },
      { x: 25, y: 0 },
    ],
  });

  const outcome = coerceUnitBetweenRevisions(previous, next);
  assert.equal(outcome.coercion.coercion_path, 'revision');
  assert.equal(outcome.coercion.from_unit, 'mm');
  assert.equal(outcome.coercion.to_unit, 'cm');
  assert.equal(outcome.coercion.from_revision, 1);
  assert.equal(outcome.coercion.to_revision, 2);
  assert.equal(outcome.record.unit, 'cm');
  assert.equal(outcome.record.length, 2.5);
  assert.equal(outcome.record.unit_coercion?.coercion_path, 'revision');
  // 换算来源与去向写进 revision 说明，内审读得出来
  assert.ok(outcome.record.revision_note);
  assert.match(outcome.record.revision_note as string, /25\s*mm/);
  assert.match(outcome.record.revision_note as string, /2\.5\s*cm/);
  assert.match(outcome.record.revision_note as string, /coercion_path=revision/);
  // 坐标恒为物理毫米，不随换算改动
  assert.deepEqual(outcome.record.points, previous.points);
});

test('单位换算路径越界即拒绝：跨测量、版本未递增、非长度单位', () => {
  const previous = createMeasurementRecord({
    ...BASE,
    measurement_id: 'M002',
    tool_name: 'length',
    unit: 'mm',
    revision: 1,
    points: [
      { x: 0, y: 0 },
      { x: 25, y: 0 },
    ],
  });

  assert.throws(
    () =>
      coerceUnitBetweenRevisions(previous, {
        ...previous,
        measurement_id: 'M099',
        unit: 'cm',
        revision: 2,
      }),
    (error: unknown) => error instanceof UnitCoercionError && error.code === 'COERCION_NOT_SAME_MEASUREMENT',
  );

  assert.throws(
    () =>
      coerceUnitBetweenRevisions(previous, {
        ...previous,
        unit: 'cm',
        revision: 1,
      }),
    (error: unknown) => error instanceof UnitCoercionError && error.code === 'COERCION_NOT_NEWER_REVISION',
  );

  assert.throws(
    () =>
      coerceUnitBetweenRevisions(
        { ...previous, tool_name: 'bidirectional', unit: '°' },
        { ...previous, tool_name: 'bidirectional', unit: 'mm', revision: 2 },
      ),
    (error: unknown) => error instanceof UnitCoercionError && error.code === 'COERCION_UNIT_UNSUPPORTED',
  );
});

test('点数不足即拒绝并给可读原因，不产生 NaN 测值', () => {
  assert.throws(
    () =>
      createMeasurementRecord({
        ...BASE,
        tool_name: 'length',
        unit: 'mm',
        points: [{ x: 1, y: 1 }],
      }),
    (error: unknown) => error instanceof GeometryError && error.code === 'GEOMETRY_INSUFFICIENT_POINTS',
  );

  const record: Partial<MeasurementRecord> = {
    measurement_id: 'M001',
    tool_name: 'length',
    unit: 'mm',
    points: [{ x: 1, y: 1 }],
    created_by: 'D0017',
    created_at: '2026-11-24T09:12:00+08:00',
    revision: 1,
  };
  const result = validateMeasurementRecord(record);
  assert.equal(result.ok, false);
  const issue = result.issues.find((item) => item.code === 'MEASUREMENT_POINTS_INSUFFICIENT');
  assert.ok(issue);
  assert.match(issue.message, /至少需要 2 个点，实际 1 个/);
  assert.equal(record.length, undefined);
});

test('校验拦得住 NaN 测值、负值、非法层号与倒挂 ROI', () => {
  const issues = validateMeasurementRecord({
    measurement_id: 'M001',
    tool_name: 'elliptical_roi',
    unit: 'mm',
    points: [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ],
    length: Number.NaN,
    shortest_diameter: 9,
    longest_diameter: 4,
    frame_number: 0,
    revision: 0,
    created_by: '',
    created_at: '不是时间',
  }).issues.map((item) => item.code);

  assert.ok(issues.includes('MEASUREMENT_VALUE_INVALID'));
  assert.ok(issues.includes('MEASUREMENT_ROI_INVERTED'));
  assert.ok(issues.includes('MEASUREMENT_FRAME_INVALID'));
  assert.ok(issues.includes('MEASUREMENT_REVISION_INVALID'));
  assert.ok(issues.includes('MEASUREMENT_CREATOR_MISSING'));
  assert.ok(issues.includes('MEASUREMENT_TIME_INVALID'));
});

test('单位写法归一：中文与符号写法收敛到同一口径，不误判成冲突', () => {
  assert.equal(normalizeUnit(' 毫米 '), 'mm');
  assert.equal(normalizeUnit('MM'), 'mm');
  assert.equal(normalizeUnit('厘米'), 'cm');
  assert.equal(normalizeUnit('°'), '°');
  assert.equal(normalizeUnit('度'), '°');

  const base = createMeasurementRecord({
    ...BASE,
    measurement_id: 'M001',
    tool_name: 'length',
    unit: '毫米',
    points: [
      { x: 0, y: 0 },
      { x: 25, y: 0 },
    ],
  });
  const other = createMeasurementRecord({
    ...BASE,
    measurement_id: 'M002',
    tool_name: 'length',
    unit: 'mm',
    points: [
      { x: 0, y: 0 },
      { x: 30, y: 0 },
    ],
  });
  assert.equal(base.unit, 'mm');
  assert.equal(other.unit, 'mm');
  assert.doesNotThrow(() => assertUnitConsistency([base, other]));
});
