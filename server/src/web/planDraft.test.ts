/**
 * 保存草稿接口的断言（T50）。
 *
 * 这一组测试盯四件事：
 *
 * 1. **真落库**：保存草稿走的是版本链 + 状态机那套既有流程，
 *    落库后能查到「这一版存在、状态是草稿、条目带序列 UID 与层号」。
 * 2. **幂等**：同一份内容再存一次不新建第二版（复用当前版）。
 * 3. **草稿不写回**：保存草稿不进写回队列——挂回排台只有术者本人确认那一条路。
 * 4. **失败不静默**：缺工号 / 台次不存在 / 一条都没量 → 各自带错误码回，
 *    库里不留半截记录。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildArchiveIndex, parseArchiveSample, type RawRecord } from '../dicomweb/metadata.ts';
import type { CaseRecord, MeasurementRecord } from '../domain/types.ts';
import { PlanStateStore } from '../store/planStates.ts';
import { PlanVersionStore } from '../store/planVersions.ts';
import { createRequestHandler } from './handler.ts';
import { createPlanDraftHandler } from './planDraft.ts';

const CASE_ID = 'TK20261124001';
const SERIES_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001';
const SOP_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001.12';

const CASE_RECORD: CaseRecord = {
  case_id: CASE_ID,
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

interface Harness {
  base: string;
  versionStore: PlanVersionStore;
  stateStore: PlanStateStore;
}

async function withServer(
  measurements: MeasurementRecord[],
  run: (harness: Harness) => Promise<void>,
): Promise<void> {
  const versionStore = new PlanVersionStore({ now: () => '2026-11-24T09:00:00+08:00' });
  const stateStore = new PlanStateStore({ now: () => '2026-11-24T09:00:00+08:00' });
  const archive = buildArchiveIndex(parseArchiveSample(ARCHIVE_RAW));
  const handler = createRequestHandler({
    webRoot: join(process.cwd(), 'web'),
    getSlice: () => ({ case_id: CASE_ID, entries: [], warnings: [] }),
    planDraft: createPlanDraftHandler({
      getCase: (caseId) => (caseId === CASE_ID ? CASE_RECORD : undefined),
      listMeasurements: () => measurements,
      getArchive: () => archive,
      versionStore,
      stateStore,
      now: () => '2026-11-24T09:00:00+08:00',
    }),
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run({ base: `http://127.0.0.1:${port}`, versionStore, stateStore });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('保存草稿：真落库，状态是「草稿」，条目带序列 UID 与层号', async () => {
  await withServer([measurement({ measurement_id: 'M001' })], async ({ base, versionStore, stateStore }) => {
    const response = await fetch(`${base}/api/v1/cases/${CASE_ID}/plans/draft`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor_code: 'D0017' }),
    });
    assert.equal(response.status, 201);
    const body = (await response.json()) as {
      ok: boolean;
      plan_version: number;
      status: string;
      status_label: string;
      entry_count: number;
      idempotency_key: string;
      saved_by: string;
    };
    assert.equal(body.ok, true);
    assert.equal(body.plan_version, 1);
    assert.equal(body.status, 'draft');
    assert.equal(body.status_label, '草稿');
    assert.equal(body.entry_count, 1);
    assert.equal(body.saved_by, 'D0017');
    assert.equal(body.idempotency_key, `plan/${CASE_ID}/1`);

    // 版本链里真的有一行，条目带序列引用。
    const versions = versionStore.listVersions(CASE_ID);
    assert.equal(versions.length, 1);
    assert.equal(versions[0]?.plan_version, 1);
    const entries = versionStore.listEntries(CASE_ID, 1);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.series_instance_uid, SERIES_UID);
    assert.equal(entries[0]?.frame_number, 12);
    assert.equal(entries[0]?.granularity, 'instance');

    // 状态行落在「草稿」——没有越过状态机直接确认。
    const state = stateStore.getPlanState(CASE_ID, 1);
    assert.equal(state?.status, 'draft');
  });
});

test('同一份内容再存一次不新建第二版（幂等，复用当前版）', async () => {
  await withServer([measurement({ measurement_id: 'M001' })], async ({ base, versionStore }) => {
    const post = async (): Promise<Response> =>
      fetch(`${base}/api/v1/cases/${CASE_ID}/plans/draft`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ actor_code: 'D0017' }),
      });
    const first = await post();
    assert.equal(first.status, 201);
    const second = await post();
    assert.equal(second.status, 200);
    const body = (await second.json()) as { duplicate: boolean; plan_version: number };
    assert.equal(body.duplicate, true);
    assert.equal(body.plan_version, 1);
    assert.equal(versionStore.listVersions(CASE_ID).length, 1, '不能新建第二份');
  });
});

test('缺操作人工号 → 400，且库里不留半截记录', async () => {
  await withServer([measurement({ measurement_id: 'M001' })], async ({ base, versionStore }) => {
    const response = await fetch(`${base}/api/v1/cases/${CASE_ID}/plans/draft`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: string };
    assert.equal(body.error, 'PLAN_DRAFT_ACTOR_MISSING');
    assert.equal(versionStore.listVersions(CASE_ID).length, 0);
  });
});

test('台次不存在 → 404，不静默新建', async () => {
  await withServer([measurement({ measurement_id: 'M001' })], async ({ base, versionStore }) => {
    const response = await fetch(`${base}/api/v1/cases/TK-UNKNOWN/plans/draft`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor_code: 'D0017' }),
    });
    assert.equal(response.status, 404);
    const body = (await response.json()) as { error: string };
    assert.equal(body.error, 'PLAN_DRAFT_CASE_NOT_FOUND');
    assert.equal(versionStore.listVersions('TK-UNKNOWN').length, 0);
  });
});

test('一条都没量 → 400（没有可保存的草稿），不建空版本', async () => {
  await withServer([], async ({ base, versionStore }) => {
    const response = await fetch(`${base}/api/v1/cases/${CASE_ID}/plans/draft`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor_code: 'D0017' }),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: string };
    assert.equal(body.error, 'PLAN_DRAFT_NO_MEASUREMENTS');
    assert.equal(versionStore.listVersions(CASE_ID).length, 0);
  });
});

test('非 POST 一律 405（草稿只能由保存动作产生）', async () => {
  await withServer([measurement({ measurement_id: 'M001' })], async ({ base }) => {
    const response = await fetch(`${base}/api/v1/cases/${CASE_ID}/plans/draft`);
    assert.equal(response.status, 405);
    const body = (await response.json()) as { error: string };
    assert.equal(body.error, 'PLAN_DRAFT_ROUTE_METHOD_NOT_ALLOWED');
  });
});

test('草稿不写回排台：保存后方案状态仍是草稿（没有越过确认层）', async () => {
  await withServer([measurement({ measurement_id: 'M001' })], async ({ base, stateStore }) => {
    const response = await fetch(`${base}/api/v1/cases/${CASE_ID}/plans/draft`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor_code: 'D0017' }),
    });
    assert.equal(response.status, 201);
    // 写回队列是另一张表（本测试不建队列 store）——这里断言方案状态仍是草稿，
    // 也就是「没有越过确认层直接挂回排台」。
    assert.equal(stateStore.getPlanState(CASE_ID, 1)?.status, 'draft');
  });
});
