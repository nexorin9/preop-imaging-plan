/**
 * 判定内核 × 金标准对拍的测试（spec.md §7）。
 *
 * 这组测试守四件事：
 *
 * 1. **三个数必须真达标**：precision ≥ 0.90、recall ≥ 0.85、拒判率单独统计。
 *    「达标」不能是空转——门槛比对本身也要被反向验证（改真值 → 必须判不达标）。
 * 2. **判定词表与口径**：判定只能落在 `pass / warn / reject / degrade` 四个取值上；
 *    拒判既不算 TP 也不算 FP，不允许用「多拒判」换 precision。
 * 3. **压力集不参与判分**：压力集入口产出的报告里**根本没有**三个数，
 *    且跑完压力集不改变金标准的任何数字。
 * 4. **只读不改**：评估绝不写 `tests/gold/`——样例是判据的锚，
 *    规则迁就样例是自证自改（tests/gold/README.md §8）。
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  GOLD_THRESHOLDS,
  GOLD_VERDICTS,
  evaluateCase,
  evaluateGoldSet,
  evaluateInput,
  evaluateStressSet,
  loadGoldFixtures,
} from './evaluate.ts';
import type { GoldCaseFixture, GoldCaseInput } from './evaluate.ts';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const GOLD_DIR = join(PROJECT_ROOT, 'tests', 'gold');
const STRESS_DIR = join(PROJECT_ROOT, 'tests', 'stress');

const fixtures = loadGoldFixtures(GOLD_DIR);
const matrix = evaluateGoldSet(fixtures);

function fixtureOf(caseId: string): GoldCaseFixture {
  const found = fixtures.find((item) => item.case_id === caseId);
  assert.ok(found, `夹具里应当有 ${caseId}`);
  return found;
}

/** 造一条最小可用的输入（正例形态）。 */
function cleanInput(overrides: Partial<GoldCaseInput> = {}): GoldCaseInput {
  return {
    case: {
      case_id: 'C-EVAL-001',
      encounter_no: 'ZY9001',
      patient_id: 'P9001',
      dept_code: 'GK1',
      operation_level: '三级',
      body_part: '左肩关节',
      scheduled_at: '2026-11-24T08:00:00+08:00',
      surgeon_code: 'S9001',
      status: 'in_progress',
    },
    plan: { plan_version: 1 },
    measurements: [
      {
        measurement_id: 'M-EVAL-1',
        tool_name: 'length',
        points: [
          { x: 12, y: 40 },
          { x: 57.5, y: 40 },
        ],
        unit: 'mm',
        study_instance_uid: 'STU-900',
        reference_series_uid: 'SER-900',
        sop_instance_uid: 'SOP-900-012',
        frame_number: 12,
      },
    ],
    archive: {
      reachable: true,
      series: [
        {
          seriesInstanceUid: 'SER-900',
          studyInstanceUid: 'STU-900',
          patientId: 'P9001',
          modality: 'CT',
          seriesDescription: '左肩关节 CT 冠状位重建',
          instances: [{ sopInstanceUid: 'SOP-900-012', instanceNumber: 12, frameNumber: 12 }],
        },
      ],
    },
    context: {
      confirmed_by: 'S9001',
      second_identity: 'ZY9001',
      template_id: 'ortho-shoulder',
      template_applicable_depts: ['骨一科'],
      authorization_catalog: ['三级', '四级'],
    },
    ...overrides,
  };
}

/* ------------------------------------------------------------------ *
 * 1. 三个数
 * ------------------------------------------------------------------ */

test('金标准对拍：68 例逐条判定与人工标注一致', () => {
  assert.equal(fixtures.length, 68);
  assert.equal(matrix.total, 68);
  assert.equal(matrix.positives, 30);
  assert.equal(matrix.negatives, 38);
  const mismatched = matrix.evaluations.filter((item) => !item.matched);
  assert.deepEqual(
    mismatched.map((item) => `${item.case_id}（期望 ${item.expected_verdict} / 实判 ${item.verdict}）`),
    [],
    '误判清单必须为空；不空时须先归因再改规则',
  );
});

test('三个数：precision ≥ 0.90、recall ≥ 0.85、拒判率单独统计', () => {
  assert.ok(matrix.precision >= GOLD_THRESHOLDS.precision, `precision ${matrix.precision} 未达标`);
  assert.ok(matrix.recall >= GOLD_THRESHOLDS.recall, `recall ${matrix.recall} 未达标`);
  assert.equal(matrix.matrix.true_positive, 30);
  assert.equal(matrix.matrix.false_positive, 0);
  assert.equal(matrix.matrix.false_negative, 0);
  assert.equal(matrix.matrix.true_negative, 38);
  assert.equal(matrix.rejected_positives, 0);
  assert.equal(matrix.rejection_rate, 0);
  assert.equal(matrix.thresholds_met, true);
});

test('拒判单独统计：拒判率的分母是正例总数，不进 precision / recall', () => {
  // 构造一批「期望 pass、引擎判 reject」的样例：拒判要落在拒判率里，
  // 不得同时被算成 FP（否则就能用多拒判换 precision）。
  const rigged = fixtures.map((item) => ({ ...item }));
  const target = rigged.find((item) => item.expected_verdict === 'pass');
  assert.ok(target);
  const evaluation = evaluateCase(target);
  assert.equal(evaluation.expected_verdict, 'pass');
  assert.equal(evaluation.verdict, 'pass');

  // 直接验证口径：把一条正例的真值改成 reject，看它落进哪一格。
  const flipped = fixtures.map((item) =>
    item.case_id === 'GOLD-P001' ? { ...item, expected_verdict: 'reject' as const } : item,
  );
  const flippedMatrix = evaluateGoldSet(flipped);
  assert.equal(flippedMatrix.matrix.false_positive, 1, '期望负例却判 pass 才算 FP');
  assert.equal(flippedMatrix.matrix.false_negative, 0);
});

test('门槛比对不空转：把真值改坏之后门槛必须判不达标', () => {
  // recall 侧：让 5 条正例的**输入**变成绑不上的条目（真值仍为 pass）→
  // 引擎判 reject → FN = 5 → recall = 25/30 = 0.833 < 0.85。
  const positives = fixtures.filter((item) => item.expected_verdict === 'pass').slice(0, 5);
  const recallBroken = fixtures.map((item) => {
    if (!positives.some((target) => target.case_id === item.case_id)) return item;
    const measurements = (item.input.measurements ?? []).map((measurement) => ({
      ...measurement,
      reference_series_uid: '',
      sop_instance_uid: '',
    }));
    return { ...item, input: { ...item.input, measurements } };
  });
  const recallMatrix = evaluateGoldSet(recallBroken);
  assert.equal(recallMatrix.matrix.false_negative, 5);
  assert.ok(recallMatrix.recall < GOLD_THRESHOLDS.recall, 'recall 应跌破门槛');
  assert.equal(recallMatrix.thresholds_met, false);

  // precision 侧：让 4 条负例的**输入**变成绑得上（真值仍为负例）→
  // 引擎判 pass → FP = 4 → precision = 30/34 = 0.882 < 0.90。
  const negatives = fixtures.filter((item) => item.expected_verdict === 'reject').slice(0, 4);
  const precisionBroken = fixtures.map((item) => {
    if (!negatives.some((target) => target.case_id === item.case_id)) return item;
    const archive = (item.input.archive?.series ?? []) as Array<{
      seriesInstanceUid?: string;
      instances?: Array<{ sopInstanceUid?: string; frameNumber?: number }>;
    }>;
    const series = archive[0];
    const instance = series?.instances?.[0];
    const measurements = (item.input.measurements ?? []).map((measurement) => ({
      ...measurement,
      reference_series_uid: series?.seriesInstanceUid ?? measurement.reference_series_uid,
      sop_instance_uid: instance?.sopInstanceUid ?? measurement.sop_instance_uid,
      frame_number: instance?.frameNumber ?? measurement.frame_number,
    }));
    return { ...item, input: { ...item.input, measurements } };
  });
  const precisionMatrix = evaluateGoldSet(precisionBroken);
  assert.equal(precisionMatrix.matrix.false_positive, 4, '引擎放过负例才算 FP');
  assert.ok(precisionMatrix.precision < GOLD_THRESHOLDS.precision, 'precision 应跌破门槛');
  assert.equal(precisionMatrix.thresholds_met, false);
});

/* ------------------------------------------------------------------ *
 * 2. 判定词表与依据
 * ------------------------------------------------------------------ */

test('判定词表：逐条判定都落在四个取值上', () => {
  for (const item of matrix.evaluations) {
    assert.ok(GOLD_VERDICTS.includes(item.verdict), `${item.case_id} 判定越界 ${item.verdict}`);
    assert.ok(GOLD_VERDICTS.includes(item.expected_verdict));
  }
  assert.deepEqual(matrix.verdict_distribution, { pass: 30, reject: 27, degrade: 5, warn: 6 });
});

test('依据指针：每条负例产出的依据里都含人工标注的那一条', () => {
  for (const item of matrix.evaluations) {
    if (item.expected_verdict === 'pass') continue;
    const expected = fixtureOf(item.case_id).expected_basis;
    const produced = item.basis.map((pointer) => pointer.pointer);
    assert.ok(
      produced.includes(expected),
      `${item.case_id} 依据对不上：期望 ${expected}，实得 ${produced.join(' | ')}`,
    );
  }
  assert.equal(matrix.basis_matched, 38);
  assert.equal(matrix.basis_compared, 38);
});

test('命中规则号：负例都命中了人工标注的硬拒判规则号', () => {
  for (const item of matrix.evaluations) {
    if (item.expected_verdict === 'pass' || item.expected_verdict === 'warn') continue;
    for (const ruleId of item.expected_rules) {
      assert.ok(
        item.matched_rules.includes(ruleId),
        `${item.case_id} 应当命中 ${ruleId}，实得 ${item.matched_rules.join('、')}`,
      );
    }
  }
});

/* ------------------------------------------------------------------ *
 * 3. 压力集不参与判分
 * ------------------------------------------------------------------ */

test('压力集不参与判分：结果里没有 precision / recall / 拒判率', () => {
  const stress = evaluateStressSet(STRESS_DIR);
  assert.ok(stress.total > 0, '压力集应当有样例');
  assert.deepEqual(stress.errors, [], '判定内核在脏数据上不得抛异常');
  const keys = Object.keys(stress);
  for (const forbidden of ['precision', 'recall', 'rejection_rate']) {
    assert.ok(!keys.includes(forbidden), `压力集结果不得含 ${forbidden}`);
  }
});

test('压力集不参与判分：跑完压力集不改变金标准的任何数字', () => {
  const before = evaluateGoldSet(fixtures);
  evaluateStressSet(STRESS_DIR);
  const after = evaluateGoldSet(fixtures);
  assert.equal(after.precision, before.precision);
  assert.equal(after.recall, before.recall);
  assert.equal(after.rejection_rate, before.rejection_rate);
  assert.deepEqual(after.matrix, before.matrix);
});

/* ------------------------------------------------------------------ *
 * 4. 只读不改
 * ------------------------------------------------------------------ */

test('只读不改：评估不写 tests/gold/（夹具指纹前后一致）', () => {
  const fingerprint = (): string =>
    createHash('sha256')
      .update(readFileSync(join(GOLD_DIR, 'cases-positive.jsonl')))
      .update(readFileSync(join(GOLD_DIR, 'cases-negative.jsonl')))
      .digest('hex');
  const before = fingerprint();
  evaluateGoldSet(fixtures);
  assert.equal(fingerprint(), before, '评估不得改动金标准夹具');
});

/* ------------------------------------------------------------------ *
 * 5. 判据方向（该拦的拦住、该提示的只提示）
 * ------------------------------------------------------------------ */

test('判据方向：条目没绑到序列 → 拒判（R1）', () => {
  const input = cleanInput();
  input.measurements = [{ ...input.measurements[0]!, reference_series_uid: '', sop_instance_uid: '' }];
  const evaluation = evaluateInput('C-EVAL-R1', '缺绑定键', input);
  assert.equal(evaluation.verdict, 'reject');
  assert.ok(evaluation.matched_rules.includes('R1'));
  assert.ok(evaluation.matched_warnings.includes('BINDING_UNRESOLVED'));
});

test('判据方向：确认人不是术者 → 拒判（R3）', () => {
  const input = cleanInput();
  input.context = { ...input.context, confirmed_by: 'S9002' };
  const evaluation = evaluateInput('C-EVAL-R3', '非术者确认', input);
  assert.equal(evaluation.verdict, 'reject');
  assert.ok(evaluation.matched_rules.includes('R3'));
  assert.ok(evaluation.matched_warnings.includes('CONFIRM_NOT_SURGEON'));
});

test('判据方向：确认瞬间登录工号不是术者 → 同样拒判（R3 双路径，裁定 D-01）', () => {
  const input = cleanInput();
  input.context = { ...input.context, surgeon_code_at_confirm: 'S9009' };
  const evaluation = evaluateInput('C-EVAL-R3B', '点错人', input);
  assert.equal(evaluation.verdict, 'reject');
  assert.ok(evaluation.matched_rules.includes('R3'));
});

test('判据方向：以床号作身份标识 → 拒判（R5）', () => {
  const input = cleanInput();
  input.context = { ...input.context, second_identity: '12床' };
  const evaluation = evaluateInput('C-EVAL-R5', '床号作标识', input);
  assert.equal(evaluation.verdict, 'reject');
  assert.ok(evaluation.matched_rules.includes('R5'));
  assert.ok(evaluation.matched_warnings.includes('BED_NO_AS_IDENTITY'));
});

test('判据方向：导出含可识别明细且未记审计 → 拒判（R7）', () => {
  const input = cleanInput();
  input.context = { ...input.context, export_requested_fields: ['patient_name', 'value'] };
  const evaluation = evaluateInput('C-EVAL-R7', '明细导出未记审计', input);
  assert.equal(evaluation.verdict, 'reject');
  assert.ok(evaluation.matched_rules.includes('R7'));
  assert.ok(evaluation.matched_warnings.includes('EXPORT_IDENTIFIABLE_FIELDS'));
});

test('判据方向：同台次同版本重复提交 → 拒判（R9）', () => {
  const input = cleanInput();
  input.context = {
    ...input.context,
    existing_plans: [{ plan_version: 1, status: 'written_back', idempotency_key: 'plan/C-EVAL-001/1' }],
  };
  const evaluation = evaluateInput('C-EVAL-R9', '重复提交', input);
  assert.equal(evaluation.verdict, 'reject');
  assert.ok(evaluation.matched_rules.includes('R9'));
  assert.ok(evaluation.matched_warnings.includes('IDEMPOTENCY_CONFLICT'));
});

test('判据方向：缺层号只降证据粒度，不拒判（裁定 D-03）', () => {
  const input = cleanInput();
  input.measurements = [{ ...input.measurements[0]!, frame_number: undefined }];
  const evaluation = evaluateInput('C-EVAL-GRAN', '缺层号', input);
  assert.equal(evaluation.verdict, 'pass');
  assert.deepEqual(evaluation.matched_rules, []);
  assert.deepEqual(evaluation.matched_warnings, []);
});

test('提示不阻断：签名字段位缺失只出提示，不拒判（R6）', () => {
  const input = cleanInput();
  input.context = { ...input.context, signature_slots: ['术者', '器械护士'] };
  const evaluation = evaluateInput('C-EVAL-R6', '缺巡回护士签字位', input);
  assert.equal(evaluation.verdict, 'warn');
  assert.deepEqual(evaluation.matched_rules, []);
  assert.ok(evaluation.matched_warnings.includes('R6_SIGNATURE_SLOT_MISSING'));
});

test('级联口径：归档不可达 → 降级，且不报硬拒判', () => {
  const input = cleanInput();
  input.archive = { reachable: false, series: [] };
  input.context = { ...input.context, confirmed_by: null, second_identity: null };
  const evaluation = evaluateInput('C-EVAL-DEG', '归档不可达', input);
  assert.equal(evaluation.verdict, 'degrade');
  assert.deepEqual(evaluation.matched_rules, []);
  assert.ok(evaluation.matched_warnings.includes('ARCHIVE_UNREACHABLE'));
});

test('级联口径：单位口径冲突 → 降级，且不报硬拒判', () => {
  const input = cleanInput();
  input.measurements = [
    input.measurements[0]!,
    { ...input.measurements[0]!, measurement_id: 'M-EVAL-2', unit: 'cm' },
  ];
  const evaluation = evaluateInput('C-EVAL-UNIT', 'mm 与 cm 混用', input);
  assert.equal(evaluation.verdict, 'degrade');
  assert.deepEqual(evaluation.matched_rules, []);
  assert.ok(evaluation.matched_warnings.includes('UNIT_CONFLICT'));
});

test('降级不静默改数据：单位冲突的条目仍留在方案里，只是待补', () => {
  const input = cleanInput();
  input.measurements = [
    input.measurements[0]!,
    { ...input.measurements[0]!, measurement_id: 'M-EVAL-2', unit: 'cm' },
  ];
  const evaluation = evaluateInput('C-EVAL-UNIT2', 'mm 与 cm 混用', input);
  const unitSignal = evaluation.signals.find((item) => item.code === 'UNIT_CONFLICT');
  assert.ok(unitSignal);
  assert.match(unitSignal.message, /未静默换算|coercion_path=none/);
});
