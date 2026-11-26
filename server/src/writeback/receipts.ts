/**
 * 写回回执分类：把「排台系统回了什么」翻译成「界面徽标 + 队列去向 + 方案状态」。
 *
 * 这是本产品写回侧的第一道闸口，也是**最不能出错的一处**：
 * 分类错了，界面就会显示「已挂回台次」而排台上根本没有这份方案——
 * 器械岗按方案备料，备的是一份不存在的方案。
 *
 * 分类口径（按响应码，共 8 类）：
 *
 * | 回执分类 | 触发 | 界面徽标 | 队列去向 | 方案状态 |
 * |---|---|---|---|---|
 * | `accepted` | 2xx 且带回执码 | 已挂回台次 | 不进队列 | `written_back` |
 * | `accepted_without_receipt` | 2xx 但**没有回执码** | 回执缺失 | 进队列重投（同一幂等键） | **不推进**，留在 `pending_confirm` |
 * | `duplicate` | 409 幂等冲突 | 已挂回台次（幂等冲突） | 不进队列 | `written_back` |
 * | `rejected` | 4xx（401/403 另有错误码） | 写回被驳回 | 不进队列（等人改） | `write_failed` |
 * | `upstream_error` | 5xx | 排台服务异常 | 进队列重投 | `write_failed` |
 * | `network_interrupted` | 网络中断 / 超时 / 请求被取消 | 连不上排台系统 | 进队列重投 | `write_failed` |
 * | `unknown_response` | 1xx / 3xx 等意料之外 | 回执异常 | 不进队列 | `write_failed` |
 * | `not_sent` | 请求根本没发出（配置 / 载荷问题） | 未发出请求 | 不进队列（先修配置） | `write_failed` |
 *
 * 三条硬纪律：
 *
 * 1. **「已写回」只认回执**：2xx 必须带回执码才算数（`accepted_without_receipt` 明确不算），
 *    409 按已写回处理（排台侧已存过同一份方案，重投不新建——R9）。
 * 2. **逐字段回报，不笼统提示**：4xx 必须把排台侧驳回的字段名与原因**逐条**解析出来，
 *    界面要能指着某个字段告诉术者「这一条为什么没写回去」。
 * 3. **条目一律不丢**：任何失败分支都写明条目此刻在哪（`entries_disposition`），
 *    可重试的分支产出 `retryable` + `enqueue` 标记交给写回队列。
 *
 * 与状态机的分工：`domain/planState.ts` 判「这一步能不能推进」，
 * 本模块判「排台系统这次回了什么」——两者都拒「没落库却显示已写回」，
 * 但一个看回执性质，一个看响应码。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/services/index.ts`
 * 注册的 `MeasurementService`）的写回终点是**自依赖的 PACS 归档**（STOW-RS 推 DICOM SR），
 * 归档侧只回「收没收到」，没有业务回执、没有幂等冲突、没有逐字段驳回——
 * 「回执分类 → 徽标 / 队列去向 / 方案状态」这一层是院内排台业务**新建**的。
 * 可借的只有源产品「失败要分类、要留痕」的写法
 * （`platform/core/src/services/MeasurementService/MeasurementService.ts` 的 `EVENTS` 枚举与同事务落库）。
 */

import { mapWritebackStatus, WritebackError, isWritebackError } from './errors.ts';
import type { WritebackErrorCode, WritebackFieldError } from './errors.ts';
import type { PlanWritebackReceipt } from '../domain/planState.ts';

export type { WritebackFieldError };

/** 回执分类。 */
export const WRITEBACK_RECEIPT_CLASSES = [
  /** 2xx 且带回执码：已挂回台次。 */
  'accepted',
  /** 2xx 但没有回执码：不能算已挂回，也不能算失败，进队列重投。 */
  'accepted_without_receipt',
  /** 409 幂等冲突：排台侧已有同一份方案，按已写回处理。 */
  'duplicate',
  /** 4xx：排台侧逐字段驳回。 */
  'rejected',
  /** 5xx：排台侧服务错误，可重试。 */
  'upstream_error',
  /** 网络中断 / 超时 / 请求被取消，可重试。 */
  'network_interrupted',
  /** 1xx / 3xx 等意料之外的响应码。 */
  'unknown_response',
  /** 请求根本没发出（配置缺失、载荷不合法、字段认不出、幂等键对不上）。 */
  'not_sent',
] as const;

export type WritebackReceiptClass = (typeof WRITEBACK_RECEIPT_CLASSES)[number];

/** 回执分类后的下一步动作。 */
export type WritebackNextAction =
  /** 把方案置为「已写回」。 */
  | 'mark_written_back'
  /** 幂等冲突：返回首次结果，台次徽标转「已写回」，不新建、不报错。 */
  | 'return_first_result'
  /** 驳回：条目保留，等人按逐字段原因改方案。 */
  | 'hold_for_manual_fix'
  /** 可重试：交回写回队列，带同一幂等键重投。 */
  | 'enqueue_retry';

/** 界面徽标色调（与归档侧失败路径同一套语义）。 */
export type WritebackBadgeTone = 'success' | 'warning' | 'danger' | 'neutral';

/** 方案状态推进目标。 */
export type WritebackPlanStatusTarget = 'written_back' | 'write_failed' | null;

/** 一类回执的固定口径（徽标、动作、状态目标）。 */
export interface WritebackReceiptClassSpec {
  /** 分类。 */
  receipt_class: WritebackReceiptClass;
  /** 界面徽标（中文，台次板上直接显示）。 */
  badge: string;
  /** 徽标色调。 */
  tone: WritebackBadgeTone;
  /** 是否已挂回台次（只有 accepted 与 duplicate 为真）。 */
  written_back: boolean;
  /** 是否值得重试。 */
  retryable: boolean;
  /** 是否交回写回队列重投（带同一幂等键，不产生第二份方案）。 */
  enqueue: boolean;
  /** 下一步动作。 */
  next_action: WritebackNextAction;
  /** 方案状态推进目标；null = 本次不推进方案状态。 */
  plan_status_target: WritebackPlanStatusTarget;
  /** 影响范围：只影响本台次，还是影响全部台次。 */
  scope: 'this_case' | 'all_cases';
  /** 一句话说明（中文）。 */
  message: string;
  /** 建议动作（院内口语，写清找谁、改什么）。 */
  action: string;
  /** 方案条目此刻的去向（任何分支都不丢条目）。 */
  entries_disposition: string;
}

/**
 * 分类口径表：8 类逐条写死，不留「表里没写就按未知处理」这种兜底。
 *
 * 少写一条 = 线上放行一次错误的徽标。
 */
export const WRITEBACK_RECEIPT_CLASS_SPECS: Record<WritebackReceiptClass, WritebackReceiptClassSpec> = {
  accepted: {
    receipt_class: 'accepted',
    badge: '已挂回台次',
    tone: 'success',
    written_back: true,
    retryable: false,
    enqueue: false,
    next_action: 'mark_written_back',
    plan_status_target: 'written_back',
    scope: 'this_case',
    message: '排台系统已受理本版方案，方案已挂回台次，器械岗可按本版方案备料。',
    action: '无需处理；可在排台板上核对回执号。',
    entries_disposition: '方案条目已随本版方案挂回排台系统。',
  },
  accepted_without_receipt: {
    receipt_class: 'accepted_without_receipt',
    badge: '回执缺失',
    tone: 'warning',
    written_back: false,
    retryable: true,
    enqueue: true,
    next_action: 'enqueue_retry',
    plan_status_target: null,
    scope: 'this_case',
    message:
      '排台系统回了成功响应但没给回执号，无法确认这份方案是否真的落库，因此不按「已写回」处理。',
    action: '按同一幂等键重投本版方案；幂等键不变，不会产生第二份方案。',
    entries_disposition: '方案条目保留在本地方案卡，未确认是否已挂回台次，按同一幂等键重投。',
  },
  duplicate: {
    receipt_class: 'duplicate',
    badge: '已挂回台次（幂等冲突）',
    tone: 'success',
    written_back: true,
    retryable: false,
    enqueue: false,
    next_action: 'return_first_result',
    plan_status_target: 'written_back',
    scope: 'this_case',
    message:
      '排台侧已有同一份方案（同一台次、同一版本），本次未新建，返回首次结果。台次徽标转为「已挂回台次」。',
    action: '无需处理；如需核对请比对首次回执号与首次确认人。',
    entries_disposition: '方案条目与排台侧首次结果一致，未产生第二份方案。',
  },
  rejected: {
    receipt_class: 'rejected',
    badge: '写回被驳回',
    tone: 'danger',
    written_back: false,
    retryable: false,
    enqueue: false,
    next_action: 'hold_for_manual_fix',
    plan_status_target: 'write_failed',
    scope: 'this_case',
    message: '排台系统逐字段驳回了本版方案，本台次方案没有挂回台次。',
    action: '按驳回原因逐字段修改方案后提交新版本；原样重投仍会被驳回。',
    entries_disposition: '方案条目保留在本地方案卡，未推送；驳回原因逐字段回显。',
  },
  upstream_error: {
    receipt_class: 'upstream_error',
    badge: '排台服务异常',
    tone: 'warning',
    written_back: false,
    retryable: true,
    enqueue: true,
    next_action: 'enqueue_retry',
    plan_status_target: 'write_failed',
    scope: 'all_cases',
    message: '排台系统服务异常（5xx），本台次方案暂未挂回台次，条目保留待重试。',
    action: '可稍后重试；连续 5xx 请信息科排查排台服务负载。',
    entries_disposition: '方案条目保留在本地方案卡，进重试队列。',
  },
  network_interrupted: {
    receipt_class: 'network_interrupted',
    badge: '连不上排台系统',
    tone: 'warning',
    written_back: false,
    retryable: true,
    enqueue: true,
    next_action: 'enqueue_retry',
    plan_status_target: 'write_failed',
    scope: 'all_cases',
    message: '本次写回未收到排台系统响应（网络中断 / 超时 / 请求被取消），本台次方案暂未挂回台次。',
    action: '可稍后重试；重试带同一幂等键，不会产生第二份方案。',
    entries_disposition: '方案条目保留在本地方案卡，进重试队列。',
  },
  unknown_response: {
    receipt_class: 'unknown_response',
    badge: '回执异常',
    tone: 'danger',
    written_back: false,
    retryable: false,
    enqueue: false,
    next_action: 'hold_for_manual_fix',
    plan_status_target: 'write_failed',
    scope: 'this_case',
    message: '排台系统回了意料之外的响应码，本台次方案没有挂回台次。',
    action: '请信息科核对排台接口版本与地址；原样重投仍会得到同样的响应。',
    entries_disposition: '方案条目保留在本地方案卡，未推送。',
  },
  not_sent: {
    receipt_class: 'not_sent',
    badge: '未发出请求',
    tone: 'danger',
    written_back: false,
    retryable: false,
    enqueue: false,
    next_action: 'hold_for_manual_fix',
    plan_status_target: 'write_failed',
    scope: 'all_cases',
    message: '本次写回请求没有发出去（配置缺失或方案本身不合法），本台次方案没有挂回台次。',
    action: '按下方建议动作修正配置或方案后重新提交本版方案。',
    entries_disposition: '未发出请求，方案条目原样保留。',
  },
};

/** 一次写回响应的原始形态（状态码 + 响应体原文）。 */
export interface WritebackResponseOutcome {
  /** 排台系统返回的 HTTP 状态码。 */
  status: number;
  /** 响应体原文。 */
  bodyText: string;
  /** 收到响应的时间。 */
  received_at?: string;
  /** 已解析好的逐字段驳回原因（调用方已解析过时直接带上，避免重复解析）。 */
  field_errors?: WritebackFieldError[];
}

/** 一次写回「没拿到响应」的原始形态。 */
export interface WritebackTransportOutcome {
  /** 传输层失败的原因。 */
  code: 'WRITEBACK_TIMEOUT' | 'WRITEBACK_NETWORK' | 'WRITEBACK_ABORTED';
  /** 排查细节。 */
  detail?: string;
  /** 发生时间。 */
  received_at?: string;
}

/** 写回原始结果：要么拿到了响应，要么没拿到。 */
export type WritebackOutcome = WritebackResponseOutcome | WritebackTransportOutcome;

/** 回执分类的上下文。 */
export interface WritebackReceiptContext {
  /** 幂等键（`plan/{case_id}/{plan_version}`）。 */
  idempotency_key?: string;
  /** 台次号（用于合成回执号）。 */
  case_id?: string;
  /** 方案版本号（用于合成回执号）。 */
  plan_version?: number;
}

/** 回执分类结果。 */
export interface WritebackReceiptClassification {
  /** 回执分类。 */
  receipt_class: WritebackReceiptClass;
  /** 该分类的固定口径。 */
  spec: WritebackReceiptClassSpec;
  /** 界面徽标（中文）。 */
  badge: string;
  /** 徽标色调。 */
  tone: WritebackBadgeTone;
  /** 排台系统返回的状态码；没拿到响应记 0。 */
  http_status: number;
  /** 是否已挂回台次。 */
  written_back: boolean;
  /** 是否幂等冲突（409）。 */
  duplicate: boolean;
  /** 是否值得重试。 */
  retryable: boolean;
  /** 是否交回写回队列重投。 */
  enqueue: boolean;
  /** 下一步动作。 */
  next_action: WritebackNextAction;
  /** 方案状态推进目标；null = 本次不推进方案状态。 */
  plan_status_target: WritebackPlanStatusTarget;
  /** 影响范围。 */
  scope: 'this_case' | 'all_cases';
  /** 回执号（排台系统给的受理凭据）。 */
  receipt_code: string | null;
  /** 回执号来源：排台系统给 / 本地按分类合成。 */
  receipt_code_source: 'scheduling' | 'synthesized' | 'none';
  /** 排台侧受理时间。 */
  accepted_at: string | null;
  /** 逐字段驳回原因（4xx）。 */
  field_errors: WritebackFieldError[];
  /** 失败时的院内错误码。 */
  error_code: WritebackErrorCode | null;
  /** 幂等键。 */
  idempotency_key: string | null;
  /** 收到结果的时间。 */
  received_at: string;
  /** 一句话说明（中文）。 */
  message: string;
  /** 建议动作。 */
  action: string;
  /** 方案条目此刻的去向。 */
  entries_disposition: string;
}

/** 排台侧逐字段驳回原因的字段名候选（中文列名与英文列名两套）。 */
const FIELD_KEYS = ['field', '字段', '字段名', 'path', '字段路径'] as const;
/** 排台侧逐字段驳回原因的原因候选。 */
const REASON_KEYS = ['reason', 'message', '原因', '错误原因', 'detail', '说明'] as const;
/** 逐字段驳回列表的键候选。 */
const ERROR_LIST_KEYS = ['errors', 'field_errors', '错误', '错误列表', 'details', 'violations'] as const;

function readString(source: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim();
    }
  }
  return null;
}

function readFieldError(entry: Record<string, unknown>): WritebackFieldError | null {
  const field = readString(entry, FIELD_KEYS);
  const reason = readString(entry, REASON_KEYS);
  if (field === null && reason === null) {
    return null;
  }
  return { field: field ?? '', reason: reason ?? '' };
}

/**
 * 从排台侧响应体里解析逐字段驳回原因。
 *
 * 院内排台系统的报错体常见四种写法，本函数全吃：
 * - 列表：`{ "errors": [{ "field": "...", "reason": "..." }] }`
 * - 映射：`{ "errors": { "entries[0].frame_number": "层号超出切片数" } }`
 * - 单条：`{ "error": { "field": "...", "message": "..." } }`
 * - 整体：`{ "message": "方案缺台次号" }`（归到「请求整体」这一档）
 */
export function readFieldErrorsFromBody(payload: unknown): WritebackFieldError[] {
  if (!payload || typeof payload !== 'object') {
    return [];
  }
  const source = payload as Record<string, unknown>;
  const out: WritebackFieldError[] = [];

  for (const key of ERROR_LIST_KEYS) {
    const list = source[key];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (item && typeof item === 'object') {
          const parsed = readFieldError(item as Record<string, unknown>);
          if (parsed) out.push(parsed);
        } else if (typeof item === 'string' && item.trim() !== '') {
          out.push({ field: '', reason: item.trim() });
        }
      }
      if (out.length > 0) return out;
      continue;
    }
    if (list && typeof list === 'object') {
      // 映射写法：键是字段名，值是原因。
      for (const [field, value] of Object.entries(list as Record<string, unknown>)) {
        if (typeof value === 'string' && value.trim() !== '') {
          out.push({ field, reason: value.trim() });
        } else if (value && typeof value === 'object') {
          const parsed = readFieldError(value as Record<string, unknown>);
          if (parsed) out.push({ field, reason: parsed.reason });
        }
      }
      if (out.length > 0) return out;
      continue;
    }
  }

  // 单条写法：{ error: { field, message } }。
  for (const key of ['error', '错误', 'error_info'] as const) {
    const single = source[key];
    if (single && typeof single === 'object') {
      const parsed = readFieldError(single as Record<string, unknown>);
      if (parsed) return [parsed];
    }
  }

  // 整体写法：顶层 field + reason / message。
  const topField = readString(source, FIELD_KEYS);
  const topReason = readString(source, REASON_KEYS);
  if (topField !== null || topReason !== null) {
    return [{ field: topField ?? '', reason: topReason ?? '' }];
  }

  return out;
}

/**
 * 从响应体原文里解析逐字段驳回原因。
 *
 * 响应体不是合法 JSON 时（排台侧返回 HTML 错误页或纯文本），
 * 不能就此说「没有问题」——退一档，把原文摘要作为「请求整体」这一条回报，
 * 界面照样能看到「为什么没写回去」，只是拿不到字段级定位。
 */
export function readFieldErrorsFromText(text: string): WritebackFieldError[] {
  const trimmed = text.trim();
  if (trimmed === '') {
    return [];
  }
  try {
    return readFieldErrorsFromBody(JSON.parse(trimmed) as unknown);
  } catch {
    return [{ field: '', reason: trimmed.slice(0, 200) }];
  }
}

/** 从响应体里读回执号（排台侧可能写作 receipt_code 或 receiptCode 或 回执号）。 */
export function readReceiptCodeFromBody(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const source = payload as Record<string, unknown>;
  const raw = source.receipt_code ?? source.receiptCode ?? source.回执号 ?? source.receipt_no;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return null;
}

/** 从响应体里读受理时间。 */
export function readAcceptedAtFromBody(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const source = payload as Record<string, unknown>;
  const raw = source.accepted_at ?? source.acceptedAt ?? source.受理时间 ?? source.accepted_time;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  return null;
}

function parseBody(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
}

/**
 * 失败回执的合成回执号。
 *
 * 口径与 `domain/planState.ts` 的失败回执一致（`ERR-SCHED-503` / `ERR-NETWORK`），
 * 让「失败回执」在审计行里也能一眼认出是哪一类失败。
 */
function synthesizeFailureReceiptCode(receiptClass: WritebackReceiptClass, status: number): string {
  switch (receiptClass) {
    case 'network_interrupted':
      return 'ERR-NETWORK';
    case 'upstream_error':
      return `ERR-SCHED-${status}`;
    case 'rejected':
      return `ERR-SCHED-${status}`;
    case 'unknown_response':
      return `ERR-UNEXPECTED-${status}`;
    case 'not_sent':
      return 'ERR-NOT-SENT';
    default:
      return `ERR-SCHED-${status}`;
  }
}

/** 幂等冲突但排台侧没带回执号时，按幂等键合成一个（保证状态机能推进）。 */
function synthesizeDuplicateReceiptCode(idempotencyKey: string | null): string {
  return `DUP-${idempotencyKey ?? 'unknown'}`;
}

/**
 * 按响应码分类一次写回结果。
 *
 * 分类只看三样东西：**响应码**、**有没有回执号**、**响应体里有没有逐字段原因**。
 * 不看本地猜测、不看界面按钮、不看队列预判。
 */
export function classifyWritebackResponse(
  outcome: WritebackResponseOutcome,
  context: WritebackReceiptContext = {},
): WritebackReceiptClassification {
  const status = Math.trunc(outcome.status);
  const receivedAt = outcome.received_at ?? new Date().toISOString();
  const payload = parseBody(outcome.bodyText);
  const idempotencyKey = context.idempotency_key ?? null;

  let receiptClass: WritebackReceiptClass;
  if (status === 409) {
    receiptClass = 'duplicate';
  } else if (status >= 200 && status <= 299) {
    receiptClass = 'accepted';
  } else if (status >= 400 && status <= 499) {
    receiptClass = 'rejected';
  } else if (status >= 500 && status <= 599) {
    receiptClass = 'upstream_error';
  } else {
    receiptClass = 'unknown_response';
  }

  const spec = WRITEBACK_RECEIPT_CLASS_SPECS[receiptClass];
  const parsedReceiptCode = readReceiptCodeFromBody(payload);
  const parsedAcceptedAt = readAcceptedAtFromBody(payload);

  if (receiptClass === 'accepted' && parsedReceiptCode === null) {
    // 2xx 但没有回执号：不能算「已挂回台次」——没有凭据就说不出「挂回去了」。
    const noReceiptSpec = WRITEBACK_RECEIPT_CLASS_SPECS.accepted_without_receipt;
    return {
      receipt_class: noReceiptSpec.receipt_class,
      spec: noReceiptSpec,
      badge: noReceiptSpec.badge,
      tone: noReceiptSpec.tone,
      http_status: status,
      written_back: false,
      duplicate: false,
      retryable: noReceiptSpec.retryable,
      enqueue: noReceiptSpec.enqueue,
      next_action: noReceiptSpec.next_action,
      plan_status_target: noReceiptSpec.plan_status_target,
      scope: noReceiptSpec.scope,
      receipt_code: null,
      receipt_code_source: 'none',
      accepted_at: parsedAcceptedAt,
      field_errors: [],
      error_code: 'WRITEBACK_BAD_RESPONSE',
      idempotency_key: idempotencyKey,
      received_at: receivedAt,
      message: noReceiptSpec.message,
      action: noReceiptSpec.action,
      entries_disposition: noReceiptSpec.entries_disposition,
    };
  }

  if (receiptClass === 'rejected') {
    const fieldErrors =
      outcome.field_errors && outcome.field_errors.length > 0
        ? outcome.field_errors
        : readFieldErrorsFromBody(payload) ?? [];
    const fieldErrorsResolved =
      fieldErrors.length > 0 ? fieldErrors : readFieldErrorsFromText(outcome.bodyText);
    return {
      receipt_class: spec.receipt_class,
      spec,
      badge: spec.badge,
      tone: spec.tone,
      http_status: status,
      written_back: false,
      duplicate: false,
      retryable: spec.retryable,
      enqueue: spec.enqueue,
      next_action: spec.next_action,
      plan_status_target: spec.plan_status_target,
      scope: spec.scope,
      receipt_code: parsedReceiptCode,
      receipt_code_source: parsedReceiptCode === null ? 'none' : 'scheduling',
      accepted_at: parsedAcceptedAt,
      field_errors: fieldErrorsResolved,
      error_code: mapWritebackStatus(status),
      idempotency_key: idempotencyKey,
      received_at: receivedAt,
      message: spec.message,
      action: spec.action,
      entries_disposition: spec.entries_disposition,
    };
  }

  if (receiptClass === 'duplicate') {
    const receiptCode = parsedReceiptCode ?? synthesizeDuplicateReceiptCode(idempotencyKey);
    return {
      receipt_class: spec.receipt_class,
      spec,
      badge: spec.badge,
      tone: spec.tone,
      http_status: status,
      written_back: true,
      duplicate: true,
      retryable: spec.retryable,
      enqueue: spec.enqueue,
      next_action: spec.next_action,
      plan_status_target: spec.plan_status_target,
      scope: spec.scope,
      receipt_code: receiptCode,
      receipt_code_source: parsedReceiptCode === null ? 'synthesized' : 'scheduling',
      accepted_at: parsedAcceptedAt,
      field_errors: [],
      error_code: null,
      idempotency_key: idempotencyKey,
      received_at: receivedAt,
      message: spec.message,
      action: spec.action,
      entries_disposition: spec.entries_disposition,
    };
  }

  if (receiptClass === 'upstream_error') {
    return {
      receipt_class: spec.receipt_class,
      spec,
      badge: spec.badge,
      tone: spec.tone,
      http_status: status,
      written_back: false,
      duplicate: false,
      retryable: spec.retryable,
      enqueue: spec.enqueue,
      next_action: spec.next_action,
      plan_status_target: spec.plan_status_target,
      scope: spec.scope,
      receipt_code: null,
      receipt_code_source: 'none',
      accepted_at: null,
      field_errors: [],
      error_code: mapWritebackStatus(status),
      idempotency_key: idempotencyKey,
      received_at: receivedAt,
      message: spec.message,
      action: spec.action,
      entries_disposition: spec.entries_disposition,
    };
  }

  // accepted（2xx 且带回执号）与 unknown_response 走到这里。
  const isAccepted = receiptClass === 'accepted';
  return {
    receipt_class: spec.receipt_class,
    spec,
    badge: spec.badge,
    tone: spec.tone,
    http_status: status,
    written_back: isAccepted,
    duplicate: false,
    retryable: spec.retryable,
    enqueue: spec.enqueue,
    next_action: spec.next_action,
    plan_status_target: spec.plan_status_target,
    scope: spec.scope,
    receipt_code: parsedReceiptCode,
    receipt_code_source: parsedReceiptCode === null ? 'none' : 'scheduling',
    accepted_at: parsedAcceptedAt,
    field_errors: [],
    error_code: isAccepted ? null : mapWritebackStatus(status),
    idempotency_key: idempotencyKey,
    received_at: receivedAt,
    message: spec.message,
    action: spec.action,
    entries_disposition: spec.entries_disposition,
  };
}

/**
 * 分类一次「没拿到响应」的写回（网络中断 / 超时 / 请求被取消）。
 *
 * 这三种都归到 `network_interrupted`：都没拿到排台系统的回执，
 * 都**不能**说「已挂回台次」，也都值得重试。
 */
export function classifyWritebackTransport(
  outcome: WritebackTransportOutcome,
  context: WritebackReceiptContext = {},
): WritebackReceiptClassification {
  const spec = WRITEBACK_RECEIPT_CLASS_SPECS.network_interrupted;
  const receivedAt = outcome.received_at ?? new Date().toISOString();
  const errorCode: WritebackErrorCode =
    outcome.code === 'WRITEBACK_TIMEOUT'
      ? 'WRITEBACK_TIMEOUT'
      : outcome.code === 'WRITEBACK_ABORTED'
        ? 'WRITEBACK_ABORTED'
        : 'WRITEBACK_NETWORK';
  return {
    receipt_class: spec.receipt_class,
    spec,
    badge: spec.badge,
    tone: spec.tone,
    http_status: 0,
    written_back: false,
    duplicate: false,
    retryable: spec.retryable,
    enqueue: spec.enqueue,
    next_action: spec.next_action,
    plan_status_target: spec.plan_status_target,
    scope: spec.scope,
    receipt_code: null,
    receipt_code_source: 'none',
    accepted_at: null,
    field_errors: [],
    error_code: errorCode,
    idempotency_key: context.idempotency_key ?? null,
    received_at: receivedAt,
    message: spec.message,
    action: spec.action,
    entries_disposition: spec.entries_disposition,
  };
}

/**
 * 分类一次「请求根本没发出去」的写回（配置缺失 / 载荷不合法 / 字段认不出 / 幂等键对不上）。
 *
 * 与传输失败分开：这类失败重投多少次都一样，必须先改配置或改方案。
 */
export function classifyWritebackNotSent(
  errorCode: WritebackErrorCode,
  context: WritebackReceiptContext = {},
  detail?: string,
): WritebackReceiptClassification {
  const spec = WRITEBACK_RECEIPT_CLASS_SPECS.not_sent;
  return {
    receipt_class: spec.receipt_class,
    spec,
    badge: spec.badge,
    tone: spec.tone,
    http_status: 0,
    written_back: false,
    duplicate: false,
    retryable: spec.retryable,
    enqueue: spec.enqueue,
    next_action: spec.next_action,
    plan_status_target: spec.plan_status_target,
    scope: spec.scope,
    receipt_code: null,
    receipt_code_source: 'none',
    accepted_at: null,
    field_errors: [],
    error_code: errorCode,
    idempotency_key: context.idempotency_key ?? null,
    received_at: new Date().toISOString(),
    message: detail && detail.trim() !== '' ? detail.trim() : spec.message,
    action: spec.action,
    entries_disposition: spec.entries_disposition,
  };
}

/**
 * 分类一次写回异常（`WritebackError` 或任意异常）。
 *
 * 这是给「已经调用过写回客户端、拿到的是异常」的调用方用的入口：
 * 客户端已经把状态码与逐字段原因解析好了，本函数按错误码还原分类。
 */
export function classifyWritebackError(
  error: unknown,
  context: WritebackReceiptContext = {},
): WritebackReceiptClassification {
  if (!isWritebackError(error)) {
    return classifyWritebackTransport({ code: 'WRITEBACK_NETWORK', detail: String(error) }, context);
  }
  const writebackError = error as WritebackError;

  if (writebackError.code === 'WRITEBACK_TIMEOUT') {
    return classifyWritebackTransport(
      { code: 'WRITEBACK_TIMEOUT', detail: writebackError.detail, received_at: new Date().toISOString() },
      context,
    );
  }
  if (writebackError.code === 'WRITEBACK_NETWORK') {
    return classifyWritebackTransport(
      { code: 'WRITEBACK_NETWORK', detail: writebackError.detail, received_at: new Date().toISOString() },
      context,
    );
  }
  if (writebackError.code === 'WRITEBACK_ABORTED') {
    return classifyWritebackTransport(
      { code: 'WRITEBACK_ABORTED', detail: writebackError.detail, received_at: new Date().toISOString() },
      context,
    );
  }
  if (
    writebackError.code === 'WRITEBACK_CONFIG' ||
    writebackError.code === 'WRITEBACK_PAYLOAD_INVALID' ||
    writebackError.code === 'WRITEBACK_FIELD_UNKNOWN' ||
    writebackError.code === 'WRITEBACK_IDEMPOTENCY_KEY'
  ) {
    return classifyWritebackNotSent(writebackError.code, context, writebackError.detail);
  }
  if (typeof writebackError.httpStatus === 'number') {
    return classifyWritebackResponse(
      {
        status: writebackError.httpStatus,
        bodyText: '',
        field_errors: writebackError.fieldErrors,
      },
      context,
    );
  }
  return classifyWritebackNotSent(writebackError.code, context, writebackError.detail);
}

/**
 * 把分类结果变成状态机认的写回回执。
 *
 * 失败分支用合成的 `ERR-*` 回执号（口径与 `domain/planState.ts` 的失败回执一致），
 * 成功分支用排台系统给的真回执号——**没有真回执号就不给成功回执**，
 * 宁可让状态机拒下，也不让它把没落库的方案标成「已写回」。
 */
export function buildPlanWritebackReceipt(
  classification: WritebackReceiptClassification,
  context: { case_id: string; plan_version: number; at?: string },
): PlanWritebackReceipt | null {
  const receivedAt = context.at ?? classification.received_at;
  const idempotencyKey =
    classification.idempotency_key ??
    `plan/${context.case_id}/${context.plan_version}`;

  // 「不推进方案状态」的分支（2xx 但没有回执号）：**不给任何回执**。
  // 只要拿不出「成功回执」也拿不出「失败回执」，方案就只能留在「待确认」，
  // 由队列按同一幂等键重投——这是「没落库绝不显示已写回」这条纪律的
  // **结构性**保证：没有回执，状态机就推不动任何状态。
  if (classification.plan_status_target === null) {
    return null;
  }

  if (classification.written_back) {
    const receiptCode = classification.receipt_code ?? synthesizeDuplicateReceiptCode(idempotencyKey);
    return {
      receipt_code: receiptCode,
      http_status: classification.http_status,
      received_at: receivedAt,
      idempotency_key: idempotencyKey,
      plan_version: context.plan_version,
    };
  }

  if (classification.plan_status_target === 'write_failed') {
    return {
      receipt_code: synthesizeFailureReceiptCode(classification.receipt_class, classification.http_status),
      http_status: classification.http_status,
      received_at: receivedAt,
      idempotency_key: idempotencyKey,
      plan_version: context.plan_version,
      error_code: classification.error_code ?? undefined,
    };
  }

  return {
    receipt_code: synthesizeFailureReceiptCode(classification.receipt_class, classification.http_status),
    http_status: classification.http_status,
    received_at: receivedAt,
    idempotency_key: idempotencyKey,
    plan_version: context.plan_version,
    error_code: classification.error_code ?? undefined,
  };
}

/**
 * 把写回客户端的**成功结果**归成分类。
 *
 * 写回客户端（`writeback/client.ts`）在 2xx 与 409 时不抛异常，而是返回一份结果；
 * 调用方（写回队列、台次板）拿到的就是这份结果，需要把它翻成
 * 「徽标 / 队列去向 / 方案状态」——这一步走这里。
 *
 * 客户端已把回执号与受理时间从响应体里取出来了，这里把响应体重新序列化一次
 * 再走同一套分类口径，保证「客户端看到的」与「分类看到的」是同一份事实。
 */
export function classifyWritebackResult(
  result: {
    http_status: number;
    receipt_code: string | null;
    accepted_at: string | null;
    body: unknown;
  },
  context: WritebackReceiptContext = {},
): WritebackReceiptClassification {
  const bodyText =
    result.body === null || result.body === undefined ? '' : JSON.stringify(result.body);
  return classifyWritebackResponse({ status: result.http_status, bodyText }, context);
}

/** 把逐字段驳回原因排成界面能直接显示的一行行文案。 */
export function formatFieldErrorsForDisplay(fieldErrors: readonly WritebackFieldError[]): string[] {
  return fieldErrors.map((item) => {
    const field = item.field.trim();
    const reason = item.reason.trim();
    if (field === '' && reason === '') return '（排台侧未说明原因）';
    if (field === '') return `请求整体：${reason}`;
    if (reason === '') return `${field}：被排台侧驳回`;
    return `${field}：${reason}`;
  });
}

/** 分类口径表的可读快照（命令行报告、接口载荷、文档共用）。 */
export function describeWritebackReceiptTable(): {
  classes: Array<{
    receipt_class: WritebackReceiptClass;
    badge: string;
    tone: WritebackBadgeTone;
    written_back: boolean;
    retryable: boolean;
    enqueue: boolean;
    next_action: WritebackNextAction;
    plan_status_target: WritebackPlanStatusTarget;
    scope: 'this_case' | 'all_cases';
    message: string;
    action: string;
    entries_disposition: string;
  }>;
  triggers: Array<{ status: string; receipt_class: WritebackReceiptClass; note: string }>;
} {
  return {
    classes: WRITEBACK_RECEIPT_CLASSES.map((receiptClass) => {
      const spec = WRITEBACK_RECEIPT_CLASS_SPECS[receiptClass];
      return {
        receipt_class: spec.receipt_class,
        badge: spec.badge,
        tone: spec.tone,
        written_back: spec.written_back,
        retryable: spec.retryable,
        enqueue: spec.enqueue,
        next_action: spec.next_action,
        plan_status_target: spec.plan_status_target,
        scope: spec.scope,
        message: spec.message,
        action: spec.action,
        entries_disposition: spec.entries_disposition,
      };
    }),
    triggers: [
      { status: '2xx（带回执码）', receipt_class: 'accepted', note: '已挂回台次，方案置为「已写回」' },
      { status: '2xx（无回执码）', receipt_class: 'accepted_without_receipt', note: '不能算已挂回，进队列重投' },
      { status: '409', receipt_class: 'duplicate', note: '幂等冲突：返回首次结果，徽标转已挂回' },
      { status: '4xx', receipt_class: 'rejected', note: '逐字段驳回，条目保留等人改' },
      { status: '5xx', receipt_class: 'upstream_error', note: '排台侧服务异常，进重试队列' },
      { status: '网络中断 / 超时 / 取消', receipt_class: 'network_interrupted', note: '没拿到回执，进重试队列' },
      { status: '1xx / 3xx', receipt_class: 'unknown_response', note: '意料之外的响应码' },
      { status: '未发出请求', receipt_class: 'not_sent', note: '配置或载荷问题，先修再提交' },
    ],
  };
}
