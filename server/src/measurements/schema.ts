/**
 * 测量记录 schema（spec.md §2.3；字段口径沿用源产品 `MEASUREMENT_SCHEMA_KEYS`）。
 *
 * 源产品主路径位置：`github_ref/viewers/platform/core/src/services/index.ts`
 * 第 1 行 `import MeasurementService from './MeasurementService'`、第 28 行导出——
 * 测量服务是源产品服务注册表的一等公民，本产品的测量记录是**方案条目的事实来源**，
 * 字段口径逐字沿用（见 spec.md §2.3 与 `## 开源对照`）。
 *
 * 本模块解决三件在 Excel + PPT 里记不住的事：
 * 1. **测值可重算**：记录自带几何算子产出的 length / shortest_diameter / longest_diameter，
 *    而不是只留一张截图上的数字。
 * 2. **单位口径显式失败**：同一台次内 mm 与 cm 混用时**不静默换算**，
 *    产出显式失败（`UNIT_CONFLICT`，`coercion_path=none`）并给出冲突的两条单位与各自测值。
 * 3. **换算只在历史版本之间发生**：唯一允许的换算路径是**同一测量的相邻版本之间**，
 *    换算来源与去向写进 `unit_coercion` 与 `revision_note`，供内审调阅。
 *
 * 坐标口径：`points` 恒为**物理坐标（毫米）**，与采集端像素→毫米换算后的结果一致；
 * 单位换算只作用于**测值与 unit 字段**，不改动 points。
 */

import type {
  CoercionPath,
  LengthUnit,
  MeasurementRecord,
  Point,
  ToolName,
  UnitCoercion,
  UnitConflictDetail,
} from '../domain/types.ts';
import {
  GeometryError,
  LENGTH_TOOLS,
  measureAngle,
  measureLength,
  measureRoi,
  measurementPrimaryValue,
  resolveLengthUnit,
} from './geometry.ts';

/**
 * 测量记录字段口径（沿用源产品 `MEASUREMENT_SCHEMA_KEYS`，顺序即序列化顺序）。
 * 与 spec.md §2.3 一一对应。
 */
export const MEASUREMENT_SCHEMA_KEYS = [
  'measurement_id',
  'tool_name',
  'points',
  'unit',
  'length',
  'shortest_diameter',
  'longest_diameter',
  'study_instance_uid',
  'reference_series_uid',
  'sop_instance_uid',
  'frame_number',
  'display_set_instance_uid',
  'created_by',
  'created_at',
  'revision',
] as const;

export type MeasurementSchemaKey = (typeof MEASUREMENT_SCHEMA_KEYS)[number];

/** 测量工具取值。 */
export const TOOL_NAMES = ['length', 'bidirectional', 'arrow', 'elliptical_roi'] as const;

/** 长度类单位。 */
export const LENGTH_UNITS = ['mm', 'cm'] as const;

/** 角度类单位。 */
export const ANGULAR_UNITS = ['°'] as const;

/** 各类工具的最少点数：不足即拒绝，不产生 NaN 测值。 */
export const MIN_POINTS_BY_TOOL: Record<ToolName, number> = {
  length: 2,
  arrow: 2,
  elliptical_roi: 2,
  bidirectional: 4,
};

/**
 * 单位写法归一表：院内常见中文写法与符号写法收敛到口径表，
 * 避免「毫米 / mm / MM」被当成三种口径误判成冲突。
 */
export const UNIT_ALIASES: Record<string, LengthUnit | '°'> = {
  mm: 'mm',
  毫米: 'mm',
  公厘: 'mm',
  cm: 'cm',
  厘米: 'cm',
  '°': '°',
  度: '°',
  deg: '°',
};

/** 单位归一：去空格、大小写归一、别名映射；未知写法原样返回（交由校验报错）。 */
export function normalizeUnit(raw: string): string {
  const text = String(raw ?? '').trim();
  if (text === '') {
    return '';
  }
  if (text === '°') {
    return '°';
  }
  const lower = text.toLowerCase();
  return UNIT_ALIASES[lower] ?? UNIT_ALIASES[text] ?? text;
}

/** 单位换算系数：mm ↔ cm。 */
const UNIT_FACTORS: Record<string, number> = {
  'mm→cm': 0.1,
  'cm→mm': 10,
};

/** 测量记录的构造入参（缺省字段由本模块补齐并算出几何结果）。 */
export interface CreateMeasurementInput {
  measurement_id: string;
  tool_name: ToolName;
  points: Point[];
  unit: string;
  param_name?: string;
  study_instance_uid?: string;
  reference_series_uid?: string;
  sop_instance_uid?: string;
  frame_number?: number;
  display_set_instance_uid?: string;
  created_by: string;
  created_at?: string;
  revision?: number;
}

/** 校验问题：一条一个问题，字段与原因写清，不给笼统的「不通过」。 */
export interface MeasurementValidationIssue {
  code: string;
  field: string;
  message: string;
}

export interface MeasurementValidationResult {
  ok: boolean;
  issues: MeasurementValidationIssue[];
}

/** 显式失败：单位口径冲突。 */
export class UnitConflictError extends Error {
  readonly code = 'UNIT_CONFLICT';
  readonly coercion_path: CoercionPath = 'none';
  readonly details: UnitConflictDetail[];

  constructor(details: UnitConflictDetail[], baseUnit: string) {
    const pairs = details
      .map(
        (d) =>
          `${d.base_measurement_id}=${d.base_value ?? '—'}${d.base_unit} ↔ ${d.measurement_id}=${d.value ?? '—'}${d.unit}`,
      )
      .join('；');
    super(`单位口径冲突：本台次长度类测量以 ${baseUnit} 为准，另混入其它单位（${pairs}），未静默换算（coercion_path=none）`);
    this.name = 'UnitConflictError';
    this.details = details;
  }
}

/** 显式失败：单位换算路径不合法。 */
export class UnitCoercionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'UnitCoercionError';
    this.code = code;
  }
}

/**
 * 校验一条测量记录。
 *
 * 拒绝的口径（都给出可读原因，不产生 NaN 测值）：
 * - 标识 / 工具 / 单位缺失或取值非法；
 * - 点数不足（少于 2 个点，双向少于 4 个点）；
 * - 坐标非有限值；
 * - 测值非有限或为负；
 * - ROI 短径大于长径；
 * - 层号非正整数；
 * - 版本号不是正整数。
 */
export function validateMeasurementRecord(record: Partial<MeasurementRecord>): MeasurementValidationResult {
  const issues: MeasurementValidationIssue[] = [];

  if (!record.measurement_id || String(record.measurement_id).trim() === '') {
    issues.push({ code: 'MEASUREMENT_ID_MISSING', field: 'measurement_id', message: '缺测量标识（measurement_id）' });
  }

  const tool = record.tool_name;
  if (!tool || !(TOOL_NAMES as readonly string[]).includes(tool)) {
    issues.push({
      code: 'TOOL_NAME_INVALID',
      field: 'tool_name',
      message: `测量工具取值「${String(tool)}」不在允许取值内（${TOOL_NAMES.join(' / ')}）`,
    });
  }

  const minPoints = tool && (TOOL_NAMES as readonly string[]).includes(tool) ? MIN_POINTS_BY_TOOL[tool] : 2;
  const points = record.points;
  if (!Array.isArray(points)) {
    issues.push({ code: 'MEASUREMENT_POINTS_MISSING', field: 'points', message: '缺测量点位（points）' });
  } else if (points.length < minPoints) {
    issues.push({
      code: 'MEASUREMENT_POINTS_INSUFFICIENT',
      field: 'points',
      message: `${tool ?? '测量'}至少需要 ${minPoints} 个点，实际 ${points.length} 个`,
    });
  } else {
    const badIndex = points.findIndex((p) => !Number.isFinite(p?.x) || !Number.isFinite(p?.y));
    if (badIndex >= 0) {
      issues.push({
        code: 'MEASUREMENT_POINT_INVALID',
        field: 'points',
        message: `第 ${badIndex + 1} 个点坐标非有限值`,
      });
    }
  }

  const unit = normalizeUnit(record.unit ?? '');
  if (unit === '') {
    issues.push({ code: 'MEASUREMENT_UNIT_MISSING', field: 'unit', message: '缺计量单位（unit）' });
  } else if (tool === 'bidirectional') {
    if (!(ANGULAR_UNITS as readonly string[]).includes(unit)) {
      issues.push({
        code: 'MEASUREMENT_UNIT_INVALID',
        field: 'unit',
        message: `夹角测量的单位应为 ${ANGULAR_UNITS.join(' / ')}，实际「${String(record.unit)}」`,
      });
    }
  } else if (tool && (TOOL_NAMES as readonly string[]).includes(tool)) {
    if (!(LENGTH_UNITS as readonly string[]).includes(unit)) {
      issues.push({
        code: 'MEASUREMENT_UNIT_INVALID',
        field: 'unit',
        message: `长度类测量的单位应为 ${LENGTH_UNITS.join(' / ')}，实际「${String(record.unit)}」`,
      });
    }
  }

  for (const field of ['length', 'shortest_diameter', 'longest_diameter'] as const) {
    const value = record[field];
    if (value === undefined || value === null) {
      continue;
    }
    if (!Number.isFinite(value)) {
      issues.push({ code: 'MEASUREMENT_VALUE_INVALID', field, message: `${field} 不是有限数值（不得出现 NaN）` });
    } else if (value < 0) {
      issues.push({ code: 'MEASUREMENT_VALUE_NEGATIVE', field, message: `${field} 为负值 ${value}` });
    }
  }

  if (
    record.shortest_diameter !== undefined &&
    record.longest_diameter !== undefined &&
    record.shortest_diameter > record.longest_diameter
  ) {
    issues.push({
      code: 'MEASUREMENT_ROI_INVERTED',
      field: 'shortest_diameter',
      message: `ROI 短径 ${record.shortest_diameter} 大于长径 ${record.longest_diameter}`,
    });
  }

  if (record.frame_number !== undefined && record.frame_number !== null) {
    if (!Number.isInteger(record.frame_number) || record.frame_number < 1) {
      issues.push({
        code: 'MEASUREMENT_FRAME_INVALID',
        field: 'frame_number',
        message: `层号 ${String(record.frame_number)} 不是正整数`,
      });
    }
  }

  if (!record.created_by || String(record.created_by).trim() === '') {
    issues.push({ code: 'MEASUREMENT_CREATOR_MISSING', field: 'created_by', message: '缺记录人（created_by）' });
  }

  if (!record.created_at || Number.isNaN(Date.parse(String(record.created_at)))) {
    issues.push({
      code: 'MEASUREMENT_TIME_INVALID',
      field: 'created_at',
      message: `记录时间「${String(record.created_at ?? '')}」不可解析`,
    });
  }

  if (record.revision !== undefined && (!Number.isInteger(record.revision) || record.revision < 1)) {
    issues.push({
      code: 'MEASUREMENT_REVISION_INVALID',
      field: 'revision',
      message: `版本号 ${String(record.revision)} 不是正整数`,
    });
  }

  return { ok: issues.length === 0, issues };
}

/**
 * 构造一条测量记录：几何算子在此跑一遍，测值随记录落盘。
 *
 * 几何算子不可判定时**抛出** `GeometryError`（点数不足、零长度线段等），
 * 由调用方决定是降级成待补条目还是拒绝——不在这里静默吞掉。
 */
export function createMeasurementRecord(input: CreateMeasurementInput): MeasurementRecord {
  const unit = normalizeUnit(input.unit);
  const created_at = input.created_at ?? new Date().toISOString();
  const base: MeasurementRecord = {
    measurement_id: input.measurement_id,
    tool_name: input.tool_name,
    points: input.points,
    unit,
    param_name: input.param_name,
    study_instance_uid: input.study_instance_uid,
    reference_series_uid: input.reference_series_uid,
    sop_instance_uid: input.sop_instance_uid,
    frame_number: input.frame_number,
    display_set_instance_uid: input.display_set_instance_uid,
    created_by: input.created_by,
    created_at,
    revision: input.revision ?? 1,
  };

  switch (input.tool_name) {
    case 'length':
    case 'arrow': {
      base.length = measureLength(input.points);
      break;
    }
    case 'bidirectional': {
      base.length = measureAngle(input.points);
      break;
    }
    case 'elliptical_roi': {
      const roi = measureRoi(input.points);
      base.longest_diameter = roi.longest;
      base.shortest_diameter = roi.shortest;
      base.length = roi.longest;
      break;
    }
    default: {
      throw new GeometryError('TOOL_NAME_INVALID', `未知测量工具 ${String(input.tool_name)}`);
    }
  }

  return base;
}

/** 单位换算的结果：换算后的记录 + 换算留痕。 */
export interface CoercionOutcome {
  record: MeasurementRecord;
  coercion: UnitCoercion;
}

/**
 * 显式单位换算路径：**仅**允许发生在同一测量的历史版本之间。
 *
 * 允许：同一 `measurement_id`、新版本（`revision` 递增）、单位在 mm / cm 之间。
 * 拒绝：跨测量换算、版本未递增、单位不是长度单位。
 *
 * 换算结果写进 `record.unit_coercion` 与 `record.revision_note`——
 * 「这条 2.5 cm 是上一版 25 mm 换算来的」必须能被内审读出来。
 */
export function coerceUnitBetweenRevisions(
  previous: MeasurementRecord,
  next: MeasurementRecord,
): CoercionOutcome {
  if (previous.measurement_id !== next.measurement_id) {
    throw new UnitCoercionError(
      'COERCION_NOT_SAME_MEASUREMENT',
      `单位换算只允许发生在同一测量的历史版本之间：${previous.measurement_id} 与 ${next.measurement_id} 不是同一条测量`,
    );
  }
  if (!(next.revision > previous.revision)) {
    throw new UnitCoercionError(
      'COERCION_NOT_NEWER_REVISION',
      `单位换算只允许发生在同一测量的历史版本之间：目标版本 ${next.revision} 未大于来源版本 ${previous.revision}`,
    );
  }

  const from_unit = normalizeUnit(previous.unit);
  const to_unit = normalizeUnit(next.unit);
  if (from_unit === '' || to_unit === '') {
    throw new UnitCoercionError('COERCION_UNIT_MISSING', '单位换算要求来源与目标版本都有明确单位');
  }
  if (from_unit === to_unit) {
    const coercion: UnitCoercion = {
      coercion_path: 'none',
      from_unit,
      to_unit,
      from_value: measurementPrimaryValue(previous),
      to_value: measurementPrimaryValue(next),
      from_revision: previous.revision,
      to_revision: next.revision,
      note: `单位口径一致（${from_unit}→${to_unit}），未发生换算`,
    };
    return { record: { ...next, unit_coercion: coercion, revision_note: coercion.note }, coercion };
  }
  if (!LENGTH_UNITS.includes(from_unit as LengthUnit) || !LENGTH_UNITS.includes(to_unit as LengthUnit)) {
    throw new UnitCoercionError(
      'COERCION_UNIT_UNSUPPORTED',
      `单位换算只在 mm 与 cm 之间进行：来源 ${from_unit} → 目标 ${to_unit}`,
    );
  }

  const factor = UNIT_FACTORS[`${from_unit}→${to_unit}`];
  if (factor === undefined) {
    throw new UnitCoercionError(
      'COERCION_UNIT_UNSUPPORTED',
      `单位换算只在 mm 与 cm 之间进行：来源 ${from_unit} → 目标 ${to_unit}`,
    );
  }

  const converted: MeasurementRecord = { ...next, unit: to_unit };
  const from_value = measurementPrimaryValue(next);
  for (const field of ['length', 'shortest_diameter', 'longest_diameter'] as const) {
    const value = converted[field];
    if (value !== undefined && value !== null && Number.isFinite(value)) {
      converted[field] = Math.round(value * factor * 100) / 100;
    }
  }
  const to_value = measurementPrimaryValue(converted);

  const note =
    `单位换算：${previous.measurement_id} rev${previous.revision} 的 ${from_value ?? '—'}${from_unit}` +
    ` → rev${next.revision} 的 ${to_value ?? '—'}${to_unit}` +
    `（仅同一测量的历史版本之间允许换算，coercion_path=revision）`;

  const coercion: UnitCoercion = {
    coercion_path: 'revision',
    from_unit,
    to_unit,
    from_value,
    to_value,
    from_revision: previous.revision,
    to_revision: next.revision,
    note,
  };

  return { record: { ...converted, unit_coercion: coercion, revision_note: note }, coercion };
}

/**
 * 单位口径一致性断言：同一台次内长度类测量混用单位即**显式失败**。
 *
 * 与 `resolveLengthUnit` 的区别：那个函数负责「解析并报告」，
 * 这个函数负责「拦住」——写回前调用，冲突不落到院内排台。
 */
export function assertUnitConsistency(measurements: MeasurementRecord[]): void {
  const resolution = resolveLengthUnit(measurements);
  if (resolution.conflict_details.length > 0) {
    throw new UnitConflictError(resolution.conflict_details, resolution.unit ?? '');
  }
}

/** 该记录是否为长度类测量（参与单位口径判定）。 */
export function isLengthMeasurement(measurement: MeasurementRecord): boolean {
  return LENGTH_TOOLS.has(measurement.tool_name);
}
