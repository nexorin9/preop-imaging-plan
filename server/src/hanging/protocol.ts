/**
 * 科室入路模板 → stage → step 三层解析。
 *
 * 源产品对应实现：
 * - `github_ref/viewers/modes/preclinical-4d/src/getWorkflowSettings.ts`
 *   `steps[]` 每步带 `id / name / layout / toolbarButtons / hangingProtocol{protocolId, stageId} / info`；
 * - `github_ref/viewers/platform/ui-next/src/components/StudyList/components/WorkflowsProvider.tsx`
 *   `isApplicableToStudy` / `getDefaultWorkflowForStudy`——按检查的影像类型判断「这个工作流适不适用」，
 *   适用者里挑默认工作流。
 *
 * 本产品把三处语义搬进医院语境：
 * 1. **协议实例**：源产品是「一种研究模式」，本产品是**科室入路模板**
 *    （股骨颈 / 股骨粗隆间 / 胫骨平台 / 膝关节 / 肩关节）；
 * 2. **适用性判定**：源产品按影像类型判，本产品按**部位编码 + 手术级别**判
 *    —— 部位编码来自排台，级别决定模板里的关键切面与工具口径；
 * 3. **默认工作流**：源产品从适用者里挑默认，本产品在**没匹配到模板**时
 *    显式降级为单视口默认排版，并把降级原因写进结果对象（不静默兜底）。
 *
 * 三层结构：template（模板）→ stage（排版阶段）→ step（引导步骤）。
 * 摊平后的 step 序列与源产品的 `steps[]` 同形：每步都带
 * `hangingProtocol{protocolId, stageId}`，指明这一步在哪个阶段排版。
 *
 * 三步引导（量测 → 核对 → 确认）是本产品的固定工作流：
 * - **量测**：在定位视口上量病灶长短径与入钉角（唯一允许产出测量的步骤）；
 * - **核对**：回看本步之前的测量（只读，不产出新测量）；
 * - **确认**：术者本人确认方案（只读，责任留痕在 M4 状态机层）。
 * 工具白名单写进每一步，界面据此决定此刻能按哪个键。
 */

import type { ToolName } from '../domain/types.ts';
import { buildViewportGrid, parseLayout, VIEWPORT_ROLE_LABELS } from './layout.ts';
import type { ViewportGrid, ViewportLayout, ViewportRole, ViewportRoleId } from './layout.ts';

export type { ViewportGrid, ViewportLayout, ViewportRole, ViewportRoleId } from './layout.ts';

/* ------------------------------------------------------------------ *
 * 三层数据结构
 * ------------------------------------------------------------------ */

/** 引导步骤。摊平后与源产品 `steps[]` 同形。 */
export interface WorkflowStep {
  /** 步骤 id（模板内唯一）。 */
  id: string;
  /** 中文步骤名（量测 / 核对 / 确认）。 */
  label: string;
  /** 本步骤的视口排版。 */
  layout: ViewportLayout;
  /** 本步骤允许使用的测量工具（白名单）。 */
  toolIds: ToolName[];
  /** 挂片协议指针：本步骤在哪个模板的哪个阶段排版。 */
  hangingProtocol: { protocolId: string; stageId: string };
  /** 本步骤的可见视口角色。 */
  visibleViewports: ViewportRoleId[];
  /** 面向术者的中文说明。 */
  info: string;
}

/** 排版阶段：一组视口 + 落在该阶段上的引导步骤。 */
export interface ProtocolStage {
  stageId: string;
  label: string;
  /** 阶段排版。 */
  layout: ViewportLayout;
  /** 视口职责（正位 / 侧位 / 关键切面 …）。 */
  viewports: ViewportRole[];
  /** 本阶段承载的引导步骤。 */
  steps: WorkflowStep[];
}

/** 科室入路模板。 */
export interface Protocol {
  protocolId: string;
  /** 中文模板名（股骨颈入路模板）。 */
  name: string;
  /** 归属科室编码；`*` 表示不限科室。 */
  deptCode: string;
  /** 适用部位编码（英文编码，大写）。 */
  bodyPartCodes: string[];
  /** 适用部位中文名（排台只给了中文名时也能匹配）。 */
  bodyPartLabels: string[];
  /** 适用手术级别；空数组表示全级别适用。 */
  operationLevels: string[];
  stages: ProtocolStage[];
}

/* ------------------------------------------------------------------ *
 * 模板定义（紧凑写法 → materializeProtocol）
 * ------------------------------------------------------------------ */

/** 步骤紧凑写法。 */
interface StepSpec {
  id: string;
  label: string;
  toolIds?: ToolName[];
  viewports: ViewportRoleId[];
  info: string;
}

/** 阶段紧凑写法。 */
interface StageSpec {
  id: string;
  label: string;
  layout: string;
  viewports: ViewportRole[];
  steps: StepSpec[];
}

/** 模板紧凑写法。 */
interface ProtocolSpec {
  protocolId: string;
  name: string;
  deptCode?: string;
  bodyPartCodes: string[];
  bodyPartLabels: string[];
  operationLevels?: string[];
  stages: StageSpec[];
}

/** 视口职责构造器：中文名默认取角色表，可覆盖。 */
export function role(
  roleId: ViewportRoleId,
  options: { label?: string; modality?: string; descriptionKeywords?: string[]; required?: boolean } = {},
): ViewportRole {
  const result: ViewportRole = {
    role: roleId,
    label: options.label ?? VIEWPORT_ROLE_LABELS[roleId],
    required: options.required ?? true,
  };
  if (options.modality) {
    result.modality = options.modality;
  }
  if (options.descriptionKeywords) {
    result.descriptionKeywords = options.descriptionKeywords;
  }
  return result;
}

/** 把紧凑写法展开成完整模板（解析布局、挂上 hangingProtocol 指针）。 */
export function materializeProtocol(spec: ProtocolSpec): Protocol {
  const protocolId = spec.protocolId;
  const stages: ProtocolStage[] = spec.stages.map((stageSpec) => {
    const layout = parseLayout(stageSpec.layout);
    const steps: WorkflowStep[] = stageSpec.steps.map((stepSpec) => ({
      id: stepSpec.id,
      label: stepSpec.label,
      layout,
      toolIds: stepSpec.toolIds ?? [],
      hangingProtocol: { protocolId, stageId: stageSpec.id },
      visibleViewports: stepSpec.viewports,
      info: stepSpec.info,
    }));
    return {
      stageId: stageSpec.id,
      label: stageSpec.label,
      layout,
      viewports: stageSpec.viewports,
      steps,
    };
  });

  return {
    protocolId,
    name: spec.name,
    deptCode: spec.deptCode ?? '*',
    bodyPartCodes: spec.bodyPartCodes.map((code) => code.trim().toUpperCase()),
    bodyPartLabels: spec.bodyPartLabels,
    operationLevels: spec.operationLevels ?? [],
    stages,
  };
}

/* ------------------------------------------------------------------ *
 * 内置模板：骨科常用入路
 * ------------------------------------------------------------------ */

/** 骨科科室编码。 */
export const ORTHO_DEPT_CODE = 'ORTHO';

const MEASURE_TOOLS: ToolName[] = ['length', 'bidirectional', 'arrow', 'elliptical_roi'];

const MEASURE_INFO = '在定位视口上量出病灶长短径与入钉角；每条测量都会带上所在序列与层号，量完可在右侧方案条目列回看。';
const REVIEW_INFO = '回看本步之前量下的每一条：来源序列、层号、数值与单位逐条核对；有疑问用箭头标注，本步不产出新测量。';
const CONFIRM_INFO = '术者本人核对无误后确认方案；确认只做责任留痕，不阻断排台与开台，写回由后台队列完成。';

/** 内置模板：骨科五个常用入路。 */
export const BUILTIN_PROTOCOLS: Protocol[] = [
  materializeProtocol({
    protocolId: 'femoral-neck',
    name: '股骨颈入路模板',
    deptCode: ORTHO_DEPT_CODE,
    bodyPartCodes: ['FEMUR_NECK', 'FEMUR_HEAD'],
    bodyPartLabels: ['股骨颈', '股骨头'],
    operationLevels: ['2', '3', '4'],
    stages: [
      {
        id: 'localization',
        label: '定位排版',
        layout: '1x2',
        viewports: [
          role('ap', { modality: 'CT', descriptionKeywords: ['正位', 'AP'] }),
          role('lateral', { modality: 'CT', descriptionKeywords: ['侧位', 'LAT'] }),
        ],
        steps: [{ id: 'measure', label: '量测', toolIds: MEASURE_TOOLS, viewports: ['ap', 'lateral'], info: MEASURE_INFO }],
      },
      {
        id: 'key-slice',
        label: '关键切面排版',
        layout: '1x1',
        viewports: [role('key_slice', { modality: 'CT', descriptionKeywords: ['重建', 'MPR', '定位像'] })],
        steps: [
          { id: 'review', label: '核对', viewports: ['key_slice'], info: REVIEW_INFO },
          { id: 'confirm', label: '确认', viewports: ['key_slice'], info: CONFIRM_INFO },
        ],
      },
    ],
  }),
  materializeProtocol({
    protocolId: 'intertrochanteric',
    name: '股骨粗隆间入路模板',
    deptCode: ORTHO_DEPT_CODE,
    bodyPartCodes: ['FEMUR_INTERTROCH', 'FEMUR_PROXIMAL'],
    bodyPartLabels: ['股骨粗隆间', '股骨近端'],
    operationLevels: ['2', '3', '4'],
    stages: [
      {
        id: 'localization',
        label: '定位排版',
        layout: '1x2',
        viewports: [
          role('ap', { modality: 'CT', descriptionKeywords: ['正位', 'AP'] }),
          role('lateral', { modality: 'CT', descriptionKeywords: ['侧位', 'LAT'] }),
        ],
        steps: [{ id: 'measure', label: '量测', toolIds: MEASURE_TOOLS, viewports: ['ap', 'lateral'], info: MEASURE_INFO }],
      },
      {
        id: 'key-slice',
        label: '关键切面排版',
        layout: '1x1',
        viewports: [role('key_slice', { modality: 'CT', descriptionKeywords: ['重建', 'MPR'] })],
        steps: [
          { id: 'review', label: '核对', viewports: ['key_slice'], info: REVIEW_INFO },
          { id: 'confirm', label: '确认', viewports: ['key_slice'], info: CONFIRM_INFO },
        ],
      },
    ],
  }),
  materializeProtocol({
    protocolId: 'tibial-plateau',
    name: '胫骨平台入路模板',
    deptCode: ORTHO_DEPT_CODE,
    bodyPartCodes: ['TIBIA_PLATEAU'],
    bodyPartLabels: ['胫骨平台'],
    operationLevels: ['2', '3', '4'],
    stages: [
      {
        id: 'localization',
        label: '定位排版',
        layout: '1x2',
        viewports: [
          role('ap', { modality: 'CT', descriptionKeywords: ['正位', 'AP'] }),
          role('lateral', { modality: 'CT', descriptionKeywords: ['侧位', 'LAT'] }),
        ],
        steps: [{ id: 'measure', label: '量测', toolIds: MEASURE_TOOLS, viewports: ['ap', 'lateral'], info: MEASURE_INFO }],
      },
      {
        id: 'key-slice',
        label: '关键切面排版',
        layout: '1x1',
        viewports: [role('key_slice', { modality: 'CT', descriptionKeywords: ['重建', 'MPR'] })],
        steps: [
          { id: 'review', label: '核对', viewports: ['key_slice'], info: REVIEW_INFO },
          { id: 'confirm', label: '确认', viewports: ['key_slice'], info: CONFIRM_INFO },
        ],
      },
    ],
  }),
  materializeProtocol({
    protocolId: 'knee-joint',
    name: '膝关节入路模板',
    deptCode: ORTHO_DEPT_CODE,
    bodyPartCodes: ['KNEE'],
    bodyPartLabels: ['膝关节'],
    operationLevels: ['2', '3', '4'],
    stages: [
      {
        id: 'localization',
        label: '定位排版',
        layout: '1x2',
        viewports: [
          role('ap', { modality: 'CT', descriptionKeywords: ['正位', 'AP'] }),
          role('lateral', { modality: 'CT', descriptionKeywords: ['侧位', 'LAT'] }),
        ],
        steps: [{ id: 'measure', label: '量测', toolIds: MEASURE_TOOLS, viewports: ['ap', 'lateral'], info: MEASURE_INFO }],
      },
      {
        id: 'triple',
        label: '联合排版',
        layout: '1x3',
        viewports: [
          role('ap', { modality: 'CT', descriptionKeywords: ['正位', 'AP'] }),
          role('lateral', { modality: 'CT', descriptionKeywords: ['侧位', 'LAT'] }),
          role('comparison', { label: '冠状位', modality: 'CT', descriptionKeywords: ['冠状', 'COR'] }),
        ],
        steps: [{ id: 'review', label: '核对', viewports: ['ap', 'lateral', 'comparison'], info: REVIEW_INFO }],
      },
      {
        id: 'key-slice',
        label: '关键切面排版',
        layout: '1x1',
        viewports: [role('key_slice', { modality: 'CT', descriptionKeywords: ['重建', 'MPR'] })],
        steps: [{ id: 'confirm', label: '确认', viewports: ['key_slice'], info: CONFIRM_INFO }],
      },
    ],
  }),
  materializeProtocol({
    protocolId: 'shoulder',
    name: '肩关节入路模板',
    deptCode: ORTHO_DEPT_CODE,
    bodyPartCodes: ['SHOULDER'],
    bodyPartLabels: ['肩关节'],
    operationLevels: ['2', '3', '4'],
    stages: [
      {
        id: 'localization',
        label: '定位排版',
        layout: '1x2',
        viewports: [
          role('ap', { modality: 'CT', descriptionKeywords: ['正位', 'AP', '肩关节正位'] }),
          role('lateral', { modality: 'CT', descriptionKeywords: ['侧位', 'LAT', 'Y'] }),
        ],
        steps: [{ id: 'measure', label: '量测', toolIds: MEASURE_TOOLS, viewports: ['ap', 'lateral'], info: MEASURE_INFO }],
      },
      {
        id: 'key-slice',
        label: '关键切面排版',
        layout: '1x1',
        viewports: [role('key_slice', { modality: 'CT', descriptionKeywords: ['重建', 'MPR', '肩袖重建'] })],
        steps: [
          { id: 'review', label: '核对', viewports: ['key_slice'], info: REVIEW_INFO },
          { id: 'confirm', label: '确认', viewports: ['key_slice'], info: CONFIRM_INFO },
        ],
      },
    ],
  }),
];

/* ------------------------------------------------------------------ *
 * 未匹配时的降级模板
 * ------------------------------------------------------------------ */

/**
 * 降级模板：单视口默认排版。
 *
 * 什么时候用：部位编码没配模板、排台没带部位、科室不匹配。
 * 这时候**不静默挡住测量**：术者照样能量，只是排版退到单视口，
 * 并在结果里写清「未匹配入路模板」，避免事后有人以为这台手术是按标准入路排的。
 */
export const DEFAULT_PROTOCOL: Protocol = materializeProtocol({
  protocolId: 'default-single',
  name: '默认单视口排版（未匹配入路模板）',
  deptCode: '*',
  bodyPartCodes: [],
  bodyPartLabels: [],
  operationLevels: [],
  stages: [
    {
      id: 'default',
      label: '默认排版',
      layout: '1x1',
      viewports: [role('single', { label: '归档影像', modality: 'CT', required: false })],
      steps: [
        { id: 'measure', label: '量测', toolIds: MEASURE_TOOLS, viewports: ['single'], info: MEASURE_INFO },
        { id: 'review', label: '核对', viewports: ['single'], info: REVIEW_INFO },
        { id: 'confirm', label: '确认', viewports: ['single'], info: CONFIRM_INFO },
      ],
    },
  ],
});

/* ------------------------------------------------------------------ *
 * 模板解析（按部位 + 手术级别）
 * ------------------------------------------------------------------ */

/** 模板匹配状态。 */
export type TemplateMatchState =
  /** 部位与手术级别都命中。 */
  | 'matched'
  /** 一个模板都没配置（注册表为空）。 */
  | 'not_configured'
  /** 部位没配模板。 */
  | 'body_part_mismatch'
  /** 部位命中但手术级别没覆盖。 */
  | 'level_mismatch';

/** 模板解析结果。 */
export interface TemplateResolution {
  /** 最终采用的模板（未命中时是降级模板）。 */
  protocol: Protocol;
  /** 匹配状态。 */
  state: TemplateMatchState;
  /** 是否命中（未命中为 false）。 */
  matched: boolean;
  /** 是否走了降级。 */
  degraded: boolean;
  /** 中文说明（写进界面与审计）。 */
  message: string;
  /** 建议动作（写给科室看的下一步）。 */
  suggestedAction: string;
  /** 降级或例外说明列表。 */
  notes: string[];
  /** 参与匹配的部位口径（归一后）。 */
  normalizedBodyPart: string;
}

export interface ResolveTemplateOptions {
  /** 模板注册表；缺省用内置模板。 */
  protocols?: Protocol[];
  /** 科室编码；与模板的 deptCode 比对（`*` 通配）。 */
  deptCode?: string;
}

/** 部位口径归一：去空格 + 大写。 */
export function normalizeBodyPart(bodyPart: string | undefined): string {
  return (bodyPart ?? '').trim().toUpperCase();
}

/** 手术级别口径归一：去空格。 */
export function normalizeOperationLevel(level: string | undefined): string {
  return (level ?? '').trim();
}

function matchesBodyPart(protocol: Protocol, normalized: string): boolean {
  if (normalized === '') {
    return false;
  }
  if (protocol.bodyPartCodes.some((code) => code.trim().toUpperCase() === normalized)) {
    return true;
  }
  return protocol.bodyPartLabels.some((label) => label.trim() === normalized);
}

function matchesDept(protocol: Protocol, deptCode: string | undefined): boolean {
  if (!deptCode) {
    return true;
  }
  if (protocol.deptCode === '*') {
    return true;
  }
  return protocol.deptCode.trim().toUpperCase() === deptCode.trim().toUpperCase();
}

function coversLevel(protocol: Protocol, level: string): boolean {
  if (protocol.operationLevels.length === 0) {
    return true;
  }
  if (level === '') {
    return true;
  }
  return protocol.operationLevels.some((item) => item.trim() === level);
}

/**
 * 按部位编码与手术级别解析入路模板。
 *
 * 匹配口径（对应源产品 `isApplicableToStudy` → `getDefaultWorkflowForStudy`）：
 * 1. 部位编码或部位中文名命中 → 候选模板；
 * 2. 候选模板里找覆盖该手术级别的 → 命中；
 * 3. 部位命中但级别没覆盖 → 保留该部位模板并显式标注例外（入路一样，级别口径待核）；
 * 4. 部位没命中 → 降级到单视口默认排版，并把原因写进结果对象。
 */
export function resolveTemplate(
  bodyPart: string | undefined,
  operationLevel?: string,
  options: ResolveTemplateOptions = {},
): TemplateResolution {
  const protocols = options.protocols ?? BUILTIN_PROTOCOLS;
  const normalizedBodyPart = normalizeBodyPart(bodyPart);
  const normalizedLevel = normalizeOperationLevel(operationLevel);

  if (protocols.length === 0) {
    return {
      protocol: DEFAULT_PROTOCOL,
      state: 'not_configured',
      matched: false,
      degraded: true,
      message: '未配置任何入路模板，已降级为单视口默认排版',
      suggestedAction: '请信息科配置科室入路模板后再排台',
      notes: ['TEMPLATE_NOT_CONFIGURED：本轮没有可用模板，排版退到单视口'],
      normalizedBodyPart,
    };
  }

  const deptScoped = protocols.filter((protocol) => matchesDept(protocol, options.deptCode));
  const candidates = deptScoped.filter((protocol) => matchesBodyPart(protocol, normalizedBodyPart));

  if (candidates.length === 0) {
    const deptNote = options.deptCode && deptScoped.length < protocols.length
      ? `（科室 ${options.deptCode} 下没有匹配部位 ${bodyPart ?? ''} 的模板）`
      : '';
    return {
      protocol: DEFAULT_PROTOCOL,
      state: 'body_part_mismatch',
      matched: false,
      degraded: true,
      message: `未匹配到部位「${bodyPart ?? ''}」的入路模板${deptNote}，已降级为单视口默认排版`,
      suggestedAction: '请在排台中补充部位编码，或联系信息科配置该部位的入路模板',
      notes: [`TEMPLATE_BODY_PART_MISMATCH：部位 ${bodyPart ?? ''} 未匹配到入路模板，排版退到单视口`],
      normalizedBodyPart,
    };
  }

  const levelMatched = candidates.find((protocol) => coversLevel(protocol, normalizedLevel));
  if (levelMatched) {
    return {
      protocol: levelMatched,
      state: 'matched',
      matched: true,
      degraded: false,
      message: `已匹配入路模板「${levelMatched.name}」`,
      suggestedAction: '',
      notes: [],
      normalizedBodyPart,
    };
  }

  const fallback = candidates[0] as Protocol;
  return {
    protocol: fallback,
    state: 'level_mismatch',
    matched: false,
    degraded: true,
    message: `入路模板「${fallback.name}」未覆盖手术级别「${operationLevel ?? ''}」，已按该模板排版，请核对入路选择`,
    suggestedAction: '请术者核对入路与级别口径，必要时联系信息科补充该级别的模板',
    notes: [`TEMPLATE_LEVEL_MISMATCH：手术级别 ${operationLevel ?? ''} 未被模板覆盖，保留部位模板并标注例外`],
    normalizedBodyPart,
  };
}

/* ------------------------------------------------------------------ *
 * 摊平与摘要
 * ------------------------------------------------------------------ */

/** 摊平模板的步骤序列（阶段序 → 阶段内步骤序），与源产品 `steps[]` 同形。 */
export function flattenSteps(protocol: Protocol): WorkflowStep[] {
  return protocol.stages.flatMap((stage) => stage.steps);
}

/** 阶段 + 步骤的展平摘要（写进界面与运维报告）。 */
export interface ProtocolSummary {
  protocol_id: string;
  name: string;
  dept_code: string;
  stage_count: number;
  step_count: number;
  stages: Array<{
    stage_id: string;
    label: string;
    layout: string;
    viewport_count: number;
    viewports: Array<{ role: string; label: string; required: boolean }>;
    steps: Array<{ step_id: string; label: string; tools: ToolName[]; viewports: ViewportRoleId[] }>;
  }>;
}

export function summarizeProtocol(protocol: Protocol): ProtocolSummary {
  return {
    protocol_id: protocol.protocolId,
    name: protocol.name,
    dept_code: protocol.deptCode,
    stage_count: protocol.stages.length,
    step_count: flattenSteps(protocol).length,
    stages: protocol.stages.map((stage) => ({
      stage_id: stage.stageId,
      label: stage.label,
      layout: stage.layout.label,
      viewport_count: stage.layout.columns,
      viewports: stage.viewports.map((viewport) => ({
        role: viewport.role,
        label: viewport.label,
        required: viewport.required,
      })),
      steps: stage.steps.map((step) => ({
        step_id: step.id,
        label: step.label,
        tools: step.toolIds,
        viewports: step.visibleViewports,
      })),
    })),
  };
}

/** 某阶段的视口网格（供界面渲染与自检）。 */
export function stageGrid(protocol: Protocol, stageId: string): ViewportGrid {
  const stage = protocol.stages.find((item) => item.stageId === stageId);
  if (!stage) {
    throw new Error(`模板 ${protocol.protocolId} 没有阶段 ${stageId}`);
  }
  return buildViewportGrid(stage.layout, stage.viewports);
}
