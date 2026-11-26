/**
 * 生成 reports/geometry-cases.json：几何算子边界用例的用例数与失败数。
 *
 * 报告里的每个数字都来自 `server/src/measurements/boundaryCases.ts` 的用例表
 * （唯一真源），脚本只负责跑一遍并排版——报告不会和实现走散。
 *
 * 用法：npm run report:geometry
 * 退出码：全部用例通过为 0；有未达预期的用例为 1。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BOUNDARY_CASES,
  REQUIRED_CATEGORIES,
  countByCategory,
  runAllBoundaryCases,
} from '../server/src/measurements/boundaryCases.ts';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPORT_PATH = join(PROJECT_ROOT, 'reports', 'geometry-cases.json');

const outcomes = runAllBoundaryCases();
const failed = outcomes.filter((item) => !item.matched);
const counts = countByCategory(outcomes);

const report = {
  report: 'geometry-cases',
  generated_at: new Date().toISOString(),
  /** 用例总数。 */
  total_cases: outcomes.length,
  /** 通过数。 */
  passed_cases: outcomes.length - failed.length,
  /** 失败数。 */
  failed_cases: failed.length,
  /** 必答七类是否齐备。 */
  required_categories: REQUIRED_CATEGORIES,
  missing_categories: REQUIRED_CATEGORIES.filter((category) => (counts[category] ?? 0) === 0),
  cases_by_category: counts,
  /** 判定口径说明：为什么有的算、有的拒。 */
  verdict_policy: {
    '负坐标': '合法。几何是平移不变的；只有在已知影像范围（bounds）时才判越界。',
    '点重合 / 零长度线段': '不可测。0mm 病灶尺寸与 0 度入钉角不是有效测值，显式拒绝让术者重画。',
    '退化 ROI': '可算但要说。数值给出，shape 标 degenerate 并带出「请重画」提示。',
    '坐标越界': '已知影像范围时不可算，报 GEOMETRY_OUT_OF_BOUNDS 并回报越界点序号与坐标。',
  },
  failures: failed.map((item) => ({
    id: item.id,
    category: item.category,
    description: item.description,
    detail: item.detail,
  })),
  cases: outcomes.map((item) => ({
    id: item.id,
    category: item.category,
    description: item.description,
    expectation: item.expectation,
    status: item.status,
    value: item.value,
    shape: item.shape,
    longest: item.longest,
    shortest: item.shortest,
    error_code: item.error_code,
    error_message: item.error_message,
    matched: item.matched,
    detail: item.detail,
  })),
};

mkdirSync(dirname(REPORT_PATH), { recursive: true });
writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

console.log(`几何边界用例：共 ${report.total_cases} 条，通过 ${report.passed_cases} 条，失败 ${report.failed_cases} 条`);
console.log(`分类覆盖：${Object.entries(counts).map(([key, value]) => `${key} ${value}`).join(' · ')}`);
if (report.missing_categories.length > 0) {
  console.error(`缺少必答分类：${report.missing_categories.join('、')}`);
}
for (const failure of report.failures) {
  console.error(`未达预期 ${failure.id}：${failure.detail}`);
}
console.log(`报告已落盘：${REPORT_PATH}`);

process.exit(report.failed_cases === 0 && report.missing_categories.length === 0 ? 0 : 1);
