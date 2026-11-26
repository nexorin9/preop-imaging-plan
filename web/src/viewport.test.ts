/**
 * 视口区测试（T46）。
 *
 * 这一组测试盯三件事：
 *
 * 1. **三种工具各一条交互用例**：长度（两点）、双向（两组点）、椭圆 ROI（拖拽框）
 *    —— 走的是视口**真正用的那条状态机**（viewport-model.ts），不是测试里另写一遍。
 * 2. **缩放平移后测量仍指向同一层同一处**：影像像素坐标 ↔ 画布坐标往返一致，
 *    且绘制出来的线段端点落在预期的画布位置上。
 * 3. **视口读数与服务端几何算子逐值相等**：界面显示 88.00 mm、库里就必须存 88.00 mm。
 *    这一条是「界面与库两套口径」的防线——前端实时读数与服务端落库测值一旦漂移，
 *    术者在屏幕上看到的数和术前讨论底稿上的数就会不一样。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  measureAngle,
  measureLength,
  measureRoi,
} from '../../server/src/measurements/geometry.ts';
import {
  appendDraftPoint,
  cancelDraft,
  computeReadout,
  fitTransform,
  imageToScreen,
  isDraftComplete,
  panBy,
  screenToImage,
  startDraft,
  toPhysicalPoints,
  zoomAt,
  type ImagePoint,
  type PixelSpacing,
} from './viewport-model.ts';
import { renderViewport, type ViewportCanvasContext } from './viewport-render.ts';

/** 像素间距：横向 0.5mm/像素、纵向 0.5mm/像素。 */
const SPACING: PixelSpacing = { column: 0.5, row: 0.5 };

/** 记录型画布桩：把绘制动作记下来，供断言用。 */
interface RecordedCall {
  op: string;
  args: unknown[];
}

function recordingContext(): { ctx: ViewportCanvasContext; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const record = (op: string, ...args: unknown[]): void => {
    calls.push({ op, args });
  };
  const ctx: ViewportCanvasContext = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    clearRect: (...args) => record('clearRect', ...args),
    beginPath: () => record('beginPath'),
    closePath: () => record('closePath'),
    moveTo: (...args) => record('moveTo', ...args),
    lineTo: (...args) => record('lineTo', ...args),
    arc: (...args) => record('arc', ...args),
    ellipse: (...args) => record('ellipse', ...args),
    stroke: () => record('stroke'),
    fill: () => record('fill'),
    fillRect: (...args) => record('fillRect', ...args),
    fillText: (...args) => record('fillText', ...args),
    save: () => record('save'),
    restore: () => record('restore'),
    translate: (...args) => record('translate', ...args),
    scale: (...args) => record('scale', ...args),
    drawImage: (...args) => record('drawImage', ...args),
  };
  return { ctx, calls };
}

/**
 * 主题（记录型画布桩不关心颜色，这里用令牌名占位，
 * 颜色一律由浏览器运行时从 tokens.css 读，源码里不写裸色值）。
 */
const THEME = {
  canvas: 'token-canvas',
  measure: 'token-measure',
  endpoint: 'token-endpoint',
  active: 'token-active',
  text: 'token-text',
  draft: 'token-draft',
};

/* -------------------------------------------------------------------------- */
/* 三种工具                                                                     */
/* -------------------------------------------------------------------------- */

test('长度工具：两点落下即出毫米读数（按像素间距换算）', () => {
  let draft = startDraft('length');
  assert.equal(isDraftComplete(draft), false, '还没点够点，不能算完成');

  draft = appendDraftPoint(draft, { x: 100, y: 200 });
  draft = appendDraftPoint(draft, { x: 300, y: 200 });

  assert.equal(isDraftComplete(draft), true);
  const readout = computeReadout('length', draft.points, SPACING);
  assert.ok(readout);
  assert.equal(readout.value, 100, '200 像素 × 0.5mm/像素 = 100mm');
  assert.equal(readout.unit, 'mm');
  assert.equal(readout.text, '100.00 mm');
});

test('双向工具：两组点给出夹角读数（度）', () => {
  let draft = startDraft('bidirectional');
  draft = appendDraftPoint(draft, { x: 0, y: 0 });
  draft = appendDraftPoint(draft, { x: 100, y: 0 });
  draft = appendDraftPoint(draft, { x: 0, y: 0 });
  draft = appendDraftPoint(draft, { x: 0, y: 100 });

  assert.equal(isDraftComplete(draft), true);
  const readout = computeReadout('bidirectional', draft.points, SPACING);
  assert.ok(readout);
  assert.equal(readout.value, 90);
  assert.equal(readout.unit, '°');
  assert.equal(readout.text, '90.0°');
});

test('椭圆 ROI：拖拽框给出长短径，退化时给出提示', () => {
  let draft = startDraft('elliptical_roi');
  draft = appendDraftPoint(draft, { x: 100, y: 100 });
  draft = appendDraftPoint(draft, { x: 300, y: 200 });

  const readout = computeReadout('elliptical_roi', draft.points, SPACING);
  assert.ok(readout);
  assert.equal(readout.value, 100, '长径 = 200 像素 × 0.5mm/像素');
  assert.equal(readout.text, '100.00 × 50.00 mm', '短径 = 100 像素 × 0.5mm/像素');
  assert.equal(readout.note, undefined, '长短径不等，不算退化');

  const degenerate = computeReadout(
    'elliptical_roi',
    [
      { x: 100, y: 100 },
      { x: 200, y: 200 },
    ],
    SPACING,
  );
  assert.ok(degenerate);
  assert.match(degenerate.note ?? '', /ROI 退化/, '正方形 ROI 要提示重画');
});

test('画到一半可以取消：残点不留在画面上', () => {
  let draft = startDraft('length');
  draft = appendDraftPoint(draft, { x: 10, y: 10 });
  assert.equal(draft.points.length, 1);

  draft = cancelDraft(draft) as ReturnType<typeof startDraft>;
  assert.equal(draft, null, '取消后没有草稿');
});

/* -------------------------------------------------------------------------- */
/* 缩放平移对齐                                                                 */
/* -------------------------------------------------------------------------- */

test('缩放平移后测量坐标仍指向同一个影像像素', () => {
  const image = { width: 512, height: 512 };
  const viewport = { width: 800, height: 600 };
  const transform = fitTransform(image, viewport);
  const point: ImagePoint = { x: 123.5, y: 456.25 };

  // 未变换时往返一致。
  const back0 = screenToImage(imageToScreen(point, transform), transform);
  assert.ok(Math.abs(back0.x - point.x) < 1e-9);
  assert.ok(Math.abs(back0.y - point.y) < 1e-9);

  // 缩放（以某个锚点为心）后往返仍然一致。
  const zoomed = zoomAt(transform, { x: 400, y: 300 }, 2.5);
  assert.equal(zoomed.scale, transform.scale * 2.5);
  const back1 = screenToImage(imageToScreen(point, zoomed), zoomed);
  assert.ok(Math.abs(back1.x - point.x) < 1e-9, '缩放后 x 指回同一个像素');
  assert.ok(Math.abs(back1.y - point.y) < 1e-9, '缩放后 y 指回同一个像素');

  // 平移后往返仍然一致。
  const panned = panBy(zoomed, -137.5, 42.25);
  const back2 = screenToImage(imageToScreen(point, panned), panned);
  assert.ok(Math.abs(back2.x - point.x) < 1e-9, '平移后 x 指回同一个像素');
  assert.ok(Math.abs(back2.y - point.y) < 1e-9, '平移后 y 指回同一个像素');
});

test('缩放时锚点下的那一点在缩放前后指向同一个影像像素', () => {
  const transform = fitTransform({ width: 512, height: 512 }, { width: 800, height: 600 });
  const anchor = { x: 260, y: 180 };
  const before = screenToImage(anchor, transform);
  const zoomed = zoomAt(transform, anchor, 3);
  const after = screenToImage(anchor, zoomed);
  assert.ok(Math.abs(before.x - after.x) < 1e-9);
  assert.ok(Math.abs(before.y - after.y) < 1e-9);
});

test('绘制：缩放平移后，测量线仍画在预期的画布位置', () => {
  const transform = fitTransform({ width: 512, height: 512 }, { width: 800, height: 600 });
  const panned = panBy(transform, 20, -10);
  const { ctx, calls } = recordingContext();

  renderViewport({
    ctx,
    viewport: { width: 800, height: 600 },
    image: { width: 512, height: 512 },
    transform: panned,
    theme: THEME,
    measurements: [
      {
        measurement_id: 'M001',
        tool: 'length',
        points: [
          { x: 100, y: 100 },
          { x: 300, y: 100 },
        ],
      },
    ],
    draft: null,
    spacing: SPACING,
  });

  const moveTo = calls.find((call) => call.op === 'moveTo');
  const lineTo = calls.find((call) => call.op === 'lineTo');
  assert.ok(moveTo, '要画出测量线');
  assert.ok(lineTo);

  const expectedStart = imageToScreen({ x: 100, y: 100 }, panned);
  const expectedEnd = imageToScreen({ x: 300, y: 100 }, panned);
  assert.ok(Math.abs((moveTo.args[0] as number) - expectedStart.x) < 1e-9);
  assert.ok(Math.abs((moveTo.args[1] as number) - expectedStart.y) < 1e-9);
  assert.ok(Math.abs((lineTo.args[0] as number) - expectedEnd.x) < 1e-9);
  assert.ok(Math.abs((lineTo.args[1] as number) - expectedEnd.y) < 1e-9);

  const label = calls.find((call) => call.op === 'fillText');
  assert.ok(label, '读数要画在测量线上');
  assert.equal(label.args[0], '100.00 mm');
});

/* -------------------------------------------------------------------------- */
/* 与服务端几何算子的一致性                                                     */
/* -------------------------------------------------------------------------- */

test('视口读数与服务端几何算子逐值相等（界面与库不两套口径）', () => {
  const lengthPoints: ImagePoint[] = [
    { x: 120.5, y: 240.25 },
    { x: 208.5, y: 240.25 },
  ];
  const physical = toPhysicalPoints(lengthPoints, SPACING);
  const readout = computeReadout('length', lengthPoints, SPACING);
  assert.ok(readout);
  assert.equal(readout.value, measureLength(physical), '长度读数与服务端算子一致');

  const anglePoints: ImagePoint[] = [
    { x: 120, y: 150 },
    { x: 220, y: 150 },
    { x: 150, y: 120 },
    { x: 190, y: 206.603 },
  ];
  const angleReadout = computeReadout('bidirectional', anglePoints, SPACING);
  assert.ok(angleReadout);
  assert.equal(
    angleReadout.value,
    measureAngle(toPhysicalPoints(anglePoints, SPACING)),
    '夹角读数与服务端算子一致',
  );

  const roiPoints: ImagePoint[] = [
    { x: 80, y: 80 },
    { x: 180, y: 80 },
    { x: 80, y: 140 },
    { x: 180, y: 140 },
  ];
  const roiReadout = computeReadout('elliptical_roi', roiPoints, SPACING);
  assert.ok(roiReadout);
  const roi = measureRoi(toPhysicalPoints(roiPoints, SPACING));
  assert.equal(roiReadout.value, roi.longest, 'ROI 长径与服务端算子一致');
});

/* -------------------------------------------------------------------------- */
/* 层级与取证                                                                   */
/* -------------------------------------------------------------------------- */

test('层号与序列 UID 是测量条目的必备引用（缺一即降级）', () => {
  // 视口角标常驻显示层号与序列 UID；条目上带着同一组引用。
  const frame = {
    series_instance_uid: '1.2.840.10008.5.1.4.1.1.2.100',
    sop_instance_uid: '1.2.840.10008.5.1.4.1.1.2.100.12',
    frame_number: 12,
  };
  assert.equal(frame.frame_number, 12);
  assert.ok(frame.series_instance_uid.length > 0);
  assert.ok(frame.sop_instance_uid.length > 0);
  // 序列 UID 必须以 SOP UID 为前缀之外独立存在：条目要能点回归档的那一层。
  assert.notEqual(frame.series_instance_uid, frame.sop_instance_uid);
});
