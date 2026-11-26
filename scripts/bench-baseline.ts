/**
 * 人工基线采集包校验与汇总。
 *
 * 这个脚本只做两件事：
 * 1. **校验**：采集包结构、口径、台次样本、采集者记录行是否符合采集规程；
 * 2. **汇总**：把已采集的记录行汇成均值与出错次数，写 reports/baseline-summary.json。
 *
 * 三条纪律（对应 tests/bench/baseline.json 的 hard_rules）：
 * - 数字必须带 collector_code + measured_at + source=human_manual_measurement，缺一不计入；
 * - source 不是 human_manual_measurement 的行**一律拒绝**（防止脚本生成的数字混进人工基线）；
 * - 样本不足（采集人 < 3 或已采集台次 < 5）时结论只作量级参考，明确标「未达统计量」。
 *
 * 采集包本身没采完不算错——本轮就是「包已就位、数字未采」的状态。
 * 因此默认退出码 0；`--strict` 下未达统计量时退出码 1（供 CI 卡口径）。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface BaselineRecord {
  case_id: string;
  minutes: number | null;
  errors: Record<string, number> | null;
  abandoned: string | null;
  note: string;
}

export interface BaselineCollector {
  collector_code: string;
  role: string;
  status: string;
  source: string;
  measured_at: string | null;
  records: BaselineRecord[];
}

export interface BaselinePack {
  schema: string;
  protocol: {
    unit: string;
    timing_start: string;
    timing_stop: string;
    steps: Array<{ key: string; label: string; definition: string }>;
    error_taxonomy: Array<{ key: string; label: string; definition: string }>;
  };
  case_samples: Array<{ case_id: string; body_part: string; operation_level: string }>;
  collectors: BaselineCollector[];
  phase1_estimate: { manual_minutes: number; product_minutes: number; status: string; basis: string };
  coverage_limits: Record<string, unknown>;
}

export interface ValidationIssue {
  code: string;
  where: string;
  detail: string;
}

export const MIN_COLLECTORS = 3;
export const MIN_CASES = 5;
export const HUMAN_SOURCE = 'human_manual_measurement';
export const PENDING_SOURCE = 'pending_manual_collection';

/** 读采集包。 */
export function loadBaseline(path = join(PROJECT_ROOT, 'tests', 'bench', 'baseline.json')): BaselinePack {
  return JSON.parse(readFileSync(path, 'utf8')) as BaselinePack;
}

/**
 * 校验采集包。
 *
 * 返回问题清单（空数组 = 通过）。**不修改**采集包，也不替采集人补任何数字。
 */
export function validateBaseline(pack: BaselinePack, knownCaseIds: string[] = []): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const push = (code: string, where: string, detail: string): void => {
    issues.push({ code, where, detail });
  };

  // ① 口径必须写全：没有口径的耗时数字没法比较。
  const protocol = pack.protocol;
  if (!protocol) {
    push('BASELINE_PROTOCOL_MISSING', 'protocol', '采集包缺 protocol：没有口径就没有可比数字');
  } else {
    if (!protocol.unit) push('BASELINE_PROTOCOL_UNIT_MISSING', 'protocol.unit', '缺计量单位');
    if (!protocol.timing_start) {
      push('BASELINE_PROTOCOL_TIMING_START_MISSING', 'protocol.timing_start', '缺计时起点');
    }
    if (!protocol.timing_stop) {
      push('BASELINE_PROTOCOL_TIMING_STOP_MISSING', 'protocol.timing_stop', '缺计时终点');
    }
    const steps = Array.isArray(protocol.steps) ? protocol.steps : [];
    if (steps.length < 5) {
      push(
        'BASELINE_PROTOCOL_STEPS_INCOMPLETE',
        'protocol.steps',
        `口径只写了 ${steps.length} 步，应覆盖找序列 / 选切面 / 量尺寸 / 写方案 / 口头交代 5 步`,
      );
    }
    const taxonomy = Array.isArray(protocol.error_taxonomy) ? protocol.error_taxonomy : [];
    if (taxonomy.length < 3) {
      push(
        'BASELINE_ERROR_TAXONOMY_INCOMPLETE',
        'protocol.error_taxonomy',
        `出错口径只写了 ${taxonomy.length} 类，应覆盖漏记序列 / 尺寸写错 / 版本发错 3 类`,
      );
    }
  }

  // ② 台次样本：至少 5 例，且必须在台次样本集里存在。
  const samples = Array.isArray(pack.case_samples) ? pack.case_samples : [];
  if (samples.length < MIN_CASES) {
    push(
      'BASELINE_CASES_INSUFFICIENT',
      'case_samples',
      `台次样本只有 ${samples.length} 例，少于 ${MIN_CASES} 例`,
    );
  }
  const sampleIds = new Set(samples.map((s) => s.case_id));
  for (const sample of samples) {
    if (knownCaseIds.length > 0 && !knownCaseIds.includes(sample.case_id)) {
      push(
        'BASELINE_CASE_UNKNOWN',
        `case_samples.${sample.case_id}`,
        '台次样本不在 tests/bench/case-set.json 里',
      );
    }
  }

  // ③ 采集者：至少 3 名，且每行数字都要能说清「谁在什么时候测的」。
  const collectors = Array.isArray(pack.collectors) ? pack.collectors : [];
  if (collectors.length < MIN_COLLECTORS) {
    push(
      'BASELINE_COLLECTORS_INSUFFICIENT',
      'collectors',
      `采集者只有 ${collectors.length} 名，少于 ${MIN_COLLECTORS} 名`,
    );
  }
  const codes = new Set<string>();
  for (const collector of collectors) {
    const where = `collectors.${collector.collector_code || '<无代号>'}`;
    if (!collector.collector_code) {
      push('BASELINE_COLLECTOR_CODE_MISSING', where, '缺采集人代号');
    } else if (codes.has(collector.collector_code)) {
      push('BASELINE_COLLECTOR_CODE_DUPLICATED', where, '采集人代号重复');
    } else {
      codes.add(collector.collector_code);
    }
    if (!collector.role) push('BASELINE_COLLECTOR_ROLE_MISSING', where, '缺采集人角色');
    const status = collector.status;
    if (status !== 'collected' && status !== PENDING_SOURCE && status !== 'pending_manual_collection') {
      push('BASELINE_COLLECTOR_STATUS_UNKNOWN', where, `未知状态 ${String(status)}`);
    }
    const records = Array.isArray(collector.records) ? collector.records : [];
    for (const record of records) {
      const recordWhere = `${where}.${record.case_id}`;
      if (!sampleIds.has(record.case_id)) {
        push('BASELINE_RECORD_CASE_UNKNOWN', recordWhere, '记录行的台次不在 case_samples 里');
      }
      const hasMinutes = record.minutes !== null && record.minutes !== undefined;
      const hasErrors = record.errors !== null && record.errors !== undefined;
      if (!hasMinutes && !hasErrors) continue;
      // 有数字 → 必须能说清来源。
      if (collector.source !== HUMAN_SOURCE) {
        push(
          'BASELINE_ROW_NOT_HUMAN',
          recordWhere,
          `采集行的 source 是「${collector.source}」，不是 ${HUMAN_SOURCE}：脚本生成或来源不明的数字不得进入人工基线`,
        );
      }
      if (!collector.measured_at) {
        push('BASELINE_ROW_MISSING_MEASURED_AT', recordWhere, '缺采集时间 measured_at');
      }
      if (!collector.collector_code) {
        push('BASELINE_ROW_MISSING_COLLECTOR', recordWhere, '缺采集人代号');
      }
      if (hasMinutes && (!Number.isFinite(record.minutes) || (record.minutes as number) < 0)) {
        push('BASELINE_MINUTES_INVALID', recordWhere, '耗时不是非负有限数');
      }
    }
  }

  return issues;
}

export interface BaselineSummary {
  schema: 'manual-baseline-summary/v1';
  generated_at: string;
  validation: { passed: boolean; issue_count: number; issues: ValidationIssue[] };
  sample_sufficiency: 'sufficient' | 'insufficient';
  sufficiency_reason: string;
  collected_collectors: number;
  collected_case_count: number;
  manual_mean_minutes: number | null;
  manual_mean_minutes_by_collector: Record<string, number>;
  manual_error_totals: Record<string, number>;
  manual_error_case_rate: number | null;
  phase1_estimate: BaselinePack['phase1_estimate'];
  conclusion_scope: string;
}

/** 汇总已采集的记录行。 */
export function summarizeBaseline(pack: BaselinePack, issues: ValidationIssue[]): BaselineSummary {
  const collected = pack.collectors.filter(
    (collector) =>
      collector.source === HUMAN_SOURCE &&
      Boolean(collector.measured_at) &&
      collector.records.some((record) => record.minutes !== null && record.minutes !== undefined),
  );

  const byCollector: Record<string, number[]> = {};
  const errorTotals: Record<string, number> = {};
  const errorCases = new Set<string>();
  let totalMinutes = 0;
  let totalCount = 0;

  for (const collector of collected) {
    const minutes: number[] = [];
    for (const record of collector.records) {
      if (record.minutes === null || record.minutes === undefined) continue;
      if (record.abandoned) continue;
      minutes.push(record.minutes);
      totalMinutes += record.minutes;
      totalCount += 1;
      const errors = record.errors ?? {};
      const hasError = Object.values(errors).some((count) => (count ?? 0) > 0);
      if (hasError) errorCases.add(`${collector.collector_code}:${record.case_id}`);
      for (const [key, count] of Object.entries(errors)) {
        errorTotals[key] = (errorTotals[key] ?? 0) + (count ?? 0);
      }
    }
    if (minutes.length > 0) {
      byCollector[collector.collector_code] = Number(
        (minutes.reduce((sum, value) => sum + value, 0) / minutes.length).toFixed(3),
      );
    }
  }

  const collectedCaseIds = new Set<string>();
  for (const collector of collected) {
    for (const record of collector.records) {
      if (record.minutes !== null && record.minutes !== undefined && !record.abandoned) {
        collectedCaseIds.add(record.case_id);
      }
    }
  }

  const sufficient = collected.length >= MIN_COLLECTORS && collectedCaseIds.size >= MIN_CASES;
  const reasons: string[] = [];
  if (collected.length < MIN_COLLECTORS) {
    reasons.push(`已采集采集人 ${collected.length} 名，少于 ${MIN_COLLECTORS} 名`);
  }
  if (collectedCaseIds.size < MIN_CASES) {
    reasons.push(`已采集台次 ${collectedCaseIds.size} 例，少于 ${MIN_CASES} 例`);
  }

  return {
    schema: 'manual-baseline-summary/v1',
    generated_at: new Date().toISOString(),
    validation: {
      passed: issues.length === 0,
      issue_count: issues.length,
      issues,
    },
    sample_sufficiency: sufficient ? 'sufficient' : 'insufficient',
    sufficiency_reason: sufficient ? '样本量达到统计量要求' : reasons.join('；') || '未采集',
    collected_collectors: collected.length,
    collected_case_count: collectedCaseIds.size,
    manual_mean_minutes: totalCount > 0 ? Number((totalMinutes / totalCount).toFixed(3)) : null,
    manual_mean_minutes_by_collector: byCollector,
    manual_error_totals: errorTotals,
    manual_error_case_rate: totalCount > 0 ? Number((errorCases.size / totalCount).toFixed(4)) : null,
    phase1_estimate: pack.phase1_estimate,
    conclusion_scope: sufficient
      ? '样本量达到统计量要求，可给出「人工基线 vs 本产品」的对比结论。'
      : '样本量未达统计量，结论仅作量级参考，不得写成确定倍数。',
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let strict = false;
  let outPath = join(PROJECT_ROOT, 'reports', 'baseline-summary.json');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--strict') {
      strict = true;
    } else if (argv[i] === '--out' && argv[i + 1]) {
      outPath = resolve(argv[i + 1] as string);
      i += 1;
    }
  }

  const pack = loadBaseline();
  const knownCaseIds: string[] = [];
  try {
    const caseSet = JSON.parse(
      readFileSync(join(PROJECT_ROOT, 'tests', 'bench', 'case-set.json'), 'utf8'),
    ) as { cases: Array<{ case: { case_id: string } }> };
    knownCaseIds.push(...caseSet.cases.map((item) => item.case.case_id));
  } catch {
    // 台次样本集不在时跳过交叉核对，不因此判采集包无效。
  }

  const issues = validateBaseline(pack, knownCaseIds);
  const summary = summarizeBaseline(pack, issues);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');

  console.log(`人工基线采集包校验：${issues.length === 0 ? '通过' : `${issues.length} 项不合规`}`);
  for (const issue of issues) {
    console.log(`  [${issue.code}] ${issue.where}：${issue.detail}`);
  }
  console.log(
    `样本量：${summary.sample_sufficiency === 'sufficient' ? '达到统计量' : '未达统计量'}` +
      `（已采集采集人 ${summary.collected_collectors} 名 / 已采集台次 ${summary.collected_case_count} 例）`,
  );
  console.log(
    summary.manual_mean_minutes === null
      ? '人工基线均值：未采集（无有效采集行）'
      : `人工基线均值：${summary.manual_mean_minutes} 分钟/台`,
  );
  console.log(`产物：reports/baseline-summary.json`);

  if (issues.length > 0) process.exitCode = 1;
  else if (strict && summary.sample_sufficiency !== 'sufficient') process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
