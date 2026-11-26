/**
 * 失败路径回归（`npm run test:failures`）。
 *
 * 把「现场会遇到的坏情况」变成一条可重复执行的命令：
 * 归档挂了、令牌过期了、投递件改了表头、编码认不出、排台服务 5xx、
 * 网络断了、术者手快点两下提交——每一条都要有确定的错误码、确定的界面口径，
 * 并且**服务不 500、数据不被静默改写**。
 *
 * 产物：`reports/failure-regression.json`（逐条用例 + 各面覆盖清单）。
 * 任一条不站住 → 退出码 1。
 *
 * 与各模块自带单测的分工：那些单测管「这一条路径自己走得对不对」，
 * 本脚本管「**所有失败路径一起走一遍时，产品整体还站得住吗**」——
 * 后者坏了，前者全绿也救不了。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runFailureRegression } from './lib/failureHarness.ts';
import type { FailureCaseResult } from './lib/failureHarness.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const AREA_LABELS: Record<string, string> = {
  archive: '归档读',
  case_source: '台次取数',
  writeback: '写回',
  idempotency: '幂等',
  draft: '保存草稿',
  service: '服务整体',
  data: '数据不被静默改写',
};

function render(report: Awaited<ReturnType<typeof runFailureRegression>>): string {
  const lines: string[] = [];
  lines.push('=== 失败路径回归 ===');
  lines.push(`用例总数：${report.total}　通过：${report.passed_count}　失败：${report.failed_count}`);
  lines.push('');
  lines.push('--- 各面覆盖 ---');
  for (const item of report.coverage) {
    lines.push(
      `  ${AREA_LABELS[item.area] ?? item.area}（${item.count} 条）：${item.scenarios.join('、')}`,
    );
  }
  lines.push('');
  lines.push('--- 逐条用例 ---');
  for (const item of report.cases) {
    const mark = item.passed ? '✓' : '✗';
    lines.push(
      `  ${mark} [${AREA_LABELS[item.area] ?? item.area}] ${item.label}：${item.actual ?? '（无）'}` +
        `（期望 ${item.expected}）`,
    );
    if (!item.passed) {
      lines.push(`      未通过原因：${item.failure_reason ?? '（未记录）'}`);
    }
  }
  lines.push('');
  lines.push(`结论：${report.all_passed ? '通过（失败路径全部有确定口径，服务不 500，数据未被静默改写）' : '未通过'}`);
  return lines.join('\n');
}

/** 把用例的断言逐条摊平，便于报告里查「这条路径验到了什么」。 */
function withAssertions(cases: FailureCaseResult[]): FailureCaseResult[] {
  return cases;
}

async function main(): Promise<void> {
  const report = await runFailureRegression(PROJECT_ROOT);
  const reportPath = join(PROJECT_ROOT, 'reports', 'failure-regression.json');
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(
    reportPath,
    `${JSON.stringify({ ...report, cases: withAssertions(report.cases) }, null, 2)}\n`,
    'utf8',
  );

  process.stdout.write(`${render(report)}\n`);
  process.stdout.write(`报告已落：${reportPath}\n`);

  if (!report.all_passed) {
    process.stdout.write('失败路径回归未通过：至少一条失败路径没有确定口径，或服务整体 500、或数据被静默改写。\n');
    process.exitCode = 1;
  }
}

await main();
