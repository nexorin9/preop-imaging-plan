/**
 * 测量记录 store 与增删改事件的单测。
 *
 * 覆盖任务要求的六条：增 / 删 / 改各一条、事务回滚一条、revision 递增一条、跳转查询一条，
 * 外加三条与主路径同源的边界：重复标识、软删除不物理删、列表按台次过滤。
 *
 * 断言口径：
 * - 条目与事件**同事务**——任一侧失败整体回滚，库里不留半拉子状态；
 * - 撤销是软删除，记录仍在库（审计可回溯），默认列表里不再出现；
 * - 跳转按证据粒度分三档：实例级 / 序列级 / 未绑定。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { MeasurementRecord } from '../domain/types.ts';
import { createMeasurementRecord } from './schema.ts';
import {
  MEASUREMENT_EVENTS,
  MeasurementStore,
  MeasurementStoreError,
} from './store.ts';

/** 固定时钟：事件时间可复现，断言按序比对不靠真实时钟。 */
function fixedClock(): () => string {
  let tick = 0;
  return () => {
    tick += 1;
    return `2026-11-24T10:${String(tick).padStart(2, '0')}:00+08:00`;
  };
}

function newStore(): MeasurementStore {
  return new MeasurementStore({ path: ':memory:', now: fixedClock() });
}

function recordOf(overrides: Partial<MeasurementRecord> = {}): MeasurementRecord {
  const base = createMeasurementRecord({
    measurement_id: 'M001',
    tool_name: 'length',
    unit: 'mm',
    points: [
      { x: 120.5, y: 240.25 },
      { x: 208.5, y: 240.25 },
    ],
    study_instance_uid: '1.2.840.113619.2.55.3.1',
    reference_series_uid: '1.2.840.113619.2.55.3.1.7',
    sop_instance_uid: '1.2.840.113619.2.55.3.1.7.22',
    frame_number: 18,
    created_by: 'D0017',
    created_at: '2026-11-24T09:12:00+08:00',
  });
  return { ...base, ...overrides };
}

test('新增：条目、版本快照与 ADDED 事件同事务落库', () => {
  const store = newStore();
  const record = recordOf();

  const stored = store.addMeasurement({ case_id: 'C2026112401', record, actor: 'D0017' });

  assert.equal(stored.status, 'active');
  assert.equal(stored.case_id, 'C2026112401');
  assert.equal(stored.record.length, 88);

  const events = store.listEvents({ measurement_id: 'M001' });
  assert.equal(events.length, 1);
  assert.equal(events[0].event_type, MEASUREMENT_EVENTS.MEASUREMENT_ADDED);
  assert.equal(events[0].actor, 'D0017');
  assert.equal(events[0].revision, 1);
  assert.equal(events[0].payload.length, 88);

  const revisions = store.listRevisions('M001');
  assert.equal(revisions.length, 1);
  assert.equal(revisions[0].revision, 1);

  store.close();
});

test('新增：measurement_id 唯一键生效，重复写入被拒且库中仍只有一条', () => {
  const store = newStore();
  store.addMeasurement({ case_id: 'C1', record: recordOf() });

  assert.throws(
    () => store.addMeasurement({ case_id: 'C1', record: recordOf() }),
    (error: unknown) => {
      assert.ok(error instanceof MeasurementStoreError);
      assert.equal(error.code, 'MEASUREMENT_DUPLICATE');
      return true;
    },
  );

  assert.equal(store.listMeasurements('C1').length, 1);
  assert.equal(store.listEvents({ measurement_id: 'M001' }).length, 1);

  store.close();
});

test('修改：revision 递增、UPDATED 事件落库、旧版快照可回查', () => {
  const store = newStore();
  store.addMeasurement({ case_id: 'C1', record: recordOf(), actor: 'D0017' });

  const updated = store.updateMeasurement(
    'M001',
    {
      points: [
        { x: 120.5, y: 240.25 },
        { x: 228.5, y: 240.25 },
      ],
    },
    'D0017',
  );

  // revision 递增，且测值随点位重算——点改了数没改是最常见的错。
  assert.equal(updated.record.revision, 2);
  assert.equal(updated.record.length, 108);
  assert.equal(updated.record.created_at, '2026-11-24T09:12:00+08:00');

  const events = store.listEvents({ measurement_id: 'M001' });
  assert.equal(events.length, 2);
  assert.equal(events[1].event_type, MEASUREMENT_EVENTS.MEASUREMENT_UPDATED);
  assert.equal(events[1].revision, 2);

  // 上一版可回查：改之前是 88mm、改之后是 108mm。
  const previous = store.getPreviousRevision('M001');
  assert.ok(previous);
  assert.equal(previous.revision, 1);
  assert.equal(previous.payload.length, 88);

  store.close();
});

test('修改：单位口径变化时显式换算并留痕（不静默换算）', () => {
  const store = newStore();
  store.addMeasurement({ case_id: 'C1', record: recordOf(), actor: 'D0017' });

  const updated = store.updateMeasurement('M001', { unit: 'cm' }, 'D0017');

  assert.equal(updated.record.unit, 'cm');
  assert.equal(updated.record.length, 8.8);
  assert.equal(updated.record.unit_coercion?.coercion_path, 'revision');
  assert.equal(updated.record.unit_coercion?.from_unit, 'mm');
  assert.equal(updated.record.unit_coercion?.to_unit, 'cm');
  assert.match(String(updated.record.revision_note), /单位口径由 mm 改为 cm/);
  // points 仍是毫米物理坐标，不随单位改写。
  assert.deepEqual(updated.record.points[0], { x: 120.5, y: 240.25 });

  store.close();
});

test('撤销：软删除，状态标失效但记录仍在库，REMOVED 事件留痕', () => {
  const store = newStore();
  store.addMeasurement({ case_id: 'C1', record: recordOf(), actor: 'D0017' });

  const removed = store.removeMeasurement('M001', 'D0017', '术者发现点位取偏');

  assert.equal(removed.status, 'removed');
  assert.equal(removed.removed_by, 'D0017');
  assert.equal(removed.removed_reason, '术者发现点位取偏');
  assert.ok(removed.removed_at);

  // 记录仍在库（审计可回溯），默认列表里不再出现。
  assert.equal(store.has('M001'), true);
  assert.equal(store.listMeasurements('C1').length, 0);
  assert.equal(store.listMeasurements('C1', { includeRemoved: true }).length, 1);

  const events = store.listEvents({ measurement_id: 'M001' });
  assert.equal(events.length, 2);
  assert.equal(events[1].event_type, MEASUREMENT_EVENTS.MEASUREMENT_REMOVED);
  assert.equal(events[1].actor, 'D0017');

  // 已撤销的条目不再允许修改。
  assert.throws(
    () => store.updateMeasurement('M001', { unit: 'cm' }, 'D0017'),
    (error: unknown) => {
      assert.ok(error instanceof MeasurementStoreError);
      assert.equal(error.code, 'MEASUREMENT_REMOVED');
      return true;
    },
  );

  store.close();
});

test('事务回滚：事件写失败时条目与事件都不落库', () => {
  const store = newStore();

  // 操作人为空 → 事件表 actor 约束拦下 → 事务整体回滚。
  assert.throws(
    () => store.addMeasurement({ case_id: 'C1', record: recordOf(), actor: '  ' }),
    (error: unknown) => {
      assert.ok(error instanceof MeasurementStoreError);
      assert.equal(error.code, 'MEASUREMENT_ACTOR_MISSING');
      return true;
    },
  );

  // 条目没落、版本快照没落、事件没落——半拉子状态不留。
  assert.equal(store.has('M001'), false);
  assert.equal(store.listMeasurements('C1', { includeRemoved: true }).length, 0);
  assert.equal(store.listEvents({ measurement_id: 'M001' }).length, 0);
  assert.equal(store.listRevisions('M001').length, 0);

  store.close();
});

test('跳转查询：实例级 / 序列级 / 未绑定三档定位精度', () => {
  const store = newStore();
  store.addMeasurement({ case_id: 'C1', record: recordOf(), actor: 'D0017' });

  const instanceTarget = store.jumpToMeasurement('M001');
  assert.equal(instanceTarget.granularity, 'instance');
  assert.equal(instanceTarget.series_instance_uid, '1.2.840.113619.2.55.3.1.7');
  assert.equal(instanceTarget.sop_instance_uid, '1.2.840.113619.2.55.3.1.7.22');
  assert.equal(instanceTarget.frame_number, 18);
  assert.equal(instanceTarget.active, true);
  assert.match(instanceTarget.note, /第 18 层/);

  // 缺层号 → 定位精度降为序列级（不假装更精确）。
  store.addMeasurement({
    case_id: 'C1',
    record: recordOf({ measurement_id: 'M002', frame_number: undefined }),
    actor: 'D0017',
  });
  const seriesTarget = store.jumpToMeasurement('M002');
  assert.equal(seriesTarget.granularity, 'series');
  assert.equal(seriesTarget.frame_number, null);
  assert.match(seriesTarget.note, /只能定位到序列/);

  // 未绑定序列 → 不可定位。
  store.addMeasurement({
    case_id: 'C1',
    record: recordOf({
      measurement_id: 'M003',
      reference_series_uid: undefined,
      sop_instance_uid: undefined,
      frame_number: undefined,
    }),
    actor: 'D0017',
  });
  const unboundTarget = store.jumpToMeasurement('M003');
  assert.equal(unboundTarget.granularity, 'unbound');
  assert.match(unboundTarget.note, /未绑定序列/);

  // 已撤销的测量不可定位。
  store.removeMeasurement('M001', 'D0017', '撤回');
  const removedTarget = store.jumpToMeasurement('M001');
  assert.equal(removedTarget.active, false);
  assert.match(removedTarget.note, /已撤销/);

  store.close();
});

test('列表按台次过滤，事件可按台次与测量两种维度查', () => {
  const store = newStore();
  store.addMeasurement({ case_id: 'C1', record: recordOf(), actor: 'D0017' });
  store.addMeasurement({
    case_id: 'C1',
    record: recordOf({ measurement_id: 'M002' }),
    actor: 'D0017',
  });
  store.addMeasurement({
    case_id: 'C2',
    record: recordOf({ measurement_id: 'M003' }),
    actor: 'D0017',
  });

  assert.equal(store.listMeasurements('C1').length, 2);
  assert.equal(store.listMeasurements('C2').length, 1);
  assert.equal(store.listEvents({ case_id: 'C2' }).length, 1);
  assert.equal(store.listEvents({ case_id: 'C1' }).length, 2);
  assert.equal(store.listEvents().length, 3);

  store.close();
});

test('找不到的测量给出可读错误码，不返回空对象', () => {
  const store = newStore();

  assert.throws(
    () => store.getStored('M999'),
    (error: unknown) => {
      assert.ok(error instanceof MeasurementStoreError);
      assert.equal(error.code, 'MEASUREMENT_NOT_FOUND');
      assert.match(error.message, /M999/);
      return true;
    },
  );

  store.close();
});

// ---------------------------------------------------------------------------
// M3-g 压测需要的三件事：批量写入的原子性、按序列的索引查询、查询计划可见。
// ---------------------------------------------------------------------------

test('批量写入：一批多条一次事务落库，条目与事件条数一致', () => {
  const store = newStore();

  const inputs = Array.from({ length: 20 }, (_unused, i) => ({
    case_id: 'C-BULK-0001',
    record: recordOf({ measurement_id: `M-BULK-${String(i + 1).padStart(3, '0')}` }),
    actor: 'D0017',
  }));

  const stored = store.addMeasurementsBulk(inputs);

  assert.equal(stored.length, 20);
  assert.equal(store.countAll(), 20);
  assert.equal(store.listEvents({ case_id: 'C-BULK-0001' }).length, 20);
  assert.equal(store.listMeasurements('C-BULK-0001').length, 20);

  store.close();
});

test('批量写入：任一条不合法则整批拒收，一条都不落（失败不静默改数据）', () => {
  const store = newStore();

  const inputs = Array.from({ length: 10 }, (_unused, i) => ({
    case_id: 'C-BULK-0002',
    record: recordOf({ measurement_id: `M-BAD-${String(i + 1).padStart(3, '0')}` }),
    actor: 'D0017',
  }));
  // 第 5 条缺单位 → 整批拒收
  const poisoned = inputs.map((input, index) =>
    index === 4 ? { ...input, record: { ...input.record, unit: '' } } : input,
  );

  assert.throws(
    () => store.addMeasurementsBulk(poisoned),
    (error: unknown) => {
      assert.ok(error instanceof MeasurementStoreError);
      assert.equal(error.code, 'MEASUREMENT_INVALID');
      assert.match(error.message, /第 5 条/);
      assert.match(error.message, /整批拒收/);
      return true;
    },
  );

  assert.equal(store.countAll(), 0);
  assert.equal(store.listEvents().length, 0);

  store.close();
});

test('批量写入：缺操作人时整批拒收，条目与事件都不落', () => {
  const store = newStore();

  const inputs = Array.from({ length: 5 }, (_unused, i) => ({
    case_id: 'C-BULK-0003',
    record: recordOf({ measurement_id: `M-NOACTOR-${String(i + 1).padStart(3, '0')}` }),
    actor: '',
  }));

  assert.throws(
    () => store.addMeasurementsBulk(inputs),
    (error: unknown) => {
      assert.ok(error instanceof MeasurementStoreError);
      assert.equal(error.code, 'MEASUREMENT_ACTOR_MISSING');
      return true;
    },
  );
  assert.equal(store.countAll(), 0);

  store.close();
});

test('按序列筛选走索引：只回该序列的条目，空白序列 UID 回空结果', () => {
  const store = newStore();

  store.addMeasurement({
    case_id: 'C-SER-0001',
    record: recordOf({ measurement_id: 'M-SER-1', reference_series_uid: '1.2.840.1.A' }),
    actor: 'D0017',
  });
  store.addMeasurement({
    case_id: 'C-SER-0001',
    record: recordOf({ measurement_id: 'M-SER-2', reference_series_uid: '1.2.840.1.B' }),
    actor: 'D0017',
  });
  store.addMeasurement({
    case_id: 'C-SER-0001',
    record: recordOf({ measurement_id: 'M-SER-3', reference_series_uid: '1.2.840.1.A' }),
    actor: 'D0017',
  });

  const matched = store.listBySeries('1.2.840.1.A');
  assert.equal(matched.length, 2);
  assert.ok(matched.every((m) => m.record.reference_series_uid === '1.2.840.1.A'));
  assert.equal(store.listBySeries('  ').length, 0);
  assert.equal(store.listBySeries('1.2.840.1.NOPE').length, 0);

  store.close();
});

test('按序列查询的查询计划走索引，不是全表扫描', () => {
  const store = newStore();
  const plan = store.explainSeriesQuery('1.2.840.1.A').join(' | ');

  assert.match(plan, /USING INDEX/i);
  assert.doesNotMatch(plan, /SCAN measurements/i);

  store.close();
});
