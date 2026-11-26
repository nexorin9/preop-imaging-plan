/**
 * 死信与人工重放：超次没写回去的方案条目，留在死信里等人处理。
 *
 * 一句话职责：**「这一版方案还没挂回台次」这件事，超次之后仍有人管、有人看见、有人能接手。**
 *
 * 为什么要有这一段：写回队列的自动重投是**有上限**的（第 1 次 1 秒、第 2 次 4 秒、
 * 第 3 次 16 秒，退避用尽即进死信）。上限存在的理由是「别把一条挂不上的方案
 * 无限重投下去」；但上限用尽之后**不能把数据丢掉**——科室宁可晚一次同步，
 * 也不能丢一份术前方案条目。进死信的那一行，条目原样留着，等人接手。
 *
 * 四条纪律：
 *
 * 1. **条目一条不丢**：死信视图按台次可查（台次号 / 版本 / 最后错误码 / 重试次数 /
 *    时间），条目仍在队列行里，重放时原样送出，不重新拼、不丢字段。
 * 2. **重放仍带同一把幂等键**：`plan/{case_id}/{plan_version}`。人工重放不是「新建一份」，
 *    是「把同一份再送一次」——排台侧按 409 幂等冲突返回首次结果，**不产生第二份方案**。
 * 3. **重放前按条款复检**（R1 / R3 / R5 / R7）：不合规的内容不许写回排台。
 *    死信可能躺了几天，期间方案可能被改期、被撤销、被换人确认——
 *    复检就是「按今天的口径再看一遍这份内容还合不合规」。
 * 4. **重放要留痕**：谁重放、何时、原错误码、新结果，一行审计说得清。
 *    复检不通过也要留痕（内审要看见「有人试过、被拦下了、为什么」）。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/services/index.ts`
 * 注册的 `MeasurementService`）**没有死信、没有重投、更没有人工重放**——
 * 它的写回终点是自依赖的 PACS 归档（STOW-RS 推 DICOM SR），失败就是失败，
 * 没有「过会儿再送一次」「过会儿再找人送一次」这两件事。
 * 可借的是它「事件流只追加、失败要留痕」的写法
 * （`MeasurementService.ts` 的 `EVENTS` 枚举与同事务落库）；
 * 「退避上限 → 死信 → 人工重放 → 条款复检」这一整套是院内排台业务**新建**的
 * （见 spec.md §11「开源对照」）。
 */

import { PLAN_ACTOR_ROLES, PLAN_TRANSITION_TRIGGERS } from '../domain/planState.ts';
import type { PlanStatus, PlanTransitionContext, PlanTransitionResult } from '../domain/planState.ts';
import { ruleBasis } from '../domain/ruleBasis.ts';
import type { BasisPointer } from '../domain/types.ts';
import { buildArchiveRef, toAuditBasisRef } from '../domain/audit.ts';
import type { AuditBasisRef, AuditSeriesRef } from '../domain/audit.ts';
import { granularityLabel } from '../measurements/granularity.ts';
import { evaluateWritebackRules } from '../rules/engine.ts';
import type { RuleCaseContext } from '../rules/engine.ts';
import { normalizePlanPayload } from './fieldAliases.ts';
import type { NormalizedPlan } from './fieldAliases.ts';
import { WritebackClient } from './client.ts';
import { buildPlanWritebackReceipt, classifyWritebackError, classifyWritebackResult } from './receipts.ts';
import type { WritebackReceiptClassification } from './receipts.ts';
import { WritebackQueueStore } from '../store/writebackQueue.ts';
import type { WritebackQueueRecord, WritebackQueueState } from '../store/writebackQueue.ts';
import { QUEUE_STATE_LABELS, findQueueTransition } from './queue.ts';
import { silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';

/* ------------------------------------------------------------------ *
 * 错误码
 * ------------------------------------------------------------------ */

/** 重放通道的错误码。 */
export const REPLAY_ERROR_CODES = [
  /** 缺台次号。 */
  'REPLAY_CASE_ID_MISSING',
  /** 缺操作人工号（审计要回答「谁重放」）。 */
  'REPLAY_ACTOR_MISSING',
  /** 找不到死信行（台次没有死信 / 版本对不上）。 */
  'REPLAY_ITEM_NOT_FOUND',
  /** 死信行里的载荷读不出来或认不出。 */
  'REPLAY_PAYLOAD_INVALID',
  /** 方案状态不允许重放。 */
  'REPLAY_PLAN_STATE_INVALID',
] as const;

export type ReplayErrorCode = (typeof REPLAY_ERROR_CODES)[number];

/** 重放通道错误：带错误码，命令行与界面直接显示。 */
export class WritebackReplayError extends Error {
  readonly code: ReplayErrorCode;

  constructor(code: ReplayErrorCode, message: string) {
    super(message);
    this.name = 'WritebackReplayError';
    this.code = code;
  }
}

/* ------------------------------------------------------------------ *
 * 死信视图
 * ------------------------------------------------------------------ */

/** 死信视图的一行（运维与科室看到的口径）。 */
export interface DeadLetterEntry {
  /** 台次号。 */
  case_id: string;
  /** 方案版本号。 */
  plan_version: number;
  /** 幂等键（= 队列行主键）。 */
  idempotency_key: string;
  /** 队列行标识（= 幂等键）。 */
  queue_id: string;
  /** 队列状态（死信视图里恒为 dead）。 */
  queue_state: WritebackQueueState;
  /** 队列状态中文标签。 */
  queue_state_label: string;
  /** 条目数（一条都没丢）。 */
  entry_count: number;
  /** 最后一次错误码。 */
  last_error_code: string | null;
  /** 最后一次响应码。 */
  last_http_status: number | null;
  /** 已重试次数。 */
  retry_count: number;
  /** 本行的重试上限。 */
  max_retries: number;
  /** 已发出的请求次数。 */
  attempt_count: number;
  /** 进死信时间。 */
  dead_at: string | null;
  /** 进死信的原因（中文）。 */
  dead_reason: string | null;
  /** 最后一次发请求的时间。 */
  last_attempt_at: string | null;
  /** 术者确认人。 */
  confirmed_by: string | null;
  /** 术者确认时间。 */
  confirmed_at: string | null;
  /** 条目此刻的去向（一条不丢）。 */
  entries_disposition: string;
  /** 建议动作（院内口语）。 */
  action: string;
}

/** 死信条目去向的固定说明（任何一条死信都一样）。 */
export const DEAD_LETTER_ENTRIES_DISPOSITION =
  '方案条目原样保留在队列行里，未推送；人工重放时按同一把幂等键原样送出，不会丢条目。';

/** 死信条目的建议动作。 */
export const DEAD_LETTER_ACTION =
  '请信息科按同一把幂等键人工重放（npm run replay-writeback -- --case <台次号>）；重放前会按 R1/R3/R5/R7 复检。';

/**
 * 由队列行拼出死信视图。
 *
 * 排序：**最新进死信的排前面**（运维先看刚出的问题），
 * 同一时刻按台次号与版本号排（顺序稳定，便于两次查询对账）。
 */
export function buildDeadLetterView(records: readonly WritebackQueueRecord[]): DeadLetterEntry[] {
  return records
    .filter((record) => record.queue_state === 'dead')
    .map((record) => ({
      case_id: record.case_id,
      plan_version: record.plan_version,
      idempotency_key: record.idempotency_key,
      queue_id: record.queue_id,
      queue_state: record.queue_state,
      queue_state_label: QUEUE_STATE_LABELS[record.queue_state],
      entry_count: record.entry_count,
      last_error_code: record.last_error_code,
      last_http_status: record.last_http_status,
      retry_count: record.retry_count,
      max_retries: record.max_retries,
      attempt_count: record.attempt_count,
      dead_at: record.dead_at,
      dead_reason: record.dead_reason,
      last_attempt_at: record.last_attempt_at,
      confirmed_by: record.confirmed_by,
      confirmed_at: record.confirmed_at,
      entries_disposition: DEAD_LETTER_ENTRIES_DISPOSITION,
      action: DEAD_LETTER_ACTION,
    }))
    .sort((a, b) => {
      const at = a.dead_at ?? '';
      const bt = b.dead_at ?? '';
      if (at !== bt) {
        // 空时间排最后（没进过死信时间的行不该排在最前面）。
        if (at === '') return 1;
        if (bt === '') return -1;
        return bt < at ? -1 : 1;
      }
      if (a.case_id !== b.case_id) return a.case_id < b.case_id ? -1 : 1;
      return a.plan_version - b.plan_version;
    });
}

/* ------------------------------------------------------------------ *
 * 重放前的条款复检（R1 / R3 / R5 / R7）
 * ------------------------------------------------------------------ */

/** 复检的规则清单（与 spec.md §5 规则表一致）。 */
export const REPLAY_RULE_IDS = ['R1', 'R3', 'R5', 'R7'] as const;

export type ReplayRuleId = (typeof REPLAY_RULE_IDS)[number];

/**
 * 一条复检结论。
 *
 * 判定口径的**唯一真源是 `rules/engine.ts`**（条款硬拒判引擎）——
 * 重放通道与写回闸口共用同一套算子，同一条条款不会两处说法不一样。
 * 本类型只是引擎结论的投影：字段名沿用重放通道一直用的那套。
 */
export interface ReplayRuleFinding {
  /** 规则号。 */
  rule_id: ReplayRuleId;
  /** 规则标题。 */
  title: string;
  /** 判定：通过 / 拒判。 */
  verdict: 'satisfied' | 'rejected';
  /** 这一条为什么这么判（中文，写清缺什么）。 */
  detail: string;
  /** 依据指针（文件 + 文号 + 条款）。 */
  basis: BasisPointer[];
}

/** 台次上下文（身份锚点与术者）。 */
export type ReplayCaseContext = RuleCaseContext;

/** 复检输入。 */
export interface ReplayPrecheckInput {
  /** 原始载荷（字段名核对用：认不出的字段、白名单外的字段都在这里抓）。 */
  raw_payload: Record<string, unknown>;
  /** 归一后的方案。 */
  plan: NormalizedPlan;
  /** 台次上下文。 */
  case_context: ReplayCaseContext;
  /** 方案状态历史里记录的提交人（术者）；取不到为 null。 */
  recorded_surgeon?: string | null;
}

/** 复检结果。 */
export interface ReplayPrecheck {
  /** 是否通过（四条全过才通过）。 */
  passed: boolean;
  /** 逐条结论（R1 / R3 / R5 / R7 各一条，不缺条）。 */
  findings: ReplayRuleFinding[];
  /** 缺什么（逐条短句，给操作人看）。 */
  missing: string[];
  /** 一句话结论（中文）。 */
  message: string;
  /** 建议动作。 */
  action: string;
}

/**
 * 白名单之外、且**属于患者可识别明细**的字段名。
 *
 * 这几个不是「排台契约里没有」，而是「带了就不该往外送」——
 * 命中时给出的文案要说清这一点，而不是只说「字段认不出」。
 *
 * 判定口径已搬到 `rules/engine.ts`（条款硬拒判引擎的唯一真源），
 * 本模块只做投影，不另写一套。
 */

/**
 * 重放前的条款复检（R1 / R3 / R5 / R7）。
 *
 * **判定口径来自 `rules/engine.ts`**（条款硬拒判引擎）——
 * 那是这四条算子的唯一真源：写回闸口与人工重放共用同一套实现，
 * 同一条条款不会在两处说成两种话。本函数只做两件事：
 * 把引擎的结论投影成重放通道的形状，以及把「四条复检」说成重放场景的话。
 *
 * 四条**一条不少**：每条都给出结论（通过 / 拒判）与依据指针，
 * 拒判时写清缺什么——操作人看到的是「哪一条不合规、缺什么、怎么补」，
 * 不是一句「校验失败」。
 */
export function precheckReplayRules(input: ReplayPrecheckInput): ReplayPrecheck {
  const evaluation = evaluateWritebackRules({
    raw_payload: input.raw_payload,
    plan: input.plan,
    case_context: input.case_context,
    ...(input.recorded_surgeon !== undefined ? { recorded_surgeon: input.recorded_surgeon } : {}),
  });

  const findings: ReplayRuleFinding[] = evaluation.findings
    .filter((finding) => (REPLAY_RULE_IDS as readonly string[]).includes(finding.rule_id))
    .map((finding) => ({
      rule_id: finding.rule_id as ReplayRuleId,
      title: finding.title,
      verdict: finding.verdict,
      detail: finding.detail,
      basis: finding.basis,
    }));

  const rejected = findings.filter((finding) => finding.verdict === 'rejected');
  const missing = rejected.map((finding) => `${finding.rule_id}：${finding.detail}`);

  return {
    passed: rejected.length === 0,
    findings,
    missing,
    message:
      rejected.length === 0
        ? '四条复检全过（R1 绑定到序列或实例 · R3 术者本人确认 · R5 两种身份查对 · R7 字段白名单），可以重放'
        : `复检未通过：${rejected.map((finding) => finding.rule_id).join('、')} 不满足，本次不向排台系统发出请求`,
    action:
      rejected.length === 0
        ? '按同一把幂等键重放本版方案；不会产生第二份方案。'
        : '按上面写清缺什么补齐后重放；本次未发出请求，方案条目一条未丢。',
  };
}

/* ------------------------------------------------------------------ *
 * 重放服务
 * ------------------------------------------------------------------ */

/** 方案状态联动用的窄接口（不直接依赖某个 store 实现）。 */
export interface ReplayPlanStateGateway {
  /** 读某版方案的当前状态；未登记返回 undefined。 */
  getPlanState(
    caseId: string,
    planVersion: number,
  ): { status: PlanStatus; status_label: string; idempotency_key: string; updated_by?: string } | undefined;
  /** 推进方案状态（判定在落库之前，非法迁移当场抛错）。 */
  advancePlanState(
    caseId: string,
    planVersion: number,
    to: PlanStatus,
    context: PlanTransitionContext,
  ): PlanTransitionResult;
  /** 方案状态历史（谁在何时把它推到哪一步）。 */
  listPlanStateHistory(filter: { case_id: string; plan_version?: number }): Array<{
    to_status: string;
    actor: string;
    role: string;
    trigger: string;
    occurred_at: string;
  }>;
}

export interface WritebackReplayOptions {
  /** 队列 store（死信行与审计行都在这里）。 */
  store: WritebackQueueStore;
  /** 写回客户端（出站调用排台系统）。 */
  client: WritebackClient;
  /** 方案状态联动。 */
  planState: ReplayPlanStateGateway;
  /** 时钟注入（测试用）。 */
  now?: () => string;
  /** 结构化日志器。 */
  logger?: StructuredLogger;
}

/** 重放结论。 */
export type ReplayOutcome =
  /** 拿到真回执：方案已挂回台次。 */
  | 'succeeded'
  /** 本次没有发出请求（复检不通过 / 方案状态不允许 / 载荷不合法）。 */
  | 'rejected'
  /** 请求发出去了但没拿到真回执：仍留在死信，条目不丢。 */
  | 'failed';

/** 一次重放的结果。 */
export interface ReplayResult {
  case_id: string;
  plan_version: number;
  idempotency_key: string;
  /** 重放结论。 */
  outcome: ReplayOutcome;
  /** 是否已挂回台次。 */
  written_back: boolean;
  /** 重放后的队列状态。 */
  queue_state: WritebackQueueState;
  /** 队列状态中文标签。 */
  queue_state_label: string;
  /** 复检结论（四条逐条）。 */
  precheck: ReplayPrecheck;
  /** 拒绝 / 失败的原因（中文）。 */
  reason: string | null;
  /** 排台侧回执号。 */
  receipt_code: string | null;
  /** 排台侧响应码；没拿到响应记 0。 */
  http_status: number;
  /** 院内错误码。 */
  error_code: string | null;
  /** 重放前的最后错误码（死信时留的那次）。 */
  previous_error_code: string | null;
  /** 重放后的方案状态。 */
  plan_status: PlanStatus | null;
  /** 重放前的方案状态。 */
  plan_status_before: PlanStatus | null;
  /** 操作人（谁重放）。 */
  actor: string;
  /** 发生时间。 */
  at: string;
  /** 一句话结论（中文）。 */
  message: string;
  /** 建议动作。 */
  action: string;
  /** 条目此刻的去向。 */
  entries_disposition: string;
}

/** 一个台次的重放结果。 */
export interface ReplayCaseOutcome {
  case_id: string;
  /** 逐条重放结果。 */
  results: ReplayResult[];
  /** 有没有哪一条挂回台次。 */
  written_back: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 由归一后的条目拼一条审计用的序列引用。 */
function toSeriesRef(entry: NormalizedPlanEntry): AuditSeriesRef {
  const study = (entry.study_instance_uid ?? '').trim();
  const series = (entry.series_instance_uid ?? '').trim();
  const sop = (entry.sop_instance_uid ?? '').trim();
  const frame = typeof entry.frame_number === 'number' ? entry.frame_number : null;
  const granularity =
    entry.granularity === 'instance' || entry.granularity === 'series' ? entry.granularity : 'unbound';
  return {
    study_instance_uid: study,
    series_instance_uid: series,
    sop_instance_uid: sop === '' ? null : sop,
    frame_number: frame,
    granularity,
    granularity_label: granularityLabel(granularity),
    series_description: null,
    archive_ref: buildArchiveRef({
      study_instance_uid: study,
      series_instance_uid: series,
      sop_instance_uid: sop,
      frame_number: frame,
    }),
    label:
      granularity === 'instance'
        ? `序列 ${series || '（未记录）'} · 第 ${frame ?? '?'} 层`
        : granularity === 'series'
          ? `序列 ${series || '（未记录）'}（缺层号，只能定位到序列）`
          : `待补：${entry.note || '条目未绑定到序列或实例'}`,
  };
}

/** 复检四条规则的依据指针（去重后写进审计行）。 */
function collectPrecheckBasis(precheck: ReplayPrecheck): AuditBasisRef[] {
  const out: AuditBasisRef[] = [];
  const seen = new Set<string>();
  for (const finding of precheck.findings) {
    for (const pointer of finding.basis) {
      if (seen.has(pointer.pointer)) continue;
      seen.add(pointer.pointer);
      out.push(toAuditBasisRef(finding.rule_id, pointer));
    }
  }
  return out;
}

/**
 * 死信与人工重放服务。
 *
 * 生命周期：`listDeadLetters`（看死信）→ `replayCase`（按台次重放）。
 */
export class WritebackReplayService {
  private readonly store: WritebackQueueStore;
  private readonly client: WritebackClient;
  private readonly planState: ReplayPlanStateGateway;
  private readonly now: () => string;
  private readonly logger: StructuredLogger;

  constructor(options: WritebackReplayOptions) {
    this.store = options.store;
    this.client = options.client;
    this.planState = options.planState;
    this.now = options.now ?? (() => new Date().toISOString());
    this.logger = options.logger ?? silentLogger;
  }

  /** 死信视图：列出超次未写回的条目（可按台次过滤）。 */
  listDeadLetters(filter: { case_id?: string } = {}): DeadLetterEntry[] {
    const caseId = (filter.case_id ?? '').trim();
    const records = caseId === '' ? this.store.listAll() : this.store.listByCase(caseId);
    return buildDeadLetterView(records);
  }

  /** 按台次重放该台次的全部死信条目。 */
  async replayCase(
    caseId: string,
    options: {
      /** 操作人工号（审计要回答「谁重放」）。 */
      actor: string;
      /** 只重放某一版；缺省重放该台次的全部死信条目。 */
      plan_version?: number;
      /** 台次上下文（身份锚点与术者）。 */
      case_context: Partial<ReplayCaseContext>;
    },
  ): Promise<ReplayCaseOutcome> {
    const id = (caseId ?? '').trim();
    if (id === '') {
      throw new WritebackReplayError('REPLAY_CASE_ID_MISSING', '重放必须带台次号（--case）');
    }
    const actor = (options.actor ?? '').trim();
    if (actor === '') {
      throw new WritebackReplayError(
        'REPLAY_ACTOR_MISSING',
        '人工重放必须带操作人工号（--actor）：审计要回答「谁在何时重放了这一版」',
      );
    }

    const dead = this.store.listByCase(id).filter((record) => record.queue_state === 'dead');
    const selected =
      options.plan_version === undefined
        ? dead
        : dead.filter((record) => record.plan_version === options.plan_version);

    if (selected.length === 0) {
      const hint =
        dead.length === 0
          ? '该台次没有死信条目（可能还没超次，或已经重放成功）'
          : `该台次有 ${dead.length} 条死信，但没有第 ${options.plan_version} 版`;
      throw new WritebackReplayError('REPLAY_ITEM_NOT_FOUND', `找不到可重放的死信条目：${hint}`);
    }

    const results: ReplayResult[] = [];
    for (const record of selected) {
      results.push(
        await this.replayRow(record, {
          actor,
          case_context: { ...options.case_context, case_id: record.case_id },
        }),
      );
    }

    return {
      case_id: id,
      results,
      written_back: results.some((result) => result.written_back),
    };
  }

  /**
   * 重放一条死信条目。
   *
   * 顺序：**先复检，后发请求**——不合规的内容不许写回排台。
   * 复检不通过时**不发出任何请求**，队列行原样留在死信里（条目一条不丢），
   * 但仍落一行重放审计（内审要看见「有人试过、被拦下了、为什么」）。
   */
  async replayRow(
    record: WritebackQueueRecord,
    options: { actor: string; case_context: Partial<ReplayCaseContext> },
  ): Promise<ReplayResult> {
    const actor = (options.actor ?? '').trim();
    if (actor === '') {
      throw new WritebackReplayError(
        'REPLAY_ACTOR_MISSING',
        '人工重放必须带操作人工号：审计要回答「谁在何时重放了这一版」',
      );
    }
    const at = this.now();
    const previousErrorCode = record.last_error_code;

    // 载荷读不出来 → 拒绝重放（但仍留痕）。
    let raw: Record<string, unknown>;
    try {
      const parsed = JSON.parse(record.payload_json) as unknown;
      if (!isPlainObject(parsed)) {
        throw new Error('载荷不是一个对象');
      }
      raw = parsed;
    } catch (error) {
      return this.reject(
        record,
        {
          actor,
          at,
          previousErrorCode,
          reason: `死信行里的载荷读不出来：${error instanceof Error ? error.message : String(error)}`,
          precheck: this.emptyPrecheck('载荷读不出来，条款复检无法进行'),
        },
        'REPLAY_PAYLOAD_INVALID',
      );
    }

    // 归一（认不出的字段当场拒，不静默丢字段）。
    let plan: NormalizedPlan;
    try {
      plan = normalizePlanPayload(raw);
    } catch (error) {
      return this.reject(
        record,
        {
          actor,
          at,
          previousErrorCode,
          reason: `死信行里的载荷不合法：${error instanceof Error ? error.message : String(error)}`,
          precheck: this.emptyPrecheck('载荷不合法，条款复检无法进行'),
        },
        'REPLAY_PAYLOAD_INVALID',
      );
    }

    // 复检（R1 / R3 / R5 / R7）。
    const recorded = this.findRecordedSurgeon(record);
    const precheck = precheckReplayRules({
      raw_payload: raw,
      plan,
      case_context: {
        case_id: record.case_id,
        encounter_no: options.case_context.encounter_no ?? plan.encounter_no,
        patient_id: options.case_context.patient_id ?? null,
        surgeon_code: options.case_context.surgeon_code ?? null,
        archive_patient_id: options.case_context.archive_patient_id ?? null,
      },
      recorded_surgeon: recorded,
    });

    if (!precheck.passed) {
      return this.reject(
        record,
        {
          actor,
          at,
          previousErrorCode,
          reason: precheck.message,
          precheck,
        },
        'REPLAY_PAYLOAD_INVALID',
      );
    }

    // 方案状态闸口：草稿 / 已作废 / 已写回 一律不重放。
    const planStateBefore = this.planState.getPlanState(record.case_id, record.plan_version);
    if (!planStateBefore) {
      return this.reject(
        record,
        {
          actor,
          at,
          previousErrorCode,
          reason: `方案 ${record.case_id} 第 ${record.plan_version} 版尚未登记，无法重放`,
          precheck,
        },
        'REPLAY_PLAN_STATE_INVALID',
      );
    }
    if (planStateBefore.status === 'draft' || planStateBefore.status === 'cancelled') {
      return this.reject(
        record,
        {
          actor,
          at,
          previousErrorCode,
          reason: `方案当前处于「${planStateBefore.status_label}」，不得写回排台系统`,
          precheck,
        },
        'REPLAY_PLAN_STATE_INVALID',
      );
    }
    if (planStateBefore.status === 'written_back') {
      return this.reject(
        record,
        {
          actor,
          at,
          previousErrorCode,
          reason: '方案状态已是「已写回」，本次未重复投递（不产生第二份方案）',
          precheck,
        },
        'REPLAY_PLAN_STATE_INVALID',
      );
    }

    // 占用：dead → retrying（人工重放；与审计同事务）。
    const claimed = this.claimForReplay(record, actor, at);
    if (!claimed) {
      return this.reject(
        record,
        {
          actor,
          at,
          previousErrorCode,
          reason: `队列行「${record.queue_id}」当前处于「${QUEUE_STATE_LABELS[record.queue_state]}」，不能开始重放`,
          precheck,
        },
        'REPLAY_PLAN_STATE_INVALID',
      );
    }

    // 出站请求：仍带同一把幂等键（写回客户端按方案对象派生，与队列行一致）。
    const context = {
      case_id: claimed.case_id,
      plan_version: claimed.plan_version,
      idempotency_key: claimed.idempotency_key,
    };
    let classification: WritebackReceiptClassification;
    try {
      const result = await this.client.postSurgeryPlan(plan);
      classification = classifyWritebackResult(result, context);
    } catch (error) {
      classification = classifyWritebackError(error, context);
    }

    this.logger.info('writeback_replay_attempt', {
      idempotency_key: claimed.idempotency_key,
      receipt_class: classification.receipt_class,
      http_status: classification.http_status,
      actor,
    });

    if (classification.written_back) {
      return this.finishSucceeded(claimed, classification, planStateBefore.status, actor, at, previousErrorCode, precheck);
    }
    return this.finishFailed(claimed, classification, planStateBefore.status, actor, at, previousErrorCode, precheck);
  }

  /* ---------------------------------------------------------------- *
   * 内部
   * ---------------------------------------------------------------- */

  /** 方案状态历史里记录的提交人（术者）。 */
  private findRecordedSurgeon(record: WritebackQueueRecord): string | null {
    try {
      const history = this.planState.listPlanStateHistory({
        case_id: record.case_id,
        plan_version: record.plan_version,
      });
      const submitted = history.find((entry) => entry.trigger === 'plan_submitted_for_confirm');
      return submitted?.actor ?? null;
    } catch {
      return null;
    }
  }

  /** 复检没法进行时的占位结果（四条都记为拒判，detail 说明原因）。 */
  private emptyPrecheck(reason: string): ReplayPrecheck {
    return {
      passed: false,
      findings: REPLAY_RULE_IDS.map((ruleId) => ({
        rule_id: ruleId,
        title: ruleBasis(ruleId).title,
        verdict: 'rejected' as const,
        detail: reason,
        basis: ruleBasis(ruleId).basis,
      })),
      missing: [reason],
      message: reason,
      action: '请信息科核对死信行里的载荷后重放；本次未发出请求，方案条目一条未丢。',
    };
  }

  /** 占用：dead → retrying（人工重放），与审计同事务。 */
  private claimForReplay(record: WritebackQueueRecord, actor: string, at: string): WritebackQueueRecord | null {
    const transition = findQueueTransition(record.queue_state, 'retrying');
    if (!transition) return null;
    return this.store.patchWithAudit(
      record.queue_id,
      {
        queue_state: 'retrying',
        attempt_count: record.attempt_count + 1,
        last_attempt_at: at,
        next_attempt_at: null,
      },
      {
        case_id: record.case_id,
        plan_version: record.plan_version,
        action: 'writeback',
        event: 'writeback_attempted',
        actor,
        actor_role: 'scheduler',
        from_status: record.queue_state,
        to_status: 'retrying',
        idempotency_key: record.idempotency_key,
        note: `人工重放：${actor} 接手这一版方案，按同一把幂等键再投一次（不产生第二份方案）`,
        created_at: at,
      },
    );
  }

  /** 重放成功：队列行收 succeeded，方案状态推进到「已写回」。 */
  private finishSucceeded(
    record: WritebackQueueRecord,
    classification: WritebackReceiptClassification,
    planStatusBefore: PlanStatus,
    actor: string,
    at: string,
    previousErrorCode: string | null,
    precheck: ReplayPrecheck,
  ): ReplayResult {
    const receipt = buildPlanWritebackReceipt(classification, {
      case_id: record.case_id,
      plan_version: record.plan_version,
      at,
    });

    // 方案状态：写回失败 → 待确认 → 已写回（状态机只认真回执）。
    let planStatus: PlanStatus = planStatusBefore;
    let planStateError: string | null = null;
    if (receipt) {
      if (planStatusBefore === 'write_failed') {
        const reopened = this.advancePlan(record, 'pending_confirm', {
          trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_RETRIED,
          note: `人工重放本版（第 ${record.attempt_count + 1} 次投递）`,
        });
        if (reopened.ok) {
          planStatus = 'pending_confirm';
        } else {
          planStateError = reopened.error;
        }
      }
      if (planStateError === null) {
        const advanced = this.advancePlan(record, 'written_back', {
          trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_SUCCEEDED,
          receipt,
          confirmed_by: record.confirmed_by,
          confirmed_at: record.confirmed_at,
          attempt: record.attempt_count,
          note: '人工重放拿到真实回执，方案已挂回台次',
        });
        if (advanced.ok) {
          planStatus = 'written_back';
        } else {
          planStateError = advanced.error;
        }
      }
    } else {
      planStateError =
        '排台侧回了 2xx 但没给回执号，拿不出成功回执，方案状态不推进（结构上杜绝「没落库却显示已挂回」）';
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
      this.replayAuditEntry(record, actor, at, {
        outcome: 'succeeded',
        classification,
        previousErrorCode,
        planStatus,
        precheck,
        planStateError,
      }),
    );

    return {
      case_id: updated.case_id,
      plan_version: updated.plan_version,
      idempotency_key: updated.idempotency_key,
      outcome: 'succeeded',
      written_back: true,
      queue_state: updated.queue_state,
      queue_state_label: QUEUE_STATE_LABELS[updated.queue_state],
      precheck,
      reason: null,
      receipt_code: classification.receipt_code,
      http_status: classification.http_status,
      error_code: classification.error_code,
      previous_error_code: previousErrorCode,
      plan_status: planStatus,
      plan_status_before: planStatusBefore,
      actor,
      at,
      message: `人工重放成功：${classification.badge}（回执 ${classification.receipt_code ?? '（排台侧未回执号）'} · HTTP ${classification.http_status}）`,
      action: '无需处理；可在排台板上核对回执号，器械岗按本版方案备料。',
      entries_disposition: '方案条目已随本版方案挂回排台系统。',
    };
  }

  /** 重放失败：仍留在死信，条目一条不丢。 */
  private finishFailed(
    record: WritebackQueueRecord,
    classification: WritebackReceiptClassification,
    planStatusBefore: PlanStatus,
    actor: string,
    at: string,
    previousErrorCode: string | null,
    precheck: ReplayPrecheck,
  ): ReplayResult {
    // 方案状态：待确认 → 写回失败（带真实失败回执）。
    let planStatus: PlanStatus = planStatusBefore;
    const failureReceipt = buildPlanWritebackReceipt(classification, {
      case_id: record.case_id,
      plan_version: record.plan_version,
      at,
    });
    let planStateError: string | null = null;
    if (failureReceipt && planStatusBefore === 'pending_confirm') {
      const advanced = this.advancePlan(record, 'write_failed', {
        trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_FAILED,
        receipt: failureReceipt,
        attempt: record.attempt_count,
        note: '人工重放仍未拿到真回执',
      });
      planStatus = advanced.ok ? 'write_failed' : planStatusBefore;
      planStateError = advanced.error;
    } else if (!failureReceipt) {
      planStateError =
        '排台侧回了 2xx 但没给回执号，拿不出失败回执，方案状态不推进（本版仍在「待确认」）';
    }

    const updated = this.store.patchWithAudit(
      record.queue_id,
      {
        queue_state: 'dead',
        dead_at: at,
        dead_reason: `人工重放未成功（${classification.badge}）：${classification.message}`,
        next_attempt_at: null,
        last_error_code: classification.error_code,
        last_http_status: classification.http_status,
        plan_state_error: planStateError,
      },
      this.replayAuditEntry(record, actor, at, {
        outcome: 'failed',
        classification,
        previousErrorCode,
        planStatus,
        precheck,
        planStateError,
      }),
    );

    return {
      case_id: updated.case_id,
      plan_version: updated.plan_version,
      idempotency_key: updated.idempotency_key,
      outcome: 'failed',
      written_back: false,
      queue_state: updated.queue_state,
      queue_state_label: QUEUE_STATE_LABELS[updated.queue_state],
      precheck,
      reason: classification.message,
      receipt_code: classification.receipt_code,
      http_status: classification.http_status,
      error_code: classification.error_code,
      previous_error_code: previousErrorCode,
      plan_status: planStatus,
      plan_status_before: planStatusBefore,
      actor,
      at,
      message: `人工重放未成功：${classification.badge}（${classification.message}）`,
      action: classification.action,
      entries_disposition: classification.entries_disposition,
    };
  }

  /** 本次没有发出请求时的结果（复检不通过 / 方案状态不允许 / 载荷不合法）。 */
  private reject(
    record: WritebackQueueRecord,
    context: {
      actor: string;
      at: string;
      previousErrorCode: string | null;
      reason: string;
      precheck: ReplayPrecheck;
    },
    code: ReplayErrorCode,
  ): ReplayResult {
    // 队列行**不动**：仍留在死信里，条目一条不丢。
    this.store.patchWithAudit(record.queue_id, {}, {
      case_id: record.case_id,
      plan_version: record.plan_version,
      action: 'replay',
      event: 'writeback_replayed',
      actor: context.actor,
      actor_role: 'scheduler',
      from_status: record.queue_state,
      to_status: record.queue_state,
      idempotency_key: record.idempotency_key,
      receipt_code: null,
      receipt_status: null,
      basis_refs: collectPrecheckBasis(context.precheck),
      note:
        `人工重放被拒（${code}）：${context.reason}` +
        (context.precheck.missing.length > 0 ? `；缺什么：${context.precheck.missing.join('；')}` : ''),
      created_at: context.at,
    });

    return {
      case_id: record.case_id,
      plan_version: record.plan_version,
      idempotency_key: record.idempotency_key,
      outcome: 'rejected',
      written_back: false,
      queue_state: record.queue_state,
      queue_state_label: QUEUE_STATE_LABELS[record.queue_state],
      precheck: context.precheck,
      reason: context.reason,
      receipt_code: null,
      http_status: 0,
      error_code: code,
      previous_error_code: context.previousErrorCode,
      plan_status: this.planState.getPlanState(record.case_id, record.plan_version)?.status ?? null,
      plan_status_before: this.planState.getPlanState(record.case_id, record.plan_version)?.status ?? null,
      actor: context.actor,
      at: context.at,
      message: `人工重放被拒：${context.reason}`,
      action: context.precheck.action,
      entries_disposition: DEAD_LETTER_ENTRIES_DISPOSITION,
    };
  }

  /** 重放审计行：谁重放、何时、原错误码、新结果（一次重放落一行）。 */
  private replayAuditEntry(
    record: WritebackQueueRecord,
    actor: string,
    at: string,
    context: {
      outcome: ReplayOutcome;
      classification: WritebackReceiptClassification;
      previousErrorCode: string | null;
      planStatus: PlanStatus;
      precheck: ReplayPrecheck;
      planStateError: string | null;
    },
  ): {
    case_id: string;
    plan_version: number;
    action: 'replay';
    event: 'writeback_replayed';
    actor: string;
    actor_role: string;
    from_status: string;
    to_status: string | null;
    idempotency_key: string;
    receipt_code: string | null;
    receipt_status: number | null;
    basis_refs: AuditBasisRef[];
    note: string;
    created_at: string;
  } {
    const resultText =
      context.outcome === 'succeeded'
        ? `已挂回台次（回执 ${context.classification.receipt_code ?? '（排台侧未回执号）'} · HTTP ${context.classification.http_status}）`
        : `未成功（${context.classification.badge} · HTTP ${context.classification.http_status} · ${context.classification.error_code ?? '无错误码'}）`;
    const stateNote =
      context.planStateError === null
        ? `方案状态：${context.planStatus}`
        : `方案状态：${context.planStatus}（未能回写：${context.planStateError}）`;

    return {
      case_id: record.case_id,
      plan_version: record.plan_version,
      action: 'replay',
      event: 'writeback_replayed',
      actor,
      actor_role: 'scheduler',
      from_status: record.queue_state,
      to_status: context.planStatus,
      idempotency_key: record.idempotency_key,
      receipt_code: context.classification.receipt_code,
      receipt_status: context.classification.http_status,
      basis_refs: collectPrecheckBasis(context.precheck),
      note:
        `人工重放：${actor} · 原错误码 ${context.previousErrorCode ?? '无'} · 新结果 ${resultText} · ${stateNote}` +
        '；本版含住院号与术者工号，按 R7 留痕',
      created_at: at,
    };
  }

  /** 推进方案状态；失败不抛，返回错误说明。 */
  private advancePlan(
    record: WritebackQueueRecord,
    to: PlanStatus,
    context: Partial<PlanTransitionContext> & { trigger: PlanTransitionContext['trigger'] },
  ): { ok: boolean; error: string | null } {
    try {
      this.planState.advancePlanState(record.case_id, record.plan_version, to, {
        ...context,
        case_id: record.case_id,
        plan_version: record.plan_version,
        idempotency_key: record.idempotency_key,
        role: PLAN_ACTOR_ROLES.SYSTEM,
        actor: 'writeback-replay',
      } as PlanTransitionContext);
      return { ok: true, error: null };
    } catch (error) {
      const code = error instanceof Error ? error.name : 'PLAN_STATE_ERROR';
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `${code}：${message}` };
    }
  }
}
