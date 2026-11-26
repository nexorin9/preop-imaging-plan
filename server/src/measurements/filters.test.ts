/**
 * 测量筛选语义的单测。
 *
 * 覆盖任务要求的五组：五个基础算子各一条、三种组合器边界各一条、排序稳定性一条、
 * 只读纪律一条，外加台次筛选、空白筛选键与摊平适配。
 *
 * 断言口径：
 * - 组合器边界写死：空谓词时 or→空 / and→全量 / none→全量；非空时 none 恒为 or 的补集；
 * - 空白筛选键不匹配任何条目（含「没绑定序列」的残缺条目）；
 * - 排序按层号 → 创建时间 → 测量标识，入参顺序打乱后输出顺序不变；
 * - 所有算子只读：冻结入参后调用不报错，且入参内容与顺序不变。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { MeasurementRecord, ToolName } from '../domain/types.ts';
import {
  andOf,
  byCase,
  bySeriesUID,
  byStudyUID,
  byTool,
  filterAnd,
  filterByCase,
  filterByStudyUID,
  filterMeasurementsBySeriesUID,
  filterNone,
  filterOr,
  filterTool,
  noneOf,
  orOf,
  sortMeasurements,
  storedToFilterable,
  toFilterable,
} from './filters.ts';
import type { FilterableMeasurement } from './filters.ts';

/** 六条样例：两个台次、三个序列、四个工具、一条序列级（缺层号）、一条残缺（缺序列引用）。 */
function fixture(): FilterableMeasurement[] {
  return [
    {
      measurement_id: 'M001',
      case_id: 'C2026112401',
      tool_name: 'length',
      study_instance_uid: '1.2.840.113619.2.55.3.1',
      reference_series_uid: '1.2.840.113619.2.55.3.1.7',
      sop_instance_uid: '1.2.840.113619.2.55.3.1.7.22',
      frame_number: 18,
      created_at: '2026-11-24T09:12:00+08:00',
      revision: 1,
    },
    {
      measurement_id: 'M002',
      case_id: 'C2026112401',
      tool_name: 'length',
      study_instance_uid: '1.2.840.113619.2.55.3.1',
      reference_series_uid: '1.2.840.113619.2.55.3.1.7',
      sop_instance_uid: '1.2.840.113619.2.55.3.1.7.23',
      frame_number: 12,
      created_at: '2026-11-24T09:20:00+08:00',
      revision: 1,
    },
    {
      measurement_id: 'M003',
      case_id: 'C2026112401',
      tool_name: 'bidirectional',
      study_instance_uid: '1.2.840.113619.2.55.3.1',
      reference_series_uid: '1.2.840.113619.2.55.3.1.9',
      sop_instance_uid: '1.2.840.113619.2.55.3.1.9.3',
      frame_number: 5,
      created_at: '2026-11-24T09:30:00+08:00',
      revision: 1,
    },
    {
      measurement_id: 'M004',
      case_id: 'C2026112401',
      tool_name: 'elliptical_roi',
      study_instance_uid: '1.2.840.113619.2.55.3.1',
      reference_series_uid: '1.2.840.113619.2.55.3.1.9',
      sop_instance_uid: null,
      frame_number: null,
      created_at: '2026-11-24T09:40:00+08:00',
      revision: 1,
    },
    {
      measurement_id: 'M005',
      case_id: 'C2026112402',
      tool_name: 'arrow',
      study_instance_uid: '1.2.840.113619.2.55.3.2',
      reference_series_uid: '1.2.840.113619.2.55.3.2.7',
      sop_instance_uid: '1.2.840.113619.2.55.3.2.7.7',
      frame_number: 3,
      created_at: '2026-11-24T09:50:00+08:00',
      revision: 1,
    },
    {
      measurement_id: 'M006',
      case_id: 'C2026112402',
      tool_name: 'length',
      study_instance_uid: '1.2.840.113619.2.55.3.2',
      reference_series_uid: '1.2.840.113619.2.55.3.2.5',
      sop_instance_uid: '1.2.840.113619.2.55.3.2.5.1',
      frame_number: null,
      created_at: '2026-11-24T10:00:00+08:00',
      revision: 1,
    },
  ];
}

function ids(list: readonly FilterableMeasurement[]): string[] {
  return list.map((m) => m.measurement_id);
}

test('基础算子一：按序列 UID 筛选，序列级条目同样命中所属序列', () => {
  const result = filterMeasurementsBySeriesUID(fixture(), '1.2.840.113619.2.55.3.1.7');
  assert.deepEqual(ids(result), ['M002', 'M001'], '同一序列两条，按层号升序');

  const seriesLevel = filterMeasurementsBySeriesUID(fixture(), '1.2.840.113619.2.55.3.1.9');
  assert.deepEqual(ids(seriesLevel), ['M003', 'M004'], '序列级条目（缺层号）仍挂在所属序列下');
});

test('基础算子二：按检查 UID 筛选', () => {
  const result = filterByStudyUID(fixture(), '1.2.840.113619.2.55.3.2');
  assert.deepEqual(ids(result), ['M005', 'M006']);
  assert.equal(filterByStudyUID(fixture(), '9.9.9.9').length, 0);
});

test('基础算子三：按测量工具筛选', () => {
  const result = filterTool(fixture(), 'length');
  assert.deepEqual(ids(result), ['M002', 'M001', 'M006'], '按层号排序，缺层号的 M006 在后');
  assert.deepEqual(ids(filterTool(fixture(), 'arrow')), ['M005']);
});

test('基础算子四：组合筛选 or（任一命中）', () => {
  const result = filterOr(fixture(), [bySeriesUID('1.2.840.113619.2.55.3.1.7'), byTool('bidirectional')]);
  assert.deepEqual(ids(result), ['M003', 'M002', 'M001']);
});

test('基础算子五：组合筛选 none（一条都不命中）', () => {
  const result = filterNone(fixture(), [byCase('C2026112401')]);
  assert.deepEqual(ids(result), ['M005', 'M006']);
});

test('按台次筛选：取该台次的全部条目，方案卡 / 导出 / 审计共用同一口径', () => {
  const result = filterByCase(fixture(), 'C2026112401');
  assert.deepEqual(ids(result), ['M003', 'M002', 'M001', 'M004']);
  assert.equal(filterByCase(fixture(), 'C9999999999').length, 0);
});

test('组合器边界一：空集合——空谓词时 or 空 / and 全量 / none 全量，空入参集一律空', () => {
  const records = fixture();

  const all = ids(sortMeasurements(records));
  assert.deepEqual(ids(filterOr(records, [])), [], '空谓词的 or 无从命中，结果为空');
  assert.deepEqual(ids(filterAnd(records, [])), all, '空谓词的 and 恒真，结果为全量');
  assert.deepEqual(ids(filterNone(records, [])), all, '空谓词时没有一条命中 none，结果为全量');

  assert.deepEqual(filterOr([], [byTool('length')]), []);
  assert.deepEqual(filterAnd([], [byTool('length')]), []);
  assert.deepEqual(filterNone([], [byTool('length')]), []);
});

test('组合器边界二：互斥条件——无交集时 and 为空、or 为并集', () => {
  const records = fixture();
  const seriesOfCaseOne = bySeriesUID('1.2.840.113619.2.55.3.1.7');
  const otherCase = byCase('C2026112402');

  assert.deepEqual(ids(filterAnd(records, [seriesOfCaseOne, otherCase])), [], '两个条件互斥，交集为空');
  assert.deepEqual(
    ids(filterOr(records, [seriesOfCaseOne, otherCase])),
    ['M005', 'M002', 'M001', 'M006'],
    'or 取并集（M001/M002 命中序列，M005/M006 命中另一台次）',
  );
});

test('组合器边界三：全不命中——单个谓词落空时 or/and 皆空、none 为全量', () => {
  const records = fixture();
  const noMatch = bySeriesUID('9.9.9.9');

  assert.deepEqual(filterOr(records, [noMatch]), []);
  assert.deepEqual(filterAnd(records, [noMatch]), []);
  assert.equal(filterNone(records, [noMatch]).length, records.length);
});

test('组合器不变量：非空谓词时 none 恒为 or 的补集', () => {
  const records = fixture();
  const predicates = [bySeriesUID('1.2.840.113619.2.55.3.1.7'), byTool('length')];

  const or = new Set(ids(filterOr(records, predicates)));
  const none = new Set(ids(filterNone(records, predicates)));

  assert.equal(or.size + none.size, records.length, 'or 与 none 不重不漏');
  for (const id of or) {
    assert.ok(!none.has(id), `${id} 不应同时出现在 or 与 none 中`);
  }
});

test('空白筛选键不匹配任何条目，残缺条目也不被误配', () => {
  const records = fixture();
  const orphan: FilterableMeasurement = {
    measurement_id: 'M007',
    case_id: 'C2026112401',
    tool_name: 'length',
    study_instance_uid: null,
    reference_series_uid: null,
    sop_instance_uid: null,
    frame_number: null,
    created_at: '2026-11-24T10:05:00+08:00',
    revision: 1,
  };
  const withOrphan = [...records, orphan];

  assert.deepEqual(filterMeasurementsBySeriesUID(withOrphan, ''), []);
  assert.deepEqual(filterMeasurementsBySeriesUID(withOrphan, '   '), []);
  assert.deepEqual(filterByCase(withOrphan, ''), []);
  assert.deepEqual(
    ids(filterMeasurementsBySeriesUID(withOrphan, '1.2.840.113619.2.55.3.1.7')),
    ['M002', 'M001'],
    '缺序列引用的条目不落到任何序列下',
  );
});

test('排序稳定性：按层号 → 创建时间 → 测量标识，入参顺序打乱后输出不变', () => {
  const records = fixture();
  const expected = ['M005', 'M003', 'M002', 'M001', 'M004', 'M006'];

  assert.deepEqual(ids(sortMeasurements(records)), expected, '缺层号的条目排在最后');

  const shuffled = [...records].reverse();
  assert.deepEqual(ids(sortMeasurements(shuffled)), expected, '入参顺序不影响结果顺序');

  const sameFrame = filterMeasurementsBySeriesUID(records, '1.2.840.113619.2.55.3.1.7');
  const sameFrameShuffled = filterMeasurementsBySeriesUID([...records].reverse(), '1.2.840.113619.2.55.3.1.7');
  assert.deepEqual(ids(sameFrame), ids(sameFrameShuffled), '同层号条目按创建时间稳定排序');
});

test('只读纪律：所有算子不改动入参数组与其中的对象', () => {
  const records = fixture();
  const snapshot = JSON.stringify(records);
  const order = ids(records);

  const frozen = Object.freeze(
    records.map((r) => Object.freeze({ ...r })),
  ) as FilterableMeasurement[];

  // 冻结后再跑一遍全部算子：若有任何一处写回入参，这里会抛错或污染快照。
  filterMeasurementsBySeriesUID(frozen, '1.2.840.113619.2.55.3.1.7');
  filterByStudyUID(frozen, '1.2.840.113619.2.55.3.1');
  filterTool(frozen, 'length');
  filterByCase(frozen, 'C2026112401');
  filterOr(frozen, [byTool('length'), byTool('arrow')]);
  filterAnd(frozen, [byCase('C2026112401'), byTool('length')]);
  filterNone(frozen, [byCase('C2026112401')]);
  sortMeasurements(frozen);

  assert.equal(JSON.stringify(records), snapshot, '入参内容未被改动');
  assert.deepEqual(ids(records), order, '入参顺序未被改动');
});

test('摊平适配：测量记录与 store 落库条目都能转成筛选视图', () => {
  const record = {
    measurement_id: 'M100',
    tool_name: 'length' as ToolName,
    points: [
      { x: 0, y: 0 },
      { x: 88, y: 0 },
    ],
    unit: 'mm',
    length: 88,
    study_instance_uid: '1.2.840.113619.2.55.3.1',
    reference_series_uid: '1.2.840.113619.2.55.3.1.7',
    sop_instance_uid: '1.2.840.113619.2.55.3.1.7.22',
    frame_number: 18,
    created_by: 'D0017',
    created_at: '2026-11-24T09:12:00+08:00',
    revision: 1,
  } as MeasurementRecord;

  const plain = toFilterable(record, 'C2026112401');
  assert.equal(plain.case_id, 'C2026112401');
  assert.equal(plain.frame_number, 18);
  assert.equal(plain.reference_series_uid, '1.2.840.113619.2.55.3.1.7');

  const stored = storedToFilterable({ case_id: 'C2026112401', record });
  assert.deepEqual(stored, plain, '两种入口摊平后逐字段相等');
  assert.deepEqual(ids(filterByCase([stored], 'C2026112401')), ['M100']);
});

test('谓词组合器可直接组合：orOf / andOf / noneOf 与集合级算子口径一致', () => {
  const records = fixture();
  const predicates = [bySeriesUID('1.2.840.113619.2.55.3.1.7'), byTool('length')];

  const manualOr = sortMeasurements(records.filter(orOf(...predicates)));
  assert.deepEqual(ids(manualOr), ids(filterOr(records, predicates)));

  const manualAnd = sortMeasurements(records.filter(andOf(...predicates)));
  assert.deepEqual(ids(manualAnd), ids(filterAnd(records, predicates)));

  const manualNone = sortMeasurements(records.filter(noneOf(...predicates)));
  assert.deepEqual(ids(manualNone), ids(filterNone(records, predicates)));

  assert.equal(byStudyUID('')(records[0]), false, '空白谓词恒不命中');
  assert.equal(byTool('unknown' as ToolName)(records[0]), false, '非法工具恒不命中');
});
