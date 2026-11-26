/**
 * 台次状态徽标（**唯一真源**）。
 *
 * 台次板是术者每天第一眼看到的页面。台次板上那个小徽标回答一个问题：
 * **这台手术的方案走到哪一步了？** 这个答案不能靠界面自己猜，
 * 更不能靠「界面点过某个按钮」来推进——那会天天出现「界面显示已挂回台次，
 * 其实排台系统里根本没有」这种事。
 *
 * 因此徽标只有一份实现，判定输入只有三样，且**全部来自事实**：
 *
 * 1. `case_status`  —— 台次状态（排台系统侧的台次事实 + 本产品台次状态机的推进结果）；
 * 2. `plan_status`  —— 方案状态（本产品方案状态机，draft → pending_confirm → written_back）；
 * 3. `receipt_code` —— 排台系统返回的**真实写回回执码**。
 *
 * 三条纪律：
 *
 * 1. **「已写回」只认真回执**：`written_back` 态必须同时有非空回执码；
 *    没有回执就**降级为「写回失败」**并在说明里写清原因——
 *    宁可显示红色，也不能显示绿色。反过来（显示失败但其实写回了）
 *    代价是重试一次幂等键（写回侧按幂等键去重，不会产生第二份方案），
 *    比显示绿色但实际没写回代价小得多。
 * 2. **不猜**：`case_status` / `plan_status` 认不出来的值一律落到「未开始」，
 *    并在 `basis` 里写明「状态值不在已知清单里」，不擅自挑一个像的。
 * 3. **顺序写死**：台次已取消 > 方案已写回 > 方案写回失败 > 方案待确认 >
 *    台次已确认 > 台次进行中 > 其余（未开始）。顺序即优先级，
 *    `CASE_BADGE_RULES` 把每条规则的编号与理由都列出来，便于对拍与审计。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/services/index.ts`
 * 注册的 `MeasurementService`）**没有业务状态徽标**——它是单机 PACS 查看器，
 * 没有「方案挂回台次」这个院内概念。本模块是新建的：把源产品
 * 「状态由事实推进、失败要分类并留痕」的做法搬到院内排台这一级。
 */

import type { CaseStatus, PlanStatus } from './types.ts';

/**
 * 徽标六态：五个进度态 + 已取消。
 *
 * 「已取消」是台次状态机的终态（手术改期 / 取消），不是进度态，
 * 但它必须有自己的徽标——否则一台取消的手术在板上还显示「未开始」，
 * 术者会以为还要准备。
 */
export type CaseBadgeState =
  | 'not_started'
  | 'measuring'
  | 'pending_confirm'
  | 'written_back'
  | 'write_failed'
  | 'cancelled';

/** 面向用户的中文标签（台次板、方案卡、导出、命令行报告共用同一份）。 */
export const CASE_BADGE_LABELS: Record<CaseBadgeState, string> = {
  not_started: '未开始',
  measuring: '测量中',
  pending_confirm: '待确认',
  written_back: '已写回',
  write_failed: '写回失败',
  cancelled: '已取消',
};

/** 语义色调：界面徽标类名与配色的唯一来源。 */
export type CaseBadgeTone = 'info' | 'success' | 'warning' | 'danger' | 'muted';

export const CASE_BADGE_TONES: Record<CaseBadgeState, CaseBadgeTone> = {
  not_started: 'muted',
  measuring: 'info',
  pending_confirm: 'warning',
  written_back: 'success',
  write_failed: 'danger',
  cancelled: 'muted',
};

/** 徽标取值清单（界面按此渲染，不接受词表外的值）。 */
export const CASE_BADGE_STATES: readonly CaseBadgeState[] = [
  'not_started',
  'measuring',
  'pending_confirm',
  'written_back',
  'write_failed',
  'cancelled',
];

/** 判定输入：只有这三样，且都必须是事实。 */
export interface CaseBadgeInput {
  /** 台次状态（排台系统侧事实 / 本产品台次状态机推进结果）。 */
  case_status: CaseStatus | string | null | undefined;
  /** 方案状态（本产品方案状态机）。 */
  plan_status: PlanStatus | string | null | undefined;
  /** 排台系统返回的真实写回回执码；没有就为空串或 null。 */
  receipt_code?: string | null;
  /**
   * 排台系统侧已确认（源里 `status=confirmed`）。
   *
   * 排台系统本身就是「方案挂没挂回台次」的权威，它说已确认就是已确认；
   * 这种确认不另带回执码（本产品没参与这次写回），因此单列一个标志，
   * 免得把「没有回执码」误判成「没写回」。
   */
  confirmed_by_source?: boolean;
}

/** 徽标判定结果。 */
export interface CaseBadge {
  /** 徽标状态。 */
  state: CaseBadgeState;
  /** 中文标签（= CASE_BADGE_LABELS[state]）。 */
  label: string;
  /** 语义色调（= CASE_BADGE_TONES[state]）。 */
  tone: CaseBadgeTone;
  /** 取值依据：一句话说清为什么是这一档。 */
  basis: string;
  /** 补充说明（只在降级或异常时非空）。 */
  note: string;
  /** 是否由真实写回回执驱动（只有「已写回」为 true）。 */
  receipt_driven: boolean;
  /** 命中的规则编号（与 CASE_BADGE_RULES 一一对应，便于对拍与审计）。 */
  rule_id: string;
}

/** 一条徽标规则（编号 + 条件 + 结果 + 理由）。 */
export interface CaseBadgeRule {
  rule_id: string;
  /** 触发条件的中文描述。 */
  when: string;
  /** 落到的徽标状态。 */
  state: CaseBadgeState;
  /** 为什么这样判（写进 basis）。 */
  reason: string;
}

/**
 * 徽标规则表（顺序即优先级）。
 *
 * B1 / B2 是终态（取消），先判；
 * B3 是「已写回」，必须带真实回执；
 * B4 / B5 是方案级的失败与待确认；
 * B6 是台次级已确认（同样要求回执，因为台次状态机的 confirmed 迁移也只认回执）；
 * B7 是台次级进行中（术者已打开台次）；
 * B8 是兜底（待开始 / 状态值认不出）。
 */
export const CASE_BADGE_RULES: readonly CaseBadgeRule[] = [
  {
    rule_id: 'B1',
    when: '台次状态为 cancelled',
    state: 'cancelled',
    reason: '台次已取消（手术改期或取消），方案与写回记录保留可回查，但不再推进',
  },
  {
    rule_id: 'B2',
    when: '方案状态为 cancelled',
    state: 'cancelled',
    reason: '当前这一版方案已作废，不推进',
  },
  {
    rule_id: 'B3',
    when: '方案状态为 written_back 且带真实回执码',
    state: 'written_back',
    reason: '排台系统回了带回执码的成功回执，方案已挂回台次',
  },
  {
    rule_id: 'B3F',
    when: '方案状态为 written_back 但查不到真实回执码',
    state: 'write_failed',
    reason: '写回状态缺真实回执，按写回失败显示：宁可显示红色，也不显示「已写回」而实际未写',
  },
  {
    rule_id: 'B4',
    when: '方案状态为 write_failed',
    state: 'write_failed',
    reason: '排台系统回了失败回执，写回未成功，条目保留待重投',
  },
  {
    rule_id: 'B5',
    when: '方案状态为 pending_confirm',
    state: 'pending_confirm',
    reason: '方案已提交，等待术者本人确认（R3：确认只做责任留痕，不阻断排台）',
  },
  {
    rule_id: 'B6',
    when: '台次状态为 confirmed 且带真实回执码，或排台系统侧已确认',
    state: 'written_back',
    reason: '台次已被写回回执推进到已确认，方案已挂回台次',
  },
  {
    rule_id: 'B6F',
    when: '台次状态为 confirmed 但查不到真实回执码',
    state: 'write_failed',
    reason: '台次状态为已确认但查不到写回回执，按写回失败显示，不显示「已写回」',
  },
  {
    rule_id: 'B7',
    when: '台次状态为 in_progress',
    state: 'measuring',
    reason: '术者或器械岗已打开台次详情，台次进入进行中',
  },
  {
    rule_id: 'B8',
    when: '其余（scheduled 或状态值认不出）',
    state: 'not_started',
    reason: '台次尚未开始，或状态值不在已知清单里（不猜，按未开始显示）',
  },
];

function badge(
  state: CaseBadgeState,
  basis: string,
  ruleId: string,
  options: { note?: string; receiptDriven?: boolean } = {},
): CaseBadge {
  return {
    state,
    label: CASE_BADGE_LABELS[state],
    tone: CASE_BADGE_TONES[state],
    basis,
    note: options.note ?? '',
    receipt_driven: options.receiptDriven === true,
    rule_id: ruleId,
  };
}

/**
 * 判定台次徽标。
 *
 * 判定顺序（顺序本身就是规则的一部分，见 `CASE_BADGE_RULES`）：
 * 1. 台次取消 / 方案作废 → 已取消（终态）；
 * 2. 方案已写回 → 有回执才「已写回」，没回执降级为「写回失败」；
 * 3. 方案写回失败 → 写回失败；
 * 4. 方案待确认 → 待确认；
 * 5. 台次已确认 → 同 2 的口径（有回执才算已写回）；
 * 6. 台次进行中 → 测量中；
 * 7. 其余 → 未开始。
 */
export function deriveCaseBadge(input: CaseBadgeInput): CaseBadge {
  const caseStatus = (input.case_status ?? '').trim();
  const planStatus = (input.plan_status ?? '').trim();
  const receipt = (input.receipt_code ?? '').trim();
  const sourceConfirmed = input.confirmed_by_source === true;

  if (caseStatus === 'cancelled') {
    return badge('cancelled', CASE_BADGE_RULES[0].reason, 'B1');
  }
  if (planStatus === 'cancelled') {
    return badge('cancelled', CASE_BADGE_RULES[1].reason, 'B2');
  }
  if (planStatus === 'written_back') {
    if (receipt !== '') {
      return badge('written_back', CASE_BADGE_RULES[2].reason, 'B3', { receiptDriven: true });
    }
    return badge(
      'write_failed',
      CASE_BADGE_RULES[3].reason,
      'B3F',
      { note: '写回状态缺真实回执码，已按写回失败显示，请核对写回队列与排台系统回执' },
    );
  }
  if (planStatus === 'write_failed') {
    return badge('write_failed', CASE_BADGE_RULES[4].reason, 'B4');
  }
  if (planStatus === 'pending_confirm') {
    return badge('pending_confirm', CASE_BADGE_RULES[5].reason, 'B5');
  }
  if (caseStatus === 'confirmed') {
    if (receipt !== '' || sourceConfirmed) {
      return badge('written_back', CASE_BADGE_RULES[6].reason, 'B6', {
        receiptDriven: receipt !== '',
      });
    }
    return badge(
      'write_failed',
      CASE_BADGE_RULES[7].reason,
      'B6F',
      { note: '台次状态为已确认但查不到写回回执，已按写回失败显示' },
    );
  }
  if (caseStatus === 'in_progress') {
    return badge('measuring', CASE_BADGE_RULES[8].reason, 'B7');
  }
  const known = caseStatus === 'scheduled' || caseStatus === '';
  return badge(
    'not_started',
    known ? CASE_BADGE_RULES[9].reason : `台次状态值「${caseStatus}」不在已知清单里，按未开始显示（不猜）`,
    'B8',
  );
}

/** 徽标标签（界面与报告统一从这里取文案）。 */
export function caseBadgeLabel(state: CaseBadgeState): string {
  return CASE_BADGE_LABELS[state] ?? CASE_BADGE_LABELS.not_started;
}

/** 徽标色调。 */
export function caseBadgeTone(state: CaseBadgeState): CaseBadgeTone {
  return CASE_BADGE_TONES[state] ?? CASE_BADGE_TONES.not_started;
}

/**
 * 台次状态的**显示用合并**。
 *
 * 台次状态有两处事实来源：
 * - 排台系统侧（源里的 `status` 列）：排台系统是台次事实的权威；
 * - 本产品台次状态机（`domain/caseState.ts`）：本产品推进过的进度
 *   （术者打开了台次 → 进行中；写回回执到了 → 已确认；排台取消 → 已取消）。
 *
 * 两边可能不同步：源里还是「待手术」，本产品已经把台次推进到「进行中」。
 * 合并口径：**取更靠后的那一档，取消是终态**——
 * 与台次状态机「状态只能前进」的规则一致（`caseState.ts` 的合法迁移表里
 * 没有任何一条回退迁移）。
 *
 * 注意：这只是**显示合并**，不写库、不改状态——真实推进仍由状态机走。
 */
export function mergeCaseStatusFacts(
  sourceStatus: string | null | undefined,
  productStatus: string | null | undefined,
): string {
  const order = ['scheduled', 'in_progress', 'confirmed'];
  const source = (sourceStatus ?? '').trim();
  const product = (productStatus ?? '').trim();

  if (source === 'cancelled' || product === 'cancelled') return 'cancelled';

  let merged = 'scheduled';
  let unknown = '';
  for (const candidate of [source, product]) {
    if (candidate === '') continue;
    const index = order.indexOf(candidate);
    if (index < 0) {
      // 认不出的状态值先记下来；只有在**没有**任何已知状态时才原样返回。
      if (unknown === '') unknown = candidate;
      continue;
    }
    if (index > order.indexOf(merged)) merged = candidate;
  }
  // 已知状态优先：源里写了个认不出的值，不该盖住「进行中」这种确定事实。
  if (merged !== 'scheduled') return merged;
  return unknown === '' ? merged : unknown;
}
