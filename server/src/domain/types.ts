/**
 * 领域类型定义（对齐 spec.md §2.1 / §2.2 / §2.3 / §2.4）。
 *
 * 字段口径说明：
 * - MeasurementRecord.points 的坐标是**已按像素间距换算后的物理坐标**（毫米），
 *   像素→毫米的换算发生在采集端（视口内），服务端几何算子只做纯几何计算。
 * - PlanEntry.granularity 是机器可判定值；面向用户的中文标签与色调统一由
 *   `measurements/granularity.ts` 的 `granularityLabel()` / `granularityTone()` 给出
 *   （唯一真源，方案条目、CSV 导出、方案卡、界面徽标四处共用）。
 */

/** 台次状态机取值（scheduled → in_progress → confirmed，另有 cancelled）。 */
export type CaseStatus = 'scheduled' | 'in_progress' | 'confirmed' | 'cancelled';

/** 证据粒度：instance = 实例级（带层号），series = 序列级（无层号），unbound = 待补（未绑定）。 */
export type Granularity = 'instance' | 'series' | 'unbound';

/**
 * 方案状态机取值（draft → pending_confirm → written_back；分支 write_failed / cancelled）。
 * 迁移表与角色闸口见 `domain/planState.ts`。
 */
export type PlanStatus = 'draft' | 'pending_confirm' | 'written_back' | 'write_failed' | 'cancelled';

/** 测量工具。 */
export type ToolName = 'length' | 'bidirectional' | 'arrow' | 'elliptical_roi';

/** 长度类工具的计量单位口径。 */
export type LengthUnit = 'mm' | 'cm';

export interface Point {
  x: number;
  y: number;
}

/** 台次记录：三种取数形态（只读视图 / 文件投递 / 排台接口）必须归一到这一种结构。 */
export interface CaseRecord {
  case_id: string;
  encounter_no: string;
  patient_id: string;
  dept_code: string;
  operation_level: string;
  body_part: string;
  scheduled_at: string;
  surgeon_code: string;
  surgeon_name: string;
  /** 明细默认不导出（R7）。 */
  patient_name?: string;
  status: CaseStatus | string;
}

/** 单个实例（层）的归档元数据。 */
export interface InstanceMetadata {
  sopInstanceUid?: string;
  seriesInstanceUid?: string;
  instanceNumber?: number;
  /** 视口层号；缺省时按 InstanceNumber 兜底。 */
  frameNumber?: number;
}

/** 序列级归档元数据。 */
export interface SeriesMetadata {
  seriesInstanceUid?: string;
  studyInstanceUid?: string;
  patientId?: string;
  modality?: string;
  seriesDescription?: string;
  /** 原始字节的 base64 形态（归档以 GB18030 投递时的留存）。 */
  seriesDescriptionRawBase64?: string;
  seriesDescriptionEncoding?: string;
  /** 描述文本解码失败时的原字节十六进制前缀（排查用；解码成功时不出现）。 */
  seriesDescriptionHexPrefix?: string;
  /**
   * 关键字段缺失清单（`seriesInstanceUid` / `sopInstanceUid`）。
   * 空数组表示该序列可调起；非空表示缺什么就写什么，不静默丢弃。
   */
  missingFields: string[];
  numberOfInstances?: number;
  rows?: number;
  columns?: number;
  pixelSpacing?: number[];
  /** 窗位（DICOM VM 1-n，多窗位时为数组）。 */
  windowCenter?: number[];
  /** 窗宽（DICOM VM 1-n，多窗位时为数组）。 */
  windowWidth?: number[];
  sliceThickness?: number;
  bitsAllocated?: number;
  instances: InstanceMetadata[];
}

/**
 * 窗宽窗位多值时取主值（第一个）供显示与计算使用。
 * DICOM 的 WindowCenter / WindowWidth 基数是 1-n，多窗位序列（如双能量）会出现多组。
 */
export function primaryWindowValue(values: number[] | undefined): number | undefined {
  return values && values.length > 0 ? values[0] : undefined;
}

/**
 * 单位换算路径。
 * - `none`：未发生换算。同一台次内长度单位混用（mm / cm）时属**口径冲突**，
 *   显式失败并标 none，不静默换算——Excel 与 PPT 记不住的正是这一层。
 * - `revision`：仅允许发生在**同一测量的历史版本之间**的显式换算，
 *   换算来源与去向写进 `unit_coercion` 与 `revision_note`。
 */
export type CoercionPath = 'none' | 'revision';

/** 单位换算留痕：换算来源、去向与换算前后的测值。 */
export interface UnitCoercion {
  coercion_path: CoercionPath;
  from_unit: string;
  to_unit: string;
  /** 换算前的测值（无值时为 null）。 */
  from_value: number | null;
  /** 换算后的测值。 */
  to_value: number | null;
  from_revision: number;
  to_revision: number;
  /** 面向审计的换算说明。 */
  note: string;
}

/**
 * 单位口径冲突明细：显式失败时给出**冲突的两条单位与各自测值**，
 * 便于术者一眼看清是哪两条记录打架，而不是只丢一句「单位不一致」。
 */
export interface UnitConflictDetail {
  /** 基准测量的标识（台次内首条长度类测量）。 */
  base_measurement_id: string;
  base_unit: string;
  base_value: number | null;
  /** 与基准冲突的测量。 */
  measurement_id: string;
  unit: string;
  value: number | null;
}

/** 测量记录：影像里的数 → 方案条目的事实来源。 */
export interface MeasurementRecord {
  measurement_id: string;
  tool_name: ToolName;
  points: Point[];
  unit: string;
  /** 供人工识别的参数名，缺省时由工具类型推导。 */
  param_name?: string;
  length?: number;
  shortest_diameter?: number;
  longest_diameter?: number;
  study_instance_uid?: string;
  reference_series_uid?: string;
  sop_instance_uid?: string;
  frame_number?: number;
  display_set_instance_uid?: string;
  created_by: string;
  created_at: string;
  revision: number;
  /** 单位换算留痕（仅同一测量的历史版本之间换算时出现）。 */
  unit_coercion?: UnitCoercion;
  /** 版本说明：换算来源与去向写在这里，供内审调阅。 */
  revision_note?: string;
}

/**
 * 几何结果快照（挂在方案条目上）。
 *
 * 为什么要有这一份快照：`elliptical_roi` 会被拆成「长径」「短径」两条条目，
 * 单看某一条只知道其中一个数，看不出这是一次 ROI 测量；`bidirectional` 只给一个角度，
 * 看不出生这条是两条线段的夹角。方案卡要能**重现测量方式**，
 * 就必须把一次测量的全部几何结果原样带在条目上。
 */
export interface EntryGeometry {
  /** 长度（length / arrow 工具）。 */
  length?: number;
  /** 椭圆 ROI 短径。 */
  shortest_diameter?: number;
  /** 椭圆 ROI 长径。 */
  longest_diameter?: number;
  /** 双向夹角（度）。 */
  angle_deg?: number;
  /** 方向角（度，arrow 工具）。 */
  direction_deg?: number;
}

/** 判定结论。 */
export type RuleVerdict = 'satisfied' | 'degraded' | 'rejected' | 'not_applicable';

/**
 * 依据指针：文件 + 文号 + 条款 + 原文摘录。
 *
 * `pointer` 是一行可读的完整指针，格式与 `tests/gold/` 里的 `expected_basis` 一致
 * （「文件 · 文号 · 条款」），所以条目上的依据可以直接和金标准逐字比对，
 * 不必另写一套对得上的说法。
 */
export interface BasisPointer {
  /** 依据文件（仓库内相对路径）；工程不变量为空串。 */
  basis_file: string;
  /** 文号；工程不变量为空串。 */
  basis_doc_number: string;
  /** 条款（如「十五、病历管理制度第 4 条」）；工程不变量为 spec 出处。 */
  basis_clause: string;
  /** 原文摘录（逐字核对自 `domain/corpus/`）。 */
  basis_text: string;
  /** 一行完整指针。 */
  pointer: string;
}

/** 规则元数据（依据登记表的一行）。 */
export interface RuleBasis {
  rule_id: string;
  title: string;
  /** 判定算子。 */
  operator: string;
  /** 可判定性。 */
  decidability: string;
  /** 是否经验推断（无官方条款覆盖）。 */
  empirical: boolean;
  /** 依据指针（一条规则可能引用多个条款）。 */
  basis: BasisPointer[];
}

/** 方案条目上命中的规则与依据指针。 */
export interface EntryBasisRef {
  rule_id: string;
  title: string;
  operator: string;
  decidability: string;
  empirical: boolean;
  /** 本条目上的判定结论。 */
  verdict: RuleVerdict;
  /** 本条目上的判定说明（写清为什么落这一档）。 */
  detail: string;
  /** 命中的依据指针。 */
  basis: BasisPointer[];
}

/** 方案条目：每行都要能点回归档。 */
export interface PlanEntry {
  param_name: string;
  value: number | null;
  unit: string;
  tool_name: ToolName;
  study_instance_uid: string;
  series_instance_uid: string;
  sop_instance_uid: string;
  frame_number: number | null;
  granularity: Granularity;
  /** 降级原因或补充说明；待补条目写清缺什么。 */
  note: string;
  measurement_id: string;
  revision: number;
  /** 几何结果快照（使方案卡能重现测量方式）。 */
  geometry: EntryGeometry;
  /** 命中的规则与依据指针（使每条方案条目可回溯判定来源）。 */
  basis_refs: EntryBasisRef[];
  /**
   * 本条目判定时所用的判据版本（`rv-0001` 形态）。
   *
   * 规则会改。条目上带着这个版本号，内审调阅时才能回答
   * 「这一版是按哪版规则判的」——只记「判过了」不算数。
   */
  rule_set_version?: string;
}

/** 方案对象（版本链上的某一版）。 */
export interface SurgeryPlan {
  case_id: string;
  encounter_no: string;
  plan_version: number;
  status: PlanStatus;
  entries: PlanEntry[];
  confirmed_by?: string;
  confirmed_at?: string;
  idempotency_key: string;
}
