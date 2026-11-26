import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { DicomwebClient } from '../dicomweb/client.ts';
import { CaseImagingTracker } from '../dicomweb/degradation.ts';
import { StudyQuery } from '../dicomweb/query.ts';
import { ARCHIVE_PREFLIGHT_PATH, createArchivePreflightHandler } from './archive.ts';
import { createRequestHandler } from './handler.ts';

const TOKEN = 'archive-token-do-not-log';
const WEB_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'web');

type ArchiveMode = 'ok' | 'unauthorized' | 'forbidden' | 'not_found' | 'server_error' | 'hang';

async function startArchive(mode: ArchiveMode): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    const send = (payload: unknown, status = 200): void => {
      res.writeHead(status, { 'content-type': 'application/dicom+json' });
      res.end(JSON.stringify(payload));
    };
    if (mode === 'hang') {
      return; // 不响应：模拟归档服务无响应
    }
    if (mode === 'unauthorized') {
      send({ error: 'token expired' }, 401);
      return;
    }
    if (mode === 'forbidden') {
      send({ error: 'no permission' }, 403);
      return;
    }
    if (mode === 'not_found') {
      send({ error: 'not found' }, 404);
      return;
    }
    if (mode === 'server_error') {
      send({ error: 'archive busy' }, 500);
      return;
    }
    if (url.startsWith('/dicom-web/studies?')) {
      send([{ studyInstanceUid: '1.2.840.10008.1.1', modality: 'CT' }]);
      return;
    }
    if (/\/series$/.test(url)) {
      send([
        {
          seriesInstanceUid: 'S-CT',
          modality: 'CT',
          numberOfInstances: 3,
          pixelSpacing: '0.5\\0.5',
          sliceThickness: 3,
        },
      ]);
      return;
    }
    if (/\/instances$/.test(url)) {
      send(
        Array.from({ length: 3 }, (_, index) => ({
          sopInstanceUid: `S-CT.${index + 1}`,
          seriesInstanceUid: 'S-CT',
          instanceNumber: index + 1,
        })),
      );
      return;
    }
    send({ error: 'not found' }, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/dicom-web`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/** 起一套真实的服务（同一套路由处理器），返回基址与关闭函数。 */
async function startService(archiveBaseUrl: string): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const logger = undefined;
  const query = new StudyQuery({
    client: new DicomwebClient({ baseUrl: archiveBaseUrl, token: TOKEN, timeoutMs: 200 }),
  });
  const tracker = new CaseImagingTracker({ logger });
  const handler = createRequestHandler({
    webRoot: WEB_ROOT,
    getSlice: () => ({ case_id: 'C-001', entries: [], warnings: [] }),
    archivePreflight: createArchivePreflightHandler({ query, tracker, logger }),
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

test('归档各类失败都不让服务整体 5xx：预检回 200 + 降级载荷，健康检查始终 200', async () => {
  const cases: Array<{ mode: ArchiveMode; code: string; badge: string }> = [
    { mode: 'unauthorized', code: 'DICOMWEB_UNAUTHORIZED', badge: '需重新授权' },
    { mode: 'forbidden', code: 'DICOMWEB_FORBIDDEN', badge: '无权读取' },
    { mode: 'not_found', code: 'DICOMWEB_NOT_FOUND', badge: '暂无归档影像' },
    { mode: 'server_error', code: 'DICOMWEB_NETWORK', badge: '归档不可达' },
    { mode: 'hang', code: 'DICOMWEB_TIMEOUT', badge: '影像未就绪' },
  ];

  for (const item of cases) {
    const archive = await startArchive(item.mode);
    const service = await startService(archive.baseUrl);
    try {
      const response = await fetch(
        `${service.baseUrl}${ARCHIVE_PREFLIGHT_PATH}?encounter_no=E000123&case_id=C-001`,
      );
      assert.equal(response.status, 200, `${item.mode} 不得让服务整体 5xx`);
      const body = (await response.json()) as Record<string, unknown>;
      assert.equal(body.ok, false, `${item.mode} 应标记为未就绪`);
      assert.equal(body.code, item.code);
      assert.equal(body.badge, item.badge);
      assert.ok(typeof body.message === 'string' && (body.message as string).length > 0);
      assert.ok(typeof body.action === 'string' && (body.action as string).length > 0);
      assert.equal(body.case_id, 'C-001');

      const health = await fetch(`${service.baseUrl}/healthz`);
      assert.equal(health.status, 200, `${item.mode} 期间健康检查仍须 200`);
    } finally {
      await service.close();
      await archive.close();
    }
  }
});

test('归档正常时预检回就绪状态，并列出可用序列', async () => {
  const archive = await startArchive('ok');
  const service = await startService(archive.baseUrl);
  try {
    const response = await fetch(`${service.baseUrl}${ARCHIVE_PREFLIGHT_PATH}?encounter_no=E000123`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.readiness, 'ready');
    assert.equal(body.badge, '影像就绪');
    assert.ok(Array.isArray(body.studies));
    assert.equal((body.studies as unknown[]).length, 1);
  } finally {
    await service.close();
    await archive.close();
  }
});

test('缺住院号是请求本身不合法，回 400 而不是降级载荷', async () => {
  const archive = await startArchive('ok');
  const service = await startService(archive.baseUrl);
  try {
    const response = await fetch(`${service.baseUrl}${ARCHIVE_PREFLIGHT_PATH}`);
    assert.equal(response.status, 400);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.ok, false);
    assert.match(String(body.error), /encounter_no/);
  } finally {
    await service.close();
    await archive.close();
  }
});

test('未知路径仍回 404，不被预检路由吞掉', async () => {
  const archive = await startArchive('ok');
  const service = await startService(archive.baseUrl);
  try {
    const response = await fetch(`${service.baseUrl}/api/v1/unknown`);
    assert.equal(response.status, 404);
  } finally {
    await service.close();
    await archive.close();
  }
});
