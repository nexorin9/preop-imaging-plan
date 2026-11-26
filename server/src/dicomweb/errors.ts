/**
 * 归档（DICOMweb）出站调用的错误码表与降级说明。
 *
 * 现场最常见的事故是「归档不可达」。它不能一律显示成「暂无影像」——那会把系统故障
 * 伪装成没有片子，术者据此以为检查没归档，流程就错了。所以每一类失败都有自己的错误码、
 * 自己的中文降级说明、自己的影响范围与建议动作，界面据此分别渲染。
 *
 * 语义沿用源产品 DICOMWeb / DicomWebDataSource 的失败处理：401 与 403 触发重新授权回调
 * （retrieveRendered.ts 的 userAuthenticationService.handleUnauthenticated），网络异常与
 * 中断不抛未捕获异常（retrieveRendered.ts 的 try/catch）。
 */

/** 归档侧错误码。 */
export const DICOMWEB_ERROR_CODES = [
  'DICOMWEB_UNAUTHORIZED',
  'DICOMWEB_FORBIDDEN',
  'DICOMWEB_NOT_FOUND',
  'DICOMWEB_TIMEOUT',
  'DICOMWEB_NETWORK',
  'DICOMWEB_BAD_RESPONSE',
  'DICOMWEB_ABORTED',
  'DICOMWEB_CONFIG',
] as const;

export type DicomwebErrorCode = (typeof DICOMWEB_ERROR_CODES)[number];

/** 一条错误码对应的现场口径说明。 */
export interface DicomwebDegradation {
  code: DicomwebErrorCode;
  /** 界面与台卡上给人看的降级说明（中文）。 */
  message: string;
  /** 是否值得重试。 */
  retryable: boolean;
  /** 影响范围：只影响本台次，还是影响全部台次。 */
  scope: 'this_case' | 'all_cases';
  /** 建议动作（院内口语，写清找谁、改什么）。 */
  action: string;
}

export const DICOMWEB_DEGRADATIONS: Record<DicomwebErrorCode, DicomwebDegradation> = {
  DICOMWEB_UNAUTHORIZED: {
    code: 'DICOMWEB_UNAUTHORIZED',
    message: '归档服务认证失败（401），本次台次的归档影像未取到，其余台次不受影响。',
    retryable: false,
    scope: 'this_case',
    action: '请信息科核对归档访问令牌是否过期，更新 DICOMWEB_TOKEN 后重启服务。',
  },
  DICOMWEB_FORBIDDEN: {
    code: 'DICOMWEB_FORBIDDEN',
    message: '归档服务拒绝访问（403），当前令牌无权读取该患者的归档影像，其余台次不受影响。',
    retryable: false,
    scope: 'this_case',
    action: '请信息科为该令牌开通患者影像读取权限后重试。',
  },
  DICOMWEB_NOT_FOUND: {
    code: 'DICOMWEB_NOT_FOUND',
    message: '本次住院没有可调起的归档影像，请确认检查是否已完成归档。',
    retryable: false,
    scope: 'this_case',
    action: '先在放射科确认检查是否已归档，再回到排台板重试。',
  },
  DICOMWEB_TIMEOUT: {
    code: 'DICOMWEB_TIMEOUT',
    message: '归档服务响应超时，本次台次影像未就绪，已保留最后一次成功检索的时间。',
    retryable: true,
    scope: 'this_case',
    action: '可稍后重试；连续超时请信息科排查归档服务负载。',
  },
  DICOMWEB_NETWORK: {
    code: 'DICOMWEB_NETWORK',
    message: '连不上归档服务（网络中断或服务端错误），本次台次影像未就绪。',
    retryable: true,
    scope: 'all_cases',
    action: '请信息科确认归档服务地址与内网连通性。',
  },
  DICOMWEB_BAD_RESPONSE: {
    code: 'DICOMWEB_BAD_RESPONSE',
    message: '归档服务返回的内容无法解析，本次台次影像未就绪。',
    retryable: true,
    scope: 'this_case',
    action: '请信息科核对归档接口版本与返回格式。',
  },
  DICOMWEB_ABORTED: {
    code: 'DICOMWEB_ABORTED',
    message: '本次归档请求已取消。',
    retryable: true,
    scope: 'this_case',
    action: '重新选择台次即可发起新的检索。',
  },
  DICOMWEB_CONFIG: {
    code: 'DICOMWEB_CONFIG',
    message: '归档服务地址或访问令牌未配置，无法检索归档影像。',
    retryable: false,
    scope: 'all_cases',
    action: '请信息科补齐 DICOMWEB_BASE_URL 与 DICOMWEB_TOKEN 后重启服务。',
  },
};

export interface DicomwebErrorOptions {
  /** 覆盖默认降级说明（用于补充上下文，不用于掩盖错误码）。 */
  message?: string;
  httpStatus?: number;
  /** 排查用的细节（响应体摘要等），不进入界面文案。 */
  detail?: string;
}

/** 归档侧错误：带错误码、HTTP 状态与降级说明。 */
export class DicomwebError extends Error {
  readonly code: DicomwebErrorCode;
  readonly httpStatus: number | undefined;
  readonly degradation: DicomwebDegradation;
  readonly detail: string | undefined;

  constructor(code: DicomwebErrorCode, options: DicomwebErrorOptions = {}) {
    const degradation = DICOMWEB_DEGRADATIONS[code];
    super(options.message ?? degradation.message);
    this.name = 'DicomwebError';
    this.code = code;
    this.httpStatus = options.httpStatus;
    this.degradation = degradation;
    this.detail = options.detail;
  }
}

/** 是否是本模块抛出的归档错误。 */
export function isDicomwebError(error: unknown): error is DicomwebError {
  return error instanceof DicomwebError;
}

/** 把任意异常归一成错误码 + 中文降级说明，未知异常一律按归档不可达处理。 */
export function describeDicomwebError(error: unknown): {
  code: DicomwebErrorCode;
  message: string;
  degradation: DicomwebDegradation;
  httpStatus?: number;
  detail?: string;
} {
  if (isDicomwebError(error)) {
    return {
      code: error.code,
      message: error.message,
      degradation: error.degradation,
      httpStatus: error.httpStatus,
      detail: error.detail,
    };
  }
  const degradation = DICOMWEB_DEGRADATIONS.DICOMWEB_NETWORK;
  return {
    code: 'DICOMWEB_NETWORK',
    message: degradation.message,
    degradation,
    detail: error instanceof Error ? error.message : String(error),
  };
}

/** HTTP 状态码 → 归档错误码。 */
export function mapHttpStatus(status: number): DicomwebErrorCode {
  if (status === 401) {
    return 'DICOMWEB_UNAUTHORIZED';
  }
  if (status === 403) {
    return 'DICOMWEB_FORBIDDEN';
  }
  if (status === 404) {
    return 'DICOMWEB_NOT_FOUND';
  }
  if (status >= 500) {
    return 'DICOMWEB_NETWORK';
  }
  return 'DICOMWEB_BAD_RESPONSE';
}
