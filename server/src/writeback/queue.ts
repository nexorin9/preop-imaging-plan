/**
 * 写回重投队列：排台系统暂时挂不上时，替术者把这版方案一次次送出去。
 *
 * 一句话职责：**「这一版方案还没挂回台次」这件事，有人管、有人催、有人兜底。**
 *
 * 三条不可拆的纪律：
 *
 * 1. **队列负责「什么时候重投」，幂等键负责「重投不会产生第二份」**。
 *    两者必须成对存在：只做退避不做幂等，重投就是重复建方案；
 *    只做幂等不做退避，一次网络抖动就等于这份方案永远送不出去。
 *    本模块的每次重投都带**同一把**幂等键 `plan/{case_id}/{plan_version}`，
 *    队列行的主键就是这把键（R9）。
 * 2. **退避有上限，超次进死信，不无限重投**。
 *    第 1 次等 1 秒、第 2 次等 4 秒、第 3 次等 16 秒（`config.ts` 里写死默认值，
 *    可用环境变量覆盖），三次退避走完仍未拿到真回执 → 本版进死信，
 *    条目**一条不丢**，交人工重放通道处理（`npm run replay-writeback`，见 T30）。
 * 3. **「已挂回台次」只认真回执**。
 *    队列自己不知道排台系统收没收到，只认写回客户端拿回来的 2xx / 409；
 *    队列的终态再回写方案状态机（succeeded → `written_back`，超次 → `write_failed`），
 *    由状态机把关（缺回执 / 未确认 / 非法迁移一律拒下，库里的状态一行不动）。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/services/index.ts`
 * 注册的 `MeasurementService`）**没有重投队列**——它的写回终点是自依赖的 PACS 归档
 * （STOW-RS 推 DICOM SR），失败就是失败，没有「过会儿再送一次」这件事。
 * 可借的是它的**失败要分类、要留痕**的做法（`MeasurementService.ts` 的 `EVENTS` 枚举）；
 * 「退避重投 + 幂等键 + 终态回写方案状态」这一整套是院内排台业务**新建**的
 * （见 spec.md §11「开源对照」）。
 */

import {
  PLAN_ACTOR_ROLES,
  PLAN_TRANSITION_TRIGGERS,
  PlanStateError,
} from '../domain/planState.ts';
import type { PlanStatus, PlanTransitionContext, PlanTransitionResult } from '../domain/planState.ts';
import type { AuditEntryInput } from '../domain/audit.ts';
import { buildPlanIdempotencyKey } from '../domain/idempotency.ts';
import { backoffDelayMs, resolveWritebackQueueConfig } from '../config.ts';
import type { WritebackQueueConfig } from '../config.ts';
import { silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';
import { WritebackQueueStore } from '../store/writebackQueue.ts';
import type {
  WritebackQueueRecord,
  WritebackQueueRecovery,
  WritebackQueueState,
} from '../store/writebackQueue.ts';
import { WritebackClient } from './client.ts';
import { buildWritebackRequestPlan } from './body.ts';
import { normalizePlanPayload } from './fieldAliases.ts';
import {
  buildPlanWritebackReceipt,
  classifyWritebackError,
  classifyWritebackResult,
} from './receipts.ts';
import type {
  WritebackBadgeTone,
  WritebackReceiptClass,
  WritebackReceiptClassification,
} from './receipts.ts';

/* ------------------------------------------------------------------ *
 * 队列状态机
 * ------------------------------------------------------------------ */

/** 队列状态迁移的触发条件。 */
export const WRITEBACK_QUEUE_TRIGGERS = {
  /** 入队（首次登记待投递）。 */
  QUEUE_ENQUEUED: 'queue_enqueued',
  /** 取出占用，开始投递。 */
  QUEUE_CLAIMED: 'queue_claimed',
  /** 投递失败但仍可重试，排进退避。 */
  QUEUE_RETRY_SCHEDULED: 'queue_retry_scheduled',
  /** 投递失败且不可重试（排台侧逐字段驳回等）。 */
  QUEUE_NON_RETRYABLE: 'queue_non_retryable_failure',
  /** 退避重试次数用尽。 */
  QUEUE_RETRIES_EXHAUSTED: 'queue_retries_exhausted',
  /** 拿到真实回执（2xx / 409）。 */
  QUEUE_WRITEBACK_SUCCEEDED: 'queue_writeback_succeeded',
  /** 方案已是「已写回」，未重复投递。 */
  QUEUE_ALREADY_WRITTEN_BACK: 'queue_already_written_back',
  /** 方案状态不允许写回（草稿 / 已作废）。 */
  QUEUE_PLAN_STATE_BLOCKED: 'queue_plan_state_blocked',
  /** 人工重放：死信行被重新占用，按同一把幂等键再投一次。 */
  QUEUE_REPLAYED: 'queue_replayed',
  /** 人工重放仍未成功：这一版继续留在死信里，条目一条不丢。 */
  QUEUE_REPLAY_FAILED: 'queue_replay_failed',
  /** 进程中断后续跑：卡在「投递中」的行被接回队列。 */
  QUEUE_RECOVERED: 'queue_recovered',
} as const;

export type WritebackQueueTrigger = (typeof WRITEBACK_QUEUE_TRIGGERS)[keyof typeof WRITEBACK_QUEUE_TRIGGERS];

/** 队列状态迁移触发条件中文标签。 */
export const WRITEBACK_QUEUE_TRIGGER_LABELS: Record<WritebackQueueTrigger, string> = {
  queue_enqueued: '入队待投递',
  queue_claimed: '取出占用，开始投递',
  queue_retry_scheduled: '投递失败，排进退避待重投',
  queue_non_retryable_failure: '投递失败且不可重试',
  queue_retries_exhausted: '退避重试次数用尽',
  queue_writeback_succeeded: '拿到真实回执',
  queue_already_written_back: '方案已是已写回，未重复投递',
  queue_plan_state_blocked: '方案状态不允许写回',
  queue_replayed: '人工重放（死信行被接手）',
  queue_replay_failed: '人工重放仍未成功',
  queue_recovered: '进程中断后续跑（接回待投递）',
};

/** 一条合法的队列状态迁移。 */
export interface WritebackQueueTransition {
  from: WritebackQueueState;
  to: WritebackQueueState;
  trigger: WritebackQueueTrigger;
  /** 说明（中文）。 */
  description: string;
}

/**
 * 合法迁移表：10 条。
 *
 * `succeeded` 与 `dead` 是**终态**——终态不自动复活：
 * 重来的活由人工重放通道接手（`dead → retrying` 这一条），不改这一行此前的历史。
 *
 * `retrying → dead` 有两个触发条件（退避用尽 / 人工重放仍未成功）：
 * 两者落到的终态一样，区别只在「为什么」，由触发条件写进审计说明。
 */
export const WRITEBACK_QUEUE_TRANSITIONS: readonly WritebackQueueTransition[] = [
  {
    from: 'pending',
    to: 'retrying',
    trigger: WRITEBACK_QUEUE_TRIGGERS.QUEUE_CLAIMED,
    description: '取出到期条目并占用，开始向排台系统投递',
  },
  {
    from: 'pending',
    to: 'dead',
    trigger: WRITEBACK_QUEUE_TRIGGERS.QUEUE_NON_RETRYABLE,
    description: '排台侧逐字段驳回（4xx）等不可重试的失败：直接进死信，不再自动重投',
  },
  {
    from: 'pending',
    to: 'succeeded',
    trigger: WRITEBACK_QUEUE_TRIGGERS.QUEUE_ALREADY_WRITTEN_BACK,
    description: '方案状态已是「已写回」：未重复投递，直接收尾（不产生第二份方案）',
  },
  {
    from: 'pending',
    to: 'dead',
    trigger: WRITEBACK_QUEUE_TRIGGERS.QUEUE_PLAN_STATE_BLOCKED,
    description: '方案处于草稿或已作废：不得写回排台，进死信等人工处理',
  },
  {
    from: 'retrying',
    to: 'succeeded',
    trigger: WRITEBACK_QUEUE_TRIGGERS.QUEUE_WRITEBACK_SUCCEEDED,
    description: '拿到 2xx / 409 真实回执：方案已挂回台次',
  },
  {
    from: 'retrying',
    to: 'succeeded',
    trigger: WRITEBACK_QUEUE_TRIGGERS.QUEUE_ALREADY_WRITTEN_BACK,
    description: '方案状态已是「已写回」：未重复投递，直接收尾',
  },
  {
    from: 'retrying',
    to: 'pending',
    trigger: WRITEBACK_QUEUE_TRIGGERS.QUEUE_RETRY_SCHEDULED,
    description: '5xx / 网络中断等可重试失败：按指数退避排进下一次投递',
  },
  {
    from: 'retrying',
    to: 'dead',
    trigger: WRITEBACK_QUEUE_TRIGGERS.QUEUE_RETRIES_EXHAUSTED,
    description: '退避重试次数用尽仍未拿到真回执：进死信，条目保留等人工重放',
  },
  {
    from: 'dead',
    to: 'retrying',
    trigger: WRITEBACK_QUEUE_TRIGGERS.QUEUE_REPLAYED,
    description:
      '人工重放：信息科接手这一版方案，重新占用队列行，按同一把幂等键再投一次（不产生第二份方案）',
  },
  {
    from: 'retrying',
    to: 'dead',
    trigger: WRITEBACK_QUEUE_TRIGGERS.QUEUE_REPLAY_FAILED,
    description: '人工重放仍未拿到真回执：这一版继续留在死信里，条目一条不丢',
  },
  {
    from: 'retrying',
    to: 'pending',
    trigger: WRITEBACK_QUEUE_TRIGGERS.QUEUE_RECOVERED,
    description:
      '进程中断后续跑：这一行在「投递中」停得够久（上个进程已经退出），接回「待投递」按同一把幂等键重投',
  },
];

/** 队列错误码。 */
export const WRITEBACK_QUEUE_ERROR_CODES = [
  'WRITEBACK_QUEUE_ITEM_NOT_FOUND',
  'WRITEBACK_QUEUE_INVALID_TRANSITION',
  'WRITEBACK_QUEUE_PLAN_NOT_CONFIRMED',
  'WRITEBACK_QUEUE_PLAN_STATE_INVALID',
  'WRITEBACK_QUEUE_PAYLOAD_INVALID',
  'WRITEBACK_QUEUE_ITEM_DEAD',
] as const;

export type WritebackQueueErrorCode = (typeof WRITEBACK_QUEUE_ERROR_CODES)[number];

/** 队列错误：带错误码，命令行与界面直接显示。 */
export class WritebackQueueError extends Error {
  readonly code: WritebackQueueErrorCode;

  constructor(code: WritebackQueueErrorCode, message: string) {
    super(message);
    this.name = 'WritebackQueueError';
    this.code = code;
  }
}

/** 查一条合法迁移。 */
export function findQueueTransition(
  from: WritebackQueueState,
  to: WritebackQueueState,
): WritebackQueueTransition | undefined {
  return WRITEBACK_QUEUE_TRANSITIONS.find((item) => item.from === from && item.to === to);
}

/**
 * 按「起点 + 终点 + 触发条件」查一条合法迁移。
 *
 * 为什么需要它：`retrying → pending` 有**两个**触发条件
 * （投递失败排退避 / 进程中断后续跑），只按起终点查会拿到第一条——
 * 续跑那条的判定必须按触发条件精确命中，否则会把「续跑」误判成「退避重排」。
 */
export function findQueueTransitionByTrigger(
  from: WritebackQueueState,
  to: WritebackQueueState,
  trigger: WritebackQueueTrigger,
): WritebackQueueTransition | undefined {
  return WRITEBACK_QUEUE_TRANSITIONS.find(
    (item) => item.from === from && item.to === to && item.trigger === trigger,
  );
}

/** 队列状态的终态集合。 */
export const WRITEBACK_QUEUE_TERMINAL_STATES: readonly WritebackQueueState[] = ['succeeded', 'dead'];

/* ------------------------------------------------------------------ *
 * 方案状态联动
 * ------------------------------------------------------------------ */

/**
 * 队列写回方案状态时用到的**窄接口**。
 *
 * 窄接口是为了让队列不直接依赖某个 store 实现：
 * 队列要做的只有两件事——「这一版方案现在什么状态」「把它推进到某状态」，
 * 多知道一点就多耦合一点。真实实现是 `store/planStates.ts` 的 `PlanStateStore`。
 */
export interface WritebackPlanStateGateway {
  /** 读某版方案的当前状态；未登记返回 undefined。 */
  getPlanState(
    caseId: string,
    planVersion: number,
  ): { status: PlanStatus; status_label: string; idempotency_key: string } | undefined;
  /** 推进方案状态（判定在落库之前，非法迁移当场抛错、库一行不动）。 */
  advancePlanState(
    caseId: string,
    planVersion: number,
    to: PlanStatus,
    context: PlanTransitionContext,
  ): PlanTransitionResult;
}

/* ------------------------------------------------------------------ *
 * 队列服务
 * ------------------------------------------------------------------ */

/**
 * 写回过程中发出的实时事件（T44 实时推送接这里）。
 *
 * 事件类型取自 `events/types.ts` 的词表（写回回执 / 队列状态 / 方案状态变更）。
 * 这里**不直接依赖** events 模块（避免队列模块与界面模块互相咬住），
 * 只声明结构，由调用方决定往哪儿发（进程内总线 / 事件表）。
 */
export interface WritebackRealtimeEvent {
  event_type: 'writeback_receipt' | 'queue_status' | 'plan_state_changed';
  case_id: string;
  plan_version: number;
  payload: Record<string, unknown>;
}

export interface WritebackQueueOptions {
  /** 队列 store（落库与审计行都在这里）。 */
  store: WritebackQueueStore;
  /** 写回客户端（出站调用排台系统）。 */
  client: WritebackClient;
  /** 方案状态联动（终态回写方案状态）。 */
  planState: WritebackPlanStateGateway;
  /** 退避与重试上限；缺省从环境变量解析。 */
  config?: WritebackQueueConfig;
  /** 时钟注入（测试用，保证退避时刻可复现）。 */
  now?: () => string;
  /** 结构化日志器。 */
  logger?: StructuredLogger;
  /** 实时事件回调（写回回执 / 队列状态 / 方案状态变更）。 */
  onEvent?: (event: WritebackRealtimeEvent) => void;
}

/** 入队结果。 */
export interface WritebackEnqueueResult {
  /** 队列行。 */
  record: WritebackQueueRecord;
  /** true = 本次首次入队；false = 同键已入队（未新建第二行）。 */
  first_enqueue: boolean;
  /** 幂等键。 */
  idempotency_key: string;
}

/** 一次投递的结果。 */
export interface WritebackDeliveryResult {
  queue_id: string;
  case_id: string;
  plan_version: number;
  idempotency_key: string;
  /** 投递后的队列状态（终态或 pending）。 */
  queue_state: WritebackQueueState;
  /** 队列状态中文标签。 */
  queue_state_label: string;
  /** 已发出的请求次数。 */
  attempt_count: number;
  /** 已排过的退避次数。 */
  retry_count: number;
  /** 回执分类。 */
  receipt_class: WritebackReceiptClass;
  /** 界面徽标（中文）。 */
  badge: string;
  /** 徽标色调。 */
  tone: WritebackBadgeTone;
  /** 是否已挂回台次。 */
  written_back: boolean;
  /** 排台系统响应码；没拿到响应记 0。 */
  http_status: number;
  /** 回执号。 */
  receipt_code: string | null;
  /** 院内错误码。 */
  error_code: string | null;
  /** 下次投递时刻；不再重投时为 null。 */
  next_attempt_at: string | null;
  /** 本次排进的退避时长（毫秒）；不再重投时为 null。 */
  backoff_ms: number | null;
  /** 方案状态（推进后；未登记或未推进时为 null）。 */
  plan_status: PlanStatus | null;
  /** 投递前的方案状态。 */
  plan_status_before: PlanStatus | null;
  /** 方案状态联动失败时的说明。 */
  plan_state_error: string | null;
  /** 一句话说明（中文）。 */
  message: string;
  /** 建议动作（院内口语）。 */
  action: string;
  /** 方案条目此刻的去向。 */
  entries_disposition: string;
}

/** 一轮队列处理的结果。 */
export interface WritebackQueueRunResult {
  /** 本轮取出的条目数。 */
  claimed: number;
  /** 逐条投递结果。 */
  deliveries: WritebackDeliveryResult[];
  /** 终态统计。 */
  summary: {
    succeeded: number;
    retrying: number;
    dead: number;
    pending: number;
  };
  /** 退避与重试上限口径。 */
  config: WritebackQueueConfig;
}

/**
 * 写回重投队列。
 *
 * 生命周期：`enqueue`（入队）→ `processDue`（一轮：取出到期项并逐条投递）→
 * 终态回写方案状态。
 */
export class WritebackQueue {
  private readonly store: WritebackQueueStore;
  private readonly client: WritebackClient;
  private readonly planState: WritebackPlanStateGateway;
  private readonly config: WritebackQueueConfig;
  private readonly now: () => string;
  private readonly logger: StructuredLogger;
  private readonly onEvent?: (event: WritebackRealtimeEvent) => void;

  constructor(options: WritebackQueueOptions) {
    this.store = options.store;
    this.client = options.client;
    this.planState = options.planState;
    this.config = options.config ?? resolveWritebackQueueConfig();
    this.now = options.now ?? (() => new Date().toISOString());
    this.logger = options.logger ?? silentLogger;
    this.onEvent = options.onEvent;
  }

  /** 退避与重试上限口径（报告与日志用）。 */
  get queueConfig(): WritebackQueueConfig {
    return {
      base_delay_ms: this.config.base_delay_ms,
      factor: this.config.factor,
      max_retries: this.config.max_retries,
      stuck_after_ms: this.config.stuck_after_ms,
    };
  }

  /**
   * 进程中断续跑：把卡在「投递中」的队列行接回「待投递」。
   *
   * 现场场景：写回请求发出去、排台侧还没回，服务进程被重启 / 断电 /
   * 被发布覆盖掉了。那一行停在「投递中」，没人再推它——
   * 术者以为挂回去了，器械岗按一份不存在的方案备料。
   *
   * 口径：
   * - **只接回卡够久的行**（默认阈值 `stuck_after_ms`，可用环境变量
   *   `WRITEBACK_STUCK_AFTER_MS` 覆盖）：正在投递中的行不会被抢；
   * - **重投仍带同一把幂等键** `plan/{case_id}/{plan_version}`，
   *   排台侧按 409 幂等冲突返回首次结果，**不产生第二份方案**；
   * - **计数不清零**：已发出的次数与已排过的退避次数原样保留，
   *   崩溃不是一次新的退避重试。
   */
  recoverStuckDeliveries(
    options: { staleAfterMs?: number; at?: string; actor?: string } = {},
  ): WritebackQueueRecovery[] {
    const staleAfterMs = options.staleAfterMs ?? this.config.stuck_after_ms;
    const at = options.at ?? this.now();
    const actor = (options.actor ?? 'writeback-queue').trim() || 'writeback-queue';

    // 迁移合法性先判（判定在落库之前）：续跑是 `retrying → pending`。
    const transition = findQueueTransitionByTrigger(
      'retrying',
      'pending',
      WRITEBACK_QUEUE_TRIGGERS.QUEUE_RECOVERED,
    );
    if (!transition) {
      throw new WritebackQueueError(
        'WRITEBACK_QUEUE_INVALID_TRANSITION',
        '续跑迁移未登记（retrying → pending / queue_recovered），本次不接回任何队列行',
      );
    }

    const recovered = this.store.recoverStuckRetrying({
      stale_after_ms: staleAfterMs,
      at,
      actor,
    });

    for (const row of recovered) {
      this.logger.info('writeback_queue_recovered', {
        idempotency_key: row.idempotency_key,
        case_id: row.case_id,
        plan_version: row.plan_version,
        stuck_ms: row.stuck_ms,
        attempt_count: row.attempt_count,
      });
    }

    return recovered;
  }

  /**
   * 入队：登记一版待写回的方案。
   *
   * 三道闸口（任一不过即拒，**不入队**）：
   * 1. 方案本身要能归一、能构造写回体（缺台次号 / 幂等键对不上 / 字段认不出）；
   * 2. 方案必须已由**术者本人确认**（`confirmed_by` 非空）——
   *    没确认就入队，等于让队列替术者做「已确认」的决定；
   * 3. 方案状态必须是「待确认」或「写回失败」——草稿不该被送出去，已作废更不该。
   *    「写回失败」可以再入队：状态机给了 `write_failed → pending_confirm` 这条
   *    「队列重投本版」的合法迁移，队列投递时会把这一版退回「待确认」再送。
   *
   * 同键重复入队命中既有行（**不新建**）：队列行的主键就是幂等键。
   * 但**已经在死信里**的那一行不再自动复活——自动重投的次数已经用完，
   * 再来一次要走人工重放通道（重放前按 R1/R3/R5/R7 复检，见 T30）。
   */
  enqueue(plan: unknown, options: { actor?: string } = {}): WritebackEnqueueResult {
    let normalized;
    try {
      normalized = normalizePlanPayload(plan);
    } catch (error) {
      throw new WritebackQueueError(
        'WRITEBACK_QUEUE_PAYLOAD_INVALID',
        `待入队的方案无法归一：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    let idempotencyKey: string;
    try {
      idempotencyKey = buildWritebackRequestPlan(normalized).idempotency_key;
    } catch (error) {
      throw new WritebackQueueError(
        'WRITEBACK_QUEUE_PAYLOAD_INVALID',
        `待入队的方案不合法：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const confirmedBy = (normalized.confirmed_by ?? '').trim();
    if (confirmedBy === '') {
      throw new WritebackQueueError(
        'WRITEBACK_QUEUE_PLAN_NOT_CONFIRMED',
        '方案尚未由术者本人确认，不得入队写回：写回只发生在术者本人确认之后',
      );
    }

    const current = this.planState.getPlanState(normalized.case_id, normalized.plan_version);
    if (!current) {
      throw new WritebackQueueError(
        'WRITEBACK_QUEUE_PLAN_STATE_INVALID',
        `方案 ${normalized.case_id} 第 ${normalized.plan_version} 版尚未登记，不得入队写回（先提交方案待确认）`,
      );
    }
    if (current.status !== 'pending_confirm' && current.status !== 'write_failed') {
      throw new WritebackQueueError(
        'WRITEBACK_QUEUE_PLAN_STATE_INVALID',
        `方案当前处于「${current.status_label}」，只有「待确认」或「写回失败」的方案可以入队写回`,
      );
    }

    const actor = (options.actor ?? confirmedBy).trim() || confirmedBy;
    const at = this.now();
    const result = this.store.enqueue({
      idempotency_key: idempotencyKey,
      case_id: normalized.case_id,
      plan_version: normalized.plan_version,
      payload_json: JSON.stringify(normalized),
      entry_count: normalized.entries.length,
      max_retries: this.config.max_retries,
      confirmed_by: confirmedBy,
      confirmed_at: normalized.confirmed_at,
      at,
      next_attempt_at: at,
    });

    if (result.record.queue_state === 'dead') {
      // 自动重投的次数已经用完：这一版留在死信里等人处理，不在这里悄悄复活。
      throw new WritebackQueueError(
        'WRITEBACK_QUEUE_ITEM_DEAD',
        `这一版方案已在死信里（最后错误码 ${result.record.last_error_code ?? '未知'}，` +
          `已重试 ${result.record.retry_count} 次）：请走人工重放通道（重放前会按条款复检），` +
          '不要在这里自动复活——否则退避上限就形同虚设',
      );
    }

    if (result.first_enqueue) {
      this.writeAudit(result.record, WRITEBACK_QUEUE_TRIGGERS.QUEUE_ENQUEUED, {
        note: `本版方案入队待投递（幂等键 ${idempotencyKey}，最多重试 ${this.config.max_retries} 次）`,
      });
      this.logger.info('writeback_queue_enqueued', {
        idempotency_key: idempotencyKey,
        case_id: normalized.case_id,
        plan_version: normalized.plan_version,
        entry_count: normalized.entries.length,
        actor,
      });
    }

    return { record: result.record, first_enqueue: result.first_enqueue, idempotency_key: idempotencyKey };
  }

  /** 列出到期可投递的条目。 */
  listDue(): WritebackQueueRecord[] {
    return this.store.listDue(this.now());
  }

  /** 按状态列出队列行。 */
  listByState(state: WritebackQueueState): WritebackQueueRecord[] {
    return this.store.listByState(state);
  }

  /** 某台次的全部队列行。 */
  listByCase(caseId: string): WritebackQueueRecord[] {
    return this.store.listByCase(caseId);
  }

  /**
   * 投递一条队列项。
   *
   * 流程：闸口 → 占用（pending → retrying）→ 出站请求 → 回执分类 →
   * 按分类落终态 → 回写方案状态 → 写审计。
   */
  async deliver(queueId: string): Promise<WritebackDeliveryResult> {
    const result = await this.deliverInternal(queueId);
    this.emitRealtimeEvents(result);
    return result;
  }

  /**
   * 把一次投递的结果翻译成实时事件（写回回执 / 队列状态 / 方案状态变更）。
   *
   * 三类事件的分工：回执说「排台系统回了什么」，队列状态说「这一版现在在哪儿」，
   * 方案状态说「方案这一步走到哪了」——台次板与护士长视图各取所需。
   *
   * 回调抛异常不打断投递结果（推送挂了不影响写回本身）。
   */
  private emitRealtimeEvents(result: WritebackDeliveryResult): void {
    if (!this.onEvent) return;
    const emit = (event: WritebackRealtimeEvent): void => {
      try {
        this.onEvent?.(event);
      } catch (error) {
        this.logger.warn('writeback_realtime_emit_failed', {
          case_id: result.case_id,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    };
    emit({
      event_type: 'writeback_receipt',
      case_id: result.case_id,
      plan_version: result.plan_version,
      payload: {
        receipt_class: result.receipt_class,
        badge: result.badge,
        tone: result.tone,
        written_back: result.written_back,
        http_status: result.http_status,
        receipt_code: result.receipt_code,
        error_code: result.error_code,
        message: result.message,
        action: result.action,
        entries_disposition: result.entries_disposition,
        idempotency_key: result.idempotency_key,
      },
    });
    emit({
      event_type: 'queue_status',
      case_id: result.case_id,
      plan_version: result.plan_version,
      payload: {
        queue_state: result.queue_state,
        queue_state_label: result.queue_state_label,
        attempt_count: result.attempt_count,
        retry_count: result.retry_count,
        next_attempt_at: result.next_attempt_at,
      },
    });
    if (result.plan_status && result.plan_status !== result.plan_status_before) {
      emit({
        event_type: 'plan_state_changed',
        case_id: result.case_id,
        plan_version: result.plan_version,
        payload: {
          from_status: result.plan_status_before,
          to_status: result.plan_status,
          idempotency_key: result.idempotency_key,
        },
      });
    }
  }

  private async deliverInternal(queueId: string): Promise<WritebackDeliveryResult> {
    const record = this.store.get(queueId);
    if (!record) {
      throw new WritebackQueueError('WRITEBACK_QUEUE_ITEM_NOT_FOUND', `找不到队列行「${queueId}」`);
    }

    const planStatusBefore = this.planState.getPlanState(record.case_id, record.plan_version)?.status ?? null;

    // 闸口一：方案状态不允许写回 —— 不发请求，直接进死信。
    if (planStatusBefore === 'draft' || planStatusBefore === 'cancelled') {
      return this.finishDead(
        record,
        WRITEBACK_QUEUE_TRIGGERS.QUEUE_PLAN_STATE_BLOCKED,
        `方案当前处于「${planStatusBefore === 'draft' ? '草稿' : '已作废'}」，不得写回排台系统`,
        planStatusBefore,
        null,
      );
    }

    // 闸口二：方案已是「已写回」 —— 不重复投递（避免一次多余的 POST）。
    if (planStatusBefore === 'written_back') {
      return this.finishAlreadyWritten(record, planStatusBefore);
    }

    // 闸口三：方案处于「写回失败」—— 队列重投本版，先把它退回「待确认」。
    if (planStatusBefore === 'write_failed') {
      const reopened = this.advancePlan(record, 'pending_confirm', {
        trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_RETRIED,
        note: `写回队列重投本版（第 ${record.retry_count + 1} 次退避重试）`,
      });
      if (!reopened.ok) {
        return this.finishDead(
          record,
          WRITEBACK_QUEUE_TRIGGERS.QUEUE_PLAN_STATE_BLOCKED,
          `方案处于「写回失败」但无法退回「待确认」：${reopened.error}`,
          planStatusBefore,
          reopened.error,
        );
      }
    }

    // 占用：pending → retrying（这一行与审计行同事务落库）。
    const claimed = this.claim(record);
    if (!claimed) {
      throw new WritebackQueueError(
        'WRITEBACK_QUEUE_INVALID_TRANSITION',
        `队列行「${record.queue_id}」当前处于「${record.queue_state}」，不能开始投递`,
      );
    }

    // 出站请求：带同一把幂等键（写回客户端自己按方案对象派生，与队列行一致）。
    const context = {
      case_id: claimed.case_id,
      plan_version: claimed.plan_version,
      idempotency_key: claimed.idempotency_key,
    };
    let classification: WritebackReceiptClassification;
    try {
      const result = await this.client.postSurgeryPlan(JSON.parse(claimed.payload_json));
      classification = classifyWritebackResult(result, context);
    } catch (error) {
      classification = classifyWritebackError(error, context);
    }

    this.logger.info('writeback_queue_attempt', {
      idempotency_key: claimed.idempotency_key,
      receipt_class: classification.receipt_class,
      http_status: classification.http_status,
      attempt: claimed.attempt_count,
    });

    // 分流：拿到真回执 → 终态成功；可重试 → 排退避；其余 → 不可重试，进死信。
    if (classification.written_back) {
      return this.finishSucceeded(claimed, classification, planStatusBefore);
    }
    if (classification.retryable) {
      return this.scheduleRetry(claimed, classification, planStatusBefore);
    }
    return this.finishDead(
      claimed,
      WRITEBACK_QUEUE_TRIGGERS.QUEUE_NON_RETRYABLE,
      classification.message,
      planStatusBefore,
      null,
      classification,
    );
  }

  /**
   * 跑一轮队列：取出到期项并逐条投递。
   *
   * 一条失败**不影响**其余条目（逐条 try/catch），也不让整轮抛错——
   * 队列的价值就在于「一条挂不上，别的照送」。
   *
   * 跑之前先做一次**中断续跑**（`recoverStuck` 缺省开）：上一轮进程
   * 死在投递途中时留下的「投递中」行会被接回队列——
   * 不接回去，这一版就永远送不出去了。
   */
  async processDue(
    options: { limit?: number; recoverStuck?: boolean; staleAfterMs?: number; at?: string } = {},
  ): Promise<WritebackQueueRunResult> {
    if (options.recoverStuck !== false) {
      this.recoverStuckDeliveries({
        staleAfterMs: options.staleAfterMs,
        at: options.at,
      });
    }
    const due = this.listDue();
    const limit = options.limit ?? due.length;
    const selected = due.slice(0, Math.max(0, limit));
    const deliveries: WritebackDeliveryResult[] = [];

    for (const item of selected) {
      try {
        deliveries.push(await this.deliver(item.queue_id));
      } catch (error) {
        this.logger.error('writeback_queue_deliver_failed', {
          idempotency_key: item.idempotency_key,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const counts = this.store.countByState();
    return {
      claimed: selected.length,
      deliveries,
      summary: {
        succeeded: counts.succeeded,
        retrying: counts.retrying,
        dead: counts.dead,
        pending: counts.pending,
      },
      config: this.queueConfig,
    };
  }

  /* ---------------------------------------------------------------- *
   * 内部：状态迁移
   * ---------------------------------------------------------------- */

  /** 占用：pending → retrying（与审计行同事务）。 */
  private claim(record: WritebackQueueRecord): WritebackQueueRecord | null {
    const transition = findQueueTransition(record.queue_state, 'retrying');
    if (!transition) return null;
    const at = this.now();
    return this.store.patchWithAudit(
      record.queue_id,
      {
        queue_state: 'retrying',
        attempt_count: record.attempt_count + 1,
        last_attempt_at: at,
        next_attempt_at: null,
      },
      this.auditEntry(record, WRITEBACK_QUEUE_TRIGGERS.QUEUE_CLAIMED, {
        note: `取出并占用队列行，开始第 ${record.attempt_count + 1} 次投递（幂等键 ${record.idempotency_key}）`,
      }),
    );
  }

  /** 终态：succeeded（拿到真回执）。 */
  private finishSucceeded(
    record: WritebackQueueRecord,
    classification: WritebackReceiptClassification,
    planStatusBefore: PlanStatus | null,
  ): WritebackDeliveryResult {
    const at = this.now();
    const receipt = buildPlanWritebackReceipt(classification, {
      case_id: record.case_id,
      plan_version: record.plan_version,
      at,
    });

    // 方案状态联动：pending_confirm → written_back（只认真回执，状态机把关）。
    let planStatus: PlanStatus | null = planStatusBefore;
    let planStateError: string | null = null;
    if (receipt) {
      const advanced = this.advancePlan(record, 'written_back', {
        trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_SUCCEEDED,
        receipt,
        confirmed_by: record.confirmed_by,
        confirmed_at: record.confirmed_at,
        attempt: record.attempt_count,
        note: '写回队列拿到真实回执，方案已挂回台次',
      });
      planStatus = advanced.ok ? 'written_back' : planStatusBefore;
      planStateError = advanced.error;
    } else {
      planStateError = '排台侧回了 2xx 但没给回执号，拿不出成功回执，方案状态不推进（结构上杜绝「没落库却显示已挂回」）';
    }

    const updated = this.store.patchWithAudit(
      record.queue_id,
      {
        queue_state: 'succeeded',
        last_receipt_code: classification.receipt_code,
        last_http_status: classification.http_status,
        last_error_code: classification.error_code,
        succeeded_at: at,
        next_attempt_at: null,
        plan_state_error: planStateError,
      },
      this.auditEntry(record, WRITEBACK_QUEUE_TRIGGERS.QUEUE_WRITEBACK_SUCCEEDED, {
        note: `写回成功：回执 ${classification.receipt_code ?? '（排台侧未回执号）'} · HTTP ${classification.http_status}`,
        receipt_code: classification.receipt_code,
        receipt_status: classification.http_status,
        plan_status: planStatus,
      }),
    );

    // 写回成功但方案状态没动 —— 单独记一行，别被「已挂回」的徽标盖过去。
    if (planStateError) {
      this.writeUnlinkedAudit(updated, planStateError);
    }

    return this.toDeliveryResult(updated, classification, planStatusBefore, planStatus, planStateError, null);
  }

  /** 终态：succeeded（方案已是「已写回」，未重复投递）。 */
  private finishAlreadyWritten(
    record: WritebackQueueRecord,
    planStatusBefore: PlanStatus | null,
  ): WritebackDeliveryResult {
    const at = this.now();
    const updated = this.store.patchWithAudit(
      record.queue_id,
      { queue_state: 'succeeded', succeeded_at: at, next_attempt_at: null },
      this.auditEntry(record, WRITEBACK_QUEUE_TRIGGERS.QUEUE_ALREADY_WRITTEN_BACK, {
        note: '方案状态已是「已写回」，本次未重复投递（不产生第二份方案）',
        plan_status: 'written_back',
      }),
    );
    const classification: WritebackReceiptClassification = {
      ...classifyWritebackResult(
        { http_status: 409, receipt_code: null, accepted_at: null, body: {} },
        { case_id: record.case_id, plan_version: record.plan_version, idempotency_key: record.idempotency_key },
      ),
      receipt_code: null,
      receipt_code_source: 'none',
      message: '方案状态已是「已写回」，本次未重复投递',
    };
    return this.toDeliveryResult(updated, classification, planStatusBefore, 'written_back', null, null);
  }

  /** 可重试失败：排进指数退避（retrying → pending）。 */
  private scheduleRetry(
    record: WritebackQueueRecord,
    classification: WritebackReceiptClassification,
    planStatusBefore: PlanStatus | null,
  ): WritebackDeliveryResult {
    const nextRetry = record.retry_count + 1;
    const delay = backoffDelayMs(nextRetry, this.config);
    const at = this.now();

    if (delay === null) {
      // 退避次数用尽：这一版进死信，条目保留等人工重放。
      return this.finishDead(
        record,
        WRITEBACK_QUEUE_TRIGGERS.QUEUE_RETRIES_EXHAUSTED,
        `写回重试 ${record.retry_count} 次仍未拿到真回执（最后错误 ${classification.error_code ?? '未知'}），本版进死信待人工处理`,
        planStatusBefore,
        null,
        classification,
      );
    }

    const nextAttemptAt = new Date(Date.parse(at) + delay).toISOString();
    const updated = this.store.patchWithAudit(
      record.queue_id,
      {
        queue_state: 'pending',
        retry_count: nextRetry,
        next_attempt_at: nextAttemptAt,
        last_error_code: classification.error_code,
        last_http_status: classification.http_status,
      },
      this.auditEntry(record, WRITEBACK_QUEUE_TRIGGERS.QUEUE_RETRY_SCHEDULED, {
        note: `第 ${nextRetry} 次退避重投：等待 ${delay} 毫秒后再投（幂等键不变，不会产生第二份方案）`,
      }),
    );

    return this.toDeliveryResult(updated, classification, planStatusBefore, planStatusBefore, null, delay);
  }

  /** 终态：dead（不可重试的失败，或退避次数用尽）。 */
  private finishDead(
    record: WritebackQueueRecord,
    trigger: WritebackQueueTrigger,
    reason: string,
    planStatusBefore: PlanStatus | null,
    planStateError: string | null,
    classification?: WritebackReceiptClassification,
  ): WritebackDeliveryResult {
    const at = this.now();
    let planStatus: PlanStatus | null = planStatusBefore;
    let linkageError = planStateError;

    // 终态回写方案状态：超次 → write_failed（只认真实失败回执）。
    const effective =
      classification ??
      classifyWritebackResult(
        { http_status: 0, receipt_code: null, accepted_at: null, body: {} },
        { case_id: record.case_id, plan_version: record.plan_version, idempotency_key: record.idempotency_key },
      );
    const failureReceipt = buildPlanWritebackReceipt(effective, {
      case_id: record.case_id,
      plan_version: record.plan_version,
      at,
    });
    if (failureReceipt && planStatusBefore === 'pending_confirm') {
      const advanced = this.advancePlan(record, 'write_failed', {
        trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_FAILED,
        receipt: failureReceipt,
        attempt: record.attempt_count,
        note: reason,
      });
      planStatus = advanced.ok ? 'write_failed' : planStatusBefore;
      linkageError = advanced.error ?? linkageError;
    } else if (!failureReceipt) {
      linkageError =
        linkageError ??
        '排台侧回了 2xx 但没给回执号，拿不出失败回执，方案状态不推进（本版仍在「待确认」，需人工核对排台系统）';
    }

    const updated = this.store.patchWithAudit(
      record.queue_id,
      {
        queue_state: 'dead',
        dead_at: at,
        dead_reason: reason,
        next_attempt_at: null,
        last_error_code: effective.error_code,
        last_http_status: effective.http_status,
        plan_state_error: linkageError,
      },
      this.auditEntry(record, trigger, {
        note: reason,
        receipt_status: effective.http_status,
        plan_status: planStatus,
      }),
    );

    // 死信了但方案状态没推到「写回失败」—— 单独记一行（内审要看这条）。
    if (linkageError && planStatus !== 'write_failed') {
      this.writeUnlinkedAudit(updated, linkageError);
    }

    return this.toDeliveryResult(updated, effective, planStatusBefore, planStatus, linkageError, null);
  }

  /* ---------------------------------------------------------------- *
   * 内部：方案状态与审计
   * ---------------------------------------------------------------- */

  /** 推进方案状态；失败不抛，返回错误说明（队列状态照常落库，不卡在 retrying）。 */
  private advancePlan(
    record: WritebackQueueRecord,
    to: PlanStatus,
    context: Partial<PlanTransitionContext> & { trigger: PlanTransitionTrigger },
  ): { ok: boolean; error: string | null } {
    try {
      this.planState.advancePlanState(record.case_id, record.plan_version, to, {
        ...context,
        case_id: record.case_id,
        plan_version: record.plan_version,
        idempotency_key: record.idempotency_key,
        role: PLAN_ACTOR_ROLES.SYSTEM,
        actor: 'writeback-queue',
      } as PlanTransitionContext);
      return { ok: true, error: null };
    } catch (error) {
      const code = error instanceof PlanStateError ? error.code : 'PLAN_STATE_ERROR';
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `${code}：${message}` };
    }
  }

  /** 构造一条队列审计行（动作类别固定为「写回」）。 */
  private auditEntry(
    record: WritebackQueueRecord,
    trigger: WritebackQueueTrigger,
    extra: {
      note?: string;
      receipt_code?: string | null;
      receipt_status?: number | null;
      plan_status?: PlanStatus | null;
    } = {},
  ): AuditEntryInput {
    const event = QUEUE_TRIGGER_TO_AUDIT_EVENT[trigger];
    return {
      case_id: record.case_id,
      plan_version: record.plan_version,
      action: 'writeback',
      event,
      actor: 'writeback-queue',
      actor_role: 'system',
      from_status: record.queue_state,
      to_status: extra.plan_status ?? null,
      idempotency_key: record.idempotency_key,
      receipt_code: extra.receipt_code ?? null,
      receipt_status: extra.receipt_status ?? null,
      note: extra.note ?? WRITEBACK_QUEUE_TRIGGER_LABELS[trigger],
      created_at: this.now(),
    };
  }

  /** 写一行队列审计（与队列行同事务）。 */
  private writeAudit(
    record: WritebackQueueRecord,
    trigger: WritebackQueueTrigger,
    extra: { note?: string } = {},
  ): void {
    this.store.patchWithAudit(record.queue_id, {}, this.auditEntry(record, trigger, extra));
  }

  /**
   * 记一行「写回结果未能回写方案状态」的审计。
   *
   * 单独成事件（`writeback_state_unlinked`）而不是塞进别的行的备注里：
   * 内审筛事件就能把「写回去了但状态没动」的条目全捞出来——
   * 这类条目排台上看着有方案，方案板却还挂在「待确认」，最容易被漏掉。
   */
  private writeUnlinkedAudit(record: WritebackQueueRecord, detail: string): void {
    this.store.patchWithAudit(record.queue_id, {}, {
      case_id: record.case_id,
      plan_version: record.plan_version,
      action: 'writeback',
      event: 'writeback_state_unlinked',
      actor: 'writeback-queue',
      actor_role: 'system',
      from_status: record.queue_state,
      to_status: null,
      idempotency_key: record.idempotency_key,
      receipt_code: record.last_receipt_code,
      receipt_status: record.last_http_status,
      note: `写回结果未能回写方案状态：${detail}`,
      created_at: this.now(),
    });
  }

  /** 把队列行与分类结果拼成一份投递结果。 */
  private toDeliveryResult(
    record: WritebackQueueRecord,
    classification: WritebackReceiptClassification,
    planStatusBefore: PlanStatus | null,
    planStatus: PlanStatus | null,
    planStateError: string | null,
    backoffMs: number | null,
  ): WritebackDeliveryResult {
    return {
      queue_id: record.queue_id,
      case_id: record.case_id,
      plan_version: record.plan_version,
      idempotency_key: record.idempotency_key,
      queue_state: record.queue_state,
      queue_state_label: QUEUE_STATE_LABELS[record.queue_state],
      attempt_count: record.attempt_count,
      retry_count: record.retry_count,
      receipt_class: classification.receipt_class,
      badge: classification.badge,
      tone: classification.tone,
      written_back: record.queue_state === 'succeeded' && classification.written_back,
      http_status: classification.http_status,
      receipt_code: classification.receipt_code,
      error_code: classification.error_code,
      next_attempt_at: record.next_attempt_at,
      backoff_ms: backoffMs,
      plan_status: planStatus,
      plan_status_before: planStatusBefore,
      plan_state_error: planStateError ?? record.plan_state_error,
      message: classification.message,
      action: classification.action,
      entries_disposition: classification.entries_disposition,
    };
  }
}

/** 队列状态中文标签（从 store 转出，命令行与界面共用一份）。 */
export const QUEUE_STATE_LABELS: Record<WritebackQueueState, string> = {
  pending: '待投递',
  retrying: '投递中',
  succeeded: '已挂回台次',
  dead: '进死信待人工处理',
};

/**
 * 队列触发条件 → 审计事件。
 *
 * 口径：**一个业务动作只落一行审计，且每行的事件名互不重名**。
 * - 队列自己落的是**队列事实**：入队、已发出请求、退避待重投、队列投递成功、进死信；
 * - 「方案推进到已写回 / 写回失败」由方案状态 store 落
 *   （`store/planStates.ts` 的 `advancePlanState` 与状态行同事务写审计），
 *   队列不重复写——否则同一件事记两行，事后对不上账。
 *
 * 唯一需要单独记的异常事实是「写回结果没能回写方案状态」
 * （`writeback_state_unlinked`）：写回成功了但方案状态没动，
 * 这是内审必须一眼看见的一条，不许被「已挂回」的徽标盖过去。
 */
const QUEUE_TRIGGER_TO_AUDIT_EVENT: Record<WritebackQueueTrigger, AuditEntryInput['event']> = {
  queue_enqueued: 'writeback_queued',
  queue_claimed: 'writeback_attempted',
  queue_retry_scheduled: 'writeback_retrying',
  queue_non_retryable_failure: 'writeback_dead_lettered',
  queue_retries_exhausted: 'writeback_dead_lettered',
  queue_writeback_succeeded: 'writeback_queue_succeeded',
  queue_already_written_back: 'writeback_queue_succeeded',
  queue_plan_state_blocked: 'writeback_dead_lettered',
  queue_replayed: 'writeback_attempted',
  queue_replay_failed: 'writeback_dead_lettered',
  queue_recovered: 'writeback_queue_recovered',
};
