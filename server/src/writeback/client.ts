/**
 * 写回客户端：把术者确认过的方案挂回院内排台业务系统。
 *
 * 这是本产品「检索 → 载入 → 排版 → 量测 → 序列化 → **写回**」主路径的写入侧。
 * 源产品（`github_ref/viewers/platform/core/src/services/index.ts` 注册的 `MeasurementService`）
 * 的写回终点是**自依赖的 PACS 归档**（STOW-RS 推 DICOM SR），不认台次、不认住院号、
 * 不认版本、更不认 `Idempotency-Key`——所以「台次 + 版本 + 幂等键 + 回执」这一整套
 * 是本产品**新建**的院内排台对接层，不是把源产品的写回端点换个地址。
 *
 * 可借的是源产品两处做法：
 * - 出站调用统一走一个客户端 + 统一鉴权挂载点
 *   （对齐 `platform/core/src/DICOMWeb/index.js` 的 `getAuthorizationHeader`）；
 * - 凭据只发往受信根、不随 URL 外泄
 *   （对齐 `extensions/default/src/DicomWebDataSource/retrieveRendered.ts` 的 `isTrustedWadoURL`）。
 *
 * 纪律：
 * - 目标地址**只由配置拼出来**，不接受方案对象里带 URL（避免凭据被指到别处）；
 * - 凭据只从环境变量读，不入库、不入日志、不进 `.env.example`；
 * - 幂等键由台次与版本派生，版本取自方案对象；
 * - 写回失败一律带错误码与「条目去哪了」的口径，**不静默丢条目**。
 */

import { buildSchedulingAuthHeaders, hasSchedulingCredentials } from './auth.ts';
import { buildWritebackRequestPlan } from './body.ts';
import { WritebackError, mapWritebackStatus } from './errors.ts';
import type { WritebackFieldError } from './errors.ts';
import { normalizePlanPayload } from './fieldAliases.ts';
import { readAcceptedAtFromBody, readFieldErrorsFromBody, readReceiptCodeFromBody } from './receipts.ts';
import { maskIdentifier, silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';

/** 最小化的 AbortSignal 形态。 */
export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener(type: 'abort', listener: () => void): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

/** 最小化的 AbortController 形态。 */
export interface AbortControllerLike {
  readonly signal: AbortSignalLike;
  abort(reason?: unknown): void;
}

/** 最小化的 HTTP 响应形态。 */
export interface HttpResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}

/** 最小化的 fetch 形态。 */
export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignalLike },
) => Promise<HttpResponseLike>;

/** 写回路径（排台侧接口）。 */
export const WRITEBACK_PATH = '/api/v1/surgery-plans';

function createAbortController(): AbortControllerLike {
  const ctor = (globalThis as unknown as { AbortController?: new () => AbortControllerLike })
    .AbortController;
  if (!ctor) {
    throw new WritebackError('WRITEBACK_CONFIG', {
      message: '当前运行时缺少 AbortController，无法为写回请求设置超时。',
    });
  }
  return new ctor();
}

export interface WritebackClientOptions {
  /** 排台系统根地址；默认取环境变量 OR_SCHEDULING_BASE_URL。 */
  baseUrl?: string;
  /** 排台接口令牌（Bearer）；默认取环境变量 OR_SCHEDULING_TOKEN。 */
  token?: string;
  /** 受信排台根；默认取 baseUrl。凭据只发往同源地址。 */
  trustedRoot?: string;
  /** 单请求超时（毫秒）；默认取环境变量 OR_SCHEDULING_TIMEOUT_MS。 */
  timeoutMs?: number;
  /** fetch 实现（测试可注入替身）。 */
  fetchImpl?: FetchLike;
  /** 结构化日志器。 */
  logger?: StructuredLogger;
  /** 取时函数（测试可注入）。 */
  now?: () => number;
}

export interface WritebackRequestOptions {
  /** 外部取消信号。 */
  signal?: AbortSignalLike;
  /** 覆盖本次请求的超时时间。 */
  timeoutMs?: number;
}

/** 写回结果。 */
export interface WritebackResult {
  /** 是否已挂回台次（2xx 或 409 幂等冲突都算挂回）。 */
  ok: boolean;
  /** 排台侧返回的 HTTP 状态码。 */
  http_status: number;
  /** 是否是幂等冲突（409）：排台侧已有同一份方案，本次未新建。 */
  duplicate: boolean;
  /** 排台侧回执号（写回成功的凭据）。 */
  receipt_code: string | null;
  /** 排台侧受理时间。 */
  accepted_at: string | null;
  /** 本次使用的幂等键。 */
  idempotency_key: string;
  /** 排台侧返回的响应体（已解析；非 JSON 时为 null）。 */
  body: unknown;
}

const DEFAULT_TIMEOUT_MS = 8000;

function trimBase(url: string): string {
  return url.replace(/\/+$/, '');
}

export class WritebackClient {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly trustedRoot: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly logger: StructuredLogger;
  private readonly now: () => number;

  constructor(options: WritebackClientOptions = {}) {
    this.baseUrl = trimBase(options.baseUrl ?? process.env.OR_SCHEDULING_BASE_URL ?? '');
    this.token = options.token ?? process.env.OR_SCHEDULING_TOKEN;
    this.trustedRoot = options.trustedRoot ?? process.env.OR_SCHEDULING_TRUSTED_ROOT ?? this.baseUrl;
    const timeoutFromEnv = Number.parseInt(process.env.OR_SCHEDULING_TIMEOUT_MS ?? '', 10);
    this.timeoutMs =
      options.timeoutMs ??
      (Number.isFinite(timeoutFromEnv) && timeoutFromEnv > 0 ? timeoutFromEnv : DEFAULT_TIMEOUT_MS);
    this.fetchImpl = options.fetchImpl ?? ((globalThis as unknown as { fetch: FetchLike }).fetch);
    this.logger = options.logger ?? silentLogger;
    this.now = options.now ?? (() => Date.now());
  }

  /** 排台系统根地址。 */
  get schedulingBaseUrl(): string {
    return this.baseUrl;
  }

  /** 本次写回要打的完整地址（只由配置拼出，不接受调用方另给地址）。 */
  get writebackUrl(): string {
    return `${this.baseUrl}${WRITEBACK_PATH}`;
  }

  /**
   * 把一份方案写回院内排台系统。
   *
   * 入参可以是中文列名或英文列名的方案对象（`normalizePlanPayload` 先归一）；
   * 出参是排台侧回执（`receipt_code` 是「已挂回台次」的凭据）。
   *
   * 409 按幂等冲突处理：排台侧已有同一份方案（同一幂等键），**不新建、不报错**，
   * 返回首次结果——这是「同台次同版本重复提交不得产生第二份方案」（R9）的落点。
   */
  async postSurgeryPlan(
    rawPlan: unknown,
    options: WritebackRequestOptions = {},
  ): Promise<WritebackResult> {
    if (!this.baseUrl) {
      throw new WritebackError('WRITEBACK_CONFIG', {
        message: '未配置 OR_SCHEDULING_BASE_URL，无法把方案挂回排台系统。',
      });
    }
    if (typeof this.fetchImpl !== 'function') {
      throw new WritebackError('WRITEBACK_CONFIG', {
        message: '当前运行时没有可用的 fetch，无法把方案挂回排台系统。',
      });
    }

    const plan = normalizePlanPayload(rawPlan);
    const request = buildWritebackRequestPlan(plan);
    const url = this.writebackUrl;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...buildSchedulingAuthHeaders(url, {
        trustedRoot: this.trustedRoot,
        token: this.token,
        relativeBase: this.baseUrl,
      }),
      'Idempotency-Key': request.idempotency_key,
    };
    const authorized = hasSchedulingCredentials(headers);
    if (!this.token) {
      throw new WritebackError('WRITEBACK_CONFIG', {
        message: '未配置 OR_SCHEDULING_TOKEN，无法把方案挂回排台系统。',
      });
    }
    if (!authorized) {
      // 目标地址不在受信排台根内：宁可不发，也不把令牌发到别处。
      throw new WritebackError('WRITEBACK_CONFIG', {
        message: '排台系统地址不在受信根内，令牌不会随请求发出。',
        detail: `trusted_root=${this.trustedRoot || 'unset'}`,
      });
    }

    const controller = createAbortController();
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onExternalAbort = (): void => controller.abort();
    options.signal?.addEventListener('abort', onExternalAbort);

    const started = this.now();
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(request.body),
        signal: controller.signal,
      });
      const durationMs = this.now() - started;
      const text = await response.text();
      const payload = this.parseBody(text);

      this.logger.info('writeback_request', {
        kind: 'surgery-plan',
        status: response.status,
        duration_ms: durationMs,
        authorized,
        idempotency_key: request.idempotency_key,
        case_id: maskIdentifier(plan.case_id),
        plan_version: plan.plan_version,
        entry_count: request.body.entries.length,
      });

      if (response.status === 409) {
        // 幂等冲突：排台侧已有同一份方案，不新建、不报错。
        this.logger.info('writeback_duplicate', {
          idempotency_key: request.idempotency_key,
          case_id: maskIdentifier(plan.case_id),
        });
        return {
          ok: true,
          http_status: response.status,
          duplicate: true,
          receipt_code: this.readReceiptCode(payload),
          accepted_at: this.readAcceptedAt(payload),
          idempotency_key: request.idempotency_key,
          body: payload,
        };
      }

      if (!response.ok) {
        const code = mapWritebackStatus(response.status);
        const fieldErrors = this.readFieldErrors(payload);
        this.logger.warn('writeback_error', {
          kind: 'surgery-plan',
          status: response.status,
          code,
          idempotency_key: request.idempotency_key,
        });
        throw new WritebackError(code, {
          httpStatus: response.status,
          detail: text.slice(0, 200),
          fieldErrors,
        });
      }

      const receiptCode = this.readReceiptCode(payload);
      if (!receiptCode) {
        // 2xx 但没有回执号：不能当作「已挂回台次」的凭据，写明让上层决定。
        this.logger.warn('writeback_receipt_missing', {
          idempotency_key: request.idempotency_key,
          status: response.status,
        });
      }
      return {
        ok: true,
        http_status: response.status,
        duplicate: false,
        receipt_code: receiptCode,
        accepted_at: this.readAcceptedAt(payload),
        idempotency_key: request.idempotency_key,
        body: payload,
      };
    } catch (error) {
      if (error instanceof WritebackError) {
        throw error;
      }
      if (timedOut) {
        this.logger.warn('writeback_error', {
          kind: 'surgery-plan',
          code: 'WRITEBACK_TIMEOUT',
          timeout_ms: timeoutMs,
        });
        throw new WritebackError('WRITEBACK_TIMEOUT', {
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      if (options.signal?.aborted) {
        this.logger.warn('writeback_error', { kind: 'surgery-plan', code: 'WRITEBACK_ABORTED' });
        throw new WritebackError('WRITEBACK_ABORTED', {
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      this.logger.error('writeback_error', { kind: 'surgery-plan', code: 'WRITEBACK_NETWORK' });
      throw new WritebackError('WRITEBACK_NETWORK', {
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  /** 解析响应体；不是合法 JSON 时按空体处理（回执号取不到，但状态码仍然说话）。 */
  private parseBody(text: string): unknown {
    if (!text || !text.trim()) {
      return null;
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  }

  /** 读回执号：排台侧可能写作 receipt_code 或 receiptCode。 */
  private readReceiptCode(payload: unknown): string | null {
    return readReceiptCodeFromBody(payload);
  }

  /** 读受理时间。 */
  private readAcceptedAt(payload: unknown): string | null {
    return readAcceptedAtFromBody(payload);
  }

  /** 读排台侧的逐字段驳回原因（4xx 时逐字段回报，不做笼统提示）。 */
  private readFieldErrors(payload: unknown): WritebackFieldError[] {
    return readFieldErrorsFromBody(payload);
  }
}

/** 从环境变量装配一个写回客户端（服务端与 CLI 共用同一装配口）。 */
export function createWritebackClient(options: WritebackClientOptions = {}): WritebackClient {
  return new WritebackClient(options);
}
