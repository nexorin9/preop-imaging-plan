/**
 * 四级实体绑定链与身份查对的断言（spec.md §2.1 / §5 R5 / §6）。
 *
 * 这一组测试盯的是**绑定链的判定**：
 * - 四级（台次 → 检查 → 序列 → 实例）每级状态是否落在「已绑定 / 缺失 / 歧义」三档里；
 * - 患者标识对不上时，**产出待人工指定而不是自动绑定**（禁止模糊命中）；
 * - 床号不进绑定键；缺主键时点名缺哪个字段，不拿床号补位。
 *
 * 依据指针不在这里自说自话：每条身份查对错误挂的指针都要能在
 * **人工标注**的金标准（`tests/gold/`）里逐字查到，查不到说明这条依据是编的。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { buildArchiveIndex, parseArchiveSample } from '../dicomweb/metadata.ts';
import type { RawRecord } from '../dicomweb/metadata.ts';
import {
  BINDING_LEVEL_LABELS,
  checkPatientIdentity,
  collectPatientCandidates,
  createBindingKeySet,
  looksLikeBedNumber,
  normalizePatientId,
  resolveBindingChain,
  summarizeBindingChain,
  validateIdentityKeys,
  validateSecondIdentity,
} from './binding.ts';
import { buildPlanEntries } from './planEntry.ts';
import type { CaseRecord, MeasurementRecord } from './types.ts';

const STUDY_UID = '1.2.840.113619.2.55.3.604688435.782.1750000001';
const SERIES_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001';
const SOP_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001.12';
const OTHER_SERIES_UID = '1.2.840.113619.2.55.3.604688435.782.1750010002';
const OTHER_SOP_UID = '1.2.840.113619.2.55.3.604688435.782.1750010002.18';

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
      patientId: 'P0001',
      modality: 'CT',
      seriesDescription: '左股骨颈 CT 定位',
      instances: [{ sopInstanceUid: SOP_UID, seriesInstanceUid: SERIES_UID, instanceNumber: 12 }],
    },
    {
      seriesInstanceUid: OTHER_SERIES_UID,
      studyInstanceUid: STUDY_UID,
      patientId: 'P0001',
      modality: 'MR',
      seriesDescription: '左股骨颈 MR',
      instances: [{ sopInstanceUid: OTHER_SOP_UID, seriesInstanceUid: OTHER_SERIES_UID, instanceNumber: 18 }],
    },
    {
      seriesInstanceUid: '1.2.840.113619.2.55.3.604688435.782.1750010009',
      studyInstanceUid: STUDY_UID,
      patientId: 'P0999',
      modality: 'CT',
      seriesDescription: '他人检查',
      instances: [
        { sopInstanceUid: '1.2.840.113619.2.55.3.604688435.782.1750010009.05', instanceNumber: 5 },
      ],
    },
  ],
};

function archive() {
  return buildArchiveIndex(parseArchiveSample(ARCHIVE_RAW));
}

function measurement(
  overrides: Partial<MeasurementRecord> & { measurement_id: string },
): MeasurementRecord {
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

/** 金标准里逐字出现的依据指针集合（人工标注，非本产品生成）。 */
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

test('四级绑定链：台次 → 检查 → 序列 → 实例 全通，每级状态为 bound', () => {
  const result = resolveBindingChain({
    caseRecord: CASE_RECORD,
    archive: archive(),
    reference: {
      study_instance_uid: STUDY_UID,
      series_instance_uid: SERIES_UID,
      sop_instance_uid: SOP_UID,
      frame_number: 12,
    },
  });

  assert.deepEqual(
    result.levels.map((level) => level.level),
    ['case', 'study', 'series', 'instance'],
  );
  for (const level of result.levels) {
    assert.equal(level.status, 'bound', `${level.label} 应当是已绑定：${level.detail}`);
    assert.equal(level.label, BINDING_LEVEL_LABELS[level.level]);
  }
  assert.equal(result.errors.length, 0);
  assert.equal(result.requires_manual_assignment, false);
  assert.match(summarizeBindingChain(result), /台次级 bound → 检查级 bound → 序列级 bound → 实例级 bound/);
});

test('缺一级：实例未在归档清单中找到时，实例级缺失且点名缺什么，不静默降级', () => {
  const result = resolveBindingChain({
    caseRecord: CASE_RECORD,
    archive: archive(),
    reference: {
      study_instance_uid: STUDY_UID,
      series_instance_uid: SERIES_UID,
      sop_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750099999.99',
      frame_number: 12,
    },
  });

  const instance = result.levels.find((level) => level.level === 'instance');
  assert.equal(instance?.status, 'missing');
  assert.deepEqual(instance?.missing, ['sop_instance_uid']);
  assert.match(instance?.detail ?? '', /未在归档清单中找到/);
  // 缺实例只降证据粒度，不牵连上层的绑定结论。
  assert.equal(result.levels.find((level) => level.level === 'series')?.status, 'bound');
  assert.equal(result.requires_manual_assignment, false);
});

test('缺一级：所引检查不在归档清单中时，检查级缺失', () => {
  const result = resolveBindingChain({
    caseRecord: CASE_RECORD,
    archive: archive(),
    reference: { study_instance_uid: '1.2.840.113619.2.55.3.604688435.782.9999999999' },
  });

  const study = result.levels.find((level) => level.level === 'study');
  assert.equal(study?.status, 'missing');
  assert.deepEqual(study?.missing, ['study_instance_uid']);
  assert.match(study?.detail ?? '', /未在归档清单中找到/);
});

test('PatientID 不匹配：序列级判歧义，产出候选列表，不自动绑定', () => {
  const otherSeries = '1.2.840.113619.2.55.3.604688435.782.1750010009';
  const result = resolveBindingChain({
    caseRecord: CASE_RECORD,
    archive: archive(),
    reference: { study_instance_uid: STUDY_UID, series_instance_uid: otherSeries },
  });

  const series = result.levels.find((level) => level.level === 'series');
  assert.equal(series?.status, 'ambiguous');
  assert.equal(result.requires_manual_assignment, true);
  assert.equal(result.errors[0]?.code, 'PATIENT_MISMATCH');
  // 候选必须是**本台次患者**真正拥有的序列，不含他人那一套。
  assert.deepEqual(
    result.candidates.map((candidate) => candidate.series_instance_uid),
    [SERIES_UID, OTHER_SERIES_UID],
  );
  assert.ok(!result.candidates.some((candidate) => candidate.series_instance_uid === otherSeries));
});

test('PatientID 不匹配：方案条目落「待人工指定」，测值不落盘，且不进已绑定状态', () => {
  const otherSeries = '1.2.840.113619.2.55.3.604688435.782.1750010009';
  const outcome = buildPlanEntries(
    CASE_RECORD,
    [measurement({ measurement_id: 'M001', reference_series_uid: otherSeries, sop_instance_uid: undefined })],
    archive(),
  );

  const entry = outcome.entries[0];
  assert.equal(entry?.granularity, 'unbound');
  assert.equal(entry?.value, null, '身份查对不通过时测值不得落盘');
  assert.match(entry?.note ?? '', /待人工指定/);
  assert.equal(outcome.warnings[0]?.code, 'PATIENT_MISMATCH');
  assert.equal(outcome.manual_assignments.length, 1);
  assert.equal(outcome.manual_assignments[0]?.measurement_id, 'M001');
  assert.equal(outcome.manual_assignments[0]?.actual_patient_id, 'P0999');
  // 引用三元组要清空：不能把他人的影像 UID 留在本台次方案卡上。
  assert.equal(entry?.series_instance_uid, '');
  assert.equal(entry?.sop_instance_uid, '');
  assert.equal(entry?.study_instance_uid, '');
  assert.equal(entry?.frame_number, null);
  // 实际引用的那条序列记在待人工指定记录里，供人工指定时定位。
  assert.equal(outcome.manual_assignments[0]?.series_instance_uid, otherSeries);
  assert.deepEqual(
    outcome.manual_assignments[0]?.candidates.map((candidate) => candidate.series_instance_uid),
    [SERIES_UID, OTHER_SERIES_UID],
  );
  // 条目上挂 R1（绑定不成立）；身份查对依据（查对制度第 2 条）挂在待人工指定记录上。
  assert.deepEqual(
    entry?.basis_refs.map((ref) => ref.rule_id),
    ['R1'],
  );
  assert.equal(entry?.basis_refs[0]?.verdict, 'rejected');
  const assignmentBasis = outcome.manual_assignments[0]?.basis ?? [];
  assert.equal(assignmentBasis.length, 1);
  assert.equal(assignmentBasis[0]?.basis_clause, '十、查对制度第 2 条');
  for (const basis of assignmentBasis) {
    assert.ok(
      goldPointers().has(basis.pointer),
      `依据指针在人工标注金标准里查不到：${basis.pointer}`,
    );
  }
});

test('PatientID 精确匹配：同一患者的多条序列不做模糊挑选，引用明确时正常绑定', () => {
  const check = checkPatientIdentity(CASE_RECORD, archive(), SERIES_UID);
  assert.equal(check.status, 'matched');
  assert.equal(check.actual_patient_id, 'P0001');
  assert.equal(check.error, undefined);
});

test('PatientID 前缀相似不算同一个人（P0112 与 P0112-OLD）', () => {
  const check = checkPatientIdentity(
    { ...CASE_RECORD, patient_id: 'P0112', encounter_no: 'ZY0112' },
    archive(),
    '1.2.840.113619.2.55.3.604688435.782.1750010009',
  );
  assert.equal(check.status, 'mismatch');
  assert.equal(check.actual_patient_id, 'P0999');
  assert.equal(normalizePatientId(' p0112 '), 'P0112');
});

test('归档未提供 PatientID 时判「无法核验」，不误判串台', () => {
  const raw: RawRecord = {
    series: [
      {
        seriesInstanceUid: SERIES_UID,
        studyInstanceUid: STUDY_UID,
        instances: [{ sopInstanceUid: SOP_UID, seriesInstanceUid: SERIES_UID, instanceNumber: 12 }],
      },
    ],
  };
  const index = buildArchiveIndex(parseArchiveSample(raw));
  const check = checkPatientIdentity(CASE_RECORD, index, SERIES_UID);
  assert.equal(check.status, 'unverified');
  assert.equal(check.actual_patient_id, null);
});

test('床号不作绑定键：键集合含床号字段即拒绝，并挂 R5 依据指针', () => {
  const outcome = createBindingKeySet({
    case_id: 'TK20261124001',
    encounter_no: 'ZY20261124001',
    patient_id: 'P0001',
    bed_no: '12床',
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.error?.code, 'BED_NO_AS_IDENTITY');
  assert.match(outcome.error?.message ?? '', /床号不作绑定键/);
  for (const basis of outcome.error?.basis ?? []) {
    assert.equal(basis.basis_clause, '十、查对制度第 2 条');
    assert.ok(
      goldPointers().has(basis.pointer),
      `依据指针在人工标注金标准里查不到：${basis.pointer}`,
    );
  }
});

test('住院号与患者标识都为空、只剩床号：报绑定键不成立并点名缺哪个字段，不拿床号补位', () => {
  const outcome = createBindingKeySet({
    case_id: 'TK20261124001',
    encounter_no: '',
    patient_id: '',
    bed_no: '12床',
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.error?.code, 'BINDING_KEY_INVALID');
  assert.deepEqual(outcome.missing_fields, ['encounter_no', 'patient_id']);
  assert.match(outcome.error?.message ?? '', /不得补位/);
});

test('身份键集合合法时构造成功，白名单只有三个字段', () => {
  const outcome = createBindingKeySet({
    case_id: 'TK20261124001',
    encounter_no: 'ZY20261124001',
    patient_id: 'P0001',
    patient_name: '示例患者',
    ward: '骨一科',
  });

  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.keySet?.keys, ['case_id', 'encounter_no', 'patient_id']);
  assert.equal(outcome.keySet?.encounter_no, 'ZY20261124001');
});

test('确认动作缺第二种身份标识时报 SECOND_IDENTITY_MISSING', () => {
  const error = validateSecondIdentity(null);
  assert.equal(error?.code, 'SECOND_IDENTITY_MISSING');
  assert.deepEqual(error?.missing_fields, ['second_identity']);
});

test('确认动作带床号作第二种身份标识时报 BED_NO_AS_IDENTITY', () => {
  const error = validateSecondIdentity('12床');
  assert.equal(error?.code, 'BED_NO_AS_IDENTITY');
  assert.equal(looksLikeBedNumber('12-3床'), true);
  assert.equal(looksLikeBedNumber('ZY0129'), false);
});

test('身份键校验：缺主键时先报绑定键不成立，不再报床号', () => {
  const validation = validateIdentityKeys({ encounter_no: '', patient_id: '', bed_no: '12床' });
  assert.equal(validation.ok, false);
  assert.equal(validation.errors.length, 1);
  assert.equal(validation.errors[0]?.code, 'BINDING_KEY_INVALID');
  assert.deepEqual(validation.missing_fields, ['encounter_no', 'patient_id']);
});

test('候选列表只收该患者在归档里真实拥有的序列', () => {
  const candidates = collectPatientCandidates(archive(), 'P0001');
  assert.deepEqual(
    candidates.map((candidate) => candidate.series_instance_uid),
    [SERIES_UID, OTHER_SERIES_UID],
  );
  assert.equal(candidates[0]?.patient_id, 'P0001');
});

test('院内按前缀发 PatientID 时，按该约定解析出来的标识算同一个人，不误判串台', () => {
  // 本院约定：归档 PatientID = "PE" + 住院号（归一后）。
  const caseRecord: CaseRecord = { ...CASE_RECORD, encounter_no: 'ZY20261124001', patient_id: 'P0001' };
  const raw: RawRecord = {
    series: [
      {
        seriesInstanceUid: SERIES_UID,
        studyInstanceUid: STUDY_UID,
        patientId: 'PEZY20261124001',
        instances: [{ sopInstanceUid: SOP_UID, seriesInstanceUid: SERIES_UID, instanceNumber: 12 }],
      },
    ],
  };
  const index = buildArchiveIndex(parseArchiveSample(raw));

  // 不带院内约定时：归档 PatientID 与台次两个锚点都不匹配 → 判串台。
  assert.equal(checkPatientIdentity(caseRecord, index, SERIES_UID).status, 'mismatch');
  // 带上院内约定（前缀 PE）：解析出的 PEZY20261124001 命中 → 判同一个人。
  const matched = checkPatientIdentity(caseRecord, index, SERIES_UID, { prefix: 'PE' });
  assert.equal(matched.status, 'matched');
  assert.equal(matched.actual_patient_id, 'PEZY20261124001');
  assert.deepEqual(matched.candidates.map((candidate) => candidate.series_instance_uid), [SERIES_UID]);
});

test('住院号映射到归档 PatientID 的对照表同样算同一个人', () => {
  const caseRecord: CaseRecord = { ...CASE_RECORD, encounter_no: 'ZY20261124001', patient_id: 'P0001' };
  const raw: RawRecord = {
    series: [
      {
        seriesInstanceUid: SERIES_UID,
        studyInstanceUid: STUDY_UID,
        patientId: 'ARCH-9911',
        instances: [{ sopInstanceUid: SOP_UID, seriesInstanceUid: SERIES_UID, instanceNumber: 12 }],
      },
    ],
  };
  const index = buildArchiveIndex(parseArchiveSample(raw));
  const matched = checkPatientIdentity(caseRecord, index, SERIES_UID, {
    mapping: { 'ZY20261124001': 'ARCH-9911' },
  });
  assert.equal(matched.status, 'matched');
  assert.equal(matched.actual_patient_id, 'ARCH-9911');
});
