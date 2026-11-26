#!/usr/bin/env node
/**
 * 缓存命中率报告：把「同一次检查重复调阅」省下多少次归档出站请求写成可核对的数字。
 *
 * 口径：
 * - 场景取骨科一个台次的真实调阅节奏：术者开台前调阅 1 次、术前讨论再打开 1 次、
 *   器械岗核对时再打开 1 次；同台次换一次检查（复查）再调阅 1 次；另两个台次各 1 次；
 * - 每次调阅走完整的检索编排（序列清单 + 逐序列实例清单），出站请求数由归档替身实测；
 * - 归档替身是本机回环 HTTP 服务，不访问任何外部资源；
 * - 台次改期后缓存必须失效（这是本产品的硬要求），报告里单列失效后的重新装载次数。
 *
 * 用法：node scripts/cache-report.ts [--studies 3] [--revisits 3]
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DicomwebClient } from '../server/src/dicomweb/client.ts';
import { StudyQuery } from '../server/src/dicomweb/query.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..');

interface Options {
  studies: number;
  revisits: number;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { studies: 3, revisits: 3 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--studies' && argv[i + 1]) {
      options.studies = Number.parseInt(argv[i + 1], 10);
      i += 1;
    } else if (argv[i] === '--revisits' && argv[i + 1]) {
      options.revisits = Number.parseInt(argv[i + 1], 10);
      i += 1;
    }
  }
  return options;
}

const SERIES_PER_STUDY = 3;
const INSTANCES_PER_SERIES = 30;

/** 起一个本机归档替身：记录真实出站请求数。 */
async function startArchive(studyCount: number): Promise<{ baseUrl: string; requests: () => number; close: () => Promise<void> }> {
  let requestCount = 0;
  const server = createServer((req, res) => {
    requestCount += 1;
    const url = req.url ?? '';
    const send = (payload: unknown): void => {
      res.writeHead(200, { 'content-type': 'application/dicom+json' });
      res.end(JSON.stringify(payload));
    };
    if (url.startsWith('/dicom-web/studies?')) {
      send(
        Array.from({ length: studyCount }, (_, index) => ({
          studyInstanceUid: `1.2.840.10008.1.${index + 1}`,
          studyDate: `2026112${index + 1}`,
          modality: 'CT',
        })),
      );
      return;
    }
    const seriesMatch = /^\/dicom-web\/studies\/([^/]+)\/series$/.exec(url);
    if (seriesMatch) {
      send(
        Array.from({ length: SERIES_PER_STUDY }, (_, index) => ({
          seriesInstanceUid: `${seriesMatch[1]}.S${index + 1}`,
          studyInstanceUid: seriesMatch[1],
          modality: index === 2 ? 'MR' : 'CT',
          seriesDescription: `序列 ${index + 1}`,
          numberOfInstances: INSTANCES_PER_SERIES,
          pixelSpacing: '0.5\\0.5',
          sliceThickness: 3,
        })),
      );
      return;
    }
    const instancesMatch = /^\/dicom-web\/studies\/([^/]+)\/series\/([^/]+)\/instances$/.exec(url);
    if (instancesMatch) {
      const seriesUid = decodeURIComponent(instancesMatch[2] ?? '');
      send(
        Array.from({ length: INSTANCES_PER_SERIES }, (_, index) => ({
          sopInstanceUid: `${seriesUid}.${index + 1}`,
          seriesInstanceUid: seriesUid,
          instanceNumber: index + 1,
        })),
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/dicom-web`,
    requests: () => requestCount,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const archive = await startArchive(options.studies);
  try {
    const query = new StudyQuery({
      client: new DicomwebClient({ baseUrl: archive.baseUrl, token: 'local-report-token' }),
    });

    const firstStudy = '1.2.840.10008.1.1';
    // 同一台次反复调阅：第一次装载，其余命中缓存。
    await query.loadStudyMetadata(firstStudy, { caseId: 'C-REPORT-01' });
    for (let i = 1; i < options.revisits; i += 1) {
      await query.loadStudyMetadata(firstStudy, { caseId: 'C-REPORT-01' });
    }
    // 其余台次各装载一次。
    for (let i = 1; i < options.studies; i += 1) {
      await query.loadStudyMetadata(`1.2.840.10008.1.${i + 1}`, { caseId: `C-REPORT-0${i + 1}` });
    }

    const beforeReschedule = query.stats();
    const requestsBefore = archive.requests();

    // 台次改期：缓存必须失效并重新装载。
    query.invalidateCase('C-REPORT-01', 'case_rescheduled');
    await query.loadStudyMetadata(firstStudy, { caseId: 'C-REPORT-01' });
    const afterReschedule = query.stats();
    const requestsAfter = archive.requests();

    const perLoadRequests = 1 + SERIES_PER_STUDY;
    const report = {
      generated_at: new Date().toISOString(),
      scope: '归档 study 元数据缓存（键 name:StudyInstanceUID，值为 Promise）',
      scenario: {
        studies: options.studies,
        revisits_per_first_case: options.revisits,
        series_per_study: SERIES_PER_STUDY,
        instances_per_series: INSTANCES_PER_SERIES,
        requests_per_full_load: perLoadRequests,
        note: '场景取骨科台次真实调阅节奏：开台前调阅、术前讨论再打开、器械岗核对再打开；另两个台次各调阅一次',
      },
      before_reschedule: {
        hits: beforeReschedule.hits,
        misses: beforeReschedule.misses,
        hit_rate: beforeReschedule.hit_rate,
        saved_outbound_requests: beforeReschedule.saved_outbound_requests,
        actual_outbound_requests: requestsBefore,
      },
      after_reschedule: {
        hits: afterReschedule.hits,
        misses: afterReschedule.misses,
        hit_rate: afterReschedule.hit_rate,
        saved_outbound_requests: afterReschedule.saved_outbound_requests,
        actual_outbound_requests: requestsAfter,
        invalidations: afterReschedule.invalidations,
        note: '台次改期后按台次失效：改期后的重新装载必须重新发请求，不得用改期前的旧影像',
      },
      conclusion: {
        repeated_revisits_saved_requests: beforeReschedule.saved_outbound_requests,
        saved_ratio:
          beforeReschedule.saved_outbound_requests === 0
            ? 0
            : Number(
                (
                  beforeReschedule.saved_outbound_requests /
                  (beforeReschedule.saved_outbound_requests + requestsBefore)
                ).toFixed(4),
              ),
        statement: `同一台次重复调阅 ${options.revisits} 次，省下 ${beforeReschedule.saved_outbound_requests} 次归档出站请求；台次改期后缓存按台次失效，重新装载另发 ${requestsAfter - requestsBefore} 次请求`,
      },
      node_version: process.version,
    };

    mkdirSync(join(PROJECT_ROOT, 'reports'), { recursive: true });
    const outPath = join(PROJECT_ROOT, 'reports', 'cache-hit-rate.json');
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(
      `缓存命中率：命中 ${beforeReschedule.hits} / 未命中 ${beforeReschedule.misses}（命中率 ${(beforeReschedule.hit_rate * 100).toFixed(1)}%）`,
    );
    console.log(
      `同一台次重复调阅省下 ${beforeReschedule.saved_outbound_requests} 次归档出站请求；台次改期后失效并重新装载 ${requestsAfter - requestsBefore} 次请求`,
    );
    console.log('产物：reports/cache-hit-rate.json');
    return 0;
  } finally {
    await archive.close();
  }
}

process.exitCode = await main();
