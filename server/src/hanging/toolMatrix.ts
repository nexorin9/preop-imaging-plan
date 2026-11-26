/**
 * 工具可用性矩阵：每一步骤 × 每种测量工具 的可用性与原因。
 *
 * 源产品对应实现：
 * - `github_ref/viewers/modes/preclinical-4d/src/getWorkflowSettings.ts`
 *   每个 step 带自己的 `toolbarButtons`，按 `buttonSection` 分组：
 *   `primary` 组放 `MeasurementTools / Zoom / WindowLevel / Crosshairs / Pan`，
 *   `MeasurementTools` 组放 `Length / Bidirectional / ArrowAnnotate / EllipticalROI`。
 *   也就是说：**工具能不能按，取决于当前处于哪个步骤**——这是源产品的既有语义。
 * - `github_ref/viewers/platform/core/src/services/index.ts` 的 `WorkflowStepsService`
 *   负责步骤表与当前步骤。
 *
 * 本产品把「每步一组按钮」落成**可查询的矩阵**（而不是写死在界面 DOM 里）：
 * 界面按 `(step_id, tool_name)` 取一行就知道能不能按、不能按为什么。
 *
 * 为什么值得单独成模块：术前方案里最常见的翻车是
 * 「在「核对」步顺手按了长度键，量出一条不在方案里的尺寸」。
 * 界面若把工具栏写死成永远可按，这条就拦不住。
 * 本产品把可按性下沉到服务端规则：**只有「量测」步开放四种测量工具**，
 * 其余步骤只做回看与确认。
 */

import type { ToolName } from '../domain/types.ts';
import type { WorkflowStep } from './protocol.ts';

/** 全部测量工具（矩阵的列）。 */
export const ALL_MEASUREMENT_TOOLS: ToolName[] = ['length', 'bidirectional', 'arrow', 'elliptical_roi'];

/** 工具的中文名（界面按钮与说明文案共用）。 */
export const TOOL_LABELS: Record<ToolName, string> = {
  length: '长度测量',
  bidirectional: '双向夹角',
  arrow: '箭头标注',
  elliptical_roi: '椭圆 ROI',
};

/** 源产品工具栏按钮（对齐 getWorkflowSettings.ts 的 toolbarButtons 分组）。 */
export const TOOLBAR_BUTTONS: Record<ToolName, { section: string; button: string }> = {
  length: { section: 'MeasurementTools', button: 'Length' },
  bidirectional: { section: 'MeasurementTools', button: 'Bidirectional' },
  arrow: { section: 'MeasurementTools', button: 'ArrowAnnotate' },
  elliptical_roi: { section: 'MeasurementTools', button: 'EllipticalROI' },
};

/** 某个工具在某一步的可用性与原因。 */
export interface ToolAvailability {
  tool_name: ToolName;
  /** 工具中文名。 */
  tool_label: string;
  /** 本步骤是否开放该工具。 */
  available: boolean;
  /** 不可用原因（可用时为空串）；写清缺什么、在哪一步能用。 */
  reason: string;
  /** 源产品工具栏分组名。 */
  toolbar_section: string;
  /** 源产品工具栏按钮名。 */
  toolbar_button: string;
}

/** 某一步的工具可用性行。 */
export interface StepToolAvailability {
  step_id: string;
  step_label: string;
  stage_id: string;
  /** 本步骤开放的工具白名单。 */
  allowed_tools: ToolName[];
  /** 每种工具在本步骤的可用性与原因。 */
  tools: ToolAvailability[];
}

/** 工具可用性矩阵（界面按 `(step_id, tool_name)` 查询）。 */
export interface ToolAvailabilityMatrix {
  /** 矩阵的列（全部工具）。 */
  tools: ToolName[];
  /** 矩阵的行（每个步骤一行）。 */
  steps: StepToolAvailability[];
  /** 工具 → 开放该工具的步骤 id 列表（反查用）。 */
  tool_to_steps: Record<ToolName, string[]>;
}

/** 反查：某个工具在哪些步骤开放。 */
function stepsAllowing(steps: WorkflowStep[], tool: ToolName): WorkflowStep[] {
  return steps.filter((step) => step.toolIds.includes(tool));
}

/**
 * 构建工具可用性矩阵。
 *
 * 每一格都给原因：可用的说清「本步能按什么」；不可用的说清「为什么不能按」，
 * 并指出这个工具在哪一步可用——术者需要知道「那我在哪一步量」。
 */
export function buildToolAvailabilityMatrix(steps: WorkflowStep[]): ToolAvailabilityMatrix {
  const stepRows: StepToolAvailability[] = steps.map((step) => {
    const tools: ToolAvailability[] = ALL_MEASUREMENT_TOOLS.map((tool) => {
      const label = TOOL_LABELS[tool];
      const button = TOOLBAR_BUTTONS[tool];
      const allowed = step.toolIds.includes(tool);

      if (allowed) {
        return {
          tool_name: tool,
          tool_label: label,
          available: true,
          reason: `本步骤「${step.label}」已开放${label}，产出带序列引用与层号的方案条目`,
          toolbar_section: button.section,
          toolbar_button: button.button,
        };
      }

      const elsewhere = stepsAllowing(steps, tool);
      const reason =
        elsewhere.length > 0
          ? `本步骤「${step.label}」不产出新测量；${label}在步骤「${elsewhere[0]?.label ?? '未知'}」可用`
          : `本步骤「${step.label}」不开放${label}；本模板的全部步骤都没有开放该工具`;

      return {
        tool_name: tool,
        tool_label: label,
        available: false,
        reason,
        toolbar_section: button.section,
        toolbar_button: button.button,
      };
    });

    return {
      step_id: step.id,
      step_label: step.label,
      stage_id: step.hangingProtocol.stageId,
      allowed_tools: [...step.toolIds],
      tools,
    };
  });

  const toolToSteps = {} as Record<ToolName, string[]>;
  for (const tool of ALL_MEASUREMENT_TOOLS) {
    toolToSteps[tool] = steps.filter((step) => step.toolIds.includes(tool)).map((step) => step.id);
  }

  return { tools: [...ALL_MEASUREMENT_TOOLS], steps: stepRows, tool_to_steps: toolToSteps };
}

/** 查询：某步骤某工具是否可用。 */
export function isToolAvailable(matrix: ToolAvailabilityMatrix, stepId: string, tool: ToolName): boolean {
  return matrix.steps.find((step) => step.step_id === stepId)?.tools.find((item) => item.tool_name === tool)
    ?.available ?? false;
}

/** 查询：某步骤开放的工具。 */
export function availableToolsForStep(matrix: ToolAvailabilityMatrix, stepId: string): ToolName[] {
  const row = matrix.steps.find((step) => step.step_id === stepId);
  if (!row) {
    return [];
  }
  return row.tools.filter((item) => item.available).map((item) => item.tool_name);
}

/** 查询：某工具在哪些步骤开放。 */
export function availableStepsForTool(matrix: ToolAvailabilityMatrix, tool: ToolName): string[] {
  return matrix.tool_to_steps[tool] ?? [];
}

/** 查询：取某步骤某工具的可用性条目（含原因）。 */
export function toolAvailability(
  matrix: ToolAvailabilityMatrix,
  stepId: string,
  tool: ToolName,
): ToolAvailability | undefined {
  return matrix.steps.find((step) => step.step_id === stepId)?.tools.find((item) => item.tool_name === tool);
}
