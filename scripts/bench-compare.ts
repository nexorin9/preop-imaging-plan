/**
 * 人工基线 × 本产品同口径对拍。
 *
 * 输入：
 * - reports/benchmark.json（本产品侧实测，bench-e2e.ts 产出）
 * - reports/baseline-summary.json（人工基线汇总，bench-baseline.ts 产出）
 * - tests/bench/baseline.json（采集包与 Phase 1 估算）
 *
 * 输出：
 * - reports/benchmark.md（轮次留痕）
 * - docs/benchmark.md（项目内文档，README 引用它）
 *
 * 口径纪律：
 * - 人工侧样本量不足时，**不给**「快 N 倍」的结论，只标「未达统计量」并说明差在哪；
 * - 本产品侧数字是**机器处理耗时**，术者操作节拍另算，两者在报告里分栏写，不合并成一个数；
 * - Phase 1 的「40 分钟 → 6 分钟」是估算，与实测不一致时以实测为准并写明差距。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { BaselineSummary } from './bench-baseline.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface ProductBenchmark {
  schema: string;
  generated_at: string;
  scope: Record<string, string>;
  segments: Record<string, string>;
  iterations: number;
  cases: Array<{
    case_id: string;
    body_part: string;
    operation_level: string;
    series_count: number;
    measurement_count: number;
    entry_count: number;
    granularity_counts: Record<string, number>;
    template_state: string;
    writable: boolean;
    receipt_code: string | null;
  }>;
  segment_median_ms: Record<string, number>;
  case_total_median_ms: number;
  machine_seconds_per_case: number;
  environment: Record<string, unknown>;
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

export interface ComparisonResult {
  product_seconds_per_case: number;
  product_total_ms: number;
  human_mean_minutes: number | null;
  human_status: 'sufficient' | 'insufficient' | 'missing';
  phase1_manual_minutes: number;
  phase1_product_minutes: number;
  saved_minutes_per_case: number | null;
  saved_ratio: number | null;
  verdict: string;
}

export function compare(
  product: ProductBenchmark | null,
  baseline: BaselineSummary | null,
  estimate: { manual_minutes: number; product_minutes: number },
): ComparisonResult {
  const productSeconds = product ? Number(product.machine_seconds_per_case) : 0;
  const productTotalMs = product ? product.case_total_median_ms : 0;
  const humanMean = baseline?.manual_mean_minutes ?? null;
  const humanStatus: ComparisonResult['human_status'] = !baseline
    ? 'missing'
    : baseline.sample_sufficiency === 'sufficient'
      ? 'sufficient'
      : 'insufficient';

  let savedMinutes: number | null = null;
  let savedRatio: number | null = null;
  let verdict: string;
  if (humanStatus === 'sufficient' && humanMean !== null && product) {
    savedMinutes = Number((humanMean - productSeconds / 60).toFixed(3));
    savedRatio = Number((savedMinutes / humanMean).toFixed(4));
    verdict =
      `人工基线 ${humanMean} 分钟/台 对本产品 ${(productSeconds / 60).toFixed(3)} 分钟/台（机器侧），` +
      `每台省 ${savedMinutes} 分钟、节省 ${(savedRatio * 100).toFixed(1)}%。` +
      '注：本产品数字只含机器处理耗时，术者操作节拍未计入，实际差距小于该值。';
  } else {
    verdict =
      '人工基线尚未采集（' +
      (baseline?.sufficiency_reason ?? '未汇总') +
      '），因此**不给**「快 N 倍」的结论。' +
      `本轮可确认的只有本产品机器侧实测：${productSeconds.toFixed(4)} 秒/台（中位 ${productTotalMs} ms/台）。`;
  }

  return {
    product_seconds_per_case: productSeconds,
    product_total_ms: productTotalMs,
    human_mean_minutes: humanMean,
    human_status: humanStatus,
    phase1_manual_minutes: estimate.manual_minutes,
    phase1_product_minutes: estimate.product_minutes,
    saved_minutes_per_case: savedMinutes,
    saved_ratio: savedRatio,
    verdict,
  };
}

/** 生成人读版报告。 */
export function renderMarkdown(
  product: ProductBenchmark | null,
  baseline: BaselineSummary | null,
  result: ComparisonResult,
): string {
  const lines: string[] = [];
  lines.push('# 术前影像方案 · 人工基线与本产品同口径对拍');
  lines.push('');
  lines.push(
    '本文件由 `npm run bench:compare` 生成，数据来源：`reports/benchmark.json`（本产品侧实测）与 ' +
      '`reports/baseline-summary.json`（人工基线汇总）。',
  );
  lines.push('');

  lines.push('## 1. 口径');
  lines.push('');
  lines.push('| 项 | 人工基线 | 本产品 |');
  lines.push('|---|---|---|');
  lines.push(
    '| 计时起点 | 术者在归档工作台点开该台次检查、开始翻序列清单 | 浏览器点开台次后发出第一次检索请求 |',
  );
  lines.push(
    '| 计时终点 | 方案口径口头交代给器械护士并结束最后一次修改 | 写回请求收到排台系统回执 |',
  );
  lines.push('| 计量单位 | 分钟/台（记到 0.5 分钟） | 毫秒/台（取 N 轮中位） |');
  lines.push(
    '| 覆盖内容 | 找序列 / 选切面 / 量尺寸 / 写方案 / 口头交代 五步全含 | 检索 / 排版 / 测量 / 确认 / 写回 五段机器处理 |',
  );
  lines.push(
    '| **不含** | — | **术者的操作节拍**（点开台次、拖拽测量线、点确认的等待时间） |',
  );
  lines.push('');
  lines.push(
    '> 两侧的「计时终点」不是同一个动作：人工侧到「口头交代」为止，本产品到「收到回执」为止。' +
      '两侧都**不含**术者在影像上拖拽测量线的思考时间——本产品把这段时间算在「术者操作节拍」里，' +
      '尚未采集。因此**两列数字不能直接相减得出倍数**，必须等人工基线与术者操作节拍都采集齐。',
  );
  lines.push('');

  lines.push('## 2. 本产品侧实测');
  lines.push('');
  if (product) {
    lines.push(
      `环境：Node ${product.environment.node_version} / ${product.environment.platform} / ` +
        `${product.environment.case_count} 例台次 × ${product.iterations} 轮，取中位数。`,
    );
    lines.push('');
    lines.push('| 段 | 口径 | 中位耗时（毫秒） |');
    lines.push('|---|---|---|');
    for (const [key, label] of Object.entries(product.segments)) {
      lines.push(`| ${key} | ${label} | ${product.segment_median_ms[key] ?? 0} |`);
    }
    lines.push(
      `| **合计** | 一台手术方案的机器侧全流程 | **${product.case_total_median_ms}（${result.product_seconds_per_case} 秒/台）** |`,
    );
    lines.push('');
    lines.push('| 台次 | 部位 | 序列数 | 测量数 | 方案条目 | 证据粒度 | 模板 | 可写回 |');
    lines.push('|---|---|---|---|---|---|---|---|');
    for (const item of product.cases) {
      const granularity = Object.entries(item.granularity_counts)
        .map(([key, count]) => `${key} ${count}`)
        .join(' / ');
      lines.push(
        `| ${item.case_id} | ${item.body_part} | ${item.series_count} | ${item.measurement_count} | ` +
          `${item.entry_count} | ${granularity} | ${item.template_state} | ${item.writable ? '是' : '否'} |`,
      );
    }
    lines.push('');
  } else {
    lines.push('未找到 `reports/benchmark.json`——先跑 `npm run bench:e2e`。');
    lines.push('');
  }

  lines.push('## 3. 人工基线');
  lines.push('');
  if (baseline) {
    lines.push(
      `采集包校验：${baseline.validation.passed ? '通过' : `${baseline.validation.issue_count} 项不合规`}；` +
        `样本量：${baseline.sample_sufficiency === 'sufficient' ? '达到统计量' : '未达统计量'}（${baseline.sufficiency_reason}）。`,
    );
    lines.push('');
    lines.push('| 项 | 数值 |');
    lines.push('|---|---|');
    lines.push(`| 已采集采集人 | ${baseline.collected_collectors} 名（要求 ≥ 3） |`);
    lines.push(`| 已采集台次 | ${baseline.collected_case_count} 例（要求 ≥ 5） |`);
    lines.push(
      `| 人工基线均值 | ${
        baseline.manual_mean_minutes === null ? '未采集' : `${baseline.manual_mean_minutes} 分钟/台`
      } |`,
    );
    lines.push(
      `| 出错台次占比 | ${
        baseline.manual_error_case_rate === null
          ? '未采集'
          : `${(baseline.manual_error_case_rate * 100).toFixed(1)}%`
      } |`,
    );
    lines.push('');
    lines.push(`结论范围：${baseline.conclusion_scope}`);
  } else {
    lines.push('未找到 `reports/baseline-summary.json`——先跑 `npm run bench:baseline`。');
  }
  lines.push('');

  lines.push('## 4. 对比结论');
  lines.push('');
  lines.push(result.verdict);
  lines.push('');
  lines.push('### 与 Phase 1 估算的核对');
  lines.push('');
  lines.push('| 口径 | Phase 1 估算 | 本轮实测 | 差距 |');
  lines.push('|---|---|---|---|');
  lines.push(
    `| 人工基线 | ${result.phase1_manual_minutes} 分钟/台 | ${
      result.human_mean_minutes === null ? '未采集' : `${result.human_mean_minutes} 分钟/台`
    } | ${result.human_mean_minutes === null ? '待采集后填' : '待人工基线采集完成后填'} |`,
  );
  lines.push(
    `| 本产品 | ${result.phase1_product_minutes} 分钟/台（估算） | ${result.product_seconds_per_case} 秒/台（机器侧实测） | 估算的 6 分钟含术者操作节拍，实测只含机器处理，两者口径不同，不可直接相减 |`,
  );
  lines.push('');
  lines.push(
    '**「40 分钟压到 6 分钟」在本轮仍属估算（经验推断）。** 本产品侧的真实数字已实测，' +
      '人工侧与术者操作节拍待科室采集后填入；采集完成后本文件与 README 的能力要点会自动换成实测值。',
  );
  lines.push('');

  lines.push('## 5. 怎么把人工侧数字补上');
  lines.push('');
  lines.push('1. 按 `docs/bench-collection.md` 的规程，在 `tests/bench/baseline.json` 的 `collectors[]` 里填采集行；');
  lines.push('2. 每行必须带 `collector_code` / `measured_at` / `source: "human_manual_measurement"`；');
  lines.push('3. 跑 `npm run bench:baseline` 校验（来源不明的数字会被当场拒绝）；');
  lines.push('4. 跑 `npm run bench:compare` 重新生成本文件与 `docs/benchmark.md`。');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let docsOut = join(PROJECT_ROOT, 'docs', 'benchmark.md');
  let reportOut = join(PROJECT_ROOT, 'reports', 'benchmark.md');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--docs-out' && argv[i + 1]) {
      docsOut = resolve(argv[i + 1] as string);
      i += 1;
    } else if (argv[i] === '--report-out' && argv[i + 1]) {
      reportOut = resolve(argv[i + 1] as string);
      i += 1;
    }
  }

  const product = readJson<ProductBenchmark>(join(PROJECT_ROOT, 'reports', 'benchmark.json'));
  const baseline = readJson<BaselineSummary>(join(PROJECT_ROOT, 'reports', 'baseline-summary.json'));
  const pack = readJson<{ phase1_estimate?: { manual_minutes: number; product_minutes: number } }>(
    join(PROJECT_ROOT, 'tests', 'bench', 'baseline.json'),
  );

  if (!product) {
    console.error('未找到 reports/benchmark.json：先跑 npm run bench:e2e');
    process.exitCode = 1;
    return;
  }

  const estimate = {
    manual_minutes: pack?.phase1_estimate?.manual_minutes ?? 40,
    product_minutes: pack?.phase1_estimate?.product_minutes ?? 6,
  };
  const result = compare(product, baseline, estimate);
  const markdown = renderMarkdown(product, baseline, result);

  mkdirSync(dirname(reportOut), { recursive: true });
  writeFileSync(reportOut, markdown, 'utf8');
  mkdirSync(dirname(docsOut), { recursive: true });
  writeFileSync(docsOut, markdown, 'utf8');

  console.log(`对拍完成：人工侧 ${result.human_status}；本产品机器侧 ${result.product_seconds_per_case} 秒/台`);
  console.log(result.verdict);
  console.log('产物：reports/benchmark.md、docs/benchmark.md');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
