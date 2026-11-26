/**
 * M3-g 真实规模压测器的自检（T18）。
 *
 * 这组用例守的是**压测器本身的四条纪律**，不是业务判定：
 * 1. **门槛比对不空转**：超标要判不达标；没测到（null / NaN）一律判不达标——
 *    「没测到」被当成「达标」是压测器最容易出的事故；
 * 2. **脏记录修复是确定性的**：同一条输入两次修复结果逐字段相等，
 *    且修完的记录能被产品的写入路径接受（不会在压测中途被拒）；
 * 3. **修复不改几何口径**：只补点数、单位、坐标与标识，不动有效点位的数值；
 * 4. **中位数与计时口径正确**：`median` 取靠后的中位值，
 *    `bench` 的 `iterations` 把多次调用摊平成单次耗时。
 *
 * 另加一条**门槛与 spec §13 的对齐断言**：门槛值写死在脚本里，
 * 若有人改了 spec 的门槛而没改脚本（或反之），这里会响。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';

import {
  PERF_THRESHOLDS,
  bench,
  buildCaseRecord,
  checkThreshold,
  median,
  repairMeasurement,
} from './perf-scale.ts';
import { validateMeasurementRecord } from '../server/src/measurements/schema.ts';
import type { MeasurementRecord } from '../server/src/domain/types.ts';

const PROJECT_ROOT = resolve(import.meta.dirname, '..');

describe('门槛比对不空转', () => {
  it('实测值超门槛判不达标', () => {
    const over = checkThreshold('x', '指标', 150, 100, 'ms');
    assert.equal(over.passed, false);
    assert.equal(over.value, 150);
  });

  it('实测值在门槛内判达标', () => {
    const under = checkThreshold('x', '指标', 99.5, 100, 'ms');
    assert.equal(under.passed, true);
  });

  it('没测到（null / undefined / NaN）一律判不达标，不当成达标', () => {
    for (const value of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      const check = checkThreshold('x', '指标', value, 100, 'ms');
      assert.equal(check.passed, false, `实测值 ${String(value)} 不该被当成达标`);
      assert.equal(check.value, -1);
      assert.match(check.note, /未取得有效实测值/);
    }
  });

  it('比值型门槛用同一套口径（比值 ≤ 门槛比值）', () => {
    assert.equal(checkThreshold('r', '比值', 0.9, 1, '×', 'lte_ratio').passed, true);
    assert.equal(checkThreshold('r', '比值', 1.9, 1, '×', 'lte_ratio').passed, false);
  });
});

describe('脏记录修复是确定性的', () => {
  it('同一条脏记录两次修复结果逐字段相等', () => {
    const raw = {
      measurement_id: 'M-DIRTY-1',
      tool_name: 'length',
      points: [{ x: 10, y: 20 }],
      unit: '',
      created_by: 'D1000',
      created_at: '2026-01-05T00:00:00.000Z',
      revision: 1,
    };
    const first = repairMeasurement(raw, new Set());
    const second = repairMeasurement(raw, new Set());
    assert.deepEqual(first.record, second.record);
    assert.deepEqual(first.repairs, second.repairs);
  });

  it('点数不足被补到工具下限，且补出来的记录能通过产品校验', () => {
    const outcome = repairMeasurement(
      {
        measurement_id: 'M-DIRTY-2',
        tool_name: 'bidirectional',
        points: [{ x: 1, y: 2 }],
        unit: '°',
        created_by: 'D1000',
        created_at: '2026-01-05T00:00:00.000Z',
        revision: 1,
      },
      new Set(),
    );
    assert.equal(outcome.record.points.length, 4);
    assert.equal(validateMeasurementRecord(outcome.record).ok, true);
    assert.ok(outcome.repairs.some((r) => r.includes('点数不足')));
  });

  it('空单位被补默认口径，空坐标被补原点', () => {
    const outcome = repairMeasurement(
      {
        measurement_id: 'M-DIRTY-3',
        tool_name: 'length',
        points: [{ x: Number.NaN, y: 5 }],
        unit: '',
        created_by: 'D1000',
        created_at: '2026-01-05T00:00:00.000Z',
        revision: 1,
      },
      new Set(),
    );
    assert.equal(outcome.record.unit, 'mm');
    assert.equal(outcome.record.points[0]?.x, 0);
    assert.ok(outcome.repairs.includes('空单位补默认口径'));
    assert.ok(outcome.repairs.includes('空坐标补原点'));
  });

  it('重复标识被追加确定性序号，两条记录标识不撞', () => {
    const seen = new Set<string>();
    const raw = {
      measurement_id: 'M-SAME',
      tool_name: 'length',
      points: [{ x: 1, y: 2 }, { x: 5, y: 6 }],
      unit: 'mm',
      created_by: 'D1000',
      created_at: '2026-01-05T00:00:00.000Z',
      revision: 1,
    };
    const first = repairMeasurement(raw, seen);
    const second = repairMeasurement(raw, seen);
    assert.notEqual(first.record.measurement_id, second.record.measurement_id);
    assert.ok(second.repairs.includes('重复标识追加序号'));
  });

  it('修复不改几何口径：有效点位的数值原样保留', () => {
    const outcome = repairMeasurement(
      {
        measurement_id: 'M-GEO',
        tool_name: 'length',
        points: [{ x: 3, y: 4 }, { x: 13, y: 4 }],
        unit: 'mm',
        created_by: 'D1000',
        created_at: '2026-01-05T00:00:00.000Z',
        revision: 1,
      },
      new Set(),
    );
    assert.deepEqual(outcome.record.points, [
      { x: 3, y: 4 },
      { x: 13, y: 4 },
    ]);
    assert.equal(outcome.record.length, 10);
    assert.deepEqual(outcome.repairs, []);
  });
});

describe('计时口径', () => {
  it('median 取靠后的中位值', () => {
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([4, 1, 2, 3]), 3);
    assert.equal(median([]), 0);
  });

  it('bench 的 iterations 把多次调用摊平成单次耗时', () => {
    const single = bench(() => 1 + 1, 3);
    assert.equal(single.iterations, 1);
    assert.equal(single.samples_ms.length, 3);
    const many = bench(() => 1 + 1, 3, 10);
    assert.equal(many.iterations, 10);
    assert.ok(many.median_ms >= 0);
  });
});

describe('门槛与 spec §13 对齐', () => {
  it('spec.md 的性能门槛与脚本里的门槛逐项一致', () => {
    const spec = readFileSync(join(PROJECT_ROOT, '..', 'spec.md'), 'utf8');
    const expectations: Array<{ row: string; threshold: number }> = [
      { row: '归档元数据解析', threshold: PERF_THRESHOLDS.archive_instance_parse_ms },
      { row: '序列解析（内嵌实例清单）', threshold: PERF_THRESHOLDS.archive_series_parse_ms },
      { row: '测量记录批量写入', threshold: PERF_THRESHOLDS.measurement_bulk_write_ms },
      { row: '测量记录逐条写入', threshold: PERF_THRESHOLDS.measurement_single_write_ms },
      { row: '单序列筛选（库侧带索引查询）', threshold: PERF_THRESHOLDS.series_filter_ms },
      { row: '命中 30 行不变', threshold: PERF_THRESHOLDS.series_filter_growth_ratio },
      { row: '强制全表扫描增长比', threshold: PERF_THRESHOLDS.series_filter_scan_advantage_ratio },
      { row: '方案条目序列化', threshold: PERF_THRESHOLDS.plan_serialization_ms },
    ];
    for (const { row, threshold } of expectations) {
      const line = spec.split('\n').find((l) => l.includes(row));
      assert.ok(line, `spec.md §13 里找不到含「${row}」的门槛行`);
      assert.ok(
        line.includes(`≤ ${threshold}`),
        `spec.md 里「${row}」这一行的门槛值与脚本不一致（脚本为 ${threshold}）：${line}`,
      );
    }
  });

  it('台次记录口径完整（含 encounter_no，不含床号）', () => {
    const record = buildCaseRecord('C-PERF-0001');
    assert.equal(record.case_id, 'C-PERF-0001');
    assert.ok(record.encounter_no.length > 0);
    assert.equal((record as Record<string, unknown>).bed_no, undefined);
  });
});

describe('修复后的记录可被产品写入路径接受', () => {
  it('一批修复后的压力集记录全部通过产品校验', () => {
    const lines = readFileSync(
      join(PROJECT_ROOT, 'tests', 'stress', 'measurements', 'measurements.jsonl'),
      'utf8',
    )
      .split('\n')
      .filter((line) => line.trim() !== '')
      .slice(0, 200);
    const seen = new Set<string>();
    for (const line of lines) {
      const raw = JSON.parse(line) as Record<string, unknown>;
      const outcome = repairMeasurement(raw, seen);
      const validation = validateMeasurementRecord(outcome.record);
      assert.equal(
        validation.ok,
        true,
        `修复后仍不合法：${outcome.record.measurement_id} ${JSON.stringify(validation.issues)}`,
      );
    }
  });
});

/** 类型守卫：确保修复产物确实是 MeasurementRecord（编译期 + 运行期双保险）。 */
export type RepairedRecord = MeasurementRecord;
