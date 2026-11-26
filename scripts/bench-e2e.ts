/**
 * 产品侧端到端基准：同一批台次样本，真实跑「检索 → 排版 → 测量 → 确认 → 写回」五段。
 *
 * 这份数字是**实测**的：五段都走产品自己的代码，检索段与写回段走真实 HTTP
 * （DICOMweb QIDO-RS / WADO-RS 与排台 REST），凭据从环境变量读。
 *
 * 口径边界（写在这里，也写在 reports/benchmark.md 里）：
 * - 本文件量的是**机器处理耗时**：服务端解析、几何计算、规则判定与出站请求往返。
 * - 本文件**不量**术者在浏览器上的操作节拍（点开台次、拖拽测量线、点确认的等待），
 *   那一段属于人工实测，随 tests/bench/baseline.json 一起采集。
 * - 两者相加才是「本产品跑完一台手术的方案」的总耗时；只报本文件的数字时，
 *   必须写明「机器侧」。
 *
 * 替身只出现在**测试数据层**：归档替身与排台替身都是本机 HTTP 服务，
 * 走的是产品的真实出站客户端、真实路径、真实凭据位与真实幂等键。
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DicomwebClient } from '../server/src/dicomweb/client.ts';
import { StudyQuery } from '../server/src/dicomweb/query.ts';
import { buildArchiveIndex, parseArchiveSample } from '../server/src/dicomweb/metadata.ts';
import { flattenSteps, resolveTemplate, stageGrid } from '../server/src/hanging/protocol.ts';
import { createMeasurementRecord } from '../server/src/measurements/schema.ts';
import { buildPlanEntries } from '../server/src/domain/planEntry.ts';
import { evaluateWritebackRules } from '../server/src/rules/engine.ts';
import { buildConfirmPanel } from '../server/src/confirm/panel.ts';
import { WritebackClient } from '../server/src/writeback/client.ts';
import { normalizePlanPayload } from '../server/src/writeback/fieldAliases.ts';
import type { CaseRecord, MeasurementRecord, PlanEntry } from '../server/src/domain/types.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export type SegmentKey = 'archive_search' | 'hanging_layout' | 'measurement' | 'confirm' | 'writeback';

export const SEGMENT_LABELS: Record<SegmentKey, string> = {
  archive_search: '检索（归档 QIDO-RS 检索 + WADO-RS 元数据）',
  hanging_layout: '排版（科室入路模板解析 + 视口布局）',
  measurement: '测量（几何算子 + 测量记录构造）',
  confirm: '确认（方案条目构建 + 硬拒判判定 + 确认层装配）',
  writeback: '写回（POST /api/v1/surgery-plans，幂等键 + Bearer）',
};

export interface BenchCase {
  case: CaseRecord;
  archive: {
    study_instance_uid: string;
    patient_id: string;
    series: Array<{
      series_instance_uid: string;
      study_instance_uid: string;
      modality: string;
      series_description: string;
      number_of_instances: number;
      rows: number;
      columns: number;
      pixel_spacing: string;
      slice_thickness: number;
      window_center: number;
      window_width: number;
      instances: Array<{ sop_instance_uid: string; instance_number: number; frame_number: number }>;
    }>;
  };
  measurements: MeasurementRecord[];
}

export interface CaseSet {
  schema: string;
  note: string;
  cases: BenchCase[];
}

/** 读台次样本集。 */
export function loadCaseSet(path = join(PROJECT_ROOT, 'tests', 'bench', 'case-set.json')): CaseSet {
  return JSON.parse(readFileSync(path, 'utf8')) as CaseSet;
}

/* -------------------------------------------------------------------------- */
/* 归档替身（本机 HTTP，测试数据层）                                            */
/* -------------------------------------------------------------------------- */

/** DICOM 标签 → 业务字段名（替身按 application/dicom+json 形状投递）。 */
const TAG_OF: Record<string, string> = {
  patientId: '00100020',
  studyInstanceUid: '0020000D',
  seriesInstanceUid: '0020000E',
  sopInstanceUid: '00080018',
  modality: '00080060',
  seriesDescription: '0008103E',
  studyDescription: '00081030',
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
  frameNumber: '00209111',
};

/** 按业务字段名展开成 DICOMweb 两种 JSON 形状之一。 */
function toDicomJson(record: Record<string, unknown>, shape: 'tagged' | 'flat'): Record<string, unknown> {
  if (shape === 'flat') return { ...record };
  const out: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(record)) {
    const tag = TAG_OF[field];
    if (!tag) continue;
    out[tag] = { vr: 'UN', Value: [value] };
  }
  return out;
}

export interface ArchiveStandIn {
  baseUrl: string;
  requests: Array<{ method: string; url: string; authorized: boolean }>;
  close: () => Promise<void>;
}

/** 起一个本机归档替身，按 PatientID 返回该台次的 study / series / instances。 */
export async function startArchiveStandIn(cases: BenchCase[]): Promise<ArchiveStandIn> {
  const requests: Array<{ method: string; url: string; authorized: boolean }> = [];
  const byPatient = new Map<string, BenchCase>();
  for (const item of cases) byPatient.set(item.archive.patient_id.toUpperCase(), item);

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push({
      method: req.method ?? '',
      url: req.url ?? '',
      authorized: Boolean(req.headers.authorization),
    });
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    // GET /dicom-web/studies?PatientID=...
    if (url.pathname === '/dicom-web/studies') {
      const patientId = (url.searchParams.get('PatientID') ?? '').toUpperCase();
      const item = byPatient.get(patientId);
      if (!item) {
        send(404, []);
        return;
      }
      // 形状按台次序号轮换：一半按 DICOM 标签，一半用院内扁平导出。
      const shape: 'tagged' | 'flat' =
        Number(item.case.case_id.slice(-2)) % 2 === 0 ? 'tagged' : 'flat';
      send(
        200,
        [
          toDicomJson(
            {
              studyInstanceUid: item.archive.study_instance_uid,
              patientId: item.archive.patient_id,
              modality: 'CT',
              studyDescription: item.archive.series[0]?.series_description ?? '',
              studyDate: '20261124',
              numberOfInstances: item.archive.series.reduce((sum, s) => sum + s.instances.length, 0),
            },
            shape,
          ),
        ],
      );
      return;
    }

    // GET /dicom-web/studies/{study}/series
    const seriesMatch = /^\/dicom-web\/studies\/([^/]+)\/series$/.exec(url.pathname);
    if (seriesMatch) {
      const studyUid = decodeURIComponent(seriesMatch[1] ?? '');
      const item = cases.find((c) => c.archive.study_instance_uid === studyUid);
      if (!item) {
        send(404, []);
        return;
      }
      const shape: 'tagged' | 'flat' =
        Number(item.case.case_id.slice(-2)) % 2 === 0 ? 'tagged' : 'flat';
      send(
        200,
        item.archive.series.map((series) =>
          toDicomJson(
            {
              seriesInstanceUid: series.series_instance_uid,
              studyInstanceUid: series.study_instance_uid,
              patientId: item.archive.patient_id,
              modality: series.modality,
              seriesDescription: series.series_description,
              numberOfInstances: series.number_of_instances,
              rows: series.rows,
              columns: series.columns,
              pixelSpacing: series.pixel_spacing,
              sliceThickness: series.slice_thickness,
              windowCenter: series.window_center,
              windowWidth: series.window_width,
              bitsAllocated: 16,
            },
            shape,
          ),
        ),
      );
      return;
    }

    // GET /dicom-web/studies/{study}/series/{series}/instances
    const instancesMatch = /^\/dicom-web\/studies\/([^/]+)\/series\/([^/]+)\/instances$/.exec(url.pathname);
    if (instancesMatch) {
      const seriesUid = decodeURIComponent(instancesMatch[2] ?? '');
      const item = cases
        .map((c) => c.archive.series.find((s) => s.series_instance_uid === seriesUid))
        .find((s) => s !== undefined);
      if (!item) {
        send(404, []);
        return;
      }
      const owner = cases.find((c) =>
        c.archive.series.some((s) => s.series_instance_uid === seriesUid),
      );
      const shape: 'tagged' | 'flat' =
        owner && Number(owner.case.case_id.slice(-2)) % 2 === 0 ? 'tagged' : 'flat';
      send(
        200,
        item.instances.map((instance) =>
          toDicomJson(
            {
              sopInstanceUid: instance.sop_instance_uid,
              seriesInstanceUid: seriesUid,
              instanceNumber: instance.instance_number,
              frameNumber: instance.frame_number,
            },
            shape,
          ),
        ),
      );
      return;
    }

    send(404, { error: 'not_found' });
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/dicom-web`,
    requests,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}

/* -------------------------------------------------------------------------- */
/* 排台替身（本机 HTTP，测试数据层）                                            */
/* -------------------------------------------------------------------------- */

export interface SchedulingStandIn {
  baseUrl: string;
  requests: Array<{ method: string; url: string; authorized: boolean; idempotencyKey: string }>;
  close: () => Promise<void>;
}

/** 起一个本机排台替身：认路径、认 Bearer、认幂等键，回一个回执号。 */
export async function startSchedulingStandIn(): Promise<SchedulingStandIn> {
  const requests: SchedulingStandIn['requests'] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        authorized: Boolean(req.headers.authorization),
        idempotencyKey: String(req.headers['idempotency-key'] ?? ''),
      });
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: { case_id?: string; plan_version?: number } = {};
      try {
        body = JSON.parse(raw) as { case_id?: string; plan_version?: number };
      } catch {
        body = {};
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          receipt_code: `RCPT-BENCH-${body.case_id ?? 'UNKNOWN'}-V${body.plan_version ?? 1}`,
          accepted_at: '2026-11-24T09:00:00+08:00',
          case_id: body.case_id ?? null,
          plan_version: body.plan_version ?? null,
          status: 'written_back',
        }),
      );
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}

/* -------------------------------------------------------------------------- */
/* 五段计时                                                                     */
/* -------------------------------------------------------------------------- */

export interface SegmentTimings {
  archive_search: number;
  hanging_layout: number;
  measurement: number;
  confirm: number;
  writeback: number;
  total: number;
}

export interface CaseBenchResult {
  case_id: string;
  body_part: string;
  operation_level: string;
  series_count: number;
  measurement_count: number;
  entry_count: number;
  granularity_counts: Record<string, number>;
  template_state: string;
  writable: boolean;
  receipt_code: string | null;
  timings_ms: SegmentTimings;
}

/** 把方案条目投影成写回契约认识的字段（其余字段不进写回体）。 */
function projectEntries(entries: PlanEntry[]): Array<Record<string, unknown>> {
  return entries.map((entry) => ({
    param_name: entry.param_name,
    value: entry.value,
    unit: entry.unit,
    tool_name: entry.tool_name,
    study_instance_uid: entry.study_instance_uid,
    series_instance_uid: entry.series_instance_uid,
    sop_instance_uid: entry.sop_instance_uid,
    frame_number: entry.frame_number,
    granularity: entry.granularity,
    note: entry.note,
    measurement_id: entry.measurement_id,
    revision: entry.revision,
  }));
}

/** 跑完一个台次的五段，返回各段耗时（毫秒）与可核对的事实。 */
export async function runCase(
  item: BenchCase,
  context: {
    client: DicomwebClient;
    query: StudyQuery;
    writer: WritebackClient;
  },
): Promise<CaseBenchResult> {
  const caseRecord = item.case;

  // ① 检索：QIDO-RS 检索 → 序列清单 → 逐序列 WADO-RS 元数据。
  const t0 = process.hrtime.bigint();
  const studies = await context.query.searchStudies(caseRecord.encounter_no);
  const studyUid = studies.studies[0]?.studyInstanceUid ?? '';
  const seriesSummaries = await context.query.findSeries(studyUid);
  const seriesUids = seriesSummaries.map((s) => s.seriesInstanceUid).filter((uid) => uid !== '');
  const aggregate = await context.query.loadSeriesMetadata(studyUid, seriesUids);
  const t1 = process.hrtime.bigint();

  // 归档索引：条目绑定链要靠它判断「这个 UID 在不在归档里」。
  const rawSeries = item.archive.series.map((series) => ({
    seriesInstanceUid: series.series_instance_uid,
    studyInstanceUid: series.study_instance_uid,
    patientId: item.archive.patient_id,
    modality: series.modality,
    seriesDescription: series.series_description,
    numberOfInstances: series.number_of_instances,
    rows: series.rows,
    columns: series.columns,
    pixelSpacing: series.pixel_spacing,
    sliceThickness: series.slice_thickness,
    windowCenter: series.window_center,
    windowWidth: series.window_width,
    // 归档元数据解析器按 DICOM 业务字段名取值，样本文件用院内 snake_case 写法，这里落一次名。
    instances: series.instances.map((instance) => ({
      sopInstanceUid: instance.sop_instance_uid,
      seriesInstanceUid: series.series_instance_uid,
      instanceNumber: instance.instance_number,
      frameNumber: instance.frame_number,
    })),
  }));
  const archiveIndex = buildArchiveIndex(
    parseArchiveSample({
      studyInstanceUid: item.archive.study_instance_uid,
      patientId: item.archive.patient_id,
      series: rawSeries,
    }),
  );

  // ② 排版：科室入路模板解析 + 视口网格。
  const t2 = process.hrtime.bigint();
  const resolution = resolveTemplate(caseRecord.body_part, caseRecord.operation_level, {
    deptCode: caseRecord.dept_code,
  });
  const steps = flattenSteps(resolution.protocol);
  // 模板可能没有阶段（降级成单视口默认模板），按阶段逐个算视口网格，不硬取第一个阶段。
  const grids = resolution.protocol.stages.map((stage) => stageGrid(resolution.protocol, stage.stageId));
  void grids;
  void steps;
  const t3 = process.hrtime.bigint();

  // ③ 测量：几何算子 + 测量记录构造。
  const t4 = process.hrtime.bigint();
  const measurements = item.measurements.map((m) =>
    createMeasurementRecord({
      measurement_id: m.measurement_id,
      tool_name: m.tool_name,
      points: m.points,
      unit: m.unit,
      param_name: m.param_name,
      study_instance_uid: m.study_instance_uid,
      reference_series_uid: m.reference_series_uid,
      sop_instance_uid: m.sop_instance_uid,
      frame_number: m.frame_number,
      created_by: m.created_by,
      created_at: m.created_at,
      revision: m.revision,
    }),
  );
  const t5 = process.hrtime.bigint();

  // ④ 确认：方案条目构建 + 硬拒判判定 + 确认层装配。
  const t6 = process.hrtime.bigint();
  const outcome = buildPlanEntries(caseRecord, measurements, archiveIndex);
  const payload = {
    case_id: caseRecord.case_id,
    encounter_no: caseRecord.encounter_no,
    plan_version: 1,
    status: 'pending_confirm',
    confirmed_by: caseRecord.surgeon_code,
    confirmed_at: '2026-11-24T09:00:00+08:00',
    entries: projectEntries(outcome.entries),
  };
  const normalized = normalizePlanPayload(payload);
  const evaluation = evaluateWritebackRules({
    raw_payload: payload as unknown as Record<string, unknown>,
    plan: normalized,
    case_context: {
      case_id: caseRecord.case_id,
      encounter_no: caseRecord.encounter_no,
      patient_id: caseRecord.patient_id,
      surgeon_code: caseRecord.surgeon_code,
      surgeon_code_at_confirm: caseRecord.surgeon_code,
      archive_patient_id: studies.archivePatientId,
    },
    recorded_surgeon: caseRecord.surgeon_code,
    idempotency: {
      idempotency_key: `plan/${caseRecord.case_id}/1`,
      completed: false,
    },
    archive: {
      seriesByUid: archiveIndex.seriesByUid,
      instanceBySop: archiveIndex.instanceBySop,
    },
  });
  const panel = buildConfirmPanel({
    case_id: caseRecord.case_id,
    plan_version: 1,
    surgeon_code: caseRecord.surgeon_code,
    surgeon_name: caseRecord.surgeon_name,
    actor_code: caseRecord.surgeon_code,
    encounter_no: caseRecord.encounter_no,
    second_identity: caseRecord.patient_id,
    entries: outcome.entries,
    plan_status: 'pending_confirm',
    queue_state: null,
    hard: evaluation,
    prompts: null,
  });
  const t7 = process.hrtime.bigint();

  // ⑤ 写回：真实 HTTP POST 到排台系统（Bearer + 幂等键）。
  const t8 = process.hrtime.bigint();
  const result = await context.writer.postSurgeryPlan(payload);
  const t9 = process.hrtime.bigint();

  const ms = (from: bigint, to: bigint): number => Number(to - from) / 1e6;
  const timings: SegmentTimings = {
    archive_search: ms(t0, t1),
    hanging_layout: ms(t2, t3),
    measurement: ms(t4, t5),
    confirm: ms(t6, t7),
    writeback: ms(t8, t9),
    total: ms(t0, t9),
  };

  const granularity_counts: Record<string, number> = {};
  for (const entry of outcome.entries) {
    granularity_counts[entry.granularity] = (granularity_counts[entry.granularity] ?? 0) + 1;
  }

  return {
    case_id: caseRecord.case_id,
    body_part: caseRecord.body_part,
    operation_level: caseRecord.operation_level,
    series_count: seriesUids.length,
    measurement_count: measurements.length,
    entry_count: outcome.entries.length,
    granularity_counts,
    template_state: resolution.state,
    writable: evaluation.writable && panel.can_confirm,
    receipt_code: result.receipt_code,
    timings_ms: timings,
  };
}

/** 中位数。 */
export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/** 跑完整基准：每台重复 N 轮取中位数。 */
export async function runBenchmark(options: {
  iterations?: number;
  caseSetPath?: string;
} = {}): Promise<{
  iterations: number;
  cases: CaseBenchResult[];
  segment_median_ms: Record<string, number>;
  case_total_median_ms: number;
  machine_seconds_per_case: number;
  environment: Record<string, unknown>;
}> {
  const iterations = options.iterations ?? 5;
  const caseSet = loadCaseSet(options.caseSetPath);
  const archive = await startArchiveStandIn(caseSet.cases);
  const scheduling = await startSchedulingStandIn();

  // 凭据从环境变量读（与生产同一条路），替身只提供本机地址。
  process.env.DICOMWEB_BASE_URL = archive.baseUrl;
  process.env.DICOMWEB_TOKEN = process.env.DICOMWEB_TOKEN || 'bench-dicomweb-token';
  process.env.OR_SCHEDULING_BASE_URL = scheduling.baseUrl;
  process.env.OR_SCHEDULING_TOKEN = process.env.OR_SCHEDULING_TOKEN || 'bench-scheduling-token';

  const client = new DicomwebClient();
  const query = new StudyQuery({ client });
  const writer = new WritebackClient();

  const perCase: Array<{
    item: BenchCase;
    timings: SegmentTimings[];
    last: CaseBenchResult;
  }> = [];

  try {
    for (const item of caseSet.cases) {
      const timings: SegmentTimings[] = [];
      let last: CaseBenchResult | undefined;
      for (let round = 0; round < iterations; round += 1) {
        const result = await runCase(item, { client, query, writer });
        timings.push(result.timings_ms);
        last = result;
      }
      perCase.push({ item, timings, last: last as CaseBenchResult });
    }
  } finally {
    await archive.close();
    await scheduling.close();
  }

  const segmentKeys: SegmentKey[] = [
    'archive_search',
    'hanging_layout',
    'measurement',
    'confirm',
    'writeback',
  ];
  const segment_median_ms: Record<string, number> = {};
  for (const key of segmentKeys) {
    const all = perCase.flatMap((row) => row.timings.map((t) => t[key]));
    segment_median_ms[key] = Number(median(all).toFixed(3));
  }
  const totals = perCase.flatMap((row) => row.timings.map((t) => t.total));
  const case_total_median_ms = Number(median(totals).toFixed(3));

  return {
    iterations,
    cases: perCase.map((row) => row.last),
    segment_median_ms,
    case_total_median_ms,
    machine_seconds_per_case: Number((case_total_median_ms / 1000).toFixed(4)),
    environment: {
      node_version: process.version,
      platform: `${process.platform}-${process.arch}`,
      cpu_model: process.env.BENCH_CPU_MODEL ?? '未记录（填入后此字段才作数）',
      iterations,
      case_count: perCase.length,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 命令行入口                                                                   */
/* -------------------------------------------------------------------------- */

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let iterations = 5;
  let outPath = join(PROJECT_ROOT, 'reports', 'benchmark.json');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--iterations' && argv[i + 1]) {
      iterations = Number.parseInt(argv[i + 1] as string, 10);
      i += 1;
    } else if (argv[i] === '--out' && argv[i + 1]) {
      outPath = resolve(argv[i + 1] as string);
      i += 1;
    }
  }

  const result = await runBenchmark({ iterations });
  const report = {
    schema: 'product-benchmark/v1',
    generated_at: new Date().toISOString(),
    scope: {
      measured: '机器处理耗时（服务端检索 / 排版 / 测量 / 确认 / 出站写回）',
      not_measured: '术者在浏览器上的操作节拍（点开台次、拖拽测量线、点确认的等待）',
      unit: 'milliseconds',
      baseline_source: 'tests/bench/baseline.json（人工基线采集包，本轮未采集）',
      honesty_note:
        '本文件的数字只说明机器侧处理耗时。人工基线与术者操作节拍尚未采集，不得据此宣称「40 分钟压到 6 分钟」。',
    },
    segments: SEGMENT_LABELS,
    ...result,
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log(`产品侧端到端基准：${result.cases.length} 例台次 × ${iterations} 轮`);
  for (const [key, value] of Object.entries(result.segment_median_ms)) {
    console.log(`  ${SEGMENT_LABELS[key as SegmentKey]}：中位 ${value} ms`);
  }
  console.log(`  合计：中位 ${result.case_total_median_ms} ms/台（${result.machine_seconds_per_case} 秒/台，机器侧）`);
  console.log('产物：reports/benchmark.json');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
