/**
 * 几何算子边界与异常用例集（核心差异化模块 M3 第 2 段 · T13）。
 *
 * 几何算子真正的难点不在公式而在边界：点重合、零长度线段、单点输入、
 * 负坐标、三点共线、退化 ROI、坐标越界。这些情况在术者手上拖一条测量线
 * 时随时会发生，到现场才暴露就晚了。
 *
 * **本文件是用例表的唯一真源**：测试文件（`__tests__/geometry.boundary.test.ts`）
 * 与报告脚本（`scripts/report-geometry-cases.ts`）都从这里取用例，
 * 避免两边各写一份导致用例数对不上。
 *
 * 每条用例写明**期望值或期望错误码**：
 * - 可计算的给数值期望（夹角给度数，长度/直径给 mm）；
 * - 不可计算的给明确拒绝码与文案片段；
 * - 不写「大概差不多」——要么给数，要么给码。
 *
 * 用例表是**手写的测试夹具**，不参与规则生成，也不是规则生成器的产物。
 */

import type { Point } from '../domain/types.ts';
import {
  GeometryError,
  measureAngle,
  measureDirection,
  measureLength,
  measureRoi,
} from './geometry.ts';
import type { ImageBounds, RoiShape } from './geometry.ts';

/** 边界用例分类（七类必答 + 一类补充）。 */
export type BoundaryCategory =
  | '点重合'
  | '零长度线段'
  | '单点输入'
  | '负坐标'
  | '三点共线'
  | '退化 ROI'
  | '坐标越界'
  | '非法坐标';

/** 必答的七类边界。 */
export const REQUIRED_CATEGORIES: readonly BoundaryCategory[] = [
  '点重合',
  '零长度线段',
  '单点输入',
  '负坐标',
  '三点共线',
  '退化 ROI',
  '坐标越界',
];

/** 边界用例的期望。 */
export type BoundaryExpectation =
  /** 可计算：给出数值期望（长度/直径为 mm，夹角为度）。 */
  | { kind: 'value'; value: number; tolerance?: number }
  /** 可计算但形状退化：给出形状与长短径期望。 */
  | {
      kind: 'roi';
      shape: RoiShape;
      longest: number;
      shortest: number;
      noteIncludes?: string;
    }
  /** 不可计算：给出拒绝码与文案片段。 */
  | { kind: 'rejects'; code: string; messageIncludes?: string };

/** 一条边界用例。 */
export interface BoundaryCase {
  /** 用例编号，reports/geometry-cases.json 与进度记录按此对齐。 */
  id: string;
  category: BoundaryCategory;
  /** 这条用例在临床上怎么发生的（一句话，交付给术者看）。 */
  description: string;
  expectation: BoundaryExpectation;
  /** 跑一次算子：返回数值或 ROI 对象，不可计算时抛 GeometryError。 */
  evaluate: () => number | { longest: number; shortest: number; shape: RoiShape; note: string };
}

const BOUNDS_512: ImageBounds = { columns: 512, rows: 512 };

/**
 * 边界用例表（手写，21 条）。
 *
 * 判定口径三句话：
 * 1. **负坐标合法**——几何是平移不变的，负坐标只说明视口坐标系原点不在左上角；
 *    只有在已知影像范围时，越界才是可判定的错误。
 * 2. **零长度不可测**——0mm 的病灶尺寸与 0 度的入钉角不是有效测值，
 *    显式拒绝让术者重画，不给方案条目塞假依据。
 * 3. **退化 ROI 可算但要说**——正方形或一条线的 ROI 数值算得出来，
 *    但形状不可信，标 shape=degenerate 并把提示带出去。
 */
export const BOUNDARY_CASES: readonly BoundaryCase[] = [
  {
    id: 'BC-001',
    category: '点重合',
    description: '术者拖完测量线松手时没拖动，两端点落在同一像素上',
    expectation: { kind: 'rejects', code: 'GEOMETRY_DEGENERATE_SEGMENT', messageIncludes: '两端点重合' },
    evaluate: () => measureLength([{ x: 120.5, y: 240.25 }, { x: 120.5, y: 240.25 }]),
  },
  {
    id: 'BC-002',
    category: '点重合',
    description: '入钉方向箭头标记落在同一点上，方位角无从判定',
    expectation: { kind: 'rejects', code: 'GEOMETRY_DEGENERATE_SEGMENT', messageIncludes: '重合' },
    evaluate: () => measureDirection([{ x: 10, y: 10 }, { x: 10, y: 10 }]),
  },
  {
    id: 'BC-003',
    category: '零长度线段',
    description: '双向测量的第一条线段两端点重合（术者只点了一次就接着点第二条）',
    expectation: { kind: 'rejects', code: 'GEOMETRY_DEGENERATE_SEGMENT', messageIncludes: '零长度线段' },
    evaluate: () =>
      measureAngle([
        { x: 0, y: 0 },
        { x: 0, y: 0 },
        { x: 0, y: 0 },
        { x: 10, y: 0 },
      ]),
  },
  {
    id: 'BC-004',
    category: '零长度线段',
    description: '双向测量的第二条线段两端点重合',
    expectation: { kind: 'rejects', code: 'GEOMETRY_DEGENERATE_SEGMENT', messageIncludes: '零长度线段' },
    evaluate: () =>
      measureAngle([
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 5, y: 5 },
        { x: 5, y: 5 },
      ]),
  },
  {
    id: 'BC-005',
    category: '单点输入',
    description: '长度测量只落了一个点就提交',
    expectation: { kind: 'rejects', code: 'GEOMETRY_INSUFFICIENT_POINTS', messageIncludes: '至少需要 2 个点' },
    evaluate: () => measureLength([{ x: 1, y: 1 }]),
  },
  {
    id: 'BC-006',
    category: '单点输入',
    description: '双向测量只落了三个点（第二条线段少一个点）',
    expectation: { kind: 'rejects', code: 'GEOMETRY_INSUFFICIENT_POINTS', messageIncludes: '至少需要 4 个点' },
    evaluate: () =>
      measureAngle([
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 5, y: 5 },
      ]),
  },
  {
    id: 'BC-007',
    category: '负坐标',
    description: '视口坐标系原点在图像中心，坐标出现负值，长度应与平移前一致',
    expectation: { kind: 'value', value: 88 },
    evaluate: () => measureLength([{ x: -120.5, y: -240.25 }, { x: -32.5, y: -240.25 }]),
  },
  {
    id: 'BC-008',
    category: '负坐标',
    description: '全负坐标下量入钉角，夹角仍应为直角',
    expectation: { kind: 'value', value: 90 },
    evaluate: () =>
      measureAngle([
        { x: -10, y: 0 },
        { x: 0, y: 0 },
        { x: -10, y: -10 },
        { x: -10, y: 0 },
      ]),
  },
  {
    id: 'BC-009',
    category: '负坐标',
    description: '全负坐标下圈 ROI，长短径应与平移前一致且形状正常',
    expectation: { kind: 'roi', shape: 'regular', longest: 60, shortest: 30 },
    evaluate: () =>
      measureRoi([
        { x: -100, y: -100 },
        { x: -40, y: -100 },
        { x: -100, y: -130 },
        { x: -40, y: -130 },
      ]),
  },
  {
    id: 'BC-010',
    category: '三点共线',
    description: '两条测量线段在同一直线上且同向（术者把入钉角量成了 0 度）',
    expectation: { kind: 'value', value: 0 },
    evaluate: () =>
      measureAngle([
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 20, y: 0 },
        { x: 30, y: 0 },
      ]),
  },
  {
    id: 'BC-011',
    category: '三点共线',
    description: '两条测量线段在同一直线上且反向（术者把入钉角量成了 180 度）',
    expectation: { kind: 'value', value: 180 },
    evaluate: () =>
      measureAngle([
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 30, y: 0 },
        { x: 20, y: 0 },
      ]),
  },
  {
    id: 'BC-012',
    category: '三点共线',
    description: '两线段共线但长度相差三倍，夹角仍应为 0 度（尺度不影响夹角）',
    expectation: { kind: 'value', value: 0 },
    evaluate: () =>
      measureAngle([
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 0, y: 0 },
        { x: 30, y: 0 },
      ]),
  },
  {
    id: 'BC-013',
    category: '退化 ROI',
    description: 'ROI 圈画时只点了一下，包围盒退化为一个点',
    expectation: { kind: 'rejects', code: 'GEOMETRY_DEGENERATE_ROI', messageIncludes: '退化为一个点' },
    evaluate: () =>
      measureRoi([
        { x: 100, y: 100 },
        { x: 100, y: 100 },
      ]),
  },
  {
    id: 'BC-014',
    category: '退化 ROI',
    description: 'ROI 圈成正方形，长短径相等，形状不可信需提示重画',
    expectation: { kind: 'roi', shape: 'degenerate', longest: 60, shortest: 60, noteIncludes: '退化' },
    evaluate: () =>
      measureRoi([
        { x: 0, y: 0 },
        { x: 60, y: 0 },
        { x: 0, y: 60 },
        { x: 60, y: 60 },
      ]),
  },
  {
    id: 'BC-015',
    category: '退化 ROI',
    description: 'ROI 圈成一条线（宽为 0），短径为 0，形状同样退化',
    expectation: { kind: 'roi', shape: 'degenerate', longest: 60, shortest: 0, noteIncludes: '退化' },
    evaluate: () =>
      measureRoi([
        { x: 10, y: 10 },
        { x: 10, y: 70 },
        { x: 10, y: 10 },
        { x: 10, y: 70 },
      ]),
  },
  {
    id: 'BC-016',
    category: '坐标越界',
    description: '测量点拖到视口影像范围之外（横向超出列数）',
    expectation: { kind: 'rejects', code: 'GEOMETRY_OUT_OF_BOUNDS', messageIncludes: '越出影像范围' },
    evaluate: () => measureLength([{ x: 520, y: 100 }, { x: 100, y: 100 }], { bounds: BOUNDS_512 }),
  },
  {
    id: 'BC-017',
    category: '坐标越界',
    description: '已知影像范围时负坐标判越界（无范围时负坐标合法，见 BC-007）',
    expectation: { kind: 'rejects', code: 'GEOMETRY_OUT_OF_BOUNDS', messageIncludes: '越出影像范围' },
    evaluate: () => measureLength([{ x: -10, y: 100 }, { x: 100, y: 100 }], { bounds: BOUNDS_512 }),
  },
  {
    id: 'BC-018',
    category: '坐标越界',
    description: '点恰好落在影像边界像素上（闭区间），应照常算出长度',
    expectation: { kind: 'value', value: 512 },
    evaluate: () => measureLength([{ x: 0, y: 0 }, { x: 512, y: 0 }], { bounds: BOUNDS_512 }),
  },
  {
    id: 'BC-019',
    category: '坐标越界',
    description: 'ROI 有一个角点拖到影像范围之外，整条 ROI 判越界',
    expectation: { kind: 'rejects', code: 'GEOMETRY_OUT_OF_BOUNDS', messageIncludes: '越出影像范围' },
    evaluate: () =>
      measureRoi(
        [
          { x: 10, y: 10 },
          { x: 600, y: 10 },
          { x: 10, y: 80 },
          { x: 600, y: 80 },
        ],
        { bounds: BOUNDS_512 },
      ),
  },
  {
    id: 'BC-020',
    category: '非法坐标',
    description: '前端算出的坐标是 NaN（除零等），不得产出 NaN 测值',
    expectation: { kind: 'rejects', code: 'GEOMETRY_INVALID_POINT', messageIncludes: '非有限坐标' },
    evaluate: () => measureLength([{ x: Number.NaN, y: 10 }, { x: 20, y: 10 }]),
  },
  {
    id: 'BC-021',
    category: '非法坐标',
    description: '坐标为无穷大（视图变换异常），同样显式拒绝',
    expectation: { kind: 'rejects', code: 'GEOMETRY_INVALID_POINT', messageIncludes: '非有限坐标' },
    evaluate: () => measureAngle([
      { x: 0, y: 0 },
      { x: Number.POSITIVE_INFINITY, y: 0 },
      { x: 0, y: 10 },
      { x: 0, y: 0 },
    ]),
  },
];

/** 一条用例跑完之后的结论。 */
export interface BoundaryOutcome {
  id: string;
  category: BoundaryCategory;
  description: string;
  expectation: BoundaryExpectation;
  /** computed=算出了值；rejected=按预期被拒；unexpected-error=抛了非几何错误。 */
  status: 'computed' | 'rejected' | 'unexpected-error';
  value: number | null;
  shape: RoiShape | null;
  longest: number | null;
  shortest: number | null;
  error_code: string | null;
  error_message: string | null;
  /** 与期望是否一致。 */
  matched: boolean;
  /** 人读的中文结论，落到 reports/geometry-cases.json。 */
  detail: string;
}

const LENGTH_TOLERANCE = 0.01;

/**
 * 跑一条边界用例并与期望比对。
 *
 * 单一执行入口：测试文件与报告脚本都调它，两边看到的结论一致。
 */
export function runBoundaryCase(testCase: BoundaryCase): BoundaryOutcome {
  const base = {
    id: testCase.id,
    category: testCase.category,
    description: testCase.description,
    expectation: testCase.expectation,
  };

  let result: number | { longest: number; shortest: number; shape: RoiShape; note: string };
  try {
    result = testCase.evaluate();
  } catch (error) {
    if (error instanceof GeometryError) {
      const expected = testCase.expectation;
      const codeOk = expected.kind === 'rejects' && expected.code === error.code;
      const messageOk =
        expected.kind !== 'rejects' ||
        expected.messageIncludes === undefined ||
        error.message.includes(expected.messageIncludes);
      const matched = codeOk && messageOk;
      return {
        ...base,
        status: 'rejected',
        value: null,
        shape: null,
        longest: null,
        shortest: null,
        error_code: error.code,
        error_message: error.message,
        matched,
        detail: matched
          ? `按预期拒绝：${error.code}（${error.message}）`
          : `拒绝结果与期望不符：实际 ${error.code}（${error.message}），期望 ${
              expected.kind === 'rejects' ? expected.code : '可计算'
            }`,
      };
    }
    return {
      ...base,
      status: 'unexpected-error',
      value: null,
      shape: null,
      longest: null,
      shortest: null,
      error_code: null,
      error_message: String(error),
      matched: false,
      detail: `抛出非几何错误：${String(error)}`,
    };
  }

  const expected = testCase.expectation;
  if (expected.kind === 'value') {
    const tolerance = expected.tolerance ?? LENGTH_TOLERANCE;
    const actual = typeof result === 'number' ? result : null;
    const matched = actual !== null && Math.abs(actual - expected.value) <= tolerance;
    return {
      ...base,
      status: 'computed',
      value: actual,
      shape: null,
      longest: null,
      shortest: null,
      error_code: null,
      error_message: null,
      matched,
      detail: matched
        ? `算出 ${actual}，与期望 ${expected.value} 一致`
        : `算出 ${String(actual)}，期望 ${expected.value}（容差 ${tolerance}）`,
    };
  }

  if (expected.kind === 'roi') {
    const roi = typeof result === 'number' ? null : result;
    const matched =
      roi !== null &&
      roi.shape === expected.shape &&
      Math.abs(roi.longest - expected.longest) <= LENGTH_TOLERANCE &&
      Math.abs(roi.shortest - expected.shortest) <= LENGTH_TOLERANCE &&
      (expected.noteIncludes === undefined || roi.note.includes(expected.noteIncludes));
    return {
      ...base,
      status: 'computed',
      value: null,
      shape: roi?.shape ?? null,
      longest: roi?.longest ?? null,
      shortest: roi?.shortest ?? null,
      error_code: null,
      error_message: null,
      matched,
      detail: matched
        ? `算出 长径 ${String(roi?.longest)} / 短径 ${String(roi?.shortest)} / 形状 ${String(roi?.shape)}，与期望一致`
        : `算出 长径 ${String(roi?.longest)} / 短径 ${String(roi?.shortest)} / 形状 ${String(
            roi?.shape,
          )}，期望 长径 ${expected.longest} / 短径 ${expected.shortest} / 形状 ${expected.shape}`,
    };
  }

  // 期望拒绝但算出了值。
  return {
    ...base,
    status: 'computed',
    value: typeof result === 'number' ? result : null,
    shape: null,
    longest: null,
    shortest: null,
    error_code: null,
    error_message: null,
    matched: false,
    detail: `本应拒绝（${expected.code}）却算出了值`,
  };
}

/** 跑完整张用例表。 */
export function runAllBoundaryCases(): BoundaryOutcome[] {
  return BOUNDARY_CASES.map((testCase) => runBoundaryCase(testCase));
}

/** 按分类统计。 */
export function countByCategory(outcomes: readonly BoundaryOutcome[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const outcome of outcomes) {
    counts[outcome.category] = (counts[outcome.category] ?? 0) + 1;
  }
  return counts;
}
