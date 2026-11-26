/**
 * 确认层：把「谁在确认、确认哪一版、依据哪条序列」三件事摆清楚（T48）。
 *
 * 一句话职责：**确认是本产品的责任边界——术者本人确认之后才允许写回。
 * 这一层负责把确认前该看的都摆出来（台次、版本、条目数、绑定序列、修改次数），
 * 把拦住的写清楚（哪条不合规、缺什么、依据哪份文件哪条条款、怎么补），
 * 把提醒的分开摆（黄底提示不阻断确认），把写回的当前状态挂在眼前。**
 *
 * 四条纪律：
 *
 * 1. **红黄分列，不许混排**。红底是**拒判**（缺什么就写缺什么，不写笼统红叉）；
 *    黄底是**提示**（提醒一下，流程照走）。两者混在一起渲染，
 *    术者会以为黄底也拦住了流程——那是误报，比不提示更糟。
 * 2. **确认人校验在界面层，条款判定在数据层，两处都要有**。
 *    界面层把按钮置灰并说明「当前工号不是本台次术者」（R3，依据可展开）；
 *    数据层（`rules/engine.ts` 的 R3）按同一条口径判一次，
 *    结论落成红底拒判卡。两处口径不一致就会出「按钮能点但点完被拒」。
 * 3. **第二种身份标识没带，确认入口不出现**（R5）。
 *    不是把按钮置灰——置灰会被当成「系统坏了」；是**入口不出现 + 说明缺哪一种标识**，
 *    让术者知道下一步该找谁补。
 * 4. **写回状态只由真实回执驱动**。确认成功 → 写回中 → 已写回 / 写回失败，
 *    三态都由写回客户端拿到的真实回执决定；失败时给错误码与重试入口，
 *    不给「看起来成功了」的假象。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/services/index.ts`
 * 注册的 `MeasurementService`）**没有确认层**——它管的是同一浏览器会话内的
 * 测量记录增删改，没有「谁在确认」「依据哪条条款」「能不能写回业务系统」这些事。
 * 本模块连同 `rules/engine.ts`（硬拒判）、`rules/hints.ts`（提示）与
 * `writeback/queue.ts`（写回队列）一起构成源产品**没有**的那一层：
 * **院内业务状态变更前的责任边界**（见 spec.md §11「开源对照」）。
 *
 * 口径真源：
 * - 条款判定：`rules/engine.ts`（硬拒判 R1/R3/R5/R7/R9）与 `rules/hints.ts`（提示 R2/R4/R6/R8）；
 * - 依据指针与条款原文：`rules/basis.ts`（转发 `domain/ruleBasis.ts`）；
 * - 证据粒度与措辞：`measurements/granularity.ts`；
 * - 方案状态：`domain/planState.ts`。
 *
 * 本模块是**纯函数**：不碰数据库、不碰网络、不改任何状态。
 * HTTP 路由与写回动作在 `web/confirmPanel.ts`。
 */

import type { BasisPointer, PlanEntry, PlanStatus } from '../domain/types.ts';
import type { IdempotencyLedgerView, RuleEvaluation, RuleFinding } from '../rules/engine.ts';
import type { PromptEvaluation, PromptFinding } from '../rules/hints.ts';
import { ruleBasis } from '../rules/basis.ts';
import type { WritebackQueueState } from '../store/writebackQueue.ts';

/* ------------------------------------------------------------------ *
 * 类型
 * ------------------------------------------------------------------ */

/** 确认层的写回态（界面据此切三态）。 */
export type ConfirmPanelPhase = 'idle' | 'writing' | 'written_back' | 'write_failed' | 'cancelled';

/** 确认层写回态的中文标签。 */
export const CONFIRM_PHASE_LABELS: Record<ConfirmPanelPhase, string> = {
  idle: '待确认',
  writing: '写回中',
  written_back: '已写回',
  write_failed: '写回失败',
  cancelled: '已作废',
};

/** 一张条款卡（红底拒判与黄底提示共用同一形状，只是 blocking 不同）。 */
export interface ConfirmRuleCard {
  /** 规则号（R1 / R3 / R5 / R7 / R9 与 R2 / R4 / R6 / R8）。 */
  rule_id: string;
  /** 规则标题。 */
  title: string;
  /** 缺什么 / 为什么这样判（中文，逐条写明）。 */
  detail: string;
  /** 逐个字段名点名（没有则空数组）。 */
  missing_fields: string[];
  /** 依据指针（一行一条：文件 · 文号 · 条款）。 */
  basis_pointers: string[];
  /** 条款原文（逐字）。 */
  clause_text: string;
  /** 怎么补。 */
  how_to_fix: string;
  /** 拒判错误码（提示组为 null）。 */
  error_code: string | null;
  /** 是否阻断写回（提示组一律 false）。 */
  blocking: boolean;
}

/** 一条绑定序列（确认层要让人一眼看清「这一版依据哪几条序列」）。 */
export interface ConfirmBoundSeries {
  /** 序列 UID（未绑定的条目归到空串那一条）。 */
  series_instance_uid: string;
  /** 界面上显示的短标签。 */
  label: string;
  /** 该序列上的条目数。 */
  entry_count: number;
  /** 该序列上被改过的次数。 */
  edit_count: number;
  /** 按证据粒度的条目数。 */
  granularity_counts: { instance: number; series: number; unbound: number };
}

/** 身份依据（可展开：R3 / R5）。 */
export interface ConfirmIdentityNote {
  rule_id: string;
  title: string;
  /** 依据指针一行。 */
  pointer: string;
  /** 条款原文（逐字）。 */
  clause_text: string;
}

/** 写回状态。 */
export interface ConfirmWritebackState {
  phase: ConfirmPanelPhase;
  /** 中文标签。 */
  label: string;
  /** 一句说明（当前在做什么 / 卡在哪）。 */
  detail: string;
  /** 失败错误码。 */
  error_code: string | null;
  /** 是否可以重试。 */
  retry_available: boolean;
  /** 真实回执码（没有回执就是 null，绝不编）。 */
  receipt_code: string | null;
}

/** 确认层载荷。 */
export interface ConfirmPanelPayload {
  ok: boolean;
  case_id: string;
  plan_version: number;
  /** 本台次术者工号。 */
  surgeon_code: string;
  /** 本台次术者姓名。 */
  surgeon_name: string;
  /** 当前登录工号（谁在用这台机器）。 */
  actor_code: string;
  /** 住院号。 */
  encounter_no: string;
  /** 第二种身份标识（R5）；没带就是 null。 */
  second_identity: { field: string; value: string } | null;
  /** 条目数。 */
  entry_count: number;
  /** 修改次数（各条目 revision - 1 的合计）。 */
  edit_count: number;
  /** 绑定序列清单。 */
  bound_series: ConfirmBoundSeries[];
  /** 拒判（红底，挡写回）。 */
  rejections: ConfirmRuleCard[];
  /** 提示（黄底，不阻断）。 */
  prompts: ConfirmRuleCard[];
  /** 确认入口是否出现（缺第二种身份标识时不出现）。 */
  confirm_entry_visible: boolean;
  /** 确认按钮是否可点。 */
  can_confirm: boolean;
  /** 按钮不可点的说明（可点时为 null）。 */
  confirm_disabled_reason: string | null;
  /** 身份依据（R3 / R5），界面可展开。 */
  identity_notes: ConfirmIdentityNote[];
  /** 写回状态。 */
  writeback: ConfirmWritebackState;
  /** 一句话结论。 */
  message: string;
  /** 建议动作。 */
  action: string;
  /** 降级时的错误码。 */
  code?: string;
}

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

/** 拒判组「怎么补」的一句话（逐条写死，不写「请检查后重试」这种没法照着做的话）。 */
export const CONFIRM_HOW_TO_FIX: Record<string, string> = {
  R1: '给未绑定的条目补上序列 UID 与层号：在影像上重量一次，或让信息科补齐归档引用后再提交。',
  R3: '请本台次术者本人打开工作台确认这一版；代确认不予受理。',
  R5: '带上第二种身份标识（患者标识 patient_id）后重试；床号会随转科变化，不得作为身份标识。',
  R7: '去掉写回体里白名单之外的字段与患者可识别明细后重试。',
  R9: '同一台次同一版本只有一份方案：若内容确有改动，请提交新的版本号，不要覆盖既有版本。',
};

/** 第二种身份标识的字段名（R5 要求「至少两种身份查对方式」）。 */
export const CONFIRM_SECOND_IDENTITY_FIELD = 'patient_id';

/** 第二种身份标识的中文名（写给术者看）。 */
export const CONFIRM_SECOND_IDENTITY_LABEL = '患者标识';

/* ------------------------------------------------------------------ *
 * 依据工具
 * ------------------------------------------------------------------ */

/** 把依据指针装成一行行可读的字符串。 */
function pointersOf(basis: readonly BasisPointer[]): string[] {
  return basis.map((pointer) => pointer.pointer);
}

/** 条款原文（逐字，多条依据用空格隔开）。 */
function clauseTextOf(basis: readonly BasisPointer[]): string {
  return basis.map((pointer) => pointer.basis_text).join(' ');
}

/** 身份依据卡（R3 / R5）。 */
function identityNote(ruleId: 'R3' | 'R5'): ConfirmIdentityNote {
  const rule = ruleBasis(ruleId);
  return {
    rule_id: ruleId,
    title: rule.title,
    pointer: pointersOf(rule.basis).join('；'),
    clause_text: clauseTextOf(rule.basis),
  };
}

/* ------------------------------------------------------------------ *
 * 卡片装配
 * ------------------------------------------------------------------ */

/** 硬拒判结论 → 红底卡片。 */
function cardFromHardFinding(finding: RuleFinding): ConfirmRuleCard {
  return {
    rule_id: finding.rule_id,
    title: finding.title,
    detail: finding.detail,
    missing_fields: finding.missing_fields,
    basis_pointers: pointersOf(finding.basis),
    clause_text: clauseTextOf(finding.basis),
    how_to_fix: CONFIRM_HOW_TO_FIX[finding.rule_id] ?? '按上面写清的缺什么补齐后重新提交。',
    error_code: finding.error_code,
    blocking: true,
  };
}

/** 提示结论 → 黄底卡片（blocking 一律 false：提示不阻断确认）。 */
function cardFromPromptFinding(finding: PromptFinding): ConfirmRuleCard {
  return {
    rule_id: finding.rule_id,
    title: finding.title,
    detail: finding.detail,
    missing_fields: finding.missing_fields,
    basis_pointers: pointersOf(finding.basis),
    clause_text: finding.clause_text,
    how_to_fix: finding.action,
    error_code: null,
    blocking: false,
  };
}

/* ------------------------------------------------------------------ *
 * 身份校验
 * ------------------------------------------------------------------ */

/** 身份校验结论。 */
export interface ConfirmIdentityCheck {
  /** 确认入口是否出现。 */
  entry_visible: boolean;
  /** 按钮是否可点。 */
  can_click: boolean;
  /** 不可点的说明（可点时为 null）。 */
  disabled_reason: string | null;
  /** 依据卡（R3 / R5）。 */
  notes: ConfirmIdentityNote[];
}

/**
 * 确认人校验（R3）与第二种身份标识校验（R5）。
 *
 * 三种口径，逐条写死：
 *
 * | 情况 | 入口 | 按钮 | 说明 |
 * |---|---|---|---|
 * | 没带第二种身份标识 | **不出现** | 不可点 | 需要患者标识作为第二种身份查对方式 |
 * | 没登录 / 工号不是本台次术者 | 出现 | **置灰** | 当前工号不是本台次术者，方案须由术者本人确认 |
 * | 工号是本台次术者且身份标识齐 | 出现 | 可点 | — |
 *
 * 「入口不出现」与「按钮置灰」是**两回事**：缺身份标识是**流程还没准备好**，
 * 置灰会让人以为系统坏了；工号不对是**权限边界**，置灰并说明才是对的。
 */
export function resolveConfirmIdentity(input: {
  /** 当前登录工号。 */
  actor_code: string;
  /** 本台次术者工号。 */
  surgeon_code: string;
  /** 第二种身份标识（患者标识）；没带就是空串或 null。 */
  second_identity: string | null;
}): ConfirmIdentityCheck {
  const actor = (input.actor_code ?? '').trim();
  const surgeon = (input.surgeon_code ?? '').trim();
  const second = (input.second_identity ?? '').trim();

  if (second === '') {
    return {
      entry_visible: false,
      can_click: false,
      disabled_reason:
        `确认动作需要携带第二种身份标识（${CONFIRM_SECOND_IDENTITY_LABEL} ${CONFIRM_SECOND_IDENTITY_FIELD}）：` +
        '条款要求至少使用两种身份查对方式，住院号之外还要有患者标识。请让信息科把患者标识带进工作台后重试。',
      notes: [identityNote('R5')],
    };
  }

  if (actor === '') {
    return {
      entry_visible: true,
      can_click: false,
      disabled_reason: '当前没有登录工号：无法核验确认人是否为术者本人，请先登录院内工作账号。',
      notes: [identityNote('R3')],
    };
  }

  if (surgeon === '') {
    return {
      entry_visible: true,
      can_click: false,
      disabled_reason: '查不到本台次术者工号：无法核验确认人是否为术者本人，请让排台岗补齐术者字段。',
      notes: [identityNote('R3')],
    };
  }

  if (actor !== surgeon) {
    return {
      entry_visible: true,
      can_click: false,
      disabled_reason:
        `当前登录工号「${actor}」不是本台次术者「${surgeon}」：方案须由术者本人确认后才能挂回排台。`,
      notes: [identityNote('R3')],
    };
  }

  return {
    entry_visible: true,
    can_click: true,
    disabled_reason: null,
    notes: [identityNote('R3'), identityNote('R5')],
  };
}

/* ------------------------------------------------------------------ *
 * 绑定序列清单
 * ------------------------------------------------------------------ */

/** 序列 UID 的短标签（与 `web/planEntries.ts` 同一口径）。 */
export function shortSeriesLabel(seriesUid: string): string {
  const trimmed = seriesUid.trim();
  if (trimmed === '') return '未绑定序列（待补）';
  const segments = trimmed.split('.');
  const last = segments[segments.length - 1] ?? '';
  if (last.length === 0) return trimmed;
  if (last.length >= 4) return `…${last}`;
  const tail = segments.slice(-2).join('.');
  return tail.length > 0 ? `…${tail}` : trimmed;
}

/** 按序列归并条目（确认层要让人一眼看清「这一版依据哪几条序列」）。 */
export function groupBoundSeries(entries: readonly PlanEntry[]): ConfirmBoundSeries[] {
  const buckets = new Map<string, ConfirmBoundSeries>();
  for (const entry of entries) {
    const uid = (entry.series_instance_uid ?? '').trim();
    const bucket = buckets.get(uid) ?? {
      series_instance_uid: uid,
      label: shortSeriesLabel(uid),
      entry_count: 0,
      edit_count: 0,
      granularity_counts: { instance: 0, series: 0, unbound: 0 },
    };
    bucket.entry_count += 1;
    bucket.edit_count += Math.max(0, (entry.revision ?? 1) - 1);
    const granularity = entry.granularity;
    if (granularity === 'instance') bucket.granularity_counts.instance += 1;
    else if (granularity === 'series') bucket.granularity_counts.series += 1;
    else bucket.granularity_counts.unbound += 1;
    buckets.set(uid, bucket);
  }
  // 有序列的排前面，未绑定的排最后（顺序稳定：先按条目数降序，再按 UID 升序）。
  return [...buckets.values()].sort((a, b) => {
    if ((a.series_instance_uid === '') !== (b.series_instance_uid === '')) {
      return a.series_instance_uid === '' ? 1 : -1;
    }
    return (
      b.entry_count - a.entry_count ||
      (a.series_instance_uid < b.series_instance_uid ? -1 : a.series_instance_uid > b.series_instance_uid ? 1 : 0)
    );
  });
}

/* ------------------------------------------------------------------ *
 * 写回态映射
 * ------------------------------------------------------------------ */

/**
 * 方案状态 + 队列状态 → 确认层的写回态。
 *
 * **只由事实驱动**：已写回只认方案状态机已经落到 `written_back`（那一步只认真实回执）；
 * 写回中认队列行处于待投递 / 投递中；写回失败认队列行进死信或方案状态落到 `write_failed`。
 */
export function resolveWritebackPhase(input: {
  plan_status: PlanStatus | null;
  queue_state: WritebackQueueState | null;
}): ConfirmWritebackState {
  const { plan_status: planStatus, queue_state: queueState } = input;

  if (planStatus === 'written_back') {
    return {
      phase: 'written_back',
      label: CONFIRM_PHASE_LABELS.written_back,
      detail: '本版方案已挂回排台业务系统（状态由真实写回回执推进）。',
      error_code: null,
      retry_available: false,
      receipt_code: null,
    };
  }
  if (planStatus === 'write_failed' || queueState === 'dead') {
    return {
      phase: 'write_failed',
      label: CONFIRM_PHASE_LABELS.write_failed,
      detail:
        '写回未成功：本版方案留在本地，条目一条未丢。' +
        '可重试投一次；已进死信的版本要走人工重放通道（重放前按条款复检）。',
      error_code: null,
      retry_available: true,
      receipt_code: null,
    };
  }
  if (queueState === 'pending' || queueState === 'retrying') {
    return {
      phase: 'writing',
      label: CONFIRM_PHASE_LABELS.writing,
      detail: '已确认并进入写回队列，正在等待排台系统回执；回执到达后状态自动推进。',
      error_code: null,
      retry_available: false,
      receipt_code: null,
    };
  }
  if (planStatus === 'cancelled') {
    return {
      phase: 'cancelled',
      label: CONFIRM_PHASE_LABELS.cancelled,
      detail: '本版方案已作废：条目保留可回查，确认入口不再开放。',
      error_code: null,
      retry_available: false,
      receipt_code: null,
    };
  }
  return {
    phase: 'idle',
    label: CONFIRM_PHASE_LABELS.idle,
    detail: '本版方案尚未确认：确认成功后才进入写回队列。',
    error_code: null,
    retry_available: false,
    receipt_code: null,
  };
}

/* ------------------------------------------------------------------ *
 * 载荷装配
 * ------------------------------------------------------------------ */

/** 载荷装配输入。 */
export interface ConfirmPanelInput {
  /** 台次号。 */
  case_id: string;
  /** 方案版本号。 */
  plan_version: number;
  /** 本台次术者工号。 */
  surgeon_code: string;
  /** 本台次术者姓名。 */
  surgeon_name?: string;
  /** 当前登录工号。 */
  actor_code: string;
  /** 住院号。 */
  encounter_no: string;
  /** 第二种身份标识（患者标识）；没带就是 null。 */
  second_identity: string | null;
  /** 方案条目。 */
  entries: readonly PlanEntry[];
  /** 方案状态。 */
  plan_status: PlanStatus | null;
  /** 写回队列行状态。 */
  queue_state: WritebackQueueState | null;
  /** 硬拒判结论（`rules/engine.ts` 的 `assertWritable`）。 */
  hard: RuleEvaluation | null;
  /** 提示组结论（`rules/hints.ts` 的 `evaluatePromptRules`）。 */
  prompts: PromptEvaluation | null;
  /** 真实写回回执码（已写回时）。 */
  receipt_code?: string | null;
  /** 写回失败错误码。 */
  error_code?: string | null;
}

/**
 * 装配确认层载荷。
 *
 * 判定顺序：**先看能不能确认（身份），再看挡不挡写回（拒判），最后才摆提示**。
 * 顺序不能反——身份不成立时，拒判卡里的「缺什么」会误导术者去补一个根本不该他补的东西。
 */
export function buildConfirmPanel(input: ConfirmPanelInput): ConfirmPanelPayload {
  const entries = input.entries ?? [];
  const identity = resolveConfirmIdentity({
    actor_code: input.actor_code,
    surgeon_code: input.surgeon_code,
    second_identity: input.second_identity,
  });

  const rejections = (input.hard?.rejections ?? []).map(cardFromHardFinding);
  const prompts = (input.prompts?.prompted ?? []).map(cardFromPromptFinding);

  const canConfirm = identity.can_click && rejections.length === 0;
  const disabledReason = !identity.can_click
    ? identity.disabled_reason
    : rejections.length > 0
      ? `有 ${rejections.length} 条拒判未消：${rejections.map((card) => card.rule_id).join('、')}——按每条写明的缺什么补齐后再确认。`
      : null;

  const writeback = resolveWritebackPhase({
    plan_status: input.plan_status,
    queue_state: input.queue_state,
  });
  // 回执码与错误码只在事实存在时填，绝不编。
  const receiptCode = (input.receipt_code ?? '').trim();
  const errorCode = (input.error_code ?? '').trim();
  if (receiptCode !== '') {
    writeback.receipt_code = receiptCode;
    writeback.detail = `本版方案已挂回排台业务系统（回执 ${receiptCode}）。`;
  }
  if (errorCode !== '') {
    writeback.error_code = errorCode;
    writeback.detail = `写回未成功（错误码 ${errorCode}）：本版方案留在本地，条目一条未丢。`;
  }

  const editCount = entries.reduce((sum, entry) => sum + Math.max(0, (entry.revision ?? 1) - 1), 0);
  const boundSeries = groupBoundSeries(entries);

  const message =
    rejections.length > 0
      ? `有 ${rejections.length} 条拒判（${rejections.map((card) => card.rule_id).join('、')}）：本次不挂回排台，现场照常`
      : prompts.length > 0
        ? `无拒判，有 ${prompts.length} 条提示（${prompts.map((card) => card.rule_id).join('、')}）：提示不阻断确认`
        : identity.can_click
          ? `可以确认：${entries.length} 条条目，依据 ${boundSeries.length} 条序列`
          : identity.disabled_reason ?? '暂不能确认';

  const action =
    rejections.length > 0
      ? '按每条拒判写明的「怎么补」补齐后再确认；本次未发出写回请求，条目一条未丢。'
      : prompts.length > 0
        ? '提示看一眼即可，确认流程照走；需要处理的事写在每条提示的建议动作里。'
        : identity.can_click
          ? '按「确认这一版」提交；提交后进入写回队列，由真实回执决定是否挂回排台。'
          : (identity.disabled_reason ?? '');

  return {
    ok: true,
    case_id: input.case_id,
    plan_version: input.plan_version,
    surgeon_code: (input.surgeon_code ?? '').trim(),
    surgeon_name: (input.surgeon_name ?? '').trim(),
    actor_code: (input.actor_code ?? '').trim(),
    encounter_no: (input.encounter_no ?? '').trim(),
    second_identity:
      (input.second_identity ?? '').trim() === ''
        ? null
        : { field: CONFIRM_SECOND_IDENTITY_FIELD, value: (input.second_identity ?? '').trim() },
    entry_count: entries.length,
    edit_count: editCount,
    bound_series: boundSeries,
    rejections,
    prompts,
    confirm_entry_visible: identity.entry_visible,
    can_confirm: canConfirm,
    confirm_disabled_reason: disabledReason,
    identity_notes: identity.notes,
    writeback,
    message,
    action,
  };
}

/**
 * 供路由层复用的：把 R9 幂等台账视图与归档索引拼成条款判定的两个可选输入。
 *
 * 这两个都是**可选**的：给了才做「同键重复提交核对」与「UID 存在性校验」，
 * 不给时引擎会写明「本次未做该校验」——不假装查过。
 */
export interface ConfirmRuleContextExtras {
  idempotency?: IdempotencyLedgerView;
  archive?: { seriesByUid: Map<string, unknown>; instanceBySop: Map<string, unknown> };
}
