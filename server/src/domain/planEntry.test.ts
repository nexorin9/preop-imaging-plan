import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildArchiveIndex, parseArchiveSample } from '../dicomweb/metadata.ts';
import type { RawRecord } from '../dicomweb/metadata.ts';
import { buildPlanEntries, planIdempotencyKey, toCsv } from './planEntry.ts';
import type { CaseRecord, MeasurementRecord } from './types.ts';

const SERIES_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001';
const SOP_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001.12';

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
      studyInstanceUid: '1.2.840.113619.2.55.3.604688435.782.1750000001',
      instances: [{ sopInstanceUid: SOP_UID, seriesInstanceUid: SERIES_UID, instanceNumber: 12 }],
    },
    {
      patientId: 'P0001',
      instances: [{ sopInstanceUid: '1.2.840.113619.2.55.3.604688435.782.1750010003.05', instanceNumber: 5 }],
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
    study_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750000001',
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

test('绑定完整的测量产出实例级条目，带序列 UID 与层号', () => {
  const outcome = build([measurement({ measurement_id: 'M001' })]);
  const entry = outcome.entries[0];
  assert.equal(entry?.granularity, 'instance');
  assert.equal(entry?.value, 88);
  assert.equal(entry?.series_instance_uid, SERIES_UID);
  assert.equal(entry?.sop_instance_uid, SOP_UID);
  assert.equal(entry?.frame_number, 12);
  assert.equal(outcome.warnings.length, 0);
});

test('缺层号的测量降为序列级，不假装更精确', () => {
  const outcome = build([measurement({ measurement_id: 'M004', frame_number: undefined })]);
  const entry = outcome.entries[0];
  assert.equal(entry?.granularity, 'series');
  assert.equal(entry?.frame_number, null);
  assert.equal(entry?.sop_instance_uid, SOP_UID);
  assert.match(entry?.note ?? '', /缺层号/);
});

test('所引序列不可调起时条目落待补并写清缺什么', () => {
  const outcome = build([
    measurement({
      measurement_id: 'M005',
      reference_series_uid: '1.2.840.113619.2.55.3.604688435.782.1750010003',
      sop_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750010003.05',
    }),
  ]);
  const entry = outcome.entries[0];
  assert.equal(entry?.granularity, 'unbound');
  assert.equal(entry?.value, null);
  assert.match(entry?.note ?? '', /SeriesInstanceUID/);
  assert.equal(outcome.warnings[0]?.code, 'BINDING_UNRESOLVED');
});

test('单位口径冲突的测量不静默换算，落待补', () => {
  const outcome = build([
    measurement({ measurement_id: 'M001', unit: 'mm' }),
    measurement({ measurement_id: 'M006', unit: 'cm' }),
  ]);
  const conflicted = outcome.entries.find((e) => e.measurement_id === 'M006');
  assert.equal(conflicted?.granularity, 'unbound');
  assert.equal(conflicted?.value, null);
  assert.match(conflicted?.note ?? '', /单位口径冲突/);
  assert.equal(outcome.warnings[0]?.code, 'UNIT_CONFLICT');
});

test('非法台次状态值产生告警，条目本身不被篡改', () => {
  const archive = buildArchiveIndex(parseArchiveSample(ARCHIVE_RAW));
  const outcome = buildPlanEntries({ ...CASE_RECORD, status: 'SCHEDULED' }, [measurement({ measurement_id: 'M001' })], archive);
  assert.equal(outcome.warnings[0]?.code, 'CASE_STATUS_INVALID');
  assert.equal(outcome.entries[0]?.granularity, 'instance');
});

test('CSV 含约定的列序与证据粒度文案', () => {
  const outcome = build([measurement({ measurement_id: 'M001' })]);
  const csv = toCsv(outcome.entries);
  const lines = csv.trim().split('\n');
  assert.match(lines[0] ?? '', /^param_name,value,unit,tool_name,series_instance_uid,sop_instance_uid,frame_number,granularity/);
  assert.match(lines[1] ?? '', /实例级/);
});

test('幂等键为 plan/{case_id}/{plan_version}', () => {
  assert.equal(planIdempotencyKey('TK20261124001', 1), 'plan/TK20261124001/1');
});
