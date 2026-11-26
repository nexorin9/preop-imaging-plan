/**
 * 模板匹配结果对象：命中 / 未配置 / 不匹配 三态。
 *
 * 源产品对应实现：
 * - `github_ref/viewers/platform/ui-next/src/components/StudyList/components/WorkflowsProvider.tsx`
 *   `isApplicableToStudy` 返回的是**三态**语义：
 *   `valid === true` 适用；`null` 表示隐藏（不适用，不进清单）；
 *   `false` 表示可见但禁用（看得见，但不能直接用）。
 *   `getWorkflowsForStudy` 只留适用者，`getDefaultWorkflowForStudy` 在适用者里挑默认。
 * - `github_ref/viewers/platform/ui-next/src/components/StudyList/hooks/useDefaultWorkflow.ts`
 *   默认工作流的本地持久化。
 *
 * 本产品把「适用 / 隐藏 / 可见但禁用」翻成院内口径：
 * - **命中**：部位与手术级别都命中 → 用该科室入路模板；
 * - **未配置**：一个模板都没配 → 界面**不展示**模板选择（隐藏），
 *   但量测照常可用（只是排版退到单视口）；
 * - **不匹配**：配了模板但部位 / 级别没对上 → 展示降级排版 + 写清原因与建议动作
 *   （对应源产品的「可见但禁用」：看得见降级提示，工具不静默禁用）。
 *
 * 三态之外还留 `detail_state`（`body_part_mismatch` / `level_mismatch` 等细化状态），
 * 供审计与排障追因；界面只认三态。
 *
 * 纪律：**不匹配不等于不能量**。降级只标注原因，不静默禁用工具——
 * 这是本产品与「模板没配就摆摆手」的做法最大的区别。
 */

import { resolveTemplate } from './protocol.ts';
import type { Protocol, TemplateMatchState, TemplateResolution } from './protocol.ts';

/** 模板匹配三态。 */
export type TemplateMatchOutcome =
  /** 命中入路模板。 */
  | 'matched'
  /** 一个模板都没配置（属信息科配置问题，不是台次问题）。 */
  | 'not_configured'
  /** 配了模板但部位 / 手术级别没对上。 */
  | 'mismatch';

/** 三态的中文标签。 */
export const TEMPLATE_MATCH_LABELS: Record<TemplateMatchOutcome, string> = {
  matched: '命中',
  not_configured: '未配置',
  mismatch: '不匹配',
};

/** 模板匹配结果（界面与审计都读这一个结构）。 */
export interface TemplateMatchResult {
  /** 三态取值。 */
  outcome: TemplateMatchOutcome;
  /** 三态中文标签。 */
  outcome_label: string;
  /** 细化状态（追因用）。 */
  detail_state: TemplateMatchState;
  /** 是否命中。 */
  matched: boolean;
  /** 是否走了降级。 */
  degraded: boolean;
  /** 界面是否展示模板选择清单：未配置时隐藏（给不出可选模板就别给清单）。 */
  template_picker_visible: boolean;
  /** 是否仍允许量测——三态都为 true，不匹配只标注降级原因，不静默禁用工具。 */
  measurement_allowed: boolean;
  /** 量测许可的说明（写给术者的一句话）。 */
  measurement_note: string;
  /** 中文说明（写进界面与审计）。 */
  message: string;
  /** 建议动作（写给科室看的下一步）。 */
  suggested_action: string;
  /** 降级与例外说明。 */
  notes: string[];
  /** 采用的模板 id（降级时是降级模板 id）。 */
  protocol_id: string;
  /** 采用的模板中文名。 */
  protocol_name: string;
  /** 参与匹配的部位口径（归一后）。 */
  normalized_body_part: string;
  /** 采用的模板对象。 */
  protocol: Protocol;
  /** 解析明细（保留 resolveTemplate 的完整结果，便于审计与排障）。 */
  resolution: TemplateResolution;
}

/** 匹配结果的口径选项。 */
export interface MatchTemplateOptions {
  /** 模板注册表；缺省用内置模板。 */
  protocols?: Protocol[];
  /** 科室编码；与模板的 deptCode 比对（`*` 通配）。 */
  deptCode?: string;
}

function outcomeOf(state: TemplateMatchState): TemplateMatchOutcome {
  if (state === 'matched') {
    return 'matched';
  }
  if (state === 'not_configured') {
    return 'not_configured';
  }
  return 'mismatch';
}

/**
 * 按部位编码与手术级别匹配科室入路模板，产出三态结果对象。
 *
 * 与 `resolveTemplate` 的关系：`resolveTemplate` 是解析层（四态 + 降级模板），
 * 本函数是**面向界面与审计的结果层**（三态 + 中文说明 + 建议动作 + 量测许可）。
 */
export function matchTemplate(
  bodyPart: string | undefined,
  operationLevel?: string,
  options: MatchTemplateOptions = {},
): TemplateMatchResult {
  const resolution = resolveTemplate(bodyPart, operationLevel, options);
  const outcome = outcomeOf(resolution.state);

  let measurementNote: string;
  let pickerVisible: boolean;

  if (outcome === 'matched') {
    pickerVisible = true;
    measurementNote = `已按科室入路模板「${resolution.protocol.name}」排版，量测按本步开放的工具进行`;
  } else if (outcome === 'not_configured') {
    pickerVisible = false;
    measurementNote = '未配置入路模板，已按单视口默认排版；量测照常可用，请信息科配置科室入路模板';
  } else {
    pickerVisible = true;
    measurementNote =
      '未匹配到入路模板，已按单视口默认排版；量测照常可用，请在排台中补充部位编码或联系信息科配置该部位模板';
  }

  return {
    outcome,
    outcome_label: TEMPLATE_MATCH_LABELS[outcome],
    detail_state: resolution.state,
    matched: resolution.matched,
    degraded: resolution.degraded,
    template_picker_visible: pickerVisible,
    measurement_allowed: true,
    measurement_note: measurementNote,
    message: resolution.message,
    suggested_action: resolution.suggestedAction,
    notes: resolution.notes,
    protocol_id: resolution.protocol.protocolId,
    protocol_name: resolution.protocol.name,
    normalized_body_part: resolution.normalizedBodyPart,
    protocol: resolution.protocol,
    resolution,
  };
}

/** 匹配结果的一行中文小结（终端输出与界面副标题共用）。 */
export function describeMatch(result: TemplateMatchResult): string {
  return `[${result.outcome_label}] ${result.message}`;
}

/** 匹配结果的纯数据视图（落报告与接口载荷用，不带模板对象）。 */
export interface TemplateMatchSummary {
  outcome: TemplateMatchOutcome;
  outcome_label: string;
  detail_state: TemplateMatchState;
  matched: boolean;
  degraded: boolean;
  template_picker_visible: boolean;
  measurement_allowed: boolean;
  measurement_note: string;
  message: string;
  suggested_action: string;
  notes: string[];
  protocol_id: string;
  protocol_name: string;
  normalized_body_part: string;
}

/** 把匹配结果转成可落盘的纯数据视图。 */
export function matchSummary(result: TemplateMatchResult): TemplateMatchSummary {
  return {
    outcome: result.outcome,
    outcome_label: result.outcome_label,
    detail_state: result.detail_state,
    matched: result.matched,
    degraded: result.degraded,
    template_picker_visible: result.template_picker_visible,
    measurement_allowed: result.measurement_allowed,
    measurement_note: result.measurement_note,
    message: result.message,
    suggested_action: result.suggested_action,
    notes: result.notes,
    protocol_id: result.protocol_id,
    protocol_name: result.protocol_name,
    normalized_body_part: result.normalized_body_part,
  };
}
