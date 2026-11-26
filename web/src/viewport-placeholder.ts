/**
 * 术前影像测量方案系统 · 视口占位绘制（T3）。
 *
 * 本轮不接像素（T46 走 WADO-RS 取像素后贴图），但**画面构图必须先定死**：
 * 深底画布、灰阶骨轮廓、一条测量线与两个端点，读数角标位置固定。
 * 颜色一律在运行时从 CSS 令牌读取，源码里不出现裸色值。
 */

/** 测量线端点（归一化坐标 0–1），供绘制与角标定位共用。 */
export const MEASUREMENT_LINE = {
  start: { x: 0.28, y: 0.66 },
  end: { x: 0.56, y: 0.4 },
} as const;

function readToken(name: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name);
  return value.trim();
}

/**
 * 画灰阶占位影像：底、网格、骨轮廓、测量线与端点。
 *
 * `measurement` 为 false 时**不画测量线与端点**：
 * 骨架页（states.html）用默认值演示构图；接了真实台次之后，
 * 那条蓝线会变成「这台手术上有一条量出来的测量线」的假事实——
 * 在真实台次上画假读数比什么都不画更危险。
 */
export function drawViewportPlaceholder(
  canvas: HTMLCanvasElement,
  options: { measurement?: boolean } = {},
): void {
  const withMeasurement = options.measurement !== false;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 640;
  const height = canvas.clientHeight || 480;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

  const canvas_ = readToken('--color-canvas');
  const grid = readToken('--c-ink-700');
  const bone = readToken('--c-ink-400');
  const boneInner = readToken('--c-ink-300');
  const measure = readToken('--c-blue-500');
  const endpoint = readToken('--c-blue-300');

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = canvas_;
  ctx.fillRect(0, 0, width, height);

  // 参考网格（低对比，不与测量线争视线）
  const step = 48;
  ctx.strokeStyle = grid;
  ctx.lineWidth = 1;
  ctx.globalAlpha = 0.35;
  ctx.beginPath();
  for (let x = step; x < width; x += step) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
  }
  for (let y = step; y < height; y += step) {
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
  }
  ctx.stroke();
  ctx.globalAlpha = 1;

  // 骨轮廓（灰阶占位，不是真实影像）
  ctx.fillStyle = bone;
  ctx.globalAlpha = 0.55;
  ctx.beginPath();
  ctx.ellipse(width * 0.42, height * 0.52, width * 0.19, height * 0.3, -0.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = boneInner;
  ctx.globalAlpha = 0.4;
  ctx.beginPath();
  ctx.ellipse(width * 0.42, height * 0.52, width * 0.12, height * 0.2, -0.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 1;

  // 病灶占位（深色椭圆）
  ctx.fillStyle = canvas_;
  ctx.beginPath();
  ctx.ellipse(width * 0.45, height * 0.5, width * 0.055, height * 0.075, -0.5, 0, Math.PI * 2);
  ctx.fill();

  // 测量线与端点（真实台次下不画：那是假的读数）
  if (withMeasurement) {
    const x1 = MEASUREMENT_LINE.start.x * width;
    const y1 = MEASUREMENT_LINE.start.y * height;
    const x2 = MEASUREMENT_LINE.end.x * width;
    const y2 = MEASUREMENT_LINE.end.y * height;

    ctx.strokeStyle = measure;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();

    ctx.fillStyle = endpoint;
    for (const [px, py] of [
      [x1, y1],
      [x2, y2],
    ]) {
      ctx.beginPath();
      ctx.arc(px, py, 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}
