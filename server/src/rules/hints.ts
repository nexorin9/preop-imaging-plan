/**
 * 条款算子第二组：R2 / R4 / R6 / R8 —— **比对式提示**（本组一条都不阻断）。
 *
 * 与 `rules/engine.ts`（硬拒判组 R1 / R3 / R5 / R7 / R9）的分工：
 *
 * | | 硬拒判组（engine.ts） | 提示组（本模块） |
 * |---|---|---|
 * | 生效时机 | 写回排台业务系统**之前** | 全程（方案确认、导出、界面徽标） |
 * | 命中后果 | 不发出请求，方案不挂回台次 | 产出一条提示，**流程照走** |
 * | 界面底色 | 红底 | 黄底 |
 * | 典型规则 | 条目没绑序列、确认人不是术者 | 结论还没记入病历、医嘱先开了、签名字段位缺了 |
 *
 * 为什么这四条**不能**做成硬拒判：
 * - **R2 术前讨论结论记入病历**：结论回写失败是**网络与院内系统的问题**，
 *   不是术者做错了什么。拿它挡住方案确认，只会让术者在开台前被一条他改不了的
 *   提示卡住。正确的做法是：结论进待写队列、界面标「待写」，
 *   术者照常确认方案、台次照常开。
 * - **R4 术前讨论完成后方可开具手术医嘱**：这是**次序比对**，是给术者与护士
 *   提个醒（医嘱已经开了，方案还没确认），不是拦住谁。真要拦，就该拦医嘱，
 *   不该拦一份影像测量方案。
 * - **R6 手术安全核查表纳入病历**：导出时缺签名字段位应当**提示补齐**，
 *   而不是把一份已经量好的方案卡扣住不让导出。
 * - **R8 手术分级授权口径**：目录没配的时候说人家不合规，是拿自己的配置缺失
 *   去当别人的过错——这条明确降级为**不提示也不报错**。
 *
 * 四条纪律：
 *
 * 1. **提示是数据，不是异常**：本模块是**纯函数**，不抛异常、不改任何状态、
 *    不发任何请求。提示条目挂在返回结构里，由调用方决定显示在哪儿。
 * 2. **提示不阻断**：命中提示时 `evaluatePromptRules()` 仍然把全部四条结论
 *    逐条返回，通过的、通过的、提示的、不适用的一条不少——界面要能画成
 *    「红底拒判 / 黄底提示 / 灰底不适用」三种底色。
 * 3. **提示正文写条款原文**：每条提示都带 `clause_text`（逐字原文）与
 *    `basis`（依据指针），界面不必再回查一遍语料就能把依据摆在提示里。
 * 4. **判不了就说不适用**：`not_applicable` 是**结论**不是失败。
 *    目录没配、医嘱状态取不到、字段位没给——都归到这一档，不提示也不报错。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/services/index.ts`
 * 注册的 `MeasurementService`）**没有条款层**，它管的是测量记录的增删改与
 * 像素取回。本模块与 `rules/engine.ts` 一起构成源产品**没有**的那一层：
 * **院内业务状态变更前的条款闸口与次序提示**（见 spec.md §11「开源对照」）。
 *
 * 口径真源：
 * - 依据表：`rules/basis.ts`（转发 `domain/ruleBasis.ts`，与 `tests/gold/` 逐字对过拍）；
 * - 签字位清单：`domain/planCard.ts` 的 `PLAN_CARD_SIGNATURE_ROLES`；
 * - 队列状态文案：`store/writebackQueue.ts` 的 `WRITEBACK_QUEUE_STATE_LABELS`。
 */

import { ruleBasis } from '../domain/ruleBasis.ts';
import type { BasisPointer } from '../domain/types.ts';
import type { RuleEvaluation, RuleFinding } from './engine.ts';

/* ------------------------------------------------------------------ *
 * 规则清单
 * ------------------------------------------------------------------ */

/** 提示组规则号（顺序即判定顺序，也是界面呈现顺序）。 */
export const PROMPT_RULE_IDS = ['R2', 'R4', 'R6', 'R8'] as const;

export type PromptRuleId = (typeof PROMPT_RULE_IDS)[number];

/** 提示组逐条的口径说明（README / 报告 / 界面提示共用同一份说法）。 */
export const PROMPT_RULE_NOTES: Record<PromptRuleId, string> = {
  R2: '术前讨论结论须记入病历——回写成功且落本地台账才算记入，失败进待写队列但不阻断确认',
  R4: '术前讨论完成后方可开具手术医嘱——医嘱已开而方案未确认时给比对式提示',
  R6: '手术安全核查表须纳入病历——方案卡导出须带术者、器械、巡回三方签名字段位',
  R8: '手术分级授权口径——台次级别与院内授权目录比对；目录未配置则不提示、不报错',
};

/** 提示组的呈现色调（界面据此渲染：红底拒判 / 黄底提示 / 绿底通过 / 灰底不适用）。 */
export type RuleTone = 'reject' | 'prompt' | 'ok' | 'muted';

/** 提示组判定结论。 */
export type PromptVerdict = 'satisfied' | 'prompted' | 'not_applicable';

/* ------------------------------------------------------------------ *
 * 输入视图（判定输入全是**只读视图**，本模块不碰数据库也不碰网络）
 * ------------------------------------------------------------------ */

/** 待写队列状态（与 `store/writebackQueue.ts` 的队列状态同名同值）。 */
export type PendingQueueState = 'pending' | 'retrying' | 'succeeded' | 'dead';

/** 待写队列状态中文标签。 */
export const PENDING_QUEUE_STATE_LABELS: Record<PendingQueueState, string> = {
  pending: '待投递',
  retrying: '投递中',
  succeeded: '已送达',
  dead: '进死信待人工处理',
};

/**
 * R2 视图：术前讨论结论回写的当前状态。
 *
 * 四个字段就能把 R2 判完：
 * - `attempted`：本次有没有发起过回写（没发起 = 不适用）；
 * - `succeeded`：回写是否成功（2xx 或 409 幂等冲突都算已送达）；
 * - `consult_note_id`：回执里的病历号（**回执没带它就不算记入**）；
 * - `recorded`：本地台账里是否真的落了这一条。
 */
export interface ConsultNoteStateView {
  attempted: boolean;
  succeeded?: boolean | null;
  consult_note_id?: string | null;
  recorded?: boolean | null;
  /** 待写队列里本键的队列状态（null = 没进队列）。 */
  queue_state?: PendingQueueState | null;
  /** 待写队列行的键（给操作人看是哪一条待写）。 */
  queue_key?: string | null;
}

/** R4 视图：手术医嘱与方案确认状态（**状态比对**）。 */
export interface SurgeryOrderStateView {
  /** 手术医嘱是否已开；null = 取不到（不提示，也不报错）。 */
  surgery_order_issued?: boolean | null;
  /** 方案是否已由术者本人确认。 */
  plan_confirmed?: boolean | null;
}

/** R6 视图：方案卡上已存在的签名字段位。 */
export interface SignatureSlotsView {
  /** 已存在的签字位角色号。 */
  roles: string[];
}

/** R8 视图：院内手术授权目录。 */
export interface AuthorizationCatalogView {
  /** 目录是否已配置。 */
  configured: boolean;
  /** 授权目录：手术级别 → 授权口径说明。 */
  levels?: Record<string, string> | null;
}

/** 判定输入。 */
export interface PromptEvaluationInput {
  /** R2：术前讨论结论回写状态。 */
  consult_note?: ConsultNoteStateView | null;
  /** R4：手术医嘱与方案确认状态。 */
  surgery_order?: SurgeryOrderStateView | null;
  /** R6：方案卡签名字段位。 */
  signatures?: SignatureSlotsView | null;
  /** R8：院内手术授权目录。 */
  authorization_catalog?: AuthorizationCatalogView | null;
  /** 台次手术级别（R8 比对用）。 */
  operation_level?: string | null;
}

/* ------------------------------------------------------------------ *
 * 输出
 * ------------------------------------------------------------------ */

/** 一条提示结论。 */
export interface PromptFinding {
  /** 规则号。 */
  rule_id: PromptRuleId;
  /** 规则标题。 */
  title: string;
  /** 判定：通过 / 提示 / 不适用。 */
  verdict: PromptVerdict;
  /** 呈现色调（红底拒判 / 黄底提示 / 绿底通过 / 灰底不适用）。 */
  tone: RuleTone;
  /** 这一条为什么这么判（中文，写清事实与缺什么）。 */
  detail: string;
  /** 条款原文（逐字；界面直接把这段摆进提示里）。 */
  clause_text: string;
  /** 依据指针（文件 + 文号 + 条款）。 */
  basis: BasisPointer[];
  /** 缺什么 / 待办什么（字段位校验与待写状态用）。 */
  missing_fields: string[];
  /** 建议动作。 */
  action: string;
  /** 附加状态：R2 的「待写」等。 */
  state: string | null;
  /** 待写队列状态（仅 R2）。 */
  queue_state: PendingQueueState | null;
}

/** 提示组判定结果。 */
export interface PromptEvaluation {
  /** 四条全有结论，一条不少。 */
  findings: PromptFinding[];
  /** 命中的提示（黄底）。 */
  prompted: PromptFinding[];
  /** 通过的（绿底）。 */
  satisfied: PromptFinding[];
  /** 不适用的（灰底）。 */
  not_applicable: PromptFinding[];
  /** 一句话结论（中文）。 */
  message: string;
  /** 建议动作。 */
  action: string;
}

/* ------------------------------------------------------------------ *
 * 算子
 * ------------------------------------------------------------------ */

/** 三方签名字段位的固定清单（术者 / 器械护士 / 巡回护士）。 */
export const REQUIRED_SIGNATURE_ROLES = [
  { role: 'surgeon', label: '术者' },
  { role: 'scrub_nurse', label: '器械护士' },
  { role: 'circulating_nurse', label: '巡回护士' },
] as const;

function finding(
  ruleId: PromptRuleId,
  verdict: PromptVerdict,
  detail: string,
  extra: {
    missing_fields?: string[];
    action?: string;
    state?: string | null;
    queue_state?: PendingQueueState | null;
  } = {},
): PromptFinding {
  const rule = ruleBasis(ruleId);
  const tone: RuleTone =
    verdict === 'prompted' ? 'prompt' : verdict === 'satisfied' ? 'ok' : 'muted';
  return {
    rule_id: ruleId,
    title: rule.title,
    verdict,
    tone,
    detail,
    clause_text: rule.basis.map((pointer) => pointer.basis_text).join(' '),
    basis: rule.basis,
    missing_fields: extra.missing_fields ?? [],
    action:
      extra.action ??
      (verdict === 'prompted'
        ? '按提示补齐后重新核对；提示不阻断方案确认、排台与开台。'
        : '无需处理。'),
    state: extra.state ?? null,
    queue_state: extra.queue_state ?? null,
  };
}

/**
 * R2：术前讨论结论回写契约校验。
 *
 * 判定口径（spec.md §5 规则表）：`POST /api/v1/consult-notes` 成功后
 * `consult_note_id` 非空**且**落本地台账；失败 → 待写队列。
 *
 * 三个「不算记入」的情形都写清缺什么：
 * - 回执没带 `consult_note_id` → **契约不成立**（回执缺凭据）；
 * - 回执带了但本地台账查不到 → **台账未落库**（等于没记入）；
 * - 回写失败 → **待写**（结论还在排队，不阻断确认）。
 */
function checkR2(view: ConsultNoteStateView | null | undefined): PromptFinding {
  if (!view || !view.attempted) {
    return finding(
      'R2',
      'not_applicable',
      '本次未发起术前讨论结论回写：R2 只在回写动作发生之后才有得判，不适用不等于不记入',
      { action: '如需把术前讨论结论记入病历，先发起一次结论回写。' },
    );
  }

  if (view.succeeded === true) {
    const noteId = (view.consult_note_id ?? '').trim();
    if (noteId === '') {
      return finding('R2', 'prompted', '术前讨论结论回写返回成功，但回执里没有 consult_note_id：回执缺凭据就不能算已记入病历', {
        missing_fields: ['consult_note_id'],
        action: '请院内接口补回 consult_note_id 后重放本次回写；在此之前结论按待写处理。',
        state: 'contract_violation',
      });
    }
    if (view.recorded !== true) {
      return finding(
        'R2',
        'prompted',
        `术前讨论结论已回写成功（consult_note_id=${noteId}），但本地台账里查不到这一条：台账未落库就等于没记入`,
        {
          missing_fields: ['consult_notes.ledger'],
          action: '把本次回执补记进本地台账；补记前结论按待写处理。',
          state: 'not_recorded',
        },
      );
    }
    return finding(
      'R2',
      'satisfied',
      `术前讨论结论已回写并落本地台账（consult_note_id=${noteId}）`,
    );
  }

  // 回写失败：结论进待写队列，**不阻断方案确认**。
  const queueState = view.queue_state ?? null;
  const queueLabel = queueState ? PENDING_QUEUE_STATE_LABELS[queueState] : null;
  const queueKey = (view.queue_key ?? '').trim();
  if (queueState === null) {
    return finding(
      'R2',
      'prompted',
      '术前讨论结论回写未成功，且没有进待写队列：结论仍在待写状态，方案确认不受阻断',
      {
        missing_fields: ['consult_note_queue'],
        action: '把结论放进待写队列后重投；结论待写期间术者照常确认方案。',
        state: 'pending_write',
      },
    );
  }
  return finding(
    'R2',
    'prompted',
    `术前讨论结论回写未成功，已进待写队列（${queueLabel}${queueKey ? ` · ${queueKey}` : ''}）：结论待写，方案确认不受阻断`,
    {
      missing_fields: ['consult_note_queue'],
      action:
        queueState === 'dead'
          ? '该条已进死信：请人工核对院内接口后重投；不阻断方案确认。'
          : '由待写队列按退避重投；结论送达后本条自动转为通过；期间不阻断方案确认。',
      state: 'pending_write',
      queue_state: queueState,
    },
  );
}

/**
 * R4：术前讨论完成后方可开具手术医嘱（**状态比对式提示**）。
 *
 * 命中条件：手术医嘱已开 ∧ 方案未确认。
 * 取不到医嘱状态时归「不适用」——数据源没就绪不是谁不合规。
 */
function checkR4(view: SurgeryOrderStateView | null | undefined): PromptFinding {
  if (!view) {
    return finding(
      'R4',
      'not_applicable',
      '未取到手术医嘱与方案确认状态：本次不提示，也不报错',
    );
  }
  const issued = view.surgery_order_issued;
  const confirmed = view.plan_confirmed === true;

  if (issued === true && !confirmed) {
    return finding(
      'R4',
      'prompted',
      '手术医嘱已开，但本台次方案还没有术者本人确认：条款要求术前讨论完成后方可开具手术医嘱，本条只作提示，不阻断排台与开台',
      {
        missing_fields: ['plan.confirmed_by'],
        action: '请术者确认本版方案后重新核对；未确认不影响开台，但术前讨论底稿上会留一条提示。',
        state: 'order_before_confirm',
      },
    );
  }
  if (issued === true && confirmed) {
    return finding('R4', 'satisfied', '手术医嘱已开，且本版方案已由术者本人确认：次序符合要求');
  }
  if (issued === false) {
    return finding('R4', 'satisfied', '手术医嘱尚未开具：次序符合要求');
  }
  return finding(
    'R4',
    'not_applicable',
    '取不到手术医嘱状态（数据源未就绪）：本次不提示，也不报错',
  );
}

/**
 * R6：手术安全核查表须纳入病历（**字段位校验**）。
 *
 * 方案卡导出须带术者、器械、巡回三方签名字段位；缺位给导出提示。
 */
function checkR6(view: SignatureSlotsView | null | undefined): PromptFinding {
  if (!view) {
    return finding(
      'R6',
      'not_applicable',
      '未提供方案卡的签名字段位：本次不提示，也不报错',
    );
  }
  const present = new Set(view.roles.map((role) => role.trim()).filter((role) => role !== ''));
  const missing = REQUIRED_SIGNATURE_ROLES.filter((item) => !present.has(item.role));
  if (missing.length === 0) {
    return finding(
      'R6',
      'satisfied',
      '方案卡导出已带术者、器械护士、巡回护士三方签名字段位：手术安全核查表随方案卡一起纳入病历',
    );
  }
  const missingLabels = missing.map((item) => item.label).join('、');
  return finding(
    'R6',
    'prompted',
    `方案卡导出缺${missingLabels}签名字段位：手术安全核查表须随方案卡一起纳入病历，缺位只作导出提示，不阻断导出`,
    {
      missing_fields: missing.map((item) => `signature_slots.${item.role}`),
      action: `补齐${missingLabels}签名字段位后再导出（签字位可先留空，导出后手签亦可）。`,
      state: 'missing_signature_slots',
    },
  );
}

/**
 * 手术级别的序数（一级 = 1 … 四级 = 4）。
 *
 * 支持三种写法：`三级` / `III` / `3`（可带「级」后缀）。
 * 取不到序数时返回 null——**取不到就不比**，不猜级别。
 */
export function operationLevelOrdinal(level: string | null | undefined): number | null {
  const text = (level ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (text === '') return null;
  const chinese: Record<string, number> = { 一级: 1, 二级: 2, 三级: 3, 四级: 4 };
  if (chinese[text] !== undefined) return chinese[text];
  const roman: Record<string, number> = { I: 1, II: 2, III: 3, IV: 4 };
  if (roman[text] !== undefined) return roman[text];
  const stripped = text.replace(/级$/, '');
  if (chinese[stripped] !== undefined) return chinese[stripped];
  if (roman[stripped] !== undefined) return roman[stripped];
  if (/^[1-4]$/.test(stripped)) return Number(stripped);
  return null;
}

/**
 * R8：手术分级授权口径（**与院内授权目录比对**）。
 *
 * 目录未配置（或配了但是空的）→ **不提示、不报错**：
 * 拿自己的配置缺失去说科室不合规，是这条最容易被做坏的地方。
 *
 * 目录已配置时按**授权范围**判，不按「目录里有没有这个字面」判：
 * 手术分级授权是**向上包含**的——院内在目录里登记了四级授权，
 * 三级、二级的手术就已经在授权管理范围内了。
 * 只有当台次级别**高于**目录登记的最高级别时，才说明目录在这一级上有缺口，
 * 这时才提示。反过来把「目录没登记二级」说成不合规，
 * 会让院里每一台常规二级手术都挂一条黄底——那是噪声，不是提醒。
 */
function checkR8(
  view: AuthorizationCatalogView | null | undefined,
  operationLevel: string | null | undefined,
): PromptFinding {
  const configured = view?.configured === true;
  const levels = view?.levels ?? null;
  const levelCount = levels ? Object.keys(levels).length : 0;
  if (!configured || levels === null || levelCount === 0) {
    return finding(
      'R8',
      'not_applicable',
      '未配置院内手术授权目录：目录没配就说成不合规是不成立的，本次不提示，也不报错',
      { action: '可在信息科配置院内手术授权目录后启用本条比对。' },
    );
  }
  const level = (operationLevel ?? '').trim();
  if (level === '') {
    return finding(
      'R8',
      'not_applicable',
      '台次没有手术级别字段：无从比对，本次不提示，也不报错',
    );
  }
  if (Object.prototype.hasOwnProperty.call(levels, level)) {
    return finding(
      'R8',
      'satisfied',
      `台次手术级别「${level}」在院内授权目录内（${levels[level] ?? '已登记'}）`,
    );
  }

  // 授权向上包含：台次级别不高于目录登记的最高级别 → 已在授权管理范围内。
  const levelOrdinal = operationLevelOrdinal(level);
  const catalogOrdinals = Object.keys(levels)
    .map((item) => operationLevelOrdinal(item))
    .filter((item): item is number => item !== null);
  if (levelOrdinal !== null && catalogOrdinals.length > 0) {
    const maxOrdinal = Math.max(...catalogOrdinals);
    if (levelOrdinal <= maxOrdinal) {
      return finding(
        'R8',
        'satisfied',
        `台次手术级别「${level}」在院内授权目录的授权范围内（目录最高登记级别为第 ${maxOrdinal} 级；手术分级授权向上包含，上一级授权即含下级）`,
      );
    }
  }

  return finding(
    'R8',
    'prompted',
    `台次手术级别「${level}」不在院内授权目录内（目录登记：${Object.keys(levels).join('、')}）：本条只作提示，不阻断排台`,
    {
      missing_fields: ['authorization_catalog'],
      action: '请科室核对本台次级别与授权目录登记；如确属授权范围变更，请更新目录。',
      state: 'level_not_in_catalog',
    },
  );
}

/* ------------------------------------------------------------------ *
 * 判定入口
 * ------------------------------------------------------------------ */

/**
 * 按提示组逐条判定。
 *
 * **四条一条不少**：R2 / R4 / R6 / R8 各给一条结论（通过 / 提示 / 不适用）。
 * 本函数**不抛异常、不改任何状态、不发任何请求**——它只读视图、只产出结论。
 */
export function evaluatePromptRules(input: PromptEvaluationInput): PromptEvaluation {
  const findings: PromptFinding[] = [
    checkR2(input.consult_note),
    checkR4(input.surgery_order),
    checkR6(input.signatures),
    checkR8(input.authorization_catalog, input.operation_level),
  ];

  const prompted = findings.filter((item) => item.verdict === 'prompted');
  const satisfied = findings.filter((item) => item.verdict === 'satisfied');
  const notApplicable = findings.filter((item) => item.verdict === 'not_applicable');

  const message =
    prompted.length === 0
      ? `提示组四条无待办（${PROMPT_RULE_IDS.map((id) => PROMPT_RULE_NOTES[id]).join(' · ')}）`
      : `有 ${prompted.length} 条提示待看：${prompted.map((item) => item.rule_id).join('、')}——提示不阻断方案确认、排台与开台`;

  const action =
    prompted.length === 0
      ? '无需处理。'
      : '按逐条提示补齐后再核对一次；这些提示不拦方案确认，也不拦排台与开台。';

  return {
    findings,
    prompted,
    satisfied,
    not_applicable: notApplicable,
    message,
    action,
  };
}

/* ------------------------------------------------------------------ *
 * 提示分流器（界面据此区别渲染）
 * ------------------------------------------------------------------ */

/** 一条可渲染的结论（硬拒判与提示共用同一形状，只是底色不同）。 */
export interface RulePresentation {
  rule_id: string;
  title: string;
  verdict: string;
  /** 呈现色调：红底拒判 / 黄底提示 / 绿底通过 / 灰底不适用。 */
  tone: RuleTone;
  detail: string;
  /** 依据指针（一行一条）。 */
  basis: string[];
  /** 条款原文（逐字）。 */
  clause_text: string;
  action: string;
  missing_fields: string[];
  /** 附加状态（R2 待写等）。 */
  state: string | null;
}

/** 分流结果：红底 / 黄底 / 绿底 / 灰底各归一档，界面逐档渲染。 */
export interface RuleDispatch {
  /** 红底：硬拒判（挡写回，不挡现场）。 */
  rejections: RulePresentation[];
  /** 黄底：提示（本组四条 + 任何命中提示的结论）。 */
  prompts: RulePresentation[];
  /** 绿底：通过。 */
  passed: RulePresentation[];
  /** 灰底：不适用（判不了，不提示也不报错）。 */
  muted: RulePresentation[];
  /** 全部条目（顺序：拒判 → 提示 → 通过 → 不适用）。 */
  presentation: RulePresentation[];
  /** 整体色调：有拒判则红，否则有提示则黄，否则绿。 */
  tone: RuleTone;
  /** 一句话结论。 */
  message: string;
}

function fromHardFinding(finding: RuleFinding): RulePresentation {
  return {
    rule_id: finding.rule_id,
    title: finding.title,
    verdict: finding.verdict,
    tone: finding.verdict === 'rejected' ? 'reject' : 'ok',
    detail: finding.detail,
    basis: finding.basis.map((pointer) => pointer.pointer),
    clause_text: finding.basis.map((pointer) => pointer.basis_text).join(' '),
    action: finding.verdict === 'rejected' ? '按上面写清缺什么补齐后再提交。' : '无需处理。',
    missing_fields: finding.missing_fields,
    state: finding.verdict === 'rejected' ? finding.error_code : null,
  };
}

function fromPromptFinding(finding: PromptFinding): RulePresentation {
  return {
    rule_id: finding.rule_id,
    title: finding.title,
    verdict: finding.verdict,
    tone: finding.tone,
    detail: finding.detail,
    basis: finding.basis.map((pointer) => pointer.pointer),
    clause_text: finding.clause_text,
    action: finding.action,
    missing_fields: finding.missing_fields,
    state: finding.state,
  };
}

/**
 * 提示分流器：**把硬拒判与提示分开呈现**。
 *
 * 界面据此区别渲染——红底是「不写回」，黄底是「提醒你一下」，
 * 两者混在一起渲染，术者会以为黄底也拦住了流程。
 *
 * 两个入参都可以是 null：只跑提示组、或只跑硬拒判组，都成立。
 */
export function dispatchRuleFindings(
  hard: RuleEvaluation | null,
  prompts: PromptEvaluation | null,
): RuleDispatch {
  const items: RulePresentation[] = [
    ...(hard ? hard.findings.map(fromHardFinding) : []),
    ...(prompts ? prompts.findings.map(fromPromptFinding) : []),
  ];

  const rejections = items.filter((item) => item.tone === 'reject');
  const promptItems = items.filter((item) => item.tone === 'prompt');
  const passed = items.filter((item) => item.tone === 'ok');
  const muted = items.filter((item) => item.tone === 'muted');

  const tone: RuleTone =
    rejections.length > 0 ? 'reject' : promptItems.length > 0 ? 'prompt' : 'ok';

  const message =
    rejections.length > 0
      ? `有 ${rejections.length} 条硬拒判（${rejections.map((item) => item.rule_id).join('、')}）：本次不写回排台，现场照常`
      : promptItems.length > 0
        ? `无硬拒判，有 ${promptItems.length} 条提示（${promptItems.map((item) => item.rule_id).join('、')}）：不阻断流程`
        : '无硬拒判、无提示。';

  return {
    rejections,
    prompts: promptItems,
    passed,
    muted,
    presentation: [...rejections, ...promptItems, ...passed, ...muted],
    tone,
    message,
  };
}
