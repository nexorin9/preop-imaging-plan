/**
 * 归档（DICOMweb）出站客户端：QIDO-RS 检索 / WADO-RS 元数据 / WADO-RS rendered 像素。
 *
 * 这是本产品「检索 → 载入 → 排版 → 量测 → 序列化」主路径的第一段，源产品主路径对应
 * github_ref/viewers/extensions/default/src/DicomWebDataSource/retrieveRendered.ts 与
 * github_ref/viewers/platform/core/src/DICOMWeb/index.js（getAuthorizationHeader 的凭据挂载语义）。
 *
 * 关键纪律：
 * - 凭据只发往受信归档根（auth.ts 是唯一写 Authorization 的地方）；
 * - 每个请求都带 AbortSignal 超时，超时抛 DICOMWEB_TIMEOUT 而不是挂起；
 * - 失败一律带错误码与中文降级说明，不静默返回空列表（空列表会伪装成「没有片子」）。
 */

import { buildAuthHeaders, hasCredentials, isTrustedArchiveUrl } from './auth.ts';
import { DicomwebError, mapHttpStatus } from './errors.ts';
import type { RawRecord } from './metadata.ts';
import { resolveArchivePatientId } from './patientId.ts';
import type { PatientIdResolution } from './patientId.ts';
import { maskIdentifier, silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';

/** 最小化的 AbortSignal 形态（避免依赖 DOM/Node 类型声明）。 */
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
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** 最小化的 fetch 形态（真实 fetch 可直接赋值，测试可注入替身）。 */
export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignalLike },
) => Promise<HttpResponseLike>;

/** 取全局 AbortController（Node 18+ 内置）。 */
function createAbortController(): AbortControllerLike {
  const ctor = (globalThis as unknown as { AbortController?: new () => AbortControllerLike })
    .AbortController;
  if (!ctor) {
    throw new DicomwebError('DICOMWEB_CONFIG', {
      message: '当前运行时缺少 AbortController，无法为归档请求设置超时。',
    });
  }
  return new ctor();
}

export interface DicomwebClientOptions {
  /** 归档服务根地址，例如 https://archive.internal.example/dicom-web */
  baseUrl?: string;
  /** 归档访问令牌；只从环境变量读，不入库、不入日志。 */
  token?: string;
  /** 受信归档根；默认取 baseUrl 的 origin。 */
  trustedRoot?: string;
  /** 单请求超时（毫秒）；默认取环境变量 DICOMWEB_TIMEOUT_MS。 */
  timeoutMs?: number;
  /** fetch 实现（测试可注入替身）。 */
  fetchImpl?: FetchLike;
  /** 结构化日志器。 */
  logger?: StructuredLogger;
  /** 住院号 → 归档 PatientID 对照表。 */
  patientIdMap?: Record<string, string>;
  /** 归档 PatientID 统一前缀。 */
  patientIdPrefix?: string;
  /** 401 / 403 时的重新授权回调（对齐源产品的 handleUnauthenticated）。 */
  onUnauthenticated?: () => void;
  /** 取时函数（测试可注入）。 */
  now?: () => number;
}

export interface RequestOptions {
  /** 外部取消信号。 */
  signal?: AbortSignalLike;
  /** 覆盖本次请求的超时时间。 */
  timeoutMs?: number;
}

/** WADO-RS rendered 拿回的像素。 */
export interface RenderedInstance {
  contentType: string;
  byteLength: number;
  bytes: Uint8Array;
}

/** 直链渲染的结果：不受信时只回 URL，不代为抓取、不附凭据。 */
export interface RenderedUrlResult {
  url: string;
  fetched: boolean;
  authorized: boolean;
}

const DEFAULT_TIMEOUT_MS = 8000;

/** 去掉 baseUrl 末尾的斜杠，避免拼出双斜杠。 */
function trimBase(url: string): string {
  return url.replace(/\/+$/, '');
}

/** UID 等路径段做百分号编码。 */
function encodeSegment(value: string): string {
  return encodeURIComponent(value);
}

/**
 * 解析住院号 → 归档 PatientID 的对照表（环境变量 JSON 形态）。
 * 配错了不抛异常，退回空表（检索改走前缀或直连策略），不让一条配置错误拖垮整个服务。
 */
export function parsePatientIdMap(raw: string | undefined): Record<string, string> {
  if (!raw || !raw.trim()) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' && value.trim()) {
        out[key] = value.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

export class DicomwebClient {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly trustedRoot: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly logger: StructuredLogger;
  private readonly patientIdMap: Record<string, string>;
  private readonly patientIdPrefix: string;
  private readonly onUnauthenticated: (() => void) | undefined;
  private readonly now: () => number;

  constructor(options: DicomwebClientOptions = {}) {
    this.baseUrl = trimBase(options.baseUrl ?? process.env.DICOMWEB_BASE_URL ?? '');
    this.token = options.token ?? process.env.DICOMWEB_TOKEN;
    this.trustedRoot = options.trustedRoot ?? process.env.DICOMWEB_TRUSTED_ROOT ?? this.baseUrl;
    const timeoutFromEnv = Number.parseInt(process.env.DICOMWEB_TIMEOUT_MS ?? '', 10);
    this.timeoutMs =
      options.timeoutMs ??
      (Number.isFinite(timeoutFromEnv) && timeoutFromEnv > 0 ? timeoutFromEnv : DEFAULT_TIMEOUT_MS);
    this.fetchImpl = options.fetchImpl ?? ((globalThis as unknown as { fetch: FetchLike }).fetch);
    this.logger = options.logger ?? silentLogger;
    this.patientIdMap = options.patientIdMap ?? parsePatientIdMap(process.env.DICOMWEB_PATIENT_ID_MAP);
    this.patientIdPrefix = options.patientIdPrefix ?? process.env.DICOMWEB_PATIENT_ID_PREFIX ?? '';
    this.onUnauthenticated = options.onUnauthenticated;
    this.now = options.now ?? (() => Date.now());
  }

  /** 归档根地址。 */
  get archiveBaseUrl(): string {
    return this.baseUrl;
  }

  /** 住院号 → 归档 PatientID 的解析（供检索编排与界面提示共用）。 */
  resolvePatientId(encounterNo: string): PatientIdResolution {
    const resolution = resolveArchivePatientId(encounterNo, {
      mapping: this.patientIdMap,
      prefix: this.patientIdPrefix,
    });
    this.logger.info('archive_patient_id_resolved', {
      encounter_no: maskIdentifier(resolution.encounter_no),
      archive_patient_id: maskIdentifier(resolution.archive_patient_id),
      strategy: resolution.strategy,
    });
    return resolution;
  }

  /**
   * QIDO-RS 研究检索：按归档 PatientID 找该患者的检查清单。
   *
   * 对应源产品 retrieveStudyMetadata.js 的 searchForInstances，但检索键由「患者 + 日期」
   * 换成「住院号映射出来的归档 PatientID」。
   */
  async searchStudies(
    encounterNo: string,
    options: RequestOptions = {},
  ): Promise<{ studies: RawRecord[]; resolution: PatientIdResolution }> {
    const resolution = this.resolvePatientId(encounterNo);
    const url = `${this.baseUrl}/studies?PatientID=${encodeURIComponent(resolution.archive_patient_id)}`;
    const payload = await this.requestJson(url, 'qido-studies', options);
    const studies = Array.isArray(payload)
      ? (payload as RawRecord[])
      : Array.isArray((payload as RawRecord).studies)
        ? ((payload as RawRecord).studies as RawRecord[])
        : [];
    return { studies, resolution };
  }

  /** QIDO-RS 序列检索：某次检查下的序列清单。 */
  async searchSeries(studyUid: string, options: RequestOptions = {}): Promise<RawRecord[]> {
    const url = `${this.baseUrl}/studies/${encodeSegment(studyUid)}/series`;
    const payload = await this.requestJson(url, 'qido-series', options);
    return Array.isArray(payload) ? (payload as RawRecord[]) : [];
  }

  /** WADO-RS 元数据：某条序列下的实例清单。 */
  async fetchSeriesInstances(
    studyUid: string,
    seriesUid: string,
    options: RequestOptions = {},
  ): Promise<RawRecord[]> {
    const url = `${this.baseUrl}/studies/${encodeSegment(studyUid)}/series/${encodeSegment(seriesUid)}/instances`;
    const payload = await this.requestJson(url, 'wado-series-instances', options);
    return Array.isArray(payload) ? (payload as RawRecord[]) : [];
  }

  /** WADO-RS 元数据：单个实例。 */
  async fetchInstanceMetadata(
    studyUid: string,
    seriesUid: string,
    sopUid: string,
    options: RequestOptions = {},
  ): Promise<RawRecord> {
    const url = `${this.baseUrl}/studies/${encodeSegment(studyUid)}/series/${encodeSegment(seriesUid)}/instances/${encodeSegment(sopUid)}`;
    const payload = await this.requestJson(url, 'wado-instance-metadata', options);
    return (payload ?? {}) as RawRecord;
  }

  /** WADO-RS rendered：取回实例的像素（视图贴图用）。 */
  async fetchRenderedInstance(
    studyUid: string,
    seriesUid: string,
    sopUid: string,
    options: RequestOptions = {},
  ): Promise<RenderedInstance> {
    const url = `${this.baseUrl}/studies/${encodeSegment(studyUid)}/series/${encodeSegment(seriesUid)}/instances/${encodeSegment(sopUid)}/rendered`;
    return this.requestBinary(url, 'wado-rendered', options);
  }

  /**
   * WADO-RS frames：逐实例按层号取像素。
   *
   * 退化路径：不少归档不提供 rendered（整实例渲染）端点，只提供 frames。
   * 此时退回本方法，画面照样可用（见 degradation.ts 的 fetchRenderedWithFallback）。
   */
  async fetchRenderedFrame(
    studyUid: string,
    seriesUid: string,
    sopUid: string,
    frameNumber: number,
    options: RequestOptions = {},
  ): Promise<RenderedInstance> {
    const url = `${this.baseUrl}/studies/${encodeSegment(studyUid)}/series/${encodeSegment(seriesUid)}/instances/${encodeSegment(sopUid)}/frames/${frameNumber}`;
    return this.requestBinary(url, 'wado-rendered-frame', options);
  }

  /**
   * 直链渲染：归档在响应里给出的直链地址。
   *
   * 对齐源产品 fetchRenderedURL：URL 不在受信归档根内时**只把 URL 原样返回**——
   * 既不代为抓取，也不附带凭据（源产品的早退分支，语义是「不替不可信的目标背书」）。
   */
  async fetchRenderedUrl(url: string, options: RequestOptions = {}): Promise<RenderedUrlResult> {
    if (!isTrustedArchiveUrl(url, this.trustedRoot, this.baseUrl || undefined)) {
      this.logger.warn('archive_rendered_url_untrusted', {
        origin: (() => {
          try {
            return new URL(url).origin;
          } catch {
            return 'unparsable';
          }
        })(),
        trusted_root: this.trustedRoot || 'unset',
        authorized: false,
      });
      return { url, fetched: false, authorized: false };
    }
    await this.requestBinary(url, 'wado-rendered-direct', options);
    return { url, fetched: true, authorized: true };
  }

  /** 发起 GET 并解析 JSON。 */
  private async requestJson(url: string, kind: string, options: RequestOptions): Promise<unknown> {
    const response = await this.request(url, kind, options, 'application/dicom+json, application/json');
    const text = await response.text();
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw new DicomwebError('DICOMWEB_BAD_RESPONSE', {
        httpStatus: response.status,
        detail: `响应不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  /** 发起 GET 并取回二进制。 */
  private async requestBinary(
    url: string,
    kind: string,
    options: RequestOptions,
  ): Promise<RenderedInstance> {
    const response = await this.request(url, kind, options, 'image/*, application/octet-stream');
    const buffer = await response.arrayBuffer();
    const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
    return {
      contentType,
      byteLength: buffer.byteLength,
      bytes: new Uint8Array(buffer),
    };
  }

  /**
   * 统一出站调用：受信根判定 → 超时 → 状态码分类 → 结构化日志。
   */
  private async request(
    url: string,
    kind: string,
    options: RequestOptions,
    accept: string,
  ): Promise<HttpResponseLike> {
    if (!this.baseUrl) {
      throw new DicomwebError('DICOMWEB_CONFIG', {
        message: '未配置 DICOMWEB_BASE_URL，无法检索归档影像。',
      });
    }
    if (typeof this.fetchImpl !== 'function') {
      throw new DicomwebError('DICOMWEB_CONFIG', {
        message: '当前运行时没有可用的 fetch，无法检索归档影像。',
      });
    }

    const headers: Record<string, string> = {
      Accept: accept,
      ...buildAuthHeaders(url, {
        trustedRoot: this.trustedRoot,
        token: this.token,
        relativeBase: this.baseUrl,
      }),
    };
    const authorized = hasCredentials(headers);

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
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      const durationMs = this.now() - started;
      this.logger.info('dicomweb_request', {
        kind,
        status: response.status,
        duration_ms: durationMs,
        authorized,
        timeout_ms: timeoutMs,
      });
      if (!response.ok) {
        const code = mapHttpStatus(response.status);
        if (code === 'DICOMWEB_UNAUTHORIZED' || code === 'DICOMWEB_FORBIDDEN') {
          this.onUnauthenticated?.();
        }
        const detail = await this.readDetail(response);
        this.logger.warn('dicomweb_error', { kind, status: response.status, code });
        throw new DicomwebError(code, { httpStatus: response.status, detail });
      }
      return response;
    } catch (error) {
      if (error instanceof DicomwebError) {
        throw error;
      }
      if (timedOut) {
        this.logger.warn('dicomweb_error', { kind, code: 'DICOMWEB_TIMEOUT', timeout_ms: timeoutMs });
        throw new DicomwebError('DICOMWEB_TIMEOUT', {
          message: `归档服务响应超时（超过 ${timeoutMs} 毫秒），本次台次影像未就绪。`,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      if (options.signal?.aborted) {
        this.logger.warn('dicomweb_error', { kind, code: 'DICOMWEB_ABORTED' });
        throw new DicomwebError('DICOMWEB_ABORTED', {
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      this.logger.error('dicomweb_error', { kind, code: 'DICOMWEB_NETWORK' });
      throw new DicomwebError('DICOMWEB_NETWORK', {
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  /** 读取响应体摘要（截断，避免把大段报文写进日志）。 */
  private async readDetail(response: HttpResponseLike): Promise<string | undefined> {
    try {
      const text = await response.text();
      return text.slice(0, 200);
    } catch {
      return undefined;
    }
  }
}

/** 从环境变量装配一个客户端（服务端与 CLI 共用同一装配口）。 */
export function createDicomwebClient(options: DicomwebClientOptions = {}): DicomwebClient {
  return new DicomwebClient(options);
}
