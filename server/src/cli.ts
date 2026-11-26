#!/usr/bin/env node
/**
 * 术前影像测量方案系统 · 命令行入口。
 *
 * **这个命令行是运维与排障通道，不承担日常业务操作。**
 * 量测、确认、挂回台次都在浏览器工作台里做（HTTP 路由），
 * 命令行只做四件事：自检（doctor）、看状态、导出产物、跑基准。
 *
 * 子命令：
 *   slice  <caseFile> [--series <file>] [--out <file>]  竖切：台次样例 → 方案条目 CSV
 *   bench  [--mode slice|e2e] [--iterations N] [--case <file>]
 *                                                       基准测量（默认竖切链路；e2e 复用 T52 的端到端测量脚本）
 *   doctor [--db <file>] [--out <file>] [--port N] [--skip-network]
 *                                                       部署自检：环境变量 / 归档与排台连通性 / 库结构 / 队列积压（逐项给结论与修复建议）
 *   serve                                               起常驻服务（/healthz + 竖切结果预览）
 *   hanging                                             科室入路模板解析（量测→核对→确认三步）
 *   measure                                             测量记录 schema 自检（单位口径与几何测值）
 *   store                                               测量记录落库（新增/修改/撤销/跳转定位）
 *   jump    --measurement <id>                          测量跳转定位（视口定位到该层 / 说明为何跳不动）
 *   plan-card                                           术前影像方案卡（HTML + JSON，带证据粒度列）
 *   plan-card-export                                    方案卡导出页（自带样式的 HTML 文件 + 清单，默认脱敏）
 *   archive --case-id <台次号>                          产物归档（方案卡 + 条目 CSV + 审计包 + 清单，逐行对账 + 脱敏扫描）
 *   export                                              测量导出 CSV（UTF-8 BOM，Excel 直接打开）
 *   binding                                             四级实体绑定链（台次→检查→序列→实例）+ 身份查对
 *   case-state --case-id <台次号> [--to <状态>]          台次状态机（推进 / 查询 / 状态历史）
 *   plan-state --case-id <台次号> --plan-version <n>     方案状态机（推进 / 查询 / 状态历史）
 *   plan-version --case-id <台次号> [--submit|--cancel|--from N --to M]  方案版本链（提交 / 撤销 / 差异）
 *   idempotency --case-id <台次号> [--key <幂等键>]      幂等键与重复提交去重（提交 + 原样重投 + 台账）
 *   writeback-receipts                                  写回回执分类口径表（2xx / 4xx / 409 / 5xx / 网络中断 → 徽标与队列去向）
 *   replay-writeback --case <台次号> --actor <工号>      写回死信与人工重放（复检 R1/R3/R5/R7 + 同一把幂等键）
 *   rules                                                条款硬拒判闸口（R1/R3/R5/R7/R9 逐条判定，只判不发）
 *   rules-hints [--catalog <授权目录.json>]              条款提示组（R2/R4/R6/R8 比对式提示）+ 红底/黄底分流
 *   consult-note [--conclusion <结论>] [--dry-run]        术前讨论结论回写（记入病历；失败进待写队列，不阻断确认）
 *   rule-matrix [--with-probes]                          规则矩阵（依据 / 算子 / 可判定性 / 命中数 / 误判数 / 生效状态）
 *   rule-recall --case <台次号> --plan-version <n>       判据版本回看（这一版当时按哪版规则判的）
 *   case-adapter                                         台次取数归一（别名表 + 两种列名写法逐字段比对 + 缺关键列整批拒收）
 *   sql-adapter [--date YYYY-MM-DD]                       台次取数：院内 HIS / 手麻只读视图（连接信息只从环境变量读）
 *   file-adapter [--date YYYY-MM-DD]                      台次取数：排台每日导出 xlsx 文件投递
 *   rest-adapter [--date YYYY-MM-DD]                      台次取数：排台正式接口（Bearer 令牌只从环境变量读）
 *   case-board [--date YYYY-MM-DD]                        台次板：取数接力 + 状态徽标 + 来源标注（落 reports/case-board.json）
 *   retention [--retain-years N]                          保留期归档（按年分区 + 到期整表删 + 逐表留痕，可重入）
 *   storage-usage                                          存储用量统计（逐表行数与占用字节）
 */

import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

import {
  buildArchiveIndex,
  buildArchiveIndexFromSeries,
  parseArchiveSample,
} from './dicomweb/metadata.ts';
import type { ArchiveIndex } from './dicomweb/metadata.ts';
import type { RawRecord } from './dicomweb/metadata.ts';
import { CaseImagingTracker } from './dicomweb/degradation.ts';
import { createDicomwebClient } from './dicomweb/client.ts';
import { StudyQuery } from './dicomweb/query.ts';
import { buildPlanEntries, toCsv } from './domain/planEntry.ts';
import { patientAnchors, resolveBindingChain, summarizeBindingChain } from './domain/binding.ts';
import type { PlanWarning } from './domain/planEntry.ts';
import { buildPlanCard, renderPlanCardHtml } from './domain/planCard.ts';
import {
  buildPlanCardExportManifest,
  buildPlanCardExportPage,
  planCardExportFileName,
  renderPlanCardExportHtml,
} from './export/planCardExport.ts';
import { buildArchiveBundle, collectWritebackReceipts } from './export/archiveBundle.ts';
import type { WritebackReceipt } from './export/auditPackage.ts';
import type { ExportConsent } from './export/gate.ts';
import { createPlanCardExportHandler } from './web/planCardExport.ts';
import {
  MEASUREMENT_EXPORT_COLUMNS,
  exportMeasurementsCsv,
  findForbiddenExportFields,
} from './export/measurements.ts';
import type { MeasurementExportRow } from './export/measurements.ts';
import type { CaseRecord, MeasurementRecord, PlanEntry, Point } from './domain/types.ts';
import { resolveLengthUnit } from './measurements/geometry.ts';
import { resolveJumpTarget } from './measurements/jump.ts';
import {
  MEASUREMENT_SCHEMA_KEYS,
  createMeasurementRecord,
  validateMeasurementRecord,
} from './measurements/schema.ts';
import type { CreateMeasurementInput } from './measurements/schema.ts';
import { MeasurementStore } from './measurements/store.ts';
import { flattenSteps, resolveTemplate, summarizeProtocol } from './hanging/protocol.ts';
import { stageGrid } from './hanging/protocol.ts';
import { matchTemplate, matchSummary } from './hanging/match.ts';
import { replayWorkflow } from './hanging/replay.ts';
import type { StepActivation } from './hanging/steps.ts';
import { buildToolAvailabilityMatrix } from './hanging/toolMatrix.ts';
import { createJsonLogger } from './observability/logger.ts';
import {
  CASE_ACTOR_ROLES,
  CASE_STATUS_LABELS,
  CASE_TRANSITION_TRIGGERS,
  CaseStateError,
  allowedTargets,
  assertTransitionTableComplete,
  defaultRoleFor,
  describeTransitionTable,
} from './domain/caseState.ts';
import type { CaseActorRole, CaseStatus, CaseTransitionTrigger } from './domain/caseState.ts';
import { CaseStateStore } from './store/caseStates.ts';
import {
  PLAN_ACTOR_ROLES,
  PLAN_STATUS_LABELS,
  PLAN_TRANSITION_TRIGGERS,
  PLAN_TRIGGER_LABELS,
  PlanStateError,
  allowedPlanTargets,
  assertPlanTransitionTableComplete,
  defaultPlanRoleFor,
  describePlanTransitionTable,
} from './domain/planState.ts';
import type { PlanActorRole, PlanStatus, PlanTransitionTrigger } from './domain/planState.ts';
import { PlanStateStore } from './store/planStates.ts';
import { PlanVersionError } from './domain/planVersion.ts';
import { PlanIdempotencyError } from './domain/idempotency.ts';
import { PlanVersionStore } from './store/planVersions.ts';
import { PlanIdempotencyStore } from './store/planIdempotency.ts';
import { submitPlanVersion } from './store/planVersionFlow.ts';
import { ARCHIVE_PREFLIGHT_PATH, createArchivePreflightHandler } from './web/archive.ts';
import {
  ARCHIVE_FRAME_PATH,
  ARCHIVE_SERIES_PATH,
  createArchiveFrameHandlers,
} from './web/frame.ts';
import { MEASUREMENTS_PATH, createMeasurementRoutes } from './web/measurements.ts';
import { PLAN_ENTRIES_PATH, createPlanEntriesHandler } from './web/planEntries.ts';
import { CONFIRM_PANEL_PREFIX, createConfirmPanelHandler } from './web/confirmPanel.ts';
import { createPlanDraftHandler } from './web/planDraft.ts';
import { CASE_STATE_PREFIX, createCaseStateHandler } from './web/caseState.ts';
import { PLAN_STATE_PREFIX, createPlanStateHandler } from './web/planState.ts';
import { PLAN_VERSION_PREFIX, createPlanVersionHandler } from './web/planVersions.ts';
import { PLAN_IDEMPOTENCY_PREFIX, createPlanIdempotencyHandler } from './web/planIdempotency.ts';
import { AUDIT_CASE_PREFIX, createAuditHandler } from './web/audit.ts';
import { createExportConsentHandler } from './web/exportConsent.ts';
import { ExportConsentStore } from './store/exportConsents.ts';
import { STORAGE_USAGE_PATH, createStorageHandler } from './web/storage.ts';
import { AuditError, AuditStore } from './store/audit.ts';
import { collectBasisRefs, collectSeriesRefs } from './domain/audit.ts';
import { buildPlanIdempotencyKey } from './domain/idempotency.ts';
import { HANGING_TEMPLATE_PATH, createHangingTemplateHandler } from './web/hanging.ts';
import { MEASUREMENT_JUMP_PREFIX, createMeasurementJumpHandler } from './web/jump.ts';
import { createRequestHandler } from './web/handler.ts';
import { EventBus } from './events/bus.ts';
import { InboundEventService, resolveInboundMode } from './events/inbound.ts';
import { createRealtimeRoutes } from './events/routes.ts';
import { RealtimeEventStore } from './events/store.ts';
import { SseHub, resolveSseConfig } from './events/sse.ts';
import { EventTailer } from './events/tailer.ts';
import { WritebackClient } from './writeback/client.ts';
import { WRITEBACK_BODY_FIELDS, WRITEBACK_ENTRY_FIELDS, buildWritebackRequestPlan } from './writeback/body.ts';
import { describeWritebackError } from './writeback/errors.ts';
import {
  buildPlanWritebackReceipt,
  classifyWritebackError,
  classifyWritebackResponse,
  describeWritebackReceiptTable,
  formatFieldErrorsForDisplay,
} from './writeback/receipts.ts';
import { normalizePlanPayload } from './writeback/fieldAliases.ts';
import { assertWritable } from './rules/engine.ts';
import type { RuleCaseContext, RuleEvaluation } from './rules/engine.ts';
import {
  PROMPT_RULE_IDS,
  PROMPT_RULE_NOTES,
  dispatchRuleFindings,
  evaluatePromptRules,
} from './rules/hints.ts';
import type { PromptEvaluationInput } from './rules/hints.ts';
import { ConsultNoteClient } from './writeback/consultNote.ts';
import { buildConsultNoteBody } from './writeback/consultNote.ts';
import { writeConsultNote } from './writeback/consultNoteFlow.ts';
import { ConsultNoteStore } from './store/consultNotes.ts';
import { QUEUE_STATE_LABELS, WritebackQueue, WritebackQueueError } from './writeback/queue.ts';
import { WritebackReplayService, WritebackReplayError } from './writeback/replay.ts';
import { WritebackQueueStore } from './store/writebackQueue.ts';
import { openDatabase } from './store/db.ts';
import { EXPECTED_INDEXES, EXPECTED_TABLES, migrate } from './store/migrate.ts';
import {
  DEFAULT_RETAIN_YEARS,
  listCleanupLog,
  listPartitionTables,
  runRetention,
  storageUsage,
} from './store/retention.ts';
import type { CleanupLogEntry } from './store/retention.ts';
import {
  RULE_MATRIX_CSV_COLUMNS,
  assertNoOrphanRows,
  buildRuleMatrix,
  ruleCriterionLocation,
  toRuleMatrixCsv,
} from './rules/matrix.ts';
import type { RuleMatrixRow } from './rules/matrix.ts';
import { buildAttributionReport } from './rules/attribution.ts';
import { evaluateGoldSet, loadGoldFixtures, verdictLabel } from './rules/evaluate.ts';
import { runAllProbes } from './rules/probes.ts';
import {
  currentRuleSetVersion,
  ruleSetRegistryPath,
} from './rules/version.ts';
import { recallRuleSetForPlanVersion } from './store/ruleSetRecall.ts';
import {
  CASE_CRITICAL_FIELDS,
  CASE_OPTIONAL_FIELDS,
  CASE_REQUIRED_FIELDS,
  describeCaseAliasTable,
  normalizeCaseRows,
} from './adapters/caseAdapter.ts';
import { CaseBatchRejectedError } from './adapters/types.ts';
import { HisSqlViewAdapter, HIS_SQL_DEGRADATIONS } from './adapters/sqlAdapter.ts';
import type { HisSqlDiagnostics } from './adapters/sqlAdapter.ts';
import { SchedulingFileAdapter } from './adapters/fileAdapter.ts';
import type { SchedulingFileDiagnostics } from './adapters/fileAdapter.ts';
import { SchedulingApiAdapter } from './adapters/restAdapter.ts';
import type { SchedulingApiDiagnostics } from './adapters/restAdapter.ts';
import {
  CASE_SOURCE_LABELS,
  createCaseAdapters,
  fetchCasesFromSources,
  resolveCaseSourceOrder,
  resolveCaseSourcePreference,
} from './adapters/caseSources.ts';
import {
  CASE_BOARD_PATH,
  CaseBoardService,
  createCaseBoardHandler,
  rangeForDay,
  todayInShanghai,
} from './web/caseBoard.ts';
import { DOCTOR_STATUS_LABELS, runDoctor } from './ops/doctor.ts';
import { buildHealthReport } from './ops/health.ts';
import { runBenchmark, SEGMENT_LABELS } from '../../scripts/bench-e2e.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

interface SampleBundle {
  caseRecord: CaseRecord;
  measurements: MeasurementRecord[];
  entries: PlanEntry[];
  warnings: PlanWarning[];
}

/** 台次时间归一：支持 `YYYY-MM-DDTHH:mm:ss+08:00` 与 `YYYY/MM/DD HH:mm` 两种院内常见写法。 */
export function normalizeScheduledAt(value: string): string {
  const iso = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(:(\d{2}))?([+-]\d{2}:\d{2}|Z)?$/.exec(value);
  if (iso) {
    return value;
  }
  const slash = /^(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (slash) {
    const [, y, m, d, hh, mm, ss] = slash;
    return `${y}-${m}-${d}T${hh}:${mm}:${ss ?? '00'}+08:00`;
  }
  return value;
}

function readJson(path: string): RawRecord {
  const text = readFileSync(path, 'utf8');
  return JSON.parse(text) as RawRecord;
}

/**
 * 排台日偏移（YYYY-MM-DD 加减天数）。
 *
 * 跨月跨年都按真实日历算，不做「30 天 = 下个月同一天」那种近似。
 */
export function shiftDay(day: string, deltaDays: number): string {
  const [year, month, date] = day.split('-').map((part) => Number.parseInt(part, 10));
  const probe = new Date(Date.UTC(year, month - 1, date + deltaDays));
  return probe.toISOString().slice(0, 10);
}

function normalizeCase(raw: RawRecord): CaseRecord {
  const base = raw as unknown as CaseRecord;
  return {
    ...base,
    scheduled_at: normalizeScheduledAt(String(base.scheduled_at ?? '')),
  };
}

/** 读取台次样例 + 归档样例，跑竖切链路。 */
export function runSlice(casePath: string, seriesPath: string): SampleBundle {
  const caseRaw = readJson(casePath);
  const caseRecord = normalizeCase(caseRaw.case as unknown as RawRecord);
  const measurements = (Array.isArray(caseRaw.measurements) ? caseRaw.measurements : []) as MeasurementRecord[];
  const archiveRaw = readJson(seriesPath);
  const archive = buildArchiveIndex(parseArchiveSample(archiveRaw));
  const outcome = buildPlanEntries(caseRecord, measurements, archive);
  return {
    caseRecord,
    measurements,
    entries: outcome.entries,
    warnings: outcome.warnings,
  };
}

function resolveSeriesPath(casePath: string, explicit?: string): string {
  if (explicit) {
    return resolve(explicit);
  }
  return join(dirname(resolve(casePath)), 'dicom-series-sample.json');
}

function printSliceSummary(bundle: SampleBundle, outPath: string): void {
  const instance = bundle.entries.filter((e) => e.granularity === 'instance').length;
  const series = bundle.entries.filter((e) => e.granularity === 'series').length;
  const pending = bundle.entries.filter((e) => e.granularity === 'unbound').length;
  console.log('术前影像测量方案系统 · 竖切');
  console.log(`  台次：${bundle.caseRecord.case_id}（${bundle.caseRecord.body_part}，术者 ${bundle.caseRecord.surgeon_code}）`);
  console.log(`  排台时间：${bundle.caseRecord.scheduled_at}`);
  console.log(`  测量记录：${bundle.measurements.length} 条 → 方案条目：${bundle.entries.length} 条`);
  console.log(`  证据粒度：实例级 ${instance} 条 / 序列级 ${series} 条 / 待补 ${pending} 条`);
  console.log(`  产物：${outPath}`);
  if (bundle.warnings.length > 0) {
    console.log('  提示与降级：');
    for (const warning of bundle.warnings) {
      const who = warning.measurement_id ? `[${warning.measurement_id}] ` : '';
      console.log(`    - ${warning.code} ${who}${warning.message}`);
    }
  }
}

function cmdSlice(argv: string[]): number {
  const casePath = argv[0];
  if (!casePath) {
    console.error('用法：npm run slice -- <caseFile> [--series <file>] [--out <file>]');
    return 2;
  }
  let seriesPath: string | undefined;
  let outPath = join(PROJECT_ROOT, 'out', 'plan-entries.csv');
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === '--series' && argv[i + 1]) {
      seriesPath = argv[i + 1] as string;
      i += 1;
    } else if (argv[i] === '--out' && argv[i + 1]) {
      outPath = resolve(argv[i + 1] as string);
      i += 1;
    }
  }
  const bundle = runSlice(casePath, resolveSeriesPath(casePath, seriesPath));
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, toCsv(bundle.entries), 'utf8');
  printSliceSummary(bundle, outPath);
  return 0;
}

/**
 * `migrate` 子命令：跑版本化迁移并把结果落成可核对产物。
 *
 * 迁移本身是「启动即跑」的动作（各 store 打开连接时都会跑一遍），
 * 这个子命令是**运维通道**：部署时先手动跑一次，把「这个库现在是第几版结构、
 * 这次跳过了哪些版本」写进报告，出问题时不用猜。
 */
function cmdMigrate(argv: string[]): number {
  let dbPath = process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
  let outPath = join(PROJECT_ROOT, 'reports', 'schema-migration.json');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--db' && argv[i + 1]) {
      dbPath = resolve(argv[i + 1] as string);
      i += 1;
    } else if (argv[i] === '--out' && argv[i + 1]) {
      outPath = resolve(argv[i + 1] as string);
      i += 1;
    }
  }
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = openDatabase(dbPath);
  try {
    const result = migrate(db);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { name: string }[];
    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { name: string }[];
    const ledger = db
      .prepare('SELECT version, name, applied_at, checksum FROM schema_migrations ORDER BY version')
      .all() as { version: number; name: string; applied_at: string; checksum: string }[];
    const report = {
      generated_at: new Date().toISOString(),
      database: dbPath,
      schema_version: result.to_version,
      from_version: result.from_version,
      applied: result.applied,
      skipped: result.skipped,
      drifted: result.drifted,
      ledger,
      tables: tables.map((row) => row.name),
      indexes: indexes.map((row) => row.name),
      expected_tables: EXPECTED_TABLES,
      expected_indexes: EXPECTED_INDEXES,
      missing_tables: EXPECTED_TABLES.filter((name) => !tables.some((row) => row.name === name)),
      missing_indexes: EXPECTED_INDEXES.filter((name) => !indexes.some((row) => row.name === name)),
      note: '迁移幂等：再跑一次不会重复建表，也不会重复记台账。',
    };
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(
      `库结构迁移：第 ${result.from_version} 版 → 第 ${result.to_version} 版` +
        `（本次执行 ${result.applied.length} 项，跳过 ${result.skipped.length} 项）`,
    );
    for (const item of result.applied) {
      console.log(`  [执行] v${item.version} ${item.name}：${item.detail}`);
    }
    for (const item of result.skipped) {
      console.log(`  [跳过] v${item.version} ${item.name}：已在台账里，不重复建表`);
    }
    for (const item of result.drifted) {
      console.log(`  [漂移] v${item.version} ${item.name}：已落库的 DDL 与当前代码不一致，应补一版新迁移`);
    }
    console.log(
      `表 ${report.tables.length} 张 / 索引 ${report.indexes.length} 条，缺表 ${report.missing_tables.length} 个`,
    );
    console.log(`产物：${outPath}`);
    return report.missing_tables.length === 0 && report.missing_indexes.length === 0 ? 0 : 1;
  } finally {
    db.close();
  }
}

/**
 * `bench` 子命令：基准测量。
 *
 * 两种口径，别混：
 * - 默认（`--mode slice`）：量**竖切链路**（读样例 → 解析归档元数据 → 几何测量 →
 *   方案条目 → CSV 序列化）的耗时，落 `reports/bench-slice.json`；
 * - `--mode e2e`：量**产品侧端到端**（检索 → 排版 → 测量 → 确认 → 写回五段），
 *   复用 T52 的测量脚本 `scripts/bench-e2e.ts`（唯一真源，不另写一份口径），
 *   落 `reports/benchmark.json`。
 *
 * 两者都只量**机器处理耗时**，不含术者在浏览器上的操作节拍——
 * 那一段属于人工实测，口径见 `docs/benchmark.md`。
 */
async function cmdBench(argv: string[]): Promise<number> {
  let iterations = 50;
  let casePath = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  let mode: 'slice' | 'e2e' = 'slice';
  let outPath = '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--iterations' && argv[i + 1]) {
      iterations = Number.parseInt(argv[i + 1] as string, 10);
      i += 1;
    } else if (argv[i] === '--case' && argv[i + 1]) {
      casePath = resolve(argv[i + 1] as string);
      i += 1;
    } else if (argv[i] === '--mode' && argv[i + 1]) {
      mode = argv[i + 1] === 'e2e' ? 'e2e' : 'slice';
      i += 1;
    } else if (argv[i] === '--out' && argv[i + 1]) {
      outPath = resolve(argv[i + 1] as string);
      i += 1;
    }
  }

  if (mode === 'e2e') {
    // 复用 T52 的测量脚本：端到端五段的口径只有一份。
    const result = await runBenchmark({ iterations });
    const target = outPath === '' ? join(PROJECT_ROOT, 'reports', 'benchmark.json') : outPath;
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
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`产品侧端到端基准：${result.cases.length} 例台次 × ${iterations} 轮`);
    for (const [key, value] of Object.entries(result.segment_median_ms)) {
      console.log(`  ${SEGMENT_LABELS[key as keyof typeof SEGMENT_LABELS]}：中位 ${value} ms`);
    }
    console.log(
      `  合计：中位 ${result.case_total_median_ms} ms/台（${result.machine_seconds_per_case} 秒/台，机器侧）`,
    );
    console.log(`产物：${target}`);
    return 0;
  }

  const seriesPath = resolveSeriesPath(casePath);
  const durations: number[] = [];
  let entries = 0;
  for (let i = 0; i < iterations; i += 1) {
    const started = process.hrtime.bigint();
    const bundle = runSlice(casePath, seriesPath);
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    durations.push(elapsed);
    entries = bundle.entries.length;
  }
  durations.sort((a, b) => a - b);
  const median = durations[Math.floor(durations.length / 2)] ?? 0;
  const report = {
    generated_at: new Date().toISOString(),
    case_file: casePath,
    iterations,
    entries_per_run: entries,
    median_ms: Number(median.toFixed(3)),
    min_ms: Number((durations[0] ?? 0).toFixed(3)),
    max_ms: Number((durations[durations.length - 1] ?? 0).toFixed(3)),
    node_version: process.version,
    note: '竖切链路（读样例 → 解析归档元数据 → 几何测量 → 方案条目 → CSV 序列化）的人工基线口径待 T52 采集实测',
  };
  const target = outPath === '' ? join(PROJECT_ROOT, 'reports', 'bench-slice.json') : outPath;
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`竖切链路基准：${iterations} 次，中位 ${report.median_ms} ms/次，每次产出 ${entries} 条方案条目`);
  console.log(`产物：${target}`);
  return 0;
}

/** 读台次样例里的测量记录（回放用）。 */
function readMeasurements(casePath: string): MeasurementRecord[] {
  try {
    const raw = readJson(casePath);
    return (Array.isArray(raw.measurements) ? raw.measurements : []) as MeasurementRecord[];
  } catch {
    return [];
  }
}

/** 时刻格式化为院内口径（+08:00）。 */
function toHospitalTime(value: string | number | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return typeof value === 'string' ? value : new Date().toISOString();
  }
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}T${pad(
    shifted.getUTCHours(),
  )}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}+08:00`;
}

/** 测量记录里最早的时刻。 */
function earliestCreatedAt(measurements: MeasurementRecord[]): string | undefined {
  let earliest: string | undefined;
  for (const item of measurements) {
    const time = Date.parse(item.created_at);
    if (Number.isNaN(time)) {
      continue;
    }
    if (earliest === undefined || time < Date.parse(earliest)) {
      earliest = item.created_at;
    }
  }
  return earliest;
}

function cmdHanging(argv: string[]): number {
  let bodyPart = '';
  let operationLevel = '';
  let deptCode = '';
  let casePath = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  let stepEnteredAt = '';
  let outPath = join(PROJECT_ROOT, 'reports', 'hanging-template.json');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--body-part' && argv[i + 1]) {
      bodyPart = argv[i + 1] as string;
      i += 1;
    } else if (argv[i] === '--level' && argv[i + 1]) {
      operationLevel = argv[i + 1] as string;
      i += 1;
    } else if (argv[i] === '--dept' && argv[i + 1]) {
      deptCode = argv[i + 1] as string;
      i += 1;
    } else if (argv[i] === '--case' && argv[i + 1]) {
      casePath = resolve(argv[i + 1] as string);
      i += 1;
    } else if (argv[i] === '--step-entered-at' && argv[i + 1]) {
      stepEnteredAt = argv[i + 1] as string;
      i += 1;
    } else if (argv[i] === '--out' && argv[i + 1]) {
      outPath = resolve(argv[i + 1] as string);
      i += 1;
    }
  }

  const resolution = resolveTemplate(bodyPart, operationLevel, { deptCode: deptCode || undefined });
  const match = matchTemplate(bodyPart, operationLevel, { deptCode: deptCode || undefined });
  const summary = summarizeProtocol(resolution.protocol);
  const steps = flattenSteps(resolution.protocol);
  const grids = resolution.protocol.stages.map((stage) => ({
    stage_id: stage.stageId,
    viewports: stageGrid(resolution.protocol, stage.stageId).cells.map((cell) => ({
      index: cell.index,
      role: cell.role,
      label: cell.label,
      assigned: cell.assigned,
    })),
  }));

  // 工具可用性矩阵：每一步 × 每种测量工具的可用性与原因。
  const matrix = buildToolAvailabilityMatrix(steps);

  // 三步引导回放：测量记录取自台次样例，步骤进入时刻按样例重建
  // （运行期由 WorkflowStepsService 在术者切步骤时记录）。
  const measurements = readMeasurements(casePath);
  const earliest = earliestCreatedAt(measurements);
  const measureEnteredAt =
    stepEnteredAt || (earliest ? toHospitalTime(Date.parse(earliest) - 1000) : toHospitalTime(new Date()));
  const reviewEnteredAt = earliest ? toHospitalTime(Date.parse(earliest) + 1000) : measureEnteredAt;
  const activations: StepActivation[] = steps.map((step, index) => ({
    step_id: step.id,
    entered_at: index === 0 ? measureEnteredAt : reviewEnteredAt,
    visit: 1,
  }));
  const frames = replayWorkflow(steps, measurements, { activations });

  const report = {
    generated_at: new Date().toISOString(),
    query: { body_part: bodyPart, operation_level: operationLevel, dept_code: deptCode },
    match: matchSummary(match),
    resolution: {
      state: resolution.state,
      matched: resolution.matched,
      degraded: resolution.degraded,
      message: resolution.message,
      suggested_action: resolution.suggestedAction,
      notes: resolution.notes,
    },
    protocol: summary,
    steps: steps.map((step) => ({
      step_id: step.id,
      label: step.label,
      stage_id: step.hangingProtocol.stageId,
      tools: step.toolIds,
      viewports: step.visibleViewports,
    })),
    tool_matrix: matrix,
    replay: {
      case_file: casePath,
      measurement_count: measurements.length,
      session: {
        note: '步骤进入时刻为按样例重建的会话；运行期由 WorkflowStepsService 在术者切换步骤时记录',
        activations,
      },
      frames,
    },
    grids,
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('术前影像测量方案系统 · 科室入路模板解析');
  console.log(`  查询：部位 ${bodyPart || '（未给）'} · 级别 ${operationLevel || '（未给）'} · 科室 ${deptCode || '（未限定）'}`);
  console.log(`  匹配：${match.outcome_label}（${match.outcome}）· 明细状态 ${match.detail_state}`);
  console.log(`  模板：${match.protocol_name}（${match.protocol_id}）`);
  console.log(`  说明：${match.message}`);
  if (match.suggested_action) {
    console.log(`  建议：${match.suggested_action}`);
  }
  console.log(`  量测许可：${match.measurement_allowed ? '允许' : '不允许'} — ${match.measurement_note}`);
  console.log(`  阶段：${resolution.protocol.stages.length} 个 / 步骤：${steps.length} 步`);
  for (const stage of resolution.protocol.stages) {
    const stageSteps = stage.steps.map((step) => `${step.label}(${step.id})`).join('、');
    console.log(
      `    - ${stage.label}（${stage.stageId}）${stage.layout.label} · 视口 ${stage.viewports.map((viewport) => viewport.label).join(' / ')} · 步骤 ${stageSteps}`,
    );
  }
  console.log('  工具可用性矩阵：');
  for (const row of matrix.steps) {
    const usable = row.tools.filter((item) => item.available).map((item) => item.tool_label);
    console.log(
      `    - ${row.step_label}（${row.step_id}）：${usable.length > 0 ? `可按 ${usable.join(' / ')}` : '不产出新测量（只回看与确认）'}`,
    );
  }
  console.log(`  三步引导回放（测量 ${measurements.length} 条）：`);
  for (const frame of frames) {
    console.log(
      `    - ${frame.step_label}（${frame.step_id}）：本步新增 ${frame.mark_counts.current_step_new} · 其他步骤产生 ${frame.mark_counts.other_step} · 待核对 ${frame.mark_counts.pending_review}`,
    );
  }
  console.log(`  产物：${outPath}`);
  return 0;
}

/**
 * 测量记录 schema 自检：读一份测量样例，按 schema 重建每条记录，
 * 跑几何算子出测值，逐条校验，并判定台次内单位口径是否一致。
 *
 * 用途：术者录完一批测量，本命令给出「哪条测值算不出来、哪条单位口径打架」的可核对结论。
 */
function cmdMeasure(argv: string[]): number {
  const inputPath = argv[0] ?? join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  let outPath = join(PROJECT_ROOT, 'reports', 'measurement-schema.json');

  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === '--out' && argv[i + 1]) {
      outPath = resolve(argv[i + 1] as string);
      i += 1;
    }
  }

  let raw: RawRecord;
  try {
    raw = readJson(resolve(inputPath));
  } catch (error) {
    console.error(`读不到测量样例：${inputPath}（${String(error)}）`);
    return 1;
  }
  const list = Array.isArray(raw) ? raw : Array.isArray(raw.measurements) ? raw.measurements : [];
  if (list.length === 0) {
    console.error(`样例里没有测量记录：${inputPath}`);
    return 1;
  }

  const records: MeasurementRecord[] = [];
  const rowIssues: Array<{ measurement_id: string; issues: string[] }> = [];
  for (const item of list) {
    const input = item as unknown as CreateMeasurementInput;
    try {
      const record = createMeasurementRecord(input);
      const validation = validateMeasurementRecord(record);
      if (!validation.ok) {
        rowIssues.push({
          measurement_id: record.measurement_id,
          issues: validation.issues.map((issue) => `${issue.code}：${issue.message}`),
        });
      }
      records.push(record);
    } catch (error) {
      rowIssues.push({
        measurement_id: String(input?.measurement_id ?? '（缺标识）'),
        issues: [error instanceof Error ? `${(error as { code?: string }).code ?? 'GEOMETRY_FAILED'}：${error.message}` : String(error)],
      });
    }
  }

  const unitResolution = resolveLengthUnit(records);
  const report = {
    generated_at: new Date().toISOString(),
    input_file: resolve(inputPath),
    schema_keys: [...MEASUREMENT_SCHEMA_KEYS],
    measurement_count: records.length,
    records: records.map((record) => ({
      measurement_id: record.measurement_id,
      tool_name: record.tool_name,
      param_name: record.param_name ?? '',
      unit: record.unit,
      length: record.length ?? null,
      shortest_diameter: record.shortest_diameter ?? null,
      longest_diameter: record.longest_diameter ?? null,
      frame_number: record.frame_number ?? null,
      evidence_granularity: record.frame_number === undefined ? 'series' : 'instance',
      revision: record.revision,
    })),
    unit_consistency: {
      base_unit: unitResolution.unit,
      consistent: unitResolution.conflict_details.length === 0,
      coercion_path: unitResolution.coercion_path,
      conflicts: unitResolution.conflict_details,
    },
    invalid_records: rowIssues,
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('术前影像测量方案系统 · 测量记录 schema 自检');
  console.log(`  样例：${resolve(inputPath)}`);
  console.log(`  记录：${records.length} 条（可重建 ${records.length - rowIssues.length} 条，问题 ${rowIssues.length} 条）`);
  for (const row of records) {
    const values = [
      row.length !== undefined ? `长度 ${row.length}${row.unit}` : '',
      row.shortest_diameter !== undefined ? `短径 ${row.shortest_diameter}${row.unit}` : '',
      row.longest_diameter !== undefined ? `长径 ${row.longest_diameter}${row.unit}` : '',
    ]
      .filter(Boolean)
      .join(' / ');
    console.log(
      `    - ${row.measurement_id} ${row.tool_name}：${values || '（无测值）'} · 证据粒度 ${row.frame_number === undefined ? '序列级' : '实例级'} · rev${row.revision}`,
    );
  }
  if (unitResolution.conflict_details.length === 0) {
    console.log(`  单位口径：一致（基准 ${unitResolution.unit ?? '—'}，coercion_path=${unitResolution.coercion_path}）`);
  } else {
    console.log(`  单位口径：冲突（基准 ${unitResolution.unit ?? '—'}，coercion_path=${unitResolution.coercion_path}，未静默换算）`);
    for (const detail of unitResolution.conflict_details) {
      console.log(
        `    - ${detail.base_measurement_id}=${detail.base_value ?? '—'}${detail.base_unit} ↔ ${detail.measurement_id}=${detail.value ?? '—'}${detail.unit}`,
      );
    }
  }
  for (const row of rowIssues) {
    console.log(`  问题 ${row.measurement_id}：${row.issues.join('；')}`);
  }
  console.log(`  产物：${outPath}`);
  return 0;
}

function cmdServe(): number {
  const port = Number.parseInt(process.env.PORT ?? '8787', 10);
  // 监听地址：默认只绑回环地址（院内机上只有本机能访问）。
  // 容器里需要改成 0.0.0.0 才能被 docker-proxy 连上，
  // 那时宿主机侧仍用 127.0.0.1:端口 的发布方式挡住外网。
  const host = process.env.PREOP_HOST ?? '127.0.0.1';
  const serviceStartedAt = new Date().toISOString();
  const casePath = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  const seriesPath = resolveSeriesPath(casePath);
  const webRoot = join(PROJECT_ROOT, 'web');
  const logger = createJsonLogger({ level: 'info' });
  const hangingTemplate = createHangingTemplateHandler({
    getMeasurements: () => readMeasurements(casePath),
  });
  // 台次状态：与测量 store 共用同一个库文件（`store/db.ts` 解析路径）。
  const caseStateStore = new CaseStateStore({
    path: process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db'),
  });
  // 演示台次先登记一次，接口不至于查不到台次。
  caseStateStore.ensureCase(runSlice(casePath, seriesPath).caseRecord.case_id);
  // 方案状态：与台次状态、测量记录共用同一个库文件。
  const planStateStore = new PlanStateStore({
    path: process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db'),
  });
  planStateStore.ensurePlan(runSlice(casePath, seriesPath).caseRecord.case_id, 1);
  // 方案版本链：与方案状态、测量记录共用同一个库文件。
  const planVersionStore = new PlanVersionStore({
    path: process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db'),
  });
  // 幂等台账：与版本链、方案状态共用同一个库文件。
  const planIdempotencyStore = new PlanIdempotencyStore({
    path: process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db'),
  });
  // 审计台账：与台次状态、方案状态、版本链共用同一个库文件（只追加）。
  const auditStore = new AuditStore({
    path: process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db'),
  });
  // 导出授权台账（R7「显式勾选含明细」的那一次勾选）：
  // 与审计台账**同一个库文件**——授权行旁边必须有审计行。
  const exportConsentStore = new ExportConsentStore({
    path: process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db'),
    auditStore,
  });
  // 存储用量：只读连接，与上面几个 store 同一个库文件。
  const storageDb = openDatabase(
    process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db'),
  );
  // 测量库（测量写入 / 方案条目列 / 跳转定位三处共用一个实例）。
  const measurementStore = new MeasurementStore({
    path: process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db'),
  });
  // 跳转定位：测量记录取自**测量库**（界面量出来的那些就在里面），
  // 归档索引取自界面**实际调起**的那份归档；两者都不是样例文件里的那份。
  // 为什么：样例索引里没有的序列，在真归档里是有的——拿样例去核，
  // 结论必然是「不在归档里」，点条目行永远跳不动。
  const archive = buildArchiveIndex(parseArchiveSample(readJson(seriesPath)));
  let liveArchiveIndex: ArchiveIndex | null = null;
  const measurementJump = createMeasurementJumpHandler({
    getMeasurement: (measurementId: string) =>
      measurementStore.getStored(measurementId)?.record,
    getArchive: () => liveArchiveIndex ?? archive,
    getProtocol: (query) =>
      resolveTemplate(query.bodyPart, query.level, { deptCode: query.dept }).protocol,
  });
  // 实时推送（SSE）：事件总线 → SSE 扇出到浏览器；入站按配置只开
  // 回调或轮询一条通道（两者不同时生效，避免同一次变更受理两遍）。
  const realtimeStore = new RealtimeEventStore({
    path: process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db'),
  });
  const realtimeBus = new EventBus({ logger });
  // 归档状态跟踪器：取不到片子时**当场**推一条「数据源不可达」到台次板，
  // 界面据此改文案与徽标，不装作「这台没有片子」。
  const tracker = new CaseImagingTracker({
    logger,
    onStateChange: (state) => {
      if (state.readiness === 'ready') return;
      const event = realtimeStore.appendEvent({
        event_type: 'data_source_unreachable',
        case_id: state.case_id,
        plan_version: null,
        payload: {
          code: state.code ?? null,
          message: state.message,
          badge: state.badge,
          tone: state.tone,
          action: state.action,
          scope: state.scope,
          retryable: state.retryable,
          last_successful_at: state.last_successful_at ?? null,
        },
      });
      realtimeBus.publish(event);
    },
  });
  const archivePreflight = createArchivePreflightHandler({
    query: new StudyQuery({ logger }),
    tracker,
    logger,
  });
  // 视口取帧：序列清单（先选序列再选层）+ 取一层像素与几何事实。
  // 凭据仍只从环境变量读，且只发往受信归档根（dicomweb/auth.ts 是唯一挂凭据的地方）。
  const archiveFrames = createArchiveFrameHandlers({
    query: new StudyQuery({ logger }),
    client: createDicomwebClient({ logger }),
    logger,
    // 真装载到的序列清单 → 归档索引（跳转定位按这份归档核，不按样例核）
    onSeriesLoaded: ({ series }) => {
      liveArchiveIndex = buildArchiveIndexFromSeries(series);
    },
  });
  // 测量写入：新建 / 重画 / 版本回查（与台次状态、方案状态共用同一个库文件）。
  // 方案条目列与跳转定位读的是**同一个 store 实例**——界面看到的条目就是库里
  // 那批条目，点行定位找的也是同一条，不开第二个连接，避免两处读到不同快照。
  const measurementRoutes = createMeasurementRoutes({
    store: measurementStore,
  });
  // 方案条目列：按台次 / 序列 / 工具筛选（口径复用 measurements/filters.ts）。
  const planEntries = createPlanEntriesHandler({
    listMeasurements: (caseId) =>
      measurementStore.listMeasurements(caseId).map((stored) => stored.record),
    countRevisions: (measurementId) => measurementStore.listRevisions(measurementId).length,
  });
  // 台次板：三路取数接力（接口 → 视图 → 文件投递）+ 状态徽标 + 来源标注。
  // 徽标的三个输入都是事实：合并后的台次状态、当前方案状态、真实写回回执码。
  const caseSourcePreference = resolveCaseSourcePreference(process.env);
  const caseSourceOrder = resolveCaseSourceOrder(caseSourcePreference.preference);
  const caseAdapters = createCaseAdapters({ env: process.env, logger });
  const caseBoardService = new CaseBoardService({
    fetchCases: (range) => fetchCasesFromSources(caseAdapters, caseSourceOrder, range, { logger }),
    getCaseState: (caseId) => caseStateStore.getCaseState(caseId),
    listCaseStateHistory: (caseId) => caseStateStore.listCaseStateHistory({ case_id: caseId }),
    getCurrentPlanVersion: (caseId) => planVersionStore.getCurrentVersion(caseId),
    getPlanState: (caseId, planVersion) => planStateStore.getPlanState(caseId, planVersion),
    listPlanStateHistory: (caseId, planVersion) =>
      planStateStore.listPlanStateHistory({ case_id: caseId, plan_version: planVersion }),
    countPlanEntries: (caseId, planVersion) => planVersionStore.listEntries(caseId, planVersion).length,
    getImagingState: (caseId) => tracker.get(caseId),
    logger,
  });
  const caseBoard = createCaseBoardHandler({ service: caseBoardService });
  // 写回队列（确认层 T48 的下游）：与其它 store 共用同一个库文件。
  // 队列行主键就是幂等键，重复确认不会产生第二份方案。
  const writebackQueueStore = new WritebackQueueStore({
    path: process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db'),
  });
  const writebackQueue = new WritebackQueue({
    store: writebackQueueStore,
    client: new WritebackClient(),
    planState: planStateStore,
    logger,
    onEvent: (event) => {
      const stored = realtimeStore.appendEvent({
        event_type: event.event_type,
        case_id: event.case_id,
        plan_version: event.plan_version,
        payload: event.payload,
        occurred_at: new Date().toISOString(),
      });
      realtimeBus.publish(stored);
    },
  });
  // 确认层（T48）：术者本人确认 → 条款复检 → 记录确认审计 → 入队写回。
  // 台次事实取自台次板最近一次成功快照（不另起一条取数链路）。
  const confirmPanel = createConfirmPanelHandler({
    getCase: (caseId) => caseBoardService.findCase(caseId),
    listEntries: (caseId, planVersion) => planVersionStore.listEntries(caseId, planVersion),
    getPlanState: (caseId, planVersion) => planStateStore.getPlanState(caseId, planVersion),
    getQueueRow: (caseId, planVersion) => {
      const rows = writebackQueueStore.listByCase(caseId);
      const row = rows.find((item) => item.plan_version === planVersion);
      if (!row) return undefined;
      return {
        queue_state: row.queue_state,
        receipt_code: row.last_receipt_code,
        last_error_code: row.last_error_code,
      };
    },
    confirmPlan: (caseId, planVersion, options) => {
      planStateStore.confirmPlan(caseId, planVersion, {
        confirmed_by: options.confirmed_by,
        actor: options.actor,
        actor_role: 'surgeon',
        at: options.at,
        series_refs: [],
        basis_refs: [],
      });
    },
    submitForWriteback: async (plan, options) => {
      const enqueued = writebackQueue.enqueue(plan, { actor: options.actor });
      const delivery = await writebackQueue.deliver(enqueued.record.queue_id);
      return {
        sent: delivery.queue_state !== 'pending' || delivery.attempt_count > 0,
        queue_state: delivery.queue_state,
        queue_state_label: delivery.queue_state_label,
        receipt_code: delivery.receipt_code,
        http_status: delivery.http_status,
        error_code: delivery.error_code,
        message: delivery.message,
        action: delivery.action,
        retryable: delivery.queue_state === 'dead' || delivery.queue_state === 'retrying',
      };
    },
    // 方案卡在导出时生成，确认阶段还没有三方签字位 → R6 给一条黄底导出提示。
    getSignatureRoles: () => [],
  });
  // 方案卡导出页（T49）：浏览器里看的那一版 + 文件导出。
  // 三方签字位目前是**纸面签字位**（导出后手签），库里没有已签记录，
  // 所以这里给「缺位」——R6 会出一条黄底提示，但**不拦导出**。
  const planCardExport = createPlanCardExportHandler({
    webRoot,
    getCase: (caseId) => caseBoardService.findCase(caseId),
    // 台次板是冷启动的（没人打开过界面时快照是空的）。导出页常常是直接跳转过来的，
    // 所以板子冷的时候按今天前后 7 天再取一遍，别让「台次不存在」误报。
    resolveCase: async (caseId) => {
      const today = todayInShanghai();
      for (let offset = 0; offset <= 7; offset += 1) {
        for (const day of [shiftDay(today, offset), shiftDay(today, -offset)]) {
          await caseBoardService.load(day, rangeForDay(day));
          const found = caseBoardService.findCase(caseId);
          if (found) return found;
        }
      }
      return undefined;
    },
    listEntries: (caseId, planVersion) => planVersionStore.listEntries(caseId, planVersion),
    getSignatureRoles: () => [],
    recordExport: (record) => {
      auditStore.appendExport({
        case_id: record.case_id,
        plan_version: record.plan_version,
        event: 'plan_card_exported',
        actor: record.actor,
        row_count: record.row_count,
        series_refs: record.series_refs,
        basis_refs: record.basis_refs,
        note: record.note,
      });
    },
    // R7：勾选「含姓名与住院号」当场落授权（授权写入时同步写一行审计）。
    grantConsent: (input) =>
      exportConsentStore.grant({
        case_id: input.case_id,
        actor: input.actor,
        fields: input.fields,
        reason: input.reason,
      }),
    getConsent: (consentId) => exportConsentStore.get(consentId),
  });
  // 保存草稿（T50）：把本台次当前量到的测量登记成一版草稿方案。
  // 版本链与状态机都复用既有 store，草稿**不进写回队列**——
  // 挂回排台业务系统只有确认层那一条路（术者本人确认 → 条款复检 → 入队）。
  const planDraft = createPlanDraftHandler({
    getCase: (caseId) => caseBoardService.findCase(caseId),
    listMeasurements: (caseId) =>
      measurementStore.listMeasurements(caseId).map((stored) => stored.record),
    getArchive: () => liveArchiveIndex ?? archive,
    versionStore: planVersionStore,
    stateStore: planStateStore,
  });
  const sseConfig = resolveSseConfig();
  const sseHub = new SseHub({
    bus: realtimeBus,
    logger,
    maxConnections: sseConfig.max_connections,
    heartbeatMs: sseConfig.heartbeat_ms,
    retryMs: sseConfig.retry_ms,
    // 断线重连补拉：按浏览器带来的 Last-Event-ID 把错过的事件补回去。
    replay: (lastEventId) => realtimeStore.listAfter(lastEventId),
  });
  const inboundMode = resolveInboundMode();
  if (inboundMode.warning) {
    logger.warn('inbound_mode_fallback', { warning: inboundMode.warning });
    console.warn(`  ⚠ ${inboundMode.warning}`);
  }
  const inboundService = new InboundEventService({
    store: realtimeStore,
    bus: realtimeBus,
    mode: inboundMode.mode,
    logger,
  });
  const realtimeRoutes = createRealtimeRoutes({
    hub: sseHub,
    inbound: inboundService,
    store: realtimeStore,
  });
  // 跨进程补拉：写回队列跑在后台进程里，它把回执写进 `events` 表，
  // 这里按 `event_id` 增量搬到总线上，台次板当场就能看到「已挂回台次」。
  const eventTailer = new EventTailer({
    store: realtimeStore,
    bus: realtimeBus,
    logger,
  });
  eventTailer.start();
  const handler = createRequestHandler({
    webRoot,
    getSlice: () => {
      const bundle = runSlice(casePath, seriesPath);
      return {
        case_id: bundle.caseRecord.case_id,
        entries: bundle.entries,
        warnings: bundle.warnings,
      };
    },
    archivePreflight,
    caseBoard,
    archiveFrames,
    measurementRoutes,
    hangingTemplate,
    measurementJump,
    planEntries,
    confirmPanel,
    planDraft,
    planCardExport,
    caseState: createCaseStateHandler({ getStore: () => caseStateStore }),
    planState: createPlanStateHandler({ getStore: () => planStateStore }),
    planVersions: createPlanVersionHandler({ getStore: () => planVersionStore }),
    planIdempotency: createPlanIdempotencyHandler({ getStore: () => planIdempotencyStore }),
    audit: createAuditHandler({
      getStore: () => auditStore,
      // 版本链视图：版本 / 条目数 / 幂等键 取自版本表，状态取自方案状态表。
      getVersions: (caseId) => planVersionStore.listVersions(caseId),
      getStatuses: (caseId) =>
        planStateStore.listPlanStates(caseId).map((record) => ({
          plan_version: record.plan_version,
          status: record.status,
          status_label: record.status_label,
        })),
    }),
    exportConsent: createExportConsentHandler({ getStore: () => exportConsentStore }),
    storage: createStorageHandler({
      // 存储用量读同一个库文件（与台次状态、方案状态、审计台账一致）。
      getUsage: () => storageUsage(storageDb),
      getCleanupLog: () => listCleanupLog(storageDb) as CleanupLogEntry[],
    }),
    realtime: realtimeRoutes,
    // 健康检查：进程存活 + 库可写 + 队列状态 + 最近一次成功取数。
    // 恒回 200——下游（归档 / 排台）故障由 doctor 报告说，不让这个端点跟着变红。
    getHealth: () =>
      buildHealthReport({
        databasePath: process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db'),
        startedAt: serviceStartedAt,
        getQueueCounts: () => writebackQueueStore.countByState(),
        getLastPull: () => {
          const poll = inboundService.lastPollResult;
          const refreshedAt = caseBoardService.lastRefreshedAt();
          if (poll && poll.fetched_at) {
            return {
              at: poll.fetched_at,
              source: '轮询拉取',
              message: poll.message,
            };
          }
          if (refreshedAt) {
            return {
              at: refreshedAt,
              source: '台次板快照',
              message: '最近一次取数成功；当前入站模式为回调，变更由排台系统推送。',
            };
          }
          return {
            at: null,
            source: '尚未取数',
            message: '服务刚起来还没取过台次；打开界面或等一轮入站事件后这里会有时间。',
          };
        },
      }),
  });
  const server = createServer(handler);
  server.listen(port, host, () => {
    console.log(`术前影像测量方案系统已启动：http://${host}:${port}/（界面）`);
    console.log(`  健康检查：http://${host}:${port}/healthz`);
    console.log(`  归档预检：http://${host}:${port}${ARCHIVE_PREFLIGHT_PATH}?encounter_no=<住院号>`);
    console.log(
      `  台次板：http://${host}:${port}${CASE_BOARD_PATH}?date=${todayInShanghai()}（${caseSourcePreference.note}）`,
    );
    console.log(`  挂片模板：http://${host}:${port}${HANGING_TEMPLATE_PATH}?body_part=<部位>&level=<级别>`);
    console.log('  七态样例：http://${host}:${port}/states.html');
    console.log(`  测量跳转：http://${host}:${port}${MEASUREMENT_JUMP_PREFIX}{measurement_id}/jump`);
    console.log(`  台次状态：http://${host}:${port}${CASE_STATE_PREFIX}{case_id}/state`);
    console.log(
      `  方案状态：http://${host}:${port}${PLAN_STATE_PREFIX}{case_id}/plans/{plan_version}/state`,
    );
    console.log(`  方案版本链：http://${host}:${port}${PLAN_VERSION_PREFIX}{case_id}/plans/versions`);
    console.log(
      `  幂等台账：http://${host}:${port}${PLAN_IDEMPOTENCY_PREFIX}{case_id}/plans/idempotency`,
    );
    console.log(`  审计留痕：http://${host}:${port}${AUDIT_CASE_PREFIX}{case_id}/audit`);
    console.log(`  存储用量：http://${host}:${port}${STORAGE_USAGE_PATH}`);
    console.log(`  视口序列清单：http://${host}:${port}${ARCHIVE_SERIES_PATH}?encounter_no=<住院号>`);
    console.log(
      `  视口取帧：http://${host}:${port}${ARCHIVE_FRAME_PATH}?study=<study>&series=<series>&sop=<sop>&frame=<层号>`,
    );
    console.log(`  测量写入：http://${host}:${port}${MEASUREMENTS_PATH}（POST 新建 / PUT 重画）`);
    console.log(
      `  方案条目：http://${host}:${port}${PLAN_ENTRIES_PATH}?case_id=<台次号>&series_uid=<序列>&tool=<工具>`,
    );
    console.log(
      `  确认层：http://${host}:${port}${CONFIRM_PANEL_PREFIX}<台次号>/plans/<版本>/confirm?actor=<工号>&patient_id=<患者标识>`,
    );
    console.log(
      `  方案卡导出页：http://${host}:${port}/api/v1/cases/<台次号>/plans/<版本>/plan-card（默认脱敏）`,
    );
    console.log(`  实时推送：http://${host}:${port}/api/v1/events/stream（SSE，事件到达即刷新）`);
    console.log(
      `  入站模式：${inboundMode.mode === 'callback' ? '排台回调' : '轮询拉取'}` +
        `（入站模式由 PREOP_INBOUND_MODE 切换，两者不同时生效）`,
    );
  });
  return 0;
}

/**
 * `store` 子命令：把样例测量落进真实 SQLite 库，走一遍
 * 「新增 → 修改（revision 递增）→ 撤销（软删除）→ 跳转定位」，
 * 并把事件流与定位结果落成可核对产物。
 *
 * 用途：这条链是方案条目的事实来源——库里那条「88mm，来自哪个序列哪一层、
 * 谁改过、谁撤过」必须随时查得到，且条目与事件同事务，不留半拉子状态。
 */
function cmdStore(argv: string[]): number {
  let inputPath = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  let dbPath = process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
  let outPath = join(PROJECT_ROOT, 'reports', 'measurement-store.json');

  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--case' && argv[i + 1]) {
      inputPath = resolve(argv[i + 1] as string);
      i += 1;
    } else if (argv[i] === '--db' && argv[i + 1]) {
      dbPath = resolve(argv[i + 1] as string);
      i += 1;
    } else if (argv[i] === '--out' && argv[i + 1]) {
      outPath = resolve(argv[i + 1] as string);
      i += 1;
    }
  }

  let raw: RawRecord;
  try {
    raw = readJson(resolve(inputPath));
  } catch (error) {
    console.error(`读不到台次样例：${inputPath}（${String(error)}）`);
    return 1;
  }

  const caseRecord = normalizeCase(raw.case as unknown as RawRecord);
  const list = Array.isArray(raw) ? raw : Array.isArray(raw.measurements) ? raw.measurements : [];
  if (list.length === 0) {
    console.error(`样例里没有测量记录：${inputPath}`);
    return 1;
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const store = new MeasurementStore({ path: dbPath });
  const actor = caseRecord.surgeon_code || 'D0017';

  const inserted: string[] = [];
  const skipped: Array<{ measurement_id: string; reason: string }> = [];
  for (const item of list) {
    const input = item as unknown as CreateMeasurementInput;
    try {
      const record = createMeasurementRecord(input);
      store.addMeasurement({ case_id: caseRecord.case_id, record, actor });
      inserted.push(record.measurement_id);
    } catch (error) {
      const code = (error as { code?: string }).code ?? 'ADD_FAILED';
      skipped.push({
        measurement_id: String(input?.measurement_id ?? '（缺标识）'),
        reason: `${code}：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  // 走一遍修改：点位挪一格 → revision 递增、旧版可回查。
  let updated: { measurement_id: string; from: number | null; to: number | null; revision: number } | null =
    null;
  const first = inserted[0];
  if (first) {
    const before = store.getStored(first);
    const points = before.record.points;
    const moved =
      points.length >= 2
        ? [
            points[0] as Point,
            { x: (points[1] as Point).x + 10, y: (points[1] as Point).y },
          ]
        : undefined;
    if (moved) {
      const after = store.updateMeasurement(first, { points: moved }, actor);
      updated = {
        measurement_id: first,
        from: before.record.length ?? null,
        to: after.record.length ?? null,
        revision: after.record.revision,
      };
    }
  }

  // 走一遍撤销：软删除，记录仍在库，REMOVED 事件留痕。
  let removed: string | null = null;
  const last = inserted[inserted.length - 1];
  if (last) {
    store.removeMeasurement(last, actor, '样例演练：术者撤回该条');
    removed = last;
  }

  const events = store.listEvents({ case_id: caseRecord.case_id });
  const jumps = inserted.map((id) => store.jumpToMeasurement(id));
  const active = store.listMeasurements(caseRecord.case_id);
  const all = store.listMeasurements(caseRecord.case_id, { includeRemoved: true });

  const report = {
    generated_at: new Date().toISOString(),
    database: dbPath,
    input_file: resolve(inputPath),
    case_id: caseRecord.case_id,
    counts: {
      inserted: inserted.length,
      skipped: skipped.length,
      active: active.length,
      removed: all.length - active.length,
      events: events.length,
    },
    inserted,
    skipped,
    updated,
    removed,
    events: events.map((event) => ({
      event_id: event.event_id,
      measurement_id: event.measurement_id,
      event_type: event.event_type,
      revision: event.revision,
      actor: event.actor,
      occurred_at: event.occurred_at,
      value: event.payload.length ?? null,
      unit: event.payload.unit,
    })),
    jump_targets: jumps.map((jump) => ({
      measurement_id: jump.measurement_id,
      granularity: jump.granularity,
      series_instance_uid: jump.series_instance_uid,
      sop_instance_uid: jump.sop_instance_uid,
      frame_number: jump.frame_number,
      active: jump.active,
      note: jump.note,
    })),
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log(`台次 ${caseRecord.case_id}：测量记录已落库（${dbPath}）`);
  console.log(
    `  新增 ${report.counts.inserted} 条 · 生效 ${report.counts.active} 条 · 撤销 ${report.counts.removed} 条 · 事件 ${report.counts.events} 条`,
  );
  if (updated) {
    console.log(`  修改 ${updated.measurement_id}：${updated.from}mm → ${updated.to}mm（revision ${updated.revision}）`);
  }
  if (removed) {
    console.log(`  撤销 ${removed}：软删除，记录仍在库，REMOVED 事件已留痕`);
  }
  for (const jump of report.jump_targets) {
    console.log(`  跳转 ${jump.measurement_id}：${jump.granularity} · ${jump.note}`);
  }
  if (skipped.length > 0) {
    console.log(`  未落库 ${skipped.length} 条（原因见报告）：`);
    for (const item of skipped) {
      console.log(`    ${item.measurement_id}：${item.reason}`);
    }
  }
  console.log(`报告：${outPath}`);

  store.close();
  return 0;
}

/**
 * `jump` 子命令：把一条测量定位到视口。
 *
 * 定位结论有四类，命令行都要说人话：
 * 实例级（跳到那一层）/ 序列级（缺层号，只能到序列）/
 * 序列不在当前模板中（明确说明，不留空白视口）/ 层号越界（归档未就绪）。
 */
function cmdJump(argv: string[]): number {
  let inputPath = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  let measurementId = '';
  let bodyPart = '';
  let level = '';
  let dept = '';
  let step = '';
  let outPath = join(PROJECT_ROOT, 'reports', 'measurement-jump.json');

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--case' && value) {
      inputPath = resolve(value);
      i += 1;
    } else if (flag === '--measurement' && value) {
      measurementId = value;
      i += 1;
    } else if (flag === '--body-part' && value) {
      bodyPart = value;
      i += 1;
    } else if (flag === '--level' && value) {
      level = value;
      i += 1;
    } else if (flag === '--dept' && value) {
      dept = value;
      i += 1;
    } else if (flag === '--step' && value) {
      step = value;
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    }
  }

  if (measurementId === '') {
    console.error('用法：npm run jump -- --measurement <M001> [--case <file>] [--body-part <部位>] [--level <级别>]');
    return 2;
  }

  let bundle: SampleBundle;
  try {
    bundle = runSlice(inputPath, resolveSeriesPath(inputPath));
  } catch (error) {
    console.error(`读不到台次样例：${inputPath}（${String(error)}）`);
    return 1;
  }

  const target = bundle.measurements.find((item) => item.measurement_id === measurementId);
  if (!target) {
    console.error(`样例里没有测量 ${measurementId}（可选：${bundle.measurements.map((m) => m.measurement_id).join(' / ')}）`);
    return 1;
  }

  const archive = buildArchiveIndex(parseArchiveSample(readJson(resolveSeriesPath(inputPath))));
  const resolution = resolveTemplate(
    bodyPart || bundle.caseRecord.body_part,
    level || bundle.caseRecord.operation_level,
    { deptCode: dept || bundle.caseRecord.dept_code || undefined },
  );
  const jump = resolveJumpTarget({
    measurement: target,
    archive,
    protocol: resolution.protocol,
    stepId: step || undefined,
  });

  const report = {
    generated_at: new Date().toISOString(),
    case_id: bundle.caseRecord.case_id,
    measurement_id: measurementId,
    template: {
      protocol_id: resolution.protocol.protocolId,
      name: resolution.protocol.name,
      state: resolution.state,
      matched: resolution.matched,
      degraded: resolution.degraded,
      message: resolution.message,
    },
    jump,
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('术前影像测量方案系统 · 测量跳转定位');
  console.log(`  台次：${bundle.caseRecord.case_id} · 测量：${measurementId}`);
  console.log(`  模板：${resolution.protocol.name}（${resolution.state}${resolution.degraded ? ' · 已降级' : ''}）`);
  console.log(`  证据粒度：${jump.granularity_label}（${jump.granularity}）`);
  console.log(`  序列：${jump.series_instance_uid ?? '（未绑定）'} · 层号：${jump.frame_number ?? '（无）'}`);
  console.log(`  归档就绪：${jump.archive_ready ? '是' : '否'} · 当前模板显示：${jump.displayed ? '是' : '否'}`);
  if (jump.viewport) {
    console.log(
      `  目标视口：${jump.viewport.label}（${jump.viewport.stage_label} · ${jump.viewport.layout}）`,
    );
  }
  console.log(`  结论：${jump.note}`);
  if (jump.suggested_action) {
    console.log(`  建议：${jump.suggested_action}`);
  }
  for (const issue of jump.issues) {
    console.log(`    - ${issue.code}（${issue.severity}）：${issue.message}`);
  }
  console.log(`  产物：${outPath}`);
  return 0;
}

/**
 * `plan-card` 子命令：产出术前影像方案卡。
 *
 * 方案卡与 CSV 导出、界面方案条目列共用同一份证据粒度文案：
 * 序列级条目在卡上也写着序列级，不藏着。
 */
function cmdPlanCard(argv: string[]): number {
  let inputPath = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  let planVersion = 1;
  let htmlOut = join(PROJECT_ROOT, 'reports', 'plan-card.html');
  let jsonOut = join(PROJECT_ROOT, 'reports', 'plan-card.json');

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--case' && value) {
      inputPath = resolve(value);
      i += 1;
    } else if (flag === '--plan-version' && value) {
      planVersion = Number.parseInt(value, 10);
      i += 1;
    } else if (flag === '--html-out' && value) {
      htmlOut = resolve(value);
      i += 1;
    } else if (flag === '--json-out' && value) {
      jsonOut = resolve(value);
      i += 1;
    }
  }

  let bundle: SampleBundle;
  try {
    bundle = runSlice(inputPath, resolveSeriesPath(inputPath));
  } catch (error) {
    console.error(`读不到台次样例：${inputPath}（${String(error)}）`);
    return 1;
  }

  const card = buildPlanCard({
    caseRecord: bundle.caseRecord,
    entries: bundle.entries,
    planVersion,
  });

  mkdirSync(dirname(htmlOut), { recursive: true });
  mkdirSync(dirname(jsonOut), { recursive: true });
  writeFileSync(htmlOut, renderPlanCardHtml(card), 'utf8');
  writeFileSync(jsonOut, `${JSON.stringify(card, null, 2)}\n`, 'utf8');

  // 导出也是一次业务动作：留一行审计（导出类别），内审能看出这份方案卡是谁导的。
  const cardAuditPath = process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
  mkdirSync(dirname(cardAuditPath), { recursive: true });
  const cardAudit = new AuditStore({ path: cardAuditPath });
  try {
    cardAudit.appendExport({
      case_id: card.header.case_id,
      plan_version: planVersion,
      event: 'plan_card_exported',
      actor: 'surgeon',
      row_count: card.counts.total,
      series_refs: collectSeriesRefs(bundle.entries),
      basis_refs: collectBasisRefs(bundle.entries),
      note: `导出术前影像方案卡（${card.counts.total} 条条目，含三方签名字段位）`,
    });
  } finally {
    cardAudit.close();
  }

  console.log('术前影像测量方案系统 · 术前影像方案卡');
  console.log(`  台次：${card.header.case_id}（${card.header.body_part} · ${card.header.operation_level} 级）`);
  console.log(`  条目：${card.counts.total} 条`);
  console.log(
    `  证据粒度：实例级 ${card.counts.instance} 条 · 序列级 ${card.counts.series} 条 · 待补 ${card.counts.unbound} 条`,
  );
  for (const row of card.rows) {
    console.log(
      `    - ${row.param_name}：${row.value ?? '—'}${row.unit} · ${row.granularity_label} · ${row.evidence_ref}`,
    );
  }
  console.log(`  产物：${htmlOut}`);
  console.log(`  产物：${jsonOut}`);
  return 0;
}

/**
 * `plan-card-export` 子命令：产出**可打印的方案卡导出页**（T49）。
 *
 * 与 `plan-card` 的分工：
 * - `plan-card` 产的是「卡里有什么」（HTML 骨架 + JSON），给程序读；
 * - `plan-card-export` 产的是「怎么把它带走」——一份**自带样式与脚本**的 HTML 文件，
 *   拷到别的电脑上、插进病历夹里照样打得出来，文件名带台次号与版本号。
 *
 * 两条纪律：
 * 1. **默认脱敏**（R7）：默认不带术者姓名与住院号；`--include-identifiable` 才带，
 *    且**必须**留一行审计（谁、何时、哪一版、带了哪些字段）。
 * 2. **R6 缺签字位只提示**：缺位时打印一条黄底提示 + 缺谁 + 怎么补，**不拦导出**。
 */
function cmdPlanCardExport(argv: string[]): number {
  let inputPath = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  let planVersion = 1;
  let outDir = join(PROJECT_ROOT, 'out');
  let reportPath = join(PROJECT_ROOT, 'reports', 'plan-card-export.json');
  let includeIdentifiable = false;
  let actor = '';
  let signatureRoles: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--case' && value) {
      inputPath = resolve(value);
      i += 1;
    } else if (flag === '--plan-version' && value) {
      planVersion = Number.parseInt(value, 10);
      i += 1;
    } else if (flag === '--out' && value) {
      outDir = resolve(value);
      i += 1;
    } else if (flag === '--report' && value) {
      reportPath = resolve(value);
      i += 1;
    } else if (flag === '--include-identifiable') {
      includeIdentifiable = true;
    } else if (flag === '--actor' && value) {
      actor = value;
      i += 1;
    } else if (flag === '--signature-role' && value) {
      signatureRoles.push(value);
      i += 1;
    }
  }

  let bundle: SampleBundle;
  try {
    bundle = runSlice(inputPath, resolveSeriesPath(inputPath));
  } catch (error) {
    console.error(`读不到台次样例：${inputPath}（${String(error)}）`);
    return 1;
  }

  const card = buildPlanCard({
    caseRecord: bundle.caseRecord,
    entries: bundle.entries,
    planVersion,
  });
  // R7：含姓名与住院号**必须有留痕的勾选授权**。
  // 勾选动作本身要写一行审计（谁、何时、勾了哪些字段、为什么）——
  // 所以这里先落授权（授权台账顺带写审计），再拿授权去导出。
  const auditPath = process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
  mkdirSync(dirname(auditPath), { recursive: true });
  const auditStore = new AuditStore({ path: auditPath });
  let consent: ExportConsent | null = null;
  try {
    if (includeIdentifiable) {
      if (actor === '') {
        console.error('勾选「含姓名与住院号」必须带 --actor（工号）：R7 要求记「谁勾的」');
        return 1;
      }
      const consentStore = new ExportConsentStore({ path: auditPath, auditStore });
      try {
        consent = consentStore.grant({
          case_id: bundle.caseRecord.case_id,
          actor,
          fields: ['surgeon_name', 'encounter_no'],
          reason: '命令行导出术前影像方案卡时勾选含姓名与住院号',
        });
      } finally {
        consentStore.close();
      }
    }

    const page = buildPlanCardExportPage({
      card,
      consent,
      includeIdentifiable,
      signatureRoles,
      actor: actor === '' ? bundle.caseRecord.surgeon_code : actor,
    });

    // 文件自带样式与脚本：拷到任何机器上打得出来。
    const webRoot = join(PROJECT_ROOT, 'web');
    const readText = (relativePath: string): string => {
      const path = join(webRoot, relativePath);
      return existsSync(path) ? readFileSync(path, 'utf8') : '';
    };
    const html = renderPlanCardExportHtml(page, {
      inlineStyles: {
        tokens: readText('src/styles/tokens.css'),
        export: readText('src/styles/plan-card-export.css'),
      },
      inlineScript: stripTypeScriptTypes(readText('src/plan-card-export.ts'), { mode: 'strip' }),
      interactive: false,
    });

    mkdirSync(outDir, { recursive: true });
    const fileName = planCardExportFileName(page.case_id, page.plan_version);
    const filePath = join(outDir, fileName);
    writeFileSync(filePath, html, 'utf8');
    const bytes = Buffer.byteLength(html, 'utf8');

    const manifest = buildPlanCardExportManifest(page, bytes);
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    // 导出是一次业务动作：留一行审计。含明细的那一版**必须**留（R7）。
    auditStore.appendExport({
      case_id: page.case_id,
      plan_version: page.plan_version,
      event: 'plan_card_exported',
      actor: page.actor,
      row_count: page.counts.total,
      series_refs: collectSeriesRefs(bundle.entries),
      basis_refs: collectBasisRefs(bundle.entries),
      note: manifest.deidentification.note,
    });

    console.log('术前影像测量方案系统 · 方案卡导出页');
    console.log(`  台次：${page.case_id}（第 ${page.plan_version} 版）`);
    console.log(`  条目：${page.counts.total} 条（实例级 ${page.counts.instance} · 序列级 ${page.counts.series} · 待补 ${page.counts.unbound}）`);
    console.log(`  脱敏：${page.deidentification.mode === 'explicit' ? '含术者姓名与住院号（已留审计）' : '默认脱敏（不含术者姓名与住院号）'}`);
    console.log(`  三方签字位：${manifest.signature_roles.length > 0 ? manifest.signature_roles.join('、') : '未提供'}${manifest.missing_signature_roles.length > 0 ? `（缺 ${manifest.missing_signature_roles.join('、')}）` : ''}`);
    for (const hint of page.hints) {
      console.log(`  提示 ${hint.rule_id}：${hint.detail}`);
    }
    console.log(`  产物：${filePath}（${bytes} 字节，自带样式与脚本）`);
    console.log(`  产物：${reportPath}`);
    if (consent) {
      console.log(`  授权：${consent.consent_id}（勾选含明细已留审计）`);
    }
    return 0;
  } finally {
    auditStore.close();
  }
}

/**
 * `archive` 子命令：把某台次某一版的全套产物打成一个归档包（T55 · M11-b）。
 *
 * 产物四样，落在 `reports/exports/<台次号>/v<版本号>/`：
 *   - 方案卡 HTML（自带样式，拷到别的机器上照样打得出来）；
 *   - 方案条目 CSV（与方案卡同源，逐行对应）；
 *   - 审计包 JSON（条目 + 写回回执 + 审计流水 + 元数据快照）；
 *   - 归档清单 JSON（每个产物的字节数与指纹 + 脱敏状态 + 对账结论）。
 *
 * 两条硬纪律：
 * 1. **对不上就不算归档成功**：方案卡与 CSV 逐行对账，对不上时退出码非 0，
 *    清单里明确写 `mismatched`——「归档成功」必须意味着「纸和表对得上」。
 * 2. **漏出患者信息时退出码非 0**：默认脱敏下产物里出现住院号 / 姓名，
 *    就是事故，要停下来让人看见。
 *
 * 取数两种源：
 * - 默认读台次样例（`--case`）+ 归档样例（`--series`），跑得起来、不依赖库；
 * - `--db <file>` 读真实 SQLite 库里的那一版方案条目、审计流水与写回队列。
 */
function cmdArchive(argv: string[]): number {
  let caseId = '';
  let planVersion = 1;
  let dbPath = process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
  let outDir = join(PROJECT_ROOT, 'reports', 'exports');
  let casePath = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  let seriesPath = '';
  let includeIdentifiable = false;
  let actor = '';
  let useDb = false;

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--case-id' && value) {
      caseId = value.trim();
      i += 1;
    } else if (flag === '--plan-version' && value) {
      planVersion = Number.parseInt(value, 10);
      i += 1;
    } else if (flag === '--db' && value) {
      dbPath = resolve(value);
      useDb = true;
      i += 1;
    } else if (flag === '--out' && value) {
      outDir = resolve(value);
      i += 1;
    } else if (flag === '--case' && value) {
      casePath = resolve(value);
      i += 1;
    } else if (flag === '--series' && value) {
      seriesPath = resolve(value);
      i += 1;
    } else if (flag === '--include-identifiable') {
      includeIdentifiable = true;
    } else if (flag === '--actor' && value) {
      actor = value;
      i += 1;
    }
  }

  if (caseId === '') {
    console.error('用法：npm run archive -- --case-id <台次号> [--plan-version <n>] [--db <file>]');
    return 2;
  }
  if (!Number.isInteger(planVersion) || planVersion <= 0) {
    console.error(`方案版本号必须是正整数：--plan-version ${planVersion}`);
    return 2;
  }

  // 台次抬头：库里没有快照时用台次样例（演示与自检路径）。
  let bundle: SampleBundle;
  try {
    bundle = runSlice(casePath, resolveSeriesPath(casePath, seriesPath));
  } catch (error) {
    console.error(`读不到台次样例：${casePath}（${String(error)}）`);
    return 1;
  }
  const caseRecord: CaseRecord = { ...bundle.caseRecord, case_id: caseId };

  // 方案条目：默认取竖切结果；给了 --db 就取库里那一版（真实归档口径）。
  let entries: PlanEntry[] = bundle.entries;
  let entriesSource = 'sample_slice';
  let receipts: WritebackReceipt[] = [];
  let auditRecords: AuditRecord[] = [];

  if (useDb) {
    if (!existsSync(dbPath)) {
      console.error(`读不到库文件：${dbPath}`);
      return 1;
    }
    const versionStore = new PlanVersionStore({ path: dbPath });
    const auditStore = new AuditStore({ path: dbPath });
    const queueStore = new WritebackQueueStore({ path: dbPath });
    try {
      const stored = versionStore.listEntries(caseId, planVersion);
      if (stored.length > 0) {
        entries = stored;
        entriesSource = 'database';
      } else {
        console.warn(
          `  提示：库里没有 ${caseId} 第 ${planVersion} 版的方案条目，本次改用竖切样例的条目（来源：sample_slice）`,
        );
      }
      auditRecords = auditStore.listByCase(caseId);
      receipts = collectWritebackReceipts(queueStore.listByCase(caseId), auditRecords);
    } finally {
      auditStore.close();
      queueStore.close();
    }
  }

  // 显式勾选含明细：先落授权（授权写入时同步写一行审计），再拿授权去归档。
  const auditPath = process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
  mkdirSync(dirname(auditPath), { recursive: true });
  const auditStore = new AuditStore({ path: auditPath });
  let consent: ExportConsent | null = null;
  try {
    if (includeIdentifiable) {
      if (actor === '') {
        console.error('勾选「含姓名与住院号」必须带 --actor（工号）：R7 要求记「谁勾的」');
        return 1;
      }
      const consentStore = new ExportConsentStore({ path: auditPath, auditStore });
      try {
        consent = consentStore.grant({
          case_id: caseId,
          actor,
          fields: ['surgeon_name', 'encounter_no'],
          reason: '归档本次术前影像方案产物时勾选含姓名与住院号',
        });
      } finally {
        consentStore.close();
      }
    }

    const webRoot = join(PROJECT_ROOT, 'web');
    const readText = (relativePath: string): string => {
      const path = join(webRoot, relativePath);
      return existsSync(path) ? readFileSync(path, 'utf8') : '';
    };
    const archive = buildArchiveIndex(parseArchiveSample(readJson(resolveSeriesPath(casePath, seriesPath))));
    const result = buildArchiveBundle({
      caseRecord,
      planVersion,
      entries,
      receipts,
      auditRecords,
      archiveIndex: archive,
      consent,
      includeIdentifiable,
      actor: actor === '' ? caseRecord.surgeon_code : actor,
      rootDir: outDir,
      styles: {
        tokens: readText('src/styles/tokens.css'),
        export: readText('src/styles/plan-card-export.css'),
      },
      clientScript: stripTypeScriptTypes(readText('src/plan-card-export.ts'), { mode: 'strip' }),
      entriesSource,
    });

    console.log('术前影像测量方案系统 · 产物归档');
    console.log(`  台次：${caseId}（第 ${planVersion} 版）· 条目来源：${entriesSource}`);
    console.log(`  归档目录：${result.directory}`);
    for (const file of result.files) {
      console.log(`    - ${file.file_name}（${file.bytes} 字节 · sha256 ${file.sha256.slice(0, 12)}…）`);
    }
    console.log(
      `  对账：方案卡 ${result.consistency.card_rows} 行 ↔ CSV ${result.consistency.csv_rows} 行，` +
        `对上 ${result.consistency.matched_rows} 行，对不上 ${result.consistency.mismatched_rows} 行`,
    );
    console.log(`  结论：${result.consistency.note}`);
    for (const mismatch of result.consistency.mismatches) {
      console.log(`    - 第 ${mismatch.row_index + 1} 行（${mismatch.row_key}）：`);
      for (const field of mismatch.fields) {
        console.log(`        ${field.name}：方案卡「${field.card}」↔ CSV「${field.csv}」`);
      }
    }
    console.log(
      `  脱敏：${result.manifest.deidentification.mode === 'explicit' ? '含术者姓名与住院号（已留审计）' : '默认脱敏（不含术者姓名与住院号）'}`,
    );
    console.log(
      `  证据包：条目 ${result.auditPackage.counts.entries} 条 · 回执 ${result.auditPackage.counts.receipts} 条 · ` +
        `审计 ${result.auditPackage.counts.audit_records} 行 · 元数据快照 ${result.auditPackage.counts.snapshot_series} 条序列`,
    );

    if (result.leaks.length > 0) {
      console.error(`  脱敏异常：产物里出现了 ${result.leaks.length} 处本不该出现的可识别明细：`);
      for (const leak of result.leaks) {
        console.error(`    - ${leak.label}（${leak.kind}）：…${leak.context}…`);
      }
      console.error('  归档未通过：默认脱敏下产物不应含患者可识别明细。请检查导出闸门。');
      return 1;
    }
    if (result.consistency.verdict !== 'aligned') {
      console.error('  归档未通过：方案卡与 CSV 逐行对不上，纸上的数与表里的数不是同一批。');
      return 1;
    }
    console.log('  脱敏扫描：产物里没有本不该出现的可识别明细');
    console.log('  归档：通过（方案卡与 CSV 逐行对上，脱敏扫描干净）');
    return 0;
  } finally {
    auditStore.close();
  }
}

/**
 * `export` 子命令：把某台次的测量导出成一份 Excel 能直接打开的 CSV。
 *
 * 取数两种源：
 * - 默认读台次样例（`--case`），跑得起来、不依赖库，适合演示与自检；
 * - `--db <file>` 读真实 SQLite 库（`npm run store` 落的那份），按台次号导出生效条目。
 *
 * 产物两件：
 * - CSV（UTF-8 BOM，Excel 打开中文不乱码），列序固定 12 列；
 * - 一份自检报告（行数、字节数、BOM 是否落盘、R7 白名单是否被违反）。
 */
function cmdExport(argv: string[]): number {
  let inputPath = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  let dbPath = '';
  let caseId = '';
  let outPath = join(PROJECT_ROOT, 'out', 'measurements-export.csv');
  let reportPath = join(PROJECT_ROOT, 'reports', 'measurement-export.json');

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--case' && value) {
      inputPath = resolve(value);
      i += 1;
    } else if (flag === '--db' && value) {
      dbPath = resolve(value);
      i += 1;
    } else if (flag === '--case-id' && value) {
      caseId = value;
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    } else if (flag === '--report' && value) {
      reportPath = resolve(value);
      i += 1;
    }
  }

  let rows: MeasurementExportRow[];
  let source: string;
  if (dbPath !== '') {
    if (!existsSync(dbPath)) {
      console.error(`读不到测量库：${dbPath}（先跑 npm run store 落一份）`);
      return 1;
    }
    const store = new MeasurementStore({ path: dbPath });
    const targetCase = caseId.trim();
    if (targetCase === '') {
      console.error('从库里导出必须给 --case-id <台次号>');
      return 1;
    }
    rows = store.listMeasurements(targetCase).map((stored) => ({
      case_id: stored.case_id,
      record: stored.record,
    }));
    source = dbPath;
  } else {
    let raw: RawRecord;
    try {
      raw = readJson(resolve(inputPath));
    } catch (error) {
      console.error(`读不到台次样例：${inputPath}（${String(error)}）`);
      return 1;
    }
    const caseRecord = normalizeCase(raw.case as unknown as RawRecord);
    const list = Array.isArray(raw) ? raw : Array.isArray(raw.measurements) ? raw.measurements : [];
    rows = list.map((item) => ({
      case_id: caseRecord.case_id,
      record: item as unknown as MeasurementRecord,
    }));
    source = resolve(inputPath);
    if (caseId.trim() === '') {
      caseId = caseRecord.case_id;
    }
  }

  const result = exportMeasurementsCsv(rows, caseId);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, result.csv, 'utf8');

  const bytes = Buffer.from(result.csv, 'utf8');
  const forbidden = findForbiddenExportFields(result.csv);

  // 导出也是一次业务动作：留一行审计（导出类别）。
  const exportAuditPath = process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
  mkdirSync(dirname(exportAuditPath), { recursive: true });
  const exportAudit = new AuditStore({ path: exportAuditPath });
  try {
    exportAudit.appendExport({
      case_id: caseId,
      event: 'measurements_exported',
      actor: 'surgeon',
      row_count: result.lines.length,
      note: `导出测量明细 CSV（${result.lines.length} 行，UTF-8 BOM，R7 白名单 ${forbidden.length === 0 ? '未被违反' : '被违反'}）`,
    });
  } finally {
    exportAudit.close();
  }

  const report = {
    generated_at: new Date().toISOString(),
    source,
    case_id: caseId,
    csv: outPath,
    columns: MEASUREMENT_EXPORT_COLUMNS,
    measurements: result.rows.length,
    rows: result.lines.length,
    bytes: bytes.length,
    utf8_bom: bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    forbidden_fields_found: forbidden,
    granularity_counts: {
      instance: result.lines.filter((l) => l.granularity === '实例级').length,
      series: result.lines.filter((l) => l.granularity === '序列级').length,
      unbound: result.lines.filter((l) => l.granularity === '待补').length,
    },
  };
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('术前影像测量方案系统 · 测量导出');
  console.log(`  台次：${caseId}`);
  console.log(`  测量：${report.measurements} 条 → 导出行 ${report.rows} 行`);
  console.log(
    `  证据粒度：实例级 ${report.granularity_counts.instance} 行 · 序列级 ${report.granularity_counts.series} 行 · 待补 ${report.granularity_counts.unbound} 行`,
  );
  console.log(`  UTF-8 BOM：${report.utf8_bom ? '已写入（Excel 打开中文不乱码）' : '缺失'}`);
  console.log(`  R7 白名单：${forbidden.length === 0 ? '未含患者可识别明细' : `发现 ${forbidden.join('、')}`}`);
  console.log(`  产物：${outPath}`);
  console.log(`  产物：${reportPath}`);
  return forbidden.length === 0 ? 0 : 1;
}

/**
 * `binding` 子命令：把四级实体绑定链逐级摊开给人看。
 *
 * 这是术者与技师在现场最常问的一句「这条到底绑到哪一层了」——
 * 命令给出四级状态（台次 / 检查 / 序列 / 实例），
 * 以及身份查对不通过时的候选列表（供人工指定正确序列）。
 */
function cmdBinding(argv: string[]): number {
  let inputPath = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  let seriesPath = '';
  let outPath = join(PROJECT_ROOT, 'reports', 'binding-chain.json');
  let measurementId = '';

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--case' && value) {
      inputPath = resolve(value);
      i += 1;
    } else if (flag === '--series' && value) {
      seriesPath = resolve(value);
      i += 1;
    } else if (flag === '--measurement' && value) {
      measurementId = value;
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    }
  }

  let raw: RawRecord;
  try {
    raw = readJson(resolve(inputPath));
  } catch (error) {
    console.error(`读不到台次样例：${inputPath}（${String(error)}）`);
    return 1;
  }
  const caseRecord = normalizeCase(raw.case as unknown as RawRecord);
  const archive = buildArchiveIndex(parseArchiveSample(readJson(resolveSeriesPath(resolve(inputPath), seriesPath))));
  const measurements = (Array.isArray(raw.measurements) ? raw.measurements : []) as MeasurementRecord[];
  const selected = measurementId
    ? measurements.filter((item) => item.measurement_id === measurementId)
    : measurements;

  if (selected.length === 0) {
    console.error(`样例里没有测量记录：${measurementId || inputPath}`);
    return 1;
  }

  const chains = selected.map((measurement) => {
    const chain = resolveBindingChain({
      caseRecord,
      archive,
      reference: {
        study_instance_uid: measurement.study_instance_uid,
        series_instance_uid: measurement.reference_series_uid,
        sop_instance_uid: measurement.sop_instance_uid,
        frame_number: measurement.frame_number,
      },
    });
    return {
      measurement_id: measurement.measurement_id,
      summary: summarizeBindingChain(chain),
      levels: chain.levels,
      errors: chain.errors,
      candidates: chain.candidates,
      requires_manual_assignment: chain.requires_manual_assignment,
    };
  });

  const report = {
    generated_at: new Date().toISOString(),
    input_file: resolve(inputPath),
    case: {
      case_id: caseRecord.case_id,
      encounter_no: caseRecord.encounter_no,
      patient_id: caseRecord.patient_id,
    },
    patient_anchors: patientAnchors(caseRecord),
    measurement_count: chains.length,
    chains,
    manual_assignment_count: chains.filter((chain) => chain.requires_manual_assignment).length,
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('术前影像测量方案系统 · 四级实体绑定链');
  console.log(
    `  台次：${caseRecord.case_id}（住院号 ${caseRecord.encounter_no} · 患者标识 ${caseRecord.patient_id}）`,
  );
  console.log(`  身份锚点：${report.patient_anchors.join(' / ')}`);
  for (const chain of chains) {
    console.log(`    - ${chain.measurement_id}：${chain.summary}`);
    for (const error of chain.errors) {
      console.log(`        ${error.code}：${error.message}`);
    }
  }
  console.log(`  需人工指定：${report.manual_assignment_count} 条`);
  console.log(`  产物：${outPath}`);
  return 0;
}

/**
 * `case-state` 子命令：台次状态机（推进 / 查询 / 历史）。
 *
 * 这条命令回答的是台次板上那个徽标：「这台手术现在到哪一步了、谁推的、还能往前推吗」。
 * 推进只认三种事实：打开台次详情（→ 进行中）、方案写回成功并拿到真实回执（→ 已确认）、
 * 台次取消（→ 已取消）。其余跳转一律拒绝、给出错误码，库里的状态与历史一行不动。
 *
 * 用法：
 *   node server/src/cli.ts case-state --case-id TK20261124001
 *   node server/src/cli.ts case-state --case-id TK20261124001 --to in_progress --actor D0017
 *   node server/src/cli.ts case-state --case-id TK20261124001 --to confirmed \
 *        --role system --actor writeback-queue --receipt-code RC-20261124-0001
 */
function cmdCaseState(argv: string[]): number {
  let caseId = '';
  let dbPath = process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
  let outPath = join(PROJECT_ROOT, 'reports', 'case-state.json');
  let to = '';
  let trigger = '';
  let role = '';
  let actor = '';
  let receiptCode = '';
  let receiptAt = '';
  let idempotencyKey = '';

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--case-id' && value) {
      caseId = value.trim();
      i += 1;
    } else if (flag === '--db' && value) {
      dbPath = resolve(value);
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    } else if (flag === '--to' && value) {
      to = value.trim();
      i += 1;
    } else if (flag === '--trigger' && value) {
      trigger = value.trim();
      i += 1;
    } else if (flag === '--role' && value) {
      role = value.trim();
      i += 1;
    } else if (flag === '--actor' && value) {
      actor = value.trim();
      i += 1;
    } else if (flag === '--receipt-code' && value) {
      receiptCode = value.trim();
      i += 1;
    } else if (flag === '--receipt-at' && value) {
      receiptAt = value.trim();
      i += 1;
    } else if (flag === '--idempotency-key' && value) {
      idempotencyKey = value.trim();
      i += 1;
    }
  }

  if (caseId === '') {
    console.error('缺台次标识：--case-id <台次号>');
    return 1;
  }
  if (to !== '' && !(to in CASE_STATUS_LABELS)) {
    console.error(
      `目标状态「${to}」不认识：可选 ${Object.keys(CASE_STATUS_LABELS).join(' / ')}`,
    );
    return 1;
  }
  if (role !== '' && !(Object.values(CASE_ACTOR_ROLES) as string[]).includes(role)) {
    console.error(
      `角色「${role}」不认识：可选 ${Object.values(CASE_ACTOR_ROLES).join(' / ')}`,
    );
    return 1;
  }
  if (
    trigger !== '' &&
    !(Object.values(CASE_TRANSITION_TRIGGERS) as string[]).includes(trigger)
  ) {
    console.error(
      `触发条件「${trigger}」不认识：可选 ${Object.values(CASE_TRANSITION_TRIGGERS).join(' / ')}`,
    );
    return 1;
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const store = new CaseStateStore({ path: dbPath });
  let exitCode = 0;

  try {
    // 登记台次（幂等）：已存在的台次不会被重置状态。
    store.ensureCase(caseId);

    let applied: Record<string, unknown> | null = null;
    let rejected: { code: string; message: string } | null = null;

    if (to !== '') {
      const current = store.getCaseState(caseId);
      const rule = current
        ? allowedTargets(current.status).find((item) => item.to === to)
        : undefined;
      const resolvedTrigger = (trigger || rule?.trigger || '') as CaseTransitionTrigger;
      const resolvedRole = (role || defaultRoleFor(to as CaseStatus)) as CaseActorRole;
      try {
        const result = store.advanceCaseState(caseId, to as CaseStatus, {
          trigger: resolvedTrigger,
          role: resolvedRole,
          actor,
          receipt:
            receiptCode === ''
              ? null
              : {
                  receipt_code: receiptCode,
                  received_at: receiptAt || new Date().toISOString(),
                  ...(idempotencyKey === '' ? {} : { idempotency_key: idempotencyKey }),
                },
        });
        applied = {
          from: result.from,
          to: result.to,
          from_label: result.from_label,
          to_label: result.to_label,
          trigger: result.trigger,
          trigger_label: result.trigger_label,
          role: result.role,
          role_label: result.role_label,
          actor: result.actor,
          at: result.at,
          receipt: result.receipt,
          note: result.note,
        };
      } catch (error) {
        exitCode = 1;
        rejected = {
          code: error instanceof CaseStateError ? error.code : 'CASE_STATE_ERROR',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }

    const current = store.getCaseState(caseId);
    const history = store.listCaseStateHistory({ case_id: caseId });
    const table = describeTransitionTable();

    const report = {
      generated_at: new Date().toISOString(),
      database: dbPath,
      case_id: caseId,
      current: current
        ? {
            status: current.status,
            status_label: current.status_label,
            updated_at: current.updated_at,
            updated_by: current.updated_by,
          }
        : null,
      applied,
      rejected,
      allowed_transitions: current
        ? allowedTargets(current.status).map((item) => ({
            to: item.to,
            to_label: CASE_STATUS_LABELS[item.to],
            trigger: item.trigger,
            roles: [...item.roles],
            requires_receipt: item.requires_receipt,
            description: item.description,
          }))
        : [],
      history_count: history.length,
      history,
      transition_table: {
        ...table,
        completeness: assertTransitionTableComplete(),
      },
    };

    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    console.log('术前影像测量方案系统 · 台次状态机');
    console.log(
      `  台次：${caseId}（当前「${current?.status_label ?? '未登记'}」` +
        `${current ? ` · 更新于 ${toHospitalTime(current.updated_at)} · 操作人 ${current.updated_by}` : ''}）`,
    );
    if (applied) {
      console.log(
        `  推进：${applied.from_label} → ${applied.to_label}（${applied.trigger_label} · ${applied.role_label} ${applied.actor}）`,
      );
    }
    if (rejected) {
      console.log(`  拒绝：${rejected.code}：${rejected.message}`);
      console.log('  台次状态未改动（非法推进不落库）');
    }
    const targets = report.allowed_transitions;
    if (targets.length > 0) {
      console.log(
        `  现在可推进：${targets.map((item) => `${item.to_label}（${item.description}）`).join('；')}`,
      );
    } else {
      console.log('  现在可推进：无（已取消属终态）');
    }
    console.log(`  状态历史 ${history.length} 行：`);
    for (const entry of history) {
      console.log(
        `    - ${entry.from_label} → ${entry.to_label} · ${entry.actor} · ${toHospitalTime(entry.occurred_at)}` +
          `${entry.receipt_code ? ` · 回执 ${entry.receipt_code}` : ''}`,
      );
    }
    const completeness = report.transition_table.completeness;
    console.log(
      `  迁移表：合法 ${completeness.legal} 条 + 非法 ${completeness.illegal} 条 = ${completeness.total}/16 种组合` +
        `${completeness.complete ? '（穷举无遗漏）' : `（存在问题：${completeness.problems.join('；')}）`}`,
    );
    console.log(`  产物：${outPath}`);
  } finally {
    store.close();
  }

  return exitCode;
}

/**
 * `plan-state` 子命令：方案状态机（推进 / 查询 / 状态历史）。
 *
 * 这条命令回答的是方案板上那个徽标：「这一版方案走到哪一步了、谁推的、还能往前推吗」。
 * 推进只认五种事实：术者提交待确认、写回成功且拿到 2xx/409 真实回执、写回失败、
 * 队列重投本版、方案作废。其余跳转一律拒绝、给出错误码，库里的状态与历史一行不动。
 *
 * 用法：
 *   node server/src/cli.ts plan-state --case-id TK20261124001 --plan-version 1
 *   node server/src/cli.ts plan-state --case-id TK20261124001 --plan-version 1 \
 *        --to pending_confirm --actor D0017
 *   node server/src/cli.ts plan-state --case-id TK20261124001 --plan-version 1 \
 *        --to written_back --role system --actor writeback-queue \
 *        --receipt-code RC-20261124-0001 --http-status 200 --confirmed-by D0017
 */
function cmdPlanState(argv: string[]): number {
  let caseId = '';
  let planVersion = 1;
  let dbPath = process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
  let outPath = join(PROJECT_ROOT, 'reports', 'plan-state.json');
  let to = '';
  let trigger = '';
  let role = '';
  let actor = '';
  let receiptCode = '';
  let httpStatus = '';
  let receiptAt = '';
  let idempotencyKey = '';
  let confirmedBy = '';
  let confirmedAt = '';
  let attempt = '';

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--case-id' && value) {
      caseId = value.trim();
      i += 1;
    } else if (flag === '--plan-version' && value) {
      planVersion = Number.parseInt(value.trim(), 10);
      i += 1;
    } else if (flag === '--db' && value) {
      dbPath = resolve(value);
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    } else if (flag === '--to' && value) {
      to = value.trim();
      i += 1;
    } else if (flag === '--trigger' && value) {
      trigger = value.trim();
      i += 1;
    } else if (flag === '--role' && value) {
      role = value.trim();
      i += 1;
    } else if (flag === '--actor' && value) {
      actor = value.trim();
      i += 1;
    } else if (flag === '--receipt-code' && value) {
      receiptCode = value.trim();
      i += 1;
    } else if (flag === '--http-status' && value) {
      httpStatus = value.trim();
      i += 1;
    } else if (flag === '--receipt-at' && value) {
      receiptAt = value.trim();
      i += 1;
    } else if (flag === '--idempotency-key' && value) {
      idempotencyKey = value.trim();
      i += 1;
    } else if (flag === '--confirmed-by' && value) {
      confirmedBy = value.trim();
      i += 1;
    } else if (flag === '--confirmed-at' && value) {
      confirmedAt = value.trim();
      i += 1;
    } else if (flag === '--attempt' && value) {
      attempt = value.trim();
      i += 1;
    }
  }

  if (caseId === '') {
    console.error('缺台次标识：--case-id <台次号>');
    return 1;
  }
  if (!Number.isInteger(planVersion) || planVersion <= 0) {
    console.error(`方案版本号必须是正整数：--plan-version ${planVersion}`);
    return 1;
  }
  if (to !== '' && !(to in PLAN_STATUS_LABELS)) {
    console.error(
      `目标状态「${to}」不认识：可选 ${Object.keys(PLAN_STATUS_LABELS).join(' / ')}`,
    );
    return 1;
  }
  if (role !== '' && !(Object.values(PLAN_ACTOR_ROLES) as string[]).includes(role)) {
    console.error(
      `角色「${role}」不认识：可选 ${Object.values(PLAN_ACTOR_ROLES).join(' / ')}`,
    );
    return 1;
  }
  if (
    trigger !== '' &&
    !(Object.values(PLAN_TRANSITION_TRIGGERS) as string[]).includes(trigger)
  ) {
    console.error(
      `触发条件「${trigger}」不认识：可选 ${Object.values(PLAN_TRANSITION_TRIGGERS).join(' / ')}`,
    );
    return 1;
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const store = new PlanStateStore({ path: dbPath });
  let exitCode = 0;

  try {
    // 登记方案（幂等）：已存在的版本不会被重置状态。
    store.ensurePlan(caseId, planVersion);

    let applied: Record<string, unknown> | null = null;
    let rejected: { code: string; message: string } | null = null;

    if (to !== '') {
      const current = store.getPlanState(caseId, planVersion);
      const rule = current
        ? allowedPlanTargets(current.status).find((item) => item.to === to)
        : undefined;
      const resolvedTrigger = (trigger || rule?.trigger || '') as PlanTransitionTrigger;
      const resolvedRole = (role || defaultPlanRoleFor(to as PlanStatus)) as PlanActorRole;
      const status = httpStatus === '' ? undefined : Number.parseInt(httpStatus, 10);
      try {
        const result = store.advancePlanState(caseId, planVersion, to as PlanStatus, {
          trigger: resolvedTrigger,
          role: resolvedRole,
          actor,
          case_id: caseId,
          plan_version: planVersion,
          ...(idempotencyKey === '' ? {} : { idempotency_key: idempotencyKey }),
          ...(confirmedBy === '' ? {} : { confirmed_by: confirmedBy }),
          ...(confirmedAt === '' ? {} : { confirmed_at: confirmedAt }),
          ...(attempt === '' ? {} : { attempt: Number.parseInt(attempt, 10) }),
          receipt:
            receiptCode === ''
              ? null
              : {
                  receipt_code: receiptCode,
                  http_status: status ?? 0,
                  received_at: receiptAt || new Date().toISOString(),
                  ...(idempotencyKey === '' ? {} : { idempotency_key: idempotencyKey }),
                  plan_version: planVersion,
                },
        });
        applied = {
          from: result.from,
          to: result.to,
          from_label: result.from_label,
          to_label: result.to_label,
          trigger: result.trigger,
          trigger_label: result.trigger_label,
          role: result.role,
          role_label: result.role_label,
          actor: result.actor,
          at: result.at,
          case_id: result.case_id,
          plan_version: result.plan_version,
          idempotency_key: result.idempotency_key,
          receipt: result.receipt,
          confirmed_by: result.confirmed_by,
          confirmed_at: result.confirmed_at,
          attempt: result.attempt,
          note: result.note,
        };
      } catch (error) {
        exitCode = 1;
        rejected = {
          code: error instanceof PlanStateError ? error.code : 'PLAN_STATE_ERROR',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }

    const current = store.getPlanState(caseId, planVersion);
    const history = store.listPlanStateHistory({ case_id: caseId, plan_version: planVersion });
    const table = describePlanTransitionTable();

    const report = {
      generated_at: new Date().toISOString(),
      database: dbPath,
      case_id: caseId,
      plan_version: planVersion,
      current: current
        ? {
            status: current.status,
            status_label: current.status_label,
            idempotency_key: current.idempotency_key,
            updated_at: current.updated_at,
            updated_by: current.updated_by,
          }
        : null,
      applied,
      rejected,
      allowed_transitions: current
        ? allowedPlanTargets(current.status).map((item) => ({
            to: item.to,
            to_label: PLAN_STATUS_LABELS[item.to],
            trigger: item.trigger,
            trigger_label: PLAN_TRIGGER_LABELS[item.trigger],
            roles: [...item.roles],
            receipt_kind: item.receipt_kind,
            requires_confirmation: item.requires_confirmation,
            description: item.description,
          }))
        : [],
      history_count: history.length,
      history,
      transition_table: {
        ...table,
        completeness: assertPlanTransitionTableComplete(),
      },
    };

    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    console.log('术前影像测量方案系统 · 方案状态机');
    console.log(
      `  方案：${caseId} 第 ${planVersion} 版（当前「${current?.status_label ?? '未登记'}」` +
        `${current ? ` · 幂等键 ${current.idempotency_key} · 更新于 ${toHospitalTime(current.updated_at)}` : ''}）`,
    );
    if (applied) {
      console.log(
        `  推进：${applied.from_label} → ${applied.to_label}（${applied.trigger_label} · ${applied.role_label} ${applied.actor}）`,
      );
      const receipt = applied.receipt as { receipt_code?: string; http_status?: number } | null;
      if (receipt) {
        console.log(
          `  回执：${receipt.receipt_code}（响应码 ${receipt.http_status}）`,
        );
      }
    }
    if (rejected) {
      console.log(`  拒绝：${rejected.code}：${rejected.message}`);
      console.log('  方案状态未改动（非法推进不落库）');
    }
    const targets = report.allowed_transitions;
    if (targets.length > 0) {
      console.log(
        `  现在可推进：${targets.map((item) => `${item.to_label}（${item.description}）`).join('；')}`,
      );
    } else {
      console.log('  现在可推进：无（已作废属终态）');
    }
    console.log(`  状态历史 ${history.length} 行：`);
    for (const entry of history) {
      console.log(
        `    - ${entry.from_label} → ${entry.to_label} · ${entry.actor} · ${toHospitalTime(entry.occurred_at)}` +
          `${entry.receipt_code ? ` · 回执 ${entry.receipt_code}（${entry.receipt_status}）` : ''}` +
          `${entry.idempotency_key ? ` · 幂等键 ${entry.idempotency_key}` : ''}`,
      );
    }
    const completeness = report.transition_table.completeness;
    console.log(
      `  迁移表：合法 ${completeness.legal} 条 + 非法 ${completeness.illegal} 条 = ${completeness.total}/25 种组合` +
        `${completeness.complete ? '（穷举无遗漏）' : `（存在问题：${completeness.problems.join('；')}）`}`,
    );
    console.log(`  产物：${outPath}`);
  } finally {
    store.close();
  }

  return exitCode;
}

/**
 * `plan-version` 子命令：方案版本链（提交一版 / 撤销本版 / 两版差异 / 版本链体检）。
 *
 * 这条命令回答术者在术前讨论里最常问的一句话：
 * **「这一版跟上一版改了什么？」**
 *
 * 四个用法：
 * - 不带参数：列出版本链（每版的状态、条目数、谁提交的）+ 当前版本指针 + 链完整性；
 * - `--submit`：提交一版（条目取自竖切样例），版本号缺省取链上的下一个；
 * - `--cancel`：以更高版本表达撤销（旧版本保留可回查，不物理删除）；
 * - `--from N --to M`：对比两版的条目增删改。
 */
function cmdPlanVersion(argv: string[]): number {
  let caseId = '';
  let dbPath = process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
  let outPath = join(PROJECT_ROOT, 'reports', 'plan-version.json');
  let casePath = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  let actor = 'D0017';
  let note = '';
  let planVersion: number | null = null;
  let cancelTarget: number | null = null;
  let fromVersion: number | null = null;
  let toVersion: number | null = null;
  let submit = false;
  let cancel = false;

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--case-id' && value) {
      caseId = value.trim();
      i += 1;
    } else if (flag === '--db' && value) {
      dbPath = resolve(value);
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    } else if (flag === '--case' && value) {
      casePath = resolve(value);
      i += 1;
    } else if (flag === '--actor' && value) {
      actor = value.trim();
      i += 1;
    } else if (flag === '--note' && value) {
      note = value.trim();
      i += 1;
    } else if (flag === '--plan-version' && value) {
      planVersion = Number.parseInt(value.trim(), 10);
      i += 1;
    } else if (flag === '--cancel-target' && value) {
      cancelTarget = Number.parseInt(value.trim(), 10);
      i += 1;
    } else if (flag === '--from' && value) {
      fromVersion = Number.parseInt(value.trim(), 10);
      i += 1;
    } else if (flag === '--to' && value) {
      toVersion = Number.parseInt(value.trim(), 10);
      i += 1;
    } else if (flag === '--submit') {
      submit = true;
    } else if (flag === '--cancel') {
      cancel = true;
    }
  }

  if (caseId === '') {
    console.error('缺台次标识：--case-id <台次号>');
    return 1;
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const versionStore = new PlanVersionStore({ path: dbPath });
  const stateStore = new PlanStateStore({ path: dbPath });
  // 幂等台账：与版本链、方案状态共用同一个库文件。
  // 提交这一版时同键重复投递在**进队列之前**就被挡住（R9）。
  const idempotency = new PlanIdempotencyStore({ path: dbPath });
  let exitCode = 0;

  try {
    const report: Record<string, unknown> = {
      generated_at: new Date().toISOString(),
      database: dbPath,
      case_id: caseId,
    };

    if (fromVersion !== null || toVersion !== null) {
      // 两版差异。
      if (fromVersion === null || toVersion === null) {
        console.error('对比两版差异需要同时给 --from 与 --to 两个版本号');
        return 1;
      }
      const diff = versionStore.diffVersions(caseId, fromVersion, toVersion);
      report.diff = diff;
      console.log('术前影像测量方案系统 · 方案版本差异');
      console.log(`  ${diff.summary}`);
      for (const item of diff.added) {
        console.log(`    + ${item.summary}`);
      }
      for (const item of diff.removed) {
        console.log(`    - ${item.summary}`);
      }
      for (const item of diff.changed) {
        console.log(`    ~ ${item.summary}`);
      }
      if (diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0) {
        console.log('    （两版条目一致，没有变化）');
      }
    } else if (submit || cancel) {
      // 提交一版 / 撤销本版。
      const entries = cancel ? [] : runSlice(casePath, resolveSeriesPath(casePath)).entries;
      const outcome = submitPlanVersion(
        versionStore,
        stateStore,
        {
          case_id: caseId,
          ...(planVersion === null ? {} : { plan_version: planVersion }),
          entries,
          kind: cancel ? 'cancel' : 'normal',
          ...(cancelTarget === null ? {} : { cancel_target_version: cancelTarget }),
          actor,
          ...(note === '' ? {} : { note }),
        },
        { idempotency },
      );
      report.submitted = {
        plan_version: outcome.record.plan_version,
        duplicate: outcome.duplicate,
        kind: outcome.record.kind,
        cancel_target_version: outcome.cancel_target_version,
        entry_count: outcome.record.entry_count,
        status: outcome.status,
        status_label: outcome.status_label,
        current_version: outcome.current_version,
        state_advanced: outcome.state_advanced,
        created_by: outcome.record.created_by,
        created_at: outcome.record.created_at,
        note: outcome.record.note,
        idempotency_key: outcome.record.idempotency_key,
      };
      console.log('术前影像测量方案系统 · 方案版本链');
      if (outcome.duplicate) {
        console.log(
          `  重复提交：第 ${outcome.record.plan_version} 版已存在且内容一致，返回首次那一版（未新建第二份）`,
        );
      } else if (cancel) {
        console.log(
          `  已提交撤销版：第 ${outcome.record.plan_version} 版撤销第 ${outcome.cancel_target_version} 版` +
            `（当前版状态「${outcome.status_label}」，旧版本保留可回查，不物理删除）`,
        );
      } else {
        console.log(
          `  已提交第 ${outcome.record.plan_version} 版：条目 ${outcome.record.entry_count} 条` +
            `（当前状态「${outcome.status_label}」，当前版本指针 ${outcome.current_version ?? '无'}）`,
        );
      }
    } else {
      // 版本链体检。
      const versions = versionStore.listVersions(caseId);
      report.versions = versions.map((record, index) => {
        const previous = index > 0 ? versions[index - 1] : undefined;
        let diffFromPrevious: Record<string, unknown> | null = null;
        if (previous) {
          const diff = versionStore.diffVersions(caseId, previous.plan_version, record.plan_version);
          diffFromPrevious = {
            from_version: previous.plan_version,
            added: diff.added.length,
            removed: diff.removed.length,
            changed: diff.changed.length,
            unchanged: diff.unchanged_count,
            summary: diff.summary,
            changes: [
              ...diff.changed.map((item) => item.summary),
              ...diff.added.map((item) => item.summary),
              ...diff.removed.map((item) => item.summary),
            ],
          };
        }
        return {
          plan_version: record.plan_version,
          kind: record.kind,
          cancel_target_version: record.cancel_target_version,
          entry_count: record.entry_count,
          created_by: record.created_by,
          created_at: record.created_at,
          note: record.note,
          status: versionStore.readVersionStatus(caseId, record.plan_version),
          idempotency_key: record.idempotency_key,
          diff_from_previous: diffFromPrevious,
        };
      });
      report.current_version = versionStore.getCurrentVersion(caseId) ?? null;
      report.chain_integrity = versionStore.chainIntegrity(caseId);
      console.log('术前影像测量方案系统 · 方案版本链');
      console.log(
        `  台次 ${caseId}：共 ${versions.length} 版，当前版本指针 ${report.current_version ?? '无'}`,
      );
      for (const record of versions) {
        const status = versionStore.readVersionStatus(caseId, record.plan_version);
        const statusLabel = status ? PLAN_STATUS_LABELS[status] : '未登记状态';
        const cancelNote =
          record.kind === 'cancel' ? `（撤销第 ${record.cancel_target_version} 版）` : '';
        console.log(
          `    - 第 ${record.plan_version} 版 · ${statusLabel} · 条目 ${record.entry_count} 条` +
            ` · ${record.created_by} · ${toHospitalTime(record.created_at)}${cancelNote}`,
        );
        if (record.note !== '') {
          console.log(`        备注：${record.note}`);
        }
      }
      const integrity = report.chain_integrity as {
        contiguous: boolean;
        unique: boolean;
        problems: string[];
      };
      console.log(
        `  链完整性：${integrity.contiguous ? '连续' : '不连续'} · ${integrity.unique ? '版本号唯一' : '版本号重复'}` +
          `${integrity.problems.length > 0 ? `（${integrity.problems.join('；')}）` : ''}`,
      );
    }

    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`  产物：${outPath}`);
  } catch (error) {
    exitCode = 1;
    const code = error instanceof PlanVersionError ? error.code : 'PLAN_VERSION_ERROR';
    console.error(`  拒绝：${code}：${error instanceof Error ? error.message : String(error)}`);
    console.error('  版本链未改动（判定在落库之前）');
  } finally {
    versionStore.close();
    stateStore.close();
    idempotency.close();
  }

  return exitCode;
}

/**
 * `idempotency` 子命令：幂等键与重复提交去重（R9）。
 *
 * 这条命令回答术者与排台岗反复问的一句话：
 * **「刚才那次提交到底成没成？我再点一次会不会多出一份方案？」**
 *
 * 它按真实顺序跑三步：
 * 1. 提交一版（带幂等键 `plan/{case_id}/{plan_version}`）；
 * 2. **原样再提交一次** —— 必须回放首次结果，不新建第二份；
 * 3. 查幂等台账：这一台次上到底有几份方案、投递了几次。
 *
 * 带 `--key` 可以把请求体带来的键送进去：键与台次版本对不上时当场被拒
 * （键不接受自由指定），命令退出码非 0。
 */
function cmdIdempotency(argv: string[]): number {
  let caseId = '';
  let dbPath = resolve(process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'idempotency-demo.db'));
  let outPath = join(PROJECT_ROOT, 'reports', 'idempotency.json');
  let casePath = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  let actor = 'D0017';
  let providedKey = '';
  let planVersion: number | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--case-id' && value) {
      caseId = value.trim();
      i += 1;
    } else if (flag === '--db' && value) {
      dbPath = resolve(value);
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    } else if (flag === '--case' && value) {
      casePath = resolve(value);
      i += 1;
    } else if (flag === '--actor' && value) {
      actor = value.trim();
      i += 1;
    } else if (flag === '--key' && value) {
      providedKey = value.trim();
      i += 1;
    } else if (flag === '--plan-version' && value) {
      planVersion = Number.parseInt(value.trim(), 10);
      i += 1;
    }
  }

  if (caseId === '') {
    console.error('缺台次标识：--case-id <台次号>');
    return 1;
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const versionStore = new PlanVersionStore({ path: dbPath });
  const stateStore = new PlanStateStore({ path: dbPath });
  const idempotency = new PlanIdempotencyStore({ path: dbPath });
  let exitCode = 0;

  try {
    const entries = runSlice(casePath, resolveSeriesPath(casePath)).entries;
    const report: Record<string, unknown> = {
      generated_at: new Date().toISOString(),
      database: dbPath,
      case_id: caseId,
    };

    const submit = (key: string | null, at: string) =>
      submitPlanVersion(
        versionStore,
        stateStore,
        {
          case_id: caseId,
          ...(planVersion === null ? {} : { plan_version: planVersion }),
          entries,
          actor,
          ...(key === null ? {} : { idempotency_key: key }),
          at,
        },
        { idempotency },
      );

    // 第 1 次提交。
    const first = submit(providedKey === '' ? null : providedKey, '2026-11-24T09:00:00+08:00');
    // 第 2 次提交：原样重投。
    const replay = submit(providedKey === '' ? null : providedKey, '2026-11-24T09:05:00+08:00');

    const ledger = idempotency.listPlansByCase(caseId);
    report.first_attempt = {
      duplicate: first.duplicate,
      plan_version: first.record.plan_version,
      idempotency_key: first.idempotency_key,
      status: first.status,
      status_label: first.status_label,
      entry_count: first.record.entry_count,
      created_by: first.record.created_by,
      created_at: first.record.created_at,
    };
    report.replay_attempt = {
      duplicate: replay.duplicate,
      plan_version: replay.record.plan_version,
      idempotency_key: replay.idempotency_key,
      first_result: replay.first_result,
    };
    report.ledger = ledger.map((row) => ({
      idempotency_key: row.idempotency_key,
      plan_version: row.plan_version,
      claim_state: row.claim_state,
      submission_count: row.submission_count,
      first_seen_at: row.first_seen_at,
      last_seen_at: row.last_seen_at,
      receipt_code: row.receipt_code,
      confirmed_by: row.confirmed_by,
      confirmed_at: row.confirmed_at,
      first_result: row.result_json ? JSON.parse(row.result_json) : null,
    }));
    report.checks = {
      plan_versions_on_case: versionStore.countVersions(caseId),
      plan_entries_on_case: versionStore.countEntries(caseId),
      ledger_rows_on_case: ledger.length,
      replay_is_duplicate: replay.duplicate === true,
      only_one_plan: versionStore.countVersions(caseId) === 1 && ledger.length === 1,
    };

    console.log('术前影像测量方案系统 · 幂等键与重复提交去重');
    console.log(`  幂等键：${first.idempotency_key}（由台次与版本共同决定，不接受请求体自由指定）`);
    console.log(
      `  第 1 次提交：${first.duplicate ? '命中既有记录（未新建）' : '新建一份方案'}` +
        ` · 第 ${first.record.plan_version} 版 · 条目 ${first.record.entry_count} 条`,
    );
    console.log(
      `  第 2 次提交（原样重投）：${replay.duplicate ? '回放首次结果，未新建第二份' : '**新建了第二份（不应发生）**'}` +
        ` · 首次回执码 ${replay.first_result?.receipt_code ?? '尚无（还没写回）'}` +
        ` · 首次确认人 ${replay.first_result?.confirmed_by ?? '尚无（还没确认）'}`,
    );
    console.log(
      `  台次上现有：版本 ${report.checks.plan_versions_on_case} 份 · 条目 ${report.checks.plan_entries_on_case} 条` +
        ` · 幂等台账 ${report.checks.ledger_rows_on_case} 行`,
    );
    if (!report.checks.only_one_plan || !report.checks.replay_is_duplicate) {
      exitCode = 1;
      console.error('  **不变量未满足：同键重投后台次上应当只有一份方案**');
    }

    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`  产物：${outPath}`);
  } catch (error) {
    exitCode = 1;
    const code =
      error instanceof PlanIdempotencyError
        ? error.code
        : error instanceof PlanVersionError
          ? error.code
          : 'IDEMPOTENCY_ERROR';
    console.error(`  拒绝：${code}：${error instanceof Error ? error.message : String(error)}`);
    console.error('  幂等键由台次与版本共同决定；拒绝时方案与台账一行都不动');
  } finally {
    versionStore.close();
    stateStore.close();
    idempotency.close();
  }

  return exitCode;
}

/**
 * `audit` 子命令：走一遍真实业务动作，把「谁 / 何时 / 依据哪条序列 / 哪一版」
 * 这条审计链落成可核对产物。
 *
 * 走的是**真实状态机**（`domain/planState.ts` / `domain/caseState.ts`）与
 * **真实审计表**（`store/audit.ts`，只追加）：
 * 提交版本 → 推进到待确认 → 术者本人确认 → 写回拿到回执 → 导出测量明细。
 * 每一步都在库里留下审计行，最后按台次把整条链读回来。
 *
 * 说明：写回回执由本命令以 `--receipt-code` / `--http-status` 提供，
 * 属于**命令行演示用的回执**；真实排台写回客户端是 T27–T31 的事，
 * 那时回执来自 `POST {OR_SCHEDULING_BASE_URL}/api/v1/surgery-plans` 的真实响应。
 */
/**
 * `export-consent` 子命令：落一次「导出含姓名 / 住院号」的显式勾选（R7）。
 *
 * 这是**运维通道**：界面上的勾选走 `POST /api/v1/cases/{台次号}/export-consents`，
 * 同一套逻辑；命令行这条是给「人在院内系统上操作、产物要带走」的场合用的。
 *
 * 三条纪律：
 * 1. **必须有「谁」**：缺工号直接拒——记不出人的勾选等于没勾（R7）。
 * 2. **必须有「勾什么」**：没有字段直接拒——默认导出本来就只含 UID、测值与参数名。
 * 3. **勾选动作本身写审计**：授权台账落行的同时写一行 `export_identifiable_optin`，
 *    写不进去整次勾选不成立（宁可让术者重新勾一次）。
 */
function cmdExportConsent(argv: string[]): number {
  let caseId = '';
  let actor = '';
  let reason = '';
  let fields: string[] = [];
  let ttlMinutes: number | undefined;
  let dbPath = process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
  let outPath = join(PROJECT_ROOT, 'reports', 'export-consent.json');

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--case-id' && value) {
      caseId = value.trim();
      i += 1;
    } else if (flag === '--actor' && value) {
      actor = value.trim();
      i += 1;
    } else if (flag === '--reason' && value) {
      reason = value.trim();
      i += 1;
    } else if (flag === '--fields' && value) {
      fields = value
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item !== '');
      i += 1;
    } else if (flag === '--ttl' && value) {
      ttlMinutes = Number.parseInt(value.trim(), 10);
      i += 1;
    } else if (flag === '--db' && value) {
      dbPath = resolve(value);
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    }
  }

  if (caseId === '') {
    console.error('缺台次标识：--case-id <台次号>');
    return 1;
  }
  if (actor === '') {
    console.error('缺操作人工号：--actor <工号>（R7 要求记「谁勾的」，记不出人的勾选不成立）');
    return 1;
  }
  if (fields.length === 0) {
    console.error('没有勾选任何字段：--fields surgeon_name,encounter_no（默认导出本来就只含 UID、测值与参数名）');
    return 1;
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const auditStore = new AuditStore({ path: dbPath });
  const consentStore = new ExportConsentStore({ path: dbPath, auditStore });
  try {
    const consent = consentStore.grant({
      case_id: caseId,
      actor,
      fields,
      reason,
      ...(ttlMinutes === undefined ? {} : { ttl_minutes: ttlMinutes }),
    });

    // 授权旁边那行审计（授权行与审计行同库，写完就能对上）。
    const auditRows = auditStore.list({ case_id: caseId, action: 'export' });
    const optinRow = auditRows.find((row) => row.event === 'export_identifiable_optin');

    const report = {
      case_id: caseId,
      consent,
      audit: optinRow
        ? {
            audit_id: optinRow.audit_id,
            event: optinRow.event,
            event_label: optinRow.event_label,
            actor: optinRow.actor,
            created_at: optinRow.created_at,
            note: optinRow.note,
          }
        : null,
      generated_at: new Date().toISOString(),
    };
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    console.log('术前影像测量方案系统 · 导出含明细勾选（R7）');
    console.log(`  台次：${caseId}`);
    console.log(`  操作人：${actor}`);
    console.log(`  勾选字段：${fields.join('、')}`);
    console.log(`  理由：${reason || '（未填写）'}`);
    console.log(`  授权 id：${consent.consent_id}`);
    console.log(`  有效期至：${consent.expires_at}`);
    console.log(`  审计行：${optinRow ? `#${optinRow.audit_id} ${optinRow.created_at}` : '（未落审计——不应出现）'}`);
    console.log(`  产物：${outPath}`);
    return optinRow ? 0 : 1;
  } catch (error) {
    console.error(`勾选未生效：${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    consentStore.close();
    auditStore.close();
  }
}

function cmdAudit(argv: string[]): number {
  let caseId = '';
  let dbPath = process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
  let outPath = join(PROJECT_ROOT, 'reports', 'audit-trail.json');
  let casePath = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  let actor = 'D0017';
  let planVersion = 1;
  let receiptCode = 'RC-DEMO-0001';
  let httpStatus = 200;

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--case-id' && value) {
      caseId = value.trim();
      i += 1;
    } else if (flag === '--db' && value) {
      dbPath = resolve(value);
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    } else if (flag === '--case' && value) {
      casePath = resolve(value);
      i += 1;
    } else if (flag === '--actor' && value) {
      actor = value.trim();
      i += 1;
    } else if (flag === '--plan-version' && value) {
      planVersion = Number.parseInt(value.trim(), 10);
      i += 1;
    } else if (flag === '--receipt-code' && value) {
      receiptCode = value.trim();
      i += 1;
    } else if (flag === '--http-status' && value) {
      httpStatus = Number.parseInt(value.trim(), 10);
      i += 1;
    }
  }

  if (caseId === '') {
    console.error('缺台次标识：--case-id <台次号>');
    return 1;
  }
  if (!Number.isInteger(planVersion) || planVersion <= 0) {
    console.error(`方案版本号必须是正整数：--plan-version ${planVersion}`);
    return 1;
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const versionStore = new PlanVersionStore({ path: dbPath });
  const stateStore = new PlanStateStore({ path: dbPath });
  const caseStateStore = new CaseStateStore({ path: dbPath });
  const auditStore = new AuditStore({ path: dbPath });
  let exitCode = 0;

  try {
    const bundle = runSlice(casePath, resolveSeriesPath(casePath));
    const entries = bundle.entries;
    const seriesRefs = collectSeriesRefs(entries);
    const basisRefs = collectBasisRefs(entries);
    const idempotencyKey = buildPlanIdempotencyKey(caseId, planVersion);

    const steps: Array<Record<string, unknown>> = [];

    // 第 1 步：提交方案版本（版本链落库，状态登记为草稿）。
    const submitted = submitPlanVersion(
      versionStore,
      stateStore,
      {
        case_id: caseId,
        plan_version: planVersion,
        entries,
        actor,
        at: '2026-11-24T08:40:00+08:00',
      },
      {},
    );
    steps.push({
      step: '提交方案版本',
      outcome: submitted.duplicate ? '命中既有版本（未新建第二份）' : '新建一版方案',
      plan_version: submitted.record.plan_version,
      entry_count: submitted.record.entry_count,
      idempotency_key: submitted.idempotency_key,
    });

    // 第 2 步：术者提交待确认（状态迁移 → 一行审计）。
    const pendingTarget = 'pending_confirm' as PlanStatus;
    const pendingState = stateStore.getPlanState(caseId, planVersion);
    const pendingRule = pendingState
      ? allowedPlanTargets(pendingState.status).find((rule) => rule.to === pendingTarget)
      : undefined;
    if (!pendingRule) {
      steps.push({
        step: '术者提交待确认',
        outcome: `当前状态「${pendingState?.status_label ?? '未登记'}」不可推进到「待确认」，本次跳过`,
      });
    } else {
      stateStore.advancePlanState(caseId, planVersion, pendingTarget, {
        trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
        role: PLAN_ACTOR_ROLES.SURGEON,
        actor,
        case_id: caseId,
        plan_version: planVersion,
        series_refs: seriesRefs,
        basis_refs: basisRefs,
        at: '2026-11-24T09:00:00+08:00',
      });
      steps.push({ step: '术者提交待确认', outcome: '已推进（状态迁移留一行审计）' });
    }

    // 第 3 步：术者本人确认（**恰好一行**确认审计）。
    const confirmedBefore = auditStore.count({
      case_id: caseId,
      plan_version: planVersion,
      action: 'confirmation',
    });
    if (confirmedBefore > 0) {
      steps.push({
        step: '术者本人确认',
        outcome: `本版此前已确认（确认审计 ${confirmedBefore} 行），本次未重复记录`,
      });
    } else {
      const confirmation = stateStore.confirmPlan(caseId, planVersion, {
        confirmed_by: actor,
        actor_role: 'surgeon',
        series_refs: seriesRefs,
        basis_refs: basisRefs,
        at: '2026-11-24T09:20:00+08:00',
      });
      steps.push({
        step: '术者本人确认',
        outcome: '已记录（恰好一行确认审计）',
        audit_id: confirmation.audit_id,
      });
    }

    // 第 4 步：写回拿到回执（写回类审计，带幂等键与回执码）。
    const receipt = {
      receipt_code: receiptCode,
      http_status: httpStatus,
      received_at: '2026-11-24T09:35:00+08:00',
      idempotency_key: idempotencyKey,
      plan_version: planVersion,
    };
    const writtenState = stateStore.getPlanState(caseId, planVersion);
    const writtenRule = writtenState
      ? allowedPlanTargets(writtenState.status).find((rule) => rule.to === 'written_back')
      : undefined;
    if (!writtenRule) {
      steps.push({
        step: '写回并拿到回执',
        outcome: `当前状态「${writtenState?.status_label ?? '未登记'}」不可推进到「已写回」，本次跳过`,
      });
    } else {
      stateStore.advancePlanState(caseId, planVersion, 'written_back', {
        trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_SUCCEEDED,
        role: PLAN_ACTOR_ROLES.SYSTEM,
        actor: 'writeback-queue',
        case_id: caseId,
        plan_version: planVersion,
        receipt,
        confirmed_by: actor,
        confirmed_at: '2026-11-24T09:20:00+08:00',
        series_refs: seriesRefs,
        basis_refs: basisRefs,
        at: '2026-11-24T09:35:00+08:00',
      });
      steps.push({
        step: '写回并拿到回执',
        outcome: '已推进（写回类审计，带幂等键与回执码）',
        receipt_code: receiptCode,
        http_status: httpStatus,
      });
    }

    // 第 5 步：台次状态推进（台次级审计，带同一条回执）。
    caseStateStore.ensureCase(caseId, { actor });
    const caseStatus = caseStateStore.getCaseState(caseId);
    const caseCanOpen = caseStatus
      ? allowedTargets(caseStatus.status).some((rule) => rule.to === 'in_progress')
      : false;
    const caseCanConfirm = caseStatus
      ? allowedTargets(caseStatus.status).some((rule) => rule.to === 'confirmed')
      : false;
    if (caseCanOpen || caseCanConfirm) {
      caseStateStore.advanceCaseState(caseId, 'in_progress', {
        trigger: CASE_TRANSITION_TRIGGERS.CASE_OPENED,
        role: CASE_ACTOR_ROLES.SURGEON,
        actor,
        series_refs: seriesRefs,
        basis_refs: basisRefs,
        at: '2026-11-24T08:50:00+08:00',
      });
      caseStateStore.advanceCaseState(caseId, 'confirmed', {
        trigger: CASE_TRANSITION_TRIGGERS.PLAN_WRITEBACK_SUCCEEDED,
        role: CASE_ACTOR_ROLES.SYSTEM,
        actor: 'writeback-queue',
        receipt: {
          receipt_code: receiptCode,
          received_at: '2026-11-24T09:35:00+08:00',
          idempotency_key: idempotencyKey,
          plan_version: planVersion,
          http_status: httpStatus,
        },
        series_refs: seriesRefs,
        basis_refs: basisRefs,
        at: '2026-11-24T09:35:00+08:00',
      });
      steps.push({ step: '台次状态推进到已确认', outcome: '已推进（台次级审计，与方案审计互相印证）' });
    } else {
      steps.push({
        step: '台次状态推进到已确认',
        outcome: `当前状态「${caseStatus?.status_label ?? '未登记'}」不可推进，本次跳过`,
      });
    }

    // 第 6 步：导出测量明细（导出类审计；R7 白名单同时核对）。
    const exported = exportMeasurementsCsv(
      bundle.measurements.map((record) => ({ case_id: caseId, record })),
      caseId,
    );
    const exportPath = join(PROJECT_ROOT, 'out', 'measurements-export.csv');
    mkdirSync(dirname(exportPath), { recursive: true });
    writeFileSync(exportPath, exported.csv, 'utf8');
    const forbidden = findForbiddenExportFields(exported.csv);
    auditStore.appendExport({
      case_id: caseId,
      plan_version: planVersion,
      event: 'measurements_exported',
      actor,
      at: '2026-11-24T09:40:00+08:00',
      row_count: exported.lines.length,
      series_refs: seriesRefs,
      basis_refs: basisRefs,
      note: `导出 ${exported.lines.length} 行（列序固定 12 列，R7 白名单）`,
    });
    steps.push({
      step: '导出测量明细',
      outcome: '已导出（导出类审计）',
      rows: exported.lines.length,
      forbidden_fields_found: forbidden,
    });

    // 读回整条链。
    const trail = auditStore.buildCaseTrail(caseId);
    const report = {
      generated_at: new Date().toISOString(),
      database: dbPath,
      case_id: caseId,
      plan_version: planVersion,
      idempotency_key: idempotencyKey,
      receipt_source: '命令行演示回执（真实排台写回客户端见 T27–T31）',
      steps,
      audit_count: trail.count,
      actions: trail.actions,
      actors: trail.actors,
      timeline: trail.timeline.map((row) => ({
        audit_id: row.audit_id,
        created_at: row.created_at,
        actor: row.actor,
        actor_role: row.actor_role,
        action: row.action,
        action_label: row.action_label,
        event: row.event,
        event_label: row.event_label,
        from_status: row.from_status,
        to_status: row.to_status,
        plan_version: row.plan_version,
        receipt_code: row.receipt_code,
        summary: row.summary,
        series_refs: row.series_refs.map((ref) => ({
          series_instance_uid: ref.series_instance_uid,
          sop_instance_uid: ref.sop_instance_uid,
          frame_number: ref.frame_number,
          granularity: ref.granularity,
          granularity_label: ref.granularity_label,
          archive_ref: ref.archive_ref,
          label: ref.label,
        })),
        basis_refs: row.basis_refs.map((basis) => basis.pointer),
      })),
      versions: trail.versions.map((group) => ({
        plan_version: group.plan_version,
        count: group.count,
        series_ref_count: group.series_refs.length,
        basis_ref_count: group.basis_refs.length,
      })),
      series_refs: trail.series_refs,
      basis_refs: trail.basis_refs,
      checks: {
        audit_rows_written: trail.count,
        every_row_has_actor: trail.timeline.every((row) => row.actor.trim() !== ''),
        every_row_has_timestamp: trail.timeline.every((row) => row.created_at.trim() !== ''),
        confirmation_rows: auditStore.count({
          case_id: caseId,
          plan_version: planVersion,
          action: 'confirmation',
        }),
        writeback_rows: auditStore.count({ case_id: caseId, action: 'writeback' }),
        export_rows: auditStore.count({ case_id: caseId, action: 'export' }),
        state_transition_rows: auditStore.count({ case_id: caseId, action: 'state_transition' }),
        series_refs_resolved: trail.series_refs.length,
        basis_refs_resolved: trail.basis_refs.length,
      },
    };

    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    console.log('术前影像测量方案系统 · 状态迁移审计');
    console.log(`  台次：${caseId} · 第 ${planVersion} 版 · 幂等键 ${idempotencyKey}`);
    for (const step of steps) {
      console.log(`  · ${String(step.step)}：${String(step.outcome)}`);
    }
    console.log(
      `  审计行 ${trail.count} 行：状态迁移 ${report.checks.state_transition_rows} · ` +
        `确认 ${report.checks.confirmation_rows} · 写回 ${report.checks.writeback_rows} · 导出 ${report.checks.export_rows}`,
    );
    console.log(
      `  依据序列 ${trail.series_refs.length} 条（每条带 UID 三元组 + 层号 + 可点击定位串）· ` +
        `条款依据 ${trail.basis_refs.length} 条`,
    );
    if (!report.checks.every_row_has_actor || !report.checks.every_row_has_timestamp) {
      exitCode = 1;
      console.error('  **不变量未满足：每一行审计都必须有操作人与时间**');
    }
    if (forbidden.length > 0) {
      exitCode = 1;
      console.error(`  **R7 白名单被违反：导出了 ${forbidden.join('、')}`) ;
    }
    console.log(`  产物：${outPath}`);
  } catch (error) {
    exitCode = 1;
    const code =
      error instanceof PlanStateError
        ? error.code
        : error instanceof CaseStateError
          ? error.code
          : error instanceof AuditError
            ? error.code
            : 'AUDIT_ERROR';
    console.error(`  拒绝：${code}：${error instanceof Error ? error.message : String(error)}`);
    console.error('  审计表只追加；推进失败时状态、状态历史与审计行一行都不动');
  } finally {
    versionStore.close();
    stateStore.close();
    caseStateStore.close();
    auditStore.close();
  }

  return exitCode;
}

/**
 * 读台次样例里的台次上下文（术者、身份锚点），供条款闸口使用。
 *
 * 取不到就返回 null——闸口会据此把 R3 判成「查不到本台次术者」，
 * 而不是偷偷拿「确认人自己」当术者来自证。
 */
function loadRuleCaseContext(casePath: string): RuleCaseContext | null {
  if (!existsSync(casePath)) return null;
  try {
    const raw = readJson(casePath);
    const caseRecord = normalizeCase((raw.case ?? raw) as unknown as RawRecord);
    return {
      case_id: caseRecord.case_id,
      encounter_no: caseRecord.encounter_no,
      patient_id: caseRecord.patient_id,
      surgeon_code: caseRecord.surgeon_code,
    };
  } catch {
    return null;
  }
}

/**
 * 条款硬拒判闸口（写回前必经）。
 *
 * 判不过就地拒：**不出发请求**，逐条说清哪一条不合规、缺什么、依据哪份文件哪条条款。
 * 排台看板与台次状态不受影响——方案条目原样留在本地。
 */
function evaluateGate(
  raw: RawRecord,
  plan: ReturnType<typeof normalizePlanPayload>,
  casePath: string,
): RuleEvaluation {
  const caseContext = loadRuleCaseContext(casePath);
  return assertWritable({
    raw_payload: raw as Record<string, unknown>,
    plan,
    case_context: caseContext ?? { case_id: plan.case_id },
  });
}

/**
 * 写回排台系统：把术者确认过的方案挂回院内排台业务系统。
 *
 * 排台地址与令牌**只从环境变量读**（OR_SCHEDULING_BASE_URL / OR_SCHEDULING_TOKEN）；
 * `--dry-run` 只把将要发出的请求打出来（令牌打码），不发请求；
 * 方案文件可以是英文列名或中文列名（字段别名表归一后再序列化）。
 *
 * **出站请求之前先过条款闸口**（R1 / R3 / R5 / R7 / R9）：判不过就不发请求。
 */
async function cmdWriteback(argv: string[]): Promise<number> {
  let planPath = join(PROJECT_ROOT, 'tests', 'samples', 'plan-sample.json');
  let casePath = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  let outPath = join(PROJECT_ROOT, 'reports', 'writeback-request.json');
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--plan' && value) {
      planPath = resolve(value);
      i += 1;
    } else if (flag === '--case' && value) {
      casePath = resolve(value);
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    } else if (flag === '--dry-run') {
      dryRun = true;
    }
  }

  if (!existsSync(planPath)) {
    console.error(`方案文件不存在：${planPath}`);
    return 1;
  }

  try {
    const raw = readJson(planPath);
    const plan = normalizePlanPayload(raw);
    const request = buildWritebackRequestPlan(plan);
    const client = new WritebackClient();

    // 条款闸口：写回之前必过。判不过就地拒，一次请求都不发。
    const evaluation = evaluateGate(raw, plan, casePath);
    if (!evaluation.writable) {
      const report = {
        mode: 'rejected_by_rules',
        source_file: planPath,
        case_id: plan.case_id,
        plan_version: plan.plan_version,
        status: plan.status,
        idempotency_key: request.idempotency_key,
        rules: {
          writable: false,
          message: evaluation.message,
          action: evaluation.action,
          missing: evaluation.missing,
          findings: evaluation.findings.map((finding) => ({
            rule_id: finding.rule_id,
            title: finding.title,
            verdict: finding.verdict,
            detail: finding.detail,
            missing_fields: finding.missing_fields,
            error_code: finding.error_code,
            basis: finding.basis.map((pointer) => pointer.pointer),
          })),
        },
        request: null,
        result: null,
      };
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

      console.error('术前影像测量方案系统 · 写回排台系统');
      console.error(`  条款闸口未通过：${evaluation.message}`);
      for (const finding of evaluation.rejections) {
        console.error(`  · ${finding.rule_id} ${finding.title}：${finding.detail}`);
        for (const pointer of finding.basis) {
          console.error(`      依据：${pointer.pointer}`);
        }
      }
      console.error(`  ${evaluation.action}`);
      console.error('  本次未发出请求；方案条目一条未丢，台次看板与开台不受影响。');
      console.error(`  产物：${outPath}`);
      return 1;
    }

    const preview = {
      method: 'POST',
      url: client.writebackUrl,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: 'Bearer ****（令牌只从环境变量读，不打印）',
        'Idempotency-Key': request.idempotency_key,
      },
      body: request.body,
    };

    let result: Record<string, unknown> | null = null;
    if (!dryRun) {
      const response = await client.postSurgeryPlan(raw);
      result = {
        ok: response.ok,
        http_status: response.http_status,
        duplicate: response.duplicate,
        receipt_code: response.receipt_code,
        accepted_at: response.accepted_at,
        idempotency_key: response.idempotency_key,
      };
    }

    const report = {
      mode: dryRun ? 'dry_run' : 'live',
      source_file: planPath,
      case_id: plan.case_id,
      encounter_no_masked: `${plan.encounter_no.slice(0, 1)}****${plan.encounter_no.slice(-2)}`,
      plan_version: plan.plan_version,
      status: plan.status,
      idempotency_key: request.idempotency_key,
      contract: {
        body_fields: [...WRITEBACK_BODY_FIELDS],
        entry_fields: [...WRITEBACK_ENTRY_FIELDS],
        entry_count: request.body.entries.length,
      },
      rules: {
        writable: true,
        message: evaluation.message,
        findings: evaluation.findings.map((finding) => ({
          rule_id: finding.rule_id,
          title: finding.title,
          verdict: finding.verdict,
          detail: finding.detail,
          basis: finding.basis.map((pointer) => pointer.pointer),
        })),
      },
      request: preview,
      result,
    };

    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    console.log('术前影像测量方案系统 · 写回排台系统');
    console.log(`  台次：${plan.case_id} · 第 ${plan.plan_version} 版 · 状态 ${plan.status}`);
    console.log(`  幂等键：${request.idempotency_key}`);
    console.log(`  条目：${request.body.entries.length} 条（每条带序列 UID 与层号）`);
    console.log('  条款闸口：R1 / R3 / R5 / R7 / R9 五条全过');
    console.log(`  请求：POST ${preview.url}`);
    if (!client.schedulingBaseUrl) {
      console.log('  （未配置 OR_SCHEDULING_BASE_URL；干跑只看请求体，不发请求）');
    }
    if (dryRun) {
      console.log('  干跑：未发出请求（地址与令牌只从环境变量读）');
    } else {
      console.log(
        `  回执：${result?.receipt_code ?? '（排台侧未回执号）'} · HTTP ${String(result?.http_status ?? '')}` +
          `${result?.duplicate ? ' · 幂等冲突（台次侧已有同一份方案，未新建）' : ''}`,
      );
    }
    console.log(`  产物：${outPath}`);
    return 0;
  } catch (error) {
    const described = describeWritebackError(error);
    console.error(`  拒绝：${described.code}：${described.message}`);
    console.error(`  ${described.degradation.action}`);
    console.error(`  条目去向：${described.degradation.entries_disposition}`);
    return 1;
  }
}

/**
 * 条款硬拒判闸口口径表：R1 / R3 / R5 / R7 / R9 逐条判定（只判定，不发请求）。
 *
 * 这条命令回答的是「这份方案能不能挂回台次、哪一条不合规、缺什么」。
 * 与 `writeback` 的区别：**只判不发**——排台系统那边一个字节都不动。
 */
function cmdRules(argv: string[]): number {
  let planPath = join(PROJECT_ROOT, 'tests', 'samples', 'plan-sample.json');
  let casePath = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  let outPath = join(PROJECT_ROOT, 'reports', 'rules-gate.json');

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--plan' && value) {
      planPath = resolve(value);
      i += 1;
    } else if (flag === '--case' && value) {
      casePath = resolve(value);
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    }
  }

  if (!existsSync(planPath)) {
    console.error(`方案文件不存在：${planPath}`);
    return 1;
  }

  const raw = readJson(planPath);
  const plan = normalizePlanPayload(raw);
  const evaluation = evaluateGate(raw, plan, casePath);

  const report = {
    source_file: planPath,
    case_file: existsSync(casePath) ? casePath : null,
    case_id: plan.case_id,
    plan_version: plan.plan_version,
    plan_status: plan.status,
    writable: evaluation.writable,
    message: evaluation.message,
    action: evaluation.action,
    missing: evaluation.missing,
    findings: evaluation.findings.map((finding) => ({
      rule_id: finding.rule_id,
      title: finding.title,
      verdict: finding.verdict,
      detail: finding.detail,
      missing_fields: finding.missing_fields,
      error_code: finding.error_code,
      duplicate: finding.duplicate,
      basis: finding.basis.map((pointer) => ({
        pointer: pointer.pointer,
        clause: pointer.basis_clause,
        text: pointer.basis_text,
      })),
    })),
    scope_note: '硬拒判只作用于写回：本次判定不改变排台看板与台次状态。',
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('术前影像测量方案系统 · 条款硬拒判闸口');
  console.log(`  台次：${plan.case_id} · 第 ${plan.plan_version} 版 · 状态 ${plan.status}`);
  for (const finding of evaluation.findings) {
    const mark = finding.verdict === 'satisfied' ? '通过' : '拒判';
    console.log(`  · ${finding.rule_id} ${finding.title}：${mark} —— ${finding.detail}`);
  }
  console.log(`  结论：${evaluation.message}`);
  console.log(`  ${evaluation.action}`);
  console.log('  本次只判定，未向排台系统发出任何请求。');
  console.log(`  产物：${outPath}`);
  return evaluation.writable ? 0 : 1;
}

/**
 * 条款算子第二组（R2 / R4 / R6 / R8 · 比对式提示）+ **提示分流器**。
 *
 * 这条命令回答两个问题：
 * 1. **红底有哪些**：硬拒判组（挡写回，不挡现场）；
 * 2. **黄底有哪些**：提示组（本组四条，一条都不阻断）。
 *
 * 两条线的呈现分流在同一份报告里（`dispatch`），界面据此区别渲染：
 * 红底 = 不写回，黄底 = 提醒一下，灰底 = 判不了（不提示也不报错）。
 *
 * 取数口径（本轮的真实边界，写明免得被当成「已经接通院内系统」）：
 * - R2 从**本地台账 + 待写队列**读（结论有没有记进病历，本地查得到）；
 * - R4 的「手术医嘱是否已开」由参数给（院内 HIS/手麻 只读视图接入在 M7 适配层）；
 * - R6 从**方案卡签名字段位**读（导出时缺哪一栏一目了然）；
 * - R8 的**院内手术授权目录**由 `--catalog` 给一份院内配置；不给 = 目录未配置 → 不提示不报错。
 */
function cmdRulesHints(argv: string[]): number {
  let casePath = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  let planPath = join(PROJECT_ROOT, 'tests', 'samples', 'plan-sample.json');
  let catalogPath = '';
  let surgeryOrderIssued: boolean | null = null;
  let planConfirmed: boolean | null = null;
  let outPath = join(PROJECT_ROOT, 'reports', 'prompt-rules.json');

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--case' && value) {
      casePath = resolve(value);
      i += 1;
    } else if (flag === '--plan' && value) {
      planPath = resolve(value);
      i += 1;
    } else if (flag === '--catalog' && value) {
      catalogPath = resolve(value);
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    } else if (flag === '--surgery-order-issued' && value) {
      surgeryOrderIssued = value === 'true';
      i += 1;
    } else if (flag === '--plan-confirmed' && value) {
      planConfirmed = value === 'true';
      i += 1;
    }
  }

  if (!existsSync(casePath)) {
    console.error(`台次样例不存在：${casePath}`);
    return 1;
  }

  const bundle = runSlice(casePath, resolveSeriesPath(casePath));
  const rawPlan = existsSync(planPath) ? readJson(planPath) : {};
  const plan = normalizePlanPayload(rawPlan);
  const hard = assertWritable({
    raw_payload: rawPlan,
    plan,
    case_context: {
      case_id: bundle.caseRecord.case_id,
      encounter_no: bundle.caseRecord.encounter_no,
      patient_id: bundle.caseRecord.patient_id,
      surgeon_code: bundle.caseRecord.surgeon_code,
    },
    recorded_surgeon: plan.confirmed_by ?? null,
  });

  // R2：结论有没有记进病历（本地台账 + 待写队列）。
  const dbPath = process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
  mkdirSync(dirname(dbPath), { recursive: true });
  const consultStore = new ConsultNoteStore({ path: dbPath });
  const note = consultStore.findConsultNote(bundle.caseRecord.case_id, plan.plan_version);
  const queued = consultStore.getQueue(`consult/${bundle.caseRecord.case_id}/${plan.plan_version}`);
  consultStore.close();

  // R6：方案卡上的三方签名字段位。
  const card = buildPlanCard({
    caseRecord: bundle.caseRecord,
    entries: bundle.entries,
    planVersion: plan.plan_version,
  });

  // R8：院内手术授权目录（不给 = 未配置 → 不提示不报错）。
  const catalog = catalogPath && existsSync(catalogPath) ? readJson(catalogPath) : null;

  const promptInput: PromptEvaluationInput = {
    consult_note: {
      attempted: note !== undefined || queued !== undefined,
      succeeded: note !== undefined,
      consult_note_id: note?.consult_note_id ?? null,
      recorded: note !== undefined,
      queue_state: queued?.queue_state ?? null,
      queue_key: queued?.queue_id ?? null,
    },
    surgery_order: {
      surgery_order_issued: surgeryOrderIssued,
      plan_confirmed: planConfirmed ?? plan.status === 'written_back',
    },
    signatures: { roles: card.signature_slots.map((slot) => slot.role) },
    authorization_catalog: catalog
      ? {
          configured: true,
          levels: (catalog.levels ?? {}) as Record<string, string>,
        }
      : { configured: false, levels: null },
    operation_level: bundle.caseRecord.operation_level,
  };

  const prompts = evaluatePromptRules(promptInput);
  const dispatch = dispatchRuleFindings(hard, prompts);

  const report = {
    generated_at: new Date().toISOString(),
    case_id: bundle.caseRecord.case_id,
    plan_version: plan.plan_version,
    sources: {
      consult_note: '本地台账 + 待写队列',
      surgery_order: '命令行参数（院内 HIS/手麻只读视图接入在 M7 适配层）',
      signatures: '方案卡三方签名字段位',
      authorization_catalog: catalogPath ? catalogPath : '未配置（不提示、不报错）',
    },
    hard_reject: {
      writable: hard.writable,
      message: hard.message,
      findings: hard.findings.map((finding) => ({
        rule_id: finding.rule_id,
        title: finding.title,
        verdict: finding.verdict,
        detail: finding.detail,
        basis: finding.basis.map((pointer) => pointer.pointer),
      })),
    },
    prompts: {
      rule_ids: [...PROMPT_RULE_IDS],
      notes: PROMPT_RULE_NOTES,
      message: prompts.message,
      action: prompts.action,
      findings: prompts.findings.map((finding) => ({
        rule_id: finding.rule_id,
        title: finding.title,
        verdict: finding.verdict,
        tone: finding.tone,
        detail: finding.detail,
        clause_text: finding.clause_text,
        basis: finding.basis.map((pointer) => pointer.pointer),
        missing_fields: finding.missing_fields,
        action: finding.action,
        state: finding.state,
        queue_state: finding.queue_state,
      })),
    },
    dispatch: {
      tone: dispatch.tone,
      message: dispatch.message,
      rejections: dispatch.rejections,
      prompt_items: dispatch.prompts,
      passed: dispatch.passed,
      muted: dispatch.muted,
    },
    scope_note:
      '硬拒判只挡写回（红底）；提示组一条都不阻断（黄底），提示不阻断方案确认、排台与开台。',
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('术前影像测量方案系统 · 条款提示组（R2 / R4 / R6 / R8）');
  console.log(`  台次：${bundle.caseRecord.case_id} · 第 ${plan.plan_version} 版`);
  for (const finding of prompts.findings) {
    const mark =
      finding.verdict === 'satisfied' ? '通过' : finding.verdict === 'prompted' ? '提示' : '不适用';
    console.log(`  · ${finding.rule_id} ${finding.title}：${mark} —— ${finding.detail}`);
  }
  console.log(`  红底（拒判）：${dispatch.rejections.length} 条`);
  console.log(`  黄底（提示）：${dispatch.prompts.length} 条`);
  console.log(`  灰底（不适用）：${dispatch.muted.length} 条`);
  console.log(`  结论：${dispatch.message}`);
  console.log('  本次只判定，未向排台系统与院内病历接口发出任何请求。');
  console.log(`  产物：${outPath}`);
  return 0;
}

/**
 * 术前讨论结论回写（R2 的真实路径）：出站 → 回执契约校验 → 落台账 / 进待写队列。
 *
 * 失败**不阻断方案确认**：结论进待写队列，界面标「待写」。
 */
async function cmdConsultNote(argv: string[]): Promise<number> {
  let casePath = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
  let conclusion =
    '左股骨颈骨折，拟行闭合复位内固定术；术前讨论一致同意，术者已确认本版方案。';
  let planVersion = 1;
  let dryRun = false;
  let outPath = join(PROJECT_ROOT, 'reports', 'consult-note.json');

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--case' && value) {
      casePath = resolve(value);
      i += 1;
    } else if (flag === '--conclusion' && value) {
      conclusion = value;
      i += 1;
    } else if (flag === '--plan-version' && value) {
      planVersion = Number.parseInt(value, 10);
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    } else if (flag === '--dry-run') {
      dryRun = true;
    }
  }

  if (!existsSync(casePath)) {
    console.error(`台次样例不存在：${casePath}`);
    return 1;
  }

  const bundle = runSlice(casePath, resolveSeriesPath(casePath));
  const payload = {
    case_id: bundle.caseRecord.case_id,
    encounter_no: bundle.caseRecord.encounter_no,
    plan_version: planVersion,
    body_part: bundle.caseRecord.body_part,
    operation_level: bundle.caseRecord.operation_level,
    surgeon_code: bundle.caseRecord.surgeon_code,
    conclusion,
    entries: bundle.entries,
  };
  const body = buildConsultNoteBody(payload);

  const report: Record<string, unknown> = {
    generated_at: new Date().toISOString(),
    mode: dryRun ? 'dry_run' : 'live',
    case_id: body.case_id,
    plan_version: body.plan_version,
    idempotency_key: body.idempotency_key,
    request: {
      method: 'POST',
      path: '/api/v1/consult-notes',
      body_fields: Object.keys(body),
      entry_count: body.entries.length,
    },
  };

  if (dryRun) {
    report.result = null;
    report.note = '干跑：只装配请求体，未发出请求（地址与令牌只从环境变量读）。';
  } else {
    const dbPath =
      process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
    mkdirSync(dirname(dbPath), { recursive: true });
    const store = new ConsultNoteStore({ path: dbPath });
    const client = new ConsultNoteClient();
    try {
      const result = await writeConsultNote({
        payload,
        client,
        store,
        actor: bundle.caseRecord.surgeon_code,
      });
      report.result = {
        recorded: result.recorded,
        consult_note_id: result.consult_note_id,
        http_status: result.http_status,
        duplicate: result.duplicate,
        queued: result.queued,
        queue_state: result.queue_state,
        failure_reason: result.failure_reason,
        blocks_confirmation: result.blocks_confirmation,
      };
      report.r2_view = result.r2_view;
      const r2 = evaluatePromptRules({ consult_note: result.r2_view }).findings.find(
        (item) => item.rule_id === 'R2',
      );
      report.r2 = {
        verdict: r2?.verdict ?? null,
        detail: r2?.detail ?? null,
        basis: (r2?.basis ?? []).map((pointer) => pointer.pointer),
      };
    } finally {
      store.close();
    }
  }

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('术前影像测量方案系统 · 术前讨论结论回写（记入病历）');
  console.log(`  台次：${body.case_id} · 第 ${body.plan_version} 版`);
  console.log(`  幂等键：${body.idempotency_key}`);
  console.log(`  结论条目：${body.entries.length} 条（每条带序列 UID 与层号）`);
  const result = report.result as Record<string, unknown> | null;
  if (result) {
    console.log(
      `  结果：${result.recorded ? '已记入病历' : '未记入（待写）'} · ` +
        `consult_note_id=${String(result.consult_note_id ?? '（无）')} · ` +
        `队列状态=${String(result.queue_state ?? '（无）')}`,
    );
    if (result.failure_reason) {
      console.log(`  原因：${String(result.failure_reason)}`);
    }
    console.log('  结论待写不阻断方案确认、排台与开台。');
  } else {
    console.log('  干跑：未发出请求（地址与令牌只从环境变量读）。');
  }
  console.log(`  产物：${outPath}`);
  return 0;
}

/**
 * 写回回执分类口径表：把每个响应码分到「界面徽标 + 队列去向 + 方案状态」并落盘。
 *
 * 这一步是排班与器械岗之间那份「方案到底挂没挂回台次」的判据表：
 * 分类错了，界面就会显示已写回而排台上没有这份方案。
 */
async function cmdWritebackReceipts(argv: string[]): Promise<number> {
  let outPath = join(PROJECT_ROOT, 'reports', 'writeback-receipts.json');

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    }
  }

  const table = describeWritebackReceiptTable();

  // 逐类实跑一遍分类器，确认口径表与实际行为一致（表与实现不许两张皮）。
  const samples = [
    { status: 201, bodyText: JSON.stringify({ receipt_code: 'RC-20261124-0073', accepted_at: '2026-11-24T09:11:58+08:00' }), label: '2xx 带回执码' },
    { status: 200, bodyText: JSON.stringify({ accepted_at: '2026-11-24T09:11:58+08:00' }), label: '2xx 无回执码' },
    { status: 409, bodyText: JSON.stringify({ receipt_code: 'RC-20261124-0073' }), label: '409 幂等冲突' },
    { status: 422, bodyText: JSON.stringify({ errors: [{ field: 'entries[0].frame_number', reason: '层号超出序列声明的切片数' }] }), label: '4xx 逐字段驳回' },
    { status: 503, bodyText: JSON.stringify({ message: '排台服务维护中' }), label: '5xx 服务异常' },
  ];
  const classified = samples.map((sample) => {
    const result = classifyWritebackResponse(
      { status: sample.status, bodyText: sample.bodyText, received_at: '2026-11-24T09:12:00+08:00' },
      { case_id: 'TK20261124001', plan_version: 1, idempotency_key: 'plan/TK20261124001/1' },
    );
    const receipt = buildPlanWritebackReceipt(result, { case_id: 'TK20261124001', plan_version: 1 });
    return {
      label: sample.label,
      http_status: result.http_status,
      receipt_class: result.receipt_class,
      badge: result.badge,
      tone: result.tone,
      written_back: result.written_back,
      duplicate: result.duplicate,
      retryable: result.retryable,
      enqueue: result.enqueue,
      next_action: result.next_action,
      plan_status_target: result.plan_status_target,
      error_code: result.error_code,
      receipt_code: receipt?.receipt_code ?? null,
      field_errors: formatFieldErrorsForDisplay(result.field_errors),
      entries_disposition: result.entries_disposition,
      action: result.action,
    };
  });

  // 不变量自查：没写成「已挂回」的分类，一律不得把状态目标指向 written_back。
  const violations = table.classes
    .filter((item) => !item.written_back && item.plan_status_target === 'written_back')
    .map((item) => item.receipt_class);

  const report = {
    generated_at: '2026-11-24T09:12:00+08:00',
    case_id: 'TK20261124001',
    plan_version: 1,
    idempotency_key: 'plan/TK20261124001/1',
    class_count: table.classes.length,
    written_back_classes: table.classes.filter((item) => item.written_back).map((item) => item.receipt_class),
    classes: table.classes,
    triggers: table.triggers,
    classified_samples: classified,
    invariant: {
      rule: '没标已挂回的分类不得把方案状态目标指向 written_back',
      violations,
      passed: violations.length === 0,
    },
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('术前影像测量方案系统 · 写回回执分类');
  console.log(`  分类口径：${report.class_count} 类（${report.written_back_classes.join(' / ')} 视为已挂回）`);
  for (const item of classified) {
    console.log(
      `  HTTP ${String(item.http_status).padEnd(4)} ${item.receipt_class.padEnd(24)} 徽标「${item.badge}」` +
        ` → ${item.next_action} / 状态 ${item.plan_status_target ?? '不推进'}`,
    );
  }
  console.log(`  不变量自查：${report.invariant.passed ? '通过' : '未通过'}`);
  console.log(`  报告：${outPath}`);
  return report.invariant.passed ? 0 : 1;
}

/**
 * 写回重投队列：入队 + 跑一轮投递。
 *
 * 三件事分开看：
 * - `--plan <文件>`：把一版待写回的方案入队（幂等：同键重复入队不新建第二行）；
 * - `--run`：跑一轮——取出到期条目并逐条投递，失败按指数退避排下次；
 * - `--list`：只看队列现状（待投递 / 投递中 / 已挂回 / 死信各几条）。
 *
 * 排台地址与令牌**只从环境变量读**（`OR_SCHEDULING_BASE_URL` / `OR_SCHEDULING_TOKEN`）；
 * 没配就配不上——命令会把条目留在队列里并写明原因，不会假装挂回去了。
 */
async function cmdWritebackQueue(argv: string[]): Promise<number> {
  let planPath = join(PROJECT_ROOT, 'tests', 'samples', 'plan-sample.json');
  let dbPath = resolve(process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'writeback-queue.db'));
  let outPath = join(PROJECT_ROOT, 'reports', 'writeback-queue.json');
  let run = false;
  let listOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--plan' && value) {
      planPath = resolve(value);
      i += 1;
    } else if (flag === '--db' && value) {
      dbPath = resolve(value);
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    } else if (flag === '--run') {
      run = true;
    } else if (flag === '--list') {
      listOnly = true;
    }
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const queueStore = new WritebackQueueStore({ path: dbPath });
  const planStateStore = new PlanStateStore({ path: dbPath });
  const auditStore = new AuditStore({ path: dbPath });
  const client = new WritebackClient();
  // 实时事件（写回回执 / 队列状态 / 方案状态变更）落进同一个库文件的 `events` 表：
  // 常驻服务那个进程靠补拉器把这里的行搬到浏览器——写回队列跑在后台进程里，
  // 术者确认后「已挂回台次」这个状态要能跨进程送到台次板。
  const realtimeStore = new RealtimeEventStore({ path: dbPath });
  const queue = new WritebackQueue({
    store: queueStore,
    client,
    planState: planStateStore,
    onEvent: (event) => {
      realtimeStore.appendEvent({
        event_type: event.event_type,
        case_id: event.case_id,
        plan_version: event.plan_version,
        payload: event.payload,
        occurred_at: new Date().toISOString(),
      });
    },
  });
  let exitCode = 0;

  try {
    const config = queue.queueConfig;
    const report: Record<string, unknown> = {
      generated_at: new Date().toISOString(),
      database: dbPath,
      backoff_policy: {
        base_delay_ms: config.base_delay_ms,
        factor: config.factor,
        max_retries: config.max_retries,
        schedule_ms: [1, 2, 3].map((index) => config.base_delay_ms * config.factor ** (index - 1)),
        note: '第 n 次退避的等待时长 = base_delay_ms × factor^(n-1)；退避用尽后本版进死信，条目保留等人工重放',
      },
    };

    if (!listOnly) {
      const raw = JSON.parse(readFileSync(planPath, 'utf8')) as unknown;
      const normalized = normalizePlanPayload(raw);
      // 方案要先「待确认」才谈得上写回：术者确认过，但还没提交确认的版本不入队。
      planStateStore.ensurePlan(normalized.case_id, normalized.plan_version, {
        actor: normalized.confirmed_by ?? 'system',
      });
      const current = planStateStore.getPlanState(normalized.case_id, normalized.plan_version);
      if (current?.status === 'draft') {
        planStateStore.advancePlanState(normalized.case_id, normalized.plan_version, 'pending_confirm', {
          trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
          role: PLAN_ACTOR_ROLES.SURGEON,
          actor: normalized.confirmed_by ?? 'system',
          case_id: normalized.case_id,
          plan_version: normalized.plan_version,
          note: '术者提交方案待确认',
        });
      }
      if (current?.status === 'written_back') {
        // 重复投递：这一版已经挂回台次。**不报错、不入队、不重发**——
        // 同一份台次数据投递两遍是现场常态（文件投递 + 接口回调同时到），
        // 第二次是「无需处理」，不是「操作失败」。
        report.enqueued = {
          case_id: normalized.case_id,
          plan_version: normalized.plan_version,
          idempotency_key: `plan/${normalized.case_id}/${normalized.plan_version}`,
          first_enqueue: false,
          already_written_back: true,
          entry_count: normalized.entries.length,
          confirmed_by: normalized.confirmed_by,
          queue_state: 'succeeded',
          queue_state_label: '已挂回台次',
          message:
            '这一版方案此前已挂回台次，本次为重复投递：未新建队列行、未再次发出请求（不会产生第二份方案）',
        };
      } else {
        const enqueued = queue.enqueue(raw);
        report.enqueued = {
          case_id: enqueued.record.case_id,
          plan_version: enqueued.record.plan_version,
          idempotency_key: enqueued.idempotency_key,
          first_enqueue: enqueued.first_enqueue,
          entry_count: enqueued.record.entry_count,
          confirmed_by: enqueued.record.confirmed_by,
          queue_state: enqueued.record.queue_state,
          queue_state_label: QUEUE_STATE_LABELS[enqueued.record.queue_state],
        };
      }
    }

    if (run) {
      const round = await queue.processDue();
      report.run = {
        claimed: round.claimed,
        summary: round.summary,
        deliveries: round.deliveries.map((delivery) => ({
          case_id: delivery.case_id,
          plan_version: delivery.plan_version,
          idempotency_key: delivery.idempotency_key,
          queue_state: delivery.queue_state,
          queue_state_label: delivery.queue_state_label,
          receipt_class: delivery.receipt_class,
          badge: delivery.badge,
          tone: delivery.tone,
          written_back: delivery.written_back,
          http_status: delivery.http_status,
          receipt_code: delivery.receipt_code,
          error_code: delivery.error_code,
          attempt_count: delivery.attempt_count,
          retry_count: delivery.retry_count,
          backoff_ms: delivery.backoff_ms,
          next_attempt_at: delivery.next_attempt_at,
          plan_status: delivery.plan_status,
          plan_status_before: delivery.plan_status_before,
          plan_state_error: delivery.plan_state_error,
          message: delivery.message,
          action: delivery.action,
        })),
      };
    }

    const counts = queueStore.countByState();
    report.queue = {
      counts,
      total: queueStore.countAll(),
      items: queueStore.listAll().map((item) => ({
        case_id: item.case_id,
        plan_version: item.plan_version,
        idempotency_key: item.idempotency_key,
        queue_state: item.queue_state,
        queue_state_label: QUEUE_STATE_LABELS[item.queue_state],
        attempt_count: item.attempt_count,
        retry_count: item.retry_count,
        max_retries: item.max_retries,
        next_attempt_at: item.next_attempt_at,
        last_error_code: item.last_error_code,
        last_http_status: item.last_http_status,
        last_receipt_code: item.last_receipt_code,
        entry_count: item.entry_count,
        dead_reason: item.dead_reason,
        plan_state_error: item.plan_state_error,
      })),
    };
    report.audit = auditStore
      .list({ case_id: listOnly ? undefined : (report.enqueued as { case_id: string }).case_id })
      .map((entry) => ({
        created_at: entry.created_at,
        event: entry.event,
        actor: entry.actor,
        receipt_code: entry.receipt_code,
        note: entry.note,
      }));

    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    console.log('术前影像测量方案系统 · 写回重投队列');
    console.log(
      `  退避口径：第 1 次 ${config.base_delay_ms} 毫秒、第 2 次 ${config.base_delay_ms * config.factor} 毫秒、` +
        `第 3 次 ${config.base_delay_ms * config.factor ** 2} 毫秒；最多重试 ${config.max_retries} 次`,
    );
    if (!listOnly) {
      const enqueued = report.enqueued as {
        case_id: string;
        plan_version: number;
        idempotency_key: string;
        first_enqueue: boolean;
        already_written_back?: boolean;
        entry_count: number;
        queue_state: string;
      };
      if (enqueued.already_written_back) {
        console.log(
          `  重复投递：${enqueued.case_id} 第 ${enqueued.plan_version} 版此前已挂回台次 · ` +
            `幂等键 ${enqueued.idempotency_key} · 本次未新建队列行、未再次发出请求`,
        );
      } else {
        console.log(
          `  入队：${enqueued.case_id} 第 ${enqueued.plan_version} 版 · 幂等键 ${enqueued.idempotency_key}` +
            ` · ${enqueued.entry_count} 条条目 · ${enqueued.first_enqueue ? '首次入队' : '此前已入队（未新建）'}`,
        );
      }
    }
    if (run) {
      const round = report.run as { claimed: number; summary: Record<string, number> };
      console.log(`  本轮投递：取出 ${round.claimed} 条`);
      console.log(
        `  队列现状：待投递 ${round.summary.pending} · 投递中 ${round.summary.retrying} · ` +
          `已挂回 ${round.summary.succeeded} · 死信 ${round.summary.dead}`,
      );
    }
    console.log(`  报告：${outPath}`);
  } catch (error) {
    const code =
      error instanceof WritebackQueueError
        ? error.code
        : error instanceof PlanStateError
          ? error.code
          : 'WRITEBACK_QUEUE_ERROR';
    console.error(`  拒绝：${code}：${error instanceof Error ? error.message : String(error)}`);
    exitCode = 1;
  } finally {
    queueStore.close();
    planStateStore.close();
    auditStore.close();
  }

  return exitCode;
}

/**
 * 写回死信与人工重放：超次没写回去的条目，留在死信里等人接手。
 *
 * 四件事分开看：
 * - `--list`：只看死信（不带 `--case` 则看全部死信）；
 * - `--case <台次号>`：按台次重放该台次的死信条目；
 * - `--actor <工号>`：谁重放（审计要回答「谁在何时重放」，必填）；
 * - `--patient-id <患者标识>`：第二种身份查对方式（R5 要求，必填）。
 *
 * 重放仍带同一把幂等键 `plan/{case_id}/{plan_version}`，不会产生第二份方案；
 * 重放前按 R1 / R3 / R5 / R7 复检，不合规的内容**不发出请求**，条目一条不丢。
 * 排台地址与令牌只从环境变量读（`OR_SCHEDULING_BASE_URL` / `OR_SCHEDULING_TOKEN`）。
 */
async function cmdReplayWriteback(argv: string[]): Promise<number> {
  let caseId = '';
  let planVersion: number | undefined;
  let actor = '';
  let patientId = '';
  let surgeonCode = '';
  let dbPath = resolve(process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'writeback-queue.db'));
  let outPath = join(PROJECT_ROOT, 'reports', 'writeback-replay.json');
  let listOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--case' && value) {
      caseId = value.trim();
      i += 1;
    } else if (flag === '--version' && value) {
      const parsed = Number.parseInt(value, 10);
      planVersion = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
      i += 1;
    } else if (flag === '--actor' && value) {
      actor = value.trim();
      i += 1;
    } else if (flag === '--patient-id' && value) {
      patientId = value.trim();
      i += 1;
    } else if (flag === '--surgeon' && value) {
      surgeonCode = value.trim();
      i += 1;
    } else if (flag === '--db' && value) {
      dbPath = resolve(value);
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    } else if (flag === '--list') {
      listOnly = true;
    }
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const queueStore = new WritebackQueueStore({ path: dbPath });
  const planStateStore = new PlanStateStore({ path: dbPath });
  const client = new WritebackClient();
  const service = new WritebackReplayService({ store: queueStore, client, planState: planStateStore });
  let exitCode = 0;

  try {
    const deadLetters = service.listDeadLetters(caseId === '' ? {} : { case_id: caseId });
    const report: Record<string, unknown> = {
      generated_at: new Date().toISOString(),
      database: dbPath,
      case_id: caseId === '' ? null : caseId,
      dead_letter_count: deadLetters.length,
      dead_letters: deadLetters.map((item) => ({
        case_id: item.case_id,
        plan_version: item.plan_version,
        idempotency_key: item.idempotency_key,
        entry_count: item.entry_count,
        last_error_code: item.last_error_code,
        last_http_status: item.last_http_status,
        retry_count: item.retry_count,
        max_retries: item.max_retries,
        attempt_count: item.attempt_count,
        dead_at: item.dead_at,
        dead_reason: item.dead_reason,
        confirmed_by: item.confirmed_by,
        entries_disposition: item.entries_disposition,
        action: item.action,
      })),
    };

    console.log('术前影像测量方案系统 · 写回死信与人工重放');
    if (deadLetters.length === 0) {
      console.log('  死信：没有超次未写回的条目（要么还没超次，要么已经重放成功）');
    } else {
      console.log(`  死信：${caseId === '' ? '全部台次' : `台次 ${caseId}`} 共 ${deadLetters.length} 条`);
      for (const item of deadLetters) {
        console.log(
          `    · 第 ${item.plan_version} 版 · 最后错误 ${item.last_error_code ?? '未知'}` +
            `（HTTP ${item.last_http_status ?? 0}）· 已重试 ${item.retry_count} 次 · ` +
            `进死信 ${item.dead_at ?? '时间未记录'} · 条目 ${item.entry_count} 条未丢`,
        );
      }
    }

    if (listOnly) {
      report.mode = 'list';
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      console.log(`  报告：${outPath}`);
      return 0;
    }

    if (caseId === '') {
      console.error('  拒绝：重放必须带台次号（--case <台次号>）');
      console.error('  只想看死信的话，用 --list。');
      return 2;
    }
    if (actor === '') {
      console.error('  拒绝：人工重放必须带操作人工号（--actor <工号>）：审计要回答「谁在何时重放了这一版」');
      return 2;
    }

    const outcome = await service.replayCase(caseId, {
      actor,
      plan_version: planVersion,
      case_context: {
        case_id: caseId,
        patient_id: patientId === '' ? null : patientId,
        surgeon_code: surgeonCode === '' ? null : surgeonCode,
      },
    });

    report.mode = 'replay';
    report.actor = actor;
    report.patient_id_provided = patientId !== '';
    report.results = outcome.results.map((result) => ({
      case_id: result.case_id,
      plan_version: result.plan_version,
      idempotency_key: result.idempotency_key,
      outcome: result.outcome,
      written_back: result.written_back,
      queue_state: result.queue_state,
      queue_state_label: result.queue_state_label,
      receipt_code: result.receipt_code,
      http_status: result.http_status,
      error_code: result.error_code,
      previous_error_code: result.previous_error_code,
      plan_status: result.plan_status,
      plan_status_before: result.plan_status_before,
      reason: result.reason,
      message: result.message,
      action: result.action,
      entries_disposition: result.entries_disposition,
      precheck: {
        passed: result.precheck.passed,
        missing: result.precheck.missing,
        findings: result.precheck.findings.map((finding) => ({
          rule_id: finding.rule_id,
          title: finding.title,
          verdict: finding.verdict,
          detail: finding.detail,
          pointer: finding.basis.map((pointer) => pointer.pointer),
        })),
      },
    }));

    for (const result of outcome.results) {
      console.log(`  复检：${result.precheck.passed ? '四条全过' : '未通过'}`);
      for (const finding of result.precheck.findings) {
        console.log(
          `    ${finding.rule_id} ${finding.verdict === 'satisfied' ? '通过' : '拒判'} · ${finding.detail}`,
        );
      }
      console.log(`  重放：第 ${result.plan_version} 版 → ${result.message}`);
      if (result.receipt_code) {
        console.log(`  回执：${result.receipt_code} · HTTP ${result.http_status}`);
      }
      console.log(`  方案状态：${result.plan_status_before ?? '（未登记）'} → ${result.plan_status ?? '（未推进）'}`);
      console.log(`  条目去向：${result.entries_disposition}`);
      console.log(`  建议动作：${result.action}`);
      if (!result.written_back) {
        exitCode = 1;
      }
    }

    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`  报告：${outPath}`);
  } catch (error) {
    const code =
      error instanceof WritebackReplayError
        ? error.code
        : error instanceof WritebackQueueError
          ? error.code
          : error instanceof PlanStateError
            ? error.code
            : 'REPLAY_ERROR';
    console.error(`  拒绝：${code}：${error instanceof Error ? error.message : String(error)}`);
    exitCode = 1;
  } finally {
    queueStore.close();
    planStateStore.close();
  }

  return exitCode;
}

/**
 * 规则矩阵（spec.md §5.4）。
 *
 * 这条命令回答质控的两个问题：
 * 1. **有哪些规则、各自按哪条条款判、判据代码落在哪**（摊开成一张表，不翻代码）；
 * 2. **这些规则在真台上各被触发过多少次、错过多少回**（命中数 / 误判数）。
 *
 * 两个数的口径写死在产物里：
 * - 命中数取**本轮金标准对拍**的判定结果（`tests/gold/`），压力集不计入；
 * - 误判数取**实测误判**（名义基线），受控回归探针的翻转数另列（`probe_flipped`），
 *   两者混在一起会把「人造回归」说成「现场判错」。
 *
 * 判据版本号（`rv-0001`）随产物一起落盘：这张矩阵对应的是哪一版判据，一目了然。
 */
function cmdRuleMatrix(argv: string[]): number {
  let csvPath = join(PROJECT_ROOT, 'reports', 'rule-matrix.csv');
  let reportPath = join(PROJECT_ROOT, 'reports', 'rule-matrix.json');
  let registryPath = '';
  let withProbes = false;

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--out' && value) {
      csvPath = resolve(value);
      i += 1;
    } else if (flag === '--report' && value) {
      reportPath = resolve(value);
      i += 1;
    } else if (flag === '--registry' && value) {
      registryPath = resolve(value);
      i += 1;
    } else if (flag === '--with-probes') {
      withProbes = true;
    }
  }

  const fixtures = loadGoldFixtures(join(PROJECT_ROOT, 'tests', 'gold'));
  const matrix = evaluateGoldSet(fixtures);

  // 命中数：逐条判定里该规则被触发的次数（信号上的 rule_id，含提示与降级类）。
  const hitCounts: Record<string, number> = {};
  for (const evaluation of matrix.evaluations) {
    for (const signal of evaluation.signals) {
      if (!signal.rule_id) continue;
      hitCounts[signal.rule_id] = (hitCounts[signal.rule_id] ?? 0) + 1;
    }
  }

  // 误判数：实测误判按规则归因（名义基线；探针不计）。
  const attribution = buildAttributionReport({ matrix, fixtures });
  const falsePositiveCounts: Record<string, number> = {};
  for (const item of attribution.per_rule) {
    falsePositiveCounts[item.rule_id] = item.mismatch_count;
  }

  const rows: RuleMatrixRow[] = buildRuleMatrix({ hit_counts: hitCounts, false_positive_counts: falsePositiveCounts });
  const orphanCheck = assertNoOrphanRows(rows);

  const version = currentRuleSetVersion(registryPath ? { registry_path: registryPath } : {});

  // 受控回归探针的翻转数（脆弱度）：只作参考，不进「误判数」列。
  const probeFlipped: Record<string, number> = {};
  if (withProbes) {
    for (const probe of runAllProbes(fixtures)) {
      probeFlipped[probe.rule_id] = (probeFlipped[probe.rule_id] ?? 0) + probe.flipped;
    }
  }

  mkdirSync(dirname(csvPath), { recursive: true });
  writeFileSync(csvPath, toRuleMatrixCsv(rows), 'utf8');
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(
    reportPath,
    `${JSON.stringify(
      {
        report: 'rule-matrix',
        generated_at: toHospitalTime(new Date()),
        rule_set_version: version.label,
        rule_set: {
          version: version.version,
          label: version.label,
          digest: version.digest,
          basis_digest: version.basis_digest,
          rule_digest: version.rule_digest,
          criterion_digest: version.criterion_digest,
          created_at: version.created_at,
          rule_ids: version.rule_ids,
        },
        columns: RULE_MATRIX_CSV_COLUMNS,
        rows: rows.map((row) => ({ ...row, criterion_location: ruleCriterionLocation(row.rule_id) })),
        orphan_check: orphanCheck,
        totals: {
          rules: rows.length,
          hits: rows.reduce((sum, row) => sum + row.hit_count, 0),
          false_positives: rows.reduce((sum, row) => sum + row.false_positive_count, 0),
          not_implemented: rows.filter((row) => row.status === '判据未落地').length,
        },
        gold_baseline: {
          total: matrix.total,
          precision: matrix.precision,
          recall: matrix.recall,
          rejection_rate: matrix.rejection_rate,
          matched_count: matrix.matched_count,
          verdict: verdictLabel(matrix.thresholds_met ? 'pass' : 'reject'),
        },
        hit_count_source:
          `本轮金标准对拍（tests/gold/，${matrix.total} 例）的判定结果；压力集不计入`,
        false_positive_source:
          '本轮金标准对拍的**实测误判**（名义基线）按规则归因；受控回归探针的翻转数不进本列',
        probe_flipped: withProbes ? probeFlipped : null,
        probe_note: withProbes
          ? 'probe_flipped = 受控回归探针测出的「该规则一旦漂移会翻转多少条」，属人造回归，不等于现场判错'
          : '本次未跑受控回归探针（--with-probes 可跑）；脆弱度数据见 reports/gold-attribution.json',
        registry_path: ruleSetRegistryPath(registryPath || undefined),
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  console.log('术前影像测量方案系统 · 规则矩阵');
  console.log(`  判据版本：${version.label}（登记于 ${version.created_at}，指纹 ${version.digest.slice(0, 12)}…）`);
  console.log(`  规则条数：${rows.length}（孤儿行 ${orphanCheck.orphans.length} 条）`);
  console.log(`  命中合计：${rows.reduce((sum, row) => sum + row.hit_count, 0)} 次（口径：金标准 ${matrix.total} 例对拍）`);
  console.log(`  误判合计：${rows.reduce((sum, row) => sum + row.false_positive_count, 0)} 条（口径：实测误判，探针不计）`);
  const notImplemented = rows.filter((row) => row.status === '判据未落地');
  console.log(
    `  判据未落地：${notImplemented.length === 0 ? '无' : notImplemented.map((row) => row.rule_id).join('、')}`,
  );
  console.log(`  产物：${csvPath}`);
  console.log(`        ${reportPath}`);
  return 0;
}

/**
 * 判据版本回看（spec.md §5.4）。
 *
 * 给定台次与方案版本，还原「这一版当时是按哪版规则判的」：
 * 版本链那一行记着判据版本号，判据版本登记表记着那一版的判据集合快照。
 *
 * **查不到就说查不到**——不拿当前判据凑数。拿当前判据冒充当时的判据，
 * 正是这条命令要防的事。
 */
function cmdRuleRecall(argv: string[]): number {
  let caseId = '';
  let planVersion = 0;
  let dbPath = '';
  let registryPath = '';
  let outPath = join(PROJECT_ROOT, 'reports', 'rule-recall.json');

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--case' && value) {
      caseId = value.trim();
      i += 1;
    } else if (flag === '--plan-version' && value) {
      planVersion = Number(value);
      i += 1;
    } else if (flag === '--db' && value) {
      dbPath = resolve(value);
      i += 1;
    } else if (flag === '--registry' && value) {
      registryPath = resolve(value);
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    }
  }

  if (caseId === '') {
    console.error('用法：node server/src/cli.ts rule-recall --case <台次号> --plan-version <n>');
    return 2;
  }

  const result = recallRuleSetForPlanVersion({
    case_id: caseId,
    plan_version: planVersion,
    ...(dbPath ? { db_path: dbPath } : {}),
    ...(registryPath ? { registry_path: registryPath } : {}),
  });

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');

  console.log('术前影像测量方案系统 · 判据版本回看');
  console.log(`  台次：${caseId} · 第 ${planVersion} 版 · 本版条目 ${result.entry_count} 条`);
  if (!result.found) {
    console.log(`  结论：查不到——${result.reason}`);
    console.log(`  产物：${outPath}`);
    return 1;
  }
  const version = result.version;
  console.log(`  判据版本：${version?.label ?? '（无）'}（登记于 ${version?.created_at ?? '—'}）`);
  console.log(`  指纹：${version?.digest.slice(0, 12) ?? '—'}…`);
  console.log('  当时的判据集合：');
  for (const row of version?.snapshot.rows ?? []) {
    console.log(`    · ${row.rule_id} ${row.title}｜${row.basis_clause}｜${row.status}`);
  }
  console.log(`  产物：${outPath}`);
  return 0;
}

/**
 * 台次取数：别名表与统一归一化管线的自检命令。
 *
 * 干三件事：
 * 1. 同一批台次事实分别用**中文列名**与**英文列名**读进来，逐字段比对是否相等；
 * 2. 缺关键列的来源跑一遍，确认**整批拒收**并回报文件名与缺失列名；
 * 3. 把别名表、归一结果与两条契约的实测口径落盘（reports/case-adapter.json）。
 */
function cmdCaseAdapter(argv: string[]): number {
  let cnPath = join(PROJECT_ROOT, 'tests', 'samples', 'case-rows-cn.json');
  let enPath = join(PROJECT_ROOT, 'tests', 'samples', 'case-rows-en.json');
  let rejectPath = join(PROJECT_ROOT, 'tests', 'samples', 'case-rows-missing-critical.json');
  let outPath = join(PROJECT_ROOT, 'reports', 'case-adapter.json');

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--cn' && value) {
      cnPath = resolve(value);
      i += 1;
    } else if (flag === '--en' && value) {
      enPath = resolve(value);
      i += 1;
    } else if (flag === '--reject' && value) {
      rejectPath = resolve(value);
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    }
  }

  const loadRows = (path: string): unknown[] => {
    const parsed = readJson(path) as unknown as { rows?: unknown };
    if (!Array.isArray(parsed.rows)) {
      throw new Error(`${path} 里没有 rows 数组。`);
    }
    return parsed.rows;
  };

  let cn;
  let en;
  try {
    cn = normalizeCaseRows(loadRows(cnPath), { sourceName: basename(cnPath) });
    en = normalizeCaseRows(loadRows(enPath), { sourceName: basename(enPath) });
  } catch (error) {
    console.error(`台次样例读不出来：${String(error)}`);
    return 1;
  }

  // 逐字段比对两种列名写法的归一结果。
  const compareFields = [
    'case_id',
    'encounter_no',
    'patient_id',
    'dept_code',
    'operation_level',
    'body_part',
    'scheduled_at',
    'surgeon_code',
    'surgeon_name',
    'status',
  ] as const;
  const differences: Array<{ row: number; field: string; cn: string; en: string }> = [];
  cn.cases.forEach((record, index) => {
    const other = en.cases[index];
    if (!other) {
      differences.push({ row: index + 1, field: '(整行)', cn: record.case_id, en: '(缺行)' });
      return;
    }
    for (const field of compareFields) {
      if (record[field] !== other[field]) {
        differences.push({ row: index + 1, field, cn: String(record[field]), en: String(other[field]) });
      }
    }
  });

  // 缺关键列 → 整批拒收。
  let rejection: Record<string, unknown> = { rejected: false };
  try {
    normalizeCaseRows(loadRows(rejectPath), { sourceName: basename(rejectPath) });
    rejection = { rejected: false, message: '预期整批拒收，但这一批被正常读进来了。' };
  } catch (error) {
    if (error instanceof CaseBatchRejectedError) {
      rejection = {
        rejected: true,
        code: error.code,
        source_name: error.sourceName,
        missing_columns: error.missing_columns,
        message: error.message,
      };
    } else {
      rejection = { rejected: false, message: `抛的不是整批拒收错误：${String(error)}` };
    }
  }

  const report = {
    generated_at: new Date().toISOString(),
    scope: '取数适配层 · 别名表与统一归一化管线（三个具体适配器共用）',
    alias_table: describeCaseAliasTable(),
    field_policy: {
      critical: CASE_CRITICAL_FIELDS,
      required: CASE_REQUIRED_FIELDS,
      optional: CASE_OPTIONAL_FIELDS,
    },
    normalized: {
      source_columns: cn.source_columns,
      missing_columns: cn.missing_columns,
      cases: cn.cases,
      degraded: cn.degraded,
    },
    conformance: {
      cn_source: basename(cnPath),
      en_source: basename(enPath),
      compared_fields: [...compareFields],
      cases_compared: cn.cases.length,
      equal: differences.length === 0 && cn.cases.length === en.cases.length,
      differences,
      degraded_equal:
        JSON.stringify(cn.degraded.map((row) => [row.row_number, row.code, row.reason])) ===
        JSON.stringify(en.degraded.map((row) => [row.row_number, row.code, row.reason])),
    },
    batch_rejection: rejection,
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('术前影像测量方案系统 · 台次取数归一');
  console.log(`  中文列名来源：${basename(cnPath)}（${cn.source_columns.length} 列）`);
  console.log(`  英文列名来源：${basename(enPath)}`);
  console.log(
    `  归一结果：台次 ${cn.cases.length} 条 · 降级 ${cn.degraded.length} 行（${cn.degraded
      .map((row) => `第 ${row.row_number} 行 ${row.code}`)
      .join(' / ') || '无'}）`,
  );
  console.log(
    `  两种列名写法逐字段比对：${report.conformance.equal ? '一致' : `不一致（${differences.length} 处）`}`,
  );
  console.log(
    `  缺关键列来源：${rejection.rejected ? `整批拒收（缺 ${(rejection.missing_columns as string[]).join('、')}）` : '未触发拒收'}`,
  );
  console.log(`  产物：${outPath}`);

  if (!report.conformance.equal || !rejection.rejected) {
    console.error('  自检未通过：两种列名写法的归一结果必须逐字段相等，且缺关键列必须整批拒收。');
    return 1;
  }
  return 0;
}

/**
 * 台次取数第 2 段：院内 HIS / 手麻只读视图适配器的自检命令。
 *
 * 走真实 MySQL / MariaDB 协议：连接信息**只从环境变量读**（`HIS_DB_*`），
 * 不接受命令行传口令——口令进 argv 就进了 shell 历史与进程列表。
 *
 * 干三件事：
 * 1. 探视图结构（只取列名），回报哪些维度认得出、哪些认不出；
 * 2. 按时间窗取台次，走同一条归一化管线，落 `CaseRecord`；
 * 3. 把诊断与结果落盘（reports/sql-adapter.json），受限时回报错误码与建议动作。
 *
 * 退出码：读到了台次 → 0；来源受限（连不上 / 权限不足 / 视图改名 / 未配置）→ 1。
 */
async function cmdSqlAdapter(argv: string[]): Promise<number> {
  let date = '';
  let outPath = join(PROJECT_ROOT, 'reports', 'sql-adapter.json');

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--date' && value) {
      date = value;
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    }
  }

  const day = /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? date
    : new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const range = {
    from: `${day}T00:00:00+08:00`,
    to: `${day}T23:59:59+08:00`,
  };

  const adapter = new HisSqlViewAdapter();
  const result = await adapter.fetchCases(range);
  const diagnostics = (result as { diagnostics?: HisSqlDiagnostics }).diagnostics ?? null;

  const report = {
    generated_at: new Date().toISOString(),
    scope: '取数适配层 · 只读 SQL 视图（HIS / 手麻 v_or_case）',
    range,
    source: result.source,
    source_label: result.source_label,
    source_restricted: result.source_restricted === true,
    restriction: result.restriction ?? null,
    diagnostics,
    cases: result.cases,
    degraded: result.degraded,
    missing_columns: result.missing_columns,
    source_columns: result.source_columns,
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('术前影像测量方案系统 · 院内只读视图取数');
  console.log(`  排台日：${day}`);
  if (result.source_restricted) {
    const restriction = result.restriction;
    console.log(`  来源受限：${restriction?.code ?? '未知'}｜${restriction?.badge ?? '—'}`);
    console.log(`  说明：${restriction?.message ?? '—'}`);
    console.log(`  建议：${restriction?.action ?? '—'}`);
    console.log(
      `  改走来源：${restriction?.fallback_source === 'scheduling_api' ? '排台正式接口' : '（无可退来源）'}`,
    );
    if (restriction?.original_error_code !== null && restriction?.original_error_code !== undefined) {
      console.log(`  原始驱动错误码：${restriction.original_error_code}`);
    }
    console.log(`  产物：${outPath}`);
    return 1;
  }

  console.log(`  视图：${diagnostics?.view ?? '—'}（${diagnostics?.view_columns.length ?? 0} 列）`);
  console.log(
    `  取到台次：${result.cases.length} 条 · 降级 ${result.degraded.length} 行` +
      `（过滤方式：${diagnostics?.filter_mode ?? '—'}，字符集 ${diagnostics?.charset ?? '—'}）`,
  );
  if (diagnostics && diagnostics.unknown_dimensions.length > 0) {
    console.log(
      `  视图缺列（该维度记为未知，不猜值）：${diagnostics.unknown_dimensions.join('、')}`,
    );
  }
  for (const row of result.degraded) {
    console.log(`  降级：第 ${row.row_number} 行 ${row.code}｜${row.reason}`);
  }
  console.log(`  产物：${outPath}`);
  return 0;
}

/**
 * 台次取数第 3 段：排台每日导出（xlsx 文件投递）适配器的自检命令。
 *
 * 走真实投递目录：目录、院区、工作表都只从环境变量读
 * （`SCHEDULING_FILE_DIR` / `SCHEDULING_FILE_CAMPUS` / `SCHEDULING_FILE_SHEET`）。
 *
 * 干三件事：
 * 1. 读当天的投递文件（文件名按「前缀_日期_院区」约定）；
 * 2. 走同一条归一化管线，落 `CaseRecord`，并把合并单元格 / 隐藏行 / 脏行 / 编码判定写进报告；
 * 3. 把结果落盘（`reports/file-adapter.json`），受限时回报错误码与建议动作。
 *
 * 退出码：读到了台次 → 0；来源受限（目录没配 / 当天没投递 / 文件读不出 / 编码认不出 /
 * 缺关键列 / 表头认不出）→ 1。
 */
async function cmdFileAdapter(argv: string[]): Promise<number> {
  let date = '';
  let outPath = join(PROJECT_ROOT, 'reports', 'file-adapter.json');

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--date' && value) {
      date = value;
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    }
  }

  const day = /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? date
    : new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const range = {
    from: `${day}T00:00:00+08:00`,
    to: `${day}T23:59:59+08:00`,
  };

  const adapter = new SchedulingFileAdapter({
    defaultDir: join(PROJECT_ROOT, 'data', 'scheduling-inbox'),
  });
  const result = await adapter.fetchCases(range);
  const diagnostics = (result as { diagnostics?: SchedulingFileDiagnostics }).diagnostics ?? null;

  const report = {
    generated_at: new Date().toISOString(),
    scope: '取数适配层 · 文件投递（排台每日导出 xlsx）',
    range,
    source: result.source,
    source_label: result.source_label,
    source_restricted: result.source_restricted === true,
    restriction: result.restriction ?? null,
    diagnostics,
    cases: result.cases,
    degraded: result.degraded,
    missing_columns: result.missing_columns,
    source_columns: result.source_columns,
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('术前影像测量方案系统 · 排台投递文件取数');
  console.log(`  排台日：${day}`);
  console.log(`  投递目录：${diagnostics?.dir ?? '（未配置）'}`);

  if (result.source_restricted) {
    const restriction = result.restriction;
    console.log(`  来源受限：${restriction?.code ?? '未知'}｜${restriction?.badge ?? '—'}`);
    console.log(`  说明：${restriction?.message ?? '—'}`);
    console.log(`  建议：${restriction?.action ?? '—'}`);
    console.log(
      `  改走来源：${restriction?.fallback_source === 'scheduling_api' ? '排台正式接口' : '（无可退来源）'}`,
    );
    if (restriction?.detail) console.log(`  详情：${restriction.detail}`);
    console.log(`  产物：${outPath}`);
    return 1;
  }

  console.log(
    `  读到台次：${result.cases.length} 条 · 降级 ${result.degraded.length} 行` +
      `（命中文件 ${diagnostics?.matched_files.length ?? 0} 个）`,
  );
  for (const file of diagnostics?.files ?? []) {
    if (file.rejected) {
      console.log(`  拒收：${file.file_name}｜${file.rejection_code}｜${file.rejection_message}`);
      continue;
    }
    console.log(
      `  文件：${file.file_name}｜表「${file.sheet_name}」表头第 ${file.header_row_number} 行` +
        `｜字符集 ${file.charset}｜台次 ${file.case_count} 条`,
    );
    console.log(
      `    合并区域 ${file.stats.merged_ranges} · 隐藏行 ${file.stats.hidden_rows} · ` +
        `空行 ${file.stats.empty_rows} · 合计行 ${file.stats.total_rows} · 页脚行 ${file.stats.footer_rows} · ` +
        `台次号继承 ${file.stats.inherited_case_id_rows}`,
    );
  }
  for (const row of result.degraded) {
    console.log(`  降级：第 ${row.row_number} 行 ${row.code}｜${row.reason}`);
  }
  console.log(`  产物：${outPath}`);
  return 0;
}

/**
 * 台次取数第 4 段：排台系统正式接口（REST）适配器的自检命令。
 *
 * 走真实 HTTP 协议：`GET {OR_SCHEDULING_BASE_URL}/api/v1/surgery-cases?date=…`，
 * 凭据（Bearer 令牌）**只从环境变量读**，不传命令行——令牌进 argv 就进了 shell 历史。
 *
 * 干三件事：
 * 1. 按排台日请求排台接口，按 `total` 翻页（上限可配）；
 * 2. 走同一条归一化管线，落 `CaseRecord`，并把响应形状 / 翻页 / 空态写进报告；
 * 3. 把结果落盘（`reports/rest-adapter.json`），受限时回报错误码与建议动作。
 *
 * 退出码：读到了台次 → 0；来源受限（未配置 / 未授权 / 无权 / 路径不对 / 超时 /
 * 连不上 / 5xx / 响应认不出 / 字段改名）→ 1。
 */
async function cmdRestAdapter(argv: string[]): Promise<number> {
  let date = '';
  let outPath = join(PROJECT_ROOT, 'reports', 'rest-adapter.json');

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--date' && value) {
      date = value;
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    }
  }

  const day = /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? date
    : new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const range = {
    from: `${day}T00:00:00+08:00`,
    to: `${day}T23:59:59+08:00`,
  };

  const adapter = new SchedulingApiAdapter();
  const result = await adapter.fetchCases(range);
  const diagnostics = (result as { diagnostics?: SchedulingApiDiagnostics }).diagnostics ?? null;

  const report = {
    generated_at: new Date().toISOString(),
    scope: '取数适配层 · 排台正式接口（REST）',
    range,
    source: result.source,
    source_label: result.source_label,
    source_restricted: result.source_restricted === true,
    restriction: result.restriction ?? null,
    diagnostics,
    cases: result.cases,
    degraded: result.degraded,
    missing_columns: result.missing_columns,
    source_columns: result.source_columns,
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('术前影像测量方案系统 · 排台正式接口取数');
  console.log(`  排台日：${day}`);
  console.log(`  接口：${diagnostics?.base_url ?? '（未配置）'}${diagnostics?.endpoint ?? ''}`);

  if (result.source_restricted) {
    const restriction = result.restriction;
    console.log(`  来源受限：${restriction?.code ?? '未知'}｜${restriction?.badge ?? '—'}`);
    console.log(`  说明：${restriction?.message ?? '—'}`);
    console.log(`  建议：${restriction?.action ?? '—'}`);
    console.log(
      `  改走来源：${restriction?.fallback_source === 'scheduling_xlsx' ? '排台每日导出文件' : '（无可退来源）'}`,
    );
    if (restriction?.original_error_code !== null && restriction?.original_error_code !== undefined) {
      console.log(`  原始状态码：${restriction.original_error_code}`);
    }
    console.log(`  产物：${outPath}`);
    return 1;
  }

  console.log(
    `  读到台次：${result.cases.length} 条 · 降级 ${result.degraded.length} 行` +
      `（翻 ${diagnostics?.pages_fetched ?? 0} 页 · 发 ${diagnostics?.request_count ?? 0} 次请求` +
      ` · 形状 ${diagnostics?.shape ?? '—'}）`,
  );
  if (diagnostics?.empty) {
    console.log(`  空态：${diagnostics.empty_state ?? '当天没有台次'}`);
  }
  if (diagnostics && diagnostics.unknown_dimensions.length > 0) {
    console.log(
      `  接口缺列（该维度记为未知，不猜值）：${diagnostics.unknown_dimensions.join('、')}`,
    );
  }
  for (const warning of diagnostics?.warnings ?? []) {
    console.log(`  告警：${warning}`);
  }
  for (const row of result.degraded) {
    console.log(`  降级：第 ${row.row_number} 行 ${row.code}｜${row.reason}`);
  }
  console.log(`  产物：${outPath}`);
  return 0;
}

/**
 * 台次板自检命令：把三路取数 + 状态徽标 + 来源标注跑一遍，落成可核对产物。
 *
 * 干四件事：
 * 1. 按来源顺序（接口 → 视图 → 文件投递，可由 `PREOP_CASE_SOURCE` 指定首选）取当天台次；
 * 2. 逐台拼出**徽标**（未开始 / 测量中 / 待确认 / 已写回 / 写回失败 / 已取消），
 *    徽标只来自台次状态机、方案状态机与真实写回回执；
 * 3. 顶部标注**当前来源**与**最后成功刷新时间**；来源不可达时保留上一份快照并标注不可达时间；
 * 4. 落 `reports/case-board.json`（人读表格 + 机器可核对载荷）。
 *
 * 退出码：取到台次 → 0；全部来源不可用 → 1。
 */
async function cmdCaseBoard(argv: string[]): Promise<number> {
  let date = '';
  let outPath = join(PROJECT_ROOT, 'reports', 'case-board.json');

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--date' && value) {
      date = value;
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    }
  }

  const day = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : todayInShanghai();
  const logger = createJsonLogger({ level: 'info' });
  const dbPath = process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
  const caseStateStore = new CaseStateStore({ path: dbPath });
  const planStateStore = new PlanStateStore({ path: dbPath });
  const planVersionStore = new PlanVersionStore({ path: dbPath });

  const preference = resolveCaseSourcePreference(process.env);
  const order = resolveCaseSourceOrder(preference.preference);
  const adapters = createCaseAdapters({ env: process.env, logger });
  const service = new CaseBoardService({
    fetchCases: (range) => fetchCasesFromSources(adapters, order, range, { logger }),
    getCaseState: (caseId) => caseStateStore.getCaseState(caseId),
    listCaseStateHistory: (caseId) => caseStateStore.listCaseStateHistory({ case_id: caseId }),
    getCurrentPlanVersion: (caseId) => planVersionStore.getCurrentVersion(caseId),
    getPlanState: (caseId, planVersion) => planStateStore.getPlanState(caseId, planVersion),
    listPlanStateHistory: (caseId, planVersion) =>
      planStateStore.listPlanStateHistory({ case_id: caseId, plan_version: planVersion }),
    countPlanEntries: (caseId, planVersion) => planVersionStore.listEntries(caseId, planVersion).length,
    logger,
  });

  const payload = await service.load(day, rangeForDay(day));

  const report = {
    generated_at: new Date().toISOString(),
    scope: '台次板 · 取数接力 + 状态徽标 + 来源标注',
    day,
    source_preference: preference,
    source_order: order,
    payload,
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('术前影像测量方案系统 · 台次板');
  console.log(`  排台日：${day}`);
  console.log(`  来源顺序：${order.map((id) => CASE_SOURCE_LABELS[id] ?? id).join(' → ')}`);
  console.log(`  来源偏好：${preference.note}`);
  for (const attempt of payload.attempts) {
    console.log(
      `  尝试 ${CASE_SOURCE_LABELS[attempt.source] ?? attempt.source}：${attempt.detail}` +
        `（${attempt.duration_ms} ms）`,
    );
  }
  console.log(
    `  当前来源：${payload.source_label}｜最后成功刷新：${payload.refreshed_at ?? '（还没有成功刷新过）'}`,
  );
  if (payload.unreachable) {
    console.log(
      `  ⚠ 数据源不可达（自 ${payload.unreachable.since}）：${payload.unreachable.message}` +
        `｜徽标「${payload.unreachable.badge}」`,
    );
  }
  console.log(`  台次：${payload.case_count} 条 · 降级行 ${payload.degraded_count} 行`);
  for (const row of payload.cases) {
    console.log(
      `    - ${row.scheduled_time} ${row.case_id} ${row.body_part}｜${row.badge.label}` +
        `（${row.badge.rule_id}）｜方案 ${row.plan_version ?? '—'} ${row.plan_status_label ?? '—'}` +
        `｜条目 ${row.entry_count}｜归档 ${row.archive.badge}`,
    );
    if (row.badge.note) console.log(`        说明：${row.badge.note}`);
  }
  for (const row of payload.degraded) {
    console.log(`  降级：第 ${row.row_number} 行 ${row.code}｜${row.reason}`);
  }
  console.log(`  产物：${outPath}`);

  caseStateStore.close();
  planStateStore.close();
  planVersionStore.close();
  return payload.ok ? 0 : 1;
}

/**
 * 判定证据文件（`tests/gold/**` 与 `reports/gold-matrix.*`）的指纹。
 *
 * 为什么要在归档任务前后各算一遍：这两处是「判得对」的唯一证据
 * （人工标注金标准与混淆矩阵报告）。归档任务只动数据库里的表，
 * 但这条纪律要**可核对**——所以把证据文件跑前后的 sha256 一起写进报告，
 * 一眼能看出它没被动过。
 */
function fingerprintProtectedEvidence(root: string): Array<{
  path: string;
  bytes: number;
  sha256: string;
}> {
  const out: Array<{ path: string; bytes: number; sha256: string }> = [];
  const push = (full: string): void => {
    out.push({
      path: relative(root, full),
      bytes: statSync(full).size,
      sha256: createHash('sha256').update(readFileSync(full)).digest('hex'),
    });
  };
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) push(full);
    }
  };
  walk(join(root, 'tests', 'gold'));
  const reportsDir = join(root, 'reports');
  if (existsSync(reportsDir)) {
    for (const entry of readdirSync(reportsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.startsWith('gold-matrix')) {
        push(join(reportsDir, entry.name));
      }
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * `retention` 子命令：跑一次保留期归档（搬行 / 剪实时表 / 到期整表删）。
 *
 * 可重入：重复跑不报错、不重复删表、不重复写清理日志。
 * 判定证据（tests/gold、reports/gold-matrix.*）跑前跑后各算一遍指纹写进报告。
 */
function cmdRetention(argv: string[]): number {
  let dbPath = process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
  let outPath = join(PROJECT_ROOT, 'reports', 'storage-retention.json');
  let retainYears = DEFAULT_RETAIN_YEARS;

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--db' && value) {
      dbPath = resolve(value);
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    } else if (flag === '--retain-years' && value) {
      retainYears = Number.parseInt(value.trim(), 10);
      i += 1;
    }
  }

  if (!Number.isInteger(retainYears) || retainYears < 1) {
    console.error(`保留年数必须是正整数：--retain-years ${retainYears}`);
    return 1;
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const before = fingerprintProtectedEvidence(PROJECT_ROOT);
  const db = openDatabase(dbPath);
  try {
    migrate(db);
    const result = runRetention(db, { retainYears });
    const after = fingerprintProtectedEvidence(PROJECT_ROOT);
    const protectedUntouched =
      before.length === after.length &&
      before.every((item, index) => item.sha256 === after[index]?.sha256);

    const report = {
      generated_at: result.generated_at,
      database: dbPath,
      retain_years: result.retain_years,
      current_year: result.current_year,
      cutoff_year: result.cutoff_year,
      moved: result.moved,
      backfilled: result.backfilled,
      dropped: result.dropped,
      retained: result.retained,
      partitions: listPartitionTables(db),
      cleanup_log: listCleanupLog(db, 50),
      protected_evidence: {
        patterns: ['tests/gold', 'reports/gold-matrix.*'],
        files: after,
        unchanged: protectedUntouched,
      },
      note: '保留期作业可重入：重复执行不报错、不重复删表、不重复写清理日志。',
    };
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    console.log(
      `保留期归档：保留最近 ${result.retain_years} 年（最早 ${result.cutoff_year} 年），` +
        `当前 ${result.current_year} 年`,
    );
    for (const item of result.moved) {
      console.log(`  [搬] ${item.table}：${item.rows} 行搬进年度分区表并移出实时表`);
    }
    for (const item of result.backfilled) {
      console.log(`  [补] ${item.table}：补齐分区副本 ${item.rows} 行（行仍留在实时表工作集）`);
    }
    for (const item of result.dropped) {
      console.log(`  [删] ${item.table}：整表删除，涉及 ${item.rows} 行`);
    }
    console.log(
      `  [留] 年度分区表 ${result.retained.length} 张保留；` +
        `清理日志 ${result.cleanup_log.length} 条`,
    );
    console.log(
      `  判定证据：${after.length} 个文件，${protectedUntouched ? '未被触碰' : '**已被改动**'}`,
    );
    console.log(`产物：${outPath}`);
    return protectedUntouched ? 0 : 1;
  } finally {
    db.close();
  }
}

/**
 * `storage-usage` 子命令：逐表行数与占用字节。
 *
 * 回答「库现在多大、哪些表在长」——容量与存储演进的观测口径。
 */
function cmdStorageUsage(argv: string[]): number {
  let dbPath = process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
  let outPath = join(PROJECT_ROOT, 'reports', 'storage-usage.json');

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--db' && value) {
      dbPath = resolve(value);
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    }
  }

  const db = openDatabase(dbPath);
  try {
    migrate(db);
    const usage = storageUsage(db);
    const report = {
      generated_at: usage.generated_at,
      database: dbPath,
      database_bytes: usage.total_bytes,
      page_size: usage.page_size,
      page_count: usage.page_count,
      tables: usage.tables,
      partitions: usage.partitions,
      partition_write_failures: usage.partition_write_failures,
      note: '字节数取自 SQLite 的 dbstat（索引页已归并回所属表）。',
    };
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    const kb = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KB`;
    console.log(`库文件：${dbPath}`);
    console.log(`总占用：${kb(usage.total_bytes)}（${usage.page_count} 页 × ${usage.page_size} 字节）`);
    for (const item of usage.tables.slice(0, 12)) {
      console.log(`  ${item.name}：${item.rows} 行 / ${kb(item.bytes)}（${item.kind}）`);
    }
    if (usage.partition_write_failures.length > 0) {
      console.log(`  分区写失败 ${usage.partition_write_failures.length} 次（滚动归档时会补搬）`);
    }
    console.log(`产物：${outPath}`);
    return 0;
  } finally {
    db.close();
  }
}

/**
 * `doctor` 子命令：一条命令做完部署前自检。
 *
 * 用途：信息科拿到这套东西，第一个动作就是「跑一下看看缺什么」。
 * 这条命令给出逐项结论（正常 / 需留意 / 阻断 / 未配置）与修复建议，
 * 并落一份可归档的报告 `reports/doctor.json`。
 *
 * 退出码：有阻断项回 1（可用于部署脚本判断），否则回 0。
 *
 * 注意：doctor 是**运维与排障通道**，不承担任何日常业务操作——
 * 量测、确认、挂回台次都在浏览器工作台里做。
 */
async function cmdDoctor(argv: string[]): Promise<number> {
  let dbPath = process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db');
  let outPath = join(PROJECT_ROOT, 'reports', 'doctor.json');
  let skipNetwork = false;
  let port: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--db' && value) {
      dbPath = resolve(value);
      i += 1;
    } else if (flag === '--out' && value) {
      outPath = resolve(value);
      i += 1;
    } else if (flag === '--port' && value) {
      const parsed = Number.parseInt(value, 10);
      if (Number.isInteger(parsed) && parsed >= 0) {
        port = parsed;
      }
      i += 1;
    } else if (flag === '--skip-network') {
      skipNetwork = true;
    }
  }

  const report = await runDoctor({
    databasePath: dbPath,
    skipNetwork,
    port,
  });

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('术前影像测量方案系统 · 部署自检');
  for (const check of report.checks) {
    console.log(`  [${DOCTOR_STATUS_LABELS[check.status]}] ${check.label}：${check.conclusion}`);
    if (check.detail !== '') {
      console.log(`      ${check.detail}`);
    }
    if (check.suggestion) {
      console.log(`      怎么办：${check.suggestion}`);
    }
  }
  const verdictLabel =
    report.summary.verdict === 'ready'
      ? '可以上线'
      : report.summary.verdict === 'attention'
        ? '有需留意的项，不阻断运行'
        : '有阻断项，先按上面的「怎么办」处理';
  console.log(
    `  合计 ${report.summary.total} 项：正常 ${report.summary.ok} · 需留意 ${report.summary.warn} · 阻断 ${report.summary.fail} · 未配置 ${report.summary.skip}`,
  );
  console.log(`  总判定：${verdictLabel}`);
  console.log(`  产物：${outPath}`);
  console.log('  提示：量测、确认、挂回台次在浏览器里做；命令行只负责自检与排障。');
  return report.summary.fail > 0 ? 1 : 0;
}

async function main(): Promise<number> {
  const [command, ...argv] = process.argv.slice(2);
  switch (command) {
    case 'slice':
      return cmdSlice(argv);
    case 'bench':
      return await cmdBench(argv);
    case 'migrate':
      return cmdMigrate(argv);
    case 'serve':
      return cmdServe();
    case 'hanging':
      return cmdHanging(argv);
    case 'measure':
      return cmdMeasure(argv);
    case 'store':
      return cmdStore(argv);
    case 'jump':
      return cmdJump(argv);
    case 'plan-card':
      return cmdPlanCard(argv);
    case 'plan-card-export':
      return cmdPlanCardExport(argv);
    case 'archive':
      return cmdArchive(argv);
    case 'export':
      return cmdExport(argv);
    case 'binding':
      return cmdBinding(argv);
    case 'case-state':
      return cmdCaseState(argv);
    case 'plan-state':
      return cmdPlanState(argv);
    case 'plan-version':
      return cmdPlanVersion(argv);
    case 'idempotency':
      return cmdIdempotency(argv);
    case 'audit':
      return cmdAudit(argv);
    case 'export-consent':
      return cmdExportConsent(argv);
    case 'writeback':
      return cmdWriteback(argv);
    case 'rules':
      return cmdRules(argv);
    case 'rules-hints':
      return cmdRulesHints(argv);
    case 'consult-note':
      return await cmdConsultNote(argv);
    case 'writeback-receipts':
      return cmdWritebackReceipts(argv);
    case 'writeback-queue':
      return cmdWritebackQueue(argv);
    case 'replay-writeback':
      return cmdReplayWriteback(argv);
    case 'rule-matrix':
      return cmdRuleMatrix(argv);
    case 'rule-recall':
      return cmdRuleRecall(argv);
    case 'case-adapter':
      return cmdCaseAdapter(argv);
    case 'sql-adapter':
      return await cmdSqlAdapter(argv);
    case 'file-adapter':
      return await cmdFileAdapter(argv);
    case 'rest-adapter':
      return await cmdRestAdapter(argv);
    case 'case-board':
      return await cmdCaseBoard(argv);
    case 'retention':
      return cmdRetention(argv);
    case 'storage-usage':
      return cmdStorageUsage(argv);
    case 'doctor':
      return await cmdDoctor(argv);
    default:
      console.error(
        '用法：node server/src/cli.ts <slice|bench|migrate|serve|hanging|measure|store|jump|plan-card|plan-card-export|archive|export|binding|case-state|plan-state|plan-version|idempotency|audit|writeback|writeback-receipts|writeback-queue|replay-writeback|rules|rules-hints|consult-note|rule-matrix|rule-recall|case-adapter|sql-adapter|file-adapter|rest-adapter|case-board|retention|storage-usage|export-consent|doctor>',
      );
      return 2;
  }
}

process.exitCode = await main();
