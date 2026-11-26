/**
 * 步骤切换与回放。
 *
 * 源产品对应实现：
 * - `github_ref/viewers/modes/preclinical-4d/src/initWorkflowSteps.ts`
 *   `workflowStepsService.addWorkflowSteps(workflowSettings.steps)` +
 *   `setActiveWorkflowStep(workflowSettings.steps[0].id)`；
 * - `github_ref/viewers/platform/core/src/services/index.ts` 的 `WorkflowStepsService`。
 *
 * 本产品保留「步骤表 + 当前步骤」这两个概念，补上源产品没有的一件事：
 * **切换步骤时，把不属于当前步骤的测量标出来**。
 *
 * 为什么必须标：术前方案是术者一步步量出来的，但确认只有一个动作。
 * 如果「核对」「确认」两步看到的方案条目和「量测」步完全一样，
 * 术者就分不清哪些是刚才量的、哪些是上一台台次残留的——
 * 这正是 Excel 方案表最常见的翻车方式：改了一半就发出去。
 *
 * 判定口径（可核对，不靠猜）：
 * 一条测量属于某一步，当且仅当该步的工具白名单包含这条测量的工具。
 * 反查产出步骤时取**第一个**包含该工具的步骤，顺序即模板里的步骤顺序。
 */

import type { MeasurementRecord, ToolName } from '../domain/types.ts';
import type { ViewportRoleId } from './layout.ts';
import type { WorkflowStep } from './protocol.ts';

/** 步骤相关的显式失败。 */
export class WorkflowStepsError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'WorkflowStepsError';
    this.code = code;
  }
}

/** 步骤进入记录：术者切到某一步的时刻。 */
export interface StepActivation {
  step_id: string;
  /** 进入时刻（ISO8601）。 */
  entered_at: string;
  /** 第几次进入该步骤（回放与回查用）。 */
  visit: number;
}

/**
 * 工作流步骤服务（对齐源产品 `WorkflowStepsService`）。
 *
 * 步骤表允许分批追加：模板装配、科室覆盖、后续扩展都可以往里加步骤。
 *
 * 本产品在源产品语义上补一条：**记录每次进入某一步的时刻**。
 * 源产品不需要它（它不区分「这一趟量的」与「上一趟量的」），
 * 但术前方案需要——切到「核对」步时，术者必须看清哪些测量是这一趟量的。
 */
export class WorkflowStepsService {
  private readonly steps: WorkflowStep[] = [];
  private readonly activations: StepActivation[] = [];
  private readonly clock: () => string;
  private activeStepId?: string;

  /**
   * @param options.clock 进入时刻来源（默认当前时间）；测试与回放可注入固定时钟。
   */
  constructor(options: { clock?: () => string } = {}) {
    this.clock = options.clock ?? (() => new Date().toISOString());
  }

  /**
   * 追加步骤（同 id 覆盖，返回当前步骤表）。
   *
   * 对齐源产品 `addWorkflowSteps`：步骤表是累积的，不是替换的。
   */
  addWorkflowSteps(steps: WorkflowStep[]): WorkflowStep[] {
    for (const step of steps) {
      const index = this.steps.findIndex((item) => item.id === step.id);
      if (index >= 0) {
        this.steps[index] = step;
      } else {
        this.steps.push(step);
      }
    }
    return this.getWorkflowSteps();
  }

  /**
   * 切换当前步骤。
   *
   * 步骤 id 不在表里 → 抛 `WORKFLOW_STEP_NOT_FOUND`（不静默留在旧步骤）。
   *
   * @param enteredAt 进入时刻；缺省取服务时钟。记入步骤进入记录，
   *   供回放判定「本步新增」与「待核对」。
   */
  setActiveWorkflowStep(stepId: string, enteredAt?: string): void {
    if (!this.steps.some((step) => step.id === stepId)) {
      throw new WorkflowStepsError(
        'WORKFLOW_STEP_NOT_FOUND',
        `步骤「${stepId}」不在当前工作流步骤表里（可选：${this.steps.map((step) => step.id).join(' / ') || '空'}）`,
      );
    }
    this.activeStepId = stepId;
    this.activations.push({
      step_id: stepId,
      entered_at: enteredAt ?? this.clock(),
      visit: this.activations.filter((item) => item.step_id === stepId).length + 1,
    });
  }

  /** 全部步骤进入记录（按发生顺序）。 */
  getStepActivations(): StepActivation[] {
    return [...this.activations];
  }

  /** 某步骤最近一次进入记录。 */
  getLatestActivation(stepId: string): StepActivation | undefined {
    for (let index = this.activations.length - 1; index >= 0; index -= 1) {
      const item = this.activations[index];
      if (item && item.step_id === stepId) {
        return item;
      }
    }
    return undefined;
  }

  /** 当前步骤。 */
  getActiveWorkflowStep(): WorkflowStep | undefined {
    if (!this.activeStepId) {
      return undefined;
    }
    return this.steps.find((step) => step.id === this.activeStepId);
  }

  /** 当前步骤 id。 */
  getActiveStepId(): string | undefined {
    return this.activeStepId;
  }

  /** 步骤表。 */
  getWorkflowSteps(): WorkflowStep[] {
    return [...this.steps];
  }
}

/** 测量与当前步骤的关系。 */
export type StepMeasurementMark =
  /** 本步产出。 */
  | 'current'
  /** 别的步骤产出（确认前必须回看）。 */
  | 'other_step';

/** 被标注的测量。 */
export interface MarkedMeasurement {
  measurement_id: string;
  tool_name: ToolName;
  step_mark: StepMeasurementMark;
  /** 产出该测量的步骤 id（按工具白名单反查）。 */
  produced_by_step_id?: string;
  /** 产出该测量的步骤中文名。 */
  produced_by_step_label?: string;
  /** 中文说明。 */
  mark_reason: string;
}

/** 反查产出某条测量的步骤（取第一个包含该工具的步骤）。 */
export function findProducingStep(steps: WorkflowStep[], toolName: ToolName): WorkflowStep | undefined {
  return steps.find((step) => step.toolIds.includes(toolName));
}

/**
 * 按当前步骤给测量打标：属于本步的标 `current`，其余标 `other_step`。
 *
 * 打的标只是「提示」，不改测量本身——数据还是那些数据，
 * 只是界面据此把别的步骤产出的条目排出重点。
 */
export function markMeasurementsByStep(
  measurements: MeasurementRecord[],
  activeStep: WorkflowStep,
  allSteps: WorkflowStep[],
): MarkedMeasurement[] {
  return measurements.map((measurement) => {
    const producer = findProducingStep(allSteps, measurement.tool_name);
    const isCurrent = activeStep.toolIds.includes(measurement.tool_name);
    if (isCurrent) {
      return {
        measurement_id: measurement.measurement_id,
        tool_name: measurement.tool_name,
        step_mark: 'current',
        produced_by_step_id: producer?.id,
        produced_by_step_label: producer?.label,
        mark_reason: `该测量由当前步骤「${activeStep.label}」产出`,
      };
    }
    const producerLabel = producer?.label ?? '未登记步骤';
    return {
      measurement_id: measurement.measurement_id,
      tool_name: measurement.tool_name,
      step_mark: 'other_step',
      produced_by_step_id: producer?.id,
      produced_by_step_label: producer?.label,
      mark_reason: `该测量由步骤「${producerLabel}」产出，当前步骤为「${activeStep.label}」，确认前需回看`,
    };
  });
}

/** 回放中的一帧：某个步骤下界面看到的全部内容。 */
export interface StepReplayFrame {
  step_id: string;
  step_label: string;
  stage_id: string;
  /** 本步骤可见的视口角色。 */
  visible_viewports: ViewportRoleId[];
  /** 本步骤可用的工具（白名单）。 */
  available_tools: ToolName[];
  /** 本步骤下的测量标注。 */
  measurements: MarkedMeasurement[];
}

/**
 * 回放整条步骤序列：在每一步上给出「此刻能看到什么」。
 *
 * 用途：术前讨论前把三步走一遍，确认方案条目不跨步骤串味。
 */
export function replaySteps(steps: WorkflowStep[], measurements: MeasurementRecord[]): StepReplayFrame[] {
  return steps.map((step) => ({
    step_id: step.id,
    step_label: step.label,
    stage_id: step.hangingProtocol.stageId,
    visible_viewports: step.visibleViewports,
    available_tools: step.toolIds,
    measurements: markMeasurementsByStep(measurements, step, steps),
  }));
}
