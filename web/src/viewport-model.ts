/**
 * 术前影像测量方案系统 · 视口区纯模型（T46）。
 *
 * 这个模块是视口区的**唯一算法真源**，刻意不碰 DOM：
 *
 * - **坐标变换**：影像像素坐标 ↔ 画布屏幕坐标。缩放与平移只改这两个变换参数，
 *   测量点始终记在影像像素坐标里——所以缩放平移之后，测量点还指着同一层同一处，
 *   不会跟着画面漂走（这是「Excel 记不住哪个序列哪一层」的正面解法）。
 * - **工具状态机**：长度（两点）、双向（两组点）、椭圆 ROI（拖拽框）。
 *   画到一半可以取消；画完了可以重画（重画走服务端版本链，见 viewport.ts）。
 * - **读数换算**：像素 → 毫米按 DICOM PixelSpacing 换算。
 *   换算发生在**采集端（视口内）**，服务端几何算子只做纯几何（见 domain/types.ts 的口径说明）。
 *
 * 为什么不在服务端算：实时读数必须跟着鼠标走，每点一次就发一次请求是不可接受的。
 * 那会不会出现「界面显示 88.00 mm、库里存着 87.99 mm」这种双口径？
 * 会——所以有 `viewport.test.ts` 里的**一致性对拍**：本模块的读数与服务端
 * `measurements/geometry.ts` 的算子必须逐值相等，对不上就是回归。
 */

/* -------------------------------------------------------------------------- */
/* 坐标与尺寸                                                                   */
/* -------------------------------------------------------------------------- */

/** 影像像素坐标（左上角为原点，单位是像素）。 */
export interface ImagePoint {
  x: number;
  y: number;
}

/** 尺寸（像素或 CSS 像素，看用在哪儿）。 */
export interface Size {
  width: number;
  height: number;
}

/**
 * 像素间距：每像素对应多少毫米。
 *
 * DICOM 的 PixelSpacing 是 `[行间距, 列间距]`（即 `[dy, dx]`），
 * 这里按**列间距（横向）** 与 **行间距（纵向）** 分开存，避免各写各的搞反。
 */
export interface PixelSpacing {
  /** 横向：1 像素 = 多少毫米（PixelSpacing[1]）。 */
  column: number;
  /** 纵向：1 像素 = 多少毫米（PixelSpacing[0]）。 */
  row: number;
}

/** 视口变换：屏幕坐标 = 影像坐标 × scale + offset。 */
export interface ViewportTransform {
  scale: number;
  offsetX: number;
  offsetY: number;
}

/** 缩放下限与上限（避免缩到看不见或放大到失真）。 */
export const MIN_SCALE = 0.05;
export const MAX_SCALE = 12;

/** 长度归一档位：0.01mm（与服务端 geometry.ts 的 LENGTH_STEP 一致）。 */
export const LENGTH_STEP = 0.01;

/** 角度归一档位：0.1 度（与服务端 geometry.ts 一致）。 */
export const ANGLE_STEP = 0.1;

/** 长度归一：按 0.01mm 取整，避免同一测量在多次计算里出现尾数差异。 */
export function normalizeLength(value: number): number {
  const scaled = value * 100;
  const rounded = Math.round(scaled + Math.sign(scaled) * 1e-9);
  return rounded / 100;
}

/** 角度归一：按 0.1 度取整。 */
export function normalizeAngle(value: number): number {
  const scaled = value * 10;
  const rounded = Math.round(scaled + Math.sign(scaled) * 1e-9);
  return rounded / 10;
}

/** 影像像素坐标 → 画布屏幕坐标。 */
export function imageToScreen(point: ImagePoint, transform: ViewportTransform): ImagePoint {
  return {
    x: point.x * transform.scale + transform.offsetX,
    y: point.y * transform.scale + transform.offsetY,
  };
}

/** 画布屏幕坐标 → 影像像素坐标（缩放平移后回读的唯一入口）。 */
export function screenToImage(point: ImagePoint, transform: ViewportTransform): ImagePoint {
  return {
    x: (point.x - transform.offsetX) / transform.scale,
    y: (point.y - transform.offsetY) / transform.scale,
  };
}

/**
 * 适配变换：把整张影像放进视口并居中。
 *
 * 不做「填满裁切」：骨科术前看片要看到整张片子，裁掉边缘反而容易漏病灶。
 */
export function fitTransform(image: Size, viewport: Size): ViewportTransform {
  if (image.width <= 0 || image.height <= 0) {
    return { scale: 1, offsetX: 0, offsetY: 0 };
  }
  const scale = Math.min(viewport.width / image.width, viewport.height / image.height);
  const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
  return {
    scale: clamped,
    offsetX: (viewport.width - image.width * clamped) / 2,
    offsetY: (viewport.height - image.height * clamped) / 2,
  };
}

/** 缩放：锚点下的那一点在缩放前后指向同一个影像像素。 */
export function zoomAt(
  transform: ViewportTransform,
  anchor: ImagePoint,
  factor: number,
): ViewportTransform {
  const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, transform.scale * factor));
  if (nextScale === transform.scale) {
    return transform;
  }
  const imageAnchor = screenToImage(anchor, transform);
  return {
    scale: nextScale,
    offsetX: anchor.x - imageAnchor.x * nextScale,
    offsetY: anchor.y - imageAnchor.y * nextScale,
  };
}

/** 平移：屏幕坐标整体挪动（画布像素）。 */
export function panBy(transform: ViewportTransform, dx: number, dy: number): ViewportTransform {
  return {
    scale: transform.scale,
    offsetX: transform.offsetX + dx,
    offsetY: transform.offsetY + dy,
  };
}

/** 按比例放大/缩小（以视口中心为锚点）。 */
export function zoomByFactor(
  transform: ViewportTransform,
  factor: number,
  viewport: Size,
): ViewportTransform {
  return zoomAt(transform, { x: viewport.width / 2, y: viewport.height / 2 }, factor);
}

/* -------------------------------------------------------------------------- */
/* 工具状态机                                                                   */
/* -------------------------------------------------------------------------- */

/** 视口里的三种测量工具。 */
export type MeasurementTool = 'length' | 'bidirectional' | 'elliptical_roi';

/** 各工具需要的点数：长度两点、双向两组点（四个点）、椭圆 ROI 拖拽出一个框（两个对角点）。 */
export const TOOL_POINT_COUNTS: Record<MeasurementTool, number> = {
  length: 2,
  bidirectional: 4,
  elliptical_roi: 2,
};

/** 工具的中文名（界面与审计口径一致）。 */
export const TOOL_LABELS: Record<MeasurementTool, string> = {
  length: '长度',
  bidirectional: '双向夹角',
  elliptical_roi: '椭圆 ROI',
};

/** 正在画的一次测量。 */
export interface ToolDraft {
  tool: MeasurementTool;
  /** 已落下的点（影像像素坐标）。 */
  points: ImagePoint[];
}

/** 开一次新的测量。 */
export function startDraft(tool: MeasurementTool): ToolDraft {
  return { tool, points: [] };
}

/** 追加一个点；点够了就不再收（多点的点击被忽略，不静默改形状）。 */
export function appendDraftPoint(draft: ToolDraft, point: ImagePoint): ToolDraft {
  const required = TOOL_POINT_COUNTS[draft.tool];
  if (draft.points.length >= required) {
    return draft;
  }
  return { tool: draft.tool, points: [...draft.points, point] };
}

/** 这次测量是否已经画够点。 */
export function isDraftComplete(draft: ToolDraft): boolean {
  return draft.points.length >= TOOL_POINT_COUNTS[draft.tool];
}

/** 取消一次画到一半的测量：清空，不留残点。 */
export function cancelDraft(draft: ToolDraft | null): ToolDraft | null {
  return null;
}

/* -------------------------------------------------------------------------- */
/* 读数换算                                                                     */
/* -------------------------------------------------------------------------- */

/** 一条实时读数。 */
export interface Readout {
  /** 测值（长度类为毫米，夹角为度）。 */
  value: number;
  /** 单位。 */
  unit: string;
  /** 显示文案（带单位，等宽数字对齐用）。 */
  text: string;
  /** 参数名（如「病灶长径」由工具推导）。 */
  label: string;
  /** 补充说明（如 ROI 退化提示）。 */
  note?: string;
}

/** 像素坐标 → 物理坐标（毫米）。 */
export function toPhysicalPoints(points: ImagePoint[], spacing: PixelSpacing): ImagePoint[] {
  return points.map((point) => ({
    x: point.x * spacing.column,
    y: point.y * spacing.row,
  }));
}

/**
 * 物理坐标（毫米）→ 像素坐标。
 *
 * `toPhysicalPoints` 的逆运算：库里存的测量点是毫米，画回画面时要还原成像素。
 * 两者必须严格互逆，否则画回来的测量会整体偏移——这是「缩放平移后仍指同一层」的另一半。
 */
export function toPixelPoints(points: ImagePoint[], spacing: PixelSpacing): ImagePoint[] {
  const column = spacing.column > 0 ? spacing.column : 1;
  const row = spacing.row > 0 ? spacing.row : 1;
  return points.map((point) => ({
    x: point.x / column,
    y: point.y / row,
  }));
}

/** 由工具推导的参数名。 */
export function defaultParamName(tool: MeasurementTool): string {
  switch (tool) {
    case 'length':
      return '测量长度';
    case 'bidirectional':
      return '测量夹角';
    case 'elliptical_roi':
      return 'ROI 长短径';
    default:
      return '测量值';
  }
}

/**
 * 实时读数。
 *
 * 长度与 ROI 的毫米数按像素间距换算；夹角是纯几何量，不涉及单位换算。
 * 点数不够时返回 null（界面继续显示「再点一个点」这类引导，不给半截数字）。
 */
export function computeReadout(
  tool: MeasurementTool,
  points: ImagePoint[],
  spacing: PixelSpacing,
): Readout | null {
  const label = defaultParamName(tool);

  if (tool === 'length') {
    if (points.length < 2) return null;
    const dx = (points[1]!.x - points[0]!.x) * spacing.column;
    const dy = (points[1]!.y - points[0]!.y) * spacing.row;
    const value = normalizeLength(Math.hypot(dx, dy));
    if (value === 0) {
      return { value: 0, unit: 'mm', text: '两端点重合，长度不可判定', label, note: '请重新拖动测量线' };
    }
    return { value, unit: 'mm', text: `${value.toFixed(2)} mm`, label };
  }

  if (tool === 'bidirectional') {
    if (points.length < 4) return null;
    const a1 = points[0]!;
    const a2 = points[1]!;
    const b1 = points[2]!;
    const b2 = points[3]!;
    const va = { x: a2.x - a1.x, y: a2.y - a1.y };
    const vb = { x: b2.x - b1.x, y: b2.y - b1.y };
    const na = Math.hypot(va.x, va.y);
    const nb = Math.hypot(vb.x, vb.y);
    if (na === 0 || nb === 0) {
      return { value: 0, unit: '°', text: '存在零长度线段，夹角不可判定', label, note: '请重画其中一条线段' };
    }
    const cross = va.x * vb.y - va.y * vb.x;
    const dot = va.x * vb.x + va.y * vb.y;
    if (Math.abs(cross) <= na * nb * 1e-12) {
      const value = dot >= 0 ? 0 : 180;
      return { value, unit: '°', text: `${value.toFixed(1)}°`, label, note: '两条线段共线' };
    }
    const value = normalizeAngle((Math.atan2(Math.abs(cross), dot) * 180) / Math.PI);
    return { value, unit: '°', text: `${value.toFixed(1)}°`, label };
  }

  // elliptical_roi：拖拽出的包围盒。
  if (points.length < 2) return null;
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const width = (Math.max(...xs) - Math.min(...xs)) * spacing.column;
  const height = (Math.max(...ys) - Math.min(...ys)) * spacing.row;
  if (width === 0 && height === 0) {
    return { value: 0, unit: 'mm', text: 'ROI 退化为一个点，长短径不可判定', label, note: '请重新圈画' };
  }
  const longest = normalizeLength(Math.max(width, height));
  const shortest = normalizeLength(Math.min(width, height));
  const degenerate = Math.abs(longest - shortest) <= LENGTH_STEP / 2 || shortest <= LENGTH_STEP / 2;
  return {
    value: longest,
    unit: 'mm',
    text: `${longest.toFixed(2)} × ${shortest.toFixed(2)} mm`,
    label,
    note: degenerate ? 'ROI 退化（长短径相等或短径为 0），请重画' : undefined,
  };
}
