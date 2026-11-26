/**
 * 三路取数 conformance 合验（`npm run test:conformance`）。
 *
 * 同一份脱敏台次事实经三种真实取数形态读入 —— 院内只读视图（真的 MySQL 协议替身）、
 * 排台每日导出 xlsx（真的 xlsx 文件）、排台正式接口（真的 HTTP 服务）—— 归一之后
 * 必须逐字段相等；差异字段逐个列出并标出是哪一路不同。
 * 任何一条不等，退出码非 0。
 *
 * 产物：`reports/adapter-conformance.json`（三路字段比对结果 + 差异说明 + 失败路径汇总）。
 *
 * 与各适配器自带单测的分工：那些单测管「这一路自己读得对不对」，
 * 本脚本管「三路读出来的是不是同一件事」——后者错了，前者全绿也救不了。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  renderConformanceReport,
  runConformance,
} from '../server/src/adapters/__tests__/conformanceHarness.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 可选 `--root <目录>`：把夹具根目录指到别处。
 *
 * 用途是**反向验证**：复制一份夹具、改坏其中一份，再跑一次本脚本，
 * 断言它报出差异并以退出码 1 结束——检查器不是空转。
 */
function parseRootArg(argv: readonly string[]): string {
  const index = argv.indexOf('--root');
  if (index >= 0 && argv[index + 1]) return resolve(argv[index + 1]!);
  return PROJECT_ROOT;
}

async function main(): Promise<void> {
  const root = parseRootArg(process.argv.slice(2));
  const report = await runConformance(root);

  const reportPath = join(root, 'reports', 'adapter-conformance.json');
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  process.stdout.write(`${renderConformanceReport(report)}\n`);
  process.stdout.write(`报告已落：${reportPath}\n`);

  if (!report.passed) {
    process.stdout.write('conformance 未通过：三路归一结果不一致或失败路径不可区分。\n');
    process.exitCode = 1;
  }
}

await main();
