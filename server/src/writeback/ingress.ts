/**
 * 台次投递入口：一份台次数据不管从哪条通道来，都收敛到同一条幂等路径上。
 *
 * 一句话职责：**「同一份台次数据被送到两次」这件事，只能落成一份台次、一份方案。**
 *
 * 现场场景（很常见）：
 * - 排台每天导一份台次表落盘（文件投递），同时排台接口也会推一次变更回调；
 * - 两种通道都到、或者同一种通道重投了一遍（网络抖动重发、定时任务重跑）；
 * - 结果就是同一个台次在板子上出现两行、同一版方案挂了两份到排台系统。
 *
 * 为什么不靠「调用方自己记得别重复」：
 * 台次快照、方案幂等台账、写回队列这三张表分属三个 store，
 * 谁先谁后、谁失败重试，调用方一旦漏了其中一步，重复就漏出去了。
 * 把「登记台次 → 占幂等键 → 入写回队列」这三步收进**一个入口**，
 * 重复投递就变成这个入口内部的一个分支，而不是每个调用方的自觉。
 *
 * 三层幂等，各挡各的：
 *
 * | 层 | 挡什么 | 落在哪 |
 * |---|---|---|
 * | 台次登记 | 同一个台次被登记两次 | `case_states.case_id` 主键 |
 * | 方案幂等台账 | 同一版方案被提交两次 | `plans.idempotency_key` 唯一索引 + `UNIQUE(case_id, plan_version)` |
 * | 写回队列 | 同一版方案被排进队列两次 | `writeback_queue.idempotency_key` 主键 |
 *
 * 三层的结果都汇到同一句话：**不产生第二份方案**（R9）。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/services/index.ts`
 * 注册的 `MeasurementService`）管的是**同一浏览器会话内**的测量记录增删改，
 * 没有「多通道投递同一份数据」这回事——它的数据不跨进程、不跨来源。
 * 「多入口收敛到一条幂等路径」是院内排台业务**新建**的（见 spec.md §11「开源对照」）。
 */

import { buildPlanIdempotencyKey, digestPlanSubmission } from '../domain/idempotency.ts';
import { PLAN_ACTOR_ROLES, PLAN_TRANSITION_TRIGGERS } from '../domain/planState.ts';
import { CaseStateStore } from '../store/caseStates.ts';
import { PlanIdempotencyStore } from '../store/planIdempotency.ts';
import { PlanStateStore } from '../store/planStates.ts';
import type { WritebackQueueState } from '../store/writebackQueue.ts';
import { WritebackQueue } from './queue.ts';
import { normalizePlanPayload } from './fieldAliases.ts';
import type { NormalizedPlan } from './fieldAliases.ts';
import { silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';

/** 投递通道：台次数据从哪条路进来。 */
export const CASE_DELIVERY_CHANNELS = ['file_drop', 'scheduling_api'] as const;

export type CaseDeliveryChannel = (typeof CASE_DELIVERY_CHANNELS)[number];

/** 通道中文标签（报告与界面用）。 */
export const CASE_DELIVERY_CHANNEL_LABELS: Record<CaseDeliveryChannel, string> = {
  file_drop: '排台每日导出文件投递',
  scheduling_api: '排台接口变更回调',
};

/** 台次投递的输入。 */
export interface CaseDeliveryInput {
  /** 待投递的方案体（中文列名或英文列名都认，内部归一）。 */
  plan: unknown;
  /** 投递通道。 */
  channel: CaseDeliveryChannel;
  /** 操作人（工号）：审计要回答「谁把这份数据送进来的」。 */
  actor: string;
  /** 住院号（R5 身份查对用）；缺省取方案里的。 */
  encounter_no?: string | null;
  /** 患者标识（R5 身份查对用）。 */
  patient_id?: string | null;
}

/** 一次投递的结果。 */
export interface CaseDeliveryResult {
  /** 台次号。 */
  case_id: string;
  /** 方案版本号。 */
  plan_version: number;
  /** 投递通道。 */
  channel: CaseDeliveryChannel;
  /** 通道中文标签。 */
  channel_label: string;
  /** 幂等键。 */
  idempotency_key: string;
  /** 台次是否本次首次登记（false = 此前已登记，未覆盖状态）。 */
  case_first_registered: boolean;
  /** 方案是否本次首次占用幂等键。 */
  plan_first_claim: boolean;
  /** 是否命中既有方案（true = 重复投递，未新建第二份）。 */
  plan_duplicate: boolean;
  /** 写回队列行是否本次新建（false = 命中既有行，未新建）。 */
  queue_row_created: boolean;
  /** 队列行状态。 */
  queue_state: WritebackQueueState;
  /** 条目数。 */
  entry_count: number;
  /** 一句话结论（中文）。 */
  message: string;
  /** 建议动作（院内口语）。 */
  action: string;
}

export interface CaseDeliveryIngressOptions {
  /** 台次状态 store（台次登记幂等）。 */
  caseStates: CaseStateStore;
  /** 方案幂等台账 store（同一次提交只算一次）。 */
  planIdempotency: PlanIdempotencyStore;
  /** 方案状态 store（登记这一版方案）。 */
  planStates: PlanStateStore;
  /** 写回队列（入队幂等）。 */
  queue: WritebackQueue;
  /** 时钟注入（测试用，保证时间可复现）。 */
  now?: () => string;
  /** 结构化日志器。 */
  logger?: StructuredLogger;
}

/**
 * 台次投递入口服务。
 *
 * 生命周期：`deliver`（登记台次 → 占幂等键 → 入写回队列）。
 */
export class CaseDeliveryIngress {
  private readonly caseStates: CaseStateStore;
  private readonly planIdempotency: PlanIdempotencyStore;
  private readonly planStates: PlanStateStore;
  private readonly queue: WritebackQueue;
  private readonly now: () => string;
  private readonly logger: StructuredLogger;

  constructor(options: CaseDeliveryIngressOptions) {
    this.caseStates = options.caseStates;
    this.planIdempotency = options.planIdempotency;
    this.planStates = options.planStates;
    this.queue = options.queue;
    this.now = options.now ?? (() => new Date().toISOString());
    this.logger = options.logger ?? silentLogger;
  }

  /**
   * 投递一份台次数据（幂等）。
   *
   * 重复投递（同一份数据从另一条通道再来一次，或同一通道重投）：
   * 台次不新建、方案不新建、队列行不新建；返回的结论写明「本次是重复投递」。
   */
  deliver(input: CaseDeliveryInput): CaseDeliveryResult {
    const channel = input.channel;
    if (!CASE_DELIVERY_CHANNELS.includes(channel)) {
      throw new Error(`未登记的投递通道「${String(channel)}」`);
    }
    const actor = (input.actor ?? '').trim();
    if (actor === '') {
      throw new Error('投递必须带操作人工号：审计要回答「谁把这份台次数据送进来的」');
    }

    const plan: NormalizedPlan = normalizePlanPayload(input.plan);
    const idempotencyKey = buildPlanIdempotencyKey(plan.case_id, plan.plan_version);

    // 第一层：台次登记幂等（主键即幂等）。
    const caseExisted = this.caseStates.getCaseState(plan.case_id) !== undefined;
    this.caseStates.ensureCase(plan.case_id, { actor });
    const caseFirstRegistered = !caseExisted;

    // 第二层：方案状态登记幂等（同台次同版本只有一行状态）。
    this.planStates.ensurePlan(plan.case_id, plan.plan_version, { actor });
    const planState = this.planStates.getPlanState(plan.case_id, plan.plan_version);
    if (planState?.status === 'draft') {
      // 刚登记的方案处于「草稿」：草稿不得写回排台，先推到「待确认」
      // （术者已确认的方案才谈得上写回；这里的角色与 CLI 的提交口径一致）。
      this.planStates.advancePlanState(plan.case_id, plan.plan_version, 'pending_confirm', {
        trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
        role: PLAN_ACTOR_ROLES.SURGEON,
        actor: (plan.confirmed_by ?? actor).trim() || actor,
        case_id: plan.case_id,
        plan_version: plan.plan_version,
        idempotency_key: idempotencyKey,
        note: '台次投递入口登记本版方案待确认',
      });
    }

    // 第三层：方案幂等台账（同键 = 同一次提交）。
    const claim = this.planIdempotency.claimPlanSubmission({
      case_id: plan.case_id,
      plan_version: plan.plan_version,
      idempotency_key: idempotencyKey,
      content_digest: digestPlanSubmission(plan),
      actor,
    });

    // 第四层：写回队列入队幂等（队列行主键就是幂等键）。
    const enqueued = this.queue.enqueue(plan, { actor });

    // 首次占用者要把「首次结果」落进幂等台账——不落的话，
    // 后到的重复投递会一直等在「首次提交未完成」上（台账只认已完成的那一份）。
    if (claim.first_claim) {
      const state = this.planStates.getPlanState(plan.case_id, plan.plan_version);
      this.planIdempotency.completePlanSubmission(idempotencyKey, {
        case_id: plan.case_id,
        plan_version: plan.plan_version,
        idempotency_key: idempotencyKey,
        status: state?.status ?? 'pending_confirm',
        status_label: state?.status_label ?? '待确认',
        receipt_code: null,
        confirmed_by: plan.confirmed_by,
        confirmed_at: plan.confirmed_at,
        created_by: actor,
        created_at: state?.updated_at ?? this.now(),
        entry_count: enqueued.record.entry_count,
      });
    }

    const duplicate = claim.duplicate;
    const message = duplicate
      ? `重复投递：台次 ${plan.case_id} 第 ${plan.plan_version} 版此前已投递过（幂等键 ${idempotencyKey}），` +
        '本次未新建台次、未新建方案、未新建队列行'
      : `首次投递：台次 ${plan.case_id} 第 ${plan.plan_version} 版已登记并入队（幂等键 ${idempotencyKey}）`;

    this.logger.info('case_delivery_ingress', {
      channel,
      case_id: plan.case_id,
      plan_version: plan.plan_version,
      idempotency_key: idempotencyKey,
      duplicate,
      case_first_registered: caseFirstRegistered,
      queue_row_created: enqueued.first_enqueue,
      actor,
    });

    return {
      case_id: plan.case_id,
      plan_version: plan.plan_version,
      channel,
      channel_label: CASE_DELIVERY_CHANNEL_LABELS[channel],
      idempotency_key: idempotencyKey,
      case_first_registered: caseFirstRegistered,
      plan_first_claim: claim.first_claim,
      plan_duplicate: duplicate,
      queue_row_created: enqueued.first_enqueue,
      queue_state: enqueued.record.queue_state,
      entry_count: enqueued.record.entry_count,
      message,
      action: duplicate
        ? '无需处理：本次是重复投递，台次、方案与队列行都只有一份。'
        : '按队列的退避节奏投递；拿不到真回执会进死信，可走人工重放通道。',
    };
  }
}
