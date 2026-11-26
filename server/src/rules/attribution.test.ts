/**
 * 误判归因与规则修正闭环的测试（spec.md §5.3）。
 *
 * 这组测试守四件事：
 *
 * 1. **四类误判分类必须准**：应判过却拒判 / 应拒判却放过 / 依据指针错误 / 判据方向错，
 *    每一类都要有一条用例钉住判定口径——分类错了，后面的修正清单就是错的。
 * 2. **零误判要有结论**：本轮实测误判 0 条时，报告必须写「本轮无归因对象」
 *    并给出下轮可比的基线数字，**不能**写成「没有规则贡献误判」。
 * 3. **归因机器非空转**：受控回归探针必须真的在金标准上造出误判，
 *    而且每条误判都要归到**被探针改动的那条规则**头上。
 * 4. **归因不改判据**：跑完归因，判据代码的 sha256 指纹必须逐字一致——
 *    归因脚本自己改判据再报告「判据没问题」，那是自证自改。
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  FIX_HINTS,
  KIND_TO_FIX_HINT,
  MISMATCH_KINDS,
  attributeMismatch,
  buildAttributionReport,
  findBasisCaliberGap,
  locateRuleSource,
  ruleCodeDigest,
  summarizeByRule,
} from './attribution.ts';
import type { MismatchAttribution } from './attribution.ts';
import { evaluateGoldSet, loadGoldFixtures } from './evaluate.ts';
import type { CaseEvaluation, EvaluationSignal, GoldCaseFixture } from './evaluate.ts';
import { PROBE_DEFINITIONS, runAllProbes, runProbe } from './probes.ts';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const GOLD_DIR = join(PROJECT_ROOT, 'tests', 'gold');

const fixtures = loadGoldFixtures(GOLD_DIR);
const matrix = evaluateGoldSet(fixtures);

/** 造一条依据指针。 */
function basis(pointer: string): EvaluationSignal['basis'] {
  return [
    {
      basis_file: 'domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html',
      basis_doc_number: '国卫医发〔2018〕8号',
      basis_clause: '十五、病历管理制度第 4 条',
      basis_text: '医疗机构应当保障病历资料安全，病历内容记录与修改信息可追溯。',
      pointer,
    },
  ];
}

/** 造一条判定信号。 */
function signalOf(
  ruleId: string | null,
  signalClass: EvaluationSignal['signal_class'],
  code: string,
  pointer = '指针-A',
): EvaluationSignal {
  return {
    code,
    signal_class: signalClass,
    rule_id: ruleId,
    message: `${code}：测试信号`,
    basis: basis(pointer),
  };
}

/** 造一条判定结论。 */
function evaluationOf(overrides: Partial<CaseEvaluation> = {}): CaseEvaluation {
  return {
    case_id: 'GOLD-X000',
    scenario: '测试样例',
    verdict: 'pass',
    signals: [],
    matched_rules: [],
    matched_warnings: [],
    basis: [],
    detail: '测试',
    expected_verdict: 'pass',
    expected_rules: [],
    expected_warnings: [],
    matched: true,
    ...overrides,
  };
}

/* ------------------------------------------------------------------ *
 * 1. 四类分类
 * ------------------------------------------------------------------ */

test('分类：期望 pass 却输出 reject → 应判过却拒判，且归因到触发的规则', () => {
  const evaluation = evaluationOf({
    verdict: 'reject',
    expected_verdict: 'pass',
    signals: [signalOf('R5', 'reject', 'BED_NO_AS_IDENTITY')],
    matched_rules: ['R5'],
  });
  const fixture = { expected_verdict: 'pass', expected_rules: [], expected_basis: '' } as GoldCaseFixture;
  const result = attributeMismatch(evaluation, fixture);
  assert.ok(result);
  assert.equal(result.kind, 'should_pass_but_rejected');
  assert.equal(result.fix_hint, 'adjust_criterion');
  assert.deepEqual(result.attributed_rules, ['R5']);
  assert.match(result.attribution_reason, /期望 pass/);
});

test('分类：期望 pass 却输出 warn 也算误判（不得漏判）', () => {
  const evaluation = evaluationOf({
    verdict: 'warn',
    expected_verdict: 'pass',
    signals: [signalOf('E3', 'warn', 'TEMPLATE_MISMATCH')],
  });
  const result = attributeMismatch(evaluation, undefined);
  assert.ok(result);
  assert.equal(result.kind, 'should_pass_but_rejected');
  assert.deepEqual(result.attributed_rules, ['E3']);
});

test('分类：期望 reject 却输出 pass → 应拒判却放过，归因到该触发未触发的规则', () => {
  const evaluation = evaluationOf({
    verdict: 'pass',
    expected_verdict: 'reject',
    expected_rules: ['R1'],
    signals: [],
  });
  const fixture = { expected_verdict: 'reject', expected_rules: ['R1'] } as GoldCaseFixture;
  const result = attributeMismatch(evaluation, fixture);
  assert.ok(result);
  assert.equal(result.kind, 'should_reject_but_passed');
  assert.equal(result.fix_hint, 'add_negative_samples');
  assert.deepEqual(result.missing_rules, ['R1']);
  assert.deepEqual(result.attributed_rules, ['R1']);
});

test('分类：判定档一致但依据指针不同 → 依据指针错误（修正方向是改分流）', () => {
  const evaluation = evaluationOf({
    verdict: 'reject',
    expected_verdict: 'reject',
    expected_rules: ['R3'],
    signals: [signalOf('R3', 'reject', 'CONFIRM_NOT_SURGEON', '指针-B')],
    matched_rules: ['R3'],
    basis: basis('指针-B'),
  });
  const fixture = {
    expected_verdict: 'reject',
    expected_rules: ['R3'],
    expected_basis: '指针-A',
  } as GoldCaseFixture;
  const result = attributeMismatch(evaluation, fixture);
  assert.ok(result);
  assert.equal(result.kind, 'basis_pointer_wrong');
  assert.equal(result.fix_hint, 'adjust_routing');
  assert.deepEqual(result.attributed_rules, ['R3']);
  assert.match(result.attribution_reason, /依据指针/);
});

test('分类：判定档一致但规则集合不同 → 判据方向错（该触发的没触发 / 不该触发的触发了）', () => {
  const evaluation = evaluationOf({
    verdict: 'reject',
    expected_verdict: 'reject',
    expected_rules: ['R1'],
    signals: [signalOf('R1', 'reject', 'BINDING_UNRESOLVED'), signalOf('R5', 'reject', 'BED_NO_AS_IDENTITY')],
    matched_rules: ['R1', 'R5'],
    basis: basis('指针-A'),
  });
  const fixture = {
    expected_verdict: 'reject',
    expected_rules: ['R1'],
    expected_basis: '指针-A',
  } as GoldCaseFixture;
  const result = attributeMismatch(evaluation, fixture);
  assert.ok(result);
  assert.equal(result.kind, 'criterion_direction_wrong');
  assert.deepEqual(result.spurious_rules, ['R5']);
  assert.deepEqual(result.attributed_rules, ['R5']);
});

test('分类：判定与标注逐条一致时不产出误判（不得凭空造误判）', () => {
  const evaluation = evaluationOf({
    verdict: 'reject',
    expected_verdict: 'reject',
    expected_rules: ['R1'],
    signals: [signalOf('R1', 'reject', 'BINDING_UNRESOLVED')],
    matched_rules: ['R1'],
    basis: basis('指针-A'),
  });
  const fixture = {
    expected_verdict: 'reject',
    expected_rules: ['R1'],
    expected_basis: '指针-A',
  } as GoldCaseFixture;
  assert.equal(attributeMismatch(evaluation, fixture), null);
});

test('四类误判都有修正方向映射，且映射落在三个允许的修正类别里', () => {
  for (const kind of MISMATCH_KINDS) {
    assert.ok(FIX_HINTS.includes(KIND_TO_FIX_HINT[kind]), `${kind} 必须有修正方向`);
  }
});

/* ------------------------------------------------------------------ *
 * 2. 零误判口径
 * ------------------------------------------------------------------ */

test('零误判口径：本轮实测误判 0 条时写「本轮无归因对象」，且给出可比的基线三个数', () => {
  const report = buildAttributionReport({ matrix, fixtures });
  assert.equal(report.nominal_mismatch_count, 0);
  assert.equal(report.has_attribution_target, false);
  assert.equal(report.baseline.precision, 1);
  assert.equal(report.baseline.recall, 1);
  assert.equal(report.baseline.rejection_rate, 0);
  assert.equal(report.baseline.total, 68);
  // 「无归因对象」不等于「每条规则贡献 0 条」——规则级表必须是空的，不是零值行。
  assert.equal(report.per_rule.length, 0);
});

test('零误判口径：口径缺口被单独登记，不混进误判计数', () => {
  const gaps = findBasisCaliberGap(matrix.evaluations, fixtures);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].gap_id, 'D-04');
  assert.equal(gaps[0].affected_cases, 30);
  assert.match(gaps[0].detail, /pass 档/);
});

/* ------------------------------------------------------------------ *
 * 3. 受控回归探针
 * ------------------------------------------------------------------ */

test('探针非空转：摘掉 R1 判据后金标准上真的产生误判，且每条都归因到 R1', () => {
  const probe = PROBE_DEFINITIONS.find((item) => item.probe_id === 'lost:R1');
  assert.ok(probe);
  const result = runProbe(probe, fixtures);
  assert.equal(result.flipped, 12);
  assert.equal(result.mismatches.length, 12);
  for (const item of result.mismatches) {
    assert.equal(item.kind, 'should_reject_but_passed');
    assert.deepEqual(item.attributed_rules, ['R1']);
    assert.equal(item.probe, 'lost:R1');
  }
  // 探针态的三个数必须比名义基线差（否则探针量不出东西）。
  assert.ok(result.matrix.precision < 1);
});

test('探针非空转：判据过宽探针把正例整批拦下，归因到被改宽的规则', () => {
  const probe = PROBE_DEFINITIONS.find((item) => item.probe_id === 'widened:R5');
  assert.ok(probe);
  const result = runProbe(probe, fixtures);
  const positives = result.mismatches.filter((item) => item.kind === 'should_pass_but_rejected');
  assert.ok(positives.length >= 30, `正例被拦的条数应不少于 30，实得 ${positives.length}`);
  for (const item of positives) {
    assert.deepEqual(item.attributed_rules, ['R5']);
  }
});

test('探针非空转：依据分流探针只改依据不改判定档，产出的是「依据指针错误」', () => {
  const probe = PROBE_DEFINITIONS.find((item) => item.probe_id === 'routing:R9');
  assert.ok(probe);
  const result = runProbe(probe, fixtures);
  assert.equal(result.flipped, 0, '依据分流回归不改判定档，翻转条数应为 0');
  assert.ok(result.mismatches.length > 0);
  for (const item of result.mismatches) {
    assert.equal(item.kind, 'basis_pointer_wrong');
    assert.equal(item.expected_verdict, item.verdict, '判定档必须不变');
  }
});

test('探针覆盖：判定档型探针翻转 0 条，说明该规则在本轮金标准里没有覆盖样例（不得当成「这条规则稳健」）', () => {
  const results = runAllProbes(fixtures);
  // 依据分流探针按设计不改判定档（翻转恒为 0），不参与「覆盖缺口」的判定。
  const uncovered = results
    .filter((item) => item.kind !== 'routing_flattened' && item.flipped === 0)
    .map((item) => item.rule_id);
  assert.ok(uncovered.length > 0, '本轮应有规则未被金标准覆盖');
  for (const ruleId of uncovered) {
    const covered = fixtures.filter((item) =>
      (item.expected_rules ?? []).includes(ruleId),
    );
    assert.equal(covered.length, 0, `${ruleId} 若有金标准覆盖，探针不可能翻不动`);
  }
});

/* ------------------------------------------------------------------ *
 * 4. 归因不改判据
 * ------------------------------------------------------------------ */

test('归因不改判据：跑完全部探针后判据代码 sha256 逐字一致', () => {
  const before = ruleCodeDigest();
  const beforeRaw = Object.fromEntries(
    Object.entries(before).map(([file, digest]) => [
      file,
      createHash('sha256').update(readFileSync(join(PROJECT_ROOT, file))).digest('hex'),
    ]),
  );
  runAllProbes(fixtures);
  buildAttributionReport({
    matrix,
    fixtures,
    extraMismatches: runAllProbes(fixtures).flatMap((probe) => probe.mismatches),
  });
  const after = ruleCodeDigest();
  assert.deepEqual(after, beforeRaw);
});

test('归因不改判据：金标准夹具在归因前后 sha256 一致（归因过程只读）', () => {
  const goldFiles = ['tests/gold/cases-positive.jsonl', 'tests/gold/cases-negative.jsonl'];
  const before = goldFiles.map((file) =>
    createHash('sha256').update(readFileSync(join(PROJECT_ROOT, file))).digest('hex'),
  );
  runAllProbes(fixtures);
  const after = goldFiles.map((file) =>
    createHash('sha256').update(readFileSync(join(PROJECT_ROOT, file))).digest('hex'),
  );
  assert.deepEqual(after, before);
});

test('规则判据位置可定位：登记表里的每条规则都能查到文件与行号', () => {
  const source = locateRuleSource('R1');
  assert.ok(source);
  assert.equal(source.file, 'server/src/rules/engine.ts');
  assert.ok(source.line > 0, 'R1 的判据行号应能定位');
  assert.equal(locateRuleSource('NOT-A-RULE'), null);
});

/* ------------------------------------------------------------------ *
 * 5. 规则级汇总
 * ------------------------------------------------------------------ */

test('规则级汇总：误判贡献与占比按参与该误判的规则计，占比之和可以超过 100%', () => {
  const mismatches: MismatchAttribution[] = [
    {
      case_id: 'A',
      scenario: '',
      probe: 'nominal',
      kind: 'should_reject_but_passed',
      secondary_kinds: [],
      expected_verdict: 'reject',
      verdict: 'pass',
      expected_rules: ['R1'],
      fired_rules: [],
      missing_rules: ['R1'],
      spurious_rules: [],
      expected_warnings: [],
      matched_warnings: [],
      expected_basis: '',
      produced_basis: [],
      attributed_rules: ['R1', 'R5'],
      attribution_reason: '',
      fix_hint: 'add_negative_samples',
      detail: '',
    },
    {
      case_id: 'B',
      scenario: '',
      probe: 'nominal',
      kind: 'should_reject_but_passed',
      secondary_kinds: [],
      expected_verdict: 'reject',
      verdict: 'pass',
      expected_rules: ['R1'],
      fired_rules: [],
      missing_rules: ['R1'],
      spurious_rules: [],
      expected_warnings: [],
      matched_warnings: [],
      expected_basis: '',
      produced_basis: [],
      attributed_rules: ['R1'],
      attribution_reason: '',
      fix_hint: 'add_negative_samples',
      detail: '',
    },
  ];
  const summary = summarizeByRule(mismatches, mismatches.length);
  assert.equal(summary[0].rule_id, 'R1');
  assert.equal(summary[0].mismatch_count, 2);
  assert.equal(summary[0].share_of_mismatches, 1);
  assert.equal(summary[1].rule_id, 'R5');
  assert.equal(summary[1].mismatch_count, 1);
  assert.equal(summary[1].share_of_mismatches, 0.5);
  assert.ok(
    summary.reduce((sum, item) => sum + item.share_of_mismatches, 0) > 1,
    '归因不是互斥划分，占比之和应可能超过 100%',
  );
});

test('规则级汇总：最小修正方案必须落到具体文件与行号（改哪一行判据）', () => {
  const mismatches: MismatchAttribution[] = [
    {
      case_id: 'GOLD-N001',
      scenario: '',
      probe: 'nominal',
      kind: 'should_reject_but_passed',
      secondary_kinds: [],
      expected_verdict: 'reject',
      verdict: 'pass',
      expected_rules: ['R1'],
      fired_rules: [],
      missing_rules: ['R1'],
      spurious_rules: [],
      expected_warnings: [],
      matched_warnings: [],
      expected_basis: '',
      produced_basis: [],
      attributed_rules: ['R1'],
      attribution_reason: '',
      fix_hint: 'add_negative_samples',
      detail: '',
    },
  ];
  const summary = summarizeByRule(mismatches, 1);
  const rule = summary.find((item) => item.rule_id === 'R1');
  assert.ok(rule);
  assert.match(rule.minimal_fix, /server\/src\/rules\/engine\.ts:checkR1/);
  assert.match(rule.minimal_fix, /第 \d+ 行/);
  assert.match(rule.minimal_fix, /补负样本 GOLD-N001/);
});

test('归因报告：探针误判并入后，四类误判都能数到，且名义基线仍是三个数', () => {
  const probes = runAllProbes(fixtures);
  const report = buildAttributionReport({
    matrix,
    fixtures,
    extraMismatches: probes.flatMap((probe) => probe.mismatches),
  });
  for (const kind of MISMATCH_KINDS) {
    assert.ok(report.kind_distribution[kind] > 0, `${kind} 应至少有一条实测样例`);
  }
  assert.equal(report.baseline.precision, matrix.precision);
  assert.equal(report.baseline.recall, matrix.recall);
  assert.equal(report.baseline.rejection_rate, matrix.rejection_rate);
  assert.ok(report.per_rule.length > 0);
  assert.equal(report.per_rule[0].rule_id, 'R5', '本轮脆弱度最高的应是 R5');
});
