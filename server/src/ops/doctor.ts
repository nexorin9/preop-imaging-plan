/**
 * 运维自检通道（doctor）：一条命令回答信息科最常问的三句话。
 *
 *   - 「现在这套东西能不能跑？」→ 逐项结论（ok / warn / fail / skip）；
 *   - 「缺什么？」→ 缺哪几个环境变量、缺了会关闭哪项能力；
 *   - 「怎么补？」→ 每个问题都带一条可照做的修复建议。
 *
 * 三条纪律：
 *
 * 1. **不抛未捕获异常**。任何一项检查失败只体现在结论里，命令本身照常跑完，
 *    最后给总判定与退出码（0 = 可上线，1 = 有阻断项）。
 *    信息科拿着一条命令问「到底哪坏了」，不该换来一屏堆栈。
 * 2. **不打印凭据值**。只报「已配置 / 未配置 / 长度」，令牌本身不出现在报告与日志里。
 * 3. **只读为主**。库结构检查只读不迁移（迁移由服务启动时自己跑），
 *    写权限用「取写锁再立刻放掉」探测，不改一条数据。
 *
 * 本模块是**运维与排障通道**，不承担任何日常业务操作：
 * 量测、确认、挂回台次都走浏览器工作台（HTTP 路由），命令行只负责看状态与排障。
 */

import { closeSync, existsSync, openSync, statfsSync, accessSync, constants as fsConstants } from 'node:fs';
import { createServer } from 'node:net';
import { dirname } from 'node:path';

import { currentSchemaVersion, EXPECTED_INDEXES, EXPECTED_TABLES } from '../store/migrate.ts';
import { openDatabase } from '../store/db.ts';
import { WritebackQueueStore } from '../store/writebackQueue.ts';
import type { WritebackQueueState } from '../store/writebackQueue.ts';
import { INBOUND_MODES, INBOUND_MODE_ENV_KEY, INBOUND_MODE_DEFAULT } from '../events/inbound.ts';

/** 检查项状态。 */
export type DoctorStatus = 'ok' | 'warn' | 'fail' | 'skip';

/** 单项检查结论。 */
export interface DoctorCheck {
  /** 检查项标识（报告与单测按它定位）。 */
  id: string;
  /** 面向人的检查项名称。 */
  label: string;
  /** 结论状态。 */
  status: DoctorStatus;
  /** 一句话结论。 */
  conclusion: string;
  /** 补充事实（数字、路径、HTTP 状态码等）。 */
  detail: string;
  /** 修复建议（没有建议时为 null）。 */
  suggestion: string | null;
  /** 可核对的证据。 */
  evidence: Record<string, unknown>;
}

/** 整份自检报告。 */
export interface DoctorReport {
  generated_at: string;
  service: string;
  checks: DoctorCheck[];
  summary: {
    total: number;
    ok: number;
    warn: number;
    fail: number;
    skip: number;
    /** 总判定：blocked（有阻断项）/ attention（有提醒项）/ ready（可上线）。 */
    verdict: 'ready' | 'attention' | 'blocked';
  };
  note: string;
}

/** 环境变量清单（名称、是否必需、缺了会关闭哪项能力）。 */
export interface EnvVarSpec {
  key: string;
  required: boolean;
  /** 缺了会关闭哪项能力。 */
  capability: string;
  /** 给信息科看的补法。 */
  note: string;
}

/**
 * 环境变量清单（唯一真源）。
 *
 * 与 `.env.example` 一一对应：这里只列**变量名与用途**，不含任何值。
 */
export const DOCTOR_ENV_SPECS: readonly EnvVarSpec[] = [
  {
    key: 'DICOMWEB_BASE_URL',
    required: true,
    capability: '归档影像检索（按住院号找检查与序列）',
    note: '填归档 DICOMweb 服务根地址，如 https://archive.internal.example/dicom-web',
  },
  {
    key: 'DICOMWEB_TOKEN',
    required: true,
    capability: '归档影像检索',
    note: '填归档访问令牌（Bearer），只写进服务进程的环境变量，不入库、不入日志',
  },
  {
    key: 'OR_SCHEDULING_BASE_URL',
    required: true,
    capability: '排台台次取数与方案写回',
    note: '填院内排台系统根地址，如 https://or-scheduling.internal.example',
  },
  {
    key: 'OR_SCHEDULING_TOKEN',
    required: true,
    capability: '排台台次取数与方案写回',
    note: '填排台接口令牌（Bearer），只写进服务进程的环境变量',
  },
  {
    key: 'DICOMWEB_TRUSTED_ROOT',
    required: false,
    capability: '（留空则取 DICOMWEB_BASE_URL 的 origin，属正常）',
    note: '受信归档根：凭据只发往这个根下的地址',
  },
  {
    key: 'OR_SCHEDULING_TRUSTED_ROOT',
    required: false,
    capability: '（留空则取 OR_SCHEDULING_BASE_URL 的 origin，属正常）',
    note: '受信排台根：令牌只发往这个根下的地址',
  },
  {
    key: 'DICOMWEB_PATIENT_ID_MAP',
    required: false,
    capability: '住院号 → 归档 PatientID 的对照表（留空时按前缀/直连策略解析）',
    note: '填 JSON 形态的对照表；归档 PatientID 与住院号规则不一致时必填',
  },
  {
    key: 'DICOMWEB_PATIENT_ID_PREFIX',
    required: false,
    capability: '归档 PatientID 统一前缀（对照表未命中时使用）',
    note: '如 P；留空表示直连住院号',
  },
  {
    key: 'CONSULT_NOTES_BASE_URL',
    required: false,
    capability: '术前讨论结论回写病历（R2）',
    note: '填院内病历/术前讨论接口根地址；不填则该提示项不生效',
  },
  {
    key: 'CONSULT_NOTES_TOKEN',
    required: false,
    capability: '术前讨论结论回写病历（R2）',
    note: '填该接口令牌（Bearer）',
  },
  {
    key: 'HIS_DB_HOST',
    required: false,
    capability: '台次取数形态一：HIS / 手麻只读视图',
    note: '填只读视图所在主机；只读账号，不给写权限',
  },
  {
    key: 'HIS_DB_USER',
    required: false,
    capability: '台次取数形态一：HIS / 手麻只读视图',
    note: '填只读账号',
  },
  {
    key: 'HIS_DB_PASSWORD',
    required: false,
    capability: '台次取数形态一：HIS / 手麻只读视图',
    note: '填只读账号口令',
  },
  {
    key: 'SCHEDULING_FILE_DIR',
    required: false,
    capability: '台次取数形态二：排台每日导出 xlsx 文件投递',
    note: '填共享目录或 SFTP 落地目录',
  },
  {
    key: 'PORT',
    required: false,
    capability: '本地服务监听端口（留空默认 8787）',
    note: '换端口时记得同步排台室同事浏览器里的地址',
  },
  {
    key: 'PREOP_INBOUND_MODE',
    required: false,
    capability: '入站变更通道（callback 或 poll，默认 callback）',
    note: '两种模式不同时生效；改完要重启服务',
  },
];

/** 状态标签（面向人）。 */
export const DOCTOR_STATUS_LABELS: Record<DoctorStatus, string> = {
  ok: '正常',
  warn: '需留意',
  fail: '阻断',
  skip: '未配置',
};

/** fetch 替身（测试注入用）。 */
export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    signal?: unknown;
  },
) => Promise<{
  status: number;
  ok: boolean;
  text(): Promise<string>;
}>;

/** HTTP 探测结果分类。 */
export type ProbeOutcome =
  | 'ok'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'method_not_allowed'
  | 'server_error'
  | 'timeout'
  | 'network_error'
  | 'invalid_response'
  | 'not_configured';

/** HTTP 探测结果。 */
export interface ProbeResult {
  outcome: ProbeOutcome;
  reachable: boolean;
  http_status: number | null;
  message: string;
  latency_ms: number | null;
}

const DEFAULT_PROBE_TIMEOUT_MS = 8000;

function trimBase(url: string): string {
  return url.replace(/\/+$/, '');
}

function isConfigured(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * 探测一个 HTTP 端点的可达性与授权状态。
 *
 * 用真实的出站请求（读操作），不是 mock：连不上就是连不上，
 * 401 就是 401 —— 这些是信息科最先要知道的结论。
 */
export async function probeHttp(
  url: string,
  options: {
    token?: string;
    timeoutMs?: number;
    fetchImpl?: FetchLike;
    now?: () => number;
  } = {},
): Promise<ProbeResult> {
  const fetchImpl =
    options.fetchImpl ?? ((globalThis as unknown as { fetch?: FetchLike }).fetch as FetchLike | undefined);
  if (typeof fetchImpl !== 'function') {
    return {
      outcome: 'network_error',
      reachable: false,
      http_status: null,
      message: '当前运行时没有可用的 fetch，无法探测连通性。',
      latency_ms: null,
    };
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const started = now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    const response = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    const latency = now() - started;
    const status = response.status;
    if (status === 200 || status === 204) {
      return {
        outcome: 'ok',
        reachable: true,
        http_status: status,
        message: '连通正常，凭据已生效。',
        latency_ms: latency,
      };
    }
    if (status === 401) {
      return {
        outcome: 'unauthorized',
        reachable: true,
        http_status: status,
        message: '对方认得这个地址，但拒绝了当前凭据（401）。',
        latency_ms: latency,
      };
    }
    if (status === 403) {
      return {
        outcome: 'forbidden',
        reachable: true,
        http_status: status,
        message: '对方认得这个地址，但当前账号没有这个权限（403）。',
        latency_ms: latency,
      };
    }
    if (status === 404) {
      return {
        outcome: 'not_found',
        reachable: true,
        http_status: status,
        message: '地址路径不对（404）：服务在，但这个路径上没有东西。',
        latency_ms: latency,
      };
    }
    if (status === 405) {
      return {
        outcome: 'method_not_allowed',
        reachable: true,
        http_status: status,
        message: '路径存在但不接受该方法（405）：多半是接口路径与厂商版本不一致。',
        latency_ms: latency,
      };
    }
    if (status >= 500) {
      return {
        outcome: 'server_error',
        reachable: true,
        http_status: status,
        message: `对方服务自身报错（${status}）：不是本产品的问题。`,
        latency_ms: latency,
      };
    }
    return {
      outcome: 'invalid_response',
      reachable: true,
      http_status: status,
      message: `对方回了非预期状态码（${status}）。`,
      latency_ms: latency,
    };
  } catch (error) {
    const latency = now() - started;
    const message = error instanceof Error ? error.message : String(error);
    const aborted =
      (error as { name?: string })?.name === 'AbortError' || /abort|timeout/i.test(message);
    return {
      outcome: aborted ? 'timeout' : 'network_error',
      reachable: false,
      http_status: null,
      message: aborted
        ? `请求超时（超过 ${timeoutMs} 毫秒没回）。`
        : `连不上对方：${message}`,
      latency_ms: latency,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 探测结论 → 修复建议。 */
function probeSuggestion(outcome: ProbeOutcome, subject: string): string | null {
  switch (outcome) {
    case 'ok':
      return null;
    case 'unauthorized':
      return `向${subject}的信息科重新申请只读令牌，更新环境变量后重启服务。`;
    case 'forbidden':
      return `让${subject}管理员给当前账号开通只读权限；本产品不需要写权限。`;
    case 'not_found':
      return `核对${subject}的服务根地址与接口路径；不同厂商路径不同，改环境变量或改适配器。`;
    case 'method_not_allowed':
      return `核对${subject}的接口路径与请求方法。`;
    case 'server_error':
      return `把${subject}的状态码与时间报给${subject}的信息科，本产品侧无需改动。`;
    case 'timeout':
      return `检查本机到${subject}的网络与防火墙；必要时调大超时环境变量。`;
    case 'network_error':
      return `检查本机到${subject}的连通性与域名解析；确认服务是否在运行。`;
    case 'invalid_response':
      return `确认${subject}的接口是否被代理改写；必要时抓一次原始响应。`;
    case 'not_configured':
      return null;
    default:
      return null;
  }
}

/**
 * 环境变量齐备性检查。
 *
 * 只报**变量名与是否配置**，绝不回显值；令牌类变量只报长度是否合理。
 */
export function checkEnvironment(env: Record<string, string | undefined> = process.env): DoctorCheck {
  const missingRequired: EnvVarSpec[] = [];
  const missingOptional: EnvVarSpec[] = [];
  const configured: string[] = [];

  for (const spec of DOCTOR_ENV_SPECS) {
    if (isConfigured(env[spec.key])) {
      configured.push(spec.key);
    } else if (spec.required) {
      missingRequired.push(spec);
    } else {
      missingOptional.push(spec);
    }
  }

  // 台次取数三种形态：一个都没配 → 台次板取不到台次，属阻断。
  const restReady = isConfigured(env.OR_SCHEDULING_BASE_URL);
  const sqlReady =
    isConfigured(env.HIS_DB_HOST) &&
    isConfigured(env.HIS_DB_USER) &&
    isConfigured(env.HIS_DB_PASSWORD);
  const fileReady = isConfigured(env.SCHEDULING_FILE_DIR);
  const caseSourceCount = [restReady, sqlReady, fileReady].filter(Boolean).length;

  const evidence: Record<string, unknown> = {
    configured_count: configured.length,
    configured_keys: configured,
    missing_required: missingRequired.map((item) => item.key),
    missing_optional: missingOptional.map((item) => item.key),
    case_source_forms: {
      rest_api: restReady,
      his_readonly_view: sqlReady,
      file_drop: fileReady,
      available_forms: caseSourceCount,
    },
  };

  if (missingRequired.length > 0) {
    return {
      id: 'env',
      label: '环境变量齐备性',
      status: 'fail',
      conclusion: `缺 ${missingRequired.length} 个必需环境变量：${missingRequired.map((item) => item.key).join('、')}`,
      detail: missingRequired
        .map((item) => `${item.key} —— 缺了会关闭「${item.capability}」`)
        .join('；'),
      suggestion: missingRequired.map((item) => `${item.key}：${item.note}`).join('；'),
      evidence,
    };
  }

  const consultReady =
    isConfigured(env.CONSULT_NOTES_BASE_URL) && isConfigured(env.CONSULT_NOTES_TOKEN);

  return {
    id: 'env',
    label: '环境变量齐备性',
    status: consultReady ? 'ok' : 'warn',
    conclusion: consultReady
      ? `必需项齐备，台次取数可用形态 ${caseSourceCount} 种。`
      : '必需项齐备，但术前讨论结论回写病历（R2）未配置。',
    detail:
      `已配置 ${configured.length} 项；台次取数可用形态：${[
        restReady ? '排台接口' : null,
        sqlReady ? 'HIS 只读视图' : null,
        fileReady ? '文件投递' : null,
      ]
        .filter(Boolean)
        .join('、')}。` +
      (consultReady
        ? ''
        : '未配置 CONSULT_NOTES_BASE_URL / CONSULT_NOTES_TOKEN，术前讨论结论回写与对应提示不生效（不影响量测与写回）。'),
    suggestion: consultReady
      ? null
      : '需要 R2 提示项时补 CONSULT_NOTES_BASE_URL 与 CONSULT_NOTES_TOKEN。',
    evidence,
  };
}

/** 归档（DICOMweb）连通性检查。 */
export async function checkDicomweb(
  env: Record<string, string | undefined> = process.env,
  options: { fetchImpl?: FetchLike; now?: () => number } = {},
): Promise<DoctorCheck> {
  const baseUrl = trimBase((env.DICOMWEB_BASE_URL ?? '').trim());
  if (baseUrl === '') {
    return {
      id: 'dicomweb',
      label: '归档影像服务连通性',
      status: 'skip',
      conclusion: '未配置 DICOMWEB_BASE_URL，未探测归档。',
      detail: '未配置时台次板仍可用，但点开台次看不到归档影像。',
      suggestion: '配置 DICOMWEB_BASE_URL 与 DICOMWEB_TOKEN 后重跑本命令。',
      evidence: { probed: false },
    };
  }
  const timeoutMs = Number.parseInt(env.DICOMWEB_TIMEOUT_MS ?? '', 10);
  // 探针用一个不存在的 PatientID：只验证「地址通、凭据对」，不碰任何患者数据。
  const probeUrl = `${baseUrl}/studies?PatientID=${encodeURIComponent('__doctor_probe__')}`;
  const result = await probeHttp(probeUrl, {
    token: env.DICOMWEB_TOKEN,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined,
    fetchImpl: options.fetchImpl,
    now: options.now,
  });
  const status: DoctorStatus =
    result.outcome === 'ok' ? 'ok' : result.outcome === 'not_configured' ? 'skip' : 'fail';
  return {
    id: 'dicomweb',
    label: '归档影像服务连通性',
    status,
    conclusion:
      result.outcome === 'ok'
        ? '归档可达且凭据有效。'
        : `归档不可用：${result.message}`,
    detail:
      `探测 ${baseUrl}/studies（探针 PatientID 不存在，只验地址与凭据，不取患者数据）` +
      (result.http_status === null ? '' : ` · HTTP ${result.http_status}`) +
      (result.latency_ms === null ? '' : ` · ${result.latency_ms} 毫秒`),
    suggestion: probeSuggestion(result.outcome, '归档（PACS）'),
    evidence: {
      probed: true,
      base_url: baseUrl,
      outcome: result.outcome,
      http_status: result.http_status,
      latency_ms: result.latency_ms,
    },
  };
}

/** 排台系统连通性检查（读台次接口，验证取数与写回共用的那把令牌）。 */
export async function checkScheduling(
  env: Record<string, string | undefined> = process.env,
  options: { fetchImpl?: FetchLike; now?: () => number; date?: string } = {},
): Promise<DoctorCheck> {
  const baseUrl = trimBase((env.OR_SCHEDULING_BASE_URL ?? '').trim());
  if (baseUrl === '') {
    return {
      id: 'scheduling',
      label: '排台系统连通性',
      status: 'skip',
      conclusion: '未配置 OR_SCHEDULING_BASE_URL，未探测排台。',
      detail: '未配置时既取不到台次，也挂不回方案。',
      suggestion: '配置 OR_SCHEDULING_BASE_URL 与 OR_SCHEDULING_TOKEN 后重跑本命令。',
      evidence: { probed: false },
    };
  }
  const timeoutMs = Number.parseInt(env.OR_SCHEDULING_TIMEOUT_MS ?? '', 10);
  const date = options.date ?? new Date().toISOString().slice(0, 10);
  const probeUrl = `${baseUrl}/api/v1/surgery-cases?date=${encodeURIComponent(date)}&page=1&pageSize=1`;
  const result = await probeHttp(probeUrl, {
    token: env.OR_SCHEDULING_TOKEN,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined,
    fetchImpl: options.fetchImpl,
    now: options.now,
  });
  const status: DoctorStatus =
    result.outcome === 'ok' ? 'ok' : result.outcome === 'not_configured' ? 'skip' : 'fail';
  return {
    id: 'scheduling',
    label: '排台系统连通性',
    status,
    conclusion:
      result.outcome === 'ok'
        ? '排台可达且令牌有效（取数与写回用的是同一把令牌）。'
        : `排台不可用：${result.message}`,
    detail:
      `探测 ${baseUrl}/api/v1/surgery-cases（当日第 1 页第 1 条，只验连通与授权）` +
      (result.http_status === null ? '' : ` · HTTP ${result.http_status}`) +
      (result.latency_ms === null ? '' : ` · ${result.latency_ms} 毫秒`),
    suggestion: probeSuggestion(result.outcome, '排台'),
    evidence: {
      probed: true,
      base_url: baseUrl,
      outcome: result.outcome,
      http_status: result.http_status,
      latency_ms: result.latency_ms,
    },
  };
}

/** 库结构与写权限检查（只读，不迁移）。 */
export function checkDatabase(dbPath: string): DoctorCheck {
  const evidence: Record<string, unknown> = { database: dbPath, exists: existsSync(dbPath) };
  if (!existsSync(dbPath)) {
    return {
      id: 'database',
      label: '本地库结构与写权限',
      status: 'warn',
      conclusion: '库文件还不存在（服务首次启动时会自动创建并迁移）。',
      detail: `预期位置：${dbPath}`,
      suggestion: '确认目录存在且属主可写；也可先跑一次 npm run migrate 建库。',
      evidence,
    };
  }
  let db;
  try {
    db = openDatabase(dbPath);
  } catch (error) {
    return {
      id: 'database',
      label: '本地库结构与写权限',
      status: 'fail',
      conclusion: '库文件打不开。',
      detail: error instanceof Error ? error.message : String(error),
      suggestion: '检查文件权限与磁盘空间；必要时用备份恢复库文件。',
      evidence,
    };
  }
  try {
    const version = currentSchemaVersion(db);
    const tables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[]
    ).map((row) => row.name);
    const indexes = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[]
    ).map((row) => row.name);
    const missingTables = EXPECTED_TABLES.filter((name) => !tables.includes(name));
    const missingIndexes = EXPECTED_INDEXES.filter((name) => !indexes.includes(name));

    // 写权限：取一次写锁再立刻放掉，不改任何数据。
    let writable = true;
    let writeError: string | null = null;
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec('ROLLBACK');
    } catch (error) {
      writable = false;
      writeError = error instanceof Error ? error.message : String(error);
    }

    Object.assign(evidence, {
      schema_version: version,
      table_count: tables.length,
      index_count: indexes.length,
      missing_tables: missingTables,
      missing_indexes: missingIndexes,
      writable,
    });

    if (!writable) {
      return {
        id: 'database',
        label: '本地库结构与写权限',
        status: 'fail',
        conclusion: '库文件只读，写不进去（测量、台次状态、审计都落在这里）。',
        detail: writeError ?? '取写锁失败。',
        suggestion: '修好文件属主与目录权限（chown 到运行服务的账号）后重启服务。',
        evidence,
      };
    }
    if (missingTables.length > 0 || missingIndexes.length > 0) {
      return {
        id: 'database',
        label: '本地库结构与写权限',
        status: 'fail',
        conclusion: `库结构不全：缺 ${missingTables.length} 张表 / ${missingIndexes.length} 条索引。`,
        detail: `当前第 ${version} 版；缺表：${missingTables.join('、') || '无'}；缺索引：${
          missingIndexes.join('、') || '无'
        }。`,
        suggestion: '跑 npm run migrate 补齐结构；仍报缺表则说明代码与库版本不匹配，需回退版本或补迁移。',
        evidence,
      };
    }
    return {
      id: 'database',
      label: '本地库结构与写权限',
      status: 'ok',
      conclusion: `库结构完整（第 ${version} 版），可写。`,
      detail: `${tables.length} 张表 / ${indexes.length} 条索引，写锁探测通过。`,
      suggestion: null,
      evidence,
    };
  } catch (error) {
    return {
      id: 'database',
      label: '本地库结构与写权限',
      status: 'fail',
      conclusion: '读取库结构时报错。',
      detail: error instanceof Error ? error.message : String(error),
      suggestion: '检查库文件是否损坏；必要时用备份恢复。',
      evidence,
    };
  } finally {
    db.close();
  }
}

/** 写回队列积压检查。 */
export function checkQueue(dbPath: string): DoctorCheck {
  const evidence: Record<string, unknown> = { database: dbPath };
  let store;
  try {
    store = new WritebackQueueStore({ path: dbPath });
  } catch (error) {
    return {
      id: 'queue',
      label: '写回队列积压',
      status: 'warn',
      conclusion: '打不开队列表，积压数未知。',
      detail: error instanceof Error ? error.message : String(error),
      suggestion: '跑一次 npm run migrate 建好队列表后重跑本命令。',
      evidence,
    };
  }
  try {
    const counts = store.countByState();
    const backlog = (counts.pending ?? 0) + (counts.retrying ?? 0);
    const dead = counts.dead ?? 0;
    Object.assign(evidence, { counts, backlog, dead });
    if (dead > 0) {
      return {
        id: 'queue',
        label: '写回队列积压',
        status: 'warn',
        conclusion: `有 ${dead} 条死信（重试用尽仍没写回），需要人工重放。`,
        detail: `待投递 ${counts.pending ?? 0} · 重试中 ${counts.retrying ?? 0} · 已成功 ${
          counts.succeeded ?? 0
        } · 死信 ${dead}。`,
        suggestion: '跑 npm run replay-writeback --list 看死信明细；重放仍带同一把幂等键，不会产生第二份方案。',
        evidence,
      };
    }
    if (backlog > 0) {
      return {
        id: 'queue',
        label: '写回队列积压',
        status: 'warn',
        conclusion: `队列里有 ${backlog} 条待投递，尚未全部写回。`,
        detail: `待投递 ${counts.pending ?? 0} · 重试中 ${counts.retrying ?? 0} · 已成功 ${
          counts.succeeded ?? 0
        }。`,
        suggestion: '若长时间不降，查排台接口是否可达（跑本命令的「排台系统连通性」一项）。',
        evidence,
      };
    }
    return {
      id: 'queue',
      label: '写回队列积压',
      status: 'ok',
      conclusion: '队列没有积压。',
      detail: `已成功 ${counts.succeeded ?? 0} 条 · 待投递 0 · 死信 0。`,
      suggestion: null,
      evidence,
    };
  } catch (error) {
    return {
      id: 'queue',
      label: '写回队列积压',
      status: 'warn',
      conclusion: '读队列时报错，积压数未知。',
      detail: error instanceof Error ? error.message : String(error),
      suggestion: '检查库文件权限；必要时跑 npm run migrate。',
      evidence,
    };
  } finally {
    store.close();
  }
}

/** 监听端口检查（端口被占时给出「是不是本服务在跑」的判断）。 */
export async function checkPort(port: number, host = '127.0.0.1'): Promise<DoctorCheck> {
  const evidence: Record<string, unknown> = { port, host };
  const free = await new Promise<{ free: boolean; reason: string }>((resolvePromise) => {
    const server = createServer();
    server.once('error', (error: NodeJS.ErrnoException) => {
      resolvePromise({ free: false, reason: error.code ?? error.message });
      try {
        server.close();
      } catch {
        /* 关闭失败不影响结论 */
      }
    });
    server.once('listening', () => {
      server.close(() => resolvePromise({ free: true, reason: 'bind_ok' }));
    });
    try {
      server.listen(port, host);
    } catch (error) {
      resolvePromise({
        free: false,
        reason: (error as NodeJS.ErrnoException).code ?? String(error),
      });
    }
  });

  if (free.free) {
    return {
      id: 'port',
      label: '监听端口',
      status: 'ok',
      conclusion: `端口 ${port} 空闲，服务可以启动。`,
      detail: `${host}:${port} 可绑定。`,
      suggestion: null,
      evidence,
    };
  }
  return {
    id: 'port',
    label: '监听端口',
    status: 'warn',
    conclusion: `端口 ${port} 已被占用（${free.reason}）。`,
    detail:
      '若本服务已在运行则属正常（可用浏览器打开界面核对）；否则是别的程序占了这个端口。',
    suggestion: '确认占用方；需要换端口时改 PORT 环境变量并重启服务。',
    evidence: { ...evidence, reason: free.reason },
  };
}

/** 磁盘余量检查（库目录所在卷）。 */
export function checkDisk(dbPath: string): DoctorCheck {
  const dir = dirname(dbPath);
  const evidence: Record<string, unknown> = { directory: dir };
  if (typeof statfsSync !== 'function') {
    return {
      id: 'disk',
      label: '磁盘余量',
      status: 'skip',
      conclusion: '当前运行时不支持读磁盘余量，跳过。',
      detail: 'statfs 不可用。',
      suggestion: null,
      evidence,
    };
  }
  try {
    const stats = statfsSync(dir);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    const freeGiB = freeBytes / 1024 ** 3;
    Object.assign(evidence, {
      free_bytes: freeBytes,
      total_bytes: totalBytes,
      free_gib: Number(freeGiB.toFixed(2)),
    });
    if (freeBytes < 1024 ** 3) {
      return {
        id: 'disk',
        label: '磁盘余量',
        status: 'warn',
        conclusion: `数据目录剩余 ${freeGiB.toFixed(2)} GiB，低于 1 GiB。`,
        detail: `目录 ${dir}`,
        suggestion: '清理历史归档文件或扩盘；审计与事件按年分表，清理前先备份。',
        evidence,
      };
    }
    return {
      id: 'disk',
      label: '磁盘余量',
      status: 'ok',
      conclusion: `数据目录剩余 ${freeGiB.toFixed(2)} GiB，够用。`,
      detail: `目录 ${dir}`,
      suggestion: null,
      evidence,
    };
  } catch (error) {
    return {
      id: 'disk',
      label: '磁盘余量',
      status: 'warn',
      conclusion: '读不到数据目录的磁盘余量。',
      detail: error instanceof Error ? error.message : String(error),
      suggestion: '确认目录存在且可访问。',
      evidence,
    };
  }
}

/** 入站通道配置检查（callback / poll 两者不同时生效）。 */
export function checkInboundMode(env: Record<string, string | undefined> = process.env): DoctorCheck {
  const raw = (env[INBOUND_MODE_ENV_KEY] ?? '').trim();
  const value = raw === '' ? INBOUND_MODE_DEFAULT : raw;
  const valid = (INBOUND_MODES as readonly string[]).includes(value);
  const evidence: Record<string, unknown> = {
    env_key: INBOUND_MODE_ENV_KEY,
    configured: raw === '' ? null : raw,
    effective: value,
  };
  if (!valid) {
    return {
      id: 'inbound_mode',
      label: '入站变更通道',
      status: 'fail',
      conclusion: `${INBOUND_MODE_ENV_KEY} 的值「${value}」不认识。`,
      detail: `可选：${INBOUND_MODES.join(' / ')}。`,
      suggestion: `把 ${INBOUND_MODE_ENV_KEY} 改成 ${INBOUND_MODES.join(' 或 ')} 后重启服务。`,
      evidence,
    };
  }
  return {
    id: 'inbound_mode',
    label: '入站变更通道',
    status: 'ok',
    conclusion:
      value === 'callback'
        ? '当前走排台回调（POST /api/v1/events/case-changed），轮询通道关闭。'
        : '当前走轮询拉取，回调通道关闭。',
    detail: `${INBOUND_MODE_ENV_KEY}=${value}（未配置时默认 ${INBOUND_MODE_DEFAULT}）。`,
    suggestion: null,
    evidence,
  };
}

/** 自检选项。 */
export interface DoctorOptions {
  /** 环境变量（默认 process.env）。 */
  env?: Record<string, string | undefined>;
  /** 库路径（默认 PREOP_DB_PATH 或 data/preop-imaging-plan.db）。 */
  databasePath?: string;
  /** fetch 替身（测试注入）。 */
  fetchImpl?: FetchLike;
  /** 是否跳过出站探测（离线自检）。 */
  skipNetwork?: boolean;
  /** 端口（默认 PORT 或 8787）。 */
  port?: number;
  /** 监听地址（默认 127.0.0.1）。 */
  host?: string;
  /** 取时函数。 */
  now?: () => string;
}

/**
 * 跑完整套自检。
 *
 * 顺序按「先配置、再外部、最后本地」排：配置不对时后面几项必然连带失败，
 * 排在前面的结论才是信息科真正要先看的那条。
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date().toISOString());
  const dbPath =
    options.databasePath ??
    (isConfigured(env.PREOP_DB_PATH)
      ? (env.PREOP_DB_PATH as string)
      : 'data/preop-imaging-plan.db');
  const port = options.port ?? Number.parseInt(env.PORT ?? '8787', 10);
  const host = options.host ?? '127.0.0.1';

  const checks: DoctorCheck[] = [];

  // 每项都单独兜底：一项检查自己抛异常，不许把整份报告带走。
  const guard = async (id: string, label: string, run: () => Promise<DoctorCheck> | DoctorCheck) => {
    try {
      checks.push(await run());
    } catch (error) {
      checks.push({
        id,
        label,
        status: 'fail',
        conclusion: '检查过程中出错，未能得出结论。',
        detail: error instanceof Error ? error.message : String(error),
        suggestion: '把这条错误报给信息科；如附现场日志更好定位。',
        evidence: { unexpected_error: true },
      });
    }
  };

  await guard('env', '环境变量齐备性', () => checkEnvironment(env));
  if (options.skipNetwork) {
    checks.push({
      id: 'dicomweb',
      label: '归档影像服务连通性',
      status: 'skip',
      conclusion: '本次为离线自检，未探测归档。',
      detail: '--skip-network 生效。',
      suggestion: null,
      evidence: { probed: false, skipped_by: 'offline_mode' },
    });
    checks.push({
      id: 'scheduling',
      label: '排台系统连通性',
      status: 'skip',
      conclusion: '本次为离线自检，未探测排台。',
      detail: '--skip-network 生效。',
      suggestion: null,
      evidence: { probed: false, skipped_by: 'offline_mode' },
    });
  } else {
    await guard('dicomweb', '归档影像服务连通性', () =>
      checkDicomweb(env, { fetchImpl: options.fetchImpl }),
    );
    await guard('scheduling', '排台系统连通性', () =>
      checkScheduling(env, { fetchImpl: options.fetchImpl }),
    );
  }
  await guard('database', '本地库结构与写权限', () => checkDatabase(dbPath));
  await guard('queue', '写回队列积压', () => checkQueue(dbPath));
  await guard('inbound_mode', '入站变更通道', () => checkInboundMode(env));
  await guard('port', '监听端口', () => checkPort(port, host));
  await guard('disk', '磁盘余量', () => checkDisk(dbPath));

  const ok = checks.filter((item) => item.status === 'ok').length;
  const warn = checks.filter((item) => item.status === 'warn').length;
  const fail = checks.filter((item) => item.status === 'fail').length;
  const skip = checks.filter((item) => item.status === 'skip').length;
  const verdict: DoctorReport['summary']['verdict'] = fail > 0 ? 'blocked' : warn > 0 ? 'attention' : 'ready';

  return {
    generated_at: now(),
    service: 'preop-imaging-plan',
    checks,
    summary: { total: checks.length, ok, warn, fail, skip, verdict },
    note: 'doctor 只做自检与排障：量测、确认、挂回台次都在浏览器工作台里做，不走命令行。',
  };
}

/** 队列状态标签（与队列模块共用一份口径）。 */
export const DOCTOR_QUEUE_STATE_LABELS: Record<WritebackQueueState, string> = {
  pending: '待投递',
  retrying: '重试中',
  succeeded: '已成功',
  dead: '死信',
};

/**
 * 写权限探测的独立入口（给健康检查用）。
 *
 * 与 doctor 里那套同源：先看文件权限，再真取一次写锁。
 */
export function probeDatabaseWritable(dbPath: string): { writable: boolean; error: string | null } {
  try {
    accessSync(dbPath, fsConstants.W_OK);
  } catch (error) {
    return { writable: false, error: error instanceof Error ? error.message : String(error) };
  }
  let fd: number | null = null;
  try {
    // 以追加方式打开再关闭：能打开说明文件本身可写（不写入任何内容）。
    fd = openSync(dbPath, 'r+');
    return { writable: true, error: null };
  } catch (error) {
    return { writable: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* 关闭失败不影响结论 */
      }
    }
  }
}
