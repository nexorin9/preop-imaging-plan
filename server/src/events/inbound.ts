/**
 * 入站双模式：**排台回调** 或 **轮询拉取**（配置切换，两者不同时生效）。
 *
 * 现场两种情况都有：
 * - 排台系统能推（他们那边有事件总线）→ 用回调，台次一改就通知本服务；
 * - 排台系统推不了（老系统 / 只开放查询接口）→ 用轮询，本服务定期拉台次清单。
 *
 * **为什么不同时生效**：两条通道同时开，同一次台次变更会被受理两次
 * （虽然有指纹去重兜底，但多出的那次仍会让台次板多闪一次、
 * 多写一行事件）。所以按配置**只开一条**：
 * - 回调模式下，打轮询接口 → 409 `INBOUND_MODE_CALLBACK`；
 * - 轮询模式下，收回调 → 409 `INBOUND_MODE_POLL`。
 *
 * 两条通道最终都汇到**同一个受理口径**（`RealtimeEventStore.ingest`）：
 * 算指纹 → 占指纹 → 落事件 → 推总线。指纹相同就是同一次变更，
 * 只处理一次，**不重复触发刷新与写回**。
 */

import { silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';
import type { CaseDateRange, CaseFetchResult } from '../adapters/types.ts';
import type { EventBus } from './bus.ts';
import type { InboundChannel, InboundIngestResult, RealtimeEventStore } from './store.ts';
import type { RealtimeEventType } from './types.ts';
import { computeEventFingerprint } from './types.ts';

/** 入站模式。 */
export const INBOUND_MODES = ['callback', 'poll'] as const;
export type InboundMode = (typeof INBOUND_MODES)[number];

/** 模式的中文标签（界面与命令行显示用）。 */
export const INBOUND_MODE_LABELS: Record<InboundMode, string> = {
  callback: '排台回调',
  poll: '轮询拉取',
};

/** 环境变量名（写进 `.env.example`，只列变量名不列值）。 */
export const INBOUND_MODE_ENV_KEY = 'PREOP_INBOUND_MODE';

/** 默认模式：回调（排台侧能推就用推；推不了再改配置切轮询）。 */
export const INBOUND_MODE_DEFAULT: InboundMode = 'callback';

/**
 * 解析入站模式。
 *
 * 配错**不静默**：环境变量给了不认识的值时退回默认模式，
 * 并在返回值里说明用的是哪一份口径（`source` 字段），由调用方写进日志。
 */
export function resolveInboundMode(
  env: Record<string, string | undefined> = process.env,
): { mode: InboundMode; source: 'defaults' | 'environment'; warning: string | null } {
  const raw = (env[INBOUND_MODE_ENV_KEY] ?? '').trim().toLowerCase();
  if (raw === '') {
    return { mode: INBOUND_MODE_DEFAULT, source: 'defaults', warning: null };
  }
  if ((INBOUND_MODES as readonly string[]).includes(raw)) {
    return { mode: raw as InboundMode, source: 'environment', warning: null };
  }
  return {
    mode: INBOUND_MODE_DEFAULT,
    source: 'defaults',
    warning:
      `${INBOUND_MODE_ENV_KEY}=「${raw}」不是认识的模式（${INBOUND_MODES.join(' / ')}），` +
      `已退回默认模式「${INBOUND_MODE_DEFAULT}」。`,
  };
}

/** 轮询用的台次来源（正式接口适配器满足这个形状）。 */
export interface InboundPollSource {
  /** 取一段排台时间窗内的台次清单。 */
  fetchCases(range: CaseDateRange): Promise<CaseFetchResult>;
}

/** 一轮轮询的结果。 */
export interface InboundPollResult {
  mode: 'poll';
  /** 本轮取数时刻。 */
  fetched_at: string;
  /** 取到的台次条数。 */
  total: number;
  /** 判定为变更的台次数。 */
  changed: number;
  /** 与上次一致的台次数（指纹相同，未重复处理）。 */
  unchanged: number;
  /** 降级行数（不静默丢）。 */
  degraded: number;
  /** 首次受理的变更数。 */
  accepted: number;
  /** 判定为重复投递的次数。 */
  duplicates: number;
  /** 这一路取数是否整体受限（连不上 / 权限不足 / 视图不存在）。 */
  restricted: boolean;
  /** 受限说明（未受限时为 null）。 */
  restriction: CaseFetchResult['restriction'] | null;
  /** 面向人的一句话说明。 */
  message: string;
}

export interface InboundEventServiceOptions {
  /** 事件存储（去重台账 + 事件流）。 */
  store: RealtimeEventStore;
  /** 事件总线（受理后推上去）。 */
  bus: EventBus;
  /** 入站模式。 */
  mode?: InboundMode;
  /** 结构化日志器。 */
  logger?: StructuredLogger;
  /** 时钟注入（测试用）。 */
  now?: () => string;
  /** 轮询时间窗（缺省取今天 00:00 至明天 00:00）。 */
  pollRange?: () => CaseDateRange;
}

/**
 * 入站事件服务：受理台次变更，落事件、推总线、记去重台账。
 *
 * 受理路径只有一条（`ingestCaseChanged`），回调与轮询都走它——
 * 两处各写一份必然长出两套去重口径。
 */
export class InboundEventService {
  private readonly store: RealtimeEventStore;
  private readonly bus: EventBus;
  private readonly logger: StructuredLogger;
  private readonly now: () => string;
  private readonly pollRange: () => CaseDateRange;
  readonly mode: InboundMode;
  /** 各台次最近一次被受理的指纹（轮询比对用，避免每轮都去查库）。 */
  private readonly lastFingerprints = new Map<string, string>();
  /** 上一轮轮询的结果（界面与命令行自检用）。 */
  private lastPoll: InboundPollResult | null = null;

  constructor(options: InboundEventServiceOptions) {
    this.store = options.store;
    this.bus = options.bus;
    this.logger = options.logger ?? silentLogger;
    this.now = options.now ?? (() => new Date().toISOString());
    this.mode = options.mode ?? INBOUND_MODE_DEFAULT;
    this.pollRange = options.pollRange ?? defaultPollRange;
  }

  /** 上一轮轮询结果（没跑过轮询时为 null）。 */
  get lastPollResult(): InboundPollResult | null {
    return this.lastPoll;
  }

  /**
   * 受理一次台次变更。
   *
   * 重复投递（同指纹）时：**不落事件、不推总线**，
   * 台次板不会多闪一次，写回队列也不会被多触发一次。
   */
  ingestCaseChanged(input: {
    case_id: string;
    payload?: Record<string, unknown>;
    upstream_event_id?: string | null;
    channel?: InboundChannel;
    event_type?: RealtimeEventType;
    plan_version?: number | null;
    created_by?: string | null;
  }): InboundIngestResult {
    const caseId = (input.case_id ?? '').trim();
    if (caseId === '') {
      throw new InboundEventError(
        'INBOUND_CASE_ID_MISSING',
        '台次变更回调必须带台次号（case_id）：没有台次号就不知道是哪台手术变了。',
      );
    }
    const result = this.store.ingest({
      case_id: caseId,
      event_type: input.event_type ?? 'case_changed',
      upstream_event_id: input.upstream_event_id ?? null,
      channel: input.channel ?? 'callback',
      payload: input.payload ?? {},
      plan_version: input.plan_version ?? null,
      created_by: input.created_by ?? null,
    });

    if (result.accepted && result.event) {
      this.lastFingerprints.set(caseId, result.fingerprint);
      // 推总线：SSE 端订阅了总线，这一推就到了浏览器。
      this.bus.publish(result.event);
      this.logger.info('inbound_event_accepted', {
        case_id: caseId,
        event_type: result.event.event_type,
        event_id: result.event.event_id,
        channel: input.channel ?? 'callback',
      });
    } else {
      this.logger.info('inbound_event_duplicate', {
        case_id: caseId,
        fingerprint: result.fingerprint,
        channel: input.channel ?? 'callback',
      });
    }
    return result;
  }

  /**
   * 跑一轮轮询：拉台次清单 → 与上一轮比对 → 只把**变了**的台次受理进去。
   *
   * 比对口径就是事件指纹：台次内容没变 → 指纹相同 → 判未变更，不落事件。
   */
  async pollOnce(source: InboundPollSource): Promise<InboundPollResult> {
    const fetchedAt = this.now();
    let result: CaseFetchResult;
    try {
      result = await source.fetchCases(this.pollRange());
    } catch (error) {
      // 拉取失败不算「今天没有台次」——那是把系统故障伪装成没有数据。
      const message =
        `轮询拉取台次失败：${error instanceof Error ? error.message : String(error)}` +
        '（请找信息科核对排台接口地址、令牌与网络）';
      this.logger.error('inbound_poll_failed', {
        reason: error instanceof Error ? error.message : String(error),
      });
      const failure: InboundPollResult = {
        mode: 'poll',
        fetched_at: fetchedAt,
        total: 0,
        changed: 0,
        unchanged: 0,
        degraded: 0,
        accepted: 0,
        duplicates: 0,
        restricted: true,
        restriction: {
          code: 'INBOUND_POLL_FAILED',
          badge: '拉取失败',
          message,
          action: '找信息科核对排台接口地址、令牌与网络后重试',
          scope: 'all_cases',
          fallback_source: null,
          original_error_code: null,
          detail: error instanceof Error ? error.message : String(error),
        },
        message,
      };
      this.lastPoll = failure;
      return failure;
    }

    let changed = 0;
    let unchanged = 0;
    let accepted = 0;
    let duplicates = 0;
    for (const record of result.cases) {
      const payload = { ...record } as Record<string, unknown>;
      const fingerprint = computeEventFingerprint({
        case_id: record.case_id,
        event_type: 'case_changed',
        upstream_event_id: null,
        payload,
      });
      // 内存快路径：内容与上一轮一致 → 不必去碰库（每轮几百台，
      // 每次都开写事务去撞一次唯一索引会把 WAL 写满）。
      if (this.lastFingerprints.get(record.case_id) === fingerprint) {
        unchanged += 1;
        continue;
      }
      const ingested = this.store.ingest({
        case_id: record.case_id,
        event_type: 'case_changed',
        upstream_event_id: null,
        channel: 'poll',
        payload,
      });
      if (ingested.duplicate) {
        // 库里已受理过（多半是本进程刚重启，内存指纹表还是空的）：
        // 判未变更，不重复落事件。
        duplicates += 1;
        unchanged += 1;
        this.lastFingerprints.set(record.case_id, ingested.fingerprint);
        continue;
      }
      changed += 1;
      accepted += 1;
      this.lastFingerprints.set(record.case_id, ingested.fingerprint);
      if (ingested.event) {
        this.bus.publish(ingested.event);
      }
    }

    const summary: InboundPollResult = {
      mode: 'poll',
      fetched_at: fetchedAt,
      total: result.cases.length,
      changed,
      unchanged,
      degraded: result.degraded.length,
      accepted,
      duplicates,
      restricted: result.source_restricted === true,
      restriction: result.restriction ?? null,
      message:
        `轮询完成：取到 ${result.cases.length} 台台次，变更 ${changed} 台（受理 ${accepted} 台、` +
        `重复 ${duplicates} 台未重复处理），降级行 ${result.degraded.length} 行。`,
    };
    this.lastPoll = summary;
    this.logger.info('inbound_poll_finished', {
      total: summary.total,
      changed: summary.changed,
      accepted: summary.accepted,
      duplicates: summary.duplicates,
      degraded: summary.degraded,
      restricted: summary.restricted,
    });
    return summary;
  }
}

/** 入站事件错误（带错误码与面向人的原因）。 */
export class InboundEventError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'InboundEventError';
    this.code = code;
  }
}

/** 今天的排台时间窗（本地时区口径：00:00 至次日 00:00）。 */
export function defaultPollRange(now: () => string = () => new Date().toISOString()): CaseDateRange {
  const current = new Date(now());
  const from = new Date(current.getFullYear(), current.getMonth(), current.getDate(), 0, 0, 0);
  const to = new Date(current.getFullYear(), current.getMonth(), current.getDate() + 1, 0, 0, 0);
  const pad = (value: number): string => String(value).padStart(2, '0');
  const stamp = (date: Date): string =>
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return { from: stamp(from), to: stamp(to) };
}
