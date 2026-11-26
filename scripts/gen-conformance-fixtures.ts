/**
 * 生成 conformance 的文件投递载体（真 xlsx），落到 `tests/conformance/`。
 *
 * 为什么单独一个生成器：另外两份载体（只读视图导出结果 / 排台接口 JSON）是**手写**的
 * 文本夹具，可以直接 review；xlsx 是二进制，只能由脚本写出来。
 * 那就把「源」留成脚本里的**字面量**（raw 单元格值逐个写死，不经过任何归一函数），
 * 生成物提交进仓库；单测再现场重算一次并与仓库里的那份**逐字节比对**，
 * 保证「仓库里的 xlsx」与「脚本里的字面量」永远不会走散。
 *
 * 载体之间的差异是**故意的**：列名中文、排台时间是 Excel 序列号（日期样式）、
 * 编码带空格、小写、状态用英文规范值。归一管线要把这些差异吃干净，
 * 三路读进来的结果必须逐字段相等（这是 T41 的核心断言）。
 *
 * 本文件是**夹具生成器**，不是产品主路径的一部分；真实投递文件由排台系统导出。
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildXlsx, excelSerial } from '../server/src/adapters/__tests__/xlsxWriter.ts';
import type { FixtureCell } from '../server/src/adapters/__tests__/xlsxWriter.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 投递文件名必须带排台日：适配器按文件名日期挑当天的文件。 */
export const DELIVERY_FILE_NAME = '排台_2026-11-25_东院区.xlsx';

/** 表头（院内中文写法，与只读视图那一路同源）。 */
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
  '患者姓名',
  '台次状态',
];

/**
 * 三行台次的**原始单元格值**（逐个写死，不经过归一函数）。
 *
 * 与 `tests/conformance/case-sample.sql.json` / `case-sample.api.json`
 * 是同一批事实的不同写法：
 * - 第 1 行：科室 / 部位大小写与空格由本载体「最整齐」，另两路更乱；
 * - 第 2 行：排台时间写成 Excel 序列号（日期样式），状态写英文规范值；
 * - 第 3 行：排台时间是下午台次。
 */
const ROWS: FixtureCell[][] = [
  [
    'TK-DEMO-C01',
    'ZY-DEMO-C01',
    'P-DEMO-C01',
    'ORTHO',
    'III',
    'FEMUR_NECK',
    { serial: excelSerial('2026-11-25 08:30:00') },
    'D-DEMO-01',
    '示例术者甲',
    null,
    'scheduled',
  ],
  [
    'TK-DEMO-C02',
    'ZY-DEMO-C02',
    'P-DEMO-C02',
    'SPINE',
    'II',
    'L_TIBIA_PLATE',
    { serial: excelSerial('2026-11-25 10:00:00') },
    'D-DEMO-02',
    '示例术者乙',
    null,
    'cancelled',
  ],
  [
    'TK-DEMO-C03',
    'ZY-DEMO-C03',
    'P-DEMO-C03',
    'ORTHO',
    'III',
    'R_HUMERUS_SHAFT',
    { serial: excelSerial('2026-11-25 13:45:00') },
    'D-DEMO-01',
    '示例术者甲',
    null,
    'in_progress',
  ],
];

/** 生成投递载体的字节（确定性：同输入必得同字节）。 */
export function buildDeliveryCarrier(): Uint8Array {
  return buildXlsx([{ name: '排台', rows: [HEADER, ...ROWS] }]);
}

/** 载体字节的 sha256（用于报告与「仓库里的文件没走散」的核对）。 */
export function deliveryCarrierSha256(): string {
  return createHash('sha256').update(buildDeliveryCarrier()).digest('hex');
}

/** 把投递载体写到 `tests/conformance/`。 */
export function writeDeliveryCarrier(): { path: string; sha256: string; bytes: number } {
  const bytes = buildDeliveryCarrier();
  const outDir = join(PROJECT_ROOT, 'tests', 'conformance');
  mkdirSync(outDir, { recursive: true });
  const path = join(outDir, DELIVERY_FILE_NAME);
  writeFileSync(path, bytes);
  return {
    path,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.byteLength,
  };
}

// 直接运行时：写盘并打印指纹（`npm run gen:conformance-fixtures`）。
if (process.argv[1] && import.meta.url === `file://${resolve(process.argv[1])}`) {
  const first = buildDeliveryCarrier();
  const second = buildDeliveryCarrier();
  const deterministic = Buffer.compare(Buffer.from(first), Buffer.from(second)) === 0;
  const written = writeDeliveryCarrier();
  process.stdout.write(
    `投递载体已生成：${written.path}\n` +
      `字节数：${written.bytes}\n` +
      `sha256：${written.sha256}\n` +
      `两次生成逐字节一致：${deterministic ? '是' : '否'}\n`,
  );
  if (!deterministic) process.exitCode = 1;
}
