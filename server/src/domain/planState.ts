/**
 * 方案状态机：draft → pending_confirm → written_back（分支 write_failed / cancelled）。
 *
 * 方案状态比台次状态多一层：**写回失败是常态分支，不是异常**。
 * 院内排台系统偶尔超时、偶尔 4xx、偶尔网络中断——这些都得落到一个明确状态上，
 * 不能既不写回也不报错，更不能显示成「已写回」。
 *
 * 四条纪律：
 *
 * 1. **迁移表穷举**：方案状态 5 个，from×to 共 25 种组合。
 *    本模块把 8 条合法迁移写死，其余 17 种**逐条**给出拒绝理由——
 *    不留「表里没写就当非法」这种兜底，少写一条就等于线上放行一次。
 *    `assertPlanTransitionTableComplete()` 会核对 25 种组合一条不多一条不少。
 * 2. **「已写回」只认真实回执**：只有写回客户端拿到 **2xx 或 409** 才置 `written_back`；
 *    本地推测、界面按钮、队列预判一律不算（`PLAN_RECEIPT_REJECTED`）。
 *    409 按 spec.md §8 视为**已写回**——排台侧已存过同一份方案，重投不新建。
 * 3. **状态只前进**：`written_back → draft`、`write_failed → draft` 这类回退一律拒绝；
 *    改方案走**新版本**（版本链见 T24），旧版本保留可回查。
 * 4. **拒绝不静默**：非法跳转一律抛带错误码的 `PlanStateError`，
 *    调用方（store）在**落库之前**判定，非法时库里的状态与历史一行都不动。
 *
 * 与台次状态机（`domain/caseState.ts`）的分工：
 * 台次状态回答「这台手术走到哪一步了」，方案状态回答「这一版方案走到哪一步了」。
 * 两者**各管各的**，不合并成一个大状态机——台次 `confirmed` 只由方案写回成功的真实回执驱动，
 * 但那是台次级的一次推进，不是方案状态的每一次迁移。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/services/index.ts`
 * 注册的 `MeasurementService`）只有测量记录的增删改与工作流步骤，
 * **没有方案状态机**——「方案」「版本」「幂等键」是院内排台业务的概念。
 * 本模块把源产品「状态由事实推进、事件流只追加」的做法搬到方案这一级，
 * 落点是手术台次 → 归档影像这条院内接缝（见 spec.md §11「开源对照」）。
 */

import type { PlanStatus } from './types.ts';
import type { AuditBasisRef, AuditSeriesRef } from './audit.ts';
import { buildPlanIdempotencyKey } from './idempotency.ts';

/** 方案状态类型在此转出：调用方只需要 import 本模块就能拿到状态口径。 */
export type { PlanStatus };

/** 方案状态取值（与 `domain/types.ts` 的 `PlanStatus` 同源）。 */
export const PLAN_STATUSES: readonly PlanStatus[] = [
  'draft',
  'pending_confirm',
  'written_back',
  'write_failed',
  'cancelled',
];

/** 方案状态中文标签（方案板徽标、方案卡、报告共用）。 */
export const PLAN_STATUS_LABELS: Record<PlanStatus, string> = {
  draft: '草稿',
  pending_confirm: '待确认',
  written_back: '已写回',
  write_failed: '写回失败',
  cancelled: '已作废',
};

/**
 * 推进的触发条件。
 *
 * 取名按「发生了什么事实」而不是「谁点了哪个按钮」：
 * `plan_submitted_for_confirm` 是术者把量好的方案提交待确认；
 * `plan_writeback_succeeded` / `plan_writeback_failed` 是写回客户端拿到了真实回执（成功或失败）；
 * `plan_writeback_retried` 是写回队列把失败的这一版重新投出去；
 * `plan_cancelled` 是方案作废 / 撤销本版。
 */
export const PLAN_TRANSITION_TRIGGERS = {
  /** 术者提交方案待确认。 */
  PLAN_SUBMITTED_FOR_CONFIRM: 'plan_submitted_for_confirm',
  /** 方案写回成功（真实回执驱动）。 */
  PLAN_WRITEBACK_SUCCEEDED: 'plan_writeback_succeeded',
  /** 方案写回失败（真实失败回执驱动）。 */
  PLAN_WRITEBACK_FAILED: 'plan_writeback_failed',
  /** 写回重试（队列重投本版）。 */
  PLAN_WRITEBACK_RETRIED: 'plan_writeback_retried',
  /** 方案作废 / 撤销本版。 */
  PLAN_CANCELLED: 'plan_cancelled',
} as const;

export type PlanTransitionTrigger =
  (typeof PLAN_TRANSITION_TRIGGERS)[keyof typeof PLAN_TRANSITION_TRIGGERS];

/** 触发条件取值清单。 */
export const PLAN_TRANSITION_TRIGGER_LIST: readonly PlanTransitionTrigger[] = [
  PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
  PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_SUCCEEDED,
  PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_FAILED,
  PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_RETRIED,
  PLAN_TRANSITION_TRIGGERS.PLAN_CANCELLED,
];

/** 触发条件中文标签。 */
export const PLAN_TRIGGER_LABELS: Record<PlanTransitionTrigger, string> = {
  plan_submitted_for_confirm: '术者提交方案待确认',
  plan_writeback_succeeded: '方案写回成功（真实回执）',
  plan_writeback_failed: '方案写回失败（真实失败回执）',
  plan_writeback_retried: '写回重试（队列重投本版）',
  plan_cancelled: '方案作废 / 撤销本版',
};

/** 推进者角色。 */
export const PLAN_ACTOR_ROLES = {
  /** 术者（主刀）——方案的作者与确认人。 */
  SURGEON: 'surgeon',
  /** 排台岗 / 信息科。 */
  SCHEDULER: 'scheduler',
  /** 系统（写回队列）。 */
  SYSTEM: 'system',
} as const;

export type PlanActorRole = (typeof PLAN_ACTOR_ROLES)[keyof typeof PLAN_ACTOR_ROLES];

/** 角色中文标签。 */
export const PLAN_ACTOR_ROLE_LABELS: Record<PlanActorRole, string> = {
  surgeon: '术者',
  scheduler: '排台岗 / 信息科',
  system: '系统（写回队列）',
};

/** 角色取值清单。 */
export const PLAN_ACTOR_ROLE_LIST: readonly PlanActorRole[] = [
  PLAN_ACTOR_ROLES.SURGEON,
  PLAN_ACTOR_ROLES.SCHEDULER,
  PLAN_ACTOR_ROLES.SYSTEM,
];

/**
 * 写回回执：把「已写回」钉在真实回执上，而不是钉在人的一次点击上。
 *
 * `http_status` 是排台系统的响应码：
 * - `written_back` 只认 **2xx** 与 **409**（409 = 排台侧已存过同一份方案，按已写回处理）；
 * - `write_failed` 只认 **4xx / 5xx** 或 **网络中断（0）**——
 *   回执显示成功却记成失败，比把失败记成成功更危险，必须当场拒下。
 */
export interface PlanWritebackReceipt {
  /** 排台系统返回的回执码（非空才认）。 */
  receipt_code: string;
  /** 响应码；网络中断无响应码时记 0。 */
  http_status: number;
  /** 回执收到时间。 */
  received_at: string;
  /** 幂等键（`plan/{case_id}/{plan_version}`）。 */
  idempotency_key?: string;
  /** 方案版本号。 */
  plan_version?: number;
  /** 失败回执的院内错误码（4xx 逐字段回报时填）。 */
  error_code?: string;
}

/** 视为「写回成功」的响应码区间与特例。 */
export const PLAN_WRITEBACK_ACCEPTED_STATUS = {
  MIN_SUCCESS: 200,
  MAX_SUCCESS: 299,
  /** 409：排台侧已有同一份方案（幂等冲突），按已写回处理。 */
  CONFLICT: 409,
} as const;

/**
 * 某个响应码算不算「写回成功」。
 *
 * 2xx 与 409 算；其余（含 0 = 网络中断）不算。
 */
export function isAcceptedWritebackStatus(httpStatus: number): boolean {
  if (!Number.isFinite(httpStatus)) return false;
  const status = Math.trunc(httpStatus);
  if (status >= PLAN_WRITEBACK_ACCEPTED_STATUS.MIN_SUCCESS && status <= PLAN_WRITEBACK_ACCEPTED_STATUS.MAX_SUCCESS) {
    return true;
  }
  return status === PLAN_WRITEBACK_ACCEPTED_STATUS.CONFLICT;
}

/** 回执种类：这条迁移需要什么性质的回执。 */
export type PlanReceiptKind = 'none' | 'success' | 'failure';

/** 一条合法迁移规则。 */
export interface PlanTransitionRule {
  from: PlanStatus;
  to: PlanStatus;
  /** 该迁移**唯一**的触发条件；与它不符的触发条件一律拒绝。 */
  trigger: PlanTransitionTrigger;
  /** 允许推进的角色。 */
  roles: readonly PlanActorRole[];
  /** 这条迁移需要什么回执：none = 不需要；success = 2xx/409 成功回执；failure = 失败回执。 */
  receipt_kind: PlanReceiptKind;
  /** 是否要求方案已由术者确认（`confirmed_by` 非空）。 */
  requires_confirmation: boolean;
  /** 中文说明（写清这条迁移在业务上意味着什么）。 */
  description: string;
}

/**
 * 合法迁移表：8 条。
 *
 * `draft → written_back` **不在**表里：方案未经术者确认，不得直接置为「已写回」；
 * `write_failed → written_back` 也不在表里：重试必须先回到「待确认」，
 * 由写回客户端重新拿到真实回执才置位——失败一次就等于成功，是这条状态机最不能松的口子。
 */
export const PLAN_TRANSITION_RULES: readonly PlanTransitionRule[] = [
  {
    from: 'draft',
    to: 'pending_confirm',
    trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
    roles: [PLAN_ACTOR_ROLES.SURGEON],
    receipt_kind: 'none',
    requires_confirmation: false,
    description: '术者把量好的方案提交待确认：条目已带序列引用，等术者本人确认后才写回排台',
  },
  {
    from: 'draft',
    to: 'cancelled',
    trigger: PLAN_TRANSITION_TRIGGERS.PLAN_CANCELLED,
    roles: [PLAN_ACTOR_ROLES.SURGEON, PLAN_ACTOR_ROLES.SCHEDULER],
    receipt_kind: 'none',
    requires_confirmation: false,
    description: '草稿作废（术者放弃本版或改期）：本版条目保留可回查，不物理删除',
  },
  {
    from: 'pending_confirm',
    to: 'written_back',
    trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_SUCCEEDED,
    roles: [PLAN_ACTOR_ROLES.SYSTEM],
    receipt_kind: 'success',
    requires_confirmation: true,
    description: '写回客户端拿到 2xx/409 真实回执，方案挂回台次，状态置为「已写回」',
  },
  {
    from: 'pending_confirm',
    to: 'write_failed',
    trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_FAILED,
    roles: [PLAN_ACTOR_ROLES.SYSTEM],
    receipt_kind: 'failure',
    requires_confirmation: false,
    description: '写回失败（4xx / 5xx / 网络中断），本版留在待写队列，条目保留不丢',
  },
  {
    from: 'pending_confirm',
    to: 'cancelled',
    trigger: PLAN_TRANSITION_TRIGGERS.PLAN_CANCELLED,
    roles: [PLAN_ACTOR_ROLES.SURGEON, PLAN_ACTOR_ROLES.SCHEDULER],
    receipt_kind: 'none',
    requires_confirmation: false,
    description: '待确认时作废本版（术前发现方案不合适）：本版条目保留可回查',
  },
  {
    from: 'write_failed',
    to: 'pending_confirm',
    trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_RETRIED,
    roles: [PLAN_ACTOR_ROLES.SYSTEM],
    receipt_kind: 'none',
    requires_confirmation: false,
    description: '写回队列重投本版，回到「待确认」等待再次写回（重试次数上限由队列任务控制）',
  },
  {
    from: 'write_failed',
    to: 'cancelled',
    trigger: PLAN_TRANSITION_TRIGGERS.PLAN_CANCELLED,
    roles: [PLAN_ACTOR_ROLES.SURGEON, PLAN_ACTOR_ROLES.SCHEDULER],
    receipt_kind: 'none',
    requires_confirmation: false,
    description: '写回失败后放弃本版：本版条目与失败回执保留在库里供质控调阅',
  },
  {
    from: 'written_back',
    to: 'cancelled',
    trigger: PLAN_TRANSITION_TRIGGERS.PLAN_CANCELLED,
    roles: [PLAN_ACTOR_ROLES.SURGEON, PLAN_ACTOR_ROLES.SCHEDULER],
    receipt_kind: 'none',
    requires_confirmation: false,
    description: '撤销本版方案（提交更高版本并作废当前版）：写回记录与条目保留可回查，不物理删除',
  },
];

/** 一条非法迁移（拒绝理由逐条写死，不靠兜底）。 */
export interface PlanIllegalTransition {
  from: PlanStatus;
  to: PlanStatus;
  /** 拒绝错误码。 */
  code: string;
  /** 拒绝理由（面向用户）。 */
  reason: string;
}

/**
 * 非法迁移表：17 条（25 种组合减去 8 条合法）。
 *
 * 每条都写明「为什么不许」，界面把它直接显示给操作人，
 * 而不是只丢一句「状态不对」。
 */
export const PLAN_ILLEGAL_TRANSITIONS: readonly PlanIllegalTransition[] = [
  {
    from: 'draft',
    to: 'draft',
    code: 'PLAN_INVALID_TRANSITION',
    reason: '方案已处于「草稿」，无需重复推进',
  },
  {
    from: 'draft',
    to: 'written_back',
    code: 'PLAN_INVALID_TRANSITION',
    reason: '不得跳过「待确认」：方案未经术者确认，不得直接置为「已写回」',
  },
  {
    from: 'draft',
    to: 'write_failed',
    code: 'PLAN_INVALID_TRANSITION',
    reason: '方案尚未提交确认，没有发生过写回，不得记为「写回失败」',
  },
  {
    from: 'pending_confirm',
    to: 'draft',
    code: 'PLAN_INVALID_TRANSITION',
    reason: '不得回退到「草稿」：方案状态只能前进；改方案请提交新版本',
  },
  {
    from: 'pending_confirm',
    to: 'pending_confirm',
    code: 'PLAN_INVALID_TRANSITION',
    reason: '方案已处于「待确认」，无需重复推进',
  },
  {
    from: 'written_back',
    to: 'draft',
    code: 'PLAN_INVALID_TRANSITION',
    reason: '已写回的版本不得改回草稿：改方案请提交新版本，旧版本保留可回查',
  },
  {
    from: 'written_back',
    to: 'pending_confirm',
    code: 'PLAN_INVALID_TRANSITION',
    reason: '已写回不得退回「待确认」：重新写回只对「写回失败」这一态开放',
  },
  {
    from: 'written_back',
    to: 'written_back',
    code: 'PLAN_INVALID_TRANSITION',
    reason: '方案已处于「已写回」，无需重复推进',
  },
  {
    from: 'written_back',
    to: 'write_failed',
    code: 'PLAN_INVALID_TRANSITION',
    reason: '方案已写回，不存在待写回的失败',
  },
  {
    from: 'write_failed',
    to: 'draft',
    code: 'PLAN_INVALID_TRANSITION',
    reason: '不得回退到「草稿」：重试从「待确认」重新发起',
  },
  {
    from: 'write_failed',
    to: 'written_back',
    code: 'PLAN_INVALID_TRANSITION',
    reason: '不得从「写回失败」直接置「已写回」：必须先回到「待确认」，由写回客户端拿到真实回执再置位',
  },
  {
    from: 'write_failed',
    to: 'write_failed',
    code: 'PLAN_INVALID_TRANSITION',
    reason: '方案已处于「写回失败」，无需重复记录',
  },
  {
    from: 'cancelled',
    to: 'draft',
    code: 'PLAN_INVALID_TRANSITION',
    reason: '方案已作废，属终态，不可复活；要改方案请提交新版本',
  },
  {
    from: 'cancelled',
    to: 'pending_confirm',
    code: 'PLAN_INVALID_TRANSITION',
    reason: '方案已作废，属终态，不可复活；要改方案请提交新版本',
  },
  {
    from: 'cancelled',
    to: 'written_back',
    code: 'PLAN_INVALID_TRANSITION',
    reason: '方案已作废，属终态，不可复活',
  },
  {
    from: 'cancelled',
    to: 'write_failed',
    code: 'PLAN_INVALID_TRANSITION',
    reason: '方案已作废，属终态，不可复活',
  },
  {
    from: 'cancelled',
    to: 'cancelled',
    code: 'PLAN_INVALID_TRANSITION',
    reason: '方案已作废，属终态，不可重复作废',
  },
];

/** 方案状态机错误码。 */
export const PLAN_STATE_ERROR_CODES = [
  'PLAN_STATUS_UNKNOWN',
  'PLAN_INVALID_TRANSITION',
  'PLAN_TRANSITION_TRIGGER_INVALID',
  'PLAN_ROLE_NOT_ALLOWED',
  'PLAN_ACTOR_MISSING',
  'PLAN_RECEIPT_MISSING',
  'PLAN_RECEIPT_REJECTED',
  'PLAN_CONFIRMATION_MISSING',
  'PLAN_VERSION_INVALID',
  'PLAN_IDEMPOTENCY_KEY_MISMATCH',
  'PLAN_CASE_ID_MISSING',
] as const;

export type PlanStateErrorCode = (typeof PLAN_STATE_ERROR_CODES)[number];

/** 方案状态机错误：带错误码、原状态与目标状态，调用方直接回报给界面。 */
export class PlanStateError extends Error {
  readonly code: PlanStateErrorCode;
  readonly from: PlanStatus | null;
  readonly to: PlanStatus | null;

  constructor(code: PlanStateErrorCode, message: string, from: PlanStatus | null = null, to: PlanStatus | null = null) {
    super(message);
    this.name = 'PlanStateError';
    this.code = code;
    this.from = from;
    this.to = to;
  }
}

/** 推进上下文：谁、用什么事实、推到哪里。 */
export interface PlanTransitionContext {
  /** 触发条件。 */
  trigger: PlanTransitionTrigger;
  /** 推进者角色。 */
  role: PlanActorRole;
  /** 推进者标识（工号）。 */
  actor: string;
  /** 台次标识（幂等键的组成部分）。 */
  case_id: string;
  /** 方案版本号（幂等键的组成部分；正整数）。 */
  plan_version: number;
  /** 幂等键；缺省按 `plan/{case_id}/{plan_version}` 生成，给了必须与该形态一致。 */
  idempotency_key?: string | null;
  /** 写回回执（`written_back` / `write_failed` 必填）。 */
  receipt?: PlanWritebackReceipt | null;
  /** 术者确认人（写回成功时必填）。 */
  confirmed_by?: string | null;
  /** 术者确认时间。 */
  confirmed_at?: string | null;
  /** 发生时间（缺省取当前时间）。 */
  at?: string;
  /** 备注。 */
  note?: string;
  /** 写回尝试次数（队列口径；本模块只记录，不判上限——上限由队列任务控制）。 */
  attempt?: number;
  /**
   * 本次动作依据的序列引用（审计用）。
   *
   * 状态机本身不知道影像序列是谁——它只管状态能不能推进。
   * 「依据哪条序列」由**调用方**在提交推进时带进来，写进审计行，
   * 内审才能从一条状态迁移反查回影像那一层。
   */
  series_refs?: AuditSeriesRef[];
  /** 本次动作命中的条款依据（审计用；判定内核写好的指针原样带过来）。 */
  basis_refs?: AuditBasisRef[];
}

/** 一次成功迁移的结果（也是写审计的那一行）。 */
export interface PlanTransitionResult {
  from: PlanStatus;
  to: PlanStatus;
  from_label: string;
  to_label: string;
  trigger: PlanTransitionTrigger;
  trigger_label: string;
  role: PlanActorRole;
  role_label: string;
  actor: string;
  at: string;
  case_id: string;
  plan_version: number;
  idempotency_key: string;
  receipt: PlanWritebackReceipt | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  attempt: number | null;
  note: string;
  /** 命中的迁移规则（表里那一条，便于界面展示依据）。 */
  rule: PlanTransitionRule;
  /** 本次动作依据的序列引用（写进审计行；缺省为空数组）。 */
  series_refs: AuditSeriesRef[];
  /** 本次动作命中的条款依据（写进审计行；缺省为空数组）。 */
  basis_refs: AuditBasisRef[];
}

/** 判断一个值是否是已知方案状态。 */
export function isPlanStatus(value: unknown): value is PlanStatus {
  return typeof value === 'string' && (PLAN_STATUSES as readonly string[]).includes(value);
}

/** 查某条合法迁移规则。 */
export function findLegalPlanRule(from: PlanStatus, to: PlanStatus): PlanTransitionRule | undefined {
  return PLAN_TRANSITION_RULES.find((rule) => rule.from === from && rule.to === to);
}

/** 查某条非法迁移记录。 */
export function findIllegalPlanTransition(from: PlanStatus, to: PlanStatus): PlanIllegalTransition | undefined {
  return PLAN_ILLEGAL_TRANSITIONS.find((item) => item.from === from && item.to === to);
}

/** 从某状态出发可以推进到的目标状态（界面渲染按钮用）。 */
export function allowedPlanTargets(from: PlanStatus): PlanTransitionRule[] {
  return PLAN_TRANSITION_RULES.filter((rule) => rule.from === from);
}

/**
 * 幂等键的**唯一**形态：`plan/{case_id}/{plan_version}`。
 *
 * 键口径的真源在 `domain/idempotency.ts`（那里还有格式校验与解析），
 * 这里转出同一个函数，调用方不必记住键在哪一份文件里。
 */
export { buildPlanIdempotencyKey } from './idempotency.ts';

/**
 * 迁移表完整性自检：5 个状态共 25 种 from×to 组合，
 * 合法 8 条 + 非法 17 条必须**恰好覆盖全部 25 种**，且互不重叠。
 *
 * 少写一条 = 线上放行一次；写重一条 = 规则自相矛盾。
 */
export function assertPlanTransitionTableComplete(): {
  total: number;
  legal: number;
  illegal: number;
  complete: boolean;
  problems: string[];
} {
  const problems: string[] = [];
  const seen = new Map<string, string>();

  for (const rule of PLAN_TRANSITION_RULES) {
    const key = `${rule.from}->${rule.to}`;
    if (seen.has(key)) problems.push(`迁移 ${key} 在合法表与非法表里重复出现`);
    seen.set(key, 'legal');
  }
  for (const item of PLAN_ILLEGAL_TRANSITIONS) {
    const key = `${item.from}->${item.to}`;
    if (seen.has(key)) problems.push(`迁移 ${key} 在合法表与非法表里重复出现`);
    seen.set(key, 'illegal');
  }

  const expected = PLAN_STATUSES.length * PLAN_STATUSES.length;
  for (const from of PLAN_STATUSES) {
    for (const to of PLAN_STATUSES) {
      if (!seen.has(`${from}->${to}`)) {
        problems.push(`迁移 ${from}->${to} 在合法表与非法表里都没有登记`);
      }
    }
  }

  return {
    total: seen.size,
    legal: PLAN_TRANSITION_RULES.length,
    illegal: PLAN_ILLEGAL_TRANSITIONS.length,
    complete: problems.length === 0 && seen.size === expected,
    problems,
  };
}

/**
 * 推进方案状态。
 *
 * 判定顺序（顺序本身就是规则的一部分）：
 * 1. 原状态、目标状态是否是已知状态 → `PLAN_STATUS_UNKNOWN`；
 * 2. 台次标识与版本号是否齐备合法 → `PLAN_CASE_ID_MISSING` / `PLAN_VERSION_INVALID`；
 * 3. 迁移是否在合法表里 → 不在则按非法表给理由 → `PLAN_INVALID_TRANSITION`；
 * 4. 触发条件是否与该迁移一致 → `PLAN_TRANSITION_TRIGGER_INVALID`；
 * 5. 角色是否在允许名单里 → `PLAN_ROLE_NOT_ALLOWED`；
 * 6. 操作人是否为空 → `PLAN_ACTOR_MISSING`；
 * 7. 幂等键是否与 `plan/{case_id}/{plan_version}` 一致 → `PLAN_IDEMPOTENCY_KEY_MISMATCH`；
 * 8. 回执闸口 → 缺回执 `PLAN_RECEIPT_MISSING`；回执性质不对 `PLAN_RECEIPT_REJECTED`；
 * 9. 写回成功是否已由术者确认 → 未确认 `PLAN_CONFIRMATION_MISSING`。
 *
 * 任何一步不通过都**抛错**，绝不返回「迁了一半」的中间态。
 */
export function transitionPlan(
  current: PlanStatus,
  to: PlanStatus,
  context: PlanTransitionContext,
): PlanTransitionResult {
  if (!isPlanStatus(current)) {
    throw new PlanStateError(
      'PLAN_STATUS_UNKNOWN',
      `方案原状态「${String(current)}」不在已知状态清单（${PLAN_STATUSES.join(' / ')}）里`,
      null,
      to,
    );
  }
  if (!isPlanStatus(to)) {
    throw new PlanStateError(
      'PLAN_STATUS_UNKNOWN',
      `目标状态「${String(to)}」不在已知状态清单（${PLAN_STATUSES.join(' / ')}）里`,
      current,
      null,
    );
  }

  const caseId = (context.case_id ?? '').trim();
  if (caseId === '') {
    throw new PlanStateError(
      'PLAN_CASE_ID_MISSING',
      '推进方案状态必须带台次标识（case_id）：幂等键由台次与版本共同决定',
      current,
      to,
    );
  }
  const planVersion = context.plan_version;
  if (!Number.isInteger(planVersion) || planVersion <= 0) {
    throw new PlanStateError(
      'PLAN_VERSION_INVALID',
      `方案版本号必须是正整数，收到的是「${String(context.plan_version)}」`,
      current,
      to,
    );
  }

  const rule = findLegalPlanRule(current, to);
  if (!rule) {
    const illegal = findIllegalPlanTransition(current, to);
    const reason =
      illegal?.reason ??
      `方案不允许从「${PLAN_STATUS_LABELS[current]}」直接到「${PLAN_STATUS_LABELS[to]}」`;
    throw new PlanStateError(
      'PLAN_INVALID_TRANSITION',
      `${reason}（${current} → ${to}）`,
      current,
      to,
    );
  }

  if (context.trigger !== rule.trigger) {
    throw new PlanStateError(
      'PLAN_TRANSITION_TRIGGER_INVALID',
      `从「${PLAN_STATUS_LABELS[current]}」到「${PLAN_STATUS_LABELS[to]}」只能由「${PLAN_TRIGGER_LABELS[rule.trigger]}」触发，收到的是「${PLAN_TRIGGER_LABELS[context.trigger] ?? context.trigger}」`,
      current,
      to,
    );
  }

  if (!rule.roles.includes(context.role)) {
    throw new PlanStateError(
      'PLAN_ROLE_NOT_ALLOWED',
      `「${PLAN_ACTOR_ROLE_LABELS[context.role]}」无权把方案推进到「${PLAN_STATUS_LABELS[to]}」；该状态只允许：${rule.roles
        .map((role) => PLAN_ACTOR_ROLE_LABELS[role])
        .join('、')}`,
      current,
      to,
    );
  }

  const actor = (context.actor ?? '').trim();
  if (actor === '') {
    throw new PlanStateError(
      'PLAN_ACTOR_MISSING',
      '推进方案状态必须带操作人（工号）：状态历史要回答「谁在何时把它推到哪一步」',
      current,
      to,
    );
  }

  const expectedKey = buildPlanIdempotencyKey(caseId, planVersion);
  const givenKey = (context.idempotency_key ?? '').trim();
  if (givenKey !== '' && givenKey !== expectedKey) {
    throw new PlanStateError(
      'PLAN_IDEMPOTENCY_KEY_MISMATCH',
      `幂等键必须是「${expectedKey}」（由台次与版本共同决定），收到的是「${givenKey}」`,
      current,
      to,
    );
  }

  let receipt: PlanWritebackReceipt | null = null;
  const rawReceipt = context.receipt ?? null;
  if (rule.receipt_kind !== 'none') {
    if (!rawReceipt) {
      throw new PlanStateError(
        'PLAN_RECEIPT_MISSING',
        rule.receipt_kind === 'success'
          ? '方案置为「已写回」只能由写回客户端的真实回执驱动：未携带回执，不接受本地置位'
          : '记为「写回失败」必须带真实失败回执（响应码与回执码），不得凭空置位',
        current,
        to,
      );
    }
    const receiptCode = (rawReceipt.receipt_code ?? '').trim();
    if (receiptCode === '') {
      throw new PlanStateError(
        'PLAN_RECEIPT_MISSING',
        '回执必须带回执码（排台系统返回的受理凭据），空回执码不予受理',
        current,
        to,
      );
    }
    const receiptKey = (rawReceipt.idempotency_key ?? '').trim();
    if (receiptKey !== '' && receiptKey !== expectedKey) {
      throw new PlanStateError(
        'PLAN_IDEMPOTENCY_KEY_MISMATCH',
        `回执携带的幂等键必须是「${expectedKey}」，收到的是「${receiptKey}」`,
        current,
        to,
      );
    }
    const status = rawReceipt.http_status;
    if (rule.receipt_kind === 'success' && !isAcceptedWritebackStatus(status)) {
      throw new PlanStateError(
        'PLAN_RECEIPT_REJECTED',
        `回执响应码 ${String(status)} 不是 2xx 也不是 409，不得置为「已写回」：写回客户端拿到真实回执才算数`,
        current,
        to,
      );
    }
    if (rule.receipt_kind === 'failure' && isAcceptedWritebackStatus(status)) {
      throw new PlanStateError(
        'PLAN_RECEIPT_REJECTED',
        `回执响应码 ${String(status)} 显示写回成功，不得记为「写回失败」：失败回执与成功回执不可混用`,
        current,
        to,
      );
    }
    receipt = {
      receipt_code: receiptCode,
      http_status: status,
      received_at: rawReceipt.received_at ?? context.at ?? new Date().toISOString(),
      ...(rawReceipt.idempotency_key ? { idempotency_key: rawReceipt.idempotency_key } : {}),
      ...(rawReceipt.plan_version !== undefined ? { plan_version: rawReceipt.plan_version } : {}),
      ...(rawReceipt.error_code ? { error_code: rawReceipt.error_code } : {}),
    };
  }

  const confirmedBy = (context.confirmed_by ?? '').trim();
  if (rule.requires_confirmation && confirmedBy === '') {
    throw new PlanStateError(
      'PLAN_CONFIRMATION_MISSING',
      '方案尚未由术者确认，不得置为「已写回」：写回只发生在术者本人确认之后（确认人须为术者本人，由条款规则引擎校验）',
      current,
      to,
    );
  }

  const at = context.at ?? new Date().toISOString();
  return {
    from: current,
    to,
    from_label: PLAN_STATUS_LABELS[current],
    to_label: PLAN_STATUS_LABELS[to],
    trigger: rule.trigger,
    trigger_label: PLAN_TRIGGER_LABELS[rule.trigger],
    role: context.role,
    role_label: PLAN_ACTOR_ROLE_LABELS[context.role],
    actor,
    at,
    case_id: caseId,
    plan_version: planVersion,
    idempotency_key: expectedKey,
    receipt,
    confirmed_by: confirmedBy === '' ? null : confirmedBy,
    confirmed_at: context.confirmed_at ?? null,
    attempt: context.attempt ?? null,
    note: context.note ?? rule.description,
    rule,
    series_refs: context.series_refs ?? [],
    basis_refs: context.basis_refs ?? [],
  };
}

/**
 * 目标状态的默认推进角色（命令行与界面默认值用）。
 *
 * 写回相关的两个状态默认给 `system`——「已写回」与「写回失败」本来就只认写回客户端，
 * 人手动推进一律被角色闸口挡住。
 */
export function defaultPlanRoleFor(to: PlanStatus): PlanActorRole {
  switch (to) {
    case 'pending_confirm':
      return PLAN_ACTOR_ROLES.SURGEON;
    case 'written_back':
    case 'write_failed':
      return PLAN_ACTOR_ROLES.SYSTEM;
    case 'cancelled':
      return PLAN_ACTOR_ROLES.SURGEON;
    default:
      return PLAN_ACTOR_ROLES.SURGEON;
  }
}

/**
 * 迁移表的可读快照（命令行报告、接口载荷、文档共用）。
 *
 * 合法表与非法表都带进去——界面要能回答「现在能不能推进、为什么不能」，
 * 只给合法表就答不出来。
 */
export function describePlanTransitionTable(): {
  statuses: Array<{ status: PlanStatus; label: string }>;
  legal: Array<{
    from: PlanStatus;
    to: PlanStatus;
    trigger: PlanTransitionTrigger;
    trigger_label: string;
    roles: PlanActorRole[];
    role_labels: string[];
    receipt_kind: PlanReceiptKind;
    requires_confirmation: boolean;
    description: string;
  }>;
  illegal: Array<{
    from: PlanStatus;
    to: PlanStatus;
    code: string;
    reason: string;
  }>;
} {
  return {
    statuses: PLAN_STATUSES.map((status) => ({ status, label: PLAN_STATUS_LABELS[status] })),
    legal: PLAN_TRANSITION_RULES.map((rule) => ({
      from: rule.from,
      to: rule.to,
      trigger: rule.trigger,
      trigger_label: PLAN_TRIGGER_LABELS[rule.trigger],
      roles: [...rule.roles],
      role_labels: rule.roles.map((role) => PLAN_ACTOR_ROLE_LABELS[role]),
      receipt_kind: rule.receipt_kind,
      requires_confirmation: rule.requires_confirmation,
      description: rule.description,
    })),
    illegal: PLAN_ILLEGAL_TRANSITIONS.map((item) => ({
      from: item.from,
      to: item.to,
      code: item.code,
      reason: item.reason,
    })),
  };
}
