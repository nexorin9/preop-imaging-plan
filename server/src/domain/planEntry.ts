/**
 * 测量记录 → 方案条目的转换（spec.md §2.4）。
 *
 * 这一步是影像里的数变成能挂回台次的方案条目的转换点：
 * 每条条目都要带序列 UID、实例 UID、层号、单位、参数名、证据粒度、
 * **几何结果快照**与**命中条款的依据指针**。
 *
 * 最后两项是本任务补上的：
 * - 几何结果快照：ROI 被拆成「长径 / 短径」两条条目后，单看一条不知道这是一次
 *   ROI 测量；带上快照，方案卡才能**重现测量方式**。
 * - 依据指针：每条条目都要说清「按哪条规则、哪份文件、哪条条款判的」，
 *   否则「这条测量值从哪来」只能靠回忆。
 *
 * 失败不静默改数据：绑定不上或口径冲突的测量不会被丢弃，而是产出一条
 * granularity=待补 的条目，写清缺什么、依据哪条规则。
 */

import type { ArchiveIndex } from '../dicomweb/metadata.ts';
import { describeMissingFields } from '../dicomweb/metadata.ts';
import {
  GeometryError,
  LENGTH_TOOLS,
  measureAngle,
  measureDirection,
  measureLength,
  measureRoi,
  resolveLengthUnit,
} from '../measurements/geometry.ts';
import { determineEvidenceGranularity, granularityLabel } from '../measurements/granularity.ts';
import { currentRuleSetVersionLabel } from '../rules/version.ts';
import { checkPatientIdentity } from './binding.ts';
import type { ManualAssignment } from './binding.ts';
import { entryBasisRef } from './ruleBasis.ts';
import type {
  CaseRecord,
  EntryBasisRef,
  EntryGeometry,
  Granularity,
  MeasurementRecord,
  PlanEntry,
  ToolName,
} from './types.ts';

export interface PlanWarning {
  code: string;
  message: string;
  measurement_id?: string;
}

export interface EntryBuildOutcome {
  entries: PlanEntry[];
  warnings: PlanWarning[];
  /** 本台次长度类测量的基准单位。 */
  case_unit: string;
  /**
   * 待人工指定的条目（患者标识对不上时）。
   *
   * 这些条目**不自动绑定**到任何序列——测值可能量在别人的片子上，
   * 宁可留空等人工指定，也不把错人的数据挂到本台次方案里。
   */
  manual_assignments: ManualAssignment[];
}

/** 允许的台次状态取值。 */
export const CASE_STATUSES = ['scheduled', 'in_progress', 'confirmed', 'cancelled'] as const;

/** 工具缺省参数名。 */
const DEFAULT_PARAM_NAMES: Record<ToolName, string> = {
  length: '长度',
  arrow: '方向标记',
  bidirectional: '夹角',
  elliptical_roi: 'ROI',
};

interface Binding {
  granularity: Granularity;
  study_uid: string;
  series_uid: string;
  sop_uid: string;
  frame_number: number | null;
  note: string;
  /** 非空表示绑定失败，条目落「待补」。 */
  error?: string;
  /**
   * 层号与所引实例号不一致时的交叉校验结果（工程不变量 E6）。
   * `authoritative_frame_number` 是归档侧的层号，条目按它落盘，不静默取其一。
   */
  frame_check?: {
    declared_frame_number: number;
    authoritative_frame_number: number;
    message: string;
  };
}

function unboundBinding(message: string): Binding {
  return {
    granularity: 'unbound',
    study_uid: '',
    series_uid: '',
    sop_uid: '',
    frame_number: null,
    note: '',
    error: message,
  };
}

/**
 * 绑定链解析：measurement → 序列 / 实例 / 层号。
 * 缺层号则粒度降为序列级（不假装更精确），绑定不上则条目落「待补」。
 *
 * 粒度判定本身不在这里写死，统一走 `measurements/granularity.ts`
 * （唯一真源）——方案条目、CSV 导出、方案卡、界面四处取同一份判定与文案。
 */
export function resolveBinding(measurement: MeasurementRecord, archive: ArchiveIndex): Binding {
  const sopUid = measurement.sop_instance_uid ?? '';
  const refSeriesUid = measurement.reference_series_uid ?? '';
  let studyUid = measurement.study_instance_uid ?? '';
  let seriesUid = refSeriesUid;

  if (sopUid) {
    const found = archive.instanceBySop.get(sopUid);
    if (!found) {
      return unboundBinding(`所引实例 SOPInstanceUID 未在归档清单中找到（${sopUid}）`);
    }
    if (!found.seriesUid) {
      const missing = describeMissingFields(archive.missingFields) || 'SeriesInstanceUID';
      return unboundBinding(
        `所引实例所属序列缺 ${missing}（归档清单中有 ${archive.unloadableCount} 条不可调起序列），该序列不可调起`,
      );
    }
    if (refSeriesUid && refSeriesUid !== found.seriesUid) {
      return unboundBinding('所引实例不属于所引序列，绑定键相互矛盾');
    }
    seriesUid = found.seriesUid;
    const series = archive.seriesByUid.get(seriesUid);
    if (!studyUid && series?.studyInstanceUid) {
      studyUid = series.studyInstanceUid;
    }
    // 层号只认测量记录自带的 frame_number：视口层号与 DICOM InstanceNumber 不是同一口径，
    // 拿 InstanceNumber 兜底属于「假装更精确」，宁可粗一点也不要给一个看似精确的假依据。
    //
    // 唯一例外是**交叉校验**：记录上的层号与归档里该实例的层号对不上时，
    // 按归档侧的层号落盘并给出告警（工程不变量 E6），不得静默取其一。
    const declaredFrameNumber = measurement.frame_number ?? null;
    const authoritativeFrameNumber = found.instance.frameNumber ?? found.instance.instanceNumber ?? null;
    let frameNumber = declaredFrameNumber;
    let frameCheck: Binding['frame_check'];
    if (
      declaredFrameNumber !== null &&
      authoritativeFrameNumber !== null &&
      declaredFrameNumber !== authoritativeFrameNumber
    ) {
      frameNumber = authoritativeFrameNumber;
      frameCheck = {
        declared_frame_number: declaredFrameNumber,
        authoritative_frame_number: authoritativeFrameNumber,
        message: `层号 ${declaredFrameNumber} 与所引实例的层号 ${authoritativeFrameNumber} 不一致，已按所引实例的层号落盘`,
      };
    }
    const evidence = determineEvidenceGranularity({
      frame_number: frameNumber,
      reference_series_uid: seriesUid,
      sop_instance_uid: sopUid,
    });
    return {
      granularity: evidence.granularity,
      study_uid: studyUid,
      series_uid: seriesUid,
      sop_uid: sopUid,
      frame_number: evidence.granularity === 'instance' ? frameNumber : null,
      note: evidence.degrade_note,
      frame_check: frameCheck,
    };
  }

  if (seriesUid) {
    const series = archive.seriesByUid.get(seriesUid);
    if (!series) {
      return unboundBinding('所引序列 UID 未在归档清单中匹配到');
    }
    if (!studyUid && series.studyInstanceUid) {
      studyUid = series.studyInstanceUid;
    }
    const evidence = determineEvidenceGranularity({
      frame_number: null,
      reference_series_uid: seriesUid,
      sop_instance_uid: '',
    });
    return {
      granularity: evidence.granularity,
      study_uid: studyUid,
      series_uid: seriesUid,
      sop_uid: '',
      frame_number: null,
      note: evidence.degrade_note,
    };
  }

  const evidence = determineEvidenceGranularity({});
  return unboundBinding(evidence.degrade_note);
}

/**
 * 条目的依据引用：R1（绑定到具体影像序列或实例）。
 *
 * 判据来自 spec.md §5 规则表：R1 要求条目必须绑定到具体影像序列或实例，
 * UID 经 QIDO-RS 存在性校验，缺则拒判并入待补清单。
 * 序列级条目**满足 R1 但降级**（R1 允许绑到序列），待补条目**违反 R1**。
 *
 * `suffix` 写的是这条依据之外的补充事实（如「测值因单位口径冲突未落盘」），
 * 补在同一句里，免得读条目的人要在两句之间自己对。
 */
function bindingBasis(
  binding: Binding,
  granularity: Granularity,
  suffix = '',
): EntryBasisRef {
  const tail = suffix === '' ? '' : `；${suffix}`;
  if (binding.error) {
    return entryBasisRef('R1', 'rejected', `未绑定到具体影像序列或实例：${binding.error}${tail}`);
  }
  if (granularity === 'instance') {
    return entryBasisRef(
      'R1',
      'satisfied',
      `已绑定到实例 ${binding.sop_uid}（序列 ${binding.series_uid} · 层 ${binding.frame_number}），可点回归档${tail}`,
    );
  }
  if (granularity === 'series') {
    return entryBasisRef(
      'R1',
      'degraded',
      `已绑定到序列 ${binding.series_uid}，但未定位到具体层：${binding.note}${tail}`,
    );
  }
  return entryBasisRef('R1', 'rejected', `未绑定到具体影像序列或实例：${binding.note}${tail}`);
}

/** 几何结果快照的可读摘要（CSV 与方案卡共用）。 */
export function geometrySummary(geometry: EntryGeometry, unit: string): string {
  const parts: string[] = [];
  if (geometry.length !== undefined) {
    parts.push(`长 ${geometry.length}${unit}`);
  }
  if (geometry.longest_diameter !== undefined) {
    parts.push(`长径 ${geometry.longest_diameter}${unit}`);
  }
  if (geometry.shortest_diameter !== undefined) {
    parts.push(`短径 ${geometry.shortest_diameter}${unit}`);
  }
  if (geometry.angle_deg !== undefined) {
    parts.push(`夹角 ${geometry.angle_deg}°`);
  }
  if (geometry.direction_deg !== undefined) {
    parts.push(`方向 ${geometry.direction_deg}°`);
  }
  return parts.join(' · ');
}


/**
 * 构建方案条目。
 * 单位口径冲突与绑定失败的测量都落「待补」条目，不静默丢弃、不静默换算。
 */
export function buildPlanEntries(
  caseRecord: CaseRecord,
  measurements: MeasurementRecord[],
  archive: ArchiveIndex,
): EntryBuildOutcome {
  const warnings: PlanWarning[] = [];
  const entries: PlanEntry[] = [];
  const manualAssignments: ManualAssignment[] = [];

  /**
   * 本次构建用的判据版本标签——**一次构建取一次**。
   *
   * 判据版本是「构建时正在用的那版规则」，同一次构建里的所有条目必然是同一个；
   * 每条条目都重算一次指纹是纯浪费（指纹要读盘 + 哈希，
   * 5000 条条目就是 5000 次读盘，实测把序列化耗时从 6 ms 拖到 220 ms）。
   * 所以标签在构建开始时取一次，由下面的 `baseEntry` 闭包带着走。
   */
  const ruleSetVersion = currentRuleSetVersionLabel();

  /** 构造一条方案条目（闭包：带着本次构建的判据版本标签）。 */
  function baseEntry(
    measurement: MeasurementRecord,
    binding: Binding,
    paramName: string,
    value: number | null,
    unit: string,
    note: string,
    granularityOverride?: Granularity,
    geometry: EntryGeometry = {},
    basisRefs?: EntryBasisRef[],
  ): PlanEntry {
    const granularity = granularityOverride ?? binding.granularity;
    return {
      param_name: paramName,
      value,
      unit,
      tool_name: measurement.tool_name,
      study_instance_uid: binding.study_uid,
      series_instance_uid: binding.series_uid,
      sop_instance_uid: binding.sop_uid,
      frame_number: binding.frame_number,
      granularity,
      note: note || binding.note,
      measurement_id: measurement.measurement_id,
      revision: measurement.revision,
      geometry,
      // 显式传入的依据优先；没传（或传了空数组）时按绑定结果补 R1 判定依据。
      basis_refs:
        basisRefs && basisRefs.length > 0 ? basisRefs : [bindingBasis(binding, granularity)],
      // 判据版本：这条条目落盘时用的是哪一版规则（内审调阅要能回答「按哪版判的」）。
      rule_set_version: ruleSetVersion,
    };
  }

  if (!CASE_STATUSES.includes(caseRecord.status as (typeof CASE_STATUSES)[number])) {
    warnings.push({
      code: 'CASE_STATUS_INVALID',
      message: `台次状态值「${caseRecord.status}」不在允许取值内（${CASE_STATUSES.join(' / ')}），按未知状态处理，不参与状态推进`,
    });
  }

  const unitResolution = resolveLengthUnit(measurements);
  const conflictIds = new Map(unitResolution.conflicts.map((m) => [m.measurement_id, m]));

  for (const measurement of measurements) {
    const conflict = conflictIds.get(measurement.measurement_id);
    if (conflict) {
      warnings.push({
        code: 'UNIT_CONFLICT',
        measurement_id: measurement.measurement_id,
        message: `单位口径冲突：本台次长度类测量以首条 ${measurements[0]?.measurement_id ?? ''} 的 ${unitResolution.unit} 为准，本条记为 ${conflict.unit}，未静默换算（coercion_path=none）`,
      });
      const conflictBinding = resolveBinding(measurement, archive);
      entries.push(
        baseEntry(
          measurement,
          conflictBinding,
          measurement.param_name ?? DEFAULT_PARAM_NAMES[measurement.tool_name],
          null,
          measurement.unit,
          `单位口径冲突：基准 ${unitResolution.unit}，本条 ${measurement.unit}，需人工确认后重录`,
          'unbound',
          {},
          [
            bindingBasis(
              conflictBinding,
              conflictBinding.granularity,
              '本条测值因单位口径冲突未落盘，按待补处理',
            ),
            entryBasisRef(
              'U1',
              'rejected',
              `本台次长度单位口径冲突（基准 ${unitResolution.unit}，本条 ${measurement.unit}），本条测值未落盘，未静默换算`,
            ),
          ],
        ),
      );
      continue;
    }

    const binding = resolveBinding(measurement, archive);
    if (binding.error) {
      warnings.push({
        code: 'BINDING_UNRESOLVED',
        measurement_id: measurement.measurement_id,
        message: binding.error,
      });
      entries.push(
        baseEntry(
          measurement,
          binding,
          measurement.param_name ?? DEFAULT_PARAM_NAMES[measurement.tool_name],
          null,
          measurement.unit,
          binding.error,
        ),
      );
      continue;
    }

    // 身份查对闸口（R5）：所引序列的 PatientID 与台次身份锚点必须逐字相等。
    // 对不上就是**串台或取到别次住院的影像**——此时既不自动绑定、也不模糊命中，
    // 而是产出「待人工指定」条目 + 候选列表，等人指定正确序列。
    //
    // 条目上挂 **R1**（方案条目必须绑定到具体影像序列或实例——这条 UID 指的
    // 不是本台次患者的影像，绑定不成立）；「查对制度第 2 条」这条**身份查对依据**
    // 挂在待人工指定记录上（manual_assignments[].basis），两者分工与人工标注金标准
    // （tests/gold/ 的 GOLD-N011 / GOLD-N012）一致。
    const identity = checkPatientIdentity(caseRecord, archive, binding.series_uid);
    if (identity.status === 'mismatch') {
      const message = identity.error?.message ?? '所引序列的患者标识与台次不一致';
      warnings.push({
        code: 'PATIENT_MISMATCH',
        measurement_id: measurement.measurement_id,
        message,
      });
      entries.push(
        baseEntry(
          measurement,
          // 引用三元组一并清空：这条 UID 指向的是**别人**的影像，
          // 留在方案卡 / CSV 上会被读成「本台次方案引用了这一层」。
          // 实际引用的是哪条序列，记在待人工指定记录里（manual_assignments）。
          {
            granularity: 'unbound',
            study_uid: '',
            series_uid: '',
            sop_uid: '',
            frame_number: null,
            note: '',
            error: message,
          },
          measurement.param_name ?? DEFAULT_PARAM_NAMES[measurement.tool_name],
          null,
          measurement.unit,
          `待人工指定：${message}`,
          'unbound',
          {},
          [entryBasisRef('R1', 'rejected', `未绑定到本台次患者的影像序列：${message}`)],
        ),
      );
      manualAssignments.push({
        measurement_id: measurement.measurement_id,
        expected_patient_id: identity.expected_patient_id,
        actual_patient_id: identity.actual_patient_id ?? '',
        series_instance_uid: binding.series_uid,
        message,
        candidates: identity.candidates,
        basis: identity.error?.basis ?? [],
      });
      continue;
    }

    // 层号交叉校验（工程不变量 E6）：记录上的层号与归档里该实例的层号对不上，
    // 按归档侧的层号落盘并告警，不静默取其一。
    // 每条条目都先挂上 R1（绑定可追溯），命中的其他规则往后追加。
    const basisRefs: EntryBasisRef[] = [bindingBasis(binding, binding.granularity)];
    if (binding.frame_check) {
      warnings.push({
        code: 'FRAME_MISMATCH',
        measurement_id: measurement.measurement_id,
        message: binding.frame_check.message,
      });
      basisRefs.push(
        entryBasisRef(
          'E6',
          'degraded',
          binding.frame_check.message,
        ),
      );
    }

    const paramBase = measurement.param_name ?? DEFAULT_PARAM_NAMES[measurement.tool_name];
    try {
      switch (measurement.tool_name) {
        case 'length': {
          const value = measureLength(measurement.points);
          entries.push(
            baseEntry(measurement, binding, paramBase, value, measurement.unit, '', undefined, { length: value }, basisRefs),
          );
          break;
        }
        case 'arrow': {
          const value = measureLength(measurement.points);
          const direction = measureDirection(measurement.points);
          entries.push(
            baseEntry(
              measurement,
              binding,
              paramBase,
              value,
              measurement.unit,
              `方向角 ${direction}°`,
              undefined,
              { length: value, direction_deg: direction },
              basisRefs,
            ),
          );
          break;
        }
        case 'bidirectional': {
          const value = measureAngle(measurement.points);
          entries.push(
            baseEntry(measurement, binding, paramBase, value, '°', '', undefined, { angle_deg: value }, basisRefs),
          );
          break;
        }
        case 'elliptical_roi': {
          const roi = measureRoi(measurement.points);
          const degenerate = roi.shape === 'degenerate' ? `；${roi.note}` : '';
          // 长径与短径两条条目带同一份几何快照：单看一条也知道这是一次 ROI 测量。
          const roiGeometry: EntryGeometry = {
            longest_diameter: roi.longest,
            shortest_diameter: roi.shortest,
          };
          entries.push(
            baseEntry(
              measurement,
              binding,
              `${paramBase}长径`,
              roi.longest,
              measurement.unit,
              degenerate,
              undefined,
              roiGeometry,
              basisRefs,
            ),
            baseEntry(
              measurement,
              binding,
              `${paramBase}短径`,
              roi.shortest,
              measurement.unit,
              degenerate,
              undefined,
              roiGeometry,
              basisRefs,
            ),
          );
          break;
        }
        default: {
          entries.push(
            baseEntry(
              measurement,
              binding,
              paramBase,
              null,
              measurement.unit,
              `未知测量工具 ${String(measurement.tool_name)}`,
              'unbound',
            ),
          );
        }
      }
    } catch (error) {
      const message =
        error instanceof GeometryError ? `${error.code}：${error.message}` : `几何算子异常：${String(error)}`;
      warnings.push({
        code: 'GEOMETRY_FAILED',
        measurement_id: measurement.measurement_id,
        message,
      });
      entries.push(baseEntry(measurement, binding, paramBase, null, measurement.unit, message, 'unbound'));
    }
  }

  return {
    entries,
    warnings,
    case_unit: unitResolution.unit ?? '',
    manual_assignments: manualAssignments,
  };
}

/** 幂等键：plan/{case_id}/{plan_version}。 */
export function planIdempotencyKey(caseId: string, planVersion: number): string {
  return `plan/${caseId}/${planVersion}`;
}

/**
 * CSV 列序（方案卡、导出、审计三处共用同一口径）。
 *
 * 前 12 列是竖切起就定下的固定列序（既有断言按前缀匹配），新增列一律**追加在末尾**，
 * 不动既有列的位置：引用三元组补 study_instance_uid，依据指针与几何快照各占一列，
 * 判据版本（rule_set_version）再占一列。
 */
export const PLAN_ENTRY_CSV_COLUMNS = [
  'param_name',
  'value',
  'unit',
  'tool_name',
  'series_instance_uid',
  'sop_instance_uid',
  'frame_number',
  'granularity',
  'granularity_code',
  'measurement_id',
  'revision',
  'note',
  'study_instance_uid',
  'basis_rule_ids',
  'basis_pointer',
  'geometry',
  'rule_set_version',
] as const;

function csvField(value: unknown): string {
  const text = value === undefined || value === null ? '' : String(value);
  if (/[",\n\r]/.test(text) || text !== text.trim()) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/** 方案条目序列化为 CSV（供竖切与后续导出复用）。 */
export function toCsv(entries: PlanEntry[]): string {
  const lines: string[] = [PLAN_ENTRY_CSV_COLUMNS.join(',')];
  for (const entry of entries) {
    const basisRefs = entry.basis_refs ?? [];
    lines.push(
      [
        entry.param_name,
        entry.value ?? '',
        entry.unit,
        entry.tool_name,
        entry.series_instance_uid,
        entry.sop_instance_uid,
        entry.frame_number ?? '',
        granularityLabel(entry.granularity),
        entry.granularity,
        entry.measurement_id,
        entry.revision,
        entry.note,
        entry.study_instance_uid,
        basisRefs.map((ref) => ref.rule_id).join(';'),
        basisRefs
          .flatMap((ref) => ref.basis.map((item) => item.pointer))
          .join(' | '),
        geometrySummary(entry.geometry ?? {}, entry.unit),
        entry.rule_set_version ?? '',
      ]
        .map(csvField)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}
