/**
 * 条款算子第二组（R2 / R4 / R6 / R8 · 比对式提示）的判定测试。
 *
 * 这组测试守三件事：
 *
 * 1. **四条各一条命中、一条未命中**——每条条款既要有"该提示的提示"，
 *    也要有"不该提示的别提示"。只测命中的一组，等于把界面变成满屏黄底。
 * 2. **本组一条都不阻断**——提示是数据不是异常：不抛异常、不改任何状态，
 *    方案确认与排台开台照常。阻断是硬拒判组（R1/R3/R5/R7/R9）的事。
 * 3. **判不了就说"不适用"**——R8 授权目录没配的时候，既不提示也不报错：
 *    拿自己的配置缺失去说科室不合规，是这条最容易做坏的地方。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  PROMPT_RULE_IDS,
  dispatchRuleFindings,
  evaluatePromptRules,
} from './hints.ts';
import type { PromptEvaluation, PromptEvaluationInput, PromptFinding } from './hints.ts';
import { evaluateWritebackRules } from './engine.ts';

function finding(evaluation: PromptEvaluation, ruleId: string): PromptFinding {
  const found = evaluation.findings.find((item) => item.rule_id === ruleId);
  assert.ok(found, `应当有 ${ruleId} 的判定结论`);
  return found;
}

function input(overrides: Partial<PromptEvaluationInput> = {}): PromptEvaluationInput {
  return { ...overrides };
}

/* ------------------------------------------------------------------ *
 * 1. R2：术前讨论结论回写契约校验
 * ------------------------------------------------------------------ */

test('R2 命中：回执带 consult_note_id 且落本地台账 → 通过', () => {
  const evaluation = evaluatePromptRules(
    input({
      consult_note: {
        attempted: true,
        succeeded: true,
        consult_note_id: 'CN-20261124-0031',
        recorded: true,
      },
    }),
  );
  const r2 = finding(evaluation, 'R2');
  assert.equal(r2.verdict, 'satisfied');
  assert.equal(r2.tone, 'ok');
  assert.match(r2.detail, /CN-20261124-0031/);
  assert.equal(r2.basis.length, 1);
  assert.match(r2.basis[0]?.pointer ?? '', /国卫医发〔2018〕8号/);
  assert.match(r2.clause_text, /术前讨论的结论应当记入病历/);
});

test('R2 未命中：回写失败已进待写队列 → 提示（待写状态可见），不阻断确认', () => {
  const evaluation = evaluatePromptRules(
    input({
      consult_note: {
        attempted: true,
        succeeded: false,
        consult_note_id: null,
        recorded: false,
        queue_state: 'pending',
        queue_key: 'consult/TK20261124001/1',
      },
    }),
  );
  const r2 = finding(evaluation, 'R2');
  assert.equal(r2.verdict, 'prompted');
  assert.equal(r2.tone, 'prompt');
  assert.equal(r2.state, 'pending_write');
  assert.equal(r2.queue_state, 'pending');
  assert.match(r2.detail, /待写队列/);
  assert.match(r2.detail, /consult\/TK20261124001\/1/);
  assert.match(r2.detail, /不受阻断/);
  assert.match(r2.action, /不阻断方案确认/);
});

test('R2 未命中：回执缺 consult_note_id → 提示（契约不成立，点名缺什么）', () => {
  const evaluation = evaluatePromptRules(
    input({
      consult_note: { attempted: true, succeeded: true, consult_note_id: '', recorded: true },
    }),
  );
  const r2 = finding(evaluation, 'R2');
  assert.equal(r2.verdict, 'prompted');
  assert.equal(r2.state, 'contract_violation');
  assert.deepEqual(r2.missing_fields, ['consult_note_id']);
  assert.match(r2.detail, /回执缺凭据/);
});

test('R2 未命中：回执带了但本地台账查不到 → 提示（台账未落库等于没记入）', () => {
  const evaluation = evaluatePromptRules(
    input({
      consult_note: {
        attempted: true,
        succeeded: true,
        consult_note_id: 'CN-20261124-0031',
        recorded: false,
      },
    }),
  );
  const r2 = finding(evaluation, 'R2');
  assert.equal(r2.verdict, 'prompted');
  assert.equal(r2.state, 'not_recorded');
  assert.match(r2.detail, /本地台账/);
});

test('R2 不适用：本次未发起回写 → 不提示也不报错', () => {
  const evaluation = evaluatePromptRules(input({ consult_note: { attempted: false } }));
  const r2 = finding(evaluation, 'R2');
  assert.equal(r2.verdict, 'not_applicable');
  assert.equal(r2.tone, 'muted');
  assert.equal(evaluation.prompted.length, 0);
});

/* ------------------------------------------------------------------ *
 * 2. R4：术前讨论完成后方可开具手术医嘱（状态比对）
 * ------------------------------------------------------------------ */

test('R4 命中：手术医嘱已开而方案未确认 → 比对式提示，写清条款原文', () => {
  const evaluation = evaluatePromptRules(
    input({
      surgery_order: { surgery_order_issued: true, plan_confirmed: false },
    }),
  );
  const r4 = finding(evaluation, 'R4');
  assert.equal(r4.verdict, 'prompted');
  assert.equal(r4.tone, 'prompt');
  assert.match(r4.clause_text, /术前讨论完成后，方可开具手术医嘱，签署手术知情同意书。/);
  assert.match(r4.detail, /手术医嘱已开/);
  assert.match(r4.detail, /不阻断/);
  assert.deepEqual(r4.missing_fields, ['plan.confirmed_by']);
});

test('R4 未命中：医嘱已开且方案已确认 → 通过', () => {
  const evaluation = evaluatePromptRules(
    input({ surgery_order: { surgery_order_issued: true, plan_confirmed: true } }),
  );
  assert.equal(finding(evaluation, 'R4').verdict, 'satisfied');
});

test('R4 未命中：医嘱尚未开具 → 通过（次序符合要求）', () => {
  const evaluation = evaluatePromptRules(
    input({ surgery_order: { surgery_order_issued: false, plan_confirmed: false } }),
  );
  assert.equal(finding(evaluation, 'R4').verdict, 'satisfied');
});

test('R4 不适用：取不到医嘱状态 → 不提示也不报错', () => {
  const evaluation = evaluatePromptRules(
    input({ surgery_order: { surgery_order_issued: null, plan_confirmed: false } }),
  );
  const r4 = finding(evaluation, 'R4');
  assert.equal(r4.verdict, 'not_applicable');
  assert.equal(r4.tone, 'muted');
});

/* ------------------------------------------------------------------ *
 * 3. R6：手术安全核查表须纳入病历（字段位校验）
 * ------------------------------------------------------------------ */

test('R6 命中：方案卡导出缺签名字段位 → 导出提示，点名缺哪一栏', () => {
  const evaluation = evaluatePromptRules(
    input({ signatures: { roles: ['surgeon'] } }),
  );
  const r6 = finding(evaluation, 'R6');
  assert.equal(r6.verdict, 'prompted');
  assert.equal(r6.state, 'missing_signature_slots');
  assert.deepEqual(r6.missing_fields, [
    'signature_slots.scrub_nurse',
    'signature_slots.circulating_nurse',
  ]);
  assert.match(r6.detail, /器械护士、巡回护士/);
  assert.match(r6.detail, /不阻断导出/);
  assert.match(r6.clause_text, /手术安全核查表应当纳入病历。/);
});

test('R6 未命中：三方签名字段位齐全 → 通过', () => {
  const evaluation = evaluatePromptRules(
    input({
      signatures: { roles: ['surgeon', 'scrub_nurse', 'circulating_nurse'] },
    }),
  );
  assert.equal(finding(evaluation, 'R6').verdict, 'satisfied');
});

/* ------------------------------------------------------------------ *
 * 4. R8：手术分级授权口径（与院内授权目录比对）
 * ------------------------------------------------------------------ */

test('R8 命中：台次级别不在授权目录内 → 提示（只提示，不阻断）', () => {
  const evaluation = evaluatePromptRules(
    input({
      operation_level: 'IV',
      authorization_catalog: {
        configured: true,
        levels: { II: '二级授权', III: '三级授权' },
      },
    }),
  );
  const r8 = finding(evaluation, 'R8');
  assert.equal(r8.verdict, 'prompted');
  assert.equal(r8.state, 'level_not_in_catalog');
  assert.match(r8.detail, /「IV」不在院内授权目录内/);
  assert.match(r8.detail, /不阻断排台/);
});

test('R8 未命中：台次级别在授权目录内 → 通过', () => {
  const evaluation = evaluatePromptRules(
    input({
      operation_level: 'III',
      authorization_catalog: {
        configured: true,
        levels: { II: '二级授权', III: '三级授权' },
      },
    }),
  );
  const r8 = finding(evaluation, 'R8');
  assert.equal(r8.verdict, 'satisfied');
  assert.match(r8.detail, /三级授权/);
});

test('R8 目录未配置：既不提示也不报错', () => {
  const evaluation = evaluatePromptRules(
    input({
      operation_level: 'IV',
      authorization_catalog: { configured: false, levels: null },
    }),
  );
  const r8 = finding(evaluation, 'R8');
  assert.equal(r8.verdict, 'not_applicable');
  assert.equal(r2ToneIsMuted(r8), true);
  assert.equal(evaluation.prompted.length, 0, '目录没配时不得产出任何提示');
  assert.match(r8.detail, /不提示，也不报错/);
});

test('R8 目录配了但是空的：按未配置处理，同样不提示不报错', () => {
  const evaluation = evaluatePromptRules(
    input({
      operation_level: 'IV',
      authorization_catalog: { configured: true, levels: {} },
    }),
  );
  const r8 = finding(evaluation, 'R8');
  assert.equal(r8.verdict, 'not_applicable');
  assert.equal(evaluation.prompted.length, 0);
});

function r2ToneIsMuted(findingValue: PromptFinding): boolean {
  return findingValue.tone === 'muted';
}

/* ------------------------------------------------------------------ *
 * 5. 四条齐备 + 提示不阻断
 * ------------------------------------------------------------------ */

test('四条一条不少，顺序固定 R2 / R4 / R6 / R8', () => {
  const evaluation = evaluatePromptRules(input());
  assert.equal(evaluation.findings.length, 4);
  assert.deepEqual(
    evaluation.findings.map((item) => item.rule_id),
    [...PROMPT_RULE_IDS],
  );
  assert.deepEqual([...PROMPT_RULE_IDS], ['R2', 'R4', 'R6', 'R8']);
});

test('提示是数据不是异常：判定不抛异常、不改输入', () => {
  const payload = {
    consult_note: {
      attempted: true,
      succeeded: false,
      consult_note_id: null,
      recorded: false,
      queue_state: 'pending' as const,
      queue_key: 'consult/TK20261124001/1',
    },
    surgery_order: { surgery_order_issued: true, plan_confirmed: false },
    signatures: { roles: ['surgeon'] },
    authorization_catalog: { configured: true, levels: { II: '二级授权' } },
    operation_level: 'IV',
  };
  const snapshot = JSON.stringify(payload);
  let evaluation: PromptEvaluation | null = null;
  assert.doesNotThrow(() => {
    evaluation = evaluatePromptRules(payload);
  });
  assert.equal(JSON.stringify(payload), snapshot, '判定不得改动入参');
  assert.ok(evaluation);
  const prompted = evaluation.prompted.map((item) => item.rule_id);
  assert.deepEqual(prompted.sort(), ['R2', 'R4', 'R6', 'R8']);
  // 提示不阻断：结论里不出现「拒判」字样，也不产出 rejections。
  assert.equal((evaluation as unknown as { rejections?: unknown }).rejections, undefined);
  assert.match(evaluation.message, /提示不阻断/);
});

/* ------------------------------------------------------------------ *
 * 6. 提示分流器（红底拒判 / 黄底提示）
 * ------------------------------------------------------------------ */

test('分流器：硬拒判进红底、提示进黄底，两档分开不混', () => {
  const hard = evaluateWritebackRules({
    raw_payload: { case_id: 'TK20261124001', entries: [] },
    plan: {
      case_id: 'TK20261124001',
      encounter_no: 'ZY20261124001',
      plan_version: 1,
      status: 'pending_confirm',
      confirmed_by: 'D0017',
      idempotency_key: 'plan/TK20261124001/1',
      entries: [],
    } as never,
    case_context: {
      case_id: 'TK20261124001',
      encounter_no: 'ZY20261124001',
      patient_id: 'P0001',
      surgeon_code: 'D0017',
    },
  });
  const prompts = evaluatePromptRules(
    input({
      surgery_order: { surgery_order_issued: true, plan_confirmed: false },
      signatures: { roles: ['surgeon'] },
    }),
  );

  const dispatch = dispatchRuleFindings(hard, prompts);
  assert.ok(dispatch.rejections.length > 0, '空条目的方案应当被 R1 拒判');
  assert.equal(dispatch.rejections[0]?.rule_id, 'R1');
  assert.equal(dispatch.rejections[0]?.tone, 'reject');
  assert.ok(dispatch.prompts.length > 0, '应当有黄底提示');
  assert.ok(dispatch.prompts.every((item) => item.tone === 'prompt'));
  assert.ok(dispatch.prompts.every((item) => item.rule_id !== 'R1'));
  assert.equal(dispatch.tone, 'reject', '有拒判时整体是红底');
  assert.equal(dispatch.presentation.length, hard.findings.length + prompts.findings.length);

  // 顺序：拒判 → 提示 → 通过 → 不适用。
  const tones = dispatch.presentation.map((item) => item.tone);
  const firstPrompt = tones.indexOf('prompt');
  const firstOk = tones.indexOf('ok');
  assert.ok(firstPrompt >= 0);
  assert.ok(firstOk >= 0);
  assert.ok(firstPrompt > tones.lastIndexOf('reject'), '提示必须在拒判之后');
});

test('分流器：无拒判但有提示时整体是黄底；全通过时是绿底', () => {
  const prompts = evaluatePromptRules(
    input({ surgery_order: { surgery_order_issued: true, plan_confirmed: false } }),
  );
  const yellow = dispatchRuleFindings(null, prompts);
  assert.equal(yellow.tone, 'prompt');
  assert.equal(yellow.rejections.length, 0);

  const allGood = evaluatePromptRules(
    input({
      consult_note: {
        attempted: true,
        succeeded: true,
        consult_note_id: 'CN-1',
        recorded: true,
      },
      surgery_order: { surgery_order_issued: false, plan_confirmed: true },
      signatures: { roles: ['surgeon', 'scrub_nurse', 'circulating_nurse'] },
      authorization_catalog: { configured: true, levels: { IV: '四级授权' } },
      operation_level: 'IV',
    }),
  );
  const green = dispatchRuleFindings(null, allGood);
  assert.equal(green.tone, 'ok');
  assert.equal(green.prompts.length, 0);
});

/* ------------------------------------------------------------------ *
 * 5. R8 授权范围：手术分级授权向上包含（目录登记的最高级别含其下各级）
 * ------------------------------------------------------------------ */

test('R8 授权范围：台次级别低于目录登记的最高级别 → 已纳入授权管理，不提示', () => {
  const evaluation = evaluatePromptRules(
    input({
      operation_level: '二级',
      authorization_catalog: {
        configured: true,
        levels: { 三级: '三级授权', 四级: '四级授权' },
      },
    }),
  );
  const r8 = finding(evaluation, 'R8');
  assert.equal(r8.verdict, 'satisfied');
  assert.equal(evaluation.prompted.length, 0, '目录覆盖范围内不该提示');
  assert.match(r8.detail, /授权范围/);
});

test('R8 授权范围：台次级别高于目录登记的最高级别 → 目录有缺口，提示', () => {
  const evaluation = evaluatePromptRules(
    input({
      operation_level: '五级',
      authorization_catalog: {
        configured: true,
        levels: { 三级: '三级授权', 四级: '四级授权' },
      },
    }),
  );
  const r8 = finding(evaluation, 'R8');
  assert.equal(r8.verdict, 'prompted');
  assert.equal(r8.state, 'level_not_in_catalog');
});

test('R8 授权范围：罗马数字与中文级别序数一致', () => {
  const chinese = evaluatePromptRules(
    input({
      operation_level: '二级',
      authorization_catalog: { configured: true, levels: { 三级: '三级授权' } },
    }),
  );
  const roman = evaluatePromptRules(
    input({
      operation_level: 'II',
      authorization_catalog: { configured: true, levels: { III: '三级授权' } },
    }),
  );
  assert.equal(finding(chinese, 'R8').verdict, 'satisfied');
  assert.equal(finding(roman, 'R8').verdict, 'satisfied');
});
