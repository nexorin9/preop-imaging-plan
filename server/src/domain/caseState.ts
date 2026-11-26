/**
 * 台次状态机：scheduled → in_progress → confirmed（另有 cancelled）。
 *
 * 台次状态是术者、器械护士、护士长三方共用的视图——三方看到的状态必须一致，
 * 所以「谁能推进、推进到哪、非法跳转怎么拒」只能有一份规则，不能散在三处。
 * 本模块就是那一份规则：**纯逻辑，不碰数据库**，
 * 落库与状态历史见 `store/caseStates.ts`，界面与接口消费同一份判定结果。
 *
 * 四条纪律：
 *
 * 1. **迁移表穷举**：台次状态只有 4 个，from×to 共 16 种组合。
 *    本模块把 5 条合法迁移写死，其余 11 种**逐条**给出拒绝理由——
 *    不留「表里没有就当非法」这种兜底，因为漏写一条就等于线上放行一次。
 *    `assertTransitionTableComplete()` 会核对 16 种组合一条不多一条不少。
 * 2. **推进由事实驱动，不由人点驱动**：
 *    - `in_progress` 的触发条件是「打开台次详情」（case_opened）；
 *    - `confirmed` 的触发条件是「方案写回成功」（plan_writeback_succeeded），
 *      且**必须带真实回执**——没有回执码不许把台次置为已确认。
 *      界面上的按钮点一下不算数，写回客户端拿到回执才算数。
 * 3. **角色分工**：谁能推进哪个状态写死在迁移表里。
 *    `confirmed` 只允许系统（写回队列）推进，人不能手工置位；
 *    `cancelled` 允许术者、护士长与排台岗。
 * 4. **拒绝不静默**：非法跳转一律抛带错误码的 `CaseStateError`，
 *    调用方（store）在**落库之前**判定，非法时库里的状态与历史一行都不动。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/services/index.ts`
 * 注册的 `MeasurementService`）只管测量记录的增删改与跳转，
 * **没有台次状态机**——那是院内排台业务的概念。
 * 本模块把源产品「事件驱动 + 状态由事实推进」的做法搬到台次这一级，
 * 落点是手术台次 → 归档影像这条院内接缝（见 spec.md §11「开源对照」）。
 */

import type { CaseStatus } from './types.ts';
import type { AuditBasisRef, AuditSeriesRef } from './audit.ts';

/** 台次状态类型在此转出：调用方只需要 import 本模块就能拿到状态口径。 */
export type { CaseStatus };

/** 台次状态取值（与 `domain/types.ts` 的 `CaseStatus` 同源）。 */
export const CASE_STATUSES: readonly CaseStatus[] = [
  'scheduled',
  'in_progress',
  'confirmed',
  'cancelled',
];

/** 台次状态中文标签（台次板徽标、方案卡、报告共用）。 */
export const CASE_STATUS_LABELS: Record<CaseStatus, string> = {
  scheduled: '待开始',
  in_progress: '进行中',
  confirmed: '已确认',
  cancelled: '已取消',
};

/**
 * 推进的触发条件。
 *
 * 取名按「发生了什么事实」而不是「谁点了哪个按钮」：
 * `case_opened` 是术者或器械岗打开了台次详情；
 * `plan_writeback_succeeded` 是写回客户端拿到了排台系统的成功回执。
 */
export const CASE_TRANSITION_TRIGGERS = {
  /** 打开台次详情 → 进入「进行中」。 */
  CASE_OPENED: 'case_opened',
  /** 方案写回成功（真实回执驱动）→ 置为「已确认」。 */
  PLAN_WRITEBACK_SUCCEEDED: 'plan_writeback_succeeded',
  /** 台次取消（手术改期 / 取消）→ 置为「已取消」。 */
  CASE_CANCELLED: 'case_cancelled',
} as const;

export type CaseTransitionTrigger =
  (typeof CASE_TRANSITION_TRIGGERS)[keyof typeof CASE_TRANSITION_TRIGGERS];

/** 触发条件取值清单。 */
export const CASE_TRANSITION_TRIGGER_LIST: readonly CaseTransitionTrigger[] = [
  CASE_TRANSITION_TRIGGERS.CASE_OPENED,
  CASE_TRANSITION_TRIGGERS.PLAN_WRITEBACK_SUCCEEDED,
  CASE_TRANSITION_TRIGGERS.CASE_CANCELLED,
];

/** 触发条件中文标签。 */
export const CASE_TRIGGER_LABELS: Record<CaseTransitionTrigger, string> = {
  case_opened: '打开台次详情',
  plan_writeback_succeeded: '方案写回成功（真实回执）',
  case_cancelled: '台次取消',
};

/** 推进者角色。 */
export const CASE_ACTOR_ROLES = {
  /** 术者（主刀）。 */
  SURGEON: 'surgeon',
  /** 器械护士 / 巡回护士 / 手术室护士长。 */
  NURSE: 'nurse',
  /** 排台岗 / 信息科。 */
  SCHEDULER: 'scheduler',
  /** 系统（写回队列）。 */
  SYSTEM: 'system',
} as const;

export type CaseActorRole = (typeof CASE_ACTOR_ROLES)[keyof typeof CASE_ACTOR_ROLES];

/** 角色中文标签。 */
export const CASE_ACTOR_ROLE_LABELS: Record<CaseActorRole, string> = {
  surgeon: '术者',
  nurse: '器械护士 / 护士长',
  scheduler: '排台岗 / 信息科',
  system: '系统（写回队列）',
};

/** 角色取值清单。 */
export const CASE_ACTOR_ROLE_LIST: readonly CaseActorRole[] = [
  CASE_ACTOR_ROLES.SURGEON,
  CASE_ACTOR_ROLES.NURSE,
  CASE_ACTOR_ROLES.SCHEDULER,
  CASE_ACTOR_ROLES.SYSTEM,
];

/** 写回回执：把「已确认」钉在真实回执上，而不是钉在人的一次点击上。 */
export interface CaseWritebackReceipt {
  /** 排台系统返回的回执码（非空才认）。 */
  receipt_code: string;
  /** 回执收到时间。 */
  received_at: string;
  /** 幂等键（`plan/{case_id}/{plan_version}`）。 */
  idempotency_key?: string;
  /** 方案版本号。 */
  plan_version?: number;
  /**
   * 排台系统的响应码（审计用；网络中断时为 0）。
   *
   * 台次状态机本身不据此判定——台次的 `confirmed` 只认回执码非空；
   * 响应码写进审计行是为了让内审看得见「当时排台回的是 200 还是 500」。
   */
  http_status?: number;
}

/** 一条合法迁移规则。 */
export interface CaseTransitionRule {
  from: CaseStatus;
  to: CaseStatus;
  /** 该迁移**唯一**的触发条件；与它不符的触发条件一律拒绝。 */
  trigger: CaseTransitionTrigger;
  /** 允许推进的角色。 */
  roles: readonly CaseActorRole[];
  /** 是否必须带真实回执（`confirmed` 为真）。 */
  requires_receipt: boolean;
  /** 中文说明（写清这条迁移在业务上意味着什么）。 */
  description: string;
}

/**
 * 合法迁移表：5 条。
 *
 * `scheduled → confirmed` **不在**表里：方案没写回成功，台次就不得显示「已确认」；
 * `confirmed → in_progress` 也不在表里：台次状态只能前进，不能回退。
 */
export const CASE_TRANSITION_RULES: readonly CaseTransitionRule[] = [
  {
    from: 'scheduled',
    to: 'in_progress',
    trigger: CASE_TRANSITION_TRIGGERS.CASE_OPENED,
    roles: [CASE_ACTOR_ROLES.SURGEON, CASE_ACTOR_ROLES.NURSE],
    requires_receipt: false,
    description: '术者或器械岗打开台次详情开始术前准备，台次进入「进行中」',
  },
  {
    from: 'scheduled',
    to: 'cancelled',
    trigger: CASE_TRANSITION_TRIGGERS.CASE_CANCELLED,
    roles: [CASE_ACTOR_ROLES.SURGEON, CASE_ACTOR_ROLES.NURSE, CASE_ACTOR_ROLES.SCHEDULER],
    requires_receipt: false,
    description: '排台取消该台次（手术改期或取消），台次进入「已取消」',
  },
  {
    from: 'in_progress',
    to: 'confirmed',
    trigger: CASE_TRANSITION_TRIGGERS.PLAN_WRITEBACK_SUCCEEDED,
    roles: [CASE_ACTOR_ROLES.SYSTEM],
    requires_receipt: true,
    description: '方案写回排台系统成功（以真实回执为准），台次置为「已确认」',
  },
  {
    from: 'in_progress',
    to: 'cancelled',
    trigger: CASE_TRANSITION_TRIGGERS.CASE_CANCELLED,
    roles: [CASE_ACTOR_ROLES.SURGEON, CASE_ACTOR_ROLES.NURSE, CASE_ACTOR_ROLES.SCHEDULER],
    requires_receipt: false,
    description: '术前发现不能做，排台取消该台次',
  },
  {
    from: 'confirmed',
    to: 'cancelled',
    trigger: CASE_TRANSITION_TRIGGERS.CASE_CANCELLED,
    roles: [CASE_ACTOR_ROLES.SURGEON, CASE_ACTOR_ROLES.NURSE, CASE_ACTOR_ROLES.SCHEDULER],
    requires_receipt: false,
    description: '方案已确认但手术改期，台次取消（原方案与写回记录保留可回查）',
  },
];

/** 一条非法迁移（拒绝理由逐条写死，不靠兜底）。 */
export interface CaseIllegalTransition {
  from: CaseStatus;
  to: CaseStatus;
  /** 拒绝错误码。 */
  code: string;
  /** 拒绝理由（面向用户）。 */
  reason: string;
}

/**
 * 非法迁移表：11 条（16 种组合减去 5 条合法）。
 *
 * 每条都写明「为什么不许」，界面把它直接显示给操作人，
 * 而不是只丢一句「状态不对」。
 */
export const CASE_ILLEGAL_TRANSITIONS: readonly CaseIllegalTransition[] = [
  {
    from: 'scheduled',
    to: 'scheduled',
    code: 'CASE_INVALID_TRANSITION',
    reason: '台次已处于「待开始」，无需重复推进',
  },
  {
    from: 'scheduled',
    to: 'confirmed',
    code: 'CASE_INVALID_TRANSITION',
    reason: '不得跳过「进行中」：方案尚未写回成功，台次不得置为「已确认」',
  },
  {
    from: 'in_progress',
    to: 'in_progress',
    code: 'CASE_INVALID_TRANSITION',
    reason: '台次已处于「进行中」，无需重复推进',
  },
  {
    from: 'in_progress',
    to: 'scheduled',
    code: 'CASE_INVALID_TRANSITION',
    reason: '不得回退到「待开始」：台次状态只能前进',
  },
  {
    from: 'confirmed',
    to: 'confirmed',
    code: 'CASE_INVALID_TRANSITION',
    reason: '台次已处于「已确认」，无需重复推进',
  },
  {
    from: 'confirmed',
    to: 'scheduled',
    code: 'CASE_INVALID_TRANSITION',
    reason: '不得回退到「待开始」：台次状态只能前进',
  },
  {
    from: 'confirmed',
    to: 'in_progress',
    code: 'CASE_INVALID_TRANSITION',
    reason: '不得从「已确认」回退到「进行中」：已写回的方案不因界面操作回退',
  },
  {
    from: 'cancelled',
    to: 'scheduled',
    code: 'CASE_INVALID_TRANSITION',
    reason: '台次已取消，属终态，不可复活',
  },
  {
    from: 'cancelled',
    to: 'in_progress',
    code: 'CASE_INVALID_TRANSITION',
    reason: '台次已取消，属终态，不可复活',
  },
  {
    from: 'cancelled',
    to: 'confirmed',
    code: 'CASE_INVALID_TRANSITION',
    reason: '台次已取消，属终态，不可复活',
  },
  {
    from: 'cancelled',
    to: 'cancelled',
    code: 'CASE_INVALID_TRANSITION',
    reason: '台次已取消，属终态，不可重复取消',
  },
];

/** 状态机错误码。 */
export const CASE_STATE_ERROR_CODES = [
  'CASE_STATUS_UNKNOWN',
  'CASE_INVALID_TRANSITION',
  'CASE_TRANSITION_TRIGGER_INVALID',
  'CASE_ROLE_NOT_ALLOWED',
  'CASE_RECEIPT_MISSING',
  'CASE_ACTOR_MISSING',
] as const;

export type CaseStateErrorCode = (typeof CASE_STATE_ERROR_CODES)[number];

/** 状态机错误：带错误码、原状态与目标状态，调用方直接回报给界面。 */
export class CaseStateError extends Error {
  readonly code: CaseStateErrorCode;
  readonly from: CaseStatus | null;
  readonly to: CaseStatus | null;

  constructor(code: CaseStateErrorCode, message: string, from: CaseStatus | null = null, to: CaseStatus | null = null) {
    super(message);
    this.name = 'CaseStateError';
    this.code = code;
    this.from = from;
    this.to = to;
  }
}

/** 推进上下文：谁、用什么事实、推到哪里。 */
export interface CaseTransitionContext {
  /** 触发条件。 */
  trigger: CaseTransitionTrigger;
  /** 推进者角色。 */
  role: CaseActorRole;
  /** 推进者标识（工号）。 */
  actor: string;
  /** 写回回执（`confirmed` 必须带）。 */
  receipt?: CaseWritebackReceipt | null;
  /** 发生时间（缺省取当前时间）。 */
  at?: string;
  /** 备注。 */
  note?: string;
  /**
   * 本次动作依据的序列引用（审计用）。
   *
   * 台次状态机只管「这台手术走到哪一步了」；「依据哪条序列」由调用方带进来，
   * 写进审计行，内审才能从一次状态推进反查回影像那一层。
   */
  series_refs?: AuditSeriesRef[];
  /** 本次动作命中的条款依据（审计用）。 */
  basis_refs?: AuditBasisRef[];
}

/** 一次成功迁移的结果。 */
export interface CaseTransitionResult {
  from: CaseStatus;
  to: CaseStatus;
  from_label: string;
  to_label: string;
  trigger: CaseTransitionTrigger;
  trigger_label: string;
  role: CaseActorRole;
  role_label: string;
  actor: string;
  at: string;
  receipt: CaseWritebackReceipt | null;
  note: string;
  /** 命中的迁移规则（表里那一条，便于界面展示依据）。 */
  rule: CaseTransitionRule;
  /** 本次动作依据的序列引用（写进审计行；缺省为空数组）。 */
  series_refs: AuditSeriesRef[];
  /** 本次动作命中的条款依据（写进审计行；缺省为空数组）。 */
  basis_refs: AuditBasisRef[];
}

/** 判断一个值是否是已知台次状态。 */
export function isCaseStatus(value: unknown): value is CaseStatus {
  return typeof value === 'string' && (CASE_STATUSES as readonly string[]).includes(value);
}

/** 查某条合法迁移规则。 */
export function findLegalRule(from: CaseStatus, to: CaseStatus): CaseTransitionRule | undefined {
  return CASE_TRANSITION_RULES.find((rule) => rule.from === from && rule.to === to);
}

/** 查某条非法迁移记录。 */
export function findIllegalTransition(from: CaseStatus, to: CaseStatus): CaseIllegalTransition | undefined {
  return CASE_ILLEGAL_TRANSITIONS.find((item) => item.from === from && item.to === to);
}

/** 从某状态出发可以推进到的目标状态（界面渲染按钮用）。 */
export function allowedTargets(from: CaseStatus): CaseTransitionRule[] {
  return CASE_TRANSITION_RULES.filter((rule) => rule.from === from);
}

/**
 * 迁移表完整性自检：4 个状态共 16 种 from×to 组合，
 * 合法 5 条 + 非法 11 条必须**恰好覆盖全部 16 种**，且互不重叠。
 *
 * 少写一条 = 线上放行一次；写重一条 = 规则自相矛盾。
 */
export function assertTransitionTableComplete(): {
  total: number;
  legal: number;
  illegal: number;
  complete: boolean;
  problems: string[];
} {
  const problems: string[] = [];
  const seen = new Map<string, string>();

  for (const rule of CASE_TRANSITION_RULES) {
    const key = `${rule.from}->${rule.to}`;
    if (seen.has(key)) problems.push(`迁移 ${key} 在合法表与非法表里重复出现`);
    seen.set(key, 'legal');
  }
  for (const item of CASE_ILLEGAL_TRANSITIONS) {
    const key = `${item.from}->${item.to}`;
    if (seen.has(key)) problems.push(`迁移 ${key} 在合法表与非法表里重复出现`);
    seen.set(key, 'illegal');
  }

  const expected = CASE_STATUSES.length * CASE_STATUSES.length;
  for (const from of CASE_STATUSES) {
    for (const to of CASE_STATUSES) {
      if (!seen.has(`${from}->${to}`)) {
        problems.push(`迁移 ${from}->${to} 在合法表与非法表里都没有登记`);
      }
    }
  }

  return {
    total: seen.size,
    legal: CASE_TRANSITION_RULES.length,
    illegal: CASE_ILLEGAL_TRANSITIONS.length,
    complete: problems.length === 0 && seen.size === expected,
    problems,
  };
}

/**
 * 推进台次状态。
 *
 * 判定顺序（顺序本身就是规则的一部分）：
 * 1. 原状态、目标状态是否是已知状态 → `CASE_STATUS_UNKNOWN`；
 * 2. 迁移是否在合法表里 → 不在则按非法表给理由 → `CASE_INVALID_TRANSITION`；
 * 3. 触发条件是否与该迁移一致 → `CASE_TRANSITION_TRIGGER_INVALID`；
 * 4. 角色是否在允许名单里 → `CASE_ROLE_NOT_ALLOWED`；
 * 5. 操作人是否为空 → `CASE_ACTOR_MISSING`；
 * 6. 是否需要真实回执 → 缺回执 → `CASE_RECEIPT_MISSING`。
 *
 * 任何一步不通过都**抛错**，绝不返回「迁了一半」的中间态。
 */
export function transitionCase(
  current: CaseStatus,
  to: CaseStatus,
  context: CaseTransitionContext,
): CaseTransitionResult {
  if (!isCaseStatus(current)) {
    throw new CaseStateError(
      'CASE_STATUS_UNKNOWN',
      `台次原状态「${String(current)}」不在已知状态清单（${CASE_STATUSES.join(' / ')}）里`,
      null,
      to,
    );
  }
  if (!isCaseStatus(to)) {
    throw new CaseStateError(
      'CASE_STATUS_UNKNOWN',
      `目标状态「${String(to)}」不在已知状态清单（${CASE_STATUSES.join(' / ')}）里`,
      current,
      null,
    );
  }

  const rule = findLegalRule(current, to);
  if (!rule) {
    const illegal = findIllegalTransition(current, to);
    const reason =
      illegal?.reason ??
      `台次不允许从「${CASE_STATUS_LABELS[current]}」直接到「${CASE_STATUS_LABELS[to]}」`;
    throw new CaseStateError(
      'CASE_INVALID_TRANSITION',
      `${reason}（${current} → ${to}）`,
      current,
      to,
    );
  }

  if (context.trigger !== rule.trigger) {
    throw new CaseStateError(
      'CASE_TRANSITION_TRIGGER_INVALID',
      `从「${CASE_STATUS_LABELS[current]}」到「${CASE_STATUS_LABELS[to]}」只能由「${CASE_TRIGGER_LABELS[rule.trigger]}」触发，收到的是「${CASE_TRIGGER_LABELS[context.trigger] ?? context.trigger}」`,
      current,
      to,
    );
  }

  if (!rule.roles.includes(context.role)) {
    throw new CaseStateError(
      'CASE_ROLE_NOT_ALLOWED',
      `「${CASE_ACTOR_ROLE_LABELS[context.role]}」无权把台次推进到「${CASE_STATUS_LABELS[to]}」；该状态只允许：${rule.roles
        .map((role) => CASE_ACTOR_ROLE_LABELS[role])
        .join('、')}`,
      current,
      to,
    );
  }

  const actor = (context.actor ?? '').trim();
  if (actor === '') {
    throw new CaseStateError(
      'CASE_ACTOR_MISSING',
      '推进台次状态必须带操作人（工号）：状态历史要回答「谁在何时把它推到哪一步」',
      current,
      to,
    );
  }

  let receipt: CaseWritebackReceipt | null = context.receipt ?? null;
  if (rule.requires_receipt) {
    const code = (receipt?.receipt_code ?? '').trim();
    if (code === '') {
      throw new CaseStateError(
        'CASE_RECEIPT_MISSING',
        '台次置为「已确认」只能由方案写回的真实回执驱动：未携带回执码，不接受手工置位',
        current,
        to,
      );
    }
    receipt = {
      receipt_code: code,
      received_at: receipt?.received_at ?? context.at ?? new Date().toISOString(),
      ...(receipt?.idempotency_key ? { idempotency_key: receipt.idempotency_key } : {}),
      ...(receipt?.plan_version !== undefined ? { plan_version: receipt.plan_version } : {}),
      ...(receipt?.http_status !== undefined ? { http_status: receipt.http_status } : {}),
    };
  }

  const at = context.at ?? new Date().toISOString();
  return {
    from: current,
    to,
    from_label: CASE_STATUS_LABELS[current],
    to_label: CASE_STATUS_LABELS[to],
    trigger: rule.trigger,
    trigger_label: CASE_TRIGGER_LABELS[rule.trigger],
    role: context.role,
    role_label: CASE_ACTOR_ROLE_LABELS[context.role],
    actor,
    at,
    receipt,
    note: context.note ?? rule.description,
    rule,
    series_refs: context.series_refs ?? [],
    basis_refs: context.basis_refs ?? [],
  };
}

/**
 * 目标状态的默认推进角色（命令行与界面默认值用）。
 *
 * `confirmed` 默认给 `system`——这条状态本来就只认写回回执，
 * 人手动推进一律被角色闸口挡住。
 */
export function defaultRoleFor(to: CaseStatus): CaseActorRole {
  switch (to) {
    case 'in_progress':
      return CASE_ACTOR_ROLES.SURGEON;
    case 'confirmed':
      return CASE_ACTOR_ROLES.SYSTEM;
    case 'cancelled':
      return CASE_ACTOR_ROLES.SCHEDULER;
    default:
      return CASE_ACTOR_ROLES.SURGEON;
  }
}

/**
 * 迁移表的可读快照（命令行报告、接口载荷、文档共用）。
 *
 * 合法表与非法表都带进去——界面要能回答「现在能不能推进、为什么不能」，
 * 只给合法表就答不出来。
 */
export function describeTransitionTable(): {
  statuses: Array<{ status: CaseStatus; label: string }>;
  legal: Array<{
    from: CaseStatus;
    to: CaseStatus;
    trigger: CaseTransitionTrigger;
    trigger_label: string;
    roles: CaseActorRole[];
    role_labels: string[];
    requires_receipt: boolean;
    description: string;
  }>;
  illegal: Array<{
    from: CaseStatus;
    to: CaseStatus;
    code: string;
    reason: string;
  }>;
} {
  return {
    statuses: CASE_STATUSES.map((status) => ({ status, label: CASE_STATUS_LABELS[status] })),
    legal: CASE_TRANSITION_RULES.map((rule) => ({
      from: rule.from,
      to: rule.to,
      trigger: rule.trigger,
      trigger_label: CASE_TRIGGER_LABELS[rule.trigger],
      roles: [...rule.roles],
      role_labels: rule.roles.map((role) => CASE_ACTOR_ROLE_LABELS[role]),
      requires_receipt: rule.requires_receipt,
      description: rule.description,
    })),
    illegal: CASE_ILLEGAL_TRANSITIONS.map((item) => ({
      from: item.from,
      to: item.to,
      code: item.code,
      reason: item.reason,
    })),
  };
}
