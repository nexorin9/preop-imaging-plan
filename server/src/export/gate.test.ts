/**
 * 导出闸门（R7）的单测。
 *
 * 这一组测试盯三件事：
 *
 * 1. **三处导出面共用同一张字段登记表**：方案卡导出、测量 CSV、审计导出
 *    各自写出的列，都必须**等于**闸门放行的列。谁也不许自己拼字段列表。
 * 2. **默认脱敏**：不带授权时，可识别明细字段（姓名 / 住院号）
 *    一律不出现——不是出现成空串，是根本不进产物。
 * 3. **勾选含明细要留审计**：授权台账落行的同时写一行审计；
 *    审计写不进去，整次勾选不成立（宁可让术者重新勾一次）。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/utils/index.ts`
 * 的 `downloadCSVReport`）导出只有固定列、无白名单、无脱敏开关。
 * 本组测试守的是源产品没有的那道闸（见 spec.md §11「开源对照」）。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { AuditRecord } from '../domain/audit.ts';
import type { CaseRecord, MeasurementRecord } from '../domain/types.ts';
import { buildPlanCard } from '../domain/planCard.ts';
import { AuditStore } from '../store/audit.ts';
import { ExportConsentStore } from '../store/exportConsents.ts';
import { exportAuditCsv } from './auditExport.ts';
import { buildPlanCardExportPage } from './planCardExport.ts';
import { exportMeasurementsCsv, findForbiddenExportFields } from './measurements.ts';
import type { MeasurementExportRow } from './measurements.ts';
import {
  EXPORT_GATE_SURFACES,
  applyExportGate,
  exportGateCoverage,
  gateAuditExport,
  gateMeasurementCsv,
  gatePlanCard,
} from './gate.ts';
import type { ExportConsent } from './gate.ts';
import { DEFAULT_EXPORT_FIELDS, EXPORT_FIELD_REGISTRY, MEASUREMENT_CSV_COLUMNS } from './whitelist.ts';

const CASE_ID = 'TK20261124001';
const NOW = '2026-11-24T09:10:00+08:00';

const CASE_RECORD: CaseRecord = {
  case_id: CASE_ID,
  encounter_no: 'ZY20261124001',
  patient_id: 'P0001',
  dept_code: 'ORTHO',
  operation_level: '三级',
  body_part: 'FEMUR_NECK',
  scheduled_at: '2026-11-24T08:00:00+08:00',
  surgeon_code: 'D0017',
  surgeon_name: '张某某',
  status: 'scheduled',
};

const MEASUREMENT: MeasurementRecord = {
  measurement_id: 'M001',
  tool_name: 'length',
  points: [
    { x: 0, y: 0 },
    { x: 88, y: 0 },
  ],
  unit: 'mm',
  param_name: '病灶长径',
  length: 88,
  study_instance_uid: '1.2.840.1',
  reference_series_uid: '1.2.840.2',
  sop_instance_uid: '1.2.840.3',
  frame_number: 12,
  created_by: 'D0017',
  created_at: '2026-11-24T08:40:00+08:00',
  revision: 1,
};

const AUDIT_ROW: AuditRecord = {
  audit_id: 1,
  case_id: CASE_ID,
  plan_version: 1,
  action: 'confirmation',
  event: 'plan_confirmed',
  actor: 'D0017',
  actor_role: 'surgeon',
  from_status: 'pending_confirm',
  to_status: 'pending_confirm',
  series_refs: [],
  basis_refs: [],
  idempotency_key: `plan/${CASE_ID}/1`,
  receipt_code: null,
  receipt_status: null,
  note: '术者本人确认本版方案，确认后方可写回排台',
  created_at: '2026-11-24T09:00:00+08:00',
};

/* ------------------------------------------------------------------ *
 * 1. 三处共用同一张登记表
 * ------------------------------------------------------------------ */

test('闸门覆盖三处导出面：每处的默认字段集都在登记表里，且默认只带可识别字段', () => {
  const coverage = exportGateCoverage();
  assert.equal(coverage.length, 3);
  assert.deepEqual(
    coverage.map((item) => item.surface),
    [...EXPORT_GATE_SURFACES],
  );
  for (const item of coverage) {
    // 默认字段集里的每一个 key 都必须在登记表里（不许有「登记表外」的列）。
    for (const key of DEFAULT_EXPORT_FIELDS[item.surface]) {
      assert.ok(EXPORT_FIELD_REGISTRY[key], `字段 ${key} 不在登记表里`);
      assert.ok(
        EXPORT_FIELD_REGISTRY[key].surfaces.includes(item.surface),
        `字段 ${key} 不适用于 ${item.surface}`,
      );
    }
    // 默认字段集里的可识别字段，是该面「须显式勾选」那几个的子集
    //（CSV 的默认 12 列里根本没有住院号——它只在勾选后才出现）。
    for (const key of item.default_identifiable_fields) {
      assert.ok(item.identifiable_fields.includes(key), `${key} 不该出现在 ${item.surface} 的可识别清单里`);
    }
  }
});

test('三处导出面写出的列，都等于闸门放行的列（各写一份字段列表就会在这里露馅）', () => {
  // 测量 CSV
  const rows: MeasurementExportRow[] = [{ case_id: CASE_ID, record: MEASUREMENT }];
  const csv = exportMeasurementsCsv(rows, CASE_ID);
  assert.deepEqual(csv.columns, gateMeasurementCsv({}).columns);
  assert.deepEqual(csv.columns, [...DEFAULT_EXPORT_FIELDS.measurement_csv]);
  assert.equal(csv.csv.replace(/^﻿/, '').split('\n', 1)[0], csv.columns.join(','));

  // 审计导出
  const auditCsv = exportAuditCsv([AUDIT_ROW]);
  assert.deepEqual(gateAuditExport({}).columns, [...DEFAULT_EXPORT_FIELDS.audit_export]);
  assert.equal(
    auditCsv.csv.replace(/^﻿/, '').split('\n', 1)[0],
    gateAuditExport({}).columns.join(','),
  );

  // 方案卡：抬头里的可识别字段由闸门决定放不放行。
  const card = buildPlanCard({ caseRecord: CASE_RECORD, entries: [], planVersion: 1 });
  const page = buildPlanCardExportPage({ card, now: NOW });
  const planGate = gatePlanCard({
    values: { surgeon_name: CASE_RECORD.surgeon_name, encounter_no: CASE_RECORD.encounter_no },
    now: NOW,
  });
  assert.deepEqual(page.deidentification.excluded_identifiable_fields, planGate.excluded_identifiable_fields);
  assert.deepEqual(page.deidentification.included_identifiable_fields, planGate.included_identifiable_fields);
});

/* ------------------------------------------------------------------ *
 * 2. 默认脱敏
 * ------------------------------------------------------------------ */

test('默认脱敏：三处导出面都不含姓名与住院号', () => {
  const rows: MeasurementExportRow[] = [{ case_id: CASE_ID, record: MEASUREMENT }];
  const csv = exportMeasurementsCsv(rows, CASE_ID);
  assert.deepEqual(csv.gate.identifiable_included, []);
  assert.deepEqual(findForbiddenExportFields(csv.csv), []);
  assert.equal(csv.csv.includes(CASE_RECORD.encounter_no), false);

  const auditCsv = exportAuditCsv([AUDIT_ROW]);
  assert.deepEqual(auditCsv.resolved.identifiable_included, []);
  assert.equal(auditCsv.csv.includes(CASE_RECORD.patient_name), false);

  const card = buildPlanCard({ caseRecord: CASE_RECORD, entries: [], planVersion: 1 });
  const page = buildPlanCardExportPage({ card, now: NOW });
  assert.equal(page.deidentification.mode, 'default');
  assert.deepEqual(page.deidentification.included_identifiable_fields, []);
  // 三个可识别字段各报一条违规，不静默丢。
  const codes = page.deidentification.excluded_identifiable_fields;
  assert.deepEqual(codes.sort(), ['encounter_no', 'surgeon_name']);
});

test('测量 CSV 请求住院号但没有授权：一律不放行（默认 12 列不变）', () => {
  const rows: MeasurementExportRow[] = [{ case_id: CASE_ID, record: MEASUREMENT }];
  const csv = exportMeasurementsCsv(rows, CASE_ID, {
    requested: [...MEASUREMENT_CSV_COLUMNS, 'encounter_no'],
    now: NOW,
  });
  assert.equal(csv.columns.includes('encounter_no'), false);
  assert.deepEqual(csv.columns, [...MEASUREMENT_CSV_COLUMNS]);
  assert.equal(csv.csv.includes(CASE_RECORD.encounter_no), false);
  assert.equal(
    csv.gate.violations.some((item) => item.code === 'EXPORT_IDENTIFIABLE_REQUIRES_CONSENT'),
    true,
  );
});

test('请求了登记表外的字段：落违规项，不静默丢', () => {
  const resolved = applyExportGate({
    surface: 'measurement_csv',
    requested: ['case_id', 'patient_remark', 'value'],
    now: NOW,
  });
  assert.equal(resolved.keys.includes('patient_remark'), false);
  assert.equal(resolved.violations.length, 1);
  assert.equal(resolved.violations[0].code, 'EXPORT_FIELD_UNKNOWN');
  assert.equal(resolved.violations[0].field, 'patient_remark');
});

test('请求了本面不支持的字段：落违规项，不静默丢', () => {
  const resolved = applyExportGate({
    surface: 'measurement_csv',
    requested: ['case_id', 'action_label'],
    now: NOW,
  });
  assert.equal(resolved.keys.includes('action_label'), false);
  assert.equal(resolved.violations[0].code, 'EXPORT_FIELD_NOT_ON_SURFACE');
});

/* ------------------------------------------------------------------ *
 * 3. 勾选含明细 → 留审计 → 才放行
 * ------------------------------------------------------------------ */

test('勾选含明细：授权台账落行的同时写一行审计，放行后导出才带明细', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preop-gate-'));
  const dbPath = join(dir, 'consent.db');
  const auditStore = new AuditStore({ path: dbPath, now: () => NOW });
  const consentStore = new ExportConsentStore({ path: dbPath, auditStore });

  try {
    const before = auditStore.count({ case_id: CASE_ID });

    const consent = consentStore.grant({
      case_id: CASE_ID,
      actor: 'D0017',
      fields: ['surgeon_name', 'encounter_no'],
      reason: '术前讨论需要核对住院号',
      at: NOW,
    });

    // 勾选这个动作本身留下一行审计。
    const after = auditStore.count({ case_id: CASE_ID });
    assert.equal(after - before, 1);
    const optinRows = auditStore.list({ case_id: CASE_ID, event: 'export_identifiable_optin' });
    assert.equal(optinRows.length, 1);
    assert.equal(optinRows[0].actor, 'D0017');
    assert.equal(optinRows[0].created_at, NOW);
    assert.ok(optinRows[0].note?.includes('surgeon_name'));
    assert.ok(optinRows[0].note?.includes('encounter_no'));
    assert.ok(optinRows[0].note?.includes('术前讨论需要核对住院号'));

    // 授权在有效期内 → 闸门放行两个可识别字段。
    const resolved = applyExportGate({
      surface: 'plan_card',
      consent,
      values: { surgeon_name: CASE_RECORD.surgeon_name, encounter_no: CASE_RECORD.encounter_no },
      now: NOW,
    });
    assert.deepEqual(resolved.identifiable_included, ['surgeon_name', 'encounter_no']);
    assert.equal(resolved.includes_identifiable, true);
    assert.equal(resolved.audit_required, true);
    assert.equal(resolved.consent_id, consent.consent_id);

    // 方案卡这一版就带上了姓名与住院号。
    const card = buildPlanCard({ caseRecord: CASE_RECORD, entries: [], planVersion: 1 });
    const page = buildPlanCardExportPage({
      card,
      consent,
      includeIdentifiable: true,
      now: NOW,
    });
    assert.equal(page.deidentification.mode, 'explicit');
    assert.equal(page.deidentification.audit_required, true);
    assert.ok(
      page.fields.some((field) => field.label === '术者姓名' && field.value === CASE_RECORD.surgeon_name),
    );
    assert.ok(
      page.fields.some((field) => field.label === '住院号' && field.value === CASE_RECORD.encounter_no),
    );

    // 测量 CSV 同一套闸门：默认 12 列里**没有**住院号；
    // 要带上它，必须既「请求」这一列、又「有授权」——两样齐了才放行。
    const rows: MeasurementExportRow[] = [{ case_id: CASE_ID, record: MEASUREMENT }];
    const csv = exportMeasurementsCsv(rows, CASE_ID, {
      requested: [...MEASUREMENT_CSV_COLUMNS, 'encounter_no'],
      consent,
      values: { encounter_no: CASE_RECORD.encounter_no },
      now: NOW,
    });
    assert.ok(csv.columns.includes('encounter_no'));
    assert.ok(csv.csv.includes(CASE_RECORD.encounter_no));
    // 放行后的这一列不算「漏出」。
    assert.deepEqual(findForbiddenExportFields(csv.csv, csv.gate.identifiable_included), []);
  } finally {
    consentStore.close();
    auditStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('授权过期 / 未覆盖要带的字段：一律不放行', () => {
  const expired: ExportConsent = {
    consent_id: 'consent/old',
    case_id: CASE_ID,
    actor: 'D0017',
    granted_fields: ['surgeon_name', 'encounter_no'],
    reason: '昨天的勾选',
    granted_at: '2026-11-23T09:00:00+08:00',
    expires_at: '2026-11-23T09:30:00+08:00',
  };
  const expiredResult = applyExportGate({
    surface: 'plan_card',
    consent: expired,
    values: { surgeon_name: CASE_RECORD.surgeon_name, encounter_no: CASE_RECORD.encounter_no },
    now: NOW,
  });
  assert.deepEqual(expiredResult.identifiable_included, []);
  assert.equal(expiredResult.consent_valid, false);

  // 只勾了姓名 → 住院号不放行（少一个字段都不算覆盖）。
  const partial: ExportConsent = {
    consent_id: 'consent/partial',
    case_id: CASE_ID,
    actor: 'D0017',
    granted_fields: ['surgeon_name'],
    reason: '只勾了姓名',
    granted_at: NOW,
    expires_at: '2026-11-24T09:40:00+08:00',
  };
  const partialResult = applyExportGate({
    surface: 'plan_card',
    consent: partial,
    values: { surgeon_name: CASE_RECORD.surgeon_name, encounter_no: CASE_RECORD.encounter_no },
    now: NOW,
  });
  assert.deepEqual(partialResult.identifiable_included, ['surgeon_name']);
  assert.ok(partialResult.identifiable_excluded.includes('encounter_no'));
});

test('授权台账没接审计 store：整次勾选不成立（留不下痕的勾选不算勾选）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preop-gate-noaudit-'));
  const dbPath = join(dir, 'consent.db');
  const consentStore = new ExportConsentStore({ path: dbPath });
  try {
    assert.throws(
      () =>
        consentStore.grant({
          case_id: CASE_ID,
          actor: 'D0017',
          fields: ['encounter_no'],
          reason: '没有审计台账',
          at: NOW,
        }),
      /未接入审计台账/,
    );
    assert.equal(consentStore.count(), 0);
  } finally {
    consentStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
