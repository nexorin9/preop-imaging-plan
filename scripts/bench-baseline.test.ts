/**
 * 人工基线采集包的守门用例（T52 · M10-b）。
 *
 * 这组用例守的不是「基准跑得快」，而是**基线数字的来源纪律**：
 * 1. 采集包现状必须自洽（口径写全、样本 ≥ 5 例、采集者 ≥ 3 名、记录行无来源问题）；
 * 2. 样本不足时结论只能是「未达统计量」，不得给出倍数；
 * 3. **反向验证**：把不合规的数字塞进去，校验器必须当场拒绝——
 *    校验器不是摆设，脚本生成的数字混不进来。
 *
 * 另外两组用例守产品侧基准的可信度：
 * - bench-e2e 真跑一遍，五段耗时都有数、每台都拿到写回回执；
 * - 对拍计算器在人工侧够量与不够量两种情形下给出不同的结论。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';

import {
  HUMAN_SOURCE,
  MIN_CASES,
  MIN_COLLECTORS,
  loadBaseline,
  summarizeBaseline,
  validateBaseline,
  type BaselinePack,
} from './bench-baseline.ts';
import { compare, renderMarkdown, type ProductBenchmark } from './bench-compare.ts';
import { runBenchmark } from './bench-e2e.ts';

const PROJECT_ROOT = resolve(import.meta.dirname, '..');

/** 深拷贝采集包，改副本不动原文件。 */
function clonePack(): BaselinePack {
  return JSON.parse(JSON.stringify(loadBaseline())) as BaselinePack;
}

function caseIds(): string[] {
  const caseSet = JSON.parse(
    readFileSync(join(PROJECT_ROOT, 'tests', 'bench', 'case-set.json'), 'utf8'),
  ) as { cases: Array<{ case: { case_id: string } }> };
  return caseSet.cases.map((item) => item.case.case_id);
}

/** 造一份合规的已采集采集包（3 名采集人 × 5 例台次）。 */
function filledPack(): BaselinePack {
  const pack = clonePack();
  const minutesByCollector = [38, 45, 41];
  pack.collectors.forEach((collector, index) => {
    collector.status = 'collected';
    collector.source = HUMAN_SOURCE;
    collector.measured_at = '2026-11-24T18:00:00+08:00';
    collector.records.forEach((record, recordIndex) => {
      record.minutes = minutesByCollector[index] ?? 40;
      record.errors = recordIndex === 0 ? { miss_series_ref: 1 } : { miss_series_ref: 0, wrong_size: 0, wrong_version_sent: 0 };
      record.abandoned = null;
    });
  });
  return pack;
}

describe('人工基线采集包 · 现状自洽', () => {
  it('采集包通过校验：口径写全、样本与采集者数量达标、记录行无来源问题', () => {
    const pack = loadBaseline();
    const issues = validateBaseline(pack, caseIds());
    assert.deepEqual(
      issues,
      [],
      `采集包现状应自洽，实际问题：${JSON.stringify(issues, null, 2)}`,
    );
  });

  it('台次样本与台次样本集一一对应（采集的就是产品要跑的那批台次）', () => {
    const pack = loadBaseline();
    const ids = caseIds();
    assert.equal(pack.case_samples.length, ids.length);
    assert.deepEqual(
      pack.case_samples.map((sample) => sample.case_id).sort(),
      [...ids].sort(),
    );
  });

  it('本轮样本量未达统计量：结论只能作量级参考，且不给倍数', () => {
    const pack = loadBaseline();
    const summary = summarizeBaseline(pack, validateBaseline(pack, caseIds()));
    assert.equal(summary.sample_sufficiency, 'insufficient');
    assert.equal(summary.manual_mean_minutes, null);
    assert.equal(summary.collected_collectors, 0);
    assert.match(summary.conclusion_scope, /未达统计量/);
  });

  it('采集包自己写明了覆盖度限制与「不得宣称 40→6」的边界', () => {
    const pack = loadBaseline();
    assert.equal(pack.coverage_limits.collected_in_this_round, false);
    assert.match(String(pack.coverage_limits.conclusion_scope), /不得表述为/);
    assert.equal(pack.phase1_estimate.status, 'estimate_not_measured');
  });
});

describe('人工基线采集包 · 反向验证（校验器不是摆设）', () => {
  it('把数字塞进未采集的记录行 → 拒绝（BASELINE_ROW_NOT_HUMAN）', () => {
    const pack = clonePack();
    pack.collectors[0]!.records[0]!.minutes = 42;
    const issues = validateBaseline(pack, caseIds());
    assert.ok(
      issues.some((issue) => issue.code === 'BASELINE_ROW_NOT_HUMAN'),
      `应拒绝来源不明的数字，实际：${JSON.stringify(issues)}`,
    );
  });

  it('来源改成人工实测但缺采集时间 → 拒绝（BASELINE_ROW_MISSING_MEASURED_AT）', () => {
    const pack = clonePack();
    pack.collectors[0]!.source = HUMAN_SOURCE;
    pack.collectors[0]!.measured_at = null;
    pack.collectors[0]!.records[0]!.minutes = 42;
    const issues = validateBaseline(pack, caseIds());
    assert.ok(issues.some((issue) => issue.code === 'BASELINE_ROW_MISSING_MEASURED_AT'));
  });

  it('台次样本少于 5 例 → 拒绝（BASELINE_CASES_INSUFFICIENT）', () => {
    const pack = clonePack();
    pack.case_samples = pack.case_samples.slice(0, MIN_CASES - 1);
    const issues = validateBaseline(pack, caseIds());
    assert.ok(issues.some((issue) => issue.code === 'BASELINE_CASES_INSUFFICIENT'));
  });

  it('采集者少于 3 名 → 拒绝（BASELINE_COLLECTORS_INSUFFICIENT）', () => {
    const pack = clonePack();
    pack.collectors = pack.collectors.slice(0, MIN_COLLECTORS - 1);
    const issues = validateBaseline(pack, caseIds());
    assert.ok(issues.some((issue) => issue.code === 'BASELINE_COLLECTORS_INSUFFICIENT'));
  });

  it('口径少写一步 → 拒绝（BASELINE_PROTOCOL_STEPS_INCOMPLETE）', () => {
    const pack = clonePack();
    pack.protocol.steps = pack.protocol.steps.slice(0, 3);
    const issues = validateBaseline(pack, caseIds());
    assert.ok(issues.some((issue) => issue.code === 'BASELINE_PROTOCOL_STEPS_INCOMPLETE'));
  });

  it('采集包里的台次不在台次样本集里 → 拒绝（BASELINE_CASE_UNKNOWN）', () => {
    const pack = clonePack();
    pack.case_samples[0]!.case_id = 'BENCH-CASE-99';
    const issues = validateBaseline(pack, caseIds());
    assert.ok(issues.some((issue) => issue.code === 'BASELINE_CASE_UNKNOWN'));
  });
});

describe('人工基线采集包 · 采集完成后能自动汇总', () => {
  it('填满 3 名采集人 × 5 例台次 → 校验通过、样本量达标、均值与出错数对得上', () => {
    const pack = filledPack();
    const issues = validateBaseline(pack, caseIds());
    assert.deepEqual(issues, [], `合规采集包不应报错：${JSON.stringify(issues, null, 2)}`);
    const summary = summarizeBaseline(pack, issues);
    assert.equal(summary.sample_sufficiency, 'sufficient');
    assert.equal(summary.collected_collectors, 3);
    assert.equal(summary.collected_case_count, 5);
    // 三名采集人各 5 台：38 / 45 / 41 → 总和 620，15 台 → 41.333 分钟/台
    assert.equal(summary.manual_mean_minutes, 41.333);
    assert.equal(summary.manual_error_totals.miss_series_ref, 3);
    assert.equal(summary.manual_error_case_rate, 0.2);
  });

  it('作废台次不计入均值（中途被打断的台次不算数）', () => {
    const pack = filledPack();
    pack.collectors[0]!.records[0]!.abandoned = '急诊插台';
    const summary = summarizeBaseline(pack, validateBaseline(pack, caseIds()));
    // 少一台 → 总和 620 - 38 = 582，台数 14 → 41.571 分钟/台
    assert.equal(summary.manual_mean_minutes, 41.571);
    assert.equal(summary.collected_case_count, 5);
  });
});

describe('产品侧基准 · 真跑一遍', () => {
  it('五段都有耗时数字，每台都拿到写回回执，方案条目都带序列引用', async () => {
    const result = await runBenchmark({ iterations: 2 });
    assert.equal(result.cases.length, 5);
    for (const key of [
      'archive_search',
      'hanging_layout',
      'measurement',
      'confirm',
      'writeback',
    ]) {
      assert.ok(
        (result.segment_median_ms[key] ?? 0) > 0,
        `段 ${key} 应有正的耗时数字`,
      );
    }
    assert.ok(result.case_total_median_ms > 0);
    for (const item of result.cases) {
      assert.equal(item.writable, true, `${item.case_id} 应可写回`);
      assert.ok(item.receipt_code, `${item.case_id} 应拿到写回回执`);
      assert.ok(item.entry_count > 0, `${item.case_id} 应产出方案条目`);
    }
  });

  it('缺层号的测量降级为序列级，绑定不上的才落 unbound', async () => {
    const result = await runBenchmark({ iterations: 1 });
    const counts = result.cases.flatMap((item) => Object.entries(item.granularity_counts));
    assert.ok(
      counts.some(([key]) => key === 'series'),
      '应存在序列级条目（缺层号时降级）',
    );
    assert.ok(
      !counts.some(([key]) => key === 'unbound'),
      `不应出现未绑定条目：${JSON.stringify(counts)}`,
    );
  });
});

describe('对拍计算器 · 两种人工侧状态给出两种结论', () => {
  const product = {
    schema: 'product-benchmark/v1',
    generated_at: '2026-11-24T00:00:00.000Z',
    scope: {},
    segments: { archive_search: '检索' },
    iterations: 3,
    cases: [],
    segment_median_ms: { archive_search: 5 },
    case_total_median_ms: 6000,
    machine_seconds_per_case: 6,
    environment: {},
  } as unknown as ProductBenchmark;

  it('人工侧未达统计量 → 不给倍数，只给机器侧实测', () => {
    const result = compare(product, null, { manual_minutes: 40, product_minutes: 6 });
    assert.equal(result.human_status, 'missing');
    assert.equal(result.saved_minutes_per_case, null);
    assert.equal(result.saved_ratio, null);
    assert.match(result.verdict, /不给/);
  });

  it('人工侧达标 → 给出每台省多少分钟与节省比例，并标注不含术者操作节拍', () => {
    const summary = {
      schema: 'manual-baseline-summary/v1',
      generated_at: '2026-11-24T00:00:00.000Z',
      validation: { passed: true, issue_count: 0, issues: [] },
      sample_sufficiency: 'sufficient',
      sufficiency_reason: '样本量达到统计量要求',
      collected_collectors: 3,
      collected_case_count: 5,
      manual_mean_minutes: 40,
      manual_mean_minutes_by_collector: { 'DR-01': 38, 'DR-02': 45, 'DR-03': 41 },
      manual_error_totals: { miss_series_ref: 3 },
      manual_error_case_rate: 0.2,
      phase1_estimate: {
        manual_minutes: 40,
        product_minutes: 6,
        status: 'estimate_not_measured',
        basis: '经验推断',
        replace_rule: '',
      },
      conclusion_scope: '样本量达到统计量要求，可给出对比结论。',
    };
    const result = compare(product, summary as never, { manual_minutes: 40, product_minutes: 6 });
    assert.equal(result.human_status, 'sufficient');
    assert.equal(result.saved_minutes_per_case, 39.9);
    assert.equal(result.saved_ratio, 0.9975);
    assert.match(result.verdict, /术者操作节拍未计入/);
  });

  it('报告正文把「估算」与「实测」分栏写，且明写两侧口径不同不可直接相减', () => {
    const markdown = renderMarkdown(product, null, compare(product, null, { manual_minutes: 40, product_minutes: 6 }));
    assert.match(markdown, /仍属估算/);
    assert.match(markdown, /不可直接相减/);
    assert.match(markdown, /未达统计量|不给/);
  });
});
