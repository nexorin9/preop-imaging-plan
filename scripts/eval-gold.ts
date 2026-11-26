/**
 * 判定内核与金标准对拍（`npm run eval:gold`）。
 *
 * 产物：
 * - `reports/gold-matrix.json`：precision / recall / 拒判率三个数 + 混淆矩阵 + 逐条明细；
 * - `reports/gold-matrix.md`：同一份结论的人读版（质控与内审直接看这份）；
 * - `reports/gold-mismatches.csv`：误判清单（case_id / 期望判定 / 实际判定 / 命中规则号 / 依据指针）；
 * - 加 `--attribute` 时另出 `reports/gold-attribution.json` / `reports/gold-attribution.md`：
 *   误判按规则号归因、四类误判计数、每条高贡献规则的最小修正方案（spec.md §5.3）。
 *
 * 退出码：门槛全部达标为 0；**任一门槛不达标为 1**（spec.md §7：
 * precision ≥ 0.90、recall ≥ 0.85，拒判率单独统计）。
 * `--attribute` 另有两道闸：判据代码指纹跑完前后不一致 → 1（归因改了判据是红线）；
 * 受控回归探针一条误判都造不出来 → 1（归因机器空转，等于没做）。
 *
 * 用法：
 * ```bash
 * npm run eval:gold                      # 对拍金标准（默认）
 * npm run eval:gold -- --attribute       # 对拍 + 误判归因与修正闭环
 * npm run eval:gold -- --set stress      # 只跑压力集鲁棒性（不判分）
 * ```
 *
 * **压力集不判分**：`tests/stress/` 的结果不得进入 precision / recall / 拒判率
 * （tests/gold/README.md §7）。这不是靠自觉——压力集走的是另一个入口，
 * 产出的报告里**根本没有**这三个字段，且金标准的报告不会被压力集覆盖。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FIX_HINT_LABELS,
  MISMATCH_KIND_CRITERIA,
  MISMATCH_KIND_LABELS,
  MISMATCH_KINDS,
  buildAttributionReport,
  ruleCodeDigest,
} from '../server/src/rules/attribution.ts';
import type { AttributionReport, MismatchAttribution } from '../server/src/rules/attribution.ts';
import {
  GOLD_THRESHOLDS,
  evaluateGoldSet,
  evaluateStressSet,
  loadGoldFixtures,
  verdictLabel,
} from '../server/src/rules/evaluate.ts';
import type { GoldMatrix } from '../server/src/rules/evaluate.ts';
import { runAllProbes } from '../server/src/rules/probes.ts';
import type { ProbeResult } from '../server/src/rules/probes.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPORTS_DIR = join(PROJECT_ROOT, 'reports');
const GOLD_DIR = join(PROJECT_ROOT, 'tests', 'gold');
const STRESS_DIR = join(PROJECT_ROOT, 'tests', 'stress');

function parseArgs(argv: string[]): { set: 'gold' | 'stress'; attribute: boolean } {
  const index = argv.indexOf('--set');
  const value = index >= 0 ? (argv[index + 1] ?? '') : 'gold';
  if (value !== 'gold' && value !== 'stress') {
    throw new Error(`--set 只接受 gold 或 stress，收到的是「${value}」`);
  }
  return { set: value, attribute: argv.includes('--attribute') };
}

function csvField(value: unknown): string {
  const text = value === undefined || value === null ? '' : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** 误判清单（逐条带期望判定、实际判定、命中规则号与依据指针）。 */
function buildMismatchCsv(matrix: GoldMatrix): string {
  const header = [
    'case_id',
    '期望判定',
    '实际判定',
    '期望规则号',
    '实际规则号',
    '期望提示码',
    '实际提示码',
    '依据指针',
    '结论说明',
  ];
  const lines = [header.join(',')];
  for (const item of matrix.mismatches) {
    lines.push(
      [
        item.case_id,
        item.expected_verdict,
        item.verdict,
        item.expected_rules.join(';'),
        item.matched_rules.join(';'),
        item.expected_warnings.join(';'),
        item.matched_warnings.join(';'),
        item.basis.map((pointer) => pointer.pointer).join(' | '),
        item.detail,
      ]
        .map(csvField)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

/** 人读版结论（质控与内审直接看这份）。 */
function buildMarkdown(matrix: GoldMatrix): string {
  const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;
  const lines: string[] = [];
  lines.push('# 判定内核 × 金标准对拍报告');
  lines.push('');
  lines.push(`> 样本 ${matrix.total} 例（正例 ${matrix.positives} / 负例 ${matrix.negatives}）；` +
    `门槛 precision ≥ ${GOLD_THRESHOLDS.precision}、recall ≥ ${GOLD_THRESHOLDS.recall}；` +
    `本次结论 **${matrix.thresholds_met ? '达标' : '不达标'}**。`);
  lines.push('');
  lines.push('## 三个数');
  lines.push('');
  lines.push('| 指标 | 数值 | 口径 |');
  lines.push('|---|---|---|');
  lines.push(`| precision | ${matrix.precision.toFixed(4)}（${pct(matrix.precision)}） | TP / (TP + FP)：期望通过且判通过 / 期望通过且判通过 + 期望负例却放过 |`);
  lines.push(`| recall | ${matrix.recall.toFixed(4)}（${pct(matrix.recall)}） | TP / (TP + FN)：期望通过且判通过 / 期望通过且判通过 + 期望通过却没通过 |`);
  lines.push(`| 拒判率 | ${matrix.rejection_rate.toFixed(4)}（${pct(matrix.rejection_rate)}） | 期望 pass 却输出 reject 或 degrade 的样例数 / 正例总数（既不算 TP 也不算 FP） |`);
  lines.push(`| 提示准确率 | ${matrix.prompt_accuracy.toFixed(4)}（${pct(matrix.prompt_accuracy)}） | 期望 warn 且判 warn 的样例数 / 期望 warn 的样例数（${matrix.expected_warn_count} 例） |`);
  lines.push('');
  lines.push('## 混淆矩阵');
  lines.push('');
  lines.push('| | 引擎判 pass | 引擎判非 pass |');
  lines.push('|---|---|---|');
  lines.push(`| 期望 pass（正例） | TP = ${matrix.matrix.true_positive} | FN = ${matrix.matrix.false_negative} |`);
  lines.push(`| 期望负例 | FP = ${matrix.matrix.false_positive} | TN = ${matrix.matrix.true_negative} |`);
  lines.push('');
  lines.push(`判定档分布：${JSON.stringify(matrix.verdict_distribution)}`);
  lines.push('');
  lines.push(`期望判定分布：${JSON.stringify(matrix.expected_distribution)}`);
  lines.push('');
  lines.push(
    `依据指针与人工标注逐字一致：${matrix.basis_matched} / ${matrix.basis_compared}（负例口径）。`,
  );
  lines.push('');
  lines.push('## 误判清单');
  lines.push('');
  if (matrix.mismatches.length === 0) {
    lines.push('无：逐条判定与人工标注完全一致。');
  } else {
    lines.push('| 样例 | 期望 | 实际 | 期望规则 | 实际规则 | 期望提示 | 实际提示 | 说明 |');
    lines.push('|---|---|---|---|---|---|---|---|');
    for (const item of matrix.mismatches) {
      lines.push(
        `| ${item.case_id} | ${item.expected_verdict} | ${item.verdict} | ` +
          `${item.expected_rules.join(';') || '—'} | ${item.matched_rules.join(';') || '—'} | ` +
          `${item.expected_warnings.join(';') || '—'} | ${item.matched_warnings.join(';') || '—'} | ` +
          `${item.detail.replace(/\|/g, '／')} |`,
      );
    }
  }
  lines.push('');
  lines.push('## 口径说明');
  lines.push('');
  lines.push('- 判定词表与统计口径见 `tests/gold/README.md` §2 / §7；判据边界裁定见 `tests/gold/review-log.md` §2 / §3。');
  lines.push('- 本轮 precision / recall 反映的是**规则实现**与**人工标注口径**的一致性，不等于临床结论正确性。');
  lines.push('- `tests/stress/` 压力集的结果**不进入**本表任何数字。');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

/* ------------------------------------------------------------------ *
 * 误判归因（--attribute）
 * ------------------------------------------------------------------ */

/** 归因报告的人读版（质控与内审直接看这份）。 */
function buildAttributionMarkdown(
  report: AttributionReport,
  probes: ProbeResult[],
): string {
  const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;
  const lines: string[] = [];
  const base = report.baseline;

  lines.push('# 误判归因与规则修正闭环');
  lines.push('');
  if (report.nominal_mismatch_count === 0) {
    lines.push(
      `> 本轮 ${base.total} 例金标准逐条一致（precision ${base.precision.toFixed(4)} / ` +
        `recall ${base.recall.toFixed(4)} / 拒判率 ${base.rejection_rate.toFixed(4)}），` +
        '**实测误判 0 条——本轮无归因对象**。' +
        '「哪条规则贡献了最多误判」在零误判下答不了，下面第 4 节用受控回归探针给出可比的答案。',
    );
  } else {
    lines.push(
      `> 本轮 ${base.total} 例金标准实测误判 ${report.nominal_mismatch_count} 条，` +
        `贡献最多的规则是 **${report.per_rule[0]?.rule_id ?? '（无）'}**。`,
    );
  }
  lines.push('');

  lines.push('## 1. 名义基线（当前判据的真实水平）');
  lines.push('');
  lines.push('| 指标 | 数值 | 口径 |');
  lines.push('|---|---|---|');
  lines.push(`| precision | ${base.precision.toFixed(4)}（${pct(base.precision)}） | TP / (TP + FP) |`);
  lines.push(`| recall | ${base.recall.toFixed(4)}（${pct(base.recall)}） | TP / (TP + FN) |`);
  lines.push(`| 拒判率 | ${base.rejection_rate.toFixed(4)}（${pct(base.rejection_rate)}） | 期望 pass 却输出 reject / degrade 的比例（既不算 TP 也不算 FP） |`);
  lines.push(`| 逐条一致 | ${base.matched_count} / ${base.total} | 判定档与人工标注逐条相同 |`);
  lines.push('');

  lines.push('## 2. 实测归因（名义基线）');
  lines.push('');
  if (report.nominal_mismatch_count === 0) {
    lines.push(
      '**本轮无归因对象**：68 例逐条判定与人工标注一致，没有误判可归因。' +
        '这一格留白不是「结论是没有问题」——它只说明**当前判据在这批金标准上没有暴露问题**，' +
        '既不能证明判据不会错，也不能证明下一轮改动不会把判据改坏。' +
        '下轮可比基线就是上面第 1 节的三个数。',
    );
  } else {
    lines.push('| 样例 | 类型 | 期望 | 实判 | 归因规则 | 修正方向 |');
    lines.push('|---|---|---|---|---|---|');
    for (const item of report.mismatches.filter((entry) => entry.probe === 'nominal')) {
      lines.push(
        `| ${item.case_id} | ${MISMATCH_KIND_LABELS[item.kind]} | ${item.expected_verdict} | ` +
          `${item.verdict} | ${item.attributed_rules.join('、') || '—'} | ${FIX_HINT_LABELS[item.fix_hint]} |`,
      );
    }
  }
  lines.push('');

  lines.push('## 3. 误判类型分布（四类）');
  lines.push('');
  lines.push('| 误判类型 | 判定口径 | 条数 | 首要修正方向 |');
  lines.push('|---|---|---|---|');
  for (const kind of MISMATCH_KINDS) {
    lines.push(
      `| ${MISMATCH_KIND_LABELS[kind]} | ${MISMATCH_KIND_CRITERIA[kind]} | ` +
        `${report.kind_distribution[kind]} | ${FIX_HINT_LABELS[
          kind === 'should_pass_but_rejected'
            ? 'adjust_criterion'
            : kind === 'should_reject_but_passed'
              ? 'add_negative_samples'
              : kind === 'basis_pointer_wrong'
                ? 'adjust_routing'
                : 'adjust_criterion'
        ]} |`,
    );
  }
  lines.push('');
  lines.push(
    '> 类型计数含受控回归探针产生的误判（探针是**受控回归**，不是现场事故）；' +
      '一条误判可能同时带主类型与次类型，故各类之和可能大于误判总数。',
  );
  lines.push('');

  lines.push('## 4. 规则级误判贡献');
  lines.push('');
  if (report.per_rule.length === 0) {
    lines.push('本轮无归因对象，规则级贡献表为空（不是「每条规则贡献 0 条」）。');
  } else {
    lines.push('| 规则号 | 判据位置 | 误判贡献 | 实测 / 探针 | 占误判比例 | 主要错误类型 | 修正方向 |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const item of report.per_rule) {
      const where = item.source
        ? `${item.source.file}:${item.source.symbol}（第 ${item.source.line} 行）`
        : '（未登记判据位置）';
      lines.push(
        `| ${item.rule_id} | ${where} | ${item.mismatch_count} | ${item.nominal_count} / ${item.probe_count} | ` +
          `${pct(item.share_of_mismatches)} | ` +
          `${item.main_kind ? MISMATCH_KIND_LABELS[item.main_kind] : '—'} | ${FIX_HINT_LABELS[item.fix_hint]} |`,
      );
    }
    lines.push('');
    lines.push('> 归因**不是互斥划分**：一条误判可能同时牵涉两条规则，' +
      '所以各规则贡献之和可能大于误判总数，占比列按「该规则参与的误判数 / 误判总数」算，' +
      '各行相加可能超过 100%。');
    lines.push('> 「实测 / 探针」两列分清来源：**实测** = 名义基线真实产生的误判；' +
      '**探针** = 受控回归探针人为制造的回归。名义基线实测误判为 0 时，每行实测列都是 0，' +
      '贡献数全部来自探针——这说明当前判据在金标准上没暴露问题，' +
      '但也说明一旦该规则的判据漂移，它会是这样一批样例的下场。');
  }
  lines.push('');

  lines.push('## 5. 受控回归探针：各规则一旦漂移会翻转多少条');
  lines.push('');
  lines.push(
    '探针只动**输入**与**判定结果的组装**，一行判据代码都不改（判据代码指纹见第 8 节）。' +
      '「判据失效」= 把该规则的信号摘掉后用同一个归并函数重算判定档；' +
      '「判据过宽」= 改输入让该规则在不该触发的样例上触发。',
  );
  lines.push('');
  lines.push('| 探针 | 规则 | 类型 | 翻转条数 | 探针态误判条数 | 探针态 precision / recall / 拒判率 |');
  lines.push('|---|---|---|---|---|---|');
  const probeKindLabel = (kind: string): string =>
    kind === 'criterion_lost' ? '判据失效' : kind === 'criterion_widened' ? '判据过宽' : '依据分流';
  for (const probe of probes) {
    lines.push(
      `| ${probe.probe_id} | ${probe.rule_id} | ${probeKindLabel(probe.kind)} | ` +
        `${probe.flipped} | ${probe.mismatches.length} | ` +
        `${probe.matrix.precision.toFixed(4)} / ${probe.matrix.recall.toFixed(4)} / ${probe.matrix.rejection_rate.toFixed(4)} |`,
    );
  }
  lines.push('');
  const uncovered = probes.filter(
    (probe) => probe.flipped === 0 && probe.kind !== 'routing_flattened',
  );
  if (uncovered.length > 0) {
    lines.push(
      `> **翻转 0 条 ≠ 这条规则稳健**：${uncovered.map((probe) => probe.rule_id).join('、')} ` +
        '在本轮金标准里**没有任何样例落到该规则上**（覆盖缺口），探针翻不动它是因为没料可翻，' +
        '不是因为它经得起改。这几条规则要补覆盖样例后才谈得上脆弱度。',
    );
    lines.push('');
  }
  const routing = probes.filter((probe) => probe.kind === 'routing_flattened');
  if (routing.length > 0) {
    lines.push(
      '> 依据分流探针按设计**不改判定档**（翻转恒为 0），它量的是「依据指错条款」这一类：' +
        '这类回归光看判定结果发现不了，只能靠依据比对逮住。',
    );
    lines.push('');
  }
  const degenerate = probes.filter(
    (probe) => probe.matrix.matrix.true_positive === 0 && probe.matrix.matrix.false_positive === 0,
  );
  if (degenerate.length > 0) {
    lines.push(
      `> **precision 记 0 的原因**：${degenerate.map((probe) => probe.probe_id).join('、')} ` +
        '探针态下没有任何方案被判通过（TP = FP = 0），precision 的比值无定义，' +
        '统计函数按 0 记——这表示「全部拦下」，不是「判错率 100%」。',
    );
    lines.push('');
  }
  lines.push('| 探针 | 回归情景（现场长什么样） |');
  lines.push('|---|---|');
  for (const probe of probes) {
    lines.push(`| ${probe.probe_id} | ${probe.scenario} |`);
  }
  lines.push('');

  lines.push('## 6. 最小修正方案（每条高贡献规则）');
  lines.push('');
  if (report.per_rule.length === 0) {
    lines.push('本轮无归因对象，无最小修正方案可写；下方第 5 节给出各规则的脆弱度排序，供下轮改动时对照。');
  } else {
    for (const item of report.per_rule) {
      lines.push(`- **${item.rule_id}**（${item.mismatch_count} 条误判）：${item.minimal_fix}`);
    }
  }
  lines.push('');

  lines.push('## 7. 前后三个数并列（回归可比基线）');
  lines.push('');
  lines.push('| 场景 | precision | recall | 拒判率 | 判定 |');
  lines.push('|---|---|---|---|---|');
  lines.push(
    `| 名义基线（` + '`npm run eval:gold`' + `） | ${base.precision.toFixed(4)} | ${base.recall.toFixed(4)} | ` +
      `${base.rejection_rate.toFixed(4)} | ${base.precision >= GOLD_THRESHOLDS.precision && base.recall >= GOLD_THRESHOLDS.recall ? '达标' : '不达标'} |`,
  );
  const worst = [...probes].sort((left, right) => left.matrix.recall - right.matrix.recall)[0];
  if (worst) {
    lines.push(
      `| 受控回归「${worst.probe_id}」（修正前） | ${worst.matrix.precision.toFixed(4)} | ` +
        `${worst.matrix.recall.toFixed(4)} | ${worst.matrix.rejection_rate.toFixed(4)} | 不达标 |`,
    );
    lines.push(
      `| 恢复该判据后（修正后） | ${base.precision.toFixed(4)} | ${base.recall.toFixed(4)} | ` +
        `${base.rejection_rate.toFixed(4)} | 达标 |`,
    );
  }
  lines.push('');
  lines.push(
    '> 「修正前 / 修正后」用的是**同一批金标准、同一套统计口径**；' +
      '修正后一列复跑的是 `npm run eval:gold`（判据未改，故与名义基线同值）。',
  );
  lines.push('');

  lines.push('## 8. 口径缺口（不进误判计数，单列登记）');
  lines.push('');
  if (report.caliber_gaps.length === 0) {
    lines.push('本轮未发现口径缺口。');
  } else {
    for (const gap of report.caliber_gaps) {
      lines.push(`- **${gap.gap_id} ${gap.title}**（影响 ${gap.affected_cases} 例，${gap.adjudication_ref}）：${gap.detail}`);
    }
  }
  lines.push('');

  lines.push('## 9. 纪律');
  lines.push('');
  lines.push('- **归因脚本不改判据代码**：本报告跑完前后，判据代码的 sha256 指纹逐字一致（见 `reports/gold-attribution.json` 的 `rule_code_digest`）。');
  lines.push('- **修正由后续任务按本报告执行**：本任务只出归因与修正方案，不动判据——避免自证自改。');
  lines.push('- **压力集不参与**：`tests/stress/` 的结果不进本报告任何计数。');
  lines.push('- **金标准只读**：归因过程不写 `tests/gold/`（样例是判据的锚，规则迁就样例是自证自改）。');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

/* ------------------------------------------------------------------ *
 * 压力集：只跑鲁棒性，不判分
 * ------------------------------------------------------------------ */

/** 压力集评估报告（**不含** precision / recall / 拒判率三个字段）。 */
interface StressReport {
  report: 'stress-eval';
  generated_at: string;
  /** 压力集不参与通过判定，也不参与任何判分。 */
  participates_in_pass_judgement: false;
  participates_in_scoring: false;
  statement: string;
  total: number;
  verdict_distribution: Record<string, number>;
  signal_distribution: Record<string, number>;
  errors: string[];
}

function buildStressReport(): StressReport {
  const result = evaluateStressSet(STRESS_DIR);
  return {
    report: 'stress-eval',
    generated_at: new Date().toISOString(),
    participates_in_pass_judgement: false,
    participates_in_scoring: false,
    statement:
      '压力集只用于性能与鲁棒性验证；其结果不得写入 precision / recall / 拒判率（tests/gold/README.md §7）。',
    total: result.total,
    verdict_distribution: result.verdict_distribution,
    signal_distribution: result.signal_distribution,
    errors: result.errors,
  };
}

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */

const { set, attribute } = parseArgs(process.argv.slice(2));
mkdirSync(REPORTS_DIR, { recursive: true });

if (set === 'stress') {
  const report = buildStressReport();
  writeFileSync(join(REPORTS_DIR, 'stress-eval.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log('压力集样例数    :', report.total);
  console.log('判定档分布      :', JSON.stringify(report.verdict_distribution));
  console.log('信号码分布      :', JSON.stringify(report.signal_distribution));
console.log('评估异常        :', report.errors.length, report.errors.length === 0 ? '' : report.errors.slice(0, 5));
  console.log('是否参与判分    : 否（压力集结果不进入 precision / recall / 拒判率）');
  console.log('产物            : reports/stress-eval.json');
  process.exit(report.errors.length === 0 ? 0 : 1);
}

const fixtures = loadGoldFixtures(GOLD_DIR);
const matrix = evaluateGoldSet(fixtures);

writeFileSync(
  join(REPORTS_DIR, 'gold-matrix.json'),
  `${JSON.stringify(
    {
      report: 'gold-matrix',
      generated_at: new Date().toISOString(),
      thresholds: matrix.thresholds,
      thresholds_met: matrix.thresholds_met,
      total: matrix.total,
      positives: matrix.positives,
      negatives: matrix.negatives,
      matrix: matrix.matrix,
      precision: matrix.precision,
      recall: matrix.recall,
      rejection_rate: matrix.rejection_rate,
      rejected_positives: matrix.rejected_positives,
      prompt_accuracy: matrix.prompt_accuracy,
      expected_warn_count: matrix.expected_warn_count,
      matched_count: matrix.matched_count,
      verdict_distribution: matrix.verdict_distribution,
      expected_distribution: matrix.expected_distribution,
      basis_matched: matrix.basis_matched,
      basis_compared: matrix.basis_compared,
      /** 逐条明细：期望判定 / 实际判定 / 命中规则号 / 命中提示码 / 依据指针。 */
      cases: matrix.evaluations.map((item) => ({
        case_id: item.case_id,
        expected_verdict: item.expected_verdict,
        verdict: item.verdict,
        matched: item.matched,
        matched_rules: item.matched_rules,
        matched_warnings: item.matched_warnings,
        basis_pointer: item.basis.map((pointer) => pointer.pointer),
        detail: item.detail,
      })),
      /** 误判清单（逐条带期望判定、实际判定、命中规则号与依据指针）。 */
      mismatches: matrix.mismatches.map((item) => ({
        case_id: item.case_id,
        expected_verdict: item.expected_verdict,
        verdict: item.verdict,
        expected_rules: item.expected_rules,
        matched_rules: item.matched_rules,
        expected_warnings: item.expected_warnings,
        matched_warnings: item.matched_warnings,
        basis_pointer: item.basis.map((pointer) => pointer.pointer),
        detail: item.detail,
      })),
    },
    null,
    2,
  )}\n`,
  'utf8',
);
writeFileSync(join(REPORTS_DIR, 'gold-matrix.md'), buildMarkdown(matrix), 'utf8');
writeFileSync(join(REPORTS_DIR, 'gold-mismatches.csv'), buildMismatchCsv(matrix), 'utf8');

console.log('金标准样例数    :', matrix.total, `（正例 ${matrix.positives} / 负例 ${matrix.negatives}）`);
console.log(
  '混淆矩阵        :',
  `TP ${matrix.matrix.true_positive} / FP ${matrix.matrix.false_positive} / ` +
    `FN ${matrix.matrix.false_negative} / TN ${matrix.matrix.true_negative}`,
);
console.log('precision       :', matrix.precision.toFixed(4), `（门槛 ≥ ${GOLD_THRESHOLDS.precision}）`);
console.log('recall          :', matrix.recall.toFixed(4), `（门槛 ≥ ${GOLD_THRESHOLDS.recall}）`);
console.log('拒判率          :', matrix.rejection_rate.toFixed(4), `（拒判 ${matrix.rejected_positives} 例 / 正例 ${matrix.positives}）`);
console.log('提示准确率      :', matrix.prompt_accuracy.toFixed(4), `（期望 warn ${matrix.expected_warn_count} 例）`);
console.log('逐条一致        :', `${matrix.matched_count} / ${matrix.total}`);
console.log('依据指针逐字一致:', `${matrix.basis_matched} / ${matrix.basis_compared}（负例口径）`);
console.log('误判清单        :', matrix.mismatches.length === 0 ? '无' : matrix.mismatches.map((item) => `${item.case_id}(期望 ${item.expected_verdict} / 实判 ${item.verdict})`).join('、'));
console.log('判定档分布      :', JSON.stringify(matrix.verdict_distribution));
console.log('产物            : reports/gold-matrix.json、reports/gold-matrix.md、reports/gold-mismatches.csv');

if (!matrix.thresholds_met) {
  console.error('门槛未达标：本次判定内核的 precision / recall 未同时满足 spec.md §7 的要求。');
  process.exit(1);
}
console.log(`结论            : ${verdictLabel('pass')}——门槛达标（误判 ${matrix.mismatches.length} 例已落误判清单，待归因）。`);

/* ------------------------------------------------------------------ *
 * 误判归因（--attribute）
 * ------------------------------------------------------------------ */

if (attribute) {
  const digestBefore = ruleCodeDigest();

  const probes = runAllProbes(fixtures);
  const probeMismatches: MismatchAttribution[] = probes.flatMap((probe) => probe.mismatches);

  const report = buildAttributionReport({
    matrix,
    fixtures,
    extraMismatches: probeMismatches,
  });

  const digestAfter = ruleCodeDigest();
  const ruleCodeUnchanged = JSON.stringify(digestBefore) === JSON.stringify(digestAfter);

  writeFileSync(
    join(REPORTS_DIR, 'gold-attribution.json'),
    `${JSON.stringify(
      {
        report: 'gold-attribution',
        generated_at: new Date().toISOString(),
        baseline: report.baseline,
        nominal_mismatch_count: report.nominal_mismatch_count,
        has_attribution_target: report.has_attribution_target,
        zero_mismatch_statement:
          report.nominal_mismatch_count === 0
            ? '本轮无归因对象：68 例逐条一致，实测误判 0 条；「哪条规则贡献了最多误判」在零误判下答不了，' +
              '改由受控回归探针给出可比的脆弱度排序（第 5 节）。'
            : '本轮有归因对象，逐条归因见 mismatches[]。',
        kind_distribution: report.kind_distribution,
        per_rule: report.per_rule,
        probe_sources: {
          nominal: report.nominal_mismatch_count,
          probes: report.mismatches.length - report.nominal_mismatch_count,
        },
        caliber_gaps: report.caliber_gaps,
        mismatches: report.mismatches,
        probes: probes.map((probe) => ({
          probe_id: probe.probe_id,
          rule_id: probe.rule_id,
          kind: probe.kind,
          title: probe.title,
          scenario: probe.scenario,
          flipped: probe.flipped,
          mismatch_count: probe.mismatches.length,
          precision: probe.matrix.precision,
          recall: probe.matrix.recall,
          rejection_rate: probe.matrix.rejection_rate,
          sample_case_ids: probe.mismatches.slice(0, 5).map((item) => item.case_id),
        })),
        rule_code_digest: digestAfter,
        rule_code_unchanged_by_attribution: ruleCodeUnchanged,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  writeFileSync(
    join(REPORTS_DIR, 'gold-attribution.md'),
    buildAttributionMarkdown(report, probes),
    'utf8',
  );

  console.log('');
  console.log('归因            :', report.nominal_mismatch_count === 0
    ? '本轮无归因对象（实测误判 0 条）——改由受控回归探针给出脆弱度排序'
    : `实测误判 ${report.nominal_mismatch_count} 条，贡献最多的规则 ${report.per_rule[0]?.rule_id ?? '（无）'}`);
  console.log('误判类型分布    :', JSON.stringify(report.kind_distribution));
  console.log('受控回归探针    :', `${probes.length} 条，最脆弱规则 ${[...probes].sort((a, b) => b.flipped - a.flipped)[0]?.probe_id ?? '（无）'}（翻转 ${[...probes].sort((a, b) => b.flipped - a.flipped)[0]?.flipped ?? 0} 条）`);
  console.log('判据代码未改动  :', ruleCodeUnchanged ? '是（sha256 前后一致）' : '否（**归因脚本改了判据代码——这是红线**）');
  console.log('口径缺口        :', report.caliber_gaps.length === 0 ? '无' : report.caliber_gaps.map((gap) => `${gap.gap_id}（影响 ${gap.affected_cases} 例）`).join('、'));
  console.log('产物            : reports/gold-attribution.json、reports/gold-attribution.md');

  if (!ruleCodeUnchanged) {
    console.error('归因脚本改动了判据代码——违反 spec.md §5.3「归因只出报告、不改判据」的纪律。');
    process.exit(1);
  }
  // 归因机器必须非空转：探针跑不出任何误判，说明这套归因量不出东西，等于没做。
  if (probeMismatches.length === 0) {
    console.error('受控回归探针未产生任何误判：归因机器空转，无法回答「哪条规则贡献了最多误判」。');
    process.exit(1);
  }
}
