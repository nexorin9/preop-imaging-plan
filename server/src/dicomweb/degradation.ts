/**
 * 影像侧失败路径与降级：把归档侧的每一种失败翻译成界面看得见的状态。
 *
 * 为什么单独成一层：源产品（github_ref/viewers/extensions/default/src/DicomWebDataSource/retrieveRendered.ts
 * 的 fetchRenderedURL）在 401/403/AbortError/网络异常时一律 `return { url: null }`，
 * 只在控制台打一行 warn。界面拿到的只有「没有画面」——系统故障与「这台手术没有片子」长得一模一样，
 * 术者据此以为检查没归档，流程就错了。
 *
 * 本层的纪律：
 * - 每种失败有自己的错误码、自己的界面徽标、自己的建议动作（来自 errors.ts 的降级表）；
 * - 失败只影响当前台次（除网络类影响全部台次），其余台次照常；
 * - 失败时保留最后一次成功检索的时间，界面据此显示「上次成功取到影像是什么时候」；
 * - rendered 端点缺失不是失败：退回逐实例 frames 取像素，画面照样能用，只标注退化；
 * - 实例数少于序列声明不是「序列不可用」以外的任何东西：标「归档未就绪」，不按不完整序列做测量。
 */

import { DicomwebClient } from './client.ts';
import type { RenderedInstance } from './client.ts';
import { DICOMWEB_DEGRADATIONS, DicomwebError, describeDicomwebError } from './errors.ts';
import type { DicomwebDegradation, DicomwebErrorCode } from './errors.ts';
import { maskIdentifier, silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';

/* ------------------------------------------------------------------ *
 * 类型
 * ------------------------------------------------------------------ */

/** 影像就绪状态：ready 可测量 / not_ready 取不到或取不全 / no_archive 归档里确实没有。 */
export type ImagingReadiness = 'ready' | 'not_ready' | 'no_archive';

/** 界面呈现基调：error 红底、warning 黄底、neutral 中性（空态不是错误）。 */
export type FailureTone = 'error' | 'warning' | 'neutral';

/** 一种失败在界面上的样子。 */
export interface FailurePresentation {
  /** 徽标文案（短，四个到八个字）。 */
  badge: string;
  /** 呈现基调。 */
  tone: FailureTone;
  /** 补充说明：一句话说清「发生了什么、影响什么」。 */
  detail: string;
}

/** 某个台次的影像就绪状态。 */
export interface CaseImagingState {
  case_id: string;
  encounter_no: string;
  readiness: ImagingReadiness;
  /** 错误码；空态与就绪不带。 */
  code?: DicomwebErrorCode;
  /** 界面可见的说明文案。 */
  message: string;
  /** 建议动作（写清找谁、改什么）。 */
  action: string;
  /** 是否值得重试。 */
  retryable: boolean;
  /** 影响范围。 */
  scope: 'this_case' | 'all_cases';
  /** 徽标文案。 */
  badge: string;
  /** 呈现基调。 */
  tone: FailureTone;
  /** 补充说明。 */
  detail: string;
  /** 最后一次成功检索到影像的时间（失败时保留，不清空）。 */
  last_successful_at?: string;
  /** 最近一次失败的时间。 */
  last_failure_at?: string;
}

/** 归档未就绪（实例数少于序列声明）的错误码。 */
export const ARCHIVE_NOT_READY_CODE = 'ARCHIVE_NOT_READY';

/** 序列归档就绪判定结果。 */
export interface ArchiveReadiness {
  ready: boolean;
  code?: typeof ARCHIVE_NOT_READY_CODE;
  message?: string;
  /** 归档声明的实例数（序列清单里的 NumberOfInstances）。 */
  declaredInstances?: number;
  /** 实际取回的实例数。 */
  retrievedInstances: number;
}

/** 取像素的结果（含退化说明）。 */
export interface RenderedResult {
  bytes: Uint8Array;
  byteLength: number;
  contentType: string;
  /** 取像素走的是哪条路：rendered（归档整实例渲染）/ frames（逐实例按层号）。 */
  source: 'rendered' | 'frames';
  /** 是否走了退化路径。 */
  degraded: boolean;
  /** 退化说明（只在退化时出现）。 */
  note?: string;
}

/* ------------------------------------------------------------------ *
 * 失败 → 界面呈现
 * ------------------------------------------------------------------ */

/**
 * 错误码 → 界面呈现。
 *
 * 关键区分：
 * - `no_archive` 类的 404 是**中性空态**（不是系统故障）：徽标不报红；
 * - 超时是**黄底警告**（可重试）；
 * - 未授权 / 禁止访问 / 网络中断是**红底错误**（要么要人处理，要么全院台次都受影响）。
 */
export const FAILURE_PRESENTATIONS: Record<DicomwebErrorCode, FailurePresentation> = {
  DICOMWEB_UNAUTHORIZED: {
    badge: '需重新授权',
    tone: 'error',
    detail: '归档令牌过期或无效，本次台次取不到影像，其余台次不受影响。',
  },
  DICOMWEB_FORBIDDEN: {
    badge: '无权读取',
    tone: 'error',
    detail: '当前令牌没有该患者的影像读取权限，本次台次取不到影像。',
  },
  DICOMWEB_NOT_FOUND: {
    badge: '暂无归档影像',
    tone: 'neutral',
    detail: '归档里没有这次住院的影像，先确认检查是否已完成归档。',
  },
  DICOMWEB_TIMEOUT: {
    badge: '影像未就绪',
    tone: 'warning',
    detail: '归档响应超时，本次台次影像未就绪，已保留最后一次成功检索的时间。',
  },
  DICOMWEB_NETWORK: {
    badge: '归档不可达',
    tone: 'error',
    detail: '连不上归档服务，全部台次都取不到影像。',
  },
  DICOMWEB_BAD_RESPONSE: {
    badge: '影像未就绪',
    tone: 'warning',
    detail: '归档返回的内容无法解析，本次台次影像未就绪。',
  },
  DICOMWEB_ABORTED: {
    badge: '检索已取消',
    tone: 'neutral',
    detail: '本次归档检索已取消，重新选择台次即可重新发起。',
  },
  DICOMWEB_CONFIG: {
    badge: '归档未配置',
    tone: 'error',
    detail: '归档地址或访问令牌未配置，全部台次都取不到影像。',
  },
};

/** 就绪状态的徽标（成功侧）。 */
export const READY_PRESENTATION: FailurePresentation = {
  badge: '影像就绪',
  tone: 'neutral',
  detail: '归档影像已取回，可进入测量。',
};

/** 空态文案（与 errors.ts 的降级表保持同一句口径）。 */
export const NO_ARCHIVE_MESSAGE = '本次住院没有可调起的归档影像，请确认检查是否已完成归档。';

/**
 * 把异常翻译成界面可见的失败状态。
 *
 * 未知异常一律按「归档不可达」处理——宁可报红，也不把没见过的故障说成「没有片子」。
 */
export function describeFailure(error: unknown): {
  code: DicomwebErrorCode;
  message: string;
  action: string;
  retryable: boolean;
  scope: 'this_case' | 'all_cases';
  presentation: FailurePresentation;
} {
  const described = describeDicomwebError(error);
  return {
    code: described.code,
    message: described.message,
    action: described.degradation.action,
    retryable: described.degradation.retryable,
    scope: described.degradation.scope,
    presentation: FAILURE_PRESENTATIONS[described.code],
  };
}

/** 就绪状态 → 空态 / 未就绪 的判定。 */
export function readinessForCode(code: DicomwebErrorCode): ImagingReadiness {
  // 404 是「归档里确实没有」，不是系统故障；其余失败都是「未就绪」。
  return code === 'DICOMWEB_NOT_FOUND' ? 'no_archive' : 'not_ready';
}

/* ------------------------------------------------------------------ *
 * 台次影像状态跟踪
 * ------------------------------------------------------------------ */

export interface CaseImagingTrackerOptions {
  logger?: StructuredLogger;
  /** 取当前时间（测试可注入）。 */
  now?: () => string;
  /**
   * 状态变化回调（T44 实时推送接这里）。
   *
   * 归档不可达是现场最常见的故障，界面必须**当场**看到「这台台次的片子
   * 取不到了」，而不是等谁下一次手动打开预检才发现。回调只负责把
   * 状态递出去，不改变跟踪器本身的判定口径。
   */
  onStateChange?: (state: CaseImagingState) => void;
}

/**
 * 台次影像状态跟踪器。
 *
 * 记住每个台次「现在能不能量」以及「上次成功取到影像是什么时候」。
 * 失败不清空成功时间——那正是术者要问的：「上次还能看到片子是什么时候？」
 */
export class CaseImagingTracker {
  private readonly states = new Map<string, CaseImagingState>();
  private readonly logger: StructuredLogger;
  private readonly now: () => string;

  private readonly onStateChange?: (state: CaseImagingState) => void;

  constructor(options: CaseImagingTrackerOptions = {}) {
    this.logger = options.logger ?? silentLogger;
    this.now = options.now ?? (() => new Date().toISOString());
    this.onStateChange = options.onStateChange;
  }

  /** 记录一次成功检索。 */
  recordSuccess(caseId: string, encounterNo: string, at?: string): CaseImagingState {
    const timestamp = at ?? this.now();
    const previous = this.states.get(caseId);
    const state: CaseImagingState = {
      case_id: caseId,
      encounter_no: encounterNo,
      readiness: 'ready',
      message: '归档影像已取回，可进入测量。',
      action: '',
      retryable: false,
      scope: 'this_case',
      badge: READY_PRESENTATION.badge,
      tone: READY_PRESENTATION.tone,
      detail: READY_PRESENTATION.detail,
      last_successful_at: timestamp,
      last_failure_at: previous?.last_failure_at,
    };
    this.states.set(caseId, state);
    this.logger.info('case_imaging_state', {
      case_id: maskIdentifier(caseId),
      encounter_no: maskIdentifier(encounterNo),
      readiness: state.readiness,
    });
    this.notify(state);
    return state;
  }

  /** 记录一次失败：保留最后一次成功检索的时间。 */
  recordFailure(caseId: string, encounterNo: string, error: unknown, at?: string): CaseImagingState {
    const timestamp = at ?? this.now();
    const described = describeFailure(error);
    const previous = this.states.get(caseId);
    const state: CaseImagingState = {
      case_id: caseId,
      encounter_no: encounterNo,
      readiness: readinessForCode(described.code),
      code: described.code,
      message: described.message,
      action: described.action,
      retryable: described.retryable,
      scope: described.scope,
      badge: described.presentation.badge,
      tone: described.presentation.tone,
      detail: described.presentation.detail,
      last_successful_at: previous?.last_successful_at,
      last_failure_at: timestamp,
    };
    this.states.set(caseId, state);
    this.logger.warn('case_imaging_state', {
      case_id: maskIdentifier(caseId),
      encounter_no: maskIdentifier(encounterNo),
      readiness: state.readiness,
      code: state.code,
      scope: state.scope,
    });
    this.notify(state);
    return state;
  }

  /**
   * 把状态变化递出去（回调抛异常不打断跟踪器自身的记录）。
   *
   * 推送是「锦上添花」：它挂了不该影响归档检索的判定与留痕。
   */
  private notify(state: CaseImagingState): void {
    if (!this.onStateChange) return;
    try {
      this.onStateChange(state);
    } catch (error) {
      this.logger.warn('case_imaging_state_notify_failed', {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 读某个台次的状态。 */
  get(caseId: string): CaseImagingState | undefined {
    return this.states.get(caseId);
  }

  /** 全量快照（台次板渲染用）。 */
  snapshot(): CaseImagingState[] {
    return [...this.states.values()];
  }
}

/* ------------------------------------------------------------------ *
 * 序列归档就绪判定
 * ------------------------------------------------------------------ */

/**
 * 判定一条序列的归档是否就绪。
 *
 * 口径：归档声明的实例数（序列清单里的 NumberOfInstances）大于实际取回的实例数时，
 * 说明检查还在归档中——此时按这条序列做测量会量到半截影像。
 * 因此标「归档未就绪」，不把它当作可用序列。
 */
export function assessArchiveReadiness(
  declaredInstances: number | undefined,
  retrievedInstances: number,
): ArchiveReadiness {
  const declared =
    typeof declaredInstances === 'number' && Number.isFinite(declaredInstances)
      ? declaredInstances
      : undefined;
  if (declared !== undefined && retrievedInstances < declared) {
    return {
      ready: false,
      code: ARCHIVE_NOT_READY_CODE,
      message: `归档未就绪：该序列声明 ${declared} 个实例，实际只取回 ${retrievedInstances} 个，检查仍在归档中，暂不按该序列做测量`,
      declaredInstances: declared,
      retrievedInstances,
    };
  }
  return {
    ready: true,
    declaredInstances: declared,
    retrievedInstances,
  };
}

/* ------------------------------------------------------------------ *
 * 取像素：rendered 缺失时退回 frames
 * ------------------------------------------------------------------ */

/** 归档「没有这个端点」的状态码：端点不存在、方法不允许、未实现。 */
const ENDPOINT_MISSING_STATUS = new Set([404, 405, 501]);

/** 判断某个失败是不是「归档没有这个端点」。 */
export function isEndpointMissing(error: unknown): boolean {
  if (!(error instanceof DicomwebError)) {
    return false;
  }
  if (error.httpStatus !== undefined && ENDPOINT_MISSING_STATUS.has(error.httpStatus)) {
    return true;
  }
  return error.code === 'DICOMWEB_NOT_FOUND';
}

/**
 * 取实例像素：优先 rendered 整实例渲染，缺失时退回逐实例 frames。
 *
 * 退化路径同样要产出**可用画面**——frames 只是没有归档预设的窗宽窗位，
 * 像素本身是一样的，术者照样能量长度与角度。
 */
export async function fetchRenderedWithFallback(
  client: DicomwebClient,
  params: { studyUid: string; seriesUid: string; sopUid: string; frameNumber: number },
): Promise<RenderedResult> {
  try {
    const rendered: RenderedInstance = await client.fetchRenderedInstance(
      params.studyUid,
      params.seriesUid,
      params.sopUid,
    );
    return {
      bytes: rendered.bytes,
      byteLength: rendered.byteLength,
      contentType: rendered.contentType,
      source: 'rendered',
      degraded: false,
    };
  } catch (error) {
    if (!isEndpointMissing(error)) {
      throw error;
    }
    // 归档没开 rendered：退回逐实例 frames，画面照样可用。
    const frame = await client.fetchRenderedFrame(
      params.studyUid,
      params.seriesUid,
      params.sopUid,
      params.frameNumber,
    );
    return {
      bytes: frame.bytes,
      byteLength: frame.byteLength,
      contentType: frame.contentType,
      source: 'frames',
      degraded: true,
      note: '归档未提供 rendered 端点，已退回逐实例 frames 取像素（画面可用，窗宽窗位可能与归档预设不同）',
    };
  }
}

/* ------------------------------------------------------------------ *
 * 降级说明的对外视图
 * ------------------------------------------------------------------ */

/** 降级表的可读快照（供报表与界面取用，不直接暴露内部类型）。 */
export function listDegradations(): Array<DicomwebDegradation & { badge: string; tone: FailureTone }> {
  return (Object.keys(DICOMWEB_DEGRADATIONS) as DicomwebErrorCode[]).map((code) => ({
    ...DICOMWEB_DEGRADATIONS[code],
    badge: FAILURE_PRESENTATIONS[code].badge,
    tone: FAILURE_PRESENTATIONS[code].tone,
  }));
}
