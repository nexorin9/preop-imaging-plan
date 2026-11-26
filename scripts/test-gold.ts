/**
 * 金标准回归（`npm run test:gold`）。
 *
 * 三件事，一条命令跑完：
 *
 * 1. **全量评估** `tests/gold/`：跑的是产品真实的判定入口
 *    （`domain/planEntry.ts` 绑定链 / `rules/engine.ts` 硬拒判 / `rules/hints.ts` 提示组
 *    / `domain/binding.ts` 身份查对 / `domain/planVersion.ts` 版本链），
 *    评估入口是 `server/src/rules/evaluate.ts`——**不在回归里另写一套规则**；
 * 2. **输出三个数**：precision / recall / 拒判率写进 `reports/gold-matrix.json`，
 *    并与 **spec.md §7 写下的门槛**（precision ≥ 0.90、recall ≥ 0.85）比对；
 * 3. **压力集隔离**：`tests/stress/` 只跑性能与鲁棒性，
 *    它的结果**不得**进入这三个数——本命令把这条纪律做成可核对的断言。
 *
 * 评估本身由 `scripts/eval-gold.ts` 执行（唯一真源，本命令不重写一遍规则）；
 * 本命令是**闸门**：跑完评估 → 核对产物 → 核对门槛 → 核对数据集隔离 → 出报告。
 *
 * 产物：
 * - `reports/gold-matrix.json`：三个数 + 混淆矩阵 + 逐条明细 + 本次的回归判定；
 * - `reports/gold-regression.json`：本闸门的逐项检查结果。
 *
 * 退出码：门槛不达标 / 门槛与 spec.md 写的不一致 / 压力集串进判分 → 1。
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GOLD_THRESHOLDS,
  evaluateStressSet,
  loadGoldFixtures,
} from '../server/src/rules/evaluate.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPORTS_DIR = join(PROJECT_ROOT, 'reports');
const GOLD_DIR = join(PROJECT_ROOT, 'tests', 'gold');
const STRESS_DIR = join(PROJECT_ROOT, 'tests', 'stress');
const MATRIX_PATH = join(REPORTS_DIR, 'gold-matrix.json');

/** 逐项检查的结果。 */
interface Check {
  key: string;
  label: string;
  passed: boolean;
  detail: string;
}

/** 从 spec.md §7 里读出门槛数字（读不到就退回代码常量，并如实说明）。 */
function readSpecThresholds(): { precision: number | null; recall: number | null; source: string } {
  const specPath = join(PROJECT_ROOT, '..', 'spec.md');
  if (!existsSync(specPath)) {
    return { precision: null, recall: null, source: 'spec.md 不在发布目录内，本次只与代码门槛比对' };
  }
  const text = readFileSync(specPath, 'utf8');
  const precision = text.match(/precision\s*≥\s*([01](?:\.\d+)?)/);
  const recall = text.match(/recall\s*≥\s*([01](?:\.\d+)?)/);
  return {
    precision: precision ? Number.parseFloat(precision[1]) : null,
    recall: recall ? Number.parseFloat(recall[1]) : null,
    source: 'spec.md §7',
  };
}

/** 判定键是否出现在对象的键集合里（不递归——压力集报告是扁平的）。 */
function hasKey(obj: unknown, key: string): boolean {
  return typeof obj === 'object' && obj !== null && key in obj;
}

function main(): void {
  const checks: Check[] = [];

  /* 1. 跑产品真实的评估入口。 */
  const evalScript = join(PROJECT_ROOT, 'scripts', 'eval-gold.ts');
  const evaluated = spawnSync(process.execPath, [evalScript], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
  });
  checks.push({
    key: 'evaluation_ran',
    label: '金标准评估跑通（scripts/eval-gold.ts）',
    passed: evaluated.status === 0,
    detail:
      evaluated.status === 0
        ? '评估入口退出码 0'
        : `评估入口退出码 ${evaluated.status}：${(evaluated.stderr ?? '').trim().split('\n').slice(-3).join(' / ')}`,
  });

  if (!existsSync(MATRIX_PATH)) {
    writeFileSync(
      join(REPORTS_DIR, 'gold-regression.json'),
      `${JSON.stringify(
        {
          report: 'gold-regression',
          generated_at: new Date().toISOString(),
          passed: false,
          checks,
          error: '评估跑完但没有产出 reports/gold-matrix.json',
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    process.stderr.write('金标准评估没有产出 reports/gold-matrix.json，回归不通过。\n');
    process.exit(1);
  }

  const matrix = JSON.parse(readFileSync(MATRIX_PATH, 'utf8')) as Record<string, unknown>;

  /* 2. 三个数在不在、是不是有限数。 */
  const threeNumbers = ['precision', 'recall', 'rejection_rate'] as const;
  for (const key of threeNumbers) {
    const value = matrix[key];
    checks.push({
      key: `number_${key}`,
      label: `三个数之一：${key}`,
      passed: typeof value === 'number' && Number.isFinite(value),
      detail: `reports/gold-matrix.json 的 ${key} = ${String(value)}`,
    });
  }

  /* 3. 与 spec.md 写下的门槛比对。 */
  const spec = readSpecThresholds();
  const codePrecision = GOLD_THRESHOLDS.precision;
  const codeRecall = GOLD_THRESHOLDS.recall;
  checks.push({
    key: 'thresholds_match_spec',
    label: '门槛与 spec.md 写的一致',
    passed:
      (spec.precision === null || Math.abs(spec.precision - codePrecision) < 1e-9) &&
      (spec.recall === null || Math.abs(spec.recall - codeRecall) < 1e-9),
    detail: `代码门槛 precision ≥ ${codePrecision} / recall ≥ ${codeRecall}；${spec.source}：` +
      `precision ≥ ${spec.precision ?? '（未读到）'} / recall ≥ ${spec.recall ?? '（未读到）'}`,
  });

  const precision = typeof matrix.precision === 'number' ? matrix.precision : 0;
  const recall = typeof matrix.recall === 'number' ? matrix.recall : 0;
  checks.push({
    key: 'precision_meets_threshold',
    label: `precision 不低于门槛 ${codePrecision}`,
    passed: precision >= codePrecision,
    detail: `实测 precision = ${precision.toFixed(4)}`,
  });
  checks.push({
    key: 'recall_meets_threshold',
    label: `recall 不低于门槛 ${codeRecall}`,
    passed: recall >= codeRecall,
    detail: `实测 recall = ${recall.toFixed(4)}`,
  });
  checks.push({
    key: 'thresholds_met_flag',
    label: '评估报告自评门槛结论为达标',
    passed: matrix.thresholds_met === true,
    detail: `reports/gold-matrix.json 的 thresholds_met = ${String(matrix.thresholds_met)}`,
  });

  /* 4. 样本规模与负样本占比（金标准的地基）。 */
  const fixtures = loadGoldFixtures(GOLD_DIR);
  const negatives = fixtures.filter((item) => item.is_negative === true).length;
  checks.push({
    key: 'sample_size',
    label: '金标准样例数 ≥ 60',
    passed: fixtures.length >= 60,
    detail: `tests/gold/ 实有 ${fixtures.length} 例`,
  });
  checks.push({
    key: 'negative_ratio',
    label: '负样本占比 ≥ 50%',
    passed: fixtures.length > 0 && negatives / fixtures.length >= 0.5,
    detail: `负样本 ${negatives} / ${fixtures.length} = ${((negatives / Math.max(fixtures.length, 1)) * 100).toFixed(1)}%`,
  });
  checks.push({
    key: 'matrix_total_matches_fixtures',
    label: '评估总数与夹具条数一致',
    passed: matrix.total === fixtures.length,
    detail: `报告 total = ${String(matrix.total)}，夹具 ${fixtures.length} 条`,
  });

  /* 5. 压力集隔离：压力集的结果不进这三个数。 */
  const stressResult = evaluateStressSet(STRESS_DIR);
  const stressKeys = Object.keys(stressResult);
  const leakedKeys = threeNumbers.filter((key) => stressKeys.includes(key));
  checks.push({
    key: 'stress_has_no_scoring_fields',
    label: '压力集评估结果里没有判分字段',
    passed: leakedKeys.length === 0,
    detail:
      leakedKeys.length === 0
        ? `压力集评估只产出 ${stressKeys.join('、')}（无 precision / recall / 拒判率）`
        : `压力集评估里混进了 ${leakedKeys.join('、')}`,
  });

  const stressReportPath = join(REPORTS_DIR, 'stress-eval.json');
  if (existsSync(stressReportPath)) {
    const stressReport = JSON.parse(readFileSync(stressReportPath, 'utf8')) as Record<string, unknown>;
    const reportLeaks = threeNumbers.filter((key) => hasKey(stressReport, key));
    checks.push({
      key: 'stress_report_no_scoring_fields',
      label: '压力集报告文件里没有判分字段',
      passed: reportLeaks.length === 0 && stressReport.participates_in_scoring === false,
      detail:
        reportLeaks.length === 0
          ? `reports/stress-eval.json 的 participates_in_scoring = ${String(stressReport.participates_in_scoring)}`
          : `reports/stress-eval.json 里混进了 ${reportLeaks.join('、')}`,
    });
  } else {
    checks.push({
      key: 'stress_report_no_scoring_fields',
      label: '压力集报告文件里没有判分字段',
      passed: true,
      detail: 'reports/stress-eval.json 还没生成（压力集评估只在需要时跑），本项不拦',
    });
  }

  /* 压力集的样例编号不得出现在金标准评估里。 */
  const goldCaseIds = new Set(fixtures.map((item) => item.case_id));
  const stressIdsInGold = [...goldCaseIds].filter((id) => id.startsWith('C-DS-'));
  checks.push({
    key: 'stress_not_in_gold',
    label: '压力集样例没有混进金标准',
    passed: stressIdsInGold.length === 0,
    detail:
      stressIdsInGold.length === 0
        ? `金标准 ${fixtures.length} 例里没有压力集编号`
        : `金标准里混进了 ${stressIdsInGold.join('、')}`,
  });

  const passed = checks.every((item) => item.passed);

  /* 5. 把回归判定写回三个数所在的那份产物（不改原有字段，只加一段）。 */
  const enriched = {
    ...matrix,
    regression: {
      report: 'gold-regression',
      generated_at: new Date().toISOString(),
      thresholds_source: spec.source,
      spec_thresholds: { precision: spec.precision, recall: spec.recall },
      code_thresholds: { precision: codePrecision, recall: codeRecall },
      checks,
      passed,
    },
  };
  writeFileSync(MATRIX_PATH, `${JSON.stringify(enriched, null, 2)}\n`, 'utf8');

  mkdirSync(REPORTS_DIR, { recursive: true });
  writeFileSync(
    join(REPORTS_DIR, 'gold-regression.json'),
    `${JSON.stringify(
      {
        report: 'gold-regression',
        generated_at: new Date().toISOString(),
        total: fixtures.length,
        positives: fixtures.length - negatives,
        negatives,
        negative_ratio: fixtures.length > 0 ? negatives / fixtures.length : 0,
        precision,
        recall,
        rejection_rate: typeof matrix.rejection_rate === 'number' ? matrix.rejection_rate : null,
        thresholds: { precision: codePrecision, recall: codeRecall },
        thresholds_source: spec.source,
        stress_total: stressResult.total,
        stress_participates_in_scoring: false,
        checks,
        passed,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  /* 人读摘要。 */
  const lines: string[] = [];
  lines.push('=== 金标准回归 ===');
  lines.push(
    `样例 ${fixtures.length} 例（正例 ${fixtures.length - negatives} / 负例 ${negatives}，` +
      `负样本占比 ${((negatives / Math.max(fixtures.length, 1)) * 100).toFixed(1)}%）`,
  );
  lines.push(`precision ${precision.toFixed(4)}（门槛 ≥ ${codePrecision}）`);
  lines.push(`recall    ${recall.toFixed(4)}（门槛 ≥ ${codeRecall}）`);
  lines.push(
    `拒判率    ${typeof matrix.rejection_rate === 'number' ? matrix.rejection_rate.toFixed(4) : '（未产出）'}`,
  );
  lines.push(`压力集    ${stressResult.total} 例，只跑鲁棒性，不参与判分`);
  lines.push('');
  for (const item of checks) {
    lines.push(`  ${item.passed ? '✓' : '✗'} ${item.label}：${item.detail}`);
  }
  lines.push('');
  lines.push(`结论：${passed ? '通过（门槛达标，压力集未串进判分）' : '未通过'}`);
  lines.push('产物：reports/gold-matrix.json、reports/gold-regression.json');
  process.stdout.write(`${lines.join('\n')}\n`);

  if (!passed) {
    process.stderr.write('金标准回归未通过：门槛不达标，或门槛与 spec.md 写的不一致，或压力集串进了判分。\n');
    process.exit(1);
  }
}

main();
