/**
 * 术前讨论结论回写出站客户端（R2 的真实协议路径）。
 *
 * 一句话职责：**把术前讨论结论按院内契约写回「病历 / 术前讨论」接口，
 * 并把回执里的 `consult_note_id` 拿回来**——没有这个号，结论就没记进病历。
 *
 * 为什么要有这一层（而不是把结论记在本产品自己的库里就算数）：
 * 条款写的是「术前讨论的结论应当**记入病历**」（国卫医发〔2018〕8号 ·
 * 八、术前讨论制度第 4 条）。记入病历 = 写进院内病历系统，
 * 那是一次**真实的业务状态变更**，必须走院内接口、拿真实回执。
 * 本产品自己存一份，只能证明「本产品记了」，不能证明「病历里有」。
 *
 * 协议口径：
 * - 方法与路径：`POST {CONSULT_NOTES_BASE_URL}/api/v1/consult-notes`；
 * - 凭据：`Authorization: Bearer $CONSULT_NOTES_TOKEN`（只从环境变量读，不落日志）；
 * - 幂等：`Idempotency-Key: consult/{case_id}/{plan_version}`；
 * - 回执凭据：响应体里的 `consult_note_id`（**缺它就不算记入**，见 `assertConsultNoteReceipt`）。
 *
 * 与排台写回（`writeback/client.ts`）的分工：
 * - 排台写回改的是**台次**（方案挂没挂回排台板），失败要进队列重投；
 * - 结论回写改的是**病历**（讨论结论有没有进病历），失败进**待写队列**，
 *   但**不阻断方案确认**——理由见 `rules/hints.ts` 的 R2 说明。
 *
 * 源产品对照：源产品（`github_ref/viewers/platform/core/src/services/index.ts`）
 * **没有这一层**——它管测量记录与像素取回，不认院内病历接口。
 * 本模块与 `rules/engine.ts`、`rules/hints.ts` 一起构成源产品没有的那一层
 * （见 spec.md §11「开源对照」）。
 */

import { buildSchedulingAuthHeaders, hasSchedulingCredentials } from './auth.ts';
import { maskIdentifier } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';
import { silentLogger } from '../observability/logger.ts';
import type { Granularity, PlanEntry } from '../domain/types.ts';

/** 院内病历 / 术前讨论接口路径。 */
export const CONSULT_NOTE_PATH = '/api/v1/consult-notes';

/** 结论回写的错误码。 */
export const CONSULT_NOTE_ERROR_CODES = [
  /** 配置缺失（地址 / 令牌 / fetch）。 */
  'CONSULT_NOTE_CONFIG',
  /** 请求超时。 */
  'CONSULT_NOTE_TIMEOUT',
  /** 外部取消。 */
  'CONSULT_NOTE_ABORTED',
  /** 网络不可达。 */
  'CONSULT_NOTE_NETWORK',
  /** 院内接口返回非 2xx。 */
  'CONSULT_NOTE_HTTP',
  /** 2xx 但回执缺 `consult_note_id`：契约不成立。 */
  'CONSULT_NOTE_CONTRACT',
] as const;

export type ConsultNoteErrorCode = (typeof CONSULT_NOTE_ERROR_CODES)[number];

/** 结论回写错误。 */
export class ConsultNoteError extends Error {
  readonly code: ConsultNoteErrorCode;
  readonly httpStatus: number | null;
  readonly detail: string | null;

  constructor(
    code: ConsultNoteErrorCode,
    options: { httpStatus?: number | null; detail?: string | null } = {},
  ) {
    super(`${code}：${options.detail ?? ''}`.trim());
    this.name = 'ConsultNoteError';
    this.code = code;
    this.httpStatus = options.httpStatus ?? null;
    this.detail = options.detail ?? null;
  }
}

/* ------------------------------------------------------------------ *
 * 请求体契约
 * ------------------------------------------------------------------ */

/** 结论回写体里的条目字段（字段规范与排台写回体分开：这里带结论，不带患者明细）。 */
export const CONSULT_NOTE_BODY_FIELDS = [
  'case_id',
  'encounter_no',
  'plan_version',
  'body_part',
  'operation_level',
  'surgeon_code',
  'conclusion',
  'entries',
  'idempotency_key',
] as const;

/** 结论回写体里的单条条目字段。 */
export const CONSULT_NOTE_ENTRY_FIELDS = [
  'param_name',
  'value',
  'unit',
  'series_instance_uid',
  'sop_instance_uid',
  'frame_number',
  'granularity',
] as const;

/** 构造结论回写体的入参。 */
export interface ConsultNotePayload {
  case_id: string;
  encounter_no: string;
  plan_version: number;
  body_part?: string | null;
  operation_level?: string | null;
  surgeon_code?: string | null;
  /** 术前讨论结论正文（术者写的结论，不是系统编的）。 */
  conclusion: string;
  /** 结论条目（方案条目投影；只带 UID 与测值，不带患者可识别明细）。 */
  entries: PlanEntry[];
}

/** 幂等键口径：`consult/{case_id}/{plan_version}`。 */
export function buildConsultNoteIdempotencyKey(caseId: string, planVersion: number): string {
  return `consult/${(caseId ?? '').trim()}/${planVersion}`;
}

/** 结论回写请求体（字段顺序固定，便于两边对表）。 */
export interface ConsultNoteBody {
  case_id: string;
  encounter_no: string;
  plan_version: number;
  body_part: string;
  operation_level: string;
  surgeon_code: string;
  conclusion: string;
  entries: Array<{
    param_name: string;
    value: number | null;
    unit: string;
    series_instance_uid: string;
    sop_instance_uid: string;
    frame_number: number | null;
    granularity: Granularity;
  }>;
  idempotency_key: string;
}

/** 按字段规范装配结论回写体。 */
export function buildConsultNoteBody(payload: ConsultNotePayload): ConsultNoteBody {
  const caseId = (payload.case_id ?? '').trim();
  const planVersion = payload.plan_version;
  return {
    case_id: caseId,
    encounter_no: (payload.encounter_no ?? '').trim(),
    plan_version: planVersion,
    body_part: (payload.body_part ?? '').trim(),
    operation_level: (payload.operation_level ?? '').trim(),
    surgeon_code: (payload.surgeon_code ?? '').trim(),
    conclusion: (payload.conclusion ?? '').trim(),
    entries: (payload.entries ?? []).map((entry) => ({
      param_name: entry.param_name,
      value: entry.value ?? null,
      unit: entry.unit,
      series_instance_uid: entry.series_instance_uid ?? '',
      sop_instance_uid: entry.sop_instance_uid ?? '',
      frame_number: entry.frame_number ?? null,
      granularity: entry.granularity,
    })),
    idempotency_key: buildConsultNoteIdempotencyKey(caseId, planVersion),
  };
}

/* ------------------------------------------------------------------ *
 * 回执契约校验
 * ------------------------------------------------------------------ */

/** 回执契约校验结论。 */
export interface ConsultNoteReceiptCheck {
  /** 这次回写算不算「已记入病历」。 */
  ok: boolean;
  /** 回执里的病历号（`consult_note_id`）。 */
  consult_note_id: string | null;
  /** 不成立时的原因（写清缺什么）。 */
  reason: string | null;
}

/**
 * 回执契约校验：**2xx（或 409 幂等冲突）且回执带 `consult_note_id` 才算已记入。**
 *
 * 三种不成立的情形分别写清：
 * - 回执里没有 `consult_note_id` → 院内接口没给凭据；
 * - `consult_note_id` 是空串 → 同上，但更明确是空值；
 * - 回执体不是 JSON → 拿不到凭据。
 */
export function assertConsultNoteReceipt(payload: unknown): ConsultNoteReceiptCheck {
  if (payload === null || typeof payload !== 'object') {
    return {
      ok: false,
      consult_note_id: null,
      reason: '院内接口的响应体不是可解析的 JSON：拿不到 consult_note_id，不能算已记入病历',
    };
  }
  const record = payload as Record<string, unknown>;
  const raw = record.consult_note_id ?? record.consultNoteId;
  const noteId = typeof raw === 'string' ? raw.trim() : '';
  if (noteId === '') {
    return {
      ok: false,
      consult_note_id: null,
      reason:
        '院内接口返回成功但回执里没有 consult_note_id：回执缺凭据就不能算已记入病历（结论按待写处理）',
    };
  }
  return { ok: true, consult_note_id: noteId, reason: null };
}

/* ------------------------------------------------------------------ *
 * 出站客户端
 * ------------------------------------------------------------------ */

export interface ConsultNoteFetchLike {
  (
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
  ): Promise<{
    status: number;
    ok: boolean;
    text(): Promise<string>;
  }>;
}

/** 结论回写结果。 */
export interface ConsultNoteResult {
  /** 是否已送达院内接口（2xx 或 409 幂等冲突都算送达）。 */
  ok: boolean;
  /** HTTP 状态码。 */
  http_status: number;
  /** 是否是幂等冲突（409）：院内已有同一份结论，本次未新建。 */
  duplicate: boolean;
  /** 回执里的病历号（**已记入病历的凭据**）。 */
  consult_note_id: string | null;
  /** 院内记录的记入时间。 */
  recorded_at: string | null;
  /** 本次使用的幂等键。 */
  idempotency_key: string;
  /** 回执契约校验结论（不成立时带原因）。 */
  receipt_check: ConsultNoteReceiptCheck;
}

export interface ConsultNoteClientOptions {
  /** 院内病历 / 术前讨论接口根地址；默认取环境变量 CONSULT_NOTES_BASE_URL。 */
  baseUrl?: string;
  /** 令牌（Bearer）；默认取环境变量 CONSULT_NOTES_TOKEN。 */
  token?: string;
  /** 受信根；默认取 baseUrl。凭据只发往同源地址。 */
  trustedRoot?: string;
  /** 单请求超时（毫秒）；默认取环境变量 CONSULT_NOTES_TIMEOUT_MS。 */
  timeoutMs?: number;
  /** fetch 实现（测试可注入替身）。 */
  fetchImpl?: ConsultNoteFetchLike;
  /** 结构化日志器。 */
  logger?: StructuredLogger;
}

const DEFAULT_TIMEOUT_MS = 8000;

export class ConsultNoteClient {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly trustedRoot: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: ConsultNoteFetchLike | undefined;
  private readonly logger: StructuredLogger;

  constructor(options: ConsultNoteClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? process.env.CONSULT_NOTES_BASE_URL ?? '').replace(/\/+$/, '');
    this.token = options.token ?? process.env.CONSULT_NOTES_TOKEN;
    this.trustedRoot =
      options.trustedRoot ?? process.env.CONSULT_NOTES_TRUSTED_ROOT ?? this.baseUrl;
    const timeoutFromEnv = Number.parseInt(process.env.CONSULT_NOTES_TIMEOUT_MS ?? '', 10);
    this.timeoutMs =
      options.timeoutMs ??
      (Number.isFinite(timeoutFromEnv) && timeoutFromEnv > 0 ? timeoutFromEnv : DEFAULT_TIMEOUT_MS);
    this.fetchImpl =
      options.fetchImpl ?? (globalThis as unknown as { fetch?: ConsultNoteFetchLike }).fetch;
    this.logger = options.logger ?? silentLogger;
  }

  /** 院内接口根地址。 */
  get consultNotesBaseUrl(): string {
    return this.baseUrl;
  }

  /** 本次回写要打的完整地址（只由配置拼出）。 */
  get consultNoteUrl(): string {
    return `${this.baseUrl}${CONSULT_NOTE_PATH}`;
  }

  /**
   * 把术前讨论结论写回院内病历 / 术前讨论接口。
   *
   * 三种出口：
   * 1. **成功**：2xx 且回执带 `consult_note_id` → `ok=true`，凭据在 `consult_note_id`；
   * 2. **幂等冲突**：409 → 院内已有同一份结论，`duplicate=true`，**不新建**；
   * 3. **失败**：非 2xx / 超时 / 网络不可达 → 抛 `ConsultNoteError`，
   *    由上层把结论放进待写队列（**不阻断方案确认**）。
   *
   * 2xx 但回执缺 `consult_note_id` 时**不抛异常**，而是 `ok=false` +
   * `receipt_check.reason` 写明原因——上层据此把结论放待写队列。
   */
  async postConsultNote(
    payload: ConsultNotePayload,
  ): Promise<ConsultNoteResult> {
    if (!this.baseUrl) {
      throw new ConsultNoteError('CONSULT_NOTE_CONFIG', {
        detail: '未配置 CONSULT_NOTES_BASE_URL，无法把术前讨论结论写回院内病历接口。',
      });
    }
    if (typeof this.fetchImpl !== 'function') {
      throw new ConsultNoteError('CONSULT_NOTE_CONFIG', {
        detail: '当前运行时没有可用的 fetch，无法把术前讨论结论写回院内病历接口。',
      });
    }
    if (!this.token) {
      throw new ConsultNoteError('CONSULT_NOTE_CONFIG', {
        detail: '未配置 CONSULT_NOTES_TOKEN，无法把术前讨论结论写回院内病历接口。',
      });
    }

    const body = buildConsultNoteBody(payload);
    const url = this.consultNoteUrl;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...buildSchedulingAuthHeaders(url, {
        trustedRoot: this.trustedRoot,
        token: this.token,
        relativeBase: this.baseUrl,
      }),
      'Idempotency-Key': body.idempotency_key,
    };
    if (!hasSchedulingCredentials(headers)) {
      throw new ConsultNoteError('CONSULT_NOTE_CONFIG', {
        detail: '院内病历接口地址不在受信根内，令牌不会随请求发出。',
      });
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      const parsed = this.parseBody(text);

      this.logger.info('consult_note_request', {
        kind: 'consult-note',
        status: response.status,
        idempotency_key: body.idempotency_key,
        case_id: maskIdentifier(body.case_id),
        plan_version: body.plan_version,
        entry_count: body.entries.length,
      });

      if (response.status === 409) {
        // 幂等冲突：院内已有同一份结论，不新建。按已送达处理，凭据仍要取回。
        const check = assertConsultNoteReceipt(parsed);
        return {
          ok: check.ok,
          http_status: 409,
          duplicate: true,
          consult_note_id: check.consult_note_id,
          recorded_at: this.readRecordedAt(parsed),
          idempotency_key: body.idempotency_key,
          receipt_check: check,
        };
      }

      if (!response.ok) {
        this.logger.warn('consult_note_error', {
          kind: 'consult-note',
          status: response.status,
          idempotency_key: body.idempotency_key,
        });
        throw new ConsultNoteError('CONSULT_NOTE_HTTP', {
          httpStatus: response.status,
          detail: text.slice(0, 200),
        });
      }

      const check = assertConsultNoteReceipt(parsed);
      if (!check.ok) {
        // 2xx 但回执缺凭据：契约不成立。不当成成功，也不当成「接口坏了」——
        // 上层把结论放待写队列，理由写清楚。
        this.logger.warn('consult_note_contract_violation', {
          kind: 'consult-note',
          status: response.status,
          idempotency_key: body.idempotency_key,
          reason: check.reason,
        });
      }
      return {
        ok: check.ok,
        http_status: response.status,
        duplicate: false,
        consult_note_id: check.consult_note_id,
        recorded_at: this.readRecordedAt(parsed),
        idempotency_key: body.idempotency_key,
        receipt_check: check,
      };
    } catch (error) {
      if (error instanceof ConsultNoteError) throw error;
      if (timedOut) {
        throw new ConsultNoteError('CONSULT_NOTE_TIMEOUT', {
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      throw new ConsultNoteError('CONSULT_NOTE_NETWORK', {
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private parseBody(text: string): unknown {
    if (!text || !text.trim()) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  }

  private readRecordedAt(payload: unknown): string | null {
    if (!payload || typeof payload !== 'object') return null;
    const record = payload as Record<string, unknown>;
    const raw = record.recorded_at ?? record.recordedAt ?? null;
    return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
  }
}

/** 从环境变量装配一个结论回写客户端。 */
export function createConsultNoteClient(
  options: ConsultNoteClientOptions = {},
): ConsultNoteClient {
  return new ConsultNoteClient(options);
}
