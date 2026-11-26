#!/usr/bin/env node
/**
 * 规模压测集生成器（T17 · M3-f）。
 *
 * 真实院内数据不可得时，规模与鲁棒性靠**可重跑的合成集**验证，
 * 而不是靠手写几条样例。这个脚本是那条「可重跑」的落点：
 *
 *   tests/stress/dicom/          归档实例元数据（两种 JSON 形状并存）
 *   tests/stress/measurements/   测量记录（含缺层号 / 单位冲突 / 越界坐标 / 重复 ID）
 *
 * 四条纪律：
 * 1. **不访问任何外部资源**：进程内安装网络守卫（fetch / http / https 全部拦截），
 *    任何一次意外的网络访问都会抛错中断生成，而不是悄悄把数据下载下来；
 * 2. **同种子两次运行输出逐字节一致**：自带线性同余发生器，不用 Math.random；
 * 3. **绝不写入 `tests/gold/`**：输出路径命中金标准目录直接拒绝执行；
 * 4. **不承载真值**：数据文件内不得出现 expected_verdict / expected_basis /
 *    金标准编号，生成后逐文件回扫自检。
 *
 * 用法：
 *   node scripts/gen-dataset.ts                          # 默认 2000 实例 + 5000 测量
 *   node scripts/gen-dataset.ts --instances 5000 --series 200 --dirty-ratio 0.25
 *   node scripts/gen-dataset.ts --offline                # 断网模式：先自证网络被拦，再生成
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import https from 'node:https';

import { Lcg } from './lib/rng.ts';
import { encodeGb18030 } from './lib/gb18030.ts';
import { measureAngle, measureLength, measureRoi } from '../server/src/measurements/geometry.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..');

/** 合成 UID 根（测试用，真实机构 UID 由 PACS 分配）。 */
const UID_ROOT = '1.2.826.0.1.3680043.8.498.';

/** 金标准目录（绝对路径）：输出路径落在这里直接拒绝执行。 */
const GOLD_DIR = resolve(PROJECT_ROOT, 'tests', 'gold');

/** 压力集目录（绝对路径）：输出必须落在这里面。 */
const STRESS_DIR = resolve(PROJECT_ROOT, 'tests', 'stress');

// ---------------------------------------------------------------- 参数

export interface DatasetOptions {
  seed: number;
  instances: number;
  measurements: number;
  series: number;
  dirtyRatio: number;
  out: string;
  offline: boolean;
  report: string;
}

export const DEFAULT_OPTIONS: DatasetOptions = {
  seed: 20261124,
  instances: 2000,
  measurements: 5000,
  series: 80,
  dirtyRatio: 0.15,
  out: 'tests/stress',
  offline: false,
  report: 'reports/dataset-gen.json',
};

export function parseArgs(argv: string[]): DatasetOptions {
  const options: DatasetOptions = { ...DEFAULT_OPTIONS };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const next = argv[i + 1];
    switch (token) {
      case '--seed':
        options.seed = Number.parseInt(next ?? '', 10);
        i += 1;
        break;
      case '--instances':
        options.instances = Number.parseInt(next ?? '', 10);
        i += 1;
        break;
      case '--measurements':
        options.measurements = Number.parseInt(next ?? '', 10);
        i += 1;
        break;
      case '--series':
        options.series = Number.parseInt(next ?? '', 10);
        i += 1;
        break;
      case '--dirty-ratio':
        options.dirtyRatio = Number.parseFloat(next ?? '');
        i += 1;
        break;
      case '--out':
        options.out = next ?? options.out;
        i += 1;
        break;
      case '--report':
        options.report = next ?? options.report;
        i += 1;
        break;
      case '--offline':
        options.offline = true;
        break;
      default:
        break;
    }
  }
  if (!Number.isFinite(options.seed)) {
    options.seed = DEFAULT_OPTIONS.seed;
  }
  if (!Number.isFinite(options.instances) || options.instances <= 0) {
    options.instances = DEFAULT_OPTIONS.instances;
  }
  if (!Number.isFinite(options.measurements) || options.measurements <= 0) {
    options.measurements = DEFAULT_OPTIONS.measurements;
  }
  if (!Number.isFinite(options.series) || options.series <= 0) {
    options.series = DEFAULT_OPTIONS.series;
  }
  if (!Number.isFinite(options.dirtyRatio) || options.dirtyRatio < 0 || options.dirtyRatio > 1) {
    options.dirtyRatio = DEFAULT_OPTIONS.dirtyRatio;
  }
  return options;
}

// ---------------------------------------------------------------- 网络守卫

export interface NetworkGuard {
  /** 意外的网络访问次数（自证探针不计入）。 */
  attempts: number;
  /** 守卫是否已装上。 */
  installed: boolean;
  /** 还原被拦截的全局对象（测试用；生成流程不需要还原）。 */
  restore(): void;
}

/**
 * 装上网络守卫：本生成器不依赖任何外部资源，
 * 任何一次 fetch / http 请求都应被拦下并抛错——把「断网可跑」从口头承诺变成事实。
 */
export function installNetworkGuard(): NetworkGuard {
  const state: NetworkGuard = { attempts: 0, installed: false, restore: () => {} };
  const block = (what: string) => (): never => {
    state.attempts += 1;
    throw new Error(`断网模式已生效：生成器禁止任何网络访问（${what}）`);
  };
  const originalFetch = globalThis.fetch;
  const originalHttpRequest = http.request;
  const originalHttpGet = http.get;
  const originalHttpsRequest = https.request;
  const originalHttpsGet = https.get;

  globalThis.fetch = block('fetch') as unknown as typeof globalThis.fetch;
  http.request = block('http.request') as unknown as typeof http.request;
  http.get = block('http.get') as unknown as typeof http.get;
  https.request = block('https.request') as unknown as typeof https.request;
  https.get = block('https.get') as unknown as typeof https.get;
  state.installed = true;
  state.restore = () => {
    globalThis.fetch = originalFetch;
    http.request = originalHttpRequest;
    http.get = originalHttpGet;
    https.request = originalHttpsRequest;
    https.get = originalHttpsGet;
    state.installed = false;
  };
  return state;
}

/** 自证断网：故意发一次请求，必须被守卫拦下。 */
export async function probeNetworkBlocked(guard: NetworkGuard): Promise<boolean> {
  try {
    await globalThis.fetch('http://127.0.0.1:9/chaosforge-offline-probe');
    return false;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const blocked = message.includes('断网模式已生效');
    // 探针本身不算「意外访问」，从计数里扣掉。
    guard.attempts = Math.max(0, guard.attempts - 1);
    return blocked;
  }
}

// ---------------------------------------------------------------- 数据形状

/** DICOM 标签 → VR（仅本生成器用到的字段）。 */
const VR_BY_TAG: Record<string, string> = {
  '00100020': 'LO',
  '0020000D': 'UI',
  '0020000E': 'UI',
  '00080018': 'UI',
  '00080060': 'CS',
  '0008103E': 'LO',
  '00081030': 'LO',
  '00080050': 'SH',
  '00080020': 'DA',
  '00200013': 'IS',
  '00200008': 'IS',
  '00180050': 'DS',
  '00280010': 'US',
  '00280011': 'US',
  '00280030': 'DS',
  '00281050': 'DS',
  '00281051': 'DS',
  '00280100': 'US',
};

/** 扁平形状的字段名（与 server/src/dicomweb/metadata.ts 的 FIELD_TAGS 键同名）。 */
const FLAT_FIELDS = [
  'patientId',
  'studyInstanceUid',
  'seriesInstanceUid',
  'sopInstanceUid',
  'modality',
  'seriesDescription',
  'studyDescription',
  'accessionNumber',
  'studyDate',
  'instanceNumber',
  'numberOfInstances',
  'sliceThickness',
  'rows',
  'columns',
  'pixelSpacing',
  'windowCenter',
  'windowWidth',
  'bitsAllocated',
] as const;

/** 字段名 → DICOM 标签（与产品侧 FIELD_TAGS 同口径）。 */
const FIELD_TO_TAG: Record<string, string> = {
  patientId: '00100020',
  studyInstanceUid: '0020000D',
  seriesInstanceUid: '0020000E',
  sopInstanceUid: '00080018',
  modality: '00080060',
  seriesDescription: '0008103E',
  studyDescription: '00081030',
  accessionNumber: '00080050',
  studyDate: '00080020',
  instanceNumber: '00200013',
  numberOfInstances: '00200008',
  sliceThickness: '00180050',
  rows: '00280010',
  columns: '00280011',
  pixelSpacing: '00280030',
  windowCenter: '00281050',
  windowWidth: '00281051',
  bitsAllocated: '00280100',
};

const MODALITIES = ['CT', 'MR', 'DR', 'XA'] as const;

const SERIES_DESCRIPTIONS = [
  '左股骨颈 CT 定位',
  '右胫骨平台 CT 冠状位重建',
  '左髋关节 MR 冠状位',
  '骨盆正位 DR',
  '左肱骨近端 CT 三维重建',
  '右桡骨远端 CT 定位',
  '腰椎正侧位 DR',
  '左膝关节 MR 矢状位',
];

/** 实例元数据脏点（每条记录最多带一种）。 */
const INSTANCE_DIRTY_VARIANTS = [
  'missing_sop_instance_uid',
  'missing_series_instance_uid',
  'empty_value_array',
  'multi_value_backslash',
  'rare_char_gb18030',
  'oversized_description',
  'orphan_series_ref',
  'missing_patient_id',
  'non_numeric_instance_number',
] as const;

/** 测量记录脏点。 */
const MEASUREMENT_DIRTY_VARIANTS = [
  'missing_frame_number',
  'unit_conflict',
  'out_of_range_point',
  'duplicate_measurement_id',
  'missing_binding_key',
  'orphan_sop_uid',
  'insufficient_points',
  'null_point',
  'empty_unit',
  'oversized_points',
  'frame_number_out_of_range',
] as const;

type InstanceVariant = (typeof INSTANCE_DIRTY_VARIANTS)[number];
type MeasurementVariant = (typeof MEASUREMENT_DIRTY_VARIANTS)[number];

interface Point {
  x: number;
  y: number;
}

interface SeriesSeed {
  caseId: string;
  encounterNo: string;
  patientId: string;
  studyInstanceUid: string;
  seriesInstanceUid: string;
  modality: string;
  seriesDescription: string;
  studyDescription: string;
  accessionNumber: string;
  studyDate: string;
  numberOfInstances: number;
  sliceThickness: number;
  rows: number;
  columns: number;
  pixelSpacing: string;
  windowCenter: string;
  windowWidth: string;
  bitsAllocated: number;
  instanceNumbers: number[];
}

interface InstanceSeed {
  series: SeriesSeed;
  sopInstanceUid: string;
  instanceNumber: number;
  shape: 'tag' | 'flat';
  variant: InstanceVariant | null;
}

interface MeasurementSeed {
  measurementId: string;
  caseId: string;
  toolName: 'length' | 'bidirectional' | 'arrow' | 'elliptical_roi';
  paramName: string;
  unit: string;
  points: Point[];
  studyInstanceUid: string;
  referenceSeriesUid: string | null;
  sopInstanceUid: string | null;
  frameNumber: number | null;
  createdBy: string;
  createdAt: string;
  revision: number;
  variant: MeasurementVariant | null;
  length?: number;
  shortestDiameter?: number;
  longestDiameter?: number;
}

const PARAM_NAMES: Record<MeasurementSeed['toolName'], string[]> = {
  length: ['病灶长径', '病灶短径', '峡部间距', '截骨面距离'],
  arrow: ['入钉方向', '复位方向', '截骨方向'],
  bidirectional: ['入钉角', '颈干角', '股骨颈夹角'],
  elliptical_roi: ['病灶轮廓长径', '瘤体长短径'],
};

// ---------------------------------------------------------------- 生成

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/** 建序列骨架：一个台次（case）两条序列（定位片 + 重建序列）。 */
function buildSeries(options: DatasetOptions, rng: Lcg): SeriesSeed[] {
  const series: SeriesSeed[] = [];
  const caseCount = Math.max(1, Math.ceil(options.series / 2));
  for (let i = 0; i < options.series; i += 1) {
    const caseIndex = i % caseCount;
    const caseId = `C-DS-${pad(caseIndex + 1, 4)}`;
    const encounterNo = `E${pad(900000 + caseIndex * 7, 6)}`;
    const patientId = `P-DS-${pad(caseIndex + 1, 4)}`;
    const modality = MODALITIES[i % MODALITIES.length] as string;
    const rows = rng.pick([512, 512, 1024]);
    const columns = rng.pick([512, 512, 1024]);
    const instanceCount = rng.range(12, 48);
    const instanceNumbers: number[] = [];
    for (let n = 1; n <= instanceCount; n += 1) {
      instanceNumbers.push(n);
    }
    series.push({
      caseId,
      encounterNo,
      patientId,
      studyInstanceUid: `${UID_ROOT}${100 + caseIndex}.${200 + i}`,
      seriesInstanceUid: `${UID_ROOT}${300 + i}`,
      modality,
      seriesDescription: SERIES_DESCRIPTIONS[i % SERIES_DESCRIPTIONS.length] as string,
      studyDescription: '术前影像测量',
      accessionNumber: `ACC${pad(20261100 + i, 8)}`,
      studyDate: `2026${pad(10 + (i % 20), 2)}${pad(1 + (i % 28), 2)}`,
      numberOfInstances: instanceCount,
      sliceThickness: rng.pick([0.625, 1, 1, 3]),
      rows,
      columns,
      pixelSpacing: '0.5\\0.5',
      windowCenter: '40\\60',
      windowWidth: '400\\800',
      bitsAllocated: 16,
      instanceNumbers,
    });
  }
  return series;
}

/** 建实例元数据：两条脏点与两种形状都注入。 */
function buildInstances(options: DatasetOptions, rng: Lcg, series: SeriesSeed[]): InstanceSeed[] {
  const instances: InstanceSeed[] = [];
  for (let i = 0; i < options.instances; i += 1) {
    const owner = series[i % series.length] as SeriesSeed;
    const instanceNumber = owner.instanceNumbers[i % owner.instanceNumbers.length] as number;
    const shape: 'tag' | 'flat' = rng.bool(0.5) ? 'tag' : 'flat';
    const variant = rng.bool(options.dirtyRatio)
      ? (rng.pick(INSTANCE_DIRTY_VARIANTS) as InstanceVariant)
      : null;
    instances.push({
      series: owner,
      sopInstanceUid: `${owner.seriesInstanceUid}.${pad(instanceNumber, 6)}`,
      instanceNumber,
      shape,
      variant,
    });
  }
  return instances;
}

/**
 * 把一条实例记录落成某种 JSON 形状。
 *
 * 只用实例自身的字段推导，不消耗随机数——同一条实例在
 * `instances.jsonl` 与 `series.jsonl`（内嵌实例）里必须**逐字段相同**。
 */
function renderInstance(instance: InstanceSeed, index: number): Record<string, unknown> {
  const s = instance.series;
  const flat: Record<string, unknown> = {
    patientId: s.patientId,
    studyInstanceUid: s.studyInstanceUid,
    seriesInstanceUid: s.seriesInstanceUid,
    sopInstanceUid: instance.sopInstanceUid,
    modality: s.modality,
    seriesDescription: s.seriesDescription,
    studyDescription: s.studyDescription,
    accessionNumber: s.accessionNumber,
    studyDate: s.studyDate,
    instanceNumber: instance.instanceNumber,
    numberOfInstances: s.numberOfInstances,
    sliceThickness: s.sliceThickness,
    rows: s.rows,
    columns: s.columns,
    pixelSpacing: s.pixelSpacing,
    windowCenter: s.windowCenter,
    windowWidth: s.windowWidth,
    bitsAllocated: s.bitsAllocated,
    frameNumber: instance.instanceNumber,
  };

  const variant = instance.variant;
  if (variant === 'missing_sop_instance_uid') {
    delete flat.sopInstanceUid;
  } else if (variant === 'missing_series_instance_uid') {
    delete flat.seriesInstanceUid;
  } else if (variant === 'missing_patient_id') {
    delete flat.patientId;
  } else if (variant === 'non_numeric_instance_number') {
    flat.instanceNumber = 'N/A';
    delete flat.frameNumber;
  } else if (variant === 'multi_value_backslash') {
    flat.pixelSpacing = '0.5\\0.5';
    flat.windowCenter = '40\\60\\80';
    flat.windowWidth = '400\\800\\1200';
  } else if (variant === 'oversized_description') {
    flat.seriesDescription = `${s.seriesDescription}${'定位描述'.repeat(500)}`;
  } else if (variant === 'rare_char_gb18030') {
    const rare = '髁胫髂骶盂唇籽骨';
    delete flat.seriesDescription;
    flat.seriesDescriptionRawBase64 = encodeGb18030(`${s.seriesDescription}${rare}`).toString('base64');
    flat.seriesDescriptionEncoding = 'gb18030';
  } else if (variant === 'orphan_series_ref') {
    flat.seriesInstanceUid = `${UID_ROOT}9999.${pad(index % 1000, 3)}`;
  }

  if (instance.shape === 'flat') {
    return flat;
  }

  // 标签形状：{ "0020000E": { vr: "UI", Value: ["..."] } }
  const tagged: Record<string, unknown> = {};
  for (const field of FLAT_FIELDS) {
    const value = flat[field];
    if (value === undefined) {
      continue;
    }
    const tag = FIELD_TO_TAG[field] as string;
    const vr = VR_BY_TAG[tag] as string;
    if (variant === 'empty_value_array' && field === 'sopInstanceUid') {
      tagged[tag] = { vr, Value: [] };
      continue;
    }
    tagged[tag] = { vr, Value: [value] };
  }
  // 生僻字那条在标签形状里改用 base64 字段承载（扁平导出才有这两个字段）。
  if (variant === 'rare_char_gb18030') {
    tagged.seriesDescriptionRawBase64 = flat.seriesDescriptionRawBase64;
    tagged.seriesDescriptionEncoding = flat.seriesDescriptionEncoding;
  }
  return tagged;
}

/** 建测量记录：绝大多数是干净记录，脏点按比例注入。 */
function buildMeasurements(
  options: DatasetOptions,
  rng: Lcg,
  series: SeriesSeed[],
  instances: InstanceSeed[],
): MeasurementSeed[] {
  const measurements: MeasurementSeed[] = [];
  const caseIds = [...new Set(series.map((s) => s.caseId))];
  const baselineEpoch = Date.parse('2026-01-05T08:00:00+08:00');
  let previousId = '';

  // 索引：台次 → 序列、序列 → 实例（避免每条测量都全表扫）。
  const seriesByCase = new Map<string, SeriesSeed[]>();
  for (const s of series) {
    const list = seriesByCase.get(s.caseId) ?? [];
    list.push(s);
    seriesByCase.set(s.caseId, list);
  }
  const instancesBySeries = new Map<string, InstanceSeed[]>();
  for (const inst of instances) {
    const key = inst.series.seriesInstanceUid;
    const list = instancesBySeries.get(key) ?? [];
    list.push(inst);
    instancesBySeries.set(key, list);
  }

  for (let i = 0; i < options.measurements; i += 1) {
    const caseId = caseIds[i % caseIds.length] as string;
    const caseSeries = seriesByCase.get(caseId) as SeriesSeed[];
    const owner = caseSeries[i % caseSeries.length] as SeriesSeed;
    const pool = instancesBySeries.get(owner.seriesInstanceUid) ?? [];
    const inst = pool.length > 0 ? (pool[i % pool.length] as InstanceSeed) : undefined;

    const toolName = rng.pick([
      'length',
      'length',
      'bidirectional',
      'arrow',
      'elliptical_roi',
    ]) as MeasurementSeed['toolName'];
    const unit = toolName === 'bidirectional' ? '°' : 'mm';
    const paramName = rng.pick(PARAM_NAMES[toolName]);
    const pointCount = toolName === 'bidirectional' ? 4 : 2;

    const points: Point[] = [];
    for (let p = 0; p < pointCount; p += 1) {
      points.push({
        x: rng.int(Math.max(1, owner.columns)) + 1,
        y: rng.int(Math.max(1, owner.rows)) + 1,
      });
    }

    const measurementId = `M-DS-${pad(i + 1, 6)}`;
    const variant = rng.bool(options.dirtyRatio)
      ? (rng.pick(MEASUREMENT_DIRTY_VARIANTS) as MeasurementVariant)
      : null;

    const record: MeasurementSeed = {
      measurementId,
      caseId,
      toolName,
      paramName,
      unit,
      points,
      studyInstanceUid: owner.studyInstanceUid,
      referenceSeriesUid: owner.seriesInstanceUid,
      sopInstanceUid: inst?.sopInstanceUid ?? null,
      frameNumber: inst?.instanceNumber ?? null,
      createdBy: `D${pad(1000 + (i % 40), 4)}`,
      createdAt: new Date(baselineEpoch + i * 60000).toISOString(),
      revision: rng.bool(0.1) ? 2 : 1,
      variant,
    };

    if (variant === 'missing_frame_number') {
      record.frameNumber = null;
    } else if (variant === 'unit_conflict') {
      record.unit = record.unit === '°' ? '度' : 'cm';
    } else if (variant === 'out_of_range_point') {
      record.points = [
        { x: -rng.int(40) - 1, y: rng.int(Math.max(1, owner.rows)) + 1 },
        { x: owner.columns + rng.int(40) + 1, y: rng.int(Math.max(1, owner.rows)) + 1 },
      ];
    } else if (variant === 'duplicate_measurement_id') {
      record.measurementId = previousId || measurementId;
    } else if (variant === 'missing_binding_key') {
      record.referenceSeriesUid = null;
      record.sopInstanceUid = null;
    } else if (variant === 'orphan_sop_uid') {
      record.sopInstanceUid = `${UID_ROOT}8888.${pad(i + 1, 6)}`;
    } else if (variant === 'insufficient_points') {
      record.points = [record.points[0] as Point];
    } else if (variant === 'null_point') {
      record.points = [{ x: null, y: 10 }, { x: 20, y: 20 }] as unknown as Point[];
    } else if (variant === 'empty_unit') {
      record.unit = '';
    } else if (variant === 'oversized_points') {
      record.points = Array.from({ length: 48 }, () => ({
        x: rng.int(Math.max(1, owner.columns)) + 1,
        y: rng.int(Math.max(1, owner.rows)) + 1,
      }));
    } else if (variant === 'frame_number_out_of_range') {
      record.frameNumber = owner.numberOfInstances + rng.int(20) + 1;
    }

    // 干净记录按产品几何算子算测值（脏记录不给测值，避免造出假依据）。
    if (!variant) {
      try {
        if (toolName === 'bidirectional') {
          record.length = measureAngle(record.points);
        } else if (toolName === 'elliptical_roi') {
          const roi = measureRoi(record.points);
          record.longestDiameter = roi.longest;
          record.shortestDiameter = roi.shortest;
          record.length = roi.longest;
        } else {
          record.length = measureLength(record.points);
        }
      } catch {
        // 算不出来就不写测值（几何不可判定），不写 0 充数。
      }
    }

    previousId = measurementId;
    measurements.push(record);
  }
  return measurements;
}

// ---------------------------------------------------------------- 落盘

function countBy<T extends string>(items: T[]): Record<string, number> {
  const counter = new Map<string, number>();
  for (const item of items) {
    counter.set(item, (counter.get(item) ?? 0) + 1);
  }
  return Object.fromEntries([...counter.entries()].sort((a, b) => a[0].localeCompare(b[0])));
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function writeJsonl(path: string, records: Record<string, unknown>[]): void {
  const body = `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
  writeFileSync(path, body, 'utf8');
}

/** 真值泄漏自检：数据文件内不得出现判定结论字段或金标准编号。 */
export function assertNoTruthFields(files: string[]): void {
  const banned = ['expected_verdict', 'expected_basis'];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const needle of banned) {
      if (text.includes(needle)) {
        throw new Error(`压力集数据文件出现真值字段「${needle}」：${file}`);
      }
    }
    if (/GOLD-[PN]\d+/.test(text)) {
      throw new Error(`压力集数据文件出现金标准编号：${file}`);
    }
  }
}

/** 输出目录守卫：落进金标准目录直接拒绝执行。 */
export function assertOutputAllowed(outDir: string): void {
  const normalized = resolve(outDir);
  if (normalized === GOLD_DIR || normalized.startsWith(`${GOLD_DIR}/`)) {
    throw new Error('拒绝把压力集写入 tests/gold/：压力集与金标准必须物理分开');
  }
  if (!normalized.startsWith(`${STRESS_DIR}/`) && normalized !== STRESS_DIR) {
    throw new Error(`压力集只能落在 ${relative(PROJECT_ROOT, STRESS_DIR)}/ 之内，当前：${outDir}`);
  }
}

function listDataFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(jsonl|json|csv|tsv)$/.test(entry.name)) {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out.sort();
}

// ---------------------------------------------------------------- 主流程

export interface DatasetResult {
  options: DatasetOptions;
  outDir: string;
  reportPath: string;
  counts: {
    series: number;
    cases: number;
    instances: number;
    measurements: number;
  };
  instanceShapes: Record<string, number>;
  instanceDirty: Record<string, number>;
  seriesDirty: Record<string, number>;
  measurementDirty: Record<string, number>;
  files: { path: string; records: number; bytes: number; sha256: string }[];
  elapsedMs: number;
  offline: { requested: boolean; guard_installed: boolean; probe_blocked: boolean; network_attempts: number };
  fingerprint: string;
}

export async function generateDataset(options: DatasetOptions): Promise<DatasetResult> {
  const guard = installNetworkGuard();
  try {
    return await buildDataset(options, guard);
  } finally {
    // 生成期间网络全程被拦；生成结束后还原，避免影响同进程的后续动作（如测试）。
    guard.restore();
  }
}

async function buildDataset(options: DatasetOptions, guard: NetworkGuard): Promise<DatasetResult> {
  const started = process.hrtime.bigint();
  const outDir = resolve(PROJECT_ROOT, options.out);
  assertOutputAllowed(outDir);

  let probeBlocked = false;
  if (options.offline) {
    probeBlocked = await probeNetworkBlocked(guard);
    if (!probeBlocked) {
      throw new Error('断网自证失败：网络守卫没有拦住探针请求，生成已中止');
    }
  }

  const rng = new Lcg(options.seed);
  const series = buildSeries(options, rng);
  const instances = buildInstances(options, rng, series);
  const measurements = buildMeasurements(options, rng, series, instances);

  const dicomDir = join(outDir, 'dicom');
  const measurementDir = join(outDir, 'measurements');
  mkdirSync(dicomDir, { recursive: true });
  mkdirSync(measurementDir, { recursive: true });

  // 扁平实例清单（两种形状并存）。
  const instanceRecords = instances.map((instance, index) => renderInstance(instance, index));
  const instancesPath = join(dicomDir, 'instances.jsonl');
  writeJsonl(instancesPath, instanceRecords);

  // 序列清单（QIDO-RS 形态：序列内嵌实例清单）。
  const instanceIndexByUid = new Map<string, number>();
  instances.forEach((inst, index) => {
    instanceIndexByUid.set(`${inst.series.seriesInstanceUid}|${inst.sopInstanceUid}`, index);
  });
  const seriesRecords = series.map((owner, seriesIndex) => {
    const own = instances.filter((inst) => inst.series.seriesInstanceUid === owner.seriesInstanceUid);
    const record: Record<string, unknown> = {
      patientId: owner.patientId,
      studyInstanceUid: owner.studyInstanceUid,
      seriesInstanceUid: owner.seriesInstanceUid,
      modality: owner.modality,
      seriesDescription: owner.seriesDescription,
      studyDescription: owner.studyDescription,
      accessionNumber: owner.accessionNumber,
      studyDate: owner.studyDate,
      numberOfInstances: owner.numberOfInstances,
      sliceThickness: owner.sliceThickness,
      rows: owner.rows,
      columns: owner.columns,
      pixelSpacing: owner.pixelSpacing,
      windowCenter: owner.windowCenter,
      windowWidth: owner.windowWidth,
      bitsAllocated: owner.bitsAllocated,
      instances: own.map((inst) =>
        renderInstance(inst, instanceIndexByUid.get(`${inst.series.seriesInstanceUid}|${inst.sopInstanceUid}`) ?? 0),
      ),
    };
    // 每 7 条序列里挑 1 条：描述按 GB18030 投递（归档按院内字符集投的原始字节）。
    // 这条路径要真被产品的解码分支覆盖，所以字节是真的 GB18030 字节。
    if (seriesIndex % 7 === 3) {
      delete record.seriesDescription;
      record.seriesDescriptionRawBase64 = encodeGb18030(`${owner.seriesDescription}髁胫髂骶盂唇籽骨`).toString('base64');
      record.seriesDescriptionEncoding = 'gb18030';
    }
    return record;
  });
  const seriesPath = join(dicomDir, 'series.jsonl');
  writeJsonl(seriesPath, seriesRecords);

  // 测量记录清单。
  const measurementRecords = measurements.map((m) => {
    const record: Record<string, unknown> = {
      measurement_id: m.measurementId,
      case_id: m.caseId,
      tool_name: m.toolName,
      param_name: m.paramName,
      points: m.points,
      unit: m.unit,
      study_instance_uid: m.studyInstanceUid,
      reference_series_uid: m.referenceSeriesUid,
      sop_instance_uid: m.sopInstanceUid,
      frame_number: m.frameNumber,
      created_by: m.createdBy,
      created_at: m.createdAt,
      revision: m.revision,
    };
    if (m.length !== undefined) {
      record.length = m.length;
    }
    if (m.shortestDiameter !== undefined) {
      record.shortest_diameter = m.shortestDiameter;
    }
    if (m.longestDiameter !== undefined) {
      record.longest_diameter = m.longestDiameter;
    }
    // 脏点标记：只说明「注入了哪一种脏点」，不是判定结论。
    record.dirty_variant = m.variant ?? 'none';
    return record;
  });
  const measurementsPath = join(measurementDir, 'measurements.jsonl');
  writeJsonl(measurementsPath, measurementRecords);

  // 确定性清单（不含时间戳 → 同种子两次运行逐字节一致）。
  const instanceShapes = countBy(instances.map((i) => i.shape));
  const instanceDirty = countBy(instances.map((i) => i.variant ?? 'clean'));
  const measurementDirty = countBy(measurements.map((m) => m.variant ?? 'clean'));
  const seriesDirty = countBy(
    series.map((_, index) => (index % 7 === 3 ? 'rare_char_gb18030' : 'clean')),
  );
  const dicomManifest = {
    kind: 'dicom_scale_dataset',
    generator: 'scripts/gen-dataset.ts',
    seed: options.seed,
    params: {
      instances: options.instances,
      series: options.series,
      dirty_ratio: options.dirtyRatio,
    },
    counts: {
      instances: instances.length,
      series: series.length,
      cases: new Set(series.map((s) => s.caseId)).size,
    },
    shape_distribution: instanceShapes,
    dirty_distribution: instanceDirty,
    series_dirty_distribution: seriesDirty,
    files: [
      { path: 'instances.jsonl', records: instances.length },
      { path: 'series.jsonl', records: series.length },
    ],
    carries_truth: false,
    note: '压力集只用于性能与鲁棒性，结果不得计入 precision / recall；两种 JSON 形状并存（application/dicom+json 标签形态与院内扁平导出形态）',
  };
  const measurementManifest = {
    kind: 'measurement_scale_dataset',
    generator: 'scripts/gen-dataset.ts',
    seed: options.seed,
    params: {
      measurements: options.measurements,
      dirty_ratio: options.dirtyRatio,
    },
    counts: {
      measurements: measurements.length,
      cases: new Set(measurements.map((m) => m.caseId)).size,
    },
    dirty_distribution: measurementDirty,
    files: [{ path: 'measurements.jsonl', records: measurements.length }],
    carries_truth: false,
    note: 'dirty_variant 只标记注入了哪一种脏点，不是判定结论；本目录不含判定结论字段与依据字段（口径见 tests/stress/README.md）',
  };
  writeFileSync(join(dicomDir, 'dataset-manifest.json'), `${JSON.stringify(dicomManifest, null, 2)}\n`, 'utf8');
  writeFileSync(
    join(measurementDir, 'dataset-manifest.json'),
    `${JSON.stringify(measurementManifest, null, 2)}\n`,
    'utf8',
  );

  // 自检：整个压力集目录的数据文件都不含真值字段（含别的批次写的文件）。
  const dataFiles = listDataFiles(outDir);
  assertNoTruthFields(dataFiles);

  // 报告只列本次生成器自己写出的文件（压力集目录里还有别的批次写的文件）。
  const written = [
    instancesPath,
    seriesPath,
    join(dicomDir, 'dataset-manifest.json'),
    measurementsPath,
    join(measurementDir, 'dataset-manifest.json'),
  ];
  const files = written.map((file) => ({
    path: relative(outDir, file),
    records: file.endsWith('.jsonl')
      ? readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '').length
      : 0,
    bytes: statSync(file).size,
    sha256: sha256File(file),
  }));
  const fingerprint = createHash('sha256')
    .update(files.map((f) => `${f.path}:${f.sha256}`).sort().join('|'))
    .digest('hex');
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

  const result: DatasetResult = {
    options,
    outDir,
    reportPath: resolve(PROJECT_ROOT, options.report),
    counts: {
      series: series.length,
      cases: new Set(series.map((s) => s.caseId)).size,
      instances: instances.length,
      measurements: measurements.length,
    },
    instanceShapes,
    instanceDirty,
    seriesDirty,
    measurementDirty,
    files,
    elapsedMs,
    offline: {
      requested: options.offline,
      guard_installed: guard.installed,
      probe_blocked: probeBlocked,
      network_attempts: guard.attempts,
    },
    fingerprint,
  };

  const report = {
    generated_at: new Date().toISOString(),
    generator: 'scripts/gen-dataset.ts',
    scope: '规模压测集（归档实例元数据 + 测量记录）',
    seed: options.seed,
    params: {
      instances: options.instances,
      measurements: options.measurements,
      series: options.series,
      dirty_ratio: options.dirtyRatio,
      out: options.out,
    },
    counts: result.counts,
    instance_shape_distribution: instanceShapes,
    instance_dirty_distribution: instanceDirty,
    series_dirty_distribution: seriesDirty,
    measurement_dirty_distribution: measurementDirty,
    files,
    dataset_fingerprint: fingerprint,
    elapsed_ms: Number(elapsedMs.toFixed(3)),
    offline: result.offline,
    node_version: process.version,
    note:
      'dataset_fingerprint 相同即数据集逐字节可复现（同种子两次运行 sha256 一致）；' +
      'elapsed_ms 为本次测量值，会有抖动；本目录只用于性能与鲁棒性，结论不得计入 precision / recall',
  };
  mkdirSync(dirname(result.reportPath), { recursive: true });
  writeFileSync(result.reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return result;
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const result = await generateDataset(options);
  console.log(
    `压测集已生成：${result.counts.instances} 条实例元数据 + ${result.counts.measurements} 条测量记录（${result.counts.series} 条序列 / ${result.counts.cases} 个台次）`,
  );
  console.log(`实例形状分布：${JSON.stringify(result.instanceShapes)}`);
  console.log(`测量脏点分布：${JSON.stringify(result.measurementDirty)}`);
  console.log(`断网守卫：installed=${result.offline.guard_installed} probe_blocked=${result.offline.probe_blocked} 网络访问次数=${result.offline.network_attempts}`);
  console.log(`数据指纹：${result.fingerprint}`);
  console.log(`产物：${relative(PROJECT_ROOT, result.reportPath)}`);
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exitCode = await main();
}
