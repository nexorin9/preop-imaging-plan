/**
 * 写回（院内排台系统）出站调用的错误码表与降级说明。
 *
 * 写回与归档检索的最大区别：写回**改的是院内业务状态**——台次上挂一份术前方案、
 * 器械岗据此备料、护士长据此核对开台。写回失败不能像检索失败那样「显示暂无数据」，
 * 必须是「本台次方案未挂回台次，请重试或找人」，否则界面会说「已写回」而排台上没有。
 *
 * 因此本表的每一条都写明：出错后方案**去哪了**（条目保留不丢）、**谁来处理**、**能不能重试**。
 * 回执分类（2xx / 4xx / 409 / 5xx / 网络中断 → 后续动作）由 `writeback/receipts.ts` 承接；
 * 本表只管**传输与配置层**的错误。
 */

/** 写回侧错误码。 */
export const WRITEBACK_ERROR_CODES = [
  /** 配置缺失：排台地址或令牌没配。 */
  'WRITEBACK_CONFIG',
  /** 401：排台侧认证失败。 */
  'WRITEBACK_UNAUTHORIZED',
  /** 403：令牌无权写回。 */
  'WRITEBACK_FORBIDDEN',
  /** 其他 4xx：排台侧字段级拒绝（正文里带逐字段原因）。 */
  'WRITEBACK_REJECTED',
  /** 5xx：排台侧服务错误。 */
  'WRITEBACK_UPSTREAM',
  /** 排台侧响应超时。 */
  'WRITEBACK_TIMEOUT',
  /** 连不上排台侧（网络中断 / 服务未起）。 */
  'WRITEBACK_NETWORK',
  /** 本次写回请求已取消。 */
  'WRITEBACK_ABORTED',
  /** 排台侧返回的不是合法 JSON。 */
  'WRITEBACK_BAD_RESPONSE',
  /** 待写回的方案本身不合法（缺台次号、版本号非法等）。 */
  'WRITEBACK_PAYLOAD_INVALID',
  /** 待写回的方案里有认不出的字段（不静默丢字段）。 */
  'WRITEBACK_FIELD_UNKNOWN',
  /** 幂等键与台次 / 版本对不上（键必须由台次与版本共同决定）。 */
  'WRITEBACK_IDEMPOTENCY_KEY',
] as const;

export type WritebackErrorCode = (typeof WRITEBACK_ERROR_CODES)[number];

/** 一条错误码对应的现场口径说明。 */
export interface WritebackDegradation {
  code: WritebackErrorCode;
  /** 界面与台卡上给人看的降级说明（中文）。 */
  message: string;
  /** 是否值得重试。 */
  retryable: boolean;
  /** 影响范围：只影响本台次，还是影响全部台次。 */
  scope: 'this_case' | 'all_cases';
  /** 建议动作（院内口语，写清找谁、改什么）。 */
  action: string;
  /** 方案条目此刻的去向（写回失败时条目一律保留，不丢）。 */
  entries_disposition: string;
}

export const WRITEBACK_DEGRADATIONS: Record<WritebackErrorCode, WritebackDegradation> = {
  WRITEBACK_CONFIG: {
    code: 'WRITEBACK_CONFIG',
    message: '排台系统地址或写回令牌未配置，本台次方案没有挂回台次，条目保留在方案卡里。',
    retryable: false,
    scope: 'all_cases',
    action: '请信息科补齐 OR_SCHEDULING_BASE_URL 与 OR_SCHEDULING_TOKEN 后重启服务。',
    entries_disposition: '方案条目保留在本地方案卡，未推送；补齐配置后可原样重推。',
  },
  WRITEBACK_UNAUTHORIZED: {
    code: 'WRITEBACK_UNAUTHORIZED',
    message: '排台系统认证失败（401），本台次方案没有挂回台次，其余台次不受影响。',
    retryable: false,
    scope: 'this_case',
    action: '请信息科核对 OR_SCHEDULING_TOKEN 是否过期，更新后重推本版方案。',
    entries_disposition: '方案条目保留在本地方案卡，未推送。',
  },
  WRITEBACK_FORBIDDEN: {
    code: 'WRITEBACK_FORBIDDEN',
    message: '排台系统拒绝写入（403），当前令牌没有写回方案的权限，本台次方案没有挂回台次。',
    retryable: false,
    scope: 'this_case',
    action: '请信息科为该令牌开通手术方案写回权限后重推。',
    entries_disposition: '方案条目保留在本地方案卡，未推送。',
  },
  WRITEBACK_REJECTED: {
    code: 'WRITEBACK_REJECTED',
    message: '排台系统判定本版方案不合规并逐字段驳回，本台次方案没有挂回台次。',
    retryable: false,
    scope: 'this_case',
    action: '按排台侧回报的字段原因修改方案后重新提交新版本。',
    entries_disposition: '方案条目保留在本地方案卡，未推送；驳回原因逐字段回显。',
  },
  WRITEBACK_UPSTREAM: {
    code: 'WRITEBACK_UPSTREAM',
    message: '排台系统服务异常（5xx），本台次方案暂未挂回台次，条目保留待重试。',
    retryable: true,
    scope: 'all_cases',
    action: '可稍后重试；连续 5xx 请信息科排查排台服务负载。',
    entries_disposition: '方案条目保留在本地方案卡，进重试队列。',
  },
  WRITEBACK_TIMEOUT: {
    code: 'WRITEBACK_TIMEOUT',
    message: '排台系统响应超时，本台次方案暂未挂回台次，条目保留待重试。',
    retryable: true,
    scope: 'this_case',
    action: '可稍后重试；重试带同一幂等键，不会产生第二份方案。',
    entries_disposition: '方案条目保留在本地方案卡，进重试队列。',
  },
  WRITEBACK_NETWORK: {
    code: 'WRITEBACK_NETWORK',
    message: '连不上排台系统（网络中断或服务未起），本台次方案暂未挂回台次。',
    retryable: true,
    scope: 'all_cases',
    action: '请信息科确认排台服务地址与内网连通性后重推。',
    entries_disposition: '方案条目保留在本地方案卡，进重试队列。',
  },
  WRITEBACK_ABORTED: {
    code: 'WRITEBACK_ABORTED',
    message: '本次写回请求已取消，本台次方案没有挂回台次。',
    retryable: true,
    scope: 'this_case',
    action: '重新提交本版方案即可。',
    entries_disposition: '方案条目保留在本地方案卡，未推送。',
  },
  WRITEBACK_BAD_RESPONSE: {
    code: 'WRITEBACK_BAD_RESPONSE',
    message: '排台系统返回的内容无法解析，本台次方案是否挂回台次无法确认。',
    retryable: true,
    scope: 'this_case',
    action: '请信息科核对排台接口版本；重试带同一幂等键，不会产生第二份方案。',
    entries_disposition: '方案条目保留在本地方案卡，未推送。',
  },
  WRITEBACK_PAYLOAD_INVALID: {
    code: 'WRITEBACK_PAYLOAD_INVALID',
    message: '本版方案本身不合法（缺台次号、版本号非法等），没有向排台系统发出请求。',
    retryable: false,
    scope: 'this_case',
    action: '补齐缺失字段后重新提交本版方案。',
    entries_disposition: '未发出请求，方案条目原样保留。',
  },
  WRITEBACK_FIELD_UNKNOWN: {
    code: 'WRITEBACK_FIELD_UNKNOWN',
    message: '本版方案里有认不出的字段，为避免丢字段本次没有向排台系统发出请求。',
    retryable: false,
    scope: 'this_case',
    action: '核对该字段是否为排台侧新增列名，补充字段别名后再提交。',
    entries_disposition: '未发出请求，方案条目原样保留。',
  },
  WRITEBACK_IDEMPOTENCY_KEY: {
    code: 'WRITEBACK_IDEMPOTENCY_KEY',
    message: '幂等键与台次 / 版本对不上，本次没有向排台系统发出请求。',
    retryable: false,
    scope: 'this_case',
    action: '幂等键必须由台次与版本共同决定，核对后重新提交。',
    entries_disposition: '未发出请求，方案条目原样保留。',
  },
};

export interface WritebackErrorOptions {
  /** 覆盖默认降级说明（用于补充上下文，不用于掩盖错误码）。 */
  message?: string;
  /** 排台侧返回的 HTTP 状态码。 */
  httpStatus?: number;
  /** 排查用的细节（响应体摘要、原始错误码等），不进入界面文案。 */
  detail?: string;
  /** 排台侧逐字段驳回原因（4xx）。 */
  fieldErrors?: WritebackFieldError[];
}

/** 排台侧逐字段驳回原因。 */
export interface WritebackFieldError {
  /** 出问题的字段（排台侧列名或规范名）。 */
  field: string;
  /** 原因（中文）。 */
  reason: string;
}

/** 写回侧错误：带错误码、HTTP 状态与降级说明。 */
export class WritebackError extends Error {
  readonly code: WritebackErrorCode;
  readonly httpStatus: number | undefined;
  readonly degradation: WritebackDegradation;
  readonly detail: string | undefined;
  readonly fieldErrors: WritebackFieldError[];

  constructor(code: WritebackErrorCode, options: WritebackErrorOptions = {}) {
    const degradation = WRITEBACK_DEGRADATIONS[code];
    super(options.message ?? degradation.message);
    this.name = 'WritebackError';
    this.code = code;
    this.httpStatus = options.httpStatus;
    this.degradation = degradation;
    this.detail = options.detail;
    this.fieldErrors = options.fieldErrors ?? [];
  }
}

/** 是否是本模块抛出的写回错误。 */
export function isWritebackError(error: unknown): error is WritebackError {
  return error instanceof WritebackError;
}

/** 把任意异常归一成错误码 + 中文降级说明，未知异常一律按连不上处理。 */
export function describeWritebackError(error: unknown): {
  code: WritebackErrorCode;
  message: string;
  degradation: WritebackDegradation;
  httpStatus?: number;
  detail?: string;
  fieldErrors?: WritebackFieldError[];
} {
  if (isWritebackError(error)) {
    return {
      code: error.code,
      message: error.message,
      degradation: error.degradation,
      httpStatus: error.httpStatus,
      detail: error.detail,
      fieldErrors: error.fieldErrors,
    };
  }
  const degradation = WRITEBACK_DEGRADATIONS.WRITEBACK_NETWORK;
  return {
    code: 'WRITEBACK_NETWORK',
    message: degradation.message,
    degradation,
    detail: error instanceof Error ? error.message : String(error),
  };
}

/** HTTP 状态码 → 写回错误码（409 单独处理，见 receipts.ts）。 */
export function mapWritebackStatus(status: number): WritebackErrorCode {
  if (status === 401) {
    return 'WRITEBACK_UNAUTHORIZED';
  }
  if (status === 403) {
    return 'WRITEBACK_FORBIDDEN';
  }
  if (status >= 500) {
    return 'WRITEBACK_UPSTREAM';
  }
  if (status >= 400) {
    return 'WRITEBACK_REJECTED';
  }
  return 'WRITEBACK_BAD_RESPONSE';
}
