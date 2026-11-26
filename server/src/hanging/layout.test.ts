import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildViewportGrid, LayoutError, parseLayout } from './layout.ts';
import { role } from './protocol.ts';

test('parseLayout：1×1 / 1×2 / 1×3 三种排版都能解析，中文乘号与大小写通吃', () => {
  assert.deepEqual(
    { shape: parseLayout('1x1').shape, columns: parseLayout('1x1').columns },
    { shape: 'single', columns: 1 },
  );
  assert.equal(parseLayout('1x2').shape, 'dual');
  assert.equal(parseLayout('1×2').columns, 2);
  assert.equal(parseLayout('1X3').shape, 'triple');
  assert.equal(parseLayout('1x3').columns, 3);
  assert.equal(parseLayout({ rows: 1, columns: 2 }).shape, 'dual');
  assert.equal(parseLayout('1x2').label, '双视口（左右并排）');
});

test('parseLayout：不支持的排版显式报错，不静默兜底', () => {
  assert.throws(
    () => parseLayout('2x2'),
    (error: unknown) => error instanceof LayoutError && error.code === 'LAYOUT_UNSUPPORTED',
  );
  assert.throws(
    () => parseLayout('2x1'),
    (error: unknown) => error instanceof LayoutError && error.code === 'LAYOUT_UNSUPPORTED',
  );
  assert.throws(
    () => parseLayout({ rows: 1.5, columns: 2 }),
    (error: unknown) => error instanceof LayoutError && error.code === 'LAYOUT_INVALID_SPEC',
  );
});

test('buildViewportGrid：视口职责按格序铺开，多余格子留空', () => {
  const grid = buildViewportGrid(parseLayout('1x3'), [
    role('ap'),
    role('lateral'),
    role('comparison', { label: '冠状位' }),
  ]);
  assert.equal(grid.cells.length, 3);
  assert.equal(grid.assignedCount, 3);
  assert.deepEqual(grid.cells.map((cell) => cell.label), ['正位', '侧位', '冠状位']);
  assert.deepEqual(grid.cells.map((cell) => cell.column), [0, 1, 2]);
  assert.deepEqual(grid.cells.map((cell) => cell.row), [0, 0, 0]);
});

test('buildViewportGrid：角色多于格子时报错，角色少于格子时留备用格', () => {
  assert.throws(
    () => buildViewportGrid(parseLayout('1x1'), [role('ap'), role('lateral')]),
    (error: unknown) => error instanceof LayoutError && error.code === 'LAYOUT_ROLE_OVERFLOW',
  );
  const grid = buildViewportGrid(parseLayout('1x2'), [role('ap')]);
  assert.equal(grid.assignedCount, 1);
  assert.equal(grid.cells[1]?.assigned, false);
  assert.equal(grid.cells[1]?.label, '备用视口');
});
