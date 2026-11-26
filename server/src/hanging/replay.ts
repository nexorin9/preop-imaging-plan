/**
 * 三步引导回放：切换步骤时保留既有测量，并按步骤标注三类来源。
 *
 * 源产品对应实现：
 * - `github_ref/viewers/modes/preclinical-4d/src/initWorkflowSteps.ts`
 *   `workflowStepsService.addWorkflowSteps(workflowSettings.steps)` +
 *   `setActiveWorkflowStep(workflowSettings.steps[0].id)`；
 * - `github_ref/viewers/platform/core/src/services/index.ts` 的 `WorkflowStepsService`
 *   （步骤表 + 当前步骤）。
 *
 * 本产品补上源产品没有的一件事：**切步骤时把测量的来源标清楚**。
 *
 * 为什么要标：术前方案是术者一步步量出来的，但确认只有一个动作。
 * 如果「核对」「确认」两步看到的方案条目和「量测」步完全一样，
 * 术者就分不清哪些是刚才量的、哪些是上一版残留的——
 * 这正是 Excel 方案表最常见的翻车方式：改了一半就发出去。
 *
 * 三类标注（判定口径可核对，不靠猜）：
 * 1. **本步新增**：工具在本步白名单内，且记录的创建时间**不早于**本步进入时刻
 *    —— 确定是这一趟量出来的；
 * 2. **其他步骤产生**：工具不在本步白名单内 —— 属于别的步骤的范围，
 *    确认前必须回看；
 * 3. **待核对**：工具在本步白名单内，但创建时间**早于**本步进入时刻
 *    —— 不是这一趟量的（可能是上一版方案或上一次会话留下的），
 *    先进待核对，不自动算进本步产出。
 *
 * 本步进入时刻由 `WorkflowStepsService` 在术者切步骤时记录（见 steps.ts 的
 * `StepActivation`）；没记录到进入时刻时，无法判定「本步新增」，
 * 一律按**待核对**处理——宁可标粗一点，也不要给一个看似精确的假依据。
 */

import type { MeasurementRecord, ToolName } from '../domain/types.ts';
import type { ViewportRoleId } from './layout.ts';
import type { WorkflowStep } from './protocol.ts';
import { findProducingStep } from './steps.ts';
import type { StepActivation } from './steps.ts';
import { buildToolAvailabilityMatrix } from './toolMatrix.ts';
import type { ToolAvailability } from './toolMatrix.ts';

/** 测量在本步的三类标注。 */
export type ReplayMeasurementMark =
  /** 本步新增：这一趟量出来的。 */
  | 'current_step_new'
  /** 其他步骤产生：别的步骤的范围，确认前需回看。 */
  | 'other_step'
  /** 待核对：早于本步进入时刻，或无法判定是否本步产出。 */
  | 'pending_review';

/** 三类标注的中文标签。 */
export const REPLAY_MARK_LABELS: Record<ReplayMeasurementMark, string> = {
  current_step_new: '本步新增',
  other_step: '其他步骤产生',
  pending_review: '待核对',
};

/** 被标注的测量。 */
export interface ReplayMarkedMeasurement {
  measurement_id: string;
  tool_name: ToolName;
  /** 三类标注之一。 */
  step_mark: ReplayMeasurementMark;
  /** 标注的中文标签。 */
  step_mark_label: string;
  /** 产出该测量的步骤 id（按工具白名单反查）。 */
  produced_by_step_id?: string;
  /** 产出该测量的步骤中文名。 */
  produced_by_step_label?: string;
  /** 中文说明（写清判据）。 */
  mark_reason: string;
  /** 测量的创建时间。 */
  created_at: string;
  /** 本步进入时刻（未记录时缺省）。 */
  step_entered_at?: string;
}

/** 回放中的一帧：某个步骤下界面看到的全部内容。 */
export interface ReplayFrame {
  step_id: string;
  step_label: string;
  stage_id: string;
  /** 本步骤可见的视口角色。 */
  visible_viewports: ViewportRoleId[];
  /** 本步骤开放的工具（白名单）。 */
  available_tools: ToolName[];
  /** 本步骤每种工具的可用性与原因（界面工具栏直接读这张表）。 */
  tool_availability: ToolAvailability[];
  /** 本步骤下的测量标注（既有测量全部保留，只换标注）。 */
  measurements: ReplayMarkedMeasurement[];
  /** 三类标注的条数。 */
  mark_counts: { current_step_new: number; other_step: number; pending_review: number };
  /** 帧上的一句话小结。 */
  summary: string;
}

/** 时间差（毫秒）；任一时刻无法解析时返回 undefined。 */
function timeDelta(createdAt: string, enteredAt: string): number | undefined {
  const created = Date.parse(createdAt);
  const entered = Date.parse(enteredAt);
  if (Number.isNaN(created) || Number.isNaN(entered)) {
    return undefined;
  }
  return created - entered;
}

/**
 * 给测量打上三类标注。
 *
 * @param activation 本步最近一次进入记录；缺省表示「没记录到进入时刻」。
 */
export function markMeasurementsForStep(
  measurements: MeasurementRecord[],
  activeStep: WorkflowStep,
  allSteps: WorkflowStep[],
  activation?: StepActivation,
): ReplayMarkedMeasurement[] {
  return measurements.map((measurement) => {
    const producer = findProducingStep(allSteps, measurement.tool_name);
    const inScope = activeStep.toolIds.includes(measurement.tool_name);

    if (!inScope) {
      const producerLabel = producer?.label ?? '未登记步骤';
      return {
        measurement_id: measurement.measurement_id,
        tool_name: measurement.tool_name,
        step_mark: 'other_step',
        step_mark_label: REPLAY_MARK_LABELS.other_step,
        produced_by_step_id: producer?.id,
        produced_by_step_label: producer?.label,
        mark_reason: `该测量由步骤「${producerLabel}」产出，当前步骤为「${activeStep.label}」，确认前需回看`,
        created_at: measurement.created_at,
        step_entered_at: activation?.entered_at,
      };
    }

    const delta = activation ? timeDelta(measurement.created_at, activation.entered_at) : undefined;

    if (delta === undefined) {
      return {
        measurement_id: measurement.measurement_id,
        tool_name: measurement.tool_name,
        step_mark: 'pending_review',
        step_mark_label: REPLAY_MARK_LABELS.pending_review,
        produced_by_step_id: activeStep.id,
        produced_by_step_label: activeStep.label,
        mark_reason: activation
          ? `该测量的创建时间或本步进入时刻无法解析，无法判定是否本步新增，先按待核对处理`
          : `未记录本步进入时刻，无法判定该测量是否本步新增，先按待核对处理`,
        created_at: measurement.created_at,
        step_entered_at: activation?.entered_at,
      };
    }

    if (delta >= 0) {
      return {
        measurement_id: measurement.measurement_id,
        tool_name: measurement.tool_name,
        step_mark: 'current_step_new',
        step_mark_label: REPLAY_MARK_LABELS.current_step_new,
        produced_by_step_id: activeStep.id,
        produced_by_step_label: activeStep.label,
        mark_reason: `该测量由当前步骤「${activeStep.label}」本步新增（创建于 ${measurement.created_at}，不早于本步进入 ${activation?.entered_at}）`,
        created_at: measurement.created_at,
        step_entered_at: activation?.entered_at,
      };
    }

    return {
      measurement_id: measurement.measurement_id,
      tool_name: measurement.tool_name,
      step_mark: 'pending_review',
      step_mark_label: REPLAY_MARK_LABELS.pending_review,
      produced_by_step_id: activeStep.id,
      produced_by_step_label: activeStep.label,
      mark_reason: `该测量早于本步进入时刻（创建于 ${measurement.created_at}，本步进入于 ${activation?.entered_at}），非本步新增，请核对后计入方案`,
      created_at: measurement.created_at,
      step_entered_at: activation?.entered_at,
    };
  });
}

/** 回放选项。 */
export interface ReplayOptions {
  /** 步骤进入记录（运行期由 WorkflowStepsService 记录）。 */
  activations?: StepActivation[];
}

/** 取某步骤最近一次进入记录。 */
function latestActivation(activations: StepActivation[], stepId: string): StepActivation | undefined {
  for (let index = activations.length - 1; index >= 0; index -= 1) {
    const item = activations[index];
    if (item && item.step_id === stepId) {
      return item;
    }
  }
  return undefined;
}

/**
 * 回放整条步骤序列：在每一步上给出「此刻能看到什么」。
 *
 * 切换步骤时**既有测量一条都不丢**，只换标注——这正是回放要验证的事：
 * 术者从「量测」切到「确认」，方案条目一条都不能凭空消失或凭空多出。
 */
export function replayWorkflow(
  steps: WorkflowStep[],
  measurements: MeasurementRecord[],
  options: ReplayOptions = {},
): ReplayFrame[] {
  const activations = options.activations ?? [];
  const matrix = buildToolAvailabilityMatrix(steps);

  return steps.map((step) => {
    const activation = latestActivation(activations, step.id);
    const marked = markMeasurementsForStep(measurements, step, steps, activation);
    const counts = {
      current_step_new: marked.filter((item) => item.step_mark === 'current_step_new').length,
      other_step: marked.filter((item) => item.step_mark === 'other_step').length,
      pending_review: marked.filter((item) => item.step_mark === 'pending_review').length,
    };

    return {
      step_id: step.id,
      step_label: step.label,
      stage_id: step.hangingProtocol.stageId,
      visible_viewports: step.visibleViewports,
      available_tools: [...step.toolIds],
      tool_availability: matrix.steps.find((row) => row.step_id === step.id)?.tools ?? [],
      measurements: marked,
      mark_counts: counts,
      summary: `本步新增 ${counts.current_step_new} 条，其他步骤产生 ${counts.other_step} 条，待核对 ${counts.pending_review} 条`,
    };
  });
}

/** 查询：某步骤上某条测量的标注。 */
export function queryMeasurementMark(
  frame: ReplayFrame,
  measurementId: string,
): ReplayMarkedMeasurement | undefined {
  return frame.measurements.find((item) => item.measurement_id === measurementId);
}
