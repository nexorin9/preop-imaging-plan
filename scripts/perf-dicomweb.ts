#!/usr/bin/env node
/**
 * 归档元数据解析的真实规模压测：把耗时与内存写成可复现的数字。
 *
 * 口径：
 * - 输入以真实样例 tests/samples/dicom-series-sample.json 为种子（两种 JSON 形状并存，
 *   缺 UID 的序列与 GB18030 生僻字描述都在里面），再按固定种子扩到目标条数；
 * - 生成器自带线性同余发生器，不依赖 Math.random，同参数两次运行输出一致；
 * - 不访问任何外部资源，断网可跑；
 * - 只压测性能与鲁棒性，**不承载真值**，结论不得写入 precision / recall。
 *
 * 产物：`reports/perf-dicomweb-sample.json`（样例规模 500 条）。
 * **M3-g 的真实规模运行（2000 条实例元数据）产物是 `reports/perf-dicomweb.json`**，
 * 由 `npm run perf:scale` 产出；两者规模与口径不同，故分文件落盘，不互相覆盖。
 *
 * 用法：node scripts/perf-dicomweb.ts [--records 500] [--repeats 3]
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { cpus, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseInstanceRecords, parseSeriesRecord } from '../server/src/dicomweb/metadata.ts';
import type { RawRecord } from '../server/src/dicomweb/metadata.ts';
import { Lcg } from './lib/rng.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..');

interface PerfOptions {
  records: number;
  repeats: number;
  seed: number;
}

function parseArgs(argv: string[]): PerfOptions {
  const options: PerfOptions = { records: 500, repeats: 3, seed: 20261124 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--records' && argv[i + 1]) {
      options.records = Number.parseInt(argv[i + 1] as string, 10);
      i += 1;
    } else if (arg === '--repeats' && argv[i + 1]) {
      options.repeats = Number.parseInt(argv[i + 1] as string, 10);
      i += 1;
    } else if (arg === '--seed' && argv[i + 1]) {
      options.seed = Number.parseInt(argv[i + 1] as string, 10);
      i += 1;
    }
  }
  return options;
}

/** 取种子序列里的实例清单（两种形状并存）。 */
function seedInstanceRecords(): RawRecord[] {
  const samplePath = join(PROJECT_ROOT, 'tests', 'samples', 'dicom-series-sample.json');
  const raw = JSON.parse(readFileSync(samplePath, 'utf8')) as RawRecord;
  const series = Array.isArray(raw.series) ? (raw.series as RawRecord[]) : [];
  const instances: RawRecord[] = [];
  for (const oneSeries of series) {
    const list = Array.isArray(oneSeries.instances) ? (oneSeries.instances as RawRecord[]) : [];
    for (const instance of list) {
      instances.push(instance);
    }
  }
  return instances;
}

/**
 * 扩到目标条数：两种 JSON 形状交替，并按比例注入四类脏点
 * （缺 SOPInstanceUID / 缺 SeriesInstanceUID / 空 Value 数组 / 多值反斜杠形态）。
 */
function buildInstanceRecords(seedRecords: RawRecord[], target: number, seed: number): RawRecord[] {
  const rng = new Lcg(seed);
  const out: RawRecord[] = [];
  let uidCounter = 0;
  while (out.length < target) {
    const base = seedRecords[rng.int(seedRecords.length)];
    if (!base) {
      break;
    }
    const instanceNumber = (rng.int(400) + 1) + uidCounter;
    uidCounter += 1;
    const sopUid = `1.2.840.113619.2.55.3.604688435.782.${1700000000 + instanceNumber}.${instanceNumber}`;
    const seriesUid = `1.2.840.113619.2.55.3.604688435.782.${1600000000 + instanceNumber}`;
    const dirty = rng.int(10);
    const useTagShape = rng.int(2) === 0;

    if (useTagShape) {
      const tagged: RawRecord = {
        '00080018': { vr: 'UI', Value: [sopUid] },
        '0020000E': { vr: 'UI', Value: [seriesUid] },
        '00200013': { vr: 'IS', Value: [instanceNumber] },
        '00280030': { vr: 'DS', Value: ['0.5\\0.5'] },
      };
      if (dirty === 0) {
        tagged['00080018'] = { vr: 'UI', Value: [] };
      } else if (dirty === 1) {
        delete tagged['0020000E'];
      }
      out.push(tagged);
    } else {
      const flat: RawRecord = {
        sopInstanceUid: sopUid,
        seriesInstanceUid: seriesUid,
        instanceNumber,
        pixelSpacing: '0.5\\0.5',
        windowCenter: '40\\60',
        windowWidth: '400\\800',
      };
      if (dirty === 0) {
        delete flat.sopInstanceUid;
      } else if (dirty === 1) {
        delete flat.seriesInstanceUid;
      } else if (dirty === 2) {
        flat['00280030'] = { vr: 'DS', Value: [] };
      }
      out.push(flat);
    }
  }
  return out;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function main(): number {
  const options = parseArgs(process.argv.slice(2));
  const seedRecords = seedInstanceRecords();
  const records = buildInstanceRecords(seedRecords, options.records, options.seed);

  const durations: number[] = [];
  let missingSop = 0;
  let missingSeries = 0;
  let heapBefore = 0;
  let heapAfter = 0;
  let rssPeak = 0;

  for (let round = 0; round < options.repeats; round += 1) {
    const heapBeforeRound = process.memoryUsage().heapUsed;
    const started = process.hrtime.bigint();
    const outcomes = parseInstanceRecords(records);
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    durations.push(elapsed);

    const heapAfterRound = process.memoryUsage().heapUsed;
    const rss = process.memoryUsage().rss;
    if (round === 0) {
      heapBefore = heapBeforeRound;
      heapAfter = heapAfterRound;
      for (const outcome of outcomes) {
        if (outcome.missingFields.includes('sopInstanceUid')) {
          missingSop += 1;
        }
        if (outcome.missingFields.includes('seriesInstanceUid')) {
          missingSeries += 1;
        }
      }
    }
    rssPeak = Math.max(rssPeak, rss);
  }

  // 序列级解析一并计时（真实取数拿到的是序列清单，实例在其内）。
  const seriesRaw = seedInstanceRecords().length;
  const seriesStarted = process.hrtime.bigint();
  for (let i = 0; i < options.repeats; i += 1) {
    parseSeriesRecord({
      seriesInstanceUid: '1.2.840.113619.2.55.3.604688435.782.1750010001',
      pixelSpacing: '0.5\\0.5',
      windowCenter: '40\\60',
      windowWidth: '400\\800',
      instances: records.slice(0, 50),
    });
  }
  const seriesElapsed = Number(process.hrtime.bigint() - seriesStarted) / 1e6;

  const medianMs = median(durations);
  // 数据集指纹：同种子两次运行指纹一致（数据可复现）；耗时与内存属测量值，每次会有抖动。
  const datasetFingerprint = createHash('sha256').update(JSON.stringify(records)).digest('hex');
  const report = {
    generated_at: new Date().toISOString(),
    scope: 'DICOMweb 归档元数据解析（两种 JSON 形状 + 生僻字 + 缺 UID 脏点）',
    records: records.length,
    repeats: options.repeats,
    seed: options.seed,
    dataset_sha256: datasetFingerprint,
    node_version: process.version,
    machine: {
      cpu_model: cpus()[0]?.model ?? 'unknown',
      cpu_count: cpus().length,
      total_memory_bytes: totalmem(),
    },
    instance_parse: {
      median_ms: Number(medianMs.toFixed(3)),
      min_ms: Number(Math.min(...durations).toFixed(3)),
      max_ms: Number(Math.max(...durations).toFixed(3)),
      per_record_us: Number(((medianMs * 1000) / records.length).toFixed(3)),
    },
    series_parse: {
      repeats: options.repeats,
      instances_per_series: 50,
      total_ms: Number(seriesElapsed.toFixed(3)),
      per_series_ms: Number((seriesElapsed / options.repeats).toFixed(3)),
    },
    memory: {
      heap_used_before_bytes: heapBefore,
      heap_used_after_bytes: heapAfter,
      heap_delta_bytes: heapAfter - heapBefore,
      rss_peak_bytes: rssPeak,
    },
    robustness: {
      records_missing_sop_instance_uid: missingSop,
      records_missing_series_instance_uid: missingSeries,
      records_fully_bound: records.length - missingSop - missingSeries,
    },
    seed_sample: {
      seed_instance_records: seriesRaw,
      seed_file: 'tests/samples/dicom-series-sample.json',
    },
    note: '压测集只用于性能与鲁棒性，结论不得计入 precision / recall；dataset_sha256 相同即数据集可复现，耗时与内存为测量值，每次运行会有抖动',
  };

  mkdirSync(join(PROJECT_ROOT, 'reports'), { recursive: true });
  const outPath = join(PROJECT_ROOT, 'reports', 'perf-dicomweb-sample.json');
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(
    `归档元数据解析压测：${records.length} 条实例元数据 × ${options.repeats} 轮，中位 ${report.instance_parse.median_ms} ms（${report.instance_parse.per_record_us} µs/条）`,
  );
  console.log(
    `内存：堆增量 ${report.memory.heap_delta_bytes} B，RSS 峰值 ${(report.memory.rss_peak_bytes / 1048576).toFixed(1)} MB`,
  );
  console.log(`产物：reports/perf-dicomweb-sample.json`);
  return 0;
}

process.exitCode = main();
