/**
 * 方案条目列接口测试（T47）。
 *
 * 这一组测试盯四件事：
 *
 * 1. **三种筛选真的按 filters.ts 的口径走**：按台次、按序列 UID、按工具各一条，
 *    并且断言「筛选后的条目 = 用同一套算子算出来的条目」——不是另写一份 if。
 * 2. **证据粒度逐字取自唯一真源**：条目行上的粒度词与 `granularity.ts` 的
 *    `GRANULARITY_LABELS` 完全一致；显示串（带括号说明）必须以词开头。
 * 3. **序列级条目不与实例级混排**：序列级行显式写「无层号」，且行内不出现层号。
 * 4. **与 CSV 导出同一批条目**：同一条测量在界面与导出里的行数、粒度词一致
 *    （界面上多一条、导出一条，对不上账）。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import type { MeasurementRecord } from '../domain/types.ts';
import {
  GRANULARITY_LABELS,
  granularityDisplay,
  granularityLabel,
} from '../measurements/granularity.ts';
import { exportMeasurementsCsv } from '../export/measurements.ts';
import { createPlanEntriesHandler, selectMeasurements } from './planEntries.ts';
import type { PlanEntriesPayload } from './planEntries.ts';

const SERIES_A = '1.2.840.113619.2.55.3.604688435.782.1750010001';
const SERIES_B = '1.2.840.113619.2.55.3.604688435.782.1750010002';
const SOP_A = `${SERIES_A}.12`;
const CASE_ID = 'TK20261124001';

/** 一条测量记录（坐标是毫米，与视口内的换算口径一致）。 */
function recordOf(overrides: Partial<MeasurementRecord> = {}): MeasurementRecord {
  return {
    measurement_id: 'M001',
    tool_name: 'length',
    points: [
      { x: 0, y: 0 },
      { x: 88, y: 0 },
    ],
    unit: 'mm',
    param_name: '长度',
    length: 88,
    study_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750000001',
    reference_series_uid: SERIES_A,
    sop_instance_uid: SOP_A,
    frame_number: 12,
    created_by: 'D0017',
    created_at: '2026-11-24T08:40:00+08:00',
    revision: 1,
    ...overrides,
  };
}

/** 三个样例：实例级一条、序列级一条（缺层号）、ROI 一条。 */
const RECORDS: MeasurementRecord[] = [
  recordOf(),
  recordOf({
    measurement_id: 'M002',
    frame_number: undefined,
    sop_instance_uid: SOP_A,
    param_name: '长度',
    created_at: '2026-11-24T08:41:00+08:00',
  }),
  recordOf({
    measurement_id: 'M003',
    tool_name: 'elliptical_roi',
    param_name: 'ROI',
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 60 },
    ],
    length: 100,
    longest_diameter: 100,
    shortest_diameter: 60,
    reference_series_uid: SERIES_B,
    sop_instance_uid: `${SERIES_B}.3`,
    created_at: '2026-11-24T08:42:00+08:00',
  }),
];

/** 起一个只挂方案条目路由的 HTTP 服务。 */
async function startService(
  records: MeasurementRecord[] = RECORDS,
): Promise<{ url: string; close: () => Promise<void> }> {
  const handler = createPlanEntriesHandler({
    // 真库按台次号取数；这里照同样的口径造（台次号不匹配的取不到）。
    listMeasurements: (caseId) => records.filter((record) => caseId === CASE_ID),
    countRevisions: (measurementId) =>
      measurementId === 'M001' ? 3 : records.some((r) => r.measurement_id === measurementId) ? 1 : 0,
  });
  const server = createServer((req, res) => {
    if (handler(req, res)) return;
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** 取一次载荷。 */
async function fetchPayload(
  url: string,
  query: Record<string, string> = {},
): Promise<{ status: number; payload: PlanEntriesPayload & { error?: string; code?: string } }> {
  const search = new URLSearchParams(query).toString();
  const response = await fetch(`${url}/api/v1/plan-entries${search ? `?${search}` : ''}`);
  const payload = (await response.json()) as PlanEntriesPayload & { error?: string; code?: string };
  return { status: response.status, payload };
}

test('按台次列出条目：缺台次号回 400，台次号错回 200 且是空清单', async () => {
  const service = await startService();
  try {
    const missing = await fetchPayload(service.url);
    assert.equal(missing.status, 400);
    assert.equal(missing.payload.code, 'CASE_ID_MISSING');

    const unknown = await fetchPayload(service.url, { case_id: 'TK-NOT-EXIST' });
    assert.equal(unknown.status, 200);
    assert.equal(unknown.payload.entry_count, 0);
    assert.equal(unknown.payload.ok, true);
  } finally {
    await service.close();
  }
});

test('条目清单：一条 ROI 测量拆成两行，长度测量一行，行数与 CSV 导出一致', async () => {
  const service = await startService();
  try {
    const { payload } = await fetchPayload(service.url, { case_id: CASE_ID });
    assert.equal(payload.entry_count, 4, 'M001 一行 + M002 一行 + M003 两行（长径/短径）');
    assert.equal(payload.counts.total, 4);

    const csvLines = exportMeasurementsCsv(
      RECORDS.map((record) => ({ case_id: CASE_ID, record })),
      CASE_ID,
    ).lines;
    assert.equal(csvLines.length, payload.entry_count, '界面行数与导出行数必须一致');
    assert.deepEqual(
      csvLines.map((line) => line.param_name),
      payload.rows.map((row) => row.param_name),
      '参数名逐字一致',
    );
    assert.deepEqual(
      csvLines.map((line) => line.granularity),
      payload.rows.map((row) => row.granularity_label),
      '粒度词逐字一致（CSV 与界面同一份文案）',
    );
  } finally {
    await service.close();
  }
});

test('证据粒度取自唯一真源：显示串以粒度词开头', async () => {
  const service = await startService();
  try {
    const { payload } = await fetchPayload(service.url, { case_id: CASE_ID });
    for (const row of payload.rows) {
      assert.equal(row.granularity_label, GRANULARITY_LABELS[row.granularity]);
      assert.equal(row.granularity_label, granularityLabel(row.granularity));
      assert.ok(
        row.granularity_display.startsWith(row.granularity_label),
        `显示串「${row.granularity_display}」必须以粒度词「${row.granularity_label}」开头`,
      );
      assert.equal(row.granularity_display, granularityDisplay(row.granularity));
    }
    assert.equal(payload.counts.instance, 3, 'M001 一行 + M003 两行，均为实例级');
    assert.equal(payload.counts.series, 1, 'M002 缺层号 → 序列级');
  } finally {
    await service.close();
  }
});

test('序列级条目显式写「无层号」，行内不出现层号', async () => {
  const service = await startService();
  try {
    const { payload } = await fetchPayload(service.url, { case_id: CASE_ID });
    const seriesRows = payload.rows.filter((row) => row.granularity === 'series');
    assert.equal(seriesRows.length, 1);
    const row = seriesRows[0]!;
    assert.equal(row.granularity_display, '序列级（无层号）');
    assert.equal(row.frame_number, null);
    assert.match(row.granularity_note, /层号/);
    assert.equal(row.locatable, false);

    // 实例级行必须带层号，且可定位。
    const instanceRow = payload.rows.find((row) => row.granularity === 'instance')!;
    assert.equal(instanceRow.frame_number, 12);
    assert.equal(instanceRow.locatable, true);
    assert.match(instanceRow.evidence_ref, /层 12/);
  } finally {
    await service.close();
  }
});

test('按序列 UID 筛选：只留该序列的条目（口径同 filters.ts）', async () => {
  const service = await startService();
  try {
    const { payload } = await fetchPayload(service.url, {
      case_id: CASE_ID,
      series_uid: SERIES_B,
    });
    assert.equal(payload.entry_count, 2, 'ROI 拆两行，都属 SERIES_B');
    assert.ok(payload.rows.every((row) => row.series_instance_uid === SERIES_B));
    assert.equal(payload.filters.applied.series_uid, SERIES_B);
  } finally {
    await service.close();
  }
});

test('按工具筛选：只留该工具的条目（口径同 filters.ts）', async () => {
  const service = await startService();
  try {
    const { payload } = await fetchPayload(service.url, { case_id: CASE_ID, tool: 'length' });
    assert.equal(payload.entry_count, 2, 'M001 与 M002 都是长度');
    assert.ok(payload.rows.every((row) => row.tool_name === 'length'));
    assert.equal(payload.filters.applied.tool, 'length');
  } finally {
    await service.close();
  }
});

test('筛选结果与 filters.ts 的算子逐条对得上（不另写一份）', () => {
  const rows = RECORDS.map((record) => ({ case_id: CASE_ID, record }));
  const selected = selectMeasurements(rows, {
    caseId: CASE_ID,
    seriesUid: SERIES_A,
    tool: 'length',
  });
  assert.deepEqual(
    selected.map((item) => item.record.measurement_id),
    ['M001', 'M002'],
    '按序列 + 按工具取交集，顺序按层号 → 创建时间 → 测量标识',
  );
});

test('筛选下拉的候选项来自本台次，且不受当前筛选影响', async () => {
  const service = await startService();
  try {
    const all = await fetchPayload(service.url, { case_id: CASE_ID });
    assert.equal(all.payload.filters.series.length, 2);
    assert.deepEqual(
      all.payload.filters.tools.map((option) => option.value),
      ['length', 'elliptical_roi'],
    );

    const filtered = await fetchPayload(service.url, { case_id: CASE_ID, tool: 'length' });
    assert.equal(filtered.payload.filters.series.length, 2, '筛完之后候选项不塌');
    assert.equal(filtered.payload.case_total, 4, '本台次条目总数（按行计）不因筛选而变');
    assert.equal(filtered.payload.entry_count, 2, '筛完只剩两条长度测量');
    assert.equal(
      all.payload.case_total,
      4,
      'case_total 与 entry_count 同一套行口径：一条 ROI 测量算两行',
    );
  } finally {
    await service.close();
  }
});

test('修改次数来自版本链：改过两次的条目显示 2 次', async () => {
  const service = await startService();
  try {
    const { payload } = await fetchPayload(service.url, { case_id: CASE_ID });
    const m001 = payload.rows.find((row) => row.measurement_id === 'M001')!;
    assert.equal(m001.edit_count, 2, '版本链 3 版 = 改过 2 次');
    assert.equal(m001.revision, 1);
  } finally {
    await service.close();
  }
});

test('只读：连着取两次，载荷逐字相同（不改动源数据）', async () => {
  const service = await startService();
  try {
    const first = await fetchPayload(service.url, { case_id: CASE_ID });
    const second = await fetchPayload(service.url, { case_id: CASE_ID });
    assert.deepEqual(second.payload, first.payload);
  } finally {
    await service.close();
  }
});

test('只接受 GET：POST 回 405 且给错误码', async () => {
  const service = await startService();
  try {
    const response = await fetch(`${service.url}/api/v1/plan-entries`, { method: 'POST' });
    assert.equal(response.status, 405);
    const payload = (await response.json()) as { code?: string };
    assert.equal(payload.code, 'PLAN_ENTRIES_ROUTE_READ_ONLY');
  } finally {
    await service.close();
  }
});
