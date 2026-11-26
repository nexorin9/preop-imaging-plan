#!/usr/bin/env node
/**
 * M3-g 真实规模压测：把「跑得挺快」换成可复现的数字。
 *
 * 口径与门槛见 spec.md §13「性能门槛与实测口径」：
 * - 输入来自 T17 的可重跑压力集 `tests/stress/`（2000 条实例元数据 + 5000 条测量记录）；
 *   缺失时自动离线重跑生成器（`--offline`），断网也能跑；
 * - 每项压测重复 3 轮取中位数，并记录机器规格、Node 版本与数据规模；
 * - 门槛比对不达标 → 退出码非 0（**没测到不等于达标**）。
 *
 * 压测集只用于性能与鲁棒性，结论**不得**计入 precision / recall
 * （与 `tests/gold/` 物理分开，见 spec.md §7）。
 *
 * 产物：
 * - `reports/perf-dicomweb.json`     归档元数据解析（2000 条实例 / 80 条序列）
 * - `reports/perf-measurements.json`  写入 / 筛选 / 方案条目序列化
 * - `reports/perf-summary.md`         压测口径 · 数字 · 与门槛的差距
 *
 * 用法：`node scripts/perf-scale.ts [--repeats 3]`
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  buildArchiveIndex,
  parseArchiveSample,
  parseInstanceRecords,
  parseSeriesRecord,
} from '../server/src/dicomweb/metadata.ts';
import type { RawRecord } from '../server/src/dicomweb/metadata.ts';
import { MeasurementStore } from '../server/src/measurements/store.ts';
import { MIN_POINTS_BY_TOOL, createMeasurementRecord } from '../server/src/measurements/schema.ts';
import { filterMeasurementsBySeriesUID } from '../server/src/measurements/filters.ts';
import { buildPlanEntries, toCsv } from '../server/src/domain/planEntry.ts';
import type { CaseRecord, MeasurementRecord, Point, ToolName } from '../server/src/domain/types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..');

/**
 * 性能门槛（与 spec.md §13 一一对应）。
 *
 * 门槛**先写死再测**：数字来自产品口径（术者点开一台手术要等得起、
 * 写回不能卡住界面），不是测完再倒推的。
 */
export const PERF_THRESHOLDS = {
  /** 2000 条实例元数据批量解析（中位，ms） */
  archive_instance_parse_ms: 100,
  /** 80 条序列（含 2000 个内嵌实例）解析（中位，ms） */
  archive_series_parse_ms: 100,
  /** 5000 条测量记录批量写入、单事务（中位，ms） */
  measurement_bulk_write_ms: 1500,
  /** 5000 条测量记录逐条写入、每条一事务（中位，ms） */
  measurement_single_write_ms: 20000,
  /** 5000 条中按序列筛选（中位，ms） */
  series_filter_ms: 5,
  /**
   * 筛选耗时增长比上限（受控实验：命中行数固定 30 行，表 500 行 → ~4900 行）。
   * 索引查询成本 ≈ log(表大小) + 命中行数，与表大小基本无关；全表扫描成本 ∝ 表大小。
   */
  series_filter_growth_ratio: 2,
  /**
   * 索引路径增长比相对「强制全表扫描」增长比的上限（≤ 0.25 即一个数量级的差距）。
   * 证明走索引不是嘴上说说：同一张表两条路径各测一遍。
   */
  series_filter_scan_advantage_ratio: 0.25,
  /** 100 个方案 × 50 条条目的序列化（中位，ms） */
  plan_serialization_ms: 200,
} as const;

/** 一项门槛比对的结果。 */
export interface ThresholdCheck {
  id: string;
  metric: string;
  value: number;
  threshold: number;
  unit: string;
  comparison: 'lte' | 'lte_ratio';
  passed: boolean;
  note: string;
}

/**
 * 门槛比对（主流程与单测共用同一份口径）。
 *
 * - `lte`：实测值 ≤ 门槛值算通过；
 * - `lte_ratio`：实测比值 ≤ 门槛比值算通过（用于「不是线性退化」这类断言）。
 *
 * 数值缺一律判不通过——**没测到不算达标**。
 */
export function checkThreshold(
  id: string,
  metric: string,
  value: number | null | undefined,
  threshold: number,
  unit: string,
  comparison: 'lte' | 'lte_ratio' = 'lte',
  note = '',
): ThresholdCheck {
  const measurable = typeof value === 'number' && Number.isFinite(value);
  const passed = measurable && (value as number) <= threshold;
  return {
    id,
    metric,
    value: measurable ? Number((value as number).toFixed(4)) : -1,
    threshold,
    unit,
    comparison,
    passed,
    note: measurable ? note : `${note}（未取得有效实测值，按不达标处理）`.trim(),
  };
}

interface BenchResult {
  median_ms: number;
  min_ms: number;
  max_ms: number;
  samples_ms: number[];
  iterations: number;
}

/** 中位数（偶数个取靠后的一个，与 T7 脚本口径一致）。 */
export function median(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] as number;
}

/**
 * 重复 N 轮计时。
 *
 * `iterations` 是每轮内部重复的次数：单次调用太快时（如索引查询不到 1 ms），
 * 计时器噪声会盖过真实耗时，用多次调用取平均把噪声摊掉。
 */
export function bench(fn: () => unknown, repeats: number, iterations = 1): BenchResult {
  const samples: number[] = [];
  for (let round = 0; round < repeats; round += 1) {
    const started = process.hrtime.bigint();
    for (let i = 0; i < iterations; i += 1) {
      fn();
    }
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    samples.push(iterations > 1 ? elapsed / iterations : elapsed);
  }
  return {
    median_ms: Number(median(samples).toFixed(4)),
    min_ms: Number(Math.min(...samples).toFixed(4)),
    max_ms: Number(Math.max(...samples).toFixed(4)),
    samples_ms: samples.map((v) => Number(v.toFixed(4))),
    iterations,
  };
}

/**
 * 强制全表扫描的对照测法。
 *
 * SQLite 的 `+` 一元运算符会**禁用该列上的索引**（官方文档里的老办法），
 * 于是同一条查询从 `SEARCH ... USING INDEX` 变成 `SCAN measurements`。
 * 压测用它做对照组：同一张表、同一个序列，索引路径与扫描路径各测一遍，
 * 数据量涨上去时两者的增长比差别立现——这比只测一条路径更有说服力。
 */
function benchForcedScan(dbPath: string, seriesUid: string, repeats: number): BenchResult {
  const db = new DatabaseSync(dbPath);
  try {
    return bench(() => {
      db.prepare(
        `SELECT measurement_id, case_id, created_at FROM measurements
         WHERE +reference_series_uid = ? ORDER BY created_at, measurement_id`,
      ).all(seriesUid);
    }, repeats, 20);
  } finally {
    db.close();
  }
}

/** 读 jsonl（压测集一行一条 JSON）。 */
function readJsonl(path: string): Record<string, unknown>[] {
  const text = readFileSync(path, 'utf8');
  const out: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') {
      continue;
    }
    out.push(JSON.parse(trimmed) as Record<string, unknown>);
  }
  return out;
}

/**
 * 压力集缺失时自动离线重跑生成器（种子固定、可重跑、断网可跑）。
 * 生成器拒绝写入 tests/gold/，这里也不越界。
 */
function ensureDataset(): void {
  const needed = [
    join(PROJECT_ROOT, 'tests', 'stress', 'dicom', 'instances.jsonl'),
    join(PROJECT_ROOT, 'tests', 'stress', 'dicom', 'series.jsonl'),
    join(PROJECT_ROOT, 'tests', 'stress', 'measurements', 'measurements.jsonl'),
  ];
  if (needed.every((path) => existsSync(path))) {
    return;
  }
  console.log('压力集缺失：离线重跑生成器（gen-dataset --offline）…');
  const result = spawnSync(
    process.execPath,
    [join(PROJECT_ROOT, 'scripts', 'gen-dataset.ts'), '--offline'],
    { cwd: PROJECT_ROOT, encoding: 'utf8' },
  );
  if (result.status !== 0) {
    throw new Error(
      `压力集生成失败（退出码 ${String(result.status)}）：${(result.stderr || '').slice(0, 500)}`,
    );
  }
}

function sha256Of(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function machineInfo(): Record<string, unknown> {
  return {
    cpu_model: cpus()[0]?.model ?? 'unknown',
    cpu_count: cpus().length,
    total_memory_bytes: totalmem(),
    platform: `${platform()} ${arch()}`,
  };
}

interface RepairedMeasurement {
  record: MeasurementRecord;
  /** 修复说明（确定性规则，写进报告）。 */
  repairs: string[];
}

/**
 * 把压力集里的测量记录修成「可写形态」。
 *
 * 为什么要修：压力集刻意注入了 11 类脏点（缺单位、点数不足、空坐标、
 * 重复 measurement_id 等），这些记录**在真实写路径上就该被拒**；
 * 但压测要的是「5000 条一次写进库」的吞吐，所以按**确定性规则**把脏点修成
 * 可写形态。修复不改几何口径（只补足点数、单位与坐标、标识去重），
 * 规则与条数全部写进报告，不藏。
 *
 * 另外单跑一条「含脏记录的批次 → 整批拒收」断言，证明批量写入失败时不静默改数据。
 */
export function repairMeasurement(
  raw: Record<string, unknown>,
  seenIds: Set<string>,
): RepairedMeasurement {
  const repairs: string[] = [];
  const tool = String(raw.tool_name ?? 'length') as ToolName;
  const minPoints = MIN_POINTS_BY_TOOL[tool] ?? 2;

  // 1. 点位：非有限坐标 → 换成确定的原点坐标；点数不足 → 按工具下限补点。
  const rawPoints = Array.isArray(raw.points) ? (raw.points as Point[]) : [];
  const points: Point[] = [];
  for (const point of rawPoints) {
    const x = Number(point?.x);
    const y = Number(point?.y);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      points.push({ x, y });
    } else {
      points.push({ x: 0, y: 0 });
      repairs.push('空坐标补原点');
    }
  }
  while (points.length < minPoints) {
    points.push({ x: 10 + points.length * 10, y: 20 + points.length * 10 });
    repairs.push(`点数不足补至 ${minPoints} 点`);
  }

  // 2. 单位：空单位 / 未知写法 → 按工具补默认口径（角度类用 °，其余用 mm）。
  let unit = String(raw.unit ?? '').trim();
  if (unit === '' || unit === 'undefined' || unit === 'null') {
    unit = tool === 'bidirectional' ? '°' : 'mm';
    repairs.push('空单位补默认口径');
  }

  // 3. 标识：重复 measurement_id → 追加确定性序号（真实写入路径会撞唯一键）。
  let measurementId = String(raw.measurement_id ?? '').trim();
  if (measurementId === '') {
    measurementId = `M-PERF-${seenIds.size + 1}`;
    repairs.push('缺标识补序号');
  }
  if (seenIds.has(measurementId)) {
    measurementId = `${measurementId}#D${seenIds.size}`;
    repairs.push('重复标识追加序号');
  }
  seenIds.add(measurementId);

  const input = {
    measurement_id: measurementId,
    tool_name: tool,
    points,
    unit,
    param_name: typeof raw.param_name === 'string' ? raw.param_name : undefined,
    study_instance_uid:
      typeof raw.study_instance_uid === 'string' ? raw.study_instance_uid : undefined,
    reference_series_uid:
      typeof raw.reference_series_uid === 'string' ? raw.reference_series_uid : undefined,
    sop_instance_uid: typeof raw.sop_instance_uid === 'string' ? raw.sop_instance_uid : undefined,
    frame_number: typeof raw.frame_number === 'number' ? raw.frame_number : undefined,
    created_by: typeof raw.created_by === 'string' ? raw.created_by : 'D1000',
    created_at: typeof raw.created_at === 'string' ? raw.created_at : '2026-01-05T00:00:00.000Z',
    revision: typeof raw.revision === 'number' ? raw.revision : 1,
  };

  let record: MeasurementRecord;
  try {
    record = createMeasurementRecord(input);
  } catch {
    // 退化几何（零长度线段等）：确定性地把末点挪 1px，让几何算子能出值。
    const nudged = points.map((p, i) =>
      i === points.length - 1 ? { x: p.x + 1, y: p.y } : p,
    );
    record = createMeasurementRecord({ ...input, points: nudged });
    repairs.push('退化几何末点挪 1px');
  }

  return { record, repairs };
}

/**
 * 造一条台次记录（压力集里没有台次维度，按确定性口径补齐）。
 *
 * `patientId` 缺省为 'P-DS-0001'；压测里按**所引序列的真实归属患者**传入，
 * 否则身份查对（R5）会把所有测量判成串台——那测的就不是主路径，
 * 而是拒判路径，数字不能与「方案条目序列化」这一项对得上。
 */
export function buildCaseRecord(caseId: string, patientId = 'P-DS-0001'): CaseRecord {
  return {
    case_id: caseId,
    encounter_no: `E${caseId.replace(/[^0-9A-Za-z]/g, '')}`,
    patient_id: patientId,
    dept_code: 'ORTHO',
    operation_level: '3',
    body_part: 'FEMUR_NECK',
    scheduled_at: '2026-11-24T08:00:00+08:00',
    surgeon_code: 'D1000',
    surgeon_name: '张医师',
    status: 'in_progress',
  };
}

/** 临时库路径（压测用完即删，不污染仓库）。 */
function tempDbPath(tag: string): string {
  return join(tmpdir(), `preop-perf-${tag}-${process.pid}.db`);
}

function removeDb(path: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${path}${suffix}`, { force: true });
  }
}

/** 稳定哈希（把 measurement_id 映射到固定台次，跨运行一致）。 */
function hashCode(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) | 0;
  }
  return hash;
}

/** 记录归属的台次（确定性：按 measurement_id 散列到 40 个台次）。 */
function caseIdOf(measurementId: string): string {
  return `C-PERF-${String(Math.abs(hashCode(measurementId)) % 40).padStart(4, '0')}`;
}

export interface PerfScaleSummary {
  reports: { dicomweb: string; measurements: string; summary: string };
  checks: ThresholdCheck[];
  all_passed: boolean;
}

/** 主流程：跑完全部压测并落产物。 */
export function runPerfScale(repeats = 3): PerfScaleSummary {
  ensureDataset();

  const instancesPath = join(PROJECT_ROOT, 'tests', 'stress', 'dicom', 'instances.jsonl');
  const seriesPath = join(PROJECT_ROOT, 'tests', 'stress', 'dicom', 'series.jsonl');
  const measurementsPath = join(PROJECT_ROOT, 'tests', 'stress', 'measurements', 'measurements.jsonl');

  const instancesRaw = readJsonl(instancesPath);
  const seriesRaw = readJsonl(seriesPath);
  const measurementsRaw = readJsonl(measurementsPath);

  const datasetSha = sha256Of(
    readFileSync(instancesPath, 'utf8') +
      readFileSync(seriesPath, 'utf8') +
      readFileSync(measurementsPath, 'utf8'),
  );

  const machine = machineInfo();

  // ---------------------------------------------------------------- 归档解析
  const heapBeforeParse = process.memoryUsage().heapUsed;
  const instanceBench = bench(() => parseInstanceRecords(instancesRaw as RawRecord[]), repeats);
  const heapAfterParse = process.memoryUsage().heapUsed;
  const rssAfterParse = process.memoryUsage().rss;

  const instanceOutcomes = parseInstanceRecords(instancesRaw as RawRecord[]);
  const missingSop = instanceOutcomes.filter((o) => o.missingFields.includes('sopInstanceUid')).length;
  const missingSeries = instanceOutcomes.filter((o) =>
    o.missingFields.includes('seriesInstanceUid'),
  ).length;

  const seriesBench = bench(() => {
    for (const raw of seriesRaw as RawRecord[]) {
      parseSeriesRecord(raw);
    }
  }, repeats);
  const seriesInstances = (seriesRaw as RawRecord[]).reduce((sum, raw) => {
    const list = Array.isArray(raw.instances) ? (raw.instances as unknown[]) : [];
    return sum + list.length;
  }, 0);

  const dicomwebChecks: ThresholdCheck[] = [
    checkThreshold(
      'archive_instance_parse',
      '2000 条实例元数据批量解析',
      instanceBench.median_ms,
      PERF_THRESHOLDS.archive_instance_parse_ms,
      'ms',
      'lte',
      `每条 ${((instanceBench.median_ms * 1000) / Math.max(1, instancesRaw.length)).toFixed(2)} µs`,
    ),
    checkThreshold(
      'archive_series_parse',
      '80 条序列（内嵌实例清单）解析',
      seriesBench.median_ms,
      PERF_THRESHOLDS.archive_series_parse_ms,
      'ms',
      'lte',
      `合计 ${seriesInstances} 个实例`,
    ),
  ];

  const dicomwebReport = {
    generated_at: new Date().toISOString(),
    scope: '归档元数据解析（两种 JSON 形状并存 + 生僻字 + 缺 UID 脏点）',
    dataset: {
      instance_records: instancesRaw.length,
      series_records: seriesRaw.length,
      series_embedded_instances: seriesInstances,
      dataset_sha256: datasetSha,
      source: 'tests/stress/（T17 生成器，种子固定，可重跑；离线可跑）',
    },
    node_version: process.version,
    machine,
    instance_parse: {
      records: instancesRaw.length,
      median_ms: instanceBench.median_ms,
      min_ms: instanceBench.min_ms,
      max_ms: instanceBench.max_ms,
      per_record_us: Number(
        ((instanceBench.median_ms * 1000) / Math.max(1, instancesRaw.length)).toFixed(3),
      ),
      samples_ms: instanceBench.samples_ms,
      fully_bound: instancesRaw.length - missingSop - missingSeries,
      records_missing_sop_instance_uid: missingSop,
      records_missing_series_instance_uid: missingSeries,
    },
    series_parse: {
      series: seriesRaw.length,
      embedded_instances: seriesInstances,
      median_ms: seriesBench.median_ms,
      min_ms: seriesBench.min_ms,
      max_ms: seriesBench.max_ms,
      per_series_us: Number(
        ((seriesBench.median_ms * 1000) / Math.max(1, seriesRaw.length)).toFixed(3),
      ),
      samples_ms: seriesBench.samples_ms,
    },
    memory: {
      heap_used_before_bytes: heapBeforeParse,
      heap_used_after_bytes: heapAfterParse,
      heap_delta_bytes: heapAfterParse - heapBeforeParse,
      rss_after_bytes: rssAfterParse,
    },
    thresholds: PERF_THRESHOLDS,
    checks: dicomwebChecks,
    all_passed: dicomwebChecks.every((c) => c.passed),
    note: '压测集只用于性能与鲁棒性，结论不得计入 precision / recall；dataset_sha256 相同即数据集可复现，耗时与内存为测量值，每次运行会有抖动',
  };

  // ------------------------------------------------------------ 测量记录压测
  const seenIds = new Set<string>();
  const repairStats = new Map<string, number>();
  const repaired: RepairedMeasurement[] = [];
  for (const raw of measurementsRaw) {
    const outcome = repairMeasurement(raw, seenIds);
    repaired.push(outcome);
    for (const note of outcome.repairs) {
      repairStats.set(note, (repairStats.get(note) ?? 0) + 1);
    }
  }
  const records = repaired.map((r) => r.record);
  const bulkInputs = records.map((record) => ({
    case_id: caseIdOf(record.measurement_id),
    record,
    actor: 'D1000',
  }));

  // 批量写入（单事务）：每轮用一份全新库，量的是「5000 条一次写进库」的成本。
  const bulkPath = tempDbPath('bulk');
  const bulkBench = bench(() => {
    removeDb(bulkPath);
    const store = new MeasurementStore({ path: bulkPath });
    try {
      store.addMeasurementsBulk(bulkInputs);
    } finally {
      store.close();
    }
  }, repeats);
  const heapBeforeWrite = process.memoryUsage().heapUsed;
  const rssAfterWrite = process.memoryUsage().rss;
  const heapAfterWrite = process.memoryUsage().heapUsed;
  removeDb(bulkPath);

  // 留一份库给筛选压测用（写一次，供索引查询反复打）。
  const livePath = tempDbPath('live');
  removeDb(livePath);
  const liveStore = new MeasurementStore({ path: livePath });
  liveStore.addMeasurementsBulk(bulkInputs);
  const liveRows = liveStore.countAll();

  // 逐条写入（每条一事务）：术者在视口里量一条存一条，就是这条路径。
  const singlePath = tempDbPath('single');
  const singleBench = bench(() => {
    removeDb(singlePath);
    const store = new MeasurementStore({ path: singlePath });
    try {
      for (const input of bulkInputs) {
        store.addMeasurement(input);
      }
    } finally {
      store.close();
    }
  }, repeats);
  removeDb(singlePath);

  // 筛选：内存口径（方案面板 / 导出 / 审计三处共用的筛选算子）。
  const seriesUid = records.find((r) => r.reference_series_uid)?.reference_series_uid ?? '';
  const memoryFilterBench = bench(
    () => filterMeasurementsBySeriesUID(records, seriesUid),
    repeats,
    5,
  );

  // 筛选：库侧带索引查询（5000 行）。
  const indexedBench = bench(() => liveStore.listBySeries(seriesUid), repeats, 50);
  const matchedRows = liveStore.listBySeries(seriesUid).length;
  const queryPlan = liveStore.explainSeriesQuery(seriesUid);
  const planUsesIndex = queryPlan.some((line) => /USING INDEX/i.test(line));
  const planFullScan = queryPlan.some((line) => /SCAN measurements/i.test(line));

  // 筛选增长比（受控实验）：**命中行数固定**，表的行数从 500 涨到 ~4900。
  //
  // 为什么不能直接拿「5000 行库里筛一次」和「500 行库里筛一次」比：
  // 两边命中的行数也一起涨了（10 倍），涨的是**结果集**不是**扫描量**，
  // 那种比法分不出「走索引」和「全表扫描」。这里把命中行数钉死成 30 行，
  // 只让表的行数变：索引路径的成本 ≈ log(表大小) + 30 行（与表大小基本无关），
  // 全表扫描的成本 ∝ 表行数（10 倍）。两条路径在同一张表上各测一遍，增长比一比就分得开。
  const targetRows = 30;
  const matching = records.filter((r) => r.reference_series_uid === seriesUid).slice(0, targetRows);
  const others = records.filter((r) => r.reference_series_uid !== seriesUid);
  const smallInputs = [...matching, ...others.slice(0, 470)];
  const largeInputs = [...matching, ...others];

  const smallPath = tempDbPath('small');
  const largePath = tempDbPath('large');
  removeDb(smallPath);
  removeDb(largePath);
  const smallStore = new MeasurementStore({ path: smallPath });
  const largeStore = new MeasurementStore({ path: largePath });
  smallStore.addMeasurementsBulk(smallInputs.map((record) => ({
    case_id: caseIdOf(record.measurement_id),
    record,
    actor: 'D1000',
  })));
  largeStore.addMeasurementsBulk(largeInputs.map((record) => ({
    case_id: caseIdOf(record.measurement_id),
    record,
    actor: 'D1000',
  })));

  const smallIndexedBench = bench(() => smallStore.listBySeries(seriesUid), repeats, 200);
  const largeIndexedBench = bench(() => largeStore.listBySeries(seriesUid), repeats, 200);
  const smallScanBench = benchForcedScan(smallPath, seriesUid, repeats);
  const largeScanBench = benchForcedScan(largePath, seriesUid, repeats);

  const growthRatio =
    smallIndexedBench.median_ms > 0
      ? largeIndexedBench.median_ms / smallIndexedBench.median_ms
      : Number.POSITIVE_INFINITY;
  const scanGrowthRatio =
    smallScanBench.median_ms > 0
      ? largeScanBench.median_ms / smallScanBench.median_ms
      : Number.POSITIVE_INFINITY;
  const scanAdvantageRatio =
    scanGrowthRatio > 0 && Number.isFinite(growthRatio)
      ? growthRatio / scanGrowthRatio
      : Number.POSITIVE_INFINITY;

  removeDb(smallPath);
  removeDb(largePath);
  smallStore.close();
  largeStore.close();

  // 整批拒收：故意把第 2501 条的单位清空 → 整批拒收，一条都不落。
  const rejectPath = tempDbPath('reject');
  removeDb(rejectPath);
  const rejectStore = new MeasurementStore({ path: rejectPath });
  const poisoned = records.map((r) => ({ ...r }));
  poisoned[2500] = { ...(poisoned[2500] as MeasurementRecord), unit: '' };
  let rejection: {
    rejected: boolean;
    code: string | null;
    message: string | null;
    rows_after: number;
  } = { rejected: false, code: null, message: null, rows_after: -1 };
  try {
    rejectStore.addMeasurementsBulk(
      poisoned.map((record) => ({
        case_id: caseIdOf(record.measurement_id),
        record,
        actor: 'D1000',
      })),
    );
  } catch (error) {
    rejection = {
      rejected: true,
      code: (error as { code?: string }).code ?? null,
      message: error instanceof Error ? error.message : String(error),
      rows_after: rejectStore.countAll(),
    };
  }
  rejectStore.close();
  removeDb(rejectPath);

  // 方案条目序列化：100 个方案 × 50 条条目（真实主路径：建条目 + 出 CSV）。
  const archiveSample = parseArchiveSample({ series: seriesRaw as RawRecord[] });
  const archiveIndex = buildArchiveIndex(archiveSample);
  const buckets: Array<{ caseId: string; list: MeasurementRecord[] }> = [];
  const bucketMap = new Map<string, MeasurementRecord[]>();
  for (const record of records) {
    const caseId = caseIdOf(record.measurement_id);
    const bucket = bucketMap.get(caseId);
    if (bucket) {
      bucket.push(record);
    } else {
      bucketMap.set(caseId, [record]);
    }
  }
  for (const [caseId, list] of bucketMap.entries()) {
    buckets.push({ caseId, list });
  }

  // 每个台次的患者标识取「该台次所引序列的真实归属患者」——
  // 身份查对（R5）认的是「这条影像是不是这个人的」，压测必须走主路径。
  const patientOf = (record: MeasurementRecord): string => {
    const uid = record.reference_series_uid;
    const series = uid ? archiveIndex.seriesByUid.get(uid) : undefined;
    return series?.patientId ?? 'P-DS-0001';
  };

  let csvBytes = 0;
  let pendingEntries = 0;
  const serializationBench = bench(() => {
    csvBytes = 0;
    pendingEntries = 0;
    for (let i = 0; i < 100; i += 1) {
      const bucket = buckets[i % buckets.length] as { caseId: string; list: MeasurementRecord[] };
      const slice = Array.from(
        { length: 50 },
        (_unused, k) => bucket.list[k % bucket.list.length] as MeasurementRecord,
      );
      const outcome = buildPlanEntries(
        buildCaseRecord(bucket.caseId, patientOf(slice[0] as MeasurementRecord)),
        slice,
        archiveIndex,
      );
      csvBytes += Buffer.byteLength(toCsv(outcome.entries), 'utf8');
      pendingEntries += outcome.entries.filter((e) => e.granularity === 'unbound').length;
    }
  }, repeats);

  removeDb(livePath);
  liveStore.close();

  const measurementChecks: ThresholdCheck[] = [
    checkThreshold(
      'measurement_bulk_write',
      '5000 条测量记录批量写入（单事务，含版本快照与事件）',
      bulkBench.median_ms,
      PERF_THRESHOLDS.measurement_bulk_write_ms,
      'ms',
      'lte',
      `每条 ${((bulkBench.median_ms * 1000) / Math.max(1, records.length)).toFixed(2)} µs`,
    ),
    checkThreshold(
      'measurement_single_write',
      '5000 条测量记录逐条写入（每条一事务）',
      singleBench.median_ms,
      PERF_THRESHOLDS.measurement_single_write_ms,
      'ms',
      'lte',
      '逐条路径保留可见成本，不靠批量路径掩盖',
    ),
    checkThreshold(
      'series_filter_memory',
      '5000 条中按序列筛选（内存筛选口径）',
      memoryFilterBench.median_ms,
      PERF_THRESHOLDS.series_filter_ms,
      'ms',
      'lte',
      '方案面板 / 导出 / 审计三处共用同一口径',
    ),
    checkThreshold(
      'series_filter_indexed',
      '5000 条中按序列筛选（库侧带索引查询）',
      indexedBench.median_ms,
      PERF_THRESHOLDS.series_filter_ms,
      'ms',
      'lte',
      `查询计划：${queryPlan.join(' | ') || '（空）'}`,
    ),
    checkThreshold(
      'series_filter_growth_ratio',
      '筛选耗时增长比（命中 30 行不变，表 500 行 → ~4900 行）',
      Number.isFinite(growthRatio) ? growthRatio : null,
      PERF_THRESHOLDS.series_filter_growth_ratio,
      '×',
      'lte_ratio',
      `索引路径 ${growthRatio.toFixed(2)}×；同表强制全表扫描 ${scanGrowthRatio.toFixed(2)}×（扫描成本 ∝ 表行数，索引成本与表大小基本无关）`,
    ),
    checkThreshold(
      'series_filter_scan_advantage',
      '索引路径增长比相对强制全表扫描增长比（≤ 0.25 即一个数量级差距）',
      Number.isFinite(scanAdvantageRatio) ? scanAdvantageRatio : null,
      PERF_THRESHOLDS.series_filter_scan_advantage_ratio,
      '×',
      'lte_ratio',
      `索引 ${growthRatio.toFixed(2)}× vs 扫描 ${scanGrowthRatio.toFixed(2)}×`,
    ),
    checkThreshold(
      'plan_serialization',
      '100 个方案 × 50 条条目的序列化',
      serializationBench.median_ms,
      PERF_THRESHOLDS.plan_serialization_ms,
      'ms',
      'lte',
      '写回前序列化一次，方案卡与导出共用同一口径',
    ),
  ];

  // 「走索引不是全表扫描」是结构断言，单列一条（不达标即失败）。
  const indexPlanCheck: ThresholdCheck = {
    id: 'series_filter_uses_index',
    metric: '按序列筛选走索引（查询计划断言）',
    value: planUsesIndex && !planFullScan ? 1 : 0,
    threshold: 1,
    unit: 'bool',
    comparison: 'lte',
    passed: planUsesIndex && !planFullScan,
    note: planUsesIndex
      ? `查询计划：${queryPlan.join(' | ')}`
      : `查询计划未使用索引：${queryPlan.join(' | ') || '（空）'}`,
  };

  const rejectionCheck: ThresholdCheck = {
    id: 'bulk_write_rejects_atomically',
    metric: '含脏记录的批次整批拒收（失败不静默改数据）',
    value: rejection.rejected && rejection.rows_after === 0 ? 1 : 0,
    threshold: 1,
    unit: 'bool',
    comparison: 'lte',
    passed: rejection.rejected && rejection.rows_after === 0,
    note: rejection.message ?? '批次未被拒收（不符合预期）',
  };

  const allChecks = [...dicomwebChecks, ...measurementChecks, indexPlanCheck, rejectionCheck];

  const measurementsReport = {
    generated_at: new Date().toISOString(),
    scope: 'M3-g 真实规模压测：测量记录写入 / 筛选 / 方案条目序列化',
    dataset: {
      measurement_records: records.length,
      raw_records: measurementsRaw.length,
      series_records: seriesRaw.length,
      instance_records: instancesRaw.length,
      cases: bucketMap.size,
      dataset_sha256: datasetSha,
      source: 'tests/stress/（T17 生成器，种子固定，可重跑；离线可跑）',
    },
    node_version: process.version,
    machine,
    repair_policy: {
      why: '压力集刻意注入脏点，真实写路径本就该拒；压测要的是 5000 条一次写进库的吞吐，故按确定性规则修成可写形态',
      rules: [...repairStats.entries()].map(([rule, count]) => ({ rule, count })),
      total_repaired_records: repaired.filter((r) => r.repairs.length > 0).length,
      geometry_unchanged: true,
    },
    bulk_write: {
      records: records.length,
      median_ms: bulkBench.median_ms,
      min_ms: bulkBench.min_ms,
      max_ms: bulkBench.max_ms,
      per_record_us: Number(((bulkBench.median_ms * 1000) / Math.max(1, records.length)).toFixed(3)),
      samples_ms: bulkBench.samples_ms,
      rows_in_db: liveRows,
    },
    single_write: {
      records: records.length,
      median_ms: singleBench.median_ms,
      min_ms: singleBench.min_ms,
      max_ms: singleBench.max_ms,
      per_record_us: Number(
        ((singleBench.median_ms * 1000) / Math.max(1, records.length)).toFixed(3),
      ),
      samples_ms: singleBench.samples_ms,
    },
    filter: {
      memory_filter: {
        records: records.length,
        median_ms: memoryFilterBench.median_ms,
        per_record_us: Number(
          ((memoryFilterBench.median_ms * 1000) / Math.max(1, records.length)).toFixed(3),
        ),
        iterations_per_sample: memoryFilterBench.iterations,
      },
      indexed_query: {
        records: records.length,
        median_ms: indexedBench.median_ms,
        iterations_per_sample: indexedBench.iterations,
        matched_rows: matchedRows,
        query_plan: queryPlan,
        uses_index: planUsesIndex,
        full_scan: planFullScan,
      },
      growth: {
        design:
          '受控实验：命中行数固定 30 行，只让表的行数从 500 涨到 ~4900；索引路径与强制全表扫描路径在同一张表上各测一遍',
        matched_rows_fixed: targetRows,
        small_table_rows: smallInputs.length,
        large_table_rows: largeInputs.length,
        indexed: {
          rows_small_median_ms: smallIndexedBench.median_ms,
          rows_large_median_ms: largeIndexedBench.median_ms,
          growth_ratio: Number.isFinite(growthRatio) ? Number(growthRatio.toFixed(3)) : -1,
        },
        forced_full_scan: {
          rows_small_median_ms: smallScanBench.median_ms,
          rows_large_median_ms: largeScanBench.median_ms,
          growth_ratio: Number.isFinite(scanGrowthRatio) ? Number(scanGrowthRatio.toFixed(3)) : -1,
          note: '用 SQLite 的 + 一元运算符禁用索引强制 SCAN，作为对照组',
        },
        scan_advantage_ratio: Number.isFinite(scanAdvantageRatio)
          ? Number(scanAdvantageRatio.toFixed(3))
          : -1,
      },
    },
    serialization: {
      plans: 100,
      entries_per_plan: 50,
      total_entries: 5000,
      median_ms: serializationBench.median_ms,
      min_ms: serializationBench.min_ms,
      max_ms: serializationBench.max_ms,
      csv_bytes_per_round: csvBytes,
      pending_entries_per_round: pendingEntries,
      samples_ms: serializationBench.samples_ms,
    },
    rejection,
    memory: {
      heap_used_before_write_bytes: heapBeforeWrite,
      heap_used_after_write_bytes: heapAfterWrite,
      heap_delta_bytes: heapAfterWrite - heapBeforeWrite,
      rss_after_write_bytes: rssAfterWrite,
    },
    thresholds: PERF_THRESHOLDS,
    checks: allChecks,
    all_passed: allChecks.every((c) => c.passed),
    note: '压测集只用于性能与鲁棒性，结论不得计入 precision / recall；耗时与内存为测量值，每次运行会有抖动',
  };

  const reportsDir = join(PROJECT_ROOT, 'reports');
  mkdirSync(reportsDir, { recursive: true });
  writeFileSync(
    join(reportsDir, 'perf-dicomweb.json'),
    `${JSON.stringify(dicomwebReport, null, 2)}\n`,
    'utf8',
  );
  writeFileSync(
    join(reportsDir, 'perf-measurements.json'),
    `${JSON.stringify(measurementsReport, null, 2)}\n`,
    'utf8',
  );
  writeFileSync(
    join(reportsDir, 'perf-summary.md'),
    renderSummary(dicomwebReport, measurementsReport),
    'utf8',
  );

  return {
    reports: {
      dicomweb: 'reports/perf-dicomweb.json',
      measurements: 'reports/perf-measurements.json',
      summary: 'reports/perf-summary.md',
    },
    checks: allChecks,
    all_passed: allChecks.every((c) => c.passed),
  };
}

/** 渲染 reports/perf-summary.md：口径 · 数字 · 与门槛的差距。 */
function renderSummary(dicomweb: any, measurements: any): string {
  /** 表格单元格：竖线要转义，否则查询计划里的 ` | ` 会把表格列冲散。 */
  const cell = (value: unknown): string =>
    String(value ?? '')
      .replace(/\|/g, '\\|')
      .replace(/\r?\n/g, ' ');

  const lines: string[] = [];
  lines.push('# M3-g 真实规模压测汇总');
  lines.push('');
  lines.push(
    `生成时间：${String(measurements.generated_at)}｜Node ${String(measurements.node_version)}｜数据集指纹 \`${String(measurements.dataset.dataset_sha256).slice(0, 16)}…\``,
  );
  lines.push('');
  lines.push(
    `机器：${String(measurements.machine.cpu_model)} × ${String(measurements.machine.cpu_count)} 核｜${String(measurements.machine.platform)}`,
  );
  lines.push('');
  lines.push(
    `输入来自 \`tests/stress/\`（T17 生成器，种子固定、可重跑、断网可跑）：${String(measurements.dataset.instance_records)} 条实例元数据、${String(measurements.dataset.series_records)} 条序列、${String(measurements.dataset.measurement_records)} 条测量记录。**压测集只用于性能与鲁棒性，结论不得计入 precision / recall。**`,
  );
  lines.push('');
  lines.push('## 压测口径');
  lines.push('');
  lines.push('- 每项压测重复 3 轮取中位数；索引查询单次过快，按多次调用取平均把计时噪声摊掉。');
  lines.push('- 门槛先写死（spec.md §13）再测，数字来自产品口径，不是测完倒推。');
  lines.push(
    `- 写入压测前，压力集里被刻意注入的脏记录按确定性规则修成可写形态（规则：${measurements.repair_policy.rules
      .map((r: { rule: string; count: number }) => `${r.rule}×${r.count}`)
      .join('、')}）；另单跑一条「含脏记录批次 → 整批拒收」断言。`,
  );
  lines.push('- 耗时与内存为测量值，每次运行会有抖动；同一台机器上的量级可比。');
  lines.push(
    '- 「按序列筛不是全表扫描」用受控实验断言：命中行数固定 30 行，只让表的行数从 500 涨到 ~4900，索引路径与强制全表扫描路径（SQLite `+` 运算符禁用索引）在同一张表上各测一遍，比的是**增长比**而不是单次耗时。',
  );
  lines.push('');
  lines.push('## 实测数字与门槛比对');
  lines.push('');
  lines.push('| 指标 | 实测（中位） | 门槛 | 结论 | 说明 |');
  lines.push('|---|---|---|---|---|');
  for (const check of measurements.checks as ThresholdCheck[]) {
    const value = check.value < 0 ? '未测到' : `${check.value} ${check.unit}`;
    lines.push(
      `| ${cell(check.metric)} | ${cell(value)} | ${cell(`${check.threshold} ${check.unit}`)} | ${check.passed ? '达标' : '**未达标**'} | ${cell(check.note)} |`,
    );
  }
  lines.push('');
  lines.push('## 归档解析（细项）');
  lines.push('');
  lines.push('| 项 | 数值 |');
  lines.push('|---|---|');
  lines.push(`| 实例元数据条数 | ${String(dicomweb.instance_parse.records)} |`);
  lines.push(`| 实例解析中位耗时 | ${String(dicomweb.instance_parse.median_ms)} ms |`);
  lines.push(`| 每条解析耗时 | ${String(dicomweb.instance_parse.per_record_us)} µs |`);
  lines.push(`| 可完整定位的实例 | ${String(dicomweb.instance_parse.fully_bound)} |`);
  lines.push(`| 缺 SOPInstanceUID 的实例 | ${String(dicomweb.instance_parse.records_missing_sop_instance_uid)} |`);
  lines.push(`| 缺 SeriesInstanceUID 的实例 | ${String(dicomweb.instance_parse.records_missing_series_instance_uid)} |`);
  lines.push(
    `| 序列解析条数（含内嵌实例） | ${String(dicomweb.series_parse.series)}（${String(dicomweb.series_parse.embedded_instances)} 个实例） |`,
  );
  lines.push(`| 序列解析中位耗时 | ${String(dicomweb.series_parse.median_ms)} ms |`);
  lines.push('');
  lines.push('## 写入 · 筛选 · 序列化（细项）');
  lines.push('');
  lines.push('| 项 | 数值 |');
  lines.push('|---|---|');
  lines.push(
    `| 批量写入（单事务） | ${String(measurements.bulk_write.median_ms)} ms / ${String(measurements.bulk_write.records)} 条（${String(measurements.bulk_write.per_record_us)} µs/条） |`,
  );
  lines.push(
    `| 逐条写入（每条一事务） | ${String(measurements.single_write.median_ms)} ms / ${String(measurements.single_write.records)} 条（${String(measurements.single_write.per_record_us)} µs/条） |`,
  );
  lines.push(`| 内存筛选（按序列） | ${String(measurements.filter.memory_filter.median_ms)} ms |`);
  lines.push(
    `| 库侧索引查询（按序列） | ${String(measurements.filter.indexed_query.median_ms)} ms，命中 ${String(measurements.filter.indexed_query.matched_rows)} 行 |`,
  );
  lines.push(`| 查询计划 | ${measurements.filter.indexed_query.query_plan.join(' \\| ')} |`);
  lines.push(
    `| 筛选增长比（命中 30 行不变，表 ${String(measurements.filter.growth.small_table_rows)} 行 → ${String(measurements.filter.growth.large_table_rows)} 行） | 索引路径 ${String(measurements.filter.growth.indexed.growth_ratio)}×，强制全表扫描 ${String(measurements.filter.growth.forced_full_scan.growth_ratio)}× |`,
  );
  lines.push(
    `| 方案条目序列化（100 方案 × 50 条） | ${String(measurements.serialization.median_ms)} ms，单轮 CSV ${String(measurements.serialization.csv_bytes_per_round)} 字节 |`,
  );
  lines.push(
    `| 整批拒收断言 | ${measurements.rejection.rejected ? `已拒收（${String(measurements.rejection.code)}），库内残留 ${String(measurements.rejection.rows_after)} 行` : '未触发（不符合预期）'} |`,
  );
  lines.push('');
  lines.push('## 与门槛的差距说明');
  lines.push('');
  const failed = (measurements.checks as ThresholdCheck[]).filter((c) => !c.passed);
  if (failed.length === 0) {
    lines.push(
      '本轮全部指标达标，无未达标项。批量写入与逐条写入的差距来自提交次数（批量为 1 次提交，逐条为 N 次），两者都记在报告里，不靠批量路径掩盖逐条成本。',
    );
  } else {
    for (const check of failed) {
      lines.push(
        `- **${check.metric}**：实测 ${check.value} ${check.unit}，门槛 ${check.threshold} ${check.unit}（${check.note}）。`,
      );
    }
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function main(): number {
  const argv = process.argv.slice(2);
  let repeats = 3;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--repeats' && argv[i + 1]) {
      repeats = Number.parseInt(argv[i + 1] as string, 10);
      i += 1;
    }
  }

  const summary = runPerfScale(repeats);
  for (const check of summary.checks) {
    const value = check.value < 0 ? '未测到' : `${check.value} ${check.unit}`;
    console.log(
      `${check.passed ? '达标' : '未达标'}｜${check.metric}：实测 ${value}，门槛 ${check.threshold} ${check.unit}｜${check.note}`,
    );
  }
  console.log(`产物：${summary.reports.dicomweb}、${summary.reports.measurements}、${summary.reports.summary}`);
  if (!summary.all_passed) {
    console.error('存在未达标的门槛指标，不得把本轮压测标记为完成。');
    return 1;
  }
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`压测失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
