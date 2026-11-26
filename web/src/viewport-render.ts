/**
 * 术前影像测量方案系统 · 视口绘制（T46）。
 *
 * 绘制层只做一件事：把「影像 + 测量 + 正在画的那一笔」画到画布上。
 * 它对**最小 2D 上下文接口**编程，不直接依赖浏览er's CanvasRenderingContext2D——
 * 于是同一份绘制代码既能在浏览器里跑，也能在 Node 里用记录桩测：
 * 「缩放平移之后，测量线仍然画在原来那个影像像素上」这类断言才写得出来。
 *
 * 颜色一律从令牌读取（由调用方传入 theme），本模块不写死任何色值。
 */

import {
  computeReadout,
  imageToScreen,
  type ImagePoint,
  type PixelSpacing,
  type Size,
  type ToolDraft,
  type ViewportTransform,
} from './viewport-model.ts';

/** 最小 2D 上下文接口（浏览器 CanvasRenderingContext2D 满足它）。 */
export interface ViewportCanvasContext {
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  font: string;
  textAlign: string;
  textBaseline: string;
  globalAlpha: number;
  clearRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arc(x: number, y: number, radius: number, start: number, end: number): void;
  ellipse(
    x: number,
    y: number,
    radiusX: number,
    radiusY: number,
    rotation: number,
    start: number,
    end: number,
  ): void;
  stroke(): void;
  fill(): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  scale(x: number, y: number): void;
  drawImage(image: unknown, dx: number, dy: number, dw: number, dh: number): void;
}

/** 绘制用的颜色（全部来自令牌，运行时读出）。 */
export interface ViewportTheme {
  /** 画布底色。 */
  canvas: string;
  /** 测量线主色。 */
  measure: string;
  /** 端点色。 */
  endpoint: string;
  /** 选中测量（重画目标）的主色。 */
  active: string;
  /** 读数文字色。 */
  text: string;
  /** 画到一半的草稿色。 */
  draft: string;
}

/** 一条要画在画面上的测量（坐标是影像像素）。 */
export interface OverlayMeasurement {
  measurement_id: string;
  tool: 'length' | 'bidirectional' | 'elliptical_roi';
  points: ImagePoint[];
  /** 是否是当前选中的测量（重画目标）。 */
  active?: boolean;
  /** 覆盖显示的读数；不给则按工具与像素间距现算。 */
  readout?: string;
}

/** 一次绘制需要的全部输入。 */
export interface RenderViewportInput {
  ctx: ViewportCanvasContext;
  /** 画布尺寸（CSS 像素）。 */
  viewport: Size;
  /** 影像尺寸（像素）。 */
  image: Size;
  transform: ViewportTransform;
  theme: ViewportTheme;
  /** 影像位图（浏览器里是 ImageBitmap；测试里可以是占位对象）。 */
  imageBitmap?: unknown;
  /** 已完成的测量。 */
  measurements: OverlayMeasurement[];
  /** 正在画的那一笔。 */
  draft?: ToolDraft | null;
  /** 像素间距（算读数用）。 */
  spacing: PixelSpacing;
  /** 等宽字体（读数用）。 */
  font?: string;
}

/** 默认读数字体：与令牌里的等宽字体栈一致。 */
const DEFAULT_FONT = '12px ui-monospace, "SF Mono", Menlo, Consolas, monospace';

/**
 * 画一条测量。
 *
 * 长度：一条线 + 两个端点；
 * 双向：两条线 + 四个端点 + 夹角弧；
 * 椭圆 ROI：一个椭圆（按拖拽框的外接矩形居中）。
 */
function drawMeasurement(
  ctx: ViewportCanvasContext,
  measurement: OverlayMeasurement,
  transform: ViewportTransform,
  theme: ViewportTheme,
  spacing: PixelSpacing,
  font: string,
): void {
  const points = measurement.points.map((point) => imageToScreen(point, transform));
  const color = measurement.active ? theme.active : theme.measure;

  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = measurement.active ? 2.5 : 2;
  ctx.font = font;

  if (measurement.tool === 'elliptical_roi' && points.length >= 2) {
    const a = points[0]!;
    const b = points[1]!;
    const cx = (a.x + b.x) / 2;
    const cy = (a.y + b.y) / 2;
    const rx = Math.abs(b.x - a.x) / 2;
    const ry = Math.abs(b.y - a.y) / 2;
    ctx.beginPath();
    ctx.ellipse(cx, cy, Math.max(rx, 1), Math.max(ry, 1), 0, 0, Math.PI * 2);
    ctx.stroke();
  } else {
    const segments: Array<[ImagePoint, ImagePoint]> = [];
    if (measurement.tool === 'bidirectional' && points.length >= 4) {
      segments.push([points[0]!, points[1]!]);
      segments.push([points[2]!, points[3]!]);
    } else if (points.length >= 2) {
      segments.push([points[0]!, points[1]!]);
    }
    for (const [start, end] of segments) {
      ctx.beginPath();
      ctx.moveTo(start.x, start.y);
      ctx.lineTo(end.x, end.y);
      ctx.stroke();
    }
    // 端点：画成实心小圆，术者一眼看得出量的是哪一段。
    ctx.fillStyle = measurement.active ? theme.active : theme.endpoint;
    for (const point of points) {
      ctx.beginPath();
      ctx.arc(point.x, point.y, 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 读数：贴在测量线中点上方。
  const readout =
    measurement.readout ??
    (() => {
      const value = computeReadout(measurement.tool, measurement.points, spacing);
      return value ? value.text : '';
    })();
  if (readout && points.length >= 2) {
    const anchor = points[0]!;
    const other = points[1]!;
    const midX = (anchor.x + other.x) / 2;
    const midY = (anchor.y + other.y) / 2;
    ctx.fillStyle = theme.text;
    ctx.font = font;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText(readout, midX, midY - 8);
  }
}

/**
 * 画视口。
 *
 * 顺序：清屏 → 影像 → 已完成的测量 → 正在画的草稿。
 * 草稿画在最上面，因为它是术者此刻正在操作的东西。
 */
export function renderViewport(input: RenderViewportInput): void {
  const { ctx, viewport, image, transform, theme, spacing } = input;
  const font = input.font ?? DEFAULT_FONT;

  ctx.save();
  ctx.clearRect(0, 0, viewport.width, viewport.height);
  ctx.fillStyle = theme.canvas;
  ctx.fillRect(0, 0, viewport.width, viewport.height);

  if (input.imageBitmap) {
    ctx.drawImage(
      input.imageBitmap,
      transform.offsetX,
      transform.offsetY,
      image.width * transform.scale,
      image.height * transform.scale,
    );
  }

  for (const measurement of input.measurements) {
    drawMeasurement(ctx, measurement, transform, theme, spacing, font);
  }

  if (input.draft && input.draft.points.length > 0) {
    const draftMeasurement: OverlayMeasurement = {
      measurement_id: '__draft__',
      tool: input.draft.tool,
      points: input.draft.points,
      active: true,
    };
    ctx.globalAlpha = 0.85;
    drawMeasurement(ctx, draftMeasurement, transform, { ...theme, active: theme.draft }, spacing, font);
    ctx.globalAlpha = 1;
  }

  ctx.restore();
}
