import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { DicomwebClient } from './client.ts';
import {
  assessArchiveReadiness,
  CaseImagingTracker,
  describeFailure,
  fetchRenderedWithFallback,
  isEndpointMissing,
  NO_ARCHIVE_MESSAGE,
} from './degradation.ts';
import { DicomwebError } from './errors.ts';
import { organizeSeries, StudyQuery, summarizeSeries } from './query.ts';

const TOKEN = 'archive-token-do-not-log';
const STUDY_UID = '1.2.840.10008.1.1';

/**
 * 本地归档替身：真实 HTTP，真实状态码。
 *
 * 失败路径必须用真实请求打出来——替身只改「归档今天怎么了」，
 * 不改协议：状态码、路径、请求头都跟真归档一样。
 */
interface ArchiveStub {
  baseUrl: string;
  urls: string[];
  close: () => Promise<void>;
}

type StubMode =
  | 'ok'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'server_error'
  | 'hang'
  | 'no_rendered'
  | 'incomplete_series';

async function startArchive(mode: StubMode): Promise<ArchiveStub> {
  const urls: string[] = [];
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    urls.push(url);
    const send = (payload: unknown, status = 200): void => {
      res.writeHead(status, { 'content-type': 'application/dicom+json' });
      res.end(JSON.stringify(payload));
    };

    if (mode === 'hang') {
      // 故意不响应：模拟归档服务无响应（超时路径）。
      return;
    }
    if (mode === 'unauthorized') {
      send({ error: 'token expired' }, 401);
      return;
    }
    if (mode === 'forbidden') {
      send({ error: 'no read permission' }, 403);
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

    if (url.includes('/rendered')) {
      if (mode === 'no_rendered') {
        send({ error: 'no rendered endpoint' }, 404);
        return;
      }
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d]));
      return;
    }
    if (url.includes('/frames/')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return;
    }
    if (url.startsWith('/dicom-web/studies?')) {
      send([{ studyInstanceUid: STUDY_UID, modality: 'CT', patientId: 'E000123' }]);
      return;
    }
    if (/\/series$/.test(url)) {
      send([
        {
          seriesInstanceUid: 'S-CT',
          studyInstanceUid: STUDY_UID,
          modality: 'CT',
          seriesDescription: 'CT 骨窗 定位',
          numberOfInstances: mode === 'incomplete_series' ? 12 : 3,
          pixelSpacing: '0.5\\0.5',
          sliceThickness: 3,
        },
      ]);
      return;
    }
    if (/\/instances$/.test(url)) {
      const count = mode === 'incomplete_series' ? 4 : 3;
      send(
        Array.from({ length: count }, (_, index) => ({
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
    urls,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

test('401 给出未授权错误码与「需重新授权」徽标，且不静默返回空列表', async () => {
  const archive = await startArchive('unauthorized');
  try {
    const client = new DicomwebClient({ baseUrl: archive.baseUrl, token: TOKEN });
    await assert.rejects(
      () => client.searchStudies('E000123'),
      (error: unknown) => {
        assert.ok(error instanceof DicomwebError);
        assert.equal(error.code, 'DICOMWEB_UNAUTHORIZED');
        assert.equal(error.httpStatus, 401);
        const described = describeFailure(error);
        assert.equal(described.presentation.badge, '需重新授权');
        assert.equal(described.presentation.tone, 'error');
        assert.equal(described.scope, 'this_case');
        assert.match(described.action, /令牌/);
        return true;
      },
    );
  } finally {
    await archive.close();
  }
});

test('403 给出禁止访问错误码与「无权读取」徽标', async () => {
  const archive = await startArchive('forbidden');
  try {
    const client = new DicomwebClient({ baseUrl: archive.baseUrl, token: TOKEN });
    await assert.rejects(
      () => client.searchStudies('E000123'),
      (error: unknown) => {
        assert.ok(error instanceof DicomwebError);
        assert.equal(error.code, 'DICOMWEB_FORBIDDEN');
        const described = describeFailure(error);
        assert.equal(described.presentation.badge, '无权读取');
        assert.equal(described.presentation.tone, 'error');
        return true;
      },
    );
  } finally {
    await archive.close();
  }
});

test('404 是空态不是故障：文案写清「没有可调起的归档影像」', async () => {
  const archive = await startArchive('not_found');
  try {
    const client = new DicomwebClient({ baseUrl: archive.baseUrl, token: TOKEN });
    await assert.rejects(
      () => client.searchStudies('E000123'),
      (error: unknown) => {
        assert.ok(error instanceof DicomwebError);
        assert.equal(error.code, 'DICOMWEB_NOT_FOUND');
        assert.match(error.degradation.message, /没有可调起的归档影像/);
        assert.match(error.degradation.message, /请确认检查是否已完成归档/);
        const described = describeFailure(error);
        assert.equal(described.presentation.tone, 'neutral', '空态不得报红');
        assert.equal(described.presentation.badge, '暂无归档影像');
        return true;
      },
    );
    assert.match(NO_ARCHIVE_MESSAGE, /本次住院没有可调起的归档影像，请确认检查是否已完成归档/);
  } finally {
    await archive.close();
  }
});

test('超时抛 DICOMWEB_TIMEOUT，台次标影像未就绪并保留最后成功检索时间', async () => {
  const archive = await startArchive('hang');
  const tracker = new CaseImagingTracker({ now: () => '2026-11-24T09:00:00+08:00' });
  try {
    const client = new DicomwebClient({ baseUrl: archive.baseUrl, token: TOKEN, timeoutMs: 150 });
    tracker.recordSuccess('C-001', 'E000123', '2026-11-24T08:30:00+08:00');

    await assert.rejects(
      () => client.searchStudies('E000123'),
      (error: unknown) => {
        assert.ok(error instanceof DicomwebError);
        assert.equal(error.code, 'DICOMWEB_TIMEOUT');
        assert.equal(error.degradation.retryable, true);
        return true;
      },
    );

    const state = tracker.recordFailure('C-001', 'E000123', new DicomwebError('DICOMWEB_TIMEOUT'));
    assert.equal(state.readiness, 'not_ready');
    assert.equal(state.badge, '影像未就绪');
    assert.equal(state.tone, 'warning');
    assert.equal(state.last_successful_at, '2026-11-24T08:30:00+08:00', '失败不得清空最后一次成功检索时间');
    assert.ok(state.last_failure_at);
  } finally {
    await archive.close();
  }
});

test('一台台次的失败不影响其余台次', async () => {
  const tracker = new CaseImagingTracker();
  tracker.recordSuccess('C-002', 'E000124');
  tracker.recordFailure('C-001', 'E000123', new DicomwebError('DICOMWEB_UNAUTHORIZED'));

  assert.equal(tracker.get('C-001')?.readiness, 'not_ready');
  assert.equal(tracker.get('C-002')?.readiness, 'ready');
  assert.equal(tracker.get('C-002')?.last_successful_at !== undefined, true);
  assert.equal(tracker.snapshot().length, 2);
});

test('rendered 端点缺失时退回逐实例 frames，退化路径同样产出可用画面', async () => {
  const archive = await startArchive('no_rendered');
  try {
    const client = new DicomwebClient({ baseUrl: archive.baseUrl, token: TOKEN });
    const result = await fetchRenderedWithFallback(client, {
      studyUid: STUDY_UID,
      seriesUid: 'S-CT',
      sopUid: 'S-CT.1',
      frameNumber: 1,
    });

    assert.equal(result.source, 'frames');
    assert.equal(result.degraded, true);
    assert.ok(result.byteLength > 0, '退化路径必须产出可用的像素');
    assert.match(result.contentType, /image\/png/);
    assert.match(result.note ?? '', /frames/);
    // 归档侧先打 rendered（失败）、再打 frames（成功）
    assert.ok(archive.urls.some((url) => url.includes('/rendered')));
    assert.ok(archive.urls.some((url) => url.includes('/frames/1')));
  } finally {
    await archive.close();
  }
});

test('实例数少于序列声明时标归档未就绪，不按不完整序列做测量', async () => {
  const archive = await startArchive('incomplete_series');
  try {
    const query = new StudyQuery({
      client: new DicomwebClient({ baseUrl: archive.baseUrl, token: TOKEN }),
    });
    const result = await query.loadStudyMetadata(STUDY_UID);
    const series = result.organized.series[0];

    assert.ok(series);
    assert.equal(series.archiveReady, false);
    assert.equal(series.usable, false);
    assert.equal(series.declaredInstances, 12);
    assert.equal(series.retrievedInstances, 4);
    assert.match(series.unusableReason ?? '', /归档未就绪/);
    assert.match(series.unusableReason ?? '', /暂不按该序列做测量/);
  } finally {
    await archive.close();
  }
});

test('归档就绪判定：实例数达到声明数即就绪，缺声明数不误判', () => {
  const ready = assessArchiveReadiness(12, 12);
  assert.equal(ready.ready, true);
  assert.equal(ready.retrievedInstances, 12);

  const notReady = assessArchiveReadiness(12, 4);
  assert.equal(notReady.ready, false);
  assert.equal(notReady.code, 'ARCHIVE_NOT_READY');

  const unknown = assessArchiveReadiness(undefined, 0);
  assert.equal(unknown.ready, true, '归档没声明实例数时不得误判为未就绪');
});

test('序列缺关键字段时先报缺什么，不被「归档未就绪」盖住', () => {
  const summary = summarizeSeries({
    seriesInstanceUid: 'S-CT',
    modality: 'CT',
    sliceThickness: 3,
    numberOfInstances: 9,
  });
  const result = organizeSeries([
    { seriesInstanceUid: 'S-CT', summary, instances: [], missingFields: [] },
  ]);
  assert.equal(result.usableCount, 0);
  assert.match(result.series[0]?.unusableReason ?? '', /像素间距/);
});

test('端点缺失的判定只认 404 / 405 / 501，其它失败不触发退化路径', () => {
  assert.equal(isEndpointMissing(new DicomwebError('DICOMWEB_NOT_FOUND', { httpStatus: 404 })), true);
  assert.equal(isEndpointMissing(new DicomwebError('DICOMWEB_BAD_RESPONSE', { httpStatus: 405 })), true);
  assert.equal(isEndpointMissing(new DicomwebError('DICOMWEB_BAD_RESPONSE', { httpStatus: 501 })), true);
  assert.equal(isEndpointMissing(new DicomwebError('DICOMWEB_UNAUTHORIZED', { httpStatus: 401 })), false);
  assert.equal(isEndpointMissing(new Error('ECONNRESET')), false);
});
