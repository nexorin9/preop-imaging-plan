/**
 * 回归总表（`npm run test:regression`）。
 *
 * 三套回归各管一件事，这里把它们串成一条命令并落一份人读的结论：
 *
 * | 回归 | 管什么 | 入口 |
 * |---|---|---|
 * | 三路 conformance | 同一份台次事实，三种取数形态读进来是不是同一个台次 | `scripts/conformance.ts` |
 * | 金标准回归 | 判定内核判得对不对（precision / recall / 拒判率三个数） | `scripts/test-gold.ts` |
 * | 失败路径回归 | 出事的时候产品还站不站得住（不 500、不静默改数据） | `scripts/test-failures.ts` |
 *
 * 产物：`reports/regression.md`（三套回归的通过情况 + 三个判定指标 + 失败路径覆盖清单）。
 *
 * 任一套不绿 → 退出码 1。回归表的用途是**在改动之后重新证明一遍**，
 * 不是写一次就贴在那儿好看。
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPORTS_DIR = join(PROJECT_ROOT, 'reports');

/** 跑一个回归脚本，返回退出码与末尾摘要。 */
function runScript(name: string): { exit_code: number; summary: string } {
  const script = join(PROJECT_ROOT, 'scripts', name);
  const result = spawnSync(process.execPath, [script], { cwd: PROJECT_ROOT, encoding: 'utf8' });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  const lines = output.split('\n').filter((line) => line.trim() !== '');
  return {
    exit_code: result.status ?? 1,
    summary: lines.length > 0 ? (lines[lines.length - 1] ?? '').trim() : '（无输出）',
  };
}

interface JsonObject {
  [key: string]: unknown;
}

function readJson(path: string): JsonObject | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as JsonObject;
  } catch {
    return null;
  }
}

function num(value: unknown): string {
  return typeof value === 'number' ? value.toFixed(4) : '（缺）';
}

function main(): void {
  mkdirSync(REPORTS_DIR, { recursive: true });

  /* 三套回归依次跑。 */
  const conformance = runScript('conformance.ts');
  const gold = runScript('test-gold.ts');
  const failures = runScript('test-failures.ts');

  const conformanceReport = readJson(join(REPORTS_DIR, 'adapter-conformance.json'));
  const goldReport = readJson(join(REPORTS_DIR, 'gold-regression.json'));
  const goldMatrix = readJson(join(REPORTS_DIR, 'gold-matrix.json'));
  const failureReport = readJson(join(REPORTS_DIR, 'failure-regression.json'));

  const conformancePassed = conformance.exit_code === 0 && conformanceReport?.passed === true;
  const goldPassed = gold.exit_code === 0 && goldReport?.passed === true;
  const failuresPassed = failures.exit_code === 0 && failureReport?.all_passed === true;

  const precision = goldMatrix?.precision;
  const recall = goldMatrix?.recall;
  const rejectionRate = goldMatrix?.rejection_rate;

  const comparison = (conformanceReport?.comparison ?? {}) as JsonObject;
  const comparisonCases = comparison.case_count;
  const comparisonEqual = comparison.equal_case_count;
  const comparisonDiffs = Array.isArray(comparison.diffs) ? comparison.diffs.length : 0;

  const failureCases = Array.isArray(failureReport?.cases) ? (failureReport.cases as JsonObject[]) : [];
  const failureCoverage = Array.isArray(failureReport?.coverage)
    ? (failureReport.coverage as JsonObject[])
    : [];

  const lines: string[] = [];
  lines.push('# 回归总表');
  lines.push('');
  lines.push(
    `> 三套回归各管一件事：取数口径一致（conformance）、判定判得对（金标准）、出事时还站得住（失败路径）。` +
      `本次结论：**${conformancePassed && goldPassed && failuresPassed ? '三套全绿' : '有未通过项'}**。`,
  );
  lines.push('');
  lines.push(`生成时间：${new Date().toISOString()}`);
  lines.push('');

  /* 1. 三套回归的通过情况。 */
  lines.push('## 1. 三套回归的通过情况');
  lines.push('');
  lines.push('| 回归 | 命令 | 管什么 | 结论 | 产物 |');
  lines.push('|---|---|---|---|---|');
  lines.push(
    `| 三路 conformance | \`npm run test:conformance\` | 同一份台次事实经只读视图 / 文件投递 / 排台接口读进来是不是同一个台次 | ` +
      `${conformancePassed ? '✅ 通过' : '❌ 未通过'} | \`reports/adapter-conformance.json\` |`,
  );
  lines.push(
    `| 金标准回归 | \`npm run test:gold\` | 判定内核判得对不对（precision / recall / 拒判率） | ` +
      `${goldPassed ? '✅ 通过' : '❌ 未通过'} | \`reports/gold-matrix.json\`、\`reports/gold-regression.json\` |`,
  );
  lines.push(
    `| 失败路径回归 | \`npm run test:failures\` | 出事的时候产品还站不站得住（不 500、不静默改数据） | ` +
      `${failuresPassed ? '✅ 通过' : '❌ 未通过'} | \`reports/failure-regression.json\` |`,
  );
  lines.push('');

  /* 2. 三个判定指标数字。 */
  lines.push('## 2. 三个判定指标');
  lines.push('');
  lines.push('| 指标 | 数值 | 门槛 | 口径 |');
  lines.push('|---|---|---|---|');
  lines.push(
    `| precision | ${num(precision)} | ≥ ${num((goldReport?.thresholds as JsonObject | {})?.precision)} | ` +
      '期望通过且判通过 / 期望通过且判通过 + 期望负例却放过 |',
  );
  lines.push(
    `| recall | ${num(recall)} | ≥ ${num((goldReport?.thresholds as JsonObject | {})?.recall)} | ` +
      '期望通过且判通过 / 期望通过且判通过 + 期望通过却没通过 |',
  );
  lines.push(
    `| 拒判率 | ${num(rejectionRate)} | 单独统计 | 期望 pass 却输出 reject / degrade 的样例数 / 正例总数 |`,
  );
  lines.push('');
  lines.push(
    `样本：${String(goldReport?.total ?? '（缺）')} 例金标准（负样本 ${String(goldReport?.negatives ?? '（缺）')} 例，` +
      `占比 ${num((goldReport?.negative_ratio as number) ?? null)}）。` +
      `压力集 ${String(goldReport?.stress_total ?? '（缺）')} 例只跑性能与鲁棒性，**不进入上面三个数**。`,
  );
  lines.push('');

  /* 3. 取数口径一致。 */
  lines.push('## 3. 取数口径一致（三路 conformance）');
  lines.push('');
  lines.push(
    `参与比对的台次 ${String(comparisonCases ?? '（缺）')} 条，逐字段相等 ${String(comparisonEqual ?? '（缺）')} 条，` +
      `差异字段 ${String(comparisonDiffs)} 处。`,
  );
  lines.push('');
  const carriers = Array.isArray(conformanceReport?.carriers)
    ? (conformanceReport.carriers as JsonObject[])
    : [];
  if (carriers.length > 0) {
    lines.push('| 取数形态 | 读到台次 | 降级行 | 整路受限 | 源列数 |');
    lines.push('|---|---|---|---|---|');
    for (const carrier of carriers) {
      lines.push(
        `| ${String(carrier.source ?? '')} | ${String(carrier.case_count ?? 0)} | ` +
          `${String(carrier.degraded_count ?? 0)} | ${carrier.source_restricted === true ? '是' : '否'} | ` +
          `${String((carrier.source_columns as unknown[] | undefined)?.length ?? 0)} |`,
      );
    }
    lines.push('');
  }
  const conformanceFailures = Array.isArray(conformanceReport?.failures)
    ? (conformanceReport.failures as JsonObject[])
    : [];
  lines.push(
    `失败路径错误码两两可区分：${conformanceReport?.failure_codes_distinct === true ? '是' : '否'}` +
      `（${conformanceFailures.length} 条：${conformanceFailures.map((item) => String(item.actual_code ?? '')).join('、')}）。`,
  );
  lines.push('');

  /* 4. 失败路径覆盖清单。 */
  lines.push('## 4. 失败路径覆盖清单');
  lines.push('');
  lines.push(
    `失败路径回归共 ${String(failureReport?.total ?? 0)} 条用例，通过 ${String(failureReport?.passed_count ?? 0)} 条，` +
      `未通过 ${String(failureReport?.failed_count ?? 0)} 条。`,
  );
  lines.push('');
  lines.push('| 面 | 条数 | 场景 |');
  lines.push('|---|---|---|');
  for (const item of failureCoverage) {
    const scenarios = Array.isArray(item.scenarios) ? (item.scenarios as unknown[]) : [];
    lines.push(`| ${String(item.area ?? '')} | ${String(item.count ?? 0)} | ${scenarios.join('、')} |`);
  }
  lines.push('');
  lines.push('| 用例 | 期望 | 实际 | 徽标 | 结论 |');
  lines.push('|---|---|---|---|---|');
  for (const item of failureCases) {
    lines.push(
      `| ${String(item.label ?? '')} | ${String(item.expected ?? '')} | ${String(item.actual ?? '')} | ` +
        `${String(item.badge ?? '')} | ${item.passed === true ? '✅' : `❌ ${String(item.failure_reason ?? '')}`} |`,
    );
  }
  lines.push('');

  /* 5. 怎么复跑。 */
  lines.push('## 5. 怎么复跑');
  lines.push('');
  lines.push('```bash');
  lines.push('npm run test:conformance   # 三路取数口径一致');
  lines.push('npm run test:gold          # 金标准对拍（三个数写进 reports/gold-matrix.json）');
  lines.push('npm run test:failures      # 失败路径回归');
  lines.push('npm run test:regression    # 三套一起跑，落本表');
  lines.push('```');
  lines.push('');
  lines.push(
    '> 三套回归都用**真协议**跑：只读视图那路起真的 MySQL 协议替身，文件投递那路读真的 xlsx，' +
      '排台接口与写回那两路起真的 HTTP 服务，方案状态那几路用真的 SQLite 文件。' +
      '替身只出现在测试数据层，不冒充最终对接方式。',
  );
  lines.push('');

  const allPassed = conformancePassed && goldPassed && failuresPassed;
  lines.push(`## 6. 总判定`);
  lines.push('');
  lines.push(
    allPassed
      ? '三套回归全部通过：三路取数口径一致、判定门槛达标、失败路径不 500 且不静默改数据。'
      : `有未通过项：conformance ${conformancePassed ? '通过' : '未通过'}（${conformance.summary}）、` +
        `金标准 ${goldPassed ? '通过' : '未通过'}（${gold.summary}）、` +
        `失败路径 ${failuresPassed ? '通过' : '未通过'}（${failures.summary}）。`,
  );
  lines.push('');

  writeFileSync(join(REPORTS_DIR, 'regression.md'), `${lines.join('\n')}\n`, 'utf8');

  process.stdout.write('=== 回归总表 ===\n');
  process.stdout.write(
    `conformance：${conformancePassed ? '通过' : '未通过'}（${conformance.summary}）\n`,
  );
  process.stdout.write(
    `金标准　　：${goldPassed ? '通过' : '未通过'}（${gold.summary}）` +
      `　precision ${num(precision)} / recall ${num(recall)} / 拒判率 ${num(rejectionRate)}\n`,
  );
  process.stdout.write(
    `失败路径　：${failuresPassed ? '通过' : '未通过'}（${failures.summary}）\n`,
  );
  process.stdout.write('产物：reports/regression.md\n');

  if (!allPassed) {
    process.exit(1);
  }
}

main();
