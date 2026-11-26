import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { DicomwebClient } from './client.ts';
import { StudyMetadataCache } from './cache.ts';
import { organizeSeries, StudyQuery, summarizeSeries } from './query.ts';
import type { SeriesBlock } from './query.ts';
import { createJsonLogger } from '../observability/logger.ts';

const TOKEN = 'archive-token-do-not-log';
const STUDY_UID = '1.2.840.10008.1.1';

/** 序列清单：故意打乱顺序（SR 在前），用来验证整理层会重排。 */
const SERIES_LIST = [
  {
    seriesInstanceUid: 'S-SR',
    studyInstanceUid: STUDY_UID,
    modality: 'SR',
    seriesDescription: '放射诊断报告',
    numberOfInstances: 1,
  },
  {
    seriesInstanceUid: 'S-MR',
    studyInstanceUid: STUDY_UID,
    modality: 'MR',
    seriesDescription: 'MR 膝关节',
    numberOfInstances: 3,
    pixelSpacing: '0.4\\0.4',
    sliceThickness: 3,
  },
  {
    seriesInstanceUid: 'S-CT',
    studyInstanceUid: STUDY_UID,
    modality: 'CT',
    seriesDescription: 'CT 骨窗 定位',
    numberOfInstances: 3,
    pixelSpacing: '0.5\\0.5',
    sliceThickness: 3,
  },
];

function instancesOf(seriesUid: string, count: number): unknown[] {
  return Array.from({ length: count }, (_, index) => ({
    sopInstanceUid: `${seriesUid}.${index + 1}`,
    seriesInstanceUid: seriesUid,
    instanceNumber: index + 1,
  }));
}

interface ArchiveHandle {
  baseUrl: string;
  urls: string[];
  /** 让下一次序列清单请求失败（用于验证失败不入缓存）。 */
  failSeriesOnce: () => void;
  close: () => Promise<void>;
}

/** 起一个本地归档替身：真实 HTTP，真实请求计数。 */
async function startArchive(): Promise<ArchiveHandle> {
  const urls: string[] = [];
  let failNext = false;
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    urls.push(url);
    const send = (payload: unknown, status = 200): void => {
      res.writeHead(status, { 'content-type': 'application/dicom+json' });
      res.end(JSON.stringify(payload));
    };
    if (url.startsWith('/dicom-web/studies?')) {
      send([
        {
          studyInstanceUid: STUDY_UID,
          studyDate: '20261120',
          studyDescription: '左膝关节 CT + MR',
          modality: 'CT',
          patientId: 'E000123',
        },
      ]);
      return;
    }
    const seriesMatch = /^\/dicom-web\/studies\/([^/]+)\/series$/.exec(url);
    if (seriesMatch) {
      if (failNext) {
        failNext = false;
        send({ error: 'archive busy' }, 500);
        return;
      }
      send(SERIES_LIST);
      return;
    }
    const instancesMatch = /^\/dicom-web\/studies\/([^/]+)\/series\/([^/]+)\/instances$/.exec(url);
    if (instancesMatch) {
      const seriesUid = decodeURIComponent(instancesMatch[2] ?? '');
      const count = SERIES_LIST.find((item) => item.seriesInstanceUid === seriesUid)?.numberOfInstances ?? 1;
      send(instancesOf(seriesUid, count));
      return;
    }
    send({ error: 'not found' }, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/dicom-web`,
    urls,
    failSeriesOnce: () => {
      failNext = true;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function makeQuery(archive: ArchiveHandle, logger?: ReturnType<typeof createJsonLogger>): StudyQuery {
  return new StudyQuery({
    client: new DicomwebClient({ baseUrl: archive.baseUrl, token: TOKEN }),
    logger,
  });
}

test('同一 study 的二次装载复用同一次出站请求（缓存命中不重复打归档）', async () => {
  const archive = await startArchive();
  try {
    const query = makeQuery(archive);
    const first = await query.loadStudyMetadata(STUDY_UID, { caseId: 'C-001' });
    const requestsAfterFirst = archive.urls.length;
    // 1 次序列清单 + 3 条序列的实例清单 = 4 次出站请求
    assert.equal(requestsAfterFirst, 4);
    assert.equal(first.fromCache, false);
    assert.equal(first.outboundRequests, 4);

    const second = await query.loadStudyMetadata(STUDY_UID, { caseId: 'C-001' });
    assert.equal(archive.urls.length, requestsAfterFirst, '命中缓存不得再发归档请求');
    assert.equal(second.fromCache, true);
    assert.equal(second.outboundRequests, 0);
    assert.equal(second.organized.series.length, 3);

    const stats = query.stats();
    assert.equal(stats.hits, 1);
    assert.equal(stats.misses, 1);
    assert.equal(stats.saved_outbound_requests, 4);
    assert.equal(stats.hit_rate, 0.5);
  } finally {
    await archive.close();
  }
});

test('并发装载同一 study 只发一次出站请求（共享同一个 Promise）', async () => {
  const archive = await startArchive();
  try {
    const query = makeQuery(archive);
    const [a, b, c] = await Promise.all([
      query.loadStudyMetadata(STUDY_UID),
      query.loadStudyMetadata(STUDY_UID),
      query.loadStudyMetadata(STUDY_UID),
    ]);
    assert.equal(archive.urls.length, 4, '三个并发调用合计只应发出一次装载的请求');
    assert.equal(a.organized.series.length, 3);
    assert.equal(b.organized.series.length, 3);
    assert.equal(c.organized.series.length, 3);
    assert.equal(query.stats().hits, 2);
    assert.equal(query.stats().misses, 1);
  } finally {
    await archive.close();
  }
});

test('缓存失效后重新发出请求', async () => {
  const archive = await startArchive();
  try {
    const query = makeQuery(archive);
    await query.loadStudyMetadata(STUDY_UID);
    assert.equal(archive.urls.length, 4);
    assert.equal(query.invalidateStudy(STUDY_UID, 'study_updated'), 1);
    assert.equal(query.studyCache.has(STUDY_UID), false);

    const again = await query.loadStudyMetadata(STUDY_UID);
    assert.equal(archive.urls.length, 8, '失效后必须重新装载');
    assert.equal(again.fromCache, false);
    assert.equal(query.stats().invalidations, 1);
  } finally {
    await archive.close();
  }
});

test('台次改期后按台次失效：该台次此前装载的检查全部重新拉取', async () => {
  const archive = await startArchive();
  try {
    const query = makeQuery(archive);
    await query.loadStudyMetadata(STUDY_UID, { caseId: 'C-20261124-01' });
    assert.equal(archive.urls.length, 4);

    const removed = query.invalidateCase('C-20261124-01', 'case_rescheduled');
    assert.equal(removed, 1);
    assert.equal(query.studyCache.has(STUDY_UID), false);

    await query.loadStudyMetadata(STUDY_UID, { caseId: 'C-20261124-01' });
    assert.equal(archive.urls.length, 8);
  } finally {
    await archive.close();
  }
});

test('装载失败不入缓存：归档恢复后重新装载（不把一次抖动变成永久拉黑）', async () => {
  const archive = await startArchive();
  try {
    const query = makeQuery(archive);
    archive.failSeriesOnce();
    await assert.rejects(
      () => query.loadStudyMetadata(STUDY_UID),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /归档|网络|不可达/);
        return true;
      },
    );
    assert.equal(query.studyCache.has(STUDY_UID), false, '失败的装载不得留在缓存里');

    const recovered = await query.loadStudyMetadata(STUDY_UID);
    assert.equal(recovered.organized.series.length, 3);
    assert.equal(query.stats().misses, 2);
  } finally {
    await archive.close();
  }
});

test('序列整理：按可核对字段排序，术前可用序列与派生对象分开', async () => {
  const archive = await startArchive();
  try {
    const query = makeQuery(archive);
    const result = await query.loadStudyMetadata(STUDY_UID);
    const ordered = result.organized.series.map((item) => item.seriesInstanceUid);

    assert.deepEqual(ordered, ['S-CT', 'S-MR', 'S-SR']);
    assert.equal(result.organized.usableCount, 2);
    assert.equal(result.organized.unusableCount, 1);
    assert.equal(result.organized.series[0]?.usable, true);
    assert.equal(result.organized.series[2]?.usable, false);
    assert.match(result.organized.series[2]?.unusableReason ?? '', /派生或报告对象/);
    // 排序依据写进结果对象
    assert.ok(result.organized.sortBasis.fields.length >= 3);
    assert.match(result.organized.sortBasis.excludes, /日期/);
    assert.equal(result.organized.sortBasis.modality_priority.CT, 0);
  } finally {
    await archive.close();
  }
});

test('检查日期不参与排序：带日期与不带日期的序列记录整理结果一致', () => {
  const base = {
    seriesInstanceUid: 'S-CT',
    modality: 'CT',
    seriesDescription: 'CT 骨窗 定位',
    pixelSpacing: '0.5\\0.5',
    sliceThickness: 3,
    numberOfInstances: 3,
  };
  const withDate = summarizeSeries({ ...base, studyDate: '20261120' });
  const withoutDate = summarizeSeries({ ...base });

  const block = (summary: ReturnType<typeof summarizeSeries>): SeriesBlock => ({
    seriesInstanceUid: summary.seriesInstanceUid,
    summary,
    instances: [],
    missingFields: [],
  });

  const a = organizeSeries([block(withDate), block(summarizeSeries({ ...base, seriesInstanceUid: 'S-MR', modality: 'MR' }))]);
  const b = organizeSeries([block(withoutDate), block(summarizeSeries({ ...base, seriesInstanceUid: 'S-MR', modality: 'MR' }))]);

  assert.deepEqual(
    a.series.map((item) => item.seriesInstanceUid),
    b.series.map((item) => item.seriesInstanceUid),
  );
  assert.deepEqual(a.series.map((item) => item.seriesInstanceUid), ['S-CT', 'S-MR']);
});

test('缺像素间距的序列判为不可用并写明缺什么', () => {
  const summary = summarizeSeries({
    seriesInstanceUid: 'S-CT-2',
    modality: 'CT',
    seriesDescription: 'CT 定位',
    sliceThickness: 3,
    numberOfInstances: 3,
  });
  const result = organizeSeries([
    { seriesInstanceUid: 'S-CT-2', summary, instances: [], missingFields: [] },
  ]);
  assert.equal(result.usableCount, 0);
  assert.match(result.series[0]?.unusableReason ?? '', /像素间距/);
});

test('缺 SeriesInstanceUID 的序列判为不可绑定', () => {
  const summary = summarizeSeries({ modality: 'CT', pixelSpacing: '0.5\\0.5', sliceThickness: 3 });
  assert.deepEqual(summary.missingFields, ['seriesInstanceUid']);
  const result = organizeSeries([
    { seriesInstanceUid: '', summary, instances: [], missingFields: [] },
  ]);
  assert.equal(result.series[0]?.usable, false);
  assert.match(result.series[0]?.unusableReason ?? '', /SeriesInstanceUID/);
});

test('并发聚合：逐序列并发拉取后聚合成 preLoadData 与 promises', async () => {
  const archive = await startArchive();
  try {
    const query = makeQuery(archive);
    const result = await query.loadStudyMetadata(STUDY_UID);
    assert.equal(result.aggregate.preLoadData.length, 3);
    assert.equal(result.aggregate.promises.length, 3);
    assert.equal(result.aggregate.failedSeries.length, 0);
    const instances = await Promise.all(result.aggregate.promises);
    assert.equal(instances.reduce((sum, list) => sum + list.length, 0), 7);
    // 实例按序列各自归位
    const ctBlock = result.aggregate.preLoadData.find((block) => block.seriesInstanceUid === 'S-CT');
    assert.equal(ctBlock?.instances.length, 3);
    assert.equal(ctBlock?.instances[0]?.sopInstanceUid, 'S-CT.1');
  } finally {
    await archive.close();
  }
});

test('命中与未命中计数写结构化日志', async () => {
  const lines: string[] = [];
  const logger = createJsonLogger({
    stream: {
      write: (chunk: string) => {
        lines.push(chunk);
      },
    },
    level: 'debug',
  });
  const archive = await startArchive();
  try {
    const query = makeQuery(archive, logger);
    await query.loadStudyMetadata(STUDY_UID);
    await query.loadStudyMetadata(STUDY_UID);

    const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const lookups = records.filter((record) => record.event === 'dicomweb_cache_lookup');
    assert.equal(lookups.length, 2);
    assert.equal(lookups.filter((record) => record.hit === false).length, 1);
    assert.equal(lookups.filter((record) => record.hit === true).length, 1);

    const loaded = records.find((record) => record.event === 'dicomweb_study_loaded');
    assert.ok(loaded);
    assert.equal(loaded.usable_series, 2);
    assert.equal(loaded.unusable_series, 1);
    assert.equal(loaded.failed_series, 0);
    // 令牌与原始 UID 不得进日志
    assert.equal(lines.some((line) => line.includes(TOKEN)), false);
  } finally {
    await archive.close();
  }
});

test('检索键是住院号映射出的归档 PatientID，而不是患者号加日期', async () => {
  const archive = await startArchive();
  try {
    const query = new StudyQuery({
      client: new DicomwebClient({ baseUrl: archive.baseUrl, token: TOKEN, patientIdPrefix: 'P' }),
    });
    const found = await query.searchStudies(' e000123 ');
    assert.equal(found.archivePatientId, 'PE000123');
    assert.equal(found.strategy, 'prefix');
    assert.equal(found.studies.length, 1);
    assert.equal(found.studies[0]?.studyInstanceUid, STUDY_UID);
    assert.match(archive.urls[0] ?? '', /^\/dicom-web\/studies\?PatientID=PE000123$/);
  } finally {
    await archive.close();
  }
});

test('缓存键形如 name:StudyInstanceUID，失效按后缀匹配删除', () => {
  const cache = new StudyMetadataCache({ sourceName: 'archive' });
  assert.equal(cache.keyFor(STUDY_UID), `archive:${STUDY_UID}`);
  const promise = Promise.resolve({ ok: true });
  cache.get(STUDY_UID, async () => promise);
  assert.equal(cache.has(STUDY_UID), true);
  assert.equal(cache.invalidate(STUDY_UID), 1);
  assert.equal(cache.has(STUDY_UID), false);
  assert.equal(cache.invalidate(STUDY_UID), 0);
});
