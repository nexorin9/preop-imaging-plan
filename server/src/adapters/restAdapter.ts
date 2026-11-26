/**
 * 取数适配层第 4 段：院内排台系统的**正式 REST 接口**适配器。
 *
 * 这一路是本产品的**主数据源**（只读视图与文件投递是备胎）：
 *
 * ```
 * GET {OR_SCHEDULING_BASE_URL}/api/v1/surgery-cases?date=YYYY-MM-DD&page=1&pageSize=200
 * Authorization: Bearer $OR_SCHEDULING_TOKEN
 * ```
 *
 * 现场事实（与 spec.md §8 一致）：
 * - 排台厂商的接口**列名中英混用**是常态：一半厂商写 `caseId`，另一半写「台次号」，
 *   还有的在同一条记录里两种都写（`case_id` 与「台次号」同时出现）。
 *   本适配器**不自己猜**：一律走 `caseAdapter.ts` 的别名表——三路取数共用一张表，
 *   归一后的 `CaseRecord` 必须逐字段相等，否则后面的条款判定就建在流沙上。
 * - 响应形状有两种：**顶层数组**（老厂商）与 **`{items: [...], total: N}` 分页包装**（新厂商）。
 *   两种都要吃得下，还要吃得下 `data` / `list` / `rows` / `records` 这几个同义包装键。
 * - 分页：只有分页包装才带 `total`。按 `total` 与已收条数判断还要不要翻页；
 *   翻页上限与超时上限**都可配置**（翻页翻到天荒地老比报错更难查）。
 * - 空结果**不是错误**：当天真的没排台就是没排台，界面要给空态，不能报红。
 *
 * 失败路径各有各的院内动作，不能压成一句「取不到台次」：
 *
 * | 失败 | 错误码 | 界面动作 | 院内动作 |
 * |---|---|---|---|
 * | 未配置 / 地址不在受信根 | `SCHEDULING_API_CONFIG` | 来源受限 | 补齐环境变量；核对受信排台根 |
 * | 401 | `SCHEDULING_API_UNAUTHORIZED` | 需重新授权 | 找厂商或信息科重发令牌 |
 * | 403 | `SCHEDULING_API_FORBIDDEN` | 无权读取 | 核对该账号的台次读取权限 |
 * | 404 | `SCHEDULING_API_NOT_FOUND` | 接口路径不存在 | 核对该厂商版本的接口路径 |
 * | 超时 | `SCHEDULING_API_TIMEOUT` | 来源超时，可重试 | 稍后重试；连续超时查排台侧负载 |
 * | 网络中断 | `SCHEDULING_API_NETWORK` | 来源受限，可重试 | 查院内网络策略与代理 |
 * | 5xx | `SCHEDULING_API_SERVER_ERROR` | 交重试 | 稍后重试；持续 5xx 找厂商 |
 * | 响应认不出 | `SCHEDULING_API_BAD_RESPONSE` | 来源受限 | 核对该厂商的响应结构 |
 * | 关键列改名 | `SCHEDULING_API_COLUMN_MISSING` | 来源受限，回报缺失列名 | 找厂商核对字段名 |
 *
 * 纪律：
 * - 凭据只从环境变量读；令牌只发往**受信排台根**（同源判定沿用 `writeback/auth.ts` 的
 *   `isTrustedSchedulingUrl`，与归档侧 `isTrustedWadoURL` 同一套语义），地址不在受信根内**不发请求**；
 * - 令牌不出现在日志、报告与命令行回显里（只落「本次是否带凭据」这个布尔位）；
 * - 5xx 与网络中断**自动重试**（指数退避，上限可配）；401 / 403 / 404 **不重试**（重试也没用），
 *   超时与未授权交给调用方重试——重试一次无授权的请求没有意义。
 * - 分页翻到上限仍有剩余：**不静默截断**，回报截断条数与告警，让操作员知道要调大上限。
 */

import {
  CASE_REQUIRED_FIELDS,
  normalizeCaseRows,
  resolveCaseColumn,
} from './caseAdapter.ts';
import { CASE_FIELDS, CaseBatchRejectedError } from './types.ts';
import type { CaseField, CaseSourceRestriction } from './types.ts';
import type { CaseDateRange, CaseFetchResult, CaseSourceAdapter } from './types.ts';
import { buildSchedulingAuthHeaders, hasSchedulingCredentials } from '../writeback/auth.ts';
import { silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';

/* ------------------------------------------------------------------ *
 * 错误码与院内口径
 * ------------------------------------------------------------------ */

/** 排台正式接口侧错误码。 */
export const SCHEDULING_API_ERROR_CODES = [
  'SCHEDULING_API_CONFIG',
  'SCHEDULING_API_UNAUTHORIZED',
  'SCHEDULING_API_FORBIDDEN',
  'SCHEDULING_API_NOT_FOUND',
  'SCHEDULING_API_TIMEOUT',
  'SCHEDULING_API_NETWORK',
  'SCHEDULING_API_SERVER_ERROR',
  'SCHEDULING_API_BAD_RESPONSE',
  'SCHEDULING_API_COLUMN_MISSING',
] as const;

export type SchedulingApiErrorCode = (typeof SCHEDULING_API_ERROR_CODES)[number];

/** 一个错误码对应的院内口径。 */
export interface SchedulingApiDegradation {
  code: SchedulingApiErrorCode;
  /** 界面徽标文案。 */
  badge: string;
  /** 面向用户的中文说明。 */
  message: string;
  /** 建议动作：找谁、改什么。 */
  action: string;
  /** 影响范围。 */
  scope: 'this_case' | 'all_cases';
  /** 降级后改走哪个来源（排台接口是主源，退路是排台每日导出）。 */
  fallback_source: 'scheduling_xlsx' | null;
  /** 是否值得重试。 */
  retryable: boolean;
}

export const SCHEDULING_API_DEGRADATIONS: Record<SchedulingApiErrorCode, SchedulingApiDegradation> = {
  SCHEDULING_API_CONFIG: {
    code: 'SCHEDULING_API_CONFIG',
    badge: '未配置排台接口',
    message: '排台正式接口的地址或令牌未配置，本次台次改从排台每日导出文件取。',
    action:
      '请信息科补齐 OR_SCHEDULING_BASE_URL 与 OR_SCHEDULING_TOKEN 后重启服务' +
      '（受信根 OR_SCHEDULING_TRUSTED_ROOT 须与排台系统同源，否则令牌不会随请求发出）。',
    scope: 'all_cases',
    fallback_source: 'scheduling_xlsx',
    retryable: false,
  },
  SCHEDULING_API_UNAUTHORIZED: {
    code: 'SCHEDULING_API_UNAUTHORIZED',
    badge: '需重新授权',
    message: '排台接口令牌未通过校验（401），本次台次改从排台每日导出文件取。',
    action: '请信息科找排台系统厂商重新签发接口令牌，并更新 OR_SCHEDULING_TOKEN 后重启服务。',
    scope: 'all_cases',
    fallback_source: 'scheduling_xlsx',
    retryable: false,
  },
  SCHEDULING_API_FORBIDDEN: {
    code: 'SCHEDULING_API_FORBIDDEN',
    badge: '无权读取',
    message: '当前令牌无权读取该排台日的台次（403），本次台次改从排台每日导出文件取。',
    action: '请信息科核对令牌对应的账号是否被授予排台台次读取权限（部分厂商按科室授权）。',
    scope: 'all_cases',
    fallback_source: 'scheduling_xlsx',
    retryable: false,
  },
  SCHEDULING_API_NOT_FOUND: {
    code: 'SCHEDULING_API_NOT_FOUND',
    badge: '接口路径不存在',
    message: '排台系统上找不到台次接口（404），本次台次改从排台每日导出文件取。',
    action: '请信息科核对该厂商版本的台次接口路径（默认 /api/v1/surgery-cases），不同厂商路径不同。',
    scope: 'all_cases',
    fallback_source: 'scheduling_xlsx',
    retryable: false,
  },
  SCHEDULING_API_TIMEOUT: {
    code: 'SCHEDULING_API_TIMEOUT',
    badge: '来源超时',
    message: '访问排台正式接口超时，本次台次改从排台每日导出文件取，来源受限。',
    action: '可稍后重试；连续超时请信息科排查排台系统负载与院内网络策略。',
    scope: 'all_cases',
    fallback_source: 'scheduling_xlsx',
    retryable: true,
  },
  SCHEDULING_API_NETWORK: {
    code: 'SCHEDULING_API_NETWORK',
    badge: '连不上排台系统',
    message: '连不上排台正式接口，本次台次改从排台每日导出文件取，来源受限。',
    action: '请信息科确认排台系统地址、内网连通性与代理策略（院内常要求走固定代理出网）。',
    scope: 'all_cases',
    fallback_source: 'scheduling_xlsx',
    retryable: true,
  },
  SCHEDULING_API_SERVER_ERROR: {
    code: 'SCHEDULING_API_SERVER_ERROR',
    badge: '排台侧报错',
    message: '排台系统返回服务端错误（5xx），本次台次改从排台每日导出文件取。',
    action: '可稍后重试；持续 5xx 请把错误码反馈给排台系统厂商。',
    scope: 'all_cases',
    fallback_source: 'scheduling_xlsx',
    retryable: true,
  },
  SCHEDULING_API_BAD_RESPONSE: {
    code: 'SCHEDULING_API_BAD_RESPONSE',
    badge: '响应认不出',
    message: '排台接口返回的内容认不出（既不是数组，也不是带列表字段的包装），本次台次改从排台每日导出文件取。',
    action: '请信息科核对该厂商接口的响应结构；若返回的是 JSON 字符串或 HTML 错误页，需要厂商修正网关。',
    scope: 'all_cases',
    fallback_source: 'scheduling_xlsx',
    retryable: false,
  },
  SCHEDULING_API_COLUMN_MISSING: {
    code: 'SCHEDULING_API_COLUMN_MISSING',
    badge: '接口字段改动',
    message: '排台接口返回的字段里认不出关键字段，本次台次改从排台每日导出文件取，来源受限。',
    action: '请信息科找排台系统厂商核对台次接口的字段名，改完后在本产品里刷新字段映射即可。',
    scope: 'all_cases',
    fallback_source: 'scheduling_xlsx',
    retryable: false,
  },
};

/* ------------------------------------------------------------------ *
 * 端点与配置
 * ------------------------------------------------------------------ */

/** 排台台次接口路径。 */
export const SCHEDULING_CASES_PATH = '/api/v1/surgery-cases';

/** 分页包装键白名单：厂商常用的几种「列表字段名」。 */
export const SCHEDULING_API_WRAPPER_KEYS = ['items', 'data', 'list', 'rows', 'records'] as const;

/** 排台接口配置（全部来自环境变量）。 */
export interface SchedulingApiConfig {
  /** 排台系统根地址。 */
  baseUrl: string;
  /** 排台接口令牌（Bearer）。 */
  token: string;
  /** 受信排台根；只有同源地址才允许附带凭据。 */
  trustedRoot: string;
  /** 单请求超时（毫秒）。 */
  timeoutMs: number;
  /** 最多翻几页。 */
  maxPages: number;
  /** 每页条数。 */
  pageSize: number;
  /** 5xx / 网络中断的自动重试次数（不含首次）。 */
  maxRetries: number;
  /** 重试退避基数（毫秒），第 n 次退避 = base × 2^(n-1)。 */
  retryBaseMs: number;
}

/** 读配置的结果：要么拿到完整配置，要么给出缺哪几项。 */
export type SchedulingApiConfigResult =
  | { ok: true; config: SchedulingApiConfig }
  | { ok: false; code: SchedulingApiErrorCode; message: string; missing: string[] };

function readPositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt((raw ?? '').trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * 从环境变量读排台接口配置。
 *
 * 凭据只在这里出现一次，且只从环境变量读——不入库、不进日志、不写进报告产物。
 */
export function readSchedulingApiConfig(env: NodeJS.ProcessEnv = process.env): SchedulingApiConfigResult {
  const missing: string[] = [];
  const baseUrl = (env.OR_SCHEDULING_BASE_URL ?? '').trim();
  const token = (env.OR_SCHEDULING_TOKEN ?? '').trim();
  if (baseUrl === '') missing.push('OR_SCHEDULING_BASE_URL');
  if (token === '') missing.push('OR_SCHEDULING_TOKEN');

  if (baseUrl !== '') {
    let parsed: URL | null = null;
    try {
      parsed = new URL(baseUrl);
    } catch {
      parsed = null;
    }
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      return {
        ok: false,
        code: 'SCHEDULING_API_CONFIG',
        message: `OR_SCHEDULING_BASE_URL「${baseUrl}」不是合法的 http(s) 地址。`,
        missing: ['OR_SCHEDULING_BASE_URL'],
      };
    }
  }

  if (missing.length > 0) {
    return {
      ok: false,
      code: 'SCHEDULING_API_CONFIG',
      message: `排台接口配置不完整，缺少：${missing.join('、')}。`,
      missing,
    };
  }

  const trustedRoot = (env.OR_SCHEDULING_TRUSTED_ROOT ?? '').trim() || baseUrl;

  return {
    ok: true,
    config: {
      baseUrl: baseUrl.replace(/\/+$/, ''),
      token,
      trustedRoot,
      timeoutMs: readPositiveInt(env.OR_SCHEDULING_TIMEOUT_MS, 8000),
      maxPages: readPositiveInt(env.OR_SCHEDULING_API_MAX_PAGES, 20),
      pageSize: readPositiveInt(env.OR_SCHEDULING_API_PAGE_SIZE, 200),
      maxRetries: readPositiveInt(env.OR_SCHEDULING_API_MAX_RETRIES, 2),
      retryBaseMs: readPositiveInt(env.OR_SCHEDULING_API_RETRY_BASE_MS, 200),
    },
  };
}

/* ------------------------------------------------------------------ *
 * 响应形状解析
 * ------------------------------------------------------------------ */

/** 解析出来的响应形状。 */
export interface SchedulingApiPayload {
  /** 顶层数组 还是 分页包装。 */
  shape: 'array' | 'paginated';
  /** 这一页的原始条目（未归一）。 */
  items: unknown[];
  /** 排台侧声明的总数；顶层数组时等于本次收到的条数。 */
  total: number | null;
  /** 用到的包装键（顶层数组为 null）。 */
  wrapper_key: string | null;
}

function readTotal(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.floor(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * 解析排台接口的响应体。
 *
 * 认不出形状时返回 null（调用方据此报 `SCHEDULING_API_BAD_RESPONSE`），
 * **不猜**——把 HTML 错误页当数组读，只会造出一批空台次。
 */
export function parseSchedulingApiPayload(body: unknown): SchedulingApiPayload | null {
  if (Array.isArray(body)) {
    return { shape: 'array', items: body, total: body.length, wrapper_key: null };
  }
  if (typeof body !== 'object' || body === null) return null;

  const record = body as Record<string, unknown>;
  for (const key of SCHEDULING_API_WRAPPER_KEYS) {
    const value = record[key];
    if (Array.isArray(value)) {
      return { shape: 'paginated', items: value, total: readTotal(record.total), wrapper_key: key };
    }
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 请求地址
 * ------------------------------------------------------------------ */

/**
 * 拼排台台次接口的完整地址。
 *
 * 分页参数**每次都带上**：只依赖服务端默认页长，翻页就会跳条（第一页 20 条、
 * 第二页按 200 条算，中间的 180 条永远取不到）。每页条数与翻页上限都可配置。
 */
export function buildSchedulingCasesUrl(
  baseUrl: string,
  range: CaseDateRange,
  page: number,
  pageSize: number,
): string {
  const base = baseUrl.replace(/\/+$/, '');
  const url = new URL(`${base}${SCHEDULING_CASES_PATH}`);
  const fromDay = range.from.slice(0, 10);
  const toDay = range.to.slice(0, 10);
  url.searchParams.set('date', fromDay);
  if (fromDay !== toDay) {
    // 跨天窗口才带起止时刻；单日只给 date，避免厂商那边按字面量比对时认不出。
    url.searchParams.set('from', range.from);
    url.searchParams.set('to', range.to);
  }
  url.searchParams.set('page', String(page));
  url.searchParams.set('pageSize', String(pageSize));
  return url.toString();
}

/* ------------------------------------------------------------------ *
 * 诊断
 * ------------------------------------------------------------------ */

/** 一次取数的诊断（写进报告，供信息科对着改接口）。 */
export interface SchedulingApiDiagnostics {
  /** 排台系统根地址（不含令牌）。 */
  base_url: string;
  /** 受信排台根。 */
  trusted_root: string;
  /** 接口路径。 */
  endpoint: string;
  /** 逐次请求的记录（不含令牌，只落是否带凭据）。 */
  requests: Array<{
    url: string;
    page: number;
    status: number | null;
    duration_ms: number;
    authorized: boolean;
    attempts: number;
  }>;
  /** 请求总次数（含重试）。 */
  request_count: number;
  /** 翻了几页。 */
  pages_fetched: number;
  /** 响应形状。 */
  shape: 'array' | 'paginated' | null;
  /** 包装键。 */
  wrapper_key: string | null;
  /** 排台侧声明的总数。 */
  reported_total: number | null;
  /** 实际收到的条目数（归一化之前）。 */
  received_item_count: number;
  /** 产出完整台次记录的行数。 */
  case_count: number;
  /** 降级行数。 */
  degraded_count: number;
  /** 是否因为翻页上限而被截断。 */
  truncated: boolean;
  /** 截断时少收了多少条。 */
  missing_by_truncation: number;
  /** 每页条数上限。 */
  page_size: number;
  /** 翻页上限。 */
  max_pages: number;
  /** 自动重试次数上限。 */
  max_retries: number;
  /** 实际重试了几次。 */
  retry_count: number;
  /** 当天没有台次（空态，不是错误）。 */
  empty: boolean;
  /** 空态文案。 */
  empty_state: string | null;
  /** 需要人知道的告警。 */
  warnings: string[];
  /** 源里实际出现的列名。 */
  source_columns: string[];
  /** 列名 → 规范字段的映射结果。 */
  column_mapping: Array<{ column: string; field: CaseField | null }>;
  /** 认不出的列。 */
  unmapped_columns: string[];
  /** 源里没有的规范字段。 */
  missing_fields: CaseField[];
  /** 因源缺列而按未知处理的维度（值为 null，不猜值）。 */
  unknown_dimensions: CaseField[];
}

/* ------------------------------------------------------------------ *
 * HTTP 替身形态（与写回侧一致：最小化，便于注入）
 * ------------------------------------------------------------------ */

/** 最小化的 AbortSignal 形态。 */
export interface SchedulingAbortSignalLike {
  readonly aborted: boolean;
  addEventListener(type: 'abort', listener: () => void): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

/** 最小化的 AbortController 形态。 */
export interface SchedulingAbortControllerLike {
  readonly signal: SchedulingAbortSignalLike;
  abort(reason?: unknown): void;
}

/** 最小化的 HTTP 响应形态。 */
export interface SchedulingHttpResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}

/** 最小化的 fetch 形态。 */
export type SchedulingFetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: SchedulingAbortSignalLike;
  },
) => Promise<SchedulingHttpResponseLike>;

/** 适配器内部抛的带错误码的异常。 */
export class SchedulingApiError extends Error {
  readonly code: SchedulingApiErrorCode;
  readonly status: number | null;
  readonly detail: string;

  constructor(code: SchedulingApiErrorCode, message: string, status: number | null, detail = '') {
    super(message);
    this.name = 'SchedulingApiError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

/* ------------------------------------------------------------------ *
 * 适配器
 * ------------------------------------------------------------------ */

export interface SchedulingApiAdapterOptions {
  /** 环境变量来源（测试可注入）。 */
  env?: NodeJS.ProcessEnv;
  /** fetch 实现（测试可注入替身）。 */
  fetchImpl?: SchedulingFetchLike;
  /** 结构化日志器。 */
  logger?: StructuredLogger;
  /** 取时函数（测试可注入，返回毫秒）。 */
  now?: () => number;
  /** 等待函数（测试可注入，避免退避真的睡）。 */
  sleep?: (ms: number) => Promise<void>;
}

/** 院内排台正式接口适配器。 */
export class SchedulingApiAdapter implements CaseSourceAdapter {
  readonly sourceId = 'scheduling_api' as const;
  readonly sourceLabel = '排台正式接口';

  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: SchedulingFetchLike | undefined;
  private readonly logger: StructuredLogger;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: SchedulingApiAdapterOptions = {}) {
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl;
    this.logger = options.logger ?? silentLogger;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  }

  /** 取指定时间窗的台次。 */
  async fetchCases(range: CaseDateRange): Promise<CaseFetchResult> {
    const configResult = readSchedulingApiConfig(this.env);
    if (!configResult.ok) {
      this.logger.warn('scheduling_api.config_missing', { missing: configResult.missing });
      return this.restrictedResult(range, configResult.code, configResult.message, {
        detail: `缺少环境变量：${configResult.missing.join('、')}`,
      });
    }
    const config = configResult.config;

    const fetchImpl = this.fetchImpl ?? (globalThis as unknown as { fetch?: SchedulingFetchLike }).fetch;
    if (typeof fetchImpl !== 'function') {
      return this.restrictedResult(
        range,
        'SCHEDULING_API_CONFIG',
        '当前运行时没有可用的 fetch，无法访问排台正式接口。',
        { detail: 'globalThis.fetch 不可用' },
      );
    }

    const diagnostics: SchedulingApiDiagnostics = {
      base_url: config.baseUrl,
      trusted_root: config.trustedRoot,
      endpoint: SCHEDULING_CASES_PATH,
      requests: [],
      request_count: 0,
      pages_fetched: 0,
      shape: null,
      wrapper_key: null,
      reported_total: null,
      received_item_count: 0,
      case_count: 0,
      degraded_count: 0,
      truncated: false,
      missing_by_truncation: 0,
      page_size: config.pageSize,
      max_pages: config.maxPages,
      max_retries: config.maxRetries,
      retry_count: 0,
      empty: false,
      empty_state: null,
      warnings: [],
      source_columns: [],
      column_mapping: [],
      unmapped_columns: [],
      missing_fields: [],
      unknown_dimensions: [],
    };

    const rawRows: unknown[] = [];
    let page = 1;

    try {
      while (true) {
        const url = buildSchedulingCasesUrl(config.baseUrl, range, page, config.pageSize);

        // 受信根判定（fail-closed）：地址不在受信排台根内就不发请求，更不发令牌。
        const headers: Record<string, string> = {
          Accept: 'application/json',
          ...buildSchedulingAuthHeaders(url, {
            trustedRoot: config.trustedRoot,
            token: config.token,
            relativeBase: config.baseUrl,
          }),
        };
        if (!hasSchedulingCredentials(headers)) {
          return this.restrictedResult(
            range,
            'SCHEDULING_API_CONFIG',
            '排台系统地址不在受信根内，令牌不会随请求发出，本次台次改从排台每日导出文件取。',
            { detail: `trusted_root=${config.trustedRoot || 'unset'}` },
            diagnostics,
          );
        }

        const response = await this.requestWithRetry(fetchImpl, url, headers, config, diagnostics);
        const payload = parseSchedulingApiPayload(response.body);
        if (payload === null) {
          this.logger.warn('scheduling_api.bad_response', { status: response.status, page });
          return this.restrictedResult(
            range,
            'SCHEDULING_API_BAD_RESPONSE',
            `排台接口第 ${page} 页的响应认不出（既不是数组，也不是带列表字段的包装），` +
              '本次台次改从排台每日导出文件取。',
            { detail: response.raw.slice(0, 200), status: response.status },
            diagnostics,
          );
        }

        diagnostics.shape = payload.shape;
        diagnostics.wrapper_key = payload.wrapper_key;
        rawRows.push(...payload.items);
        diagnostics.pages_fetched += 1;
        diagnostics.received_item_count = rawRows.length;

        if (payload.total === null) {
          // 响应没给总数：拿到的就是全部，不再翻页。
          break;
        }
        diagnostics.reported_total = payload.total;

        if (rawRows.length >= payload.total) break;

        if (diagnostics.pages_fetched >= config.maxPages) {
          diagnostics.truncated = true;
          diagnostics.missing_by_truncation = Math.max(0, payload.total - rawRows.length);
          diagnostics.warnings.push(
            `已到翻页上限 ${config.maxPages} 页，仍有 ${diagnostics.missing_by_truncation} 条没取回` +
              '（本轮已读到的台次照常使用，不做静默截断）；' +
              '请调大 OR_SCHEDULING_API_MAX_PAGES 或 OR_SCHEDULING_API_PAGE_SIZE。',
          );
          break;
        }
        page += 1;
      }

      // 顶层数组 + 条数正好等于每页条数：可能还有没取回的页，如实告警，不假装取全了。
      if (
        diagnostics.shape === 'array' &&
        diagnostics.received_item_count === config.pageSize &&
        diagnostics.received_item_count > 0
      ) {
        diagnostics.warnings.push(
          `排台接口返回的是顶层数组且条数正好等于每页条数（${config.pageSize}），` +
            '无法判断是否还有后续页；若当日台次明显偏多，请改用带 total 的分页包装接口' +
            '或调大 OR_SCHEDULING_API_PAGE_SIZE。',
        );
      }

      // 一条都没读到：这是**空态**不是错误，更不是「字段改名」。
      // （空响应里没有任何列，若拿去做「关键列是否齐」的检查，会把「今天没排台」
      //   误报成「厂商改了字段」——那是两回事，现场要走的路也不同。）
      if (rawRows.length === 0) {
        diagnostics.empty = true;
        diagnostics.empty_state =
          `排台系统在 ${range.from.slice(0, 10)} 没有返回台次` +
          '（当天确实没有排台时属正常；若确认有排台，请核对排台日的筛选条件与接口地址）。';
        this.logger.info('scheduling_api.empty', {
          pages: diagnostics.pages_fetched,
          shape: diagnostics.shape,
        });
        return {
          source: this.sourceId,
          source_label: this.sourceLabel,
          range,
          cases: [],
          degraded: [],
          missing_columns: [],
          source_columns: [],
          fetched_at: new Date(this.now()).toISOString(),
          source_restricted: false,
          restriction: null,
          diagnostics,
        } as CaseFetchResult & { diagnostics: SchedulingApiDiagnostics };
      }

      let batch;
      try {
        batch = normalizeCaseRows(rawRows, {
          sourceName: `排台接口 ${SCHEDULING_CASES_PATH}`,
        });
      } catch (error) {
        if (error instanceof CaseBatchRejectedError) {
          const missing = error.missing_columns;
          this.logger.warn('scheduling_api.critical_columns_missing', { missing });
          return this.restrictedResult(
            range,
            'SCHEDULING_API_COLUMN_MISSING',
            `排台接口返回的字段里认不出关键字段：${missing.join('、')}，` +
              '本次台次改从排台每日导出文件取，来源受限。',
            { detail: `缺失关键字段：${missing.join('、')}` },
            diagnostics,
          );
        }
        throw error;
      }

      // 源里没有的必填列 → 该维度记为未知（不猜值），行仍然产出。
      const missingFields = CASE_FIELDS.filter((field) => batch.missing_columns.includes(field));
      const unknownDimensions = CASE_REQUIRED_FIELDS.filter((field) =>
        missingFields.includes(field),
      );

      // 排台侧有时不按 date 过滤，这里再按时间窗兜一次底（不静默带出别的日子）。
      const fromIso = range.from;
      const toIso = range.to;
      const cases = batch.cases.filter((record) => inCaseWindow(record.scheduled_at, fromIso, toIso));
      const degraded = batch.degraded.filter((row) => {
        const at = row.values.scheduled_at;
        return at === null || at === undefined || inCaseWindow(at, fromIso, toIso);
      });

      const mapping = batch.source_columns.map((column) => ({
        column,
        field: resolveCaseColumn(column),
      }));

      diagnostics.case_count = cases.length;
      diagnostics.degraded_count = degraded.length;
      diagnostics.source_columns = batch.source_columns;
      diagnostics.column_mapping = mapping;
      diagnostics.unmapped_columns = mapping.filter((pair) => pair.field === null).map((pair) => pair.column);
      diagnostics.missing_fields = missingFields;
      diagnostics.unknown_dimensions = unknownDimensions;
      diagnostics.empty = cases.length === 0;
      diagnostics.empty_state =
        cases.length === 0
          ? `排台系统在 ${range.from.slice(0, 10)} 没有返回台次` +
            '（当天确实没有排台时属正常；若确认有排台，请核对排台日的筛选条件与接口地址）。'
          : null;

      this.logger.info('scheduling_api.fetched', {
        pages: diagnostics.pages_fetched,
        requests: diagnostics.request_count,
        received: diagnostics.received_item_count,
        cases: cases.length,
        degraded: degraded.length,
        shape: diagnostics.shape,
        truncated: diagnostics.truncated,
      });

      return {
        source: this.sourceId,
        source_label: this.sourceLabel,
        range,
        cases,
        degraded,
        missing_columns: batch.missing_columns,
        source_columns: batch.source_columns,
        fetched_at: new Date(this.now()).toISOString(),
        source_restricted: false,
        restriction: null,
        diagnostics,
      } as CaseFetchResult & { diagnostics: SchedulingApiDiagnostics };
    } catch (error) {
      const mapped = this.mapError(error);
      this.logger.warn('scheduling_api.failed', { code: mapped.code, status: mapped.status });
      return this.restrictedResult(
        range,
        mapped.code,
        SCHEDULING_API_DEGRADATIONS[mapped.code].message,
        { detail: mapped.detail, status: mapped.status },
        diagnostics,
      );
    }
  }

  /**
   * 发一次请求（5xx 与网络中断自动重试，退避指数增长）。
   *
   * 不重试的情况：401 / 403 / 404（重试也没用）、超时（交给调用方，避免一次取数
   * 拖成 3 倍超时）。
   */
  private async requestWithRetry(
    fetchImpl: SchedulingFetchLike,
    url: string,
    headers: Record<string, string>,
    config: SchedulingApiConfig,
    diagnostics: SchedulingApiDiagnostics,
  ): Promise<{ status: number; body: unknown; raw: string }> {
    let attempt = 0;
    let lastError: unknown = null;

    while (attempt <= config.maxRetries) {
      const started = this.now();
      const controller = this.createAbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, config.timeoutMs);

      try {
        const response = await fetchImpl(url, {
          method: 'GET',
          headers,
          signal: controller.signal,
        });
        const durationMs = this.now() - started;
        const text = await response.text();
        diagnostics.request_count += 1;
        diagnostics.requests.push({
          url,
          page: diagnostics.pages_fetched + 1,
          status: response.status,
          duration_ms: durationMs,
          authorized: hasSchedulingCredentials(headers),
          attempts: attempt + 1,
        });

        if (response.status >= 500) {
          lastError = new SchedulingApiError(
            'SCHEDULING_API_SERVER_ERROR',
            `排台接口返回 ${response.status}`,
            response.status,
            text.slice(0, 200),
          );
          if (attempt < config.maxRetries) {
            diagnostics.retry_count += 1;
            await this.sleep(config.retryBaseMs * 2 ** attempt);
            attempt += 1;
            continue;
          }
          throw lastError;
        }

        if (response.status === 401) {
          throw new SchedulingApiError(
            'SCHEDULING_API_UNAUTHORIZED',
            '排台接口令牌未通过校验（401）',
            response.status,
            text.slice(0, 200),
          );
        }
        if (response.status === 403) {
          throw new SchedulingApiError(
            'SCHEDULING_API_FORBIDDEN',
            '当前令牌无权读取台次（403）',
            response.status,
            text.slice(0, 200),
          );
        }
        if (response.status === 404) {
          throw new SchedulingApiError(
            'SCHEDULING_API_NOT_FOUND',
            '排台系统上找不到台次接口（404）',
            response.status,
            text.slice(0, 200),
          );
        }
        if (!response.ok) {
          throw new SchedulingApiError(
            'SCHEDULING_API_BAD_RESPONSE',
            `排台接口返回 ${response.status}`,
            response.status,
            text.slice(0, 200),
          );
        }

        return { status: response.status, body: this.parseBody(text), raw: text };
      } catch (error) {
        if (error instanceof SchedulingApiError) throw error;
        if (timedOut) {
          throw new SchedulingApiError(
            'SCHEDULING_API_TIMEOUT',
            `访问排台接口超时（${config.timeoutMs} 毫秒）`,
            null,
            error instanceof Error ? error.message : String(error),
          );
        }
        const isNetwork =
          error instanceof Error &&
          /ENOTFOUND|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|EPIPE|fetch failed/i.test(error.message);
        if (!isNetwork) {
          throw new SchedulingApiError(
            'SCHEDULING_API_NETWORK',
            '访问排台接口时出错',
            null,
            error instanceof Error ? error.message : String(error),
          );
        }
        lastError = error;
        if (attempt < config.maxRetries) {
          diagnostics.retry_count += 1;
          await this.sleep(config.retryBaseMs * 2 ** attempt);
          attempt += 1;
          continue;
        }
        throw new SchedulingApiError(
          'SCHEDULING_API_NETWORK',
          '连不上排台正式接口',
          null,
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastError instanceof SchedulingApiError
      ? lastError
      : new SchedulingApiError('SCHEDULING_API_NETWORK', '访问排台接口失败', null, String(lastError));
  }

  /** 解析响应体；不是合法 JSON 时按空体处理（形状认不出会另报 BAD_RESPONSE）。 */
  private parseBody(text: string): unknown {
    if (!text || !text.trim()) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  }

  /** 造一个 AbortController；运行时不支持时退回「无超时」。 */
  private createAbortController(): SchedulingAbortControllerLike {
    const ctor = (
      globalThis as unknown as { AbortController?: new () => SchedulingAbortControllerLike }
    ).AbortController;
    if (!ctor) {
      return {
        signal: {
          aborted: false,
          addEventListener: () => {},
          removeEventListener: () => {},
        },
        abort: () => {},
      };
    }
    return new ctor();
  }

  /** 把异常映射成院内口径的错误码。 */
  private mapError(error: unknown): {
    code: SchedulingApiErrorCode;
    status: number | null;
    detail: string;
  } {
    if (error instanceof SchedulingApiError) {
      return { code: error.code, status: error.status, detail: error.detail };
    }
    if (error instanceof Error && /ENOTFOUND|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|EPIPE/i.test(error.message)) {
      return { code: 'SCHEDULING_API_NETWORK', status: null, detail: error.message };
    }
    return {
      code: 'SCHEDULING_API_NETWORK',
      status: null,
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  /** 构造「整路受限」的结果：台次列表为空，但受限原因、原始状态码与建议动作都在。 */
  private restrictedResult(
    range: CaseDateRange,
    code: SchedulingApiErrorCode,
    message: string,
    extra: { detail?: string; status?: number | null } = {},
    diagnostics?: SchedulingApiDiagnostics,
  ): CaseFetchResult {
    const degradation = SCHEDULING_API_DEGRADATIONS[code];
    const restriction: CaseSourceRestriction = {
      code,
      badge: degradation.badge,
      message,
      action: degradation.action,
      scope: degradation.scope,
      fallback_source: degradation.fallback_source,
      original_error_code: extra.status ?? null,
      detail: extra.detail ?? null,
    };
    if (diagnostics) {
      diagnostics.case_count = 0;
      diagnostics.degraded_count = 0;
    }
    return {
      source: this.sourceId,
      source_label: this.sourceLabel,
      range,
      cases: [],
      degraded: [],
      missing_columns: [],
      source_columns: diagnostics?.source_columns ?? [],
      fetched_at: new Date(this.now()).toISOString(),
      source_restricted: true,
      restriction,
      ...(diagnostics ? { diagnostics } : {}),
    } as CaseFetchResult & { diagnostics?: SchedulingApiDiagnostics };
  }
}

/** 从环境变量装配一个排台接口适配器（服务端与 CLI 共用同一装配口）。 */
export function createSchedulingApiAdapter(
  options: SchedulingApiAdapterOptions = {},
): SchedulingApiAdapter {
  return new SchedulingApiAdapter(options);
}

/**
 * 归一后的排台时刻是否落在时间窗内。
 *
 * 与只读视图那一路同一口径：归一后的时刻都是 `+08:00` 的 ISO8601 字面量，
 * 可按字面比较。
 */
export function inCaseWindow(scheduledAt: string, from: string, to: string): boolean {
  return scheduledAt >= from && scheduledAt < to;
}
