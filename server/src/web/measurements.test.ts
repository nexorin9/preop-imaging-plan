/**
 * 视口测量写接口测试（T46）。
 *
 * 这一组测试盯两件事：
 *
 * 1. **新画一条**：术者在影像上量的数落进库时，测值由**服务端几何算子**算，
 *    不是由界面把数字报上来（界面报上来的数一律重算——否则界面算错一次，
 *    库里就跟着错一次）。
 * 2. **重画一条**：同一个 measurement_id，revision 递增，**旧版快照保留可回查**。
 *    术前讨论经常要翻回「一开始量的是哪一段」，覆盖式改写会让这件事查无对证。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { MeasurementStore } from '../measurements/store.ts';
import { createMeasurementRoutes } from './measurements.ts';

const STUDY_UID = '1.2.840.10008.5.1.4.1.1.2.100';
const SERIES_UID = '1.2.840.10008.5.1.4.1.1.2.100.1';
const SOP_UID = '1.2.840.10008.5.1.4.1.1.2.100.1.12';

/** 起一个只挂测量路由的 HTTP 服务（内存库）。 */
async function startService(): Promise<{
  url: string;
  store: MeasurementStore;
  close: () => Promise<void>;
}> {
  const store = new MeasurementStore({ path: ':memory:' });
  const handler = createMeasurementRoutes({
    store,
    nextMeasurementId: (() => {
      let counter = 0;
      return () => `M-TEST-${++counter}`;
    })(),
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
    store,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        store.close();
      }),
  };
}

/** 一条长度测量的请求体（坐标是毫米，与视口内的换算口径一致）。 */
function lengthBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    case_id: 'TK20261124001',
    tool_name: 'length',
    points: [
      { x: 60.25, y: 120.125 },
      { x: 148.25, y: 120.125 },
    ],
    unit: 'mm',
    param_name: '病灶长径',
    study_instance_uid: STUDY_UID,
    reference_series_uid: SERIES_UID,
    sop_instance_uid: SOP_UID,
    frame_number: 12,
    created_by: 'D0017',
    ...overrides,
  };
}

test('新画一条测量：测值由服务端算，版本从 1 起，带序列引用与层号', async () => {
  const service = await startService();
  try {
    const response = await fetch(`${service.url}/api/v1/measurements`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(lengthBody()),
    });
    assert.equal(response.status, 201);
    const payload = (await response.json()) as {
      ok: boolean;
      measurement_id: string;
      revision: number;
      length: number;
      unit: string;
      sop_instance_uid: string;
      frame_number: number;
      study_instance_uid: string;
    };
    assert.equal(payload.ok, true);
    assert.equal(payload.measurement_id, 'M-TEST-1');
    assert.equal(payload.revision, 1);
    assert.equal(payload.length, 88, '88mm 由服务端几何算子算出来');
    assert.equal(payload.unit, 'mm');
    assert.equal(payload.sop_instance_uid, SOP_UID, '条目要带序列引用');
    assert.equal(payload.frame_number, 12, '条目要带层号');
    assert.equal(payload.study_instance_uid, STUDY_UID);

    // 库里也确实是这一条：事件与版本快照都落了。
    const stored = service.store.getStored('M-TEST-1');
    assert.equal(stored.record.length, 88);
    const events = service.store.listEvents({ measurement_id: 'M-TEST-1' });
    assert.equal(events.length, 1);
    assert.equal(events[0]?.event_type, 'ADDED');
  } finally {
    await service.close();
  }
});

test('重画一条测量：revision 递增，旧版保留可回查', async () => {
  const service = await startService();
  try {
    await fetch(`${service.url}/api/v1/measurements`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(lengthBody()),
    });

    const redraw = await fetch(`${service.url}/api/v1/measurements/M-TEST-1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        lengthBody({
          points: [
            { x: 60.25, y: 120.125 },
            { x: 168.25, y: 120.125 },
          ],
        }),
      ),
    });
    assert.equal(redraw.status, 200);
    const payload = (await redraw.json()) as {
      revision: number;
      length: number;
      previous_revision: { revision: number; points: Array<{ x: number }>; length: number } | null;
    };
    assert.equal(payload.revision, 2, '重画产生新版本');
    assert.equal(payload.length, 108, '测值随点位重算，不会「点改了数没改」');
    assert.ok(payload.previous_revision, '上一版要能回查');
    assert.equal(payload.previous_revision?.revision, 1);
    assert.equal(payload.previous_revision?.length, 88, '上一版量值还在');
    assert.equal(payload.previous_revision?.points[1]?.x, 148.25, '上一版点位还在');

    const revisions = await fetch(`${service.url}/api/v1/measurements/M-TEST-1/revisions`);
    assert.equal(revisions.status, 200);
    const list = (await revisions.json()) as {
      revision_count: number;
      current_revision: number;
      revisions: Array<{ revision: number; length: number }>;
    };
    assert.equal(list.revision_count, 2);
    assert.equal(list.current_revision, 2);
    assert.deepEqual(
      list.revisions.map((item) => item.length).sort((a, b) => a - b),
      [88, 108],
      '两版都在库里，旧版没被覆盖',
    );
    assert.equal(list.revisions[0]?.revision, 2, '当前版排在最前');
    assert.equal(list.revisions[1]?.revision, 1, '旧版紧随其后');
  } finally {
    await service.close();
  }
});

test('几何不可判定时拒绝并给出错误码，不产生 NaN 测值', async () => {
  const service = await startService();
  try {
    const tooFew = await fetch(`${service.url}/api/v1/measurements`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(lengthBody({ points: [{ x: 1, y: 2 }] })),
    });
    assert.equal(tooFew.status, 400);
    const tooFewPayload = (await tooFew.json()) as { code: string; error: string };
    assert.equal(tooFewPayload.code, 'GEOMETRY_INSUFFICIENT_POINTS');
    assert.match(tooFewPayload.error, /至少需要 2 个点/, '点数不足要指名道姓');

    const degenerate = await fetch(`${service.url}/api/v1/measurements`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        lengthBody({
          points: [
            { x: 10, y: 10 },
            { x: 10, y: 10 },
          ],
        }),
      ),
    });
    assert.equal(degenerate.status, 400);
    const degeneratePayload = (await degenerate.json()) as { code: string; error: string };
    assert.equal(degeneratePayload.code, 'GEOMETRY_DEGENERATE_SEGMENT');
    assert.match(degeneratePayload.error, /重合/);

    // 库里一条都没落下。
    assert.equal(service.store.countAll(), 0);
  } finally {
    await service.close();
  }
});

test('缺操作人工号与缺台次号：回 400 并说清缺什么', async () => {
  const service = await startService();
  try {
    const noActor = await fetch(`${service.url}/api/v1/measurements`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(lengthBody({ created_by: '' })),
    });
    assert.equal(noActor.status, 400);
    assert.equal(((await noActor.json()) as { code: string }).code, 'ACTOR_MISSING');

    const noCase = await fetch(`${service.url}/api/v1/measurements`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(lengthBody({ case_id: '' })),
    });
    assert.equal(noCase.status, 400);
    assert.equal(((await noCase.json()) as { code: string }).code, 'CASE_ID_MISSING');
  } finally {
    await service.close();
  }
});

test('同一 measurement_id 重复新建回 409：重画要走 PUT，不覆盖', async () => {
  const service = await startService();
  try {
    const body = JSON.stringify(lengthBody({ measurement_id: 'M-DUP' }));
    const first = await fetch(`${service.url}/api/v1/measurements`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    assert.equal(first.status, 201);

    const second = await fetch(`${service.url}/api/v1/measurements`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    assert.equal(second.status, 409);
    assert.equal(((await second.json()) as { code: string }).code, 'MEASUREMENT_DUPLICATE');
  } finally {
    await service.close();
  }
});

test('按台次列出测量：视口据此把已画的测量画回画面', async () => {
  const service = await startService();
  try {
    await fetch(`${service.url}/api/v1/measurements`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(lengthBody()),
    });

    const list = await fetch(`${service.url}/api/v1/measurements?case_id=TK20261124001`);
    assert.equal(list.status, 200);
    const payload = (await list.json()) as {
      measurement_count: number;
      measurements: Array<{ measurement_id: string; points: unknown[]; frame_number: number }>;
    };
    assert.equal(payload.measurement_count, 1);
    assert.equal(payload.measurements[0]?.frame_number, 12, '条目带回层号，画回画面才对得上层');
    assert.equal((payload.measurements[0]?.points as unknown[]).length, 2);

    const missingCase = await fetch(`${service.url}/api/v1/measurements`);
    assert.equal(missingCase.status, 400);
  } finally {
    await service.close();
  }
});

test('不支持的方法回 405，且不改动库', async () => {
  const service = await startService();
  try {
    const response = await fetch(`${service.url}/api/v1/measurements/M-TEST-1`, { method: 'DELETE' });
    assert.equal(response.status, 405);
    assert.equal(service.store.countAll(), 0);
  } finally {
    await service.close();
  }
});
