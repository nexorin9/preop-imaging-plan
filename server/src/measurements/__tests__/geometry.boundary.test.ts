import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BOUNDARY_CASES,
  REQUIRED_CATEGORIES,
  countByCategory,
  runAllBoundaryCases,
  runBoundaryCase,
} from '../boundaryCases.ts';

/**
 * 几何算子边界与异常用例集（T13 · M3-b）。
 *
 * 逐条断言「算出来的数」或「拒判的码与文案」——
 * 每条用例都写死了期望值，没有「大概差不多」这种断言。
 */

for (const testCase of BOUNDARY_CASES) {
  test(`${testCase.id} ${testCase.category}：${testCase.description}`, () => {
    const outcome = runBoundaryCase(testCase);
    assert.equal(
      outcome.matched,
      true,
      `${testCase.id} 未达预期 —— ${outcome.detail}（期望 ${JSON.stringify(testCase.expectation)}）`,
    );
  });
}

test('用例表覆盖必答的七类边界，且每类至少一条', () => {
  const counts = countByCategory(runAllBoundaryCases());
  for (const category of REQUIRED_CATEGORIES) {
    assert.ok((counts[category] ?? 0) >= 1, `缺少「${category}」类用例`);
  }
});

test('用例表同时含可计算与不可计算两类期望', () => {
  const kinds = new Set(BOUNDARY_CASES.map((item) => item.expectation.kind));
  assert.ok(kinds.has('value'), '缺少可计算的数值期望');
  assert.ok(kinds.has('rejects'), '缺少不可计算的拒绝码期望');
  assert.ok(kinds.has('roi'), '缺少 ROI 形状期望');
});

test('用例编号唯一', () => {
  const ids = BOUNDARY_CASES.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, '用例编号有重复');
});

test('判定口径不空转：把期望改错必须判为未达预期', () => {
  const base = BOUNDARY_CASES[0];
  assert.ok(base);
  const tampered = { ...base, expectation: { kind: 'value', value: 999 } as const };
  const outcome = runBoundaryCase(tampered);
  assert.equal(outcome.matched, false, '判定口径空转：期望写错仍判为通过');
  assert.match(outcome.detail, /期望/);
});

test('判定口径不空转：把拒绝码改错必须判为未达预期', () => {
  const rejecting = BOUNDARY_CASES.find((item) => item.expectation.kind === 'rejects');
  assert.ok(rejecting);
  const tampered = {
    ...rejecting,
    expectation: { kind: 'rejects', code: 'GEOMETRY_NOT_A_REAL_CODE' } as const,
  };
  const outcome = runBoundaryCase(tampered);
  assert.equal(outcome.matched, false, '判定口径空转：拒绝码写错仍判为通过');
});

test('全部用例跑通且无一失败', () => {
  const outcomes = runAllBoundaryCases();
  const failed = outcomes.filter((item) => !item.matched);
  assert.equal(failed.length, 0, `有 ${failed.length} 条边界用例未达预期`);
  assert.equal(outcomes.length, BOUNDARY_CASES.length);
});
