/**
 * 几何算子（对齐 spec.md §2.3）。
 *
 * 长度 = 两端点欧氏距离；双向 = 两线段夹角（0–180 度）；椭圆 ROI = 长短径。
 * 算子只做纯几何，不做单位换算——单位口径由 resolveLengthUnit 单独判定，
 * 避免「换算顺手做了、冲突被吃掉」。
 */

import type { MeasurementRecord, Point, ToolName, UnitConflictDetail } from '../domain/types.ts';

/** 几何不可判定的错误（点重合、零长度线段、点数不足等）。 */
export class GeometryError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'GeometryError';
    this.code = code;
  }
}

/** 会产出长度类数值的工具（单位口径冲突只对这些工具有意义）。 */
export const LENGTH_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>(['length', 'arrow', 'elliptical_roi']);

/** 长度归一档位：0.01mm。同一测量多次计算不得出现尾数差异。 */
export const LENGTH_STEP = 0.01;

/** 浮点相对容差：用于共线判定与四舍五入边界修正。 */
export const FLOAT_REL_EPSILON = 1e-12;

/**
 * 数值归一：长度与直径按 0.01mm 归一。
 *
 * 先乘档位取整再除回来，并按符号补一个末位相对容差，
 * 避免 88.00500000000001 这类浮点尾数在不同机器上抖动成不同值。
 */
export function normalizeLength(value: number): number {
  const scaled = value * 100;
  const rounded = Math.round(scaled + Math.sign(scaled) * 1e-9);
  return rounded / 100;
}

/** 角度归一：0.1 度精度。 */
export function normalizeAngle(value: number): number {
  const scaled = value * 10;
  const rounded = Math.round(scaled + Math.sign(scaled) * 1e-9);
  return rounded / 10;
}

/** 影像像素范围（来自 DICOM 的 Rows / Columns）。 */
export interface ImageBounds {
  /** 影像宽度（列数）。 */
  columns: number;
  /** 影像高度（行数）。 */
  rows: number;
}

/** 几何算子的可选上下文。 */
export interface GeometryOptions {
  /** 视口所在的影像像素范围；给了才做越界校验。 */
  bounds?: ImageBounds;
}

function assertPoints(points: Point[], min: number, what: string, options?: GeometryOptions): void {
  if (!Array.isArray(points) || points.length < min) {
    throw new GeometryError(
      'GEOMETRY_INSUFFICIENT_POINTS',
      `${what}至少需要 ${min} 个点，实际 ${Array.isArray(points) ? points.length : 0} 个`,
    );
  }
  for (const point of points) {
    if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) {
      throw new GeometryError('GEOMETRY_INVALID_POINT', '存在非有限坐标的点');
    }
  }
  assertWithinBounds(points, options?.bounds, what);
}

/**
 * 坐标越界校验：点落在视口影像范围之外时显式拒绝。
 *
 * 负坐标本身不非法——几何是平移不变的；只有在已知影像范围时，
 * 越界才是可判定的错误。边界值取闭区间（像素下标 0..columns / 0..rows）。
 */
function assertWithinBounds(points: Point[], bounds: ImageBounds | undefined, what: string): void {
  if (!bounds) return;
  const { columns, rows } = bounds;
  if (!Number.isFinite(columns) || !Number.isFinite(rows) || columns <= 0 || rows <= 0) {
    throw new GeometryError('GEOMETRY_INVALID_BOUNDS', `${what}的影像范围非法（${columns}×${rows}）`);
  }
  for (let index = 0; index < points.length; index += 1) {
    const point = points[index] as Point;
    if (point.x < 0 || point.y < 0 || point.x > columns || point.y > rows) {
      throw new GeometryError(
        'GEOMETRY_OUT_OF_BOUNDS',
        `${what}第 ${index + 1} 个点越出影像范围（x=${point.x}, y=${point.y}，影像 ${columns}×${rows}）`,
      );
    }
  }
}

/** 两点欧氏距离。 */
export function distance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/**
 * 长度算子：两端点欧氏距离。
 *
 * 两端点重合时长度恒为 0，但 0mm 的病灶尺寸不是有效测值——
 * 显式拒绝，让术者重画，而不是给方案条目塞一条假依据。
 */
export function measureLength(points: Point[], options?: GeometryOptions): number {
  assertPoints(points, 2, '长度测量', options);
  const value = distance(points[0] as Point, points[1] as Point);
  if (!Number.isFinite(value)) {
    throw new GeometryError('GEOMETRY_INVALID_RESULT', '长度计算结果非有限值');
  }
  if (value === 0) {
    throw new GeometryError('GEOMETRY_DEGENERATE_SEGMENT', '长度测量两端点重合，长度不可判定，请重新拖动测量线');
  }
  return normalizeLength(value);
}

/**
 * 双向算子：两组点构成两条线段，取夹角（0–180 度）。
 *
 * 用 atan2(|叉积|, 点积) 而不是 acos(余弦)：余弦在接近 ±1 时丢精度，
 * 共线的同向/反向会被浮点尾数带偏。共线按相对容差判定，
 * 同向恒 0 度、反向恒 180 度，不因浮点误差抖动。
 */
export function measureAngle(points: Point[], options?: GeometryOptions): number {
  assertPoints(points, 4, '双向测量', options);
  const a1 = points[0] as Point;
  const a2 = points[1] as Point;
  const b1 = points[2] as Point;
  const b2 = points[3] as Point;
  const va = { x: a2.x - a1.x, y: a2.y - a1.y };
  const vb = { x: b2.x - b1.x, y: b2.y - b1.y };
  const na = Math.hypot(va.x, va.y);
  const nb = Math.hypot(vb.x, vb.y);
  if (na === 0 || nb === 0) {
    throw new GeometryError('GEOMETRY_DEGENERATE_SEGMENT', '双向测量存在零长度线段，夹角不可判定');
  }
  const cross = va.x * vb.y - va.y * vb.x;
  const dot = va.x * vb.x + va.y * vb.y;
  if (Math.abs(cross) <= na * nb * FLOAT_REL_EPSILON) {
    // 共线：同向 0 度，反向 180 度。
    return dot >= 0 ? 0 : 180;
  }
  const angle = (Math.atan2(Math.abs(cross), dot) * 180) / Math.PI;
  return normalizeAngle(angle);
}

/** 椭圆 ROI 的形状判定结果。 */
export type RoiShape = 'regular' | 'degenerate';

/** 椭圆 ROI 算子的输出。 */
export interface RoiMeasurement {
  /** 长径（mm）。 */
  longest: number;
  /** 短径（mm）。 */
  shortest: number;
  /** 形状：长短径相等或短径为 0 时为 degenerate，界面据此提示重画。 */
  shape: RoiShape;
  /** 面向用户的中文提示；形状正常时为空串。 */
  note: string;
}

/**
 * 椭圆 ROI 算子：取包围盒的长短径。
 * 支持两种输入：两个对角点，或四个角点。
 *
 * 退化保护：包围盒退化为一个点时直接拒绝（长短径都无从谈起）；
 * 长短径相等（正方形）或短径为 0（一条线）时算出数值但标 shape=degenerate，
 * 由界面提示「ROI 退化请重画」——数值可用，但形状不可信，要说出来。
 */
export function measureRoi(points: Point[], options?: GeometryOptions): RoiMeasurement {
  assertPoints(points, 2, '椭圆 ROI 测量', options);
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const width = Math.max(...xs) - Math.min(...xs);
  const height = Math.max(...ys) - Math.min(...ys);
  if (width === 0 && height === 0) {
    throw new GeometryError('GEOMETRY_DEGENERATE_ROI', 'ROI 包围盒退化为一个点，长短径不可判定，请重新圈画');
  }
  const longest = normalizeLength(Math.max(width, height));
  const shortest = normalizeLength(Math.min(width, height));
  const degenerate = Math.abs(longest - shortest) <= LENGTH_STEP / 2 || shortest <= LENGTH_STEP / 2;
  return {
    longest,
    shortest,
    shape: degenerate ? 'degenerate' : 'regular',
    note: degenerate ? 'ROI 退化（长短径相等或短径为 0），请重画' : '',
  };
}

/** 方向角（箭头标记用）：相对水平轴的方位角，0–360 度。 */
export function measureDirection(points: Point[], options?: GeometryOptions): number {
  assertPoints(points, 2, '方向标记', options);
  const dx = (points[1] as Point).x - (points[0] as Point).x;
  const dy = (points[1] as Point).y - (points[0] as Point).y;
  if (dx === 0 && dy === 0) {
    throw new GeometryError('GEOMETRY_DEGENERATE_SEGMENT', '方向标记的两点重合，方向角不可判定');
  }
  const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
  return normalizeAngle((angle + 360) % 360);
}

export interface UnitResolution {
  /** 本台次长度类测量的基准单位；无长度类测量时为 null。 */
  unit: string | null;
  /** 与基准单位不一致的测量（口径冲突，显式失败不静默换算）。 */
  conflicts: MeasurementRecord[];
  /** 冲突明细：给出冲突的两条单位与各自测值。 */
  conflict_details: UnitConflictDetail[];
  /**
   * 换算路径。口径冲突时恒为 `none`——混用即显式失败，
   * 不静默换算；换算只发生在同一测量的历史版本之间（见 schema.ts 的 coerceUnitBetweenRevisions）。
   */
  coercion_path: 'none';
}

/**
 * 取测量记录的主测值：长度类取 length（ROI 取长径），夹角类取 length（角度值）。
 * 单位口径冲突时用它给出「各自测值」。
 */
export function measurementPrimaryValue(measurement: MeasurementRecord): number | null {
  if (measurement.tool_name === 'elliptical_roi') {
    return measurement.longest_diameter ?? measurement.length ?? null;
  }
  return measurement.length ?? null;
}

/**
 * 解析本台次长度类测量的单位口径。
 * 以首条长度类测量的单位为基准；混用其它单位即判定为口径冲突——
 * 不静默换算，因为 Excel 与 PPT 记不住的正是这一层。
 */
export function resolveLengthUnit(measurements: MeasurementRecord[]): UnitResolution {
  const lengthMeasurements = measurements.filter((m) => LENGTH_TOOLS.has(m.tool_name) && m.unit);
  if (lengthMeasurements.length === 0) {
    return { unit: null, conflicts: [], conflict_details: [], coercion_path: 'none' };
  }
  const base = lengthMeasurements[0] as MeasurementRecord;
  const conflicts = lengthMeasurements.filter((m) => m.unit !== base.unit);
  const conflict_details: UnitConflictDetail[] = conflicts.map((item) => ({
    base_measurement_id: base.measurement_id,
    base_unit: base.unit,
    base_value: measurementPrimaryValue(base),
    measurement_id: item.measurement_id,
    unit: item.unit,
    value: measurementPrimaryValue(item),
  }));
  return { unit: base.unit, conflicts, conflict_details, coercion_path: 'none' };
}
