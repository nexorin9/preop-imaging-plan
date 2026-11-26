/**
 * 生成样例投递文件（真 xlsx），落到 `tests/samples/delivery/`。
 *
 * 为什么要入库一个二进制 xlsx：README 的「快速开始」要能让人**一条命令**读到东西，
 * 而这一路的输入就是 xlsx 文件。夹具留在仓库里，命令才跑得通、也才复核得了。
 *
 * 样例刻意带着现场的那些毛病（合并单元格 / 隐藏行 / 空行 / 合计行 / 重复投递 / 表尾页脚），
 * 让人一眼看出读得对不对，而不只是「跑通了」。
 *
 * 本文件是**样例数据生成器**，不是产品主路径的一部分；真实投递文件由排台系统导出。
 *
 * 排台日可以按参数切换：`node scripts/gen-sample-delivery.ts --day 2026-11-26`。
 * 为什么要有这个参数：投递文件按 `<前缀>_<YYYY-MM-DD>[_<院区>].xlsx` 命名，
 * 适配器**只认当天那份**。库里留一份固定日期的样例，别人克隆下来当天打开
 * 台次板就是空的；按参数再生成一份当天的，本机演示才跑得通。
 * 默认仍是 `2026-11-25`（README 与 conformance 夹具引用的是那一份）。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildXlsx } from '../server/src/adapters/__tests__/xlsxWriter.ts';
import type { FixtureCell } from '../server/src/adapters/__tests__/xlsxWriter.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 样例的排台日（文件名里必须带这个日期，适配器才认）。 */
const DEFAULT_DAY = '2026-11-25';

function parseDayArg(argv: readonly string[]): string {
  const index = argv.indexOf('--day');
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (value === undefined) return DEFAULT_DAY;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`--day 必须是 YYYY-MM-DD，收到：${value}`);
  }
  return value;
}

const DAY = parseDayArg(process.argv.slice(2));
/** 台次号 / 住院号里的日期段，跟着排台日走，避免不同日期的样例撞号。 */
const DAY_TAG = DAY.replace(/-/g, '');

const HEADER: FixtureCell[] = [
  '台次号',
  '住院号',
  '患者标识',
  '手术科室',
  '手术级别',
  '手术部位',
  '排台时间',
  '术者代码',
  '术者姓名',
  '台次状态',
];

function caseRow(overrides: Partial<Record<number, FixtureCell>> = {}): FixtureCell[] {
  const base: FixtureCell[] = [
    `TK${DAY_TAG}001`,
    `ZY${DAY_TAG}001`,
    'P000123',
    'ORTHO',
    '3',
    'FEMUR_NECK',
    `${DAY} 08:30:00`,
    'D0017',
    '张一鸣',
    '已排台',
  ];
  for (const [index, value] of Object.entries(overrides)) base[Number(index)] = value;
  return base;
}

const bytes = buildXlsx([
  {
    name: '排台',
    rows: [
      HEADER,
      caseRow(),
      // 台次号合并到第 3 行：值只写在左上角（读的时候要向下填）。
      caseRow({ 0: null, 6: `${DAY} 10:00:00` }),
      // 空行。
      [null, null, null, null, null, null, null, null, null, null],
      // 合计行（数据区里混进来的小计）。
      ['合计', null, null, null, null, null, null, null, null, '共 2 台'],
      caseRow({ 0: `TK${DAY_TAG}002`, 1: `ZY${DAY_TAG}002`, 6: `${DAY} 14:00:00` }),
      // 隐藏行（导出模板把已取消的台次藏起来）。
      caseRow({ 0: `TK${DAY_TAG}003`, 1: `ZY${DAY_TAG}003`, 6: `${DAY} 16:00:00` }),
      // 重复投递：与第 2 行同一台次同一时间。
      caseRow(),
      // 表尾页脚行（台次号列空着）。
      [null, null, null, null, null, null, null, null, null, '导出人：排班员'],
    ],
    hidden_rows: [7],
    merges: ['A2:A3'],
  },
]);

const outDir = join(PROJECT_ROOT, 'tests', 'samples', 'delivery');
mkdirSync(outDir, { recursive: true });
const outPath = join(outDir, `排台_${DAY}_东院区.xlsx`);
writeFileSync(outPath, bytes);

console.log(`样例投递文件已生成：${outPath}`);
console.log(`  字节数：${bytes.length}`);
console.log(`  读它：SCHEDULING_FILE_DIR=tests/samples/delivery npm run file-adapter -- --date ${DAY}`);
