/**
 * 方案条目序列化的字段级契约（spec.md §2.4）。
 *
 * 这一组测试盯的是**一条方案条目落到盘上之后长什么样**：
 * 字段不多不少、值逐字段相等、依据指针挂在条目上、几何快照能复现测量方式。
 *
 * 断言用 `deepEqual` 逐字段比，而不是挑几个字段看——挑字段比会漏掉「多了一个
 * 没定义过的字段」这类问题，而多出来的字段正是让 Excel/PPT 记不住的那部分。
 *
 * 依据指针不在这里自说自话：每条条目挂的指针都要能在**人工标注**的金标准
 * （`tests/gold/`）里逐字查到，查不到说明这条依据是编的。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { buildArchiveIndex, parseArchiveSample } from '../dicomweb/metadata.ts';
import type { RawRecord } from '../dicomweb/metadata.ts';
import { buildPlanEntries, geometrySummary, toCsv } from './planEntry.ts';
import { currentRuleSetVersionLabel } from '../rules/version.ts';
import type { CaseRecord, MeasurementRecord, PlanEntry } from './types.ts';

const STUDY_UID = '1.2.840.113619.2.55.3.604688435.782.1750000001';
const SERIES_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001';
const SOP_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001.12';

const R1_BASIS = {
  basis_file: 'domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html',
  basis_doc_number: '国卫医发〔2018〕8号',
  basis_clause: '十五、病历管理制度第 4 条',
  basis_text: '医疗机构应当保障病历资料安全，病历内容记录与修改信息可追溯。',
  pointer:
    'domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html · 国卫医发〔2018〕8号 · 十五、病历管理制度第 4 条',
};

const CASE_RECORD: CaseRecord = {
  case_id: 'TK20261124001',
  encounter_no: 'ZY20261124001',
  patient_id: 'P0001',
  dept_code: 'GK',
  operation_level: 'IV',
  body_part: 'L_FEMUR_NECK',
  scheduled_at: '2026-11-25T08:30:00+08:00',
  surgeon_code: 'D0017',
  surgeon_name: '示例术者',
  status: 'scheduled',
};

const ARCHIVE_RAW: RawRecord = {
  series: [
    {
      seriesInstanceUid: SERIES_UID,
      studyInstanceUid: STUDY_UID,
      instances: [{ sopInstanceUid: SOP_UID, seriesInstanceUid: SERIES_UID, instanceNumber: 12 }],
    },
  ],
};

function measurement(overrides: Partial<MeasurementRecord> & { measurement_id: string }): MeasurementRecord {
  return {
    tool_name: 'length',
    points: [
      { x: 120.5, y: 240.25 },
      { x: 208.5, y: 240.25 },
    ],
    unit: 'mm',
    study_instance_uid: STUDY_UID,
    reference_series_uid: SERIES_UID,
    sop_instance_uid: SOP_UID,
    frame_number: 12,
    created_by: 'D0017',
    created_at: '2026-11-24T09:12:00+08:00',
    revision: 1,
    ...overrides,
  };
}

function build(measurements: MeasurementRecord[]) {
  const archive = buildArchiveIndex(parseArchiveSample(ARCHIVE_RAW));
  return buildPlanEntries(CASE_RECORD, measurements, archive);
}

function goldPointers(): Set<string> {
  const pointers = new Set<string>();
  for (const file of ['cases-positive.jsonl', 'cases-negative.jsonl']) {
    const raw = readFileSync(new URL(`../../../tests/gold/${file}`, import.meta.url), 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      const parsed = JSON.parse(trimmed) as { expected_basis?: string };
      if (parsed.expected_basis) pointers.add(parsed.expected_basis);
    }
  }
  return pointers;
}

test('实例级条目：逐字段等于期望结构（引用三元组 + 几何快照 + 依据指针）', () => {
  const outcome = build([measurement({ measurement_id: 'M001' })]);
  assert.equal(outcome.entries.length, 1);
  assert.deepEqual(outcome.entries[0], {
    param_name: '长度',
    value: 88,
    unit: 'mm',
    tool_name: 'length',
    study_instance_uid: STUDY_UID,
    series_instance_uid: SERIES_UID,
    sop_instance_uid: SOP_UID,
    frame_number: 12,
    granularity: 'instance',
    note: '',
    measurement_id: 'M001',
    revision: 1,
    geometry: { length: 88 },
    basis_refs: [
      {
        rule_id: 'R1',
        title: '方案条目必须绑定到具体影像序列或实例',
        operator:
          'reference_series_uid ∪ sop_instance_uid 必填其一；UID 经 QIDO-RS 存在性校验；缺 → 拒判并入待补清单',
        decidability: '可判定',
        empirical: false,
        verdict: 'satisfied',
        detail: `已绑定到实例 ${SOP_UID}（序列 ${SERIES_UID} · 层 12），可点回归档`,
        basis: [R1_BASIS],
      },
    ],
    // 判据版本：这一版条目是按哪一版规则判出来的（内审调阅要能回答）。
    rule_set_version: currentRuleSetVersionLabel(),
  });
});

test('序列级条目：缺层号时引用不再声称定位到某一层，粒度标 series，依据判定为 degraded', () => {
  const outcome = build([measurement({ measurement_id: 'M004', frame_number: undefined })]);
  assert.equal(outcome.entries.length, 1);
  const entry = outcome.entries[0] as PlanEntry;

  assert.equal(entry.granularity, 'series');
  assert.equal(entry.frame_number, null, '序列级条目不得带层号');
  assert.equal(entry.note, '缺层号，证据粒度降为序列级（所引实例已知，层号待补）');
  assert.equal(entry.basis_refs.length, 1);
  assert.equal(entry.basis_refs[0]?.rule_id, 'R1');
  assert.equal(entry.basis_refs[0]?.verdict, 'degraded');
  assert.equal(
    entry.basis_refs[0]?.detail,
    `已绑定到序列 ${SERIES_UID}，但未定位到具体层：缺层号，证据粒度降为序列级（所引实例已知，层号待补）`,
  );
  assert.deepEqual(entry.basis_refs[0]?.basis, [R1_BASIS]);
});

test('带依据的条目：待补条目挂上 R1 拒判依据，指针能在人工标注金标准里逐字查到', () => {
  const outcome = build([
    measurement({
      measurement_id: 'M005',
      reference_series_uid: undefined,
      sop_instance_uid: undefined,
    }),
  ]);
  const entry = outcome.entries[0] as PlanEntry;

  assert.equal(entry.granularity, 'unbound');
  assert.equal(entry.value, null);
  assert.equal(entry.basis_refs.length, 1);
  assert.equal(entry.basis_refs[0]?.rule_id, 'R1');
  assert.equal(entry.basis_refs[0]?.verdict, 'rejected');
  assert.match(entry.basis_refs[0]?.detail ?? '', /^未绑定到具体影像序列或实例：/);
  assert.deepEqual(entry.basis_refs[0]?.basis, [R1_BASIS]);

  const pointers = goldPointers();
  for (const basis of entry.basis_refs[0]?.basis ?? []) {
    assert.ok(pointers.has(basis.pointer), `依据指针在人工标注金标准里查不到：${basis.pointer}`);
  }
});

test('单位口径冲突条目：同时挂 R1 与 U1 两条依据，测值不落盘也不静默换算', () => {
  const outcome = build([
    measurement({ measurement_id: 'M001', unit: 'mm' }),
    measurement({ measurement_id: 'M006', unit: 'cm' }),
  ]);
  const conflicted = outcome.entries.find((item) => item.measurement_id === 'M006') as PlanEntry;

  assert.equal(conflicted.value, null);
  assert.deepEqual(
    conflicted.basis_refs.map((ref) => ref.rule_id),
    ['R1', 'U1'],
  );
  assert.equal(conflicted.basis_refs[1]?.verdict, 'rejected');
  assert.match(conflicted.basis_refs[1]?.detail ?? '', /单位口径冲突/);
  assert.equal(
    conflicted.basis_refs[1]?.basis[0]?.pointer,
    '工程不变量 · spec.md §2.3（单位口径冲突显式失败·经验推断）',
  );

  const pointers = goldPointers();
  for (const ref of conflicted.basis_refs) {
    for (const basis of ref.basis) {
      assert.ok(pointers.has(basis.pointer), `依据指针在人工标注金标准里查不到：${basis.pointer}`);
    }
  }
});

test('ROI 拆成长短径两条条目时，两条带同一份几何快照（方案卡能复现测量方式）', () => {
  const outcome = build([
    measurement({
      measurement_id: 'M007',
      tool_name: 'elliptical_roi',
      points: [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 100, y: 60 },
        { x: 0, y: 60 },
      ],
    }),
  ]);
  assert.equal(outcome.entries.length, 2);
  const [long, short] = outcome.entries;
  assert.equal(long?.param_name, 'ROI长径');
  assert.equal(long?.value, 100);
  assert.equal(short?.param_name, 'ROI短径');
  assert.equal(short?.value, 60);
  assert.deepEqual(long?.geometry, { longest_diameter: 100, shortest_diameter: 60 });
  assert.deepEqual(short?.geometry, long?.geometry);
  assert.equal(geometrySummary(long?.geometry ?? {}, 'mm'), '长径 100mm · 短径 60mm');
});

test('层号与所引实例号不一致：按归档侧层号落盘并告警，挂 E6 依据（不得静默取其一）', () => {
  const outcome = build([measurement({ measurement_id: 'M009', frame_number: 17 })]);
  const entry = outcome.entries[0] as PlanEntry;

  assert.equal(entry.frame_number, 12, '层号应当按所引实例的层号落盘');
  assert.equal(entry.granularity, 'instance');
  assert.equal(outcome.warnings.length, 1);
  assert.equal(outcome.warnings[0]?.code, 'FRAME_MISMATCH');
  assert.match(outcome.warnings[0]?.message ?? '', /层号 17 与所引实例的层号 12 不一致/);

  assert.deepEqual(
    entry.basis_refs.map((ref) => ref.rule_id),
    ['R1', 'E6'],
  );
  assert.equal(entry.basis_refs[1]?.verdict, 'degraded');
  assert.equal(
    entry.basis_refs[1]?.basis[0]?.pointer,
    '工程不变量 · spec.md §2.3 层号与实例号交叉校验（经验推断）',
  );
});

test('CSV 追加引用三元组、依据指针与几何列，既有列序不动', () => {
  const outcome = build([measurement({ measurement_id: 'M001' })]);
  const csv = toCsv(outcome.entries);
  const lines = csv.trim().split('\n');
  const header = lines[0] ?? '';

  assert.match(header, /^param_name,value,unit,tool_name,series_instance_uid,sop_instance_uid,frame_number,granularity/);
  assert.ok(header.includes('study_instance_uid'), 'CSV 应当带 study_instance_uid');
  assert.ok(header.includes('basis_rule_ids'), 'CSV 应当带依据规则号列');
  assert.ok(header.includes('basis_pointer'), 'CSV 应当带依据指针列');
  assert.ok(header.includes('geometry'), 'CSV 应当带几何快照列');

  const row = lines[1] ?? '';
  assert.ok(row.includes(STUDY_UID), 'CSV 行应当带 study_instance_uid');
  assert.ok(row.includes('R1'), 'CSV 行应当带依据规则号');
  assert.ok(row.includes('十五、病历管理制度第 4 条'), 'CSV 行应当带条款指针');
  assert.ok(row.includes('长 88mm'), 'CSV 行应当带几何摘要');
});
