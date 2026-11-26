/**
 * 视口取帧接口测试（T46）。
 *
 * 这一组测试盯三件事：
 *
 * 1. **真的走一遍归档协议**：本地起一个**真实 HTTP 归档替身**（不是 mock fetch），
 *    断言本服务按 WADO-RS 的路径与字段去要数据——路径拼错、字段名写错，
 *    在真链路上立刻就露出来。
 * 2. **像素与层号一一对应**：取回来的字节就是归档给的字节，层号、序列 UID、
 *    像素间距一起回来——没有像素间距就没法把像素换算成毫米。
 * 3. **归档故障不长成 5xx**：401 / rendered 端点缺失 / 缺参数三种情形各有明确口径。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { DicomwebClient } from '../dicomweb/client.ts';
import { StudyQuery } from '../dicomweb/query.ts';
import { createArchiveFrameHandlers } from './frame.ts';

const TOKEN = 'archive-token-do-not-log';
const STUDY_UID = '1.2.840.10008.5.1.4.1.1.2.100';
const SERIES_UID = '1.2.840.10008.5.1.4.1.1.2.100.1';
const SOP_UID = '1.2.840.10008.5.1.4.1.1.2.100.1.12';

/** 一小段真 PNG 字节（够浏览器当图片贴图的最小 PNG）。 */
const PIXEL_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/** 归档替身可配置的响应。 */
interface StubOptions {
  /** rendered 端点返回的状态码（默认 200）。 */
  renderedStatus?: number;
  /** 实例元数据端点返回的状态码（默认 200）。 */
  metadataStatus?: number;
  /** 序列检索端点返回的状态码（默认 200）。 */
  seriesStatus?: number;
}

/** 起一个本地归档替身：真实 HTTP、真实路径、真实状态码。 */
async function startArchive(
  options: StubOptions = {},
): Promise<{ baseUrl: string; requests: string[]; close: () => Promise<void> }> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    requests.push(url);

    const json = (payload: unknown, status = 200): void => {
      res.writeHead(status, { 'content-type': 'application/dicom+json' });
      res.end(JSON.stringify(payload));
    };

    // QIDO-RS：检查清单
    if (url.startsWith('/dicom-web/studies?')) {
      json([{ studyInstanceUid: STUDY_UID, modality: 'CT' }]);
      return;
    }
    // QIDO-RS：序列清单
    if (url === `/dicom-web/studies/${STUDY_UID}/series`) {
      if (options.seriesStatus && options.seriesStatus !== 200) {
        json({ error: 'series failed' }, options.seriesStatus);
        return;
      }
      json([
        {
          seriesInstanceUid: SERIES_UID,
          studyInstanceUid: STUDY_UID,
          modality: 'CT',
          seriesDescription: '左股骨颈 CT 定位',
          numberOfInstances: 2,
          rows: 512,
          columns: 512,
          pixelSpacing: '0.5\\0.5',
          sliceThickness: '1.0',
          bitsAllocated: 16,
        },
      ]);
      return;
    }
    // WADO-RS：实例清单
    if (url === `/dicom-web/studies/${STUDY_UID}/series/${SERIES_UID}/instances`) {
      json([
        {
          sopInstanceUid: SOP_UID,
          seriesInstanceUid: SERIES_UID,
          studyInstanceUid: STUDY_UID,
          instanceNumber: 12,
          frameNumber: 12,
          rows: 512,
          columns: 512,
          pixelSpacing: '0.5\\0.5',
          windowCenter: '40',
          windowWidth: '400',
          modality: 'CT',
          seriesDescription: '左股骨颈 CT 定位',
        },
        {
          sopInstanceUid: `${SERIES_UID}.13`,
          seriesInstanceUid: SERIES_UID,
          studyInstanceUid: STUDY_UID,
          instanceNumber: 13,
          frameNumber: 13,
          rows: 512,
          columns: 512,
          pixelSpacing: '0.5\\0.5',
          windowCenter: '40',
          windowWidth: '400',
          modality: 'CT',
          seriesDescription: '左股骨颈 CT 定位',
        },
      ]);
      return;
    }
    // WADO-RS：单个实例元数据
    if (url === `/dicom-web/studies/${STUDY_UID}/series/${SERIES_UID}/instances/${SOP_UID}`) {
      if (options.metadataStatus && options.metadataStatus !== 200) {
        json({ error: 'metadata failed' }, options.metadataStatus);
        return;
      }
      json({
        sopInstanceUid: SOP_UID,
        seriesInstanceUid: SERIES_UID,
        studyInstanceUid: STUDY_UID,
        instanceNumber: 12,
        frameNumber: 12,
        rows: 512,
        columns: 512,
        pixelSpacing: '0.5\\0.5',
        windowCenter: '40',
        windowWidth: '400',
        modality: 'CT',
        seriesDescription: '左股骨颈 CT 定位',
      });
      return;
    }
    // WADO-RS：整实例渲染
    if (url.endsWith('/rendered')) {
      if (options.renderedStatus && options.renderedStatus !== 200) {
        res.writeHead(options.renderedStatus, { 'content-type': 'application/json' });
        res.end('{"error":"rendered failed"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PIXEL_BYTES);
      return;
    }
    // WADO-RS：逐层取像素（退化路径）
    if (url.includes('/frames/')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PIXEL_BYTES);
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/dicom-web`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/** 起一个只挂视口路由的 HTTP 服务。 */
async function startService(
  baseUrl: string,
): Promise<{ url: string; close: () => Promise<void> }> {
  const client = new DicomwebClient({ baseUrl, token: TOKEN });
  const handler = createArchiveFrameHandlers({
    query: new StudyQuery({ client }),
    client,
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
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

test('序列清单：给出可测序列、层清单与像素间距', async () => {
  const archive = await startArchive();
  const service = await startService(archive.baseUrl);
  try {
    const response = await fetch(
      `${service.url}/api/v1/archive/series?encounter_no=E000123&case_id=TK001`,
    );
    assert.equal(response.status, 200);
    const payload = (await response.json()) as {
      ok: boolean;
      series: Array<{
        series_instance_uid: string;
        pixel_spacing?: number[];
        usable: boolean;
        frames: Array<{ sop_instance_uid: string; frame_number: number }>;
      }>;
    };
    assert.equal(payload.ok, true);
    assert.equal(payload.series.length, 1);
    const series = payload.series[0]!;
    assert.equal(series.series_instance_uid, SERIES_UID);
    assert.equal(series.usable, true);
    assert.deepEqual(series.pixel_spacing, [0.5, 0.5], '像素间距按 DICOM 的 [行, 列] 顺序');
    assert.equal(series.frames.length, 2);
    assert.equal(series.frames[0]?.frame_number, 12, '层号按升序');
    assert.equal(series.frames[1]?.frame_number, 13);
    assert.ok(
      archive.requests.some((url) => url === `/dicom-web/studies/${STUDY_UID}/series`),
      '按 WADO-RS 路径取序列清单',
    );
    assert.ok(
      archive.requests.some((url) => url.startsWith('/dicom-web/studies?')),
      '按 QIDO-RS 路径检索检查',
    );
  } finally {
    await service.close();
    await archive.close();
  }
});

test('取帧：像素字节原样回来，且带层号、序列 UID 与像素间距', async () => {
  const archive = await startArchive();
  const service = await startService(archive.baseUrl);
  try {
    const response = await fetch(
      `${service.url}/api/v1/archive/frame?study=${STUDY_UID}&series=${SERIES_UID}&sop=${SOP_UID}&frame=12`,
    );
    assert.equal(response.status, 200);
    const payload = (await response.json()) as {
      ok: boolean;
      frame_number: number;
      sop_instance_uid: string;
      series_instance_uid: string;
      rows: number;
      columns: number;
      pixel_spacing: number[];
      content_type: string;
      byte_length: number;
      image_base64: string;
      source: string;
      degraded: boolean;
    };
    assert.equal(payload.ok, true);
    assert.equal(payload.frame_number, 12, '层号与请求一致');
    assert.equal(payload.sop_instance_uid, SOP_UID);
    assert.equal(payload.series_instance_uid, SERIES_UID);
    assert.equal(payload.rows, 512);
    assert.equal(payload.columns, 512);
    assert.deepEqual(payload.pixel_spacing, [0.5, 0.5]);
    assert.equal(payload.source, 'rendered');
    assert.equal(payload.degraded, false);
    assert.equal(payload.content_type, 'image/png');
    const bytes = Buffer.from(payload.image_base64, 'base64');
    assert.equal(bytes.length, PIXEL_BYTES.length, '像素字节原样回来，不做二次编码');
    assert.equal(payload.byte_length, PIXEL_BYTES.length);
    assert.ok(bytes.equals(PIXEL_BYTES), 'base64 解回来与归档给的字节逐字节相同');
  } finally {
    await service.close();
    await archive.close();
  }
});

test('rendered 端点缺失时退回逐层取像素：画面照样可用，但要标退化', async () => {
  const archive = await startArchive({ renderedStatus: 404 });
  const service = await startService(archive.baseUrl);
  try {
    const response = await fetch(
      `${service.url}/api/v1/archive/frame?study=${STUDY_UID}&series=${SERIES_UID}&sop=${SOP_UID}&frame=12`,
    );
    assert.equal(response.status, 200);
    const payload = (await response.json()) as {
      ok: boolean;
      source: string;
      degraded: boolean;
      note?: string;
      byte_length: number;
    };
    assert.equal(payload.ok, true, '退化路径仍要给得出画面');
    assert.equal(payload.source, 'frames');
    assert.equal(payload.degraded, true);
    assert.match(payload.note ?? '', /frames/, '退化原因要写出来');
    assert.equal(payload.byte_length, PIXEL_BYTES.length);
  } finally {
    await service.close();
    await archive.close();
  }
});

test('归档 401：回 200 + 降级载荷（错误码、徽标、建议动作），不报 5xx', async () => {
  const archive = await startArchive({ metadataStatus: 401 });
  const service = await startService(archive.baseUrl);
  try {
    const response = await fetch(
      `${service.url}/api/v1/archive/frame?study=${STUDY_UID}&series=${SERIES_UID}&sop=${SOP_UID}&frame=12`,
    );
    assert.equal(response.status, 200, '归档故障不是本服务的程序错误');
    const payload = (await response.json()) as {
      ok: boolean;
      code: string;
      badge: string;
      tone: string;
      action: string;
    };
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'DICOMWEB_UNAUTHORIZED');
    assert.equal(payload.badge, '需重新授权');
    assert.equal(payload.tone, 'error');
    assert.ok(payload.action.length > 0, '要给出下一步动作');
  } finally {
    await service.close();
    await archive.close();
  }
});

test('缺参数与非法层号回 400，并说清缺什么', async () => {
  const archive = await startArchive();
  const service = await startService(archive.baseUrl);
  try {
    const noParams = await fetch(`${service.url}/api/v1/archive/frame`);
    assert.equal(noParams.status, 400);
    assert.match(((await noParams.json()) as { error: string }).error, /study \/ series \/ sop/);

    const badFrame = await fetch(
      `${service.url}/api/v1/archive/frame?study=${STUDY_UID}&series=${SERIES_UID}&sop=${SOP_UID}&frame=0`,
    );
    assert.equal(badFrame.status, 400);
    assert.match(((await badFrame.json()) as { error: string }).error, /层号/);

    const noEncounter = await fetch(`${service.url}/api/v1/archive/series`);
    assert.equal(noEncounter.status, 400);
    assert.match(((await noEncounter.json()) as { error: string }).error, /encounter_no/);
  } finally {
    await service.close();
    await archive.close();
  }
});
