/**
 * 条款硬拒判引擎（R1 / R3 / R5 / R7 / R9）的判定测试。
 *
 * 这组测试守三件事：
 *
 * 1. **五条各一条正例、一条反例**——每条条款既要有"该放行的放行"，
 *    也要有"该拦下的拦下"。只测反例的引擎，等于把整条业务线卡死；
 *    只测正例的引擎，等于没有闸口。
 * 2. **拒判是数据不是异常**——判不过时引擎不抛异常、不改任何状态，
 *    方案对象与台次状态一个字节都不动。抛异常会让排台看板与开台一起挂掉。
 * 3. **写回前真的不发请求**——用**真实本地 HTTP 排台替身**验证：
 *    被条款拦下时替身收到的请求数必须是 0；放行时必须是 1。
 *    这一条是"闸口接在写回链路上"的唯一硬证据。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { WritebackClient } from '../writeback/client.ts';
import { normalizePlanPayload } from '../writeback/fieldAliases.ts';
import type { NormalizedPlan } from '../writeback/fieldAliases.ts';
import { assertWritable, evaluateWritebackRules } from './engine.ts';
import type { RuleEvaluationInput } from './engine.ts';
import { guardWriteback } from './writebackGate.ts';

/** 院内样例方案（英文列名；中文列名那一套在 writeback 的测试里已覆盖）。 */
const PLAN = JSON.parse(
  readFileSync(new URL('../../../tests/samples/plan-sample.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;

const CASE_CONTEXT = {
  case_id: 'TK20261124001',
  encounter_no: 'ZY20261124001',
  patient_id: 'P0001',
  surgeon_code: 'D0017',
};

function input(overrides: Partial<RuleEvaluationInput> = {}): RuleEvaluationInput {
  return {
    raw_payload: PLAN,
    plan: normalizePlanPayload(PLAN),
    case_context: { ...CASE_CONTEXT },
    ...overrides,
  };
}

function finding(evaluation: ReturnType<typeof evaluateWritebackRules>, ruleId: string) {
  const found = evaluation.findings.find((item) => item.rule_id === ruleId);
  assert.ok(found, `应当有 ${ruleId} 的判定结论`);
  return found;
}

/* ------------------------------------------------------------------ *
 * 1. 逐条：正例与反例
 * ------------------------------------------------------------------ */

test('R1 正例：每条条目都绑到序列或实例 → 通过', () => {
  const evaluation = evaluateWritebackRules(input());
  const r1 = finding(evaluation, 'R1');
  assert.equal(r1.verdict, 'satisfied');
  assert.match(r1.detail, /序列或实例/);
  assert.equal(r1.error_code, null);
  assert.equal(r1.basis.length, 1);
  assert.match(r1.basis[0]?.pointer ?? '', /国卫医发〔2018〕8号/);
});

test('R1 反例：条目既没有序列标识也没有实例标识 → 拒判并点名第几条', () => {
  const raw = {
    ...PLAN,
    entries: [
      {
        param_name: '病灶长径',
        value: 88,
        unit: 'mm',
        series_instance_uid: null,
        sop_instance_uid: null,
        granularity: 'unbound',
      },
    ],
  };
  const evaluation = evaluateWritebackRules(
    input({ raw_payload: raw, plan: normalizePlanPayload(raw) }),
  );
  const r1 = finding(evaluation, 'R1');
  assert.equal(r1.verdict, 'rejected');
  assert.equal(r1.error_code, 'RULE_R1_UNBOUND_ENTRY');
  assert.match(r1.detail, /第 1 条/);
  assert.match(r1.detail, /序列标识|实例标识/);
  assert.ok(r1.missing_fields.length > 0, '应当点名缺哪个字段');
  assert.equal(evaluation.writable, false);
});

test('R1 反例：给了归档清单但引用的 UID 在归档里查不到 → 拒判', () => {
  const evaluation = evaluateWritebackRules(
    input({
      archive: {
        seriesByUid: new Map(),
        instanceBySop: new Map(),
      },
    }),
  );
  const r1 = finding(evaluation, 'R1');
  assert.equal(r1.verdict, 'rejected');
  assert.match(r1.detail, /未在归档清单中找到/);
});

test('R3 正例：确认人就是本台次术者 → 通过', () => {
  const evaluation = evaluateWritebackRules(input());
  const r3 = finding(evaluation, 'R3');
  assert.equal(r3.verdict, 'satisfied');
  assert.match(r3.detail, /与本台次术者一致/);
});

test('R3 反例：确认人不是本台次术者 → 拒判', () => {
  const evaluation = evaluateWritebackRules(
    input({ case_context: { ...CASE_CONTEXT, surgeon_code: 'D0321' } }),
  );
  const r3 = finding(evaluation, 'R3');
  assert.equal(r3.verdict, 'rejected');
  assert.equal(r3.error_code, 'RULE_R3_NOT_SURGEON');
  assert.match(r3.detail, /不是同一人/);
  assert.deepEqual(r3.missing_fields, ['confirmed_by']);
});

test('R3 反例：方案没有确认人 → 拒判并点名缺确认人', () => {
  const raw = { ...PLAN, confirmed_by: null };
  const evaluation = evaluateWritebackRules(
    input({ raw_payload: raw, plan: normalizePlanPayload(raw) }),
  );
  const r3 = finding(evaluation, 'R3');
  assert.equal(r3.verdict, 'rejected');
  assert.match(r3.detail, /没有确认人/);
  assert.deepEqual(r3.missing_fields, ['confirmed_by']);
});

test('R5 正例：住院号 + 患者标识齐备且未用床号 → 通过', () => {
  const evaluation = evaluateWritebackRules(input());
  const r5 = finding(evaluation, 'R5');
  assert.equal(r5.verdict, 'satisfied');
  assert.match(r5.detail, /身份查对齐备/);
  assert.match(r5.detail, /未用床号作标识/);
});

test('R5 反例：取不到第二种身份标识（患者标识）→ 拒判', () => {
  const evaluation = evaluateWritebackRules(
    input({ case_context: { ...CASE_CONTEXT, patient_id: null } }),
  );
  const r5 = finding(evaluation, 'R5');
  assert.equal(r5.verdict, 'rejected');
  assert.equal(r5.error_code, 'RULE_R5_IDENTITY');
  assert.match(r5.detail, /第二种身份标识/);
});

test('R5 反例：载荷里夹带床号 → 拒判并点名是哪个字段', () => {
  // 床号字段不在排台契约白名单里（归一那一步就会拒），
  // 但它作为**身份标识**是另一回事：条款层要单独点名它，不许它补身份位。
  const raw = { ...PLAN, bed_no: '12-3' };
  const evaluation = evaluateWritebackRules(
    input({ raw_payload: raw, plan: normalizePlanPayload(PLAN) }),
  );
  const r5 = finding(evaluation, 'R5');
  assert.equal(r5.verdict, 'rejected');
  assert.match(r5.detail, /床号/);
  assert.ok(r5.missing_fields.includes('bed_no'));
});

test('R5 反例：归档侧 PatientID 与台次身份锚点不是同一人 → 拒判', () => {
  const evaluation = evaluateWritebackRules(
    input({ case_context: { ...CASE_CONTEXT, archive_patient_id: 'P9999' } }),
  );
  const r5 = finding(evaluation, 'R5');
  assert.equal(r5.verdict, 'rejected');
  assert.match(r5.detail, /不是同一人/);
});

test('R7 正例：写回体字段都在排台契约白名单内 → 通过', () => {
  const evaluation = evaluateWritebackRules(input());
  const r7 = finding(evaluation, 'R7');
  assert.equal(r7.verdict, 'satisfied');
  assert.match(r7.detail, /白名单/);
});

test('R7 反例：写回体夹带患者可识别明细字段 → 拒判并点名字段', () => {
  // 原始载荷里多带了一个 patient_name（归一后的方案视图本身是干净的）——
  // 这正是 R7 要抓的现场：写回体里夹带了患者可识别明细。
  const raw = { ...PLAN, patient_name: '张三' };
  const evaluation = evaluateWritebackRules(
    input({ raw_payload: raw, plan: normalizePlanPayload(PLAN) }),
  );
  const r7 = finding(evaluation, 'R7');
  assert.equal(r7.verdict, 'rejected');
  assert.equal(r7.error_code, 'RULE_R7_FIELD_NOT_ALLOWED');
  assert.match(r7.detail, /患者可识别明细/);
});

test('R9 正例：幂等键由台次与版本共同决定 → 通过', () => {
  const evaluation = evaluateWritebackRules(input());
  const r9 = finding(evaluation, 'R9');
  assert.equal(r9.verdict, 'satisfied');
  assert.match(r9.detail, /plan\/TK20261124001\/1/);
});

test('R9 反例：请求体自由指定了别的幂等键 → 拒判', () => {
  const raw = { ...PLAN, idempotency_key: 'plan/TK20261124001/9' };
  const evaluation = evaluateWritebackRules(
    input({ raw_payload: raw, plan: normalizePlanPayload(raw) }),
  );
  const r9 = finding(evaluation, 'R9');
  assert.equal(r9.verdict, 'rejected');
  assert.equal(r9.error_code, 'RULE_R9_IDEMPOTENCY');
  assert.match(r9.detail, /幂等键/);
});

test('R9 重复提交：同键已提交且内容一致 → 回放首次结果，不新建第二份', () => {
  const evaluation = evaluateWritebackRules(
    input({
      idempotency: {
        idempotency_key: 'plan/TK20261124001/1',
        completed: true,
        content_digest: 'digest-a',
        current_digest: 'digest-a',
        first_result: { receipt_code: 'RC-20261124-0001', entry_count: 3 },
      },
    }),
  );
  const r9 = finding(evaluation, 'R9');
  assert.equal(r9.verdict, 'satisfied');
  assert.equal(r9.duplicate, true);
  assert.match(r9.detail, /不新建第二份方案/);
  assert.deepEqual(evaluation.duplicate_result, {
    receipt_code: 'RC-20261124-0001',
    entry_count: 3,
  });
});

test('R9 冲突：同键提交了另一份内容 → 拒判，不静默覆盖首次那份', () => {
  const evaluation = evaluateWritebackRules(
    input({
      idempotency: {
        idempotency_key: 'plan/TK20261124001/1',
        completed: true,
        content_digest: 'digest-a',
        current_digest: 'digest-b',
      },
    }),
  );
  const r9 = finding(evaluation, 'R9');
  assert.equal(r9.verdict, 'rejected');
  assert.match(r9.detail, /不允许提交两份不同的方案/);
  assert.equal(evaluation.writable, false);
});

/* ------------------------------------------------------------------ *
 * 2. 整体形状与依据
 * ------------------------------------------------------------------ */

test('五条一条不少，顺序固定 R1 / R3 / R5 / R7 / R9', () => {
  const evaluation = evaluateWritebackRules(input());
  assert.equal(evaluation.findings.length, 5);
  assert.deepEqual(
    evaluation.findings.map((item) => item.rule_id),
    ['R1', 'R3', 'R5', 'R7', 'R9'],
  );
});

test('每条结论都带依据指针：官方条款带文号，R9 如实标经验推断', () => {
  const evaluation = evaluateWritebackRules(input());
  for (const item of evaluation.findings) {
    assert.ok(item.basis.length > 0, `${item.rule_id} 应当带依据指针`);
    if (item.rule_id === 'R9') {
      assert.equal(item.basis[0]?.basis_file, '', 'R9 是工程不变量，不该挂官方文件');
      assert.match(item.basis[0]?.pointer ?? '', /^工程不变量 · .+经验推断）$/);
    } else {
      assert.match(item.basis[0]?.pointer ?? '', /国卫医发〔2018〕8号/);
    }
  }
});

test('拒判时 missing 逐条点名，message 说清「本次不发出请求」', () => {
  const raw = { ...PLAN, patient_name: '张三' };
  const evaluation = evaluateWritebackRules(
    input({ raw_payload: raw, plan: normalizePlanPayload(PLAN) }),
  );
  assert.equal(evaluation.writable, false);
  assert.equal(evaluation.rejections.length, 1);
  assert.match(evaluation.missing.join('；'), /R7/);
  assert.match(evaluation.message, /本次不向排台系统发出请求/);
  assert.match(evaluation.action, /条目一条未丢/);
});

/* ------------------------------------------------------------------ *
 * 3. 拒判是数据不是异常：状态一个字节都不动
 * ------------------------------------------------------------------ */

test('拒判不抛未捕获异常，且方案对象与台次状态未被篡改', () => {
  const plan: NormalizedPlan = normalizePlanPayload(PLAN);
  const before = JSON.stringify(plan);
  const caseBefore = JSON.stringify(CASE_CONTEXT);

  let evaluation!: ReturnType<typeof evaluateWritebackRules>;
  assert.doesNotThrow(() => {
    evaluation = assertWritable(
      input({
        raw_payload: { ...PLAN, patient_name: '张三' },
        plan,
        case_context: { ...CASE_CONTEXT, surgeon_code: 'D0321' },
      }),
    );
  });

  assert.equal(evaluation.writable, false);
  assert.deepEqual(
    evaluation.rejections.map((item) => item.rule_id).sort(),
    ['R3', 'R7'],
  );
  // 方案对象与台次上下文逐字节未变：判定是只读的。
  assert.equal(JSON.stringify(plan), before);
  assert.equal(JSON.stringify(CASE_CONTEXT), caseBefore);
  // 方案状态没被推进：仍是待确认。
  assert.equal(plan.status, 'pending_confirm');
});

/* ------------------------------------------------------------------ *
 * 4. 写回闸口：被拦下时**一次请求都不发**（真实本地 HTTP 排台替身）
 * ------------------------------------------------------------------ */

async function startScheduling(): Promise<{
  baseUrl: string;
  requests: { url: string; body: string }[];
  close: () => Promise<void>;
}> {
  const requests: { url: string; body: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ url: req.url ?? '', body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ receipt_code: 'RC-20261124-0099', accepted_at: '2026-11-24T10:00:00+08:00' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

test('闸口：条款拒判时排台系统一次请求都没收到', async () => {
  const scheduling = await startScheduling();
  try {
    const client = new WritebackClient({
      baseUrl: scheduling.baseUrl,
      token: 'scheduling-token-for-gate-test',
    });
    const raw = { ...PLAN, patient_name: '张三' };
    const outcome = await guardWriteback(client, {
      raw_payload: raw,
      plan: normalizePlanPayload(PLAN),
      case_context: { ...CASE_CONTEXT },
    });
    assert.equal(outcome.writable, false);
    assert.equal(outcome.sent, false);
    assert.equal(outcome.result, null);
    assert.equal(scheduling.requests.length, 0, '被条款拦下时不得发出任何出站请求');
    assert.match(outcome.evaluation.message, /本次不向排台系统发出请求/);
  } finally {
    await scheduling.close();
  }
});

test('闸口：条款全过时照常发出请求并拿回执（放行路径没被堵死）', async () => {
  const scheduling = await startScheduling();
  try {
    const client = new WritebackClient({
      baseUrl: scheduling.baseUrl,
      token: 'scheduling-token-for-gate-test',
    });
    const outcome = await guardWriteback(client, {
      raw_payload: PLAN,
      plan: normalizePlanPayload(PLAN),
      case_context: { ...CASE_CONTEXT },
    });
    assert.equal(outcome.writable, true);
    assert.equal(outcome.sent, true);
    assert.equal(scheduling.requests.length, 1);
    assert.equal(scheduling.requests[0]?.url, '/api/v1/surgery-plans');
    assert.equal(outcome.result?.receipt_code, 'RC-20261124-0099');
  } finally {
    await scheduling.close();
  }
});

test('闸口：R9 命中重复提交时不发请求，回放首次结果', async () => {
  const scheduling = await startScheduling();
  try {
    const client = new WritebackClient({
      baseUrl: scheduling.baseUrl,
      token: 'scheduling-token-for-gate-test',
    });
    const outcome = await guardWriteback(client, {
      raw_payload: PLAN,
      plan: normalizePlanPayload(PLAN),
      case_context: { ...CASE_CONTEXT },
      idempotency: {
        idempotency_key: 'plan/TK20261124001/1',
        completed: true,
        content_digest: 'digest-a',
        current_digest: 'digest-a',
        first_result: { receipt_code: 'RC-20261124-0001' },
      },
    });
    assert.equal(outcome.duplicate, true);
    assert.equal(outcome.sent, false);
    assert.equal(scheduling.requests.length, 0, '重复提交不得再发一次请求');
    assert.deepEqual(outcome.replayed_result, { receipt_code: 'RC-20261124-0001' });
  } finally {
    await scheduling.close();
  }
});

/* ------------------------------------------------------------------ *
 * R3 双路径（裁定 D-01）：确认瞬间登录工号也要与台次术者一致
 * ------------------------------------------------------------------ */

test('R3 双路径：确认瞬间登录工号不是台次术者 → 拒判', () => {
  const evaluation = evaluateWritebackRules({
    raw_payload: PLAN,
    plan: normalizePlanPayload(PLAN),
    case_context: { ...CASE_CONTEXT, surgeon_code_at_confirm: 'S1009' },
  });
  const r3 = evaluation.findings.find((item) => item.rule_id === 'R3');
  assert.ok(r3);
  assert.equal(r3.verdict, 'rejected');
  assert.equal(r3.error_code, 'RULE_R3_NOT_SURGEON');
  assert.match(r3.detail, /确认瞬间的登录工号/);
  assert.equal(evaluation.writable, false);
});

test('R3 双路径：确认瞬间登录工号与术者一致 → 通过', () => {
  const evaluation = evaluateWritebackRules({
    raw_payload: PLAN,
    plan: normalizePlanPayload(PLAN),
    case_context: { ...CASE_CONTEXT, surgeon_code_at_confirm: CASE_CONTEXT.surgeon_code ?? 'S1001' },
  });
  const r3 = evaluation.findings.find((item) => item.rule_id === 'R3');
  assert.ok(r3);
  assert.equal(r3.verdict, 'satisfied');
});
