/**
 * 死信与人工重放的单测。
 *
 * 测的是**现场会出事的地方**，不是 happy path：
 *   1. 排台侧一直 5xx → 退避用尽进死信，条目一条不丢（死信视图按台次可查）；
 *   2. 人工重放成功 → 拿到真回执才挂回台次（幂等键不变，不产生第二份方案）；
 *   3. 重放被条款复检拦下（R1 / R3 / R5 / R7）→ **不发出任何请求**，条目仍在死信里；
 *   4. 重放留痕 → 谁重放、何时、原错误码、新结果，一行审计说得清；
 *   5. 重放仍失败 → 这一版继续留在死信里，条目一条不丢。
 *
 * 全部用**真实本地 HTTP 排台替身**（不是 mock fetch）：请求头、请求体、
 * 响应码都是真的过一遍网络栈，断言才有意义。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { WritebackClient } from './client.ts';
import { WritebackQueue } from './queue.ts';
import {
  WritebackReplayService,
  buildDeadLetterView,
  precheckReplayRules,
} from './replay.ts';
import type { ReplayCaseContext } from './replay.ts';
import { WritebackQueueStore } from '../store/writebackQueue.ts';
import { PlanStateStore } from '../store/planStates.ts';
import { AuditStore } from '../store/audit.ts';
import { PLAN_ACTOR_ROLES, PLAN_TRANSITION_TRIGGERS } from '../domain/planState.ts';
import { normalizePlanPayload } from './fieldAliases.ts';

const TOKEN = 'replay-token-do-not-log';
const BASE_TIME = Date.parse('2026-11-24T09:00:00.000Z');

interface RecordedRequest {
  url: string;
  method: string;
  idempotencyKey: string | undefined;
  authorization: string | undefined;
  body: string;
}

type Responder = (
  res: Parameters<Parameters<typeof createServer>[0]>[1],
  index: number,
) => void;

/** 起一个本地排台替身：真实 HTTP，按 responder 队列逐次应答。 */
async function startScheduling(responders: Responder[]): Promise<{
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const index = requests.length;
      requests.push({
        url: req.url ?? '',
        method: req.method ?? '',
        idempotencyKey: req.headers['idempotency-key'] as string | undefined,
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      const responder = responders[Math.min(index, responders.length - 1)];
      responder(res, index);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function reply(status: number, payload: unknown): Responder {
  return (res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
}

/**
 * 前 N 次失败（默认 503，排台服务维护中），之后成功（201 带回执码）。
 *
 * 死信演练要用它：退避三次用尽共发出 4 次请求，第 5 次（人工重放）才成功。
 */
function failThenSucceed(failCount: number, receiptCode: string): Responder {
  return (res, index) => {
    if (index < failCount) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: '排台服务维护中' }));
      return;
    }
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ receipt_code: receiptCode, accepted_at: '2026-11-24T09:10:00+08:00' }));
  };
}

const PLAN = {
  case_id: 'TK20261124001',
  encounter_no: 'ZY20261124001',
  plan_version: 1,
  status: 'pending_confirm',
  confirmed_by: 'D0017',
  confirmed_at: '2026-11-24T09:00:00+08:00',
  entries: [
    {
      param_name: '病灶长径',
      value: 88,
      unit: 'mm',
      tool_name: 'length',
      study_instance_uid: '1.2.840.1',
      series_instance_uid: '1.2.840.2',
      sop_instance_uid: '1.2.840.3',
      frame_number: 12,
      granularity: 'instance',
      note: '',
    },
  ],
};

/** 台次上下文：R5 要的第二种身份标识 + R3 要的术者。 */
const CASE_CONTEXT: Partial<ReplayCaseContext> = {
  patient_id: 'P0001',
  surgeon_code: 'D0017',
};

interface Harness {
  dir: string;
  dbPath: string;
  queueStore: WritebackQueueStore;
  planStore: PlanStateStore;
  auditStore: AuditStore;
  queue: WritebackQueue;
  replay: WritebackReplayService;
  requests: RecordedRequest[];
  clock: { ms: number };
  advance(ms: number): void;
  close(): Promise<void>;
}

async function setup(responders: Responder[]): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'preop-writeback-replay-'));
  const dbPath = join(dir, 'replay.db');
  const clock = { ms: BASE_TIME };
  const now = (): string => new Date(clock.ms).toISOString();

  const scheduling = await startScheduling(responders);
  const queueStore = new WritebackQueueStore({ path: dbPath, now });
  const planStore = new PlanStateStore({ path: dbPath, now });
  const auditStore = new AuditStore({ path: dbPath, now });
  const client = new WritebackClient({
    baseUrl: scheduling.baseUrl,
    token: TOKEN,
    trustedRoot: scheduling.baseUrl,
  });
  const queue = new WritebackQueue({ store: queueStore, client, planState: planStore, now });
  const replay = new WritebackReplayService({ store: queueStore, client, planState: planStore, now });

  return {
    dir,
    dbPath,
    queueStore,
    planStore,
    auditStore,
    queue,
    replay,
    requests: scheduling.requests,
    clock,
    advance(ms: number): void {
      clock.ms += ms;
    },
    close: async () => {
      queueStore.close();
      planStore.close();
      auditStore.close();
      await scheduling.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 登记方案并推到「待确认」（术者提交）。 */
function registerPendingPlan(harness: Harness, plan: typeof PLAN = PLAN): void {
  harness.planStore.ensurePlan(plan.case_id, plan.plan_version, { actor: plan.confirmed_by });
  harness.planStore.advancePlanState(plan.case_id, plan.plan_version, 'pending_confirm', {
    trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
    role: PLAN_ACTOR_ROLES.SURGEON,
    actor: plan.confirmed_by,
    case_id: plan.case_id,
    plan_version: plan.plan_version,
    note: '术者提交方案待确认',
  });
}

/** 把一版方案推到死信（退避三次用尽）。 */
async function pushToDeadLetter(harness: Harness, plan: typeof PLAN = PLAN): Promise<void> {
  registerPendingPlan(harness, plan);
  harness.queue.enqueue(plan);
  await harness.queue.processDue();
  harness.advance(1000);
  await harness.queue.processDue();
  harness.advance(4000);
  await harness.queue.processDue();
  harness.advance(16000);
  await harness.queue.processDue();
}

/* ------------------------------------------------------------------ *
 * 1. 超次进死信：条目一条不丢，死信视图按台次可查
 * ------------------------------------------------------------------ */

test('超次进死信：退避用尽后这一版留在死信里，条目一条不丢，死信视图按台次可查', async () => {
  const harness = await setup([reply(503, { message: '排台服务维护中' })]);
  try {
    await pushToDeadLetter(harness);

    // 队列里那一行是死信：重试 3 次、条目 1 条未丢。
    const dead = harness.queueStore.listByState('dead');
    assert.equal(dead.length, 1);
    assert.equal(dead[0].retry_count, 3);
    assert.equal(dead[0].attempt_count, 4);
    assert.equal(dead[0].entry_count, 1);
    assert.equal(dead[0].last_error_code, 'WRITEBACK_UPSTREAM');
    assert.ok(dead[0].dead_at, '进死信时间应当落库');

    // 死信视图：台次号 / 版本 / 最后错误码 / 重试次数 / 时间，一项不少。
    const view = harness.replay.listDeadLetters({ case_id: PLAN.case_id });
    assert.equal(view.length, 1);
    const entry = view[0];
    assert.equal(entry.case_id, 'TK20261124001');
    assert.equal(entry.plan_version, 1);
    assert.equal(entry.idempotency_key, 'plan/TK20261124001/1');
    assert.equal(entry.last_error_code, 'WRITEBACK_UPSTREAM');
    assert.equal(entry.last_http_status, 503);
    assert.equal(entry.retry_count, 3);
    assert.equal(entry.max_retries, 3);
    assert.equal(entry.entry_count, 1);
    assert.equal(entry.dead_at, dead[0].dead_at);
    assert.match(entry.entries_disposition, /一条不丢|原样保留/);
    assert.match(entry.action, /replay-writeback/);

    // 按台次可查：换一个台次查不到。
    assert.equal(harness.replay.listDeadLetters({ case_id: 'TK99999999999' }).length, 0);

    // 方案状态落在「写回失败」（不假装已挂回台次）。
    assert.equal(harness.planStore.getPlanState(PLAN.case_id, PLAN.plan_version)?.status, 'write_failed');
  } finally {
    await harness.close();
  }
});

test('死信视图排序：最新进死信的排前面，同一时刻按台次与版本排', () => {
  const base = {
    queue_id: 'plan/A/1',
    idempotency_key: 'plan/A/1',
    case_id: 'A',
    plan_version: 1,
    queue_state: 'dead' as const,
    attempt_count: 4,
    retry_count: 3,
    max_retries: 3,
    next_attempt_at: null,
    last_error_code: 'WRITEBACK_UPSTREAM',
    last_http_status: 503,
    last_receipt_code: null,
    payload_json: '{}',
    entry_count: 1,
    confirmed_by: 'D0017',
    confirmed_at: '2026-11-24T09:00:00+08:00',
    enqueued_at: '2026-11-24T09:00:00+08:00',
    updated_at: '2026-11-24T09:00:00+08:00',
    last_attempt_at: null,
    succeeded_at: null,
    dead_at: '2026-11-24T09:00:00+08:00',
    dead_reason: '退避用尽',
    plan_state_error: null,
  };
  const view = buildDeadLetterView([
    { ...base, queue_id: 'plan/A/2', idempotency_key: 'plan/A/2', plan_version: 2, dead_at: '2026-11-24T09:00:00+08:00' },
    { ...base, queue_id: 'plan/B/1', idempotency_key: 'plan/B/1', case_id: 'B', dead_at: '2026-11-24T10:00:00+08:00' },
    { ...base, queue_id: 'plan/C/1', idempotency_key: 'plan/C/1', case_id: 'C', dead_at: '2026-11-24T08:00:00+08:00' },
  ]);
  assert.deepEqual(
    view.map((item) => `${item.case_id}/${item.plan_version}`),
    ['B/1', 'A/2', 'C/1'],
  );
});

/* ------------------------------------------------------------------ *
 * 2. 人工重放成功：拿到真回执才挂回台次
 * ------------------------------------------------------------------ */

test('人工重放成功：拿到真回执才挂回台次，幂等键不变、不产生第二份方案', async () => {
  const harness = await setup([failThenSucceed(4, 'RC-20261124-0201')]);
  try {
    await pushToDeadLetter(harness);
    assert.equal(harness.requests.length, 4, '进死信前已投 4 次');

    const outcome = await harness.replay.replayCase(PLAN.case_id, {
      actor: 'D0099',
      case_context: CASE_CONTEXT,
    });

    assert.equal(outcome.results.length, 1);
    const result = outcome.results[0];
    assert.equal(result.outcome, 'succeeded');
    assert.equal(result.written_back, true);
    assert.equal(result.receipt_code, 'RC-20261124-0201');
    assert.equal(result.http_status, 201);
    assert.equal(result.queue_state, 'succeeded');
    assert.equal(result.plan_status, 'written_back');
    assert.equal(result.previous_error_code, 'WRITEBACK_UPSTREAM');
    assert.equal(result.precheck.passed, true);
    assert.equal(result.precheck.findings.length, 4);

    // 重放请求带同一把幂等键，请求体与此前逐字相同。
    assert.equal(harness.requests.length, 5);
    const replayRequest = harness.requests[4];
    assert.equal(replayRequest.url, '/api/v1/surgery-plans');
    assert.equal(replayRequest.method, 'POST');
    assert.equal(replayRequest.idempotencyKey, 'plan/TK20261124001/1');
    assert.equal(replayRequest.authorization, `Bearer ${TOKEN}`);
    assert.equal(replayRequest.body, harness.requests[0].body);

    // 方案状态：写回失败 → 待确认 → 已写回。
    const history = harness.planStore.listPlanStateHistory({
      case_id: PLAN.case_id,
      plan_version: PLAN.plan_version,
    });
    assert.deepEqual(
      history.map((entry) => entry.to_status),
      ['pending_confirm', 'write_failed', 'pending_confirm', 'written_back'],
    );

    // 队列里仍然只有一行（同键不新建第二行）。
    assert.equal(harness.queueStore.countAll(), 1);
    assert.equal(harness.queueStore.listByState('dead').length, 0);
    assert.equal(harness.queueStore.listByState('succeeded').length, 1);
  } finally {
    await harness.close();
  }
});

/* ------------------------------------------------------------------ *
 * 3. 重放被条款复检拦下：不发出任何请求
 * ------------------------------------------------------------------ */

test('重放被 R1 拦下：条目没有绑定序列或实例，本次不发出请求，条目仍在死信里', async () => {
  const harness = await setup([reply(503, { message: '排台服务维护中' })]);
  try {
    const planWithUnboundEntry = {
      ...PLAN,
      entries: [
        {
          param_name: '病灶长径',
          value: 88,
          unit: 'mm',
          tool_name: 'length',
          study_instance_uid: null,
          series_instance_uid: null,
          sop_instance_uid: null,
          frame_number: null,
          granularity: 'unbound',
          note: '缺绑定键',
        },
      ],
    };
    await pushToDeadLetter(harness, planWithUnboundEntry);
    const before = harness.requests.length;

    const outcome = await harness.replay.replayCase(PLAN.case_id, {
      actor: 'D0099',
      case_context: CASE_CONTEXT,
    });
    const result = outcome.results[0];
    assert.equal(result.outcome, 'rejected');
    assert.equal(result.written_back, false);
    assert.equal(result.precheck.passed, false);
    const r1 = result.precheck.findings.find((finding) => finding.rule_id === 'R1');
    assert.equal(r1?.verdict, 'rejected');
    assert.match(r1?.detail ?? '', /序列标识|实例标识/);
    assert.match(result.precheck.missing.join('；'), /R1/);

    // 没有向排台系统发出任何请求；队列行仍在死信里，条目一条不丢。
    assert.equal(harness.requests.length, before);
    assert.equal(harness.queueStore.listByState('dead').length, 1);
    assert.equal(harness.queueStore.listByState('dead')[0].entry_count, 1);
    // 方案状态没有被推进。
    assert.equal(harness.planStore.getPlanState(PLAN.case_id, PLAN.plan_version)?.status, 'write_failed');
  } finally {
    await harness.close();
  }
});

test('重放被 R3 拦下：确认人不是本台次术者', async () => {
  const harness = await setup([reply(503, { message: '排台服务维护中' })]);
  try {
    await pushToDeadLetter(harness);
    const before = harness.requests.length;

    const outcome = await harness.replay.replayCase(PLAN.case_id, {
      actor: 'D0099',
      case_context: { ...CASE_CONTEXT, surgeon_code: 'D0321' },
    });
    const result = outcome.results[0];
    assert.equal(result.outcome, 'rejected');
    const r3 = result.precheck.findings.find((finding) => finding.rule_id === 'R3');
    assert.equal(r3?.verdict, 'rejected');
    assert.match(r3?.detail ?? '', /不是同一人/);
    assert.equal(harness.requests.length, before);
  } finally {
    await harness.close();
  }
});

test('重放被 R5 拦下：取不到第二种身份标识（患者标识）', async () => {
  const harness = await setup([reply(503, { message: '排台服务维护中' })]);
  try {
    await pushToDeadLetter(harness);
    const before = harness.requests.length;

    const outcome = await harness.replay.replayCase(PLAN.case_id, {
      actor: 'D0099',
      case_context: { surgeon_code: 'D0017' },
    });
    const result = outcome.results[0];
    assert.equal(result.outcome, 'rejected');
    const r5 = result.precheck.findings.find((finding) => finding.rule_id === 'R5');
    assert.equal(r5?.verdict, 'rejected');
    assert.match(r5?.detail ?? '', /第二种身份标识/);
    assert.equal(harness.requests.length, before);
  } finally {
    await harness.close();
  }
});

test('重放被 R7 拦下：写回体里夹带患者可识别明细字段', () => {
  // 队列里存的载荷是入队时归一过的（结构上已是白名单）；复检仍按**原始字段名**复核一遍，
  // 因为重放入口可能被别处调用——认不出的字段在这里就要被 R7 拦下，而不是当成「认不出就丢」。
  const raw = {
    ...PLAN,
    patient_name: '张三',
  };
  const plan = normalizePlanPayload(PLAN);
  const precheck = precheckReplayRules({
    raw_payload: raw,
    plan,
    case_context: { case_id: PLAN.case_id, patient_id: 'P0001', surgeon_code: 'D0017' },
    recorded_surgeon: 'D0017',
  });
  assert.equal(precheck.passed, false);
  const r7 = precheck.findings.find((finding) => finding.rule_id === 'R7');
  assert.equal(r7?.verdict, 'rejected');
  assert.match(r7?.detail ?? '', /患者可识别明细|白名单/);
  // 其余三条仍然逐条给出结论（一条不少）。
  assert.equal(precheck.findings.length, 4);
  assert.deepEqual(
    precheck.findings.map((finding) => finding.rule_id),
    ['R1', 'R3', 'R5', 'R7'],
  );
});

test('复检四条逐条给出结论与依据指针：全过时写明「可重放」', () => {
  const plan = normalizePlanPayload(PLAN);
  const precheck = precheckReplayRules({
    raw_payload: PLAN as unknown as Record<string, unknown>,
    plan,
    case_context: { case_id: PLAN.case_id, patient_id: 'P0001', surgeon_code: 'D0017' },
    recorded_surgeon: 'D0017',
  });
  assert.equal(precheck.passed, true);
  assert.equal(precheck.missing.length, 0);
  assert.match(precheck.message, /四条复检全过/);
  for (const finding of precheck.findings) {
    assert.equal(finding.verdict, 'satisfied');
    assert.ok(finding.basis.length > 0, `${finding.rule_id} 应当带依据指针`);
    assert.match(finding.basis[0].pointer, /国卫医发〔2018〕8号|工程不变量/);
  }
});

/* ------------------------------------------------------------------ *
 * 4. 重放留痕：谁重放、何时、原错误码、新结果
 * ------------------------------------------------------------------ */

test('重放审计：谁重放、何时、原错误码、新结果，一行说得清', async () => {
  const harness = await setup([failThenSucceed(4, 'RC-20261124-0202')]);
  try {
    await pushToDeadLetter(harness);
    await harness.replay.replayCase(PLAN.case_id, {
      actor: 'D0099',
      case_context: CASE_CONTEXT,
    });

    const replays = harness.auditStore.list({ case_id: PLAN.case_id, event: 'writeback_replayed' });
    assert.equal(replays.length, 1, '一次重放落一行审计');
    const audit = replays[0];
    assert.equal(audit.action, 'replay');
    assert.equal(audit.actor, 'D0099');
    assert.equal(audit.actor_role, 'scheduler');
    assert.equal(audit.idempotency_key, 'plan/TK20261124001/1');
    assert.equal(audit.receipt_code, 'RC-20261124-0202');
    assert.equal(audit.receipt_status, 201);
    assert.match(audit.note ?? '', /人工重放/);
    assert.match(audit.note ?? '', /原错误码 WRITEBACK_UPSTREAM/);
    assert.match(audit.note ?? '', /新结果 已挂回台次/);
    // 依据指针（R1 / R3 / R5 / R7）随审计行落库，内审能顺着指针回到条款原文。
    assert.deepEqual(
      [...new Set(audit.basis_refs.map((ref) => ref.rule_id))].sort(),
      ['R1', 'R3', 'R5', 'R7'],
    );
  } finally {
    await harness.close();
  }
});

test('重放被拒也要留痕：内审看得见「有人试过、被拦下了、为什么」', async () => {
  const harness = await setup([reply(503, { message: '排台服务维护中' })]);
  try {
    await pushToDeadLetter(harness);
    await harness.replay.replayCase(PLAN.case_id, {
      actor: 'D0099',
      case_context: { surgeon_code: 'D0017' },
    });

    const replays = harness.auditStore.list({ case_id: PLAN.case_id, event: 'writeback_replayed' });
    assert.equal(replays.length, 1);
    assert.match(replays[0].note ?? '', /人工重放被拒/);
    assert.match(replays[0].note ?? '', /R5/);
    assert.equal(replays[0].receipt_code, null);
  } finally {
    await harness.close();
  }
});

/* ------------------------------------------------------------------ *
 * 5. 重放仍失败：这一版继续留在死信里
 * ------------------------------------------------------------------ */

test('重放仍未成功：这一版继续留在死信里，条目一条不丢，方案不假装已写回', async () => {
  const harness = await setup([reply(503, { message: '排台服务维护中' })]);
  try {
    await pushToDeadLetter(harness);

    const outcome = await harness.replay.replayCase(PLAN.case_id, {
      actor: 'D0099',
      case_context: CASE_CONTEXT,
    });
    const result = outcome.results[0];
    assert.equal(result.outcome, 'failed');
    assert.equal(result.written_back, false);
    assert.equal(result.error_code, 'WRITEBACK_UPSTREAM');
    assert.equal(result.queue_state, 'dead');
    assert.equal(result.previous_error_code, 'WRITEBACK_UPSTREAM');

    // 队列里仍是那一行，条目一条没丢；方案状态没有被推进成「已写回」。
    assert.equal(harness.queueStore.countAll(), 1);
    assert.equal(harness.queueStore.listByState('dead')[0].entry_count, 1);
    assert.equal(harness.planStore.getPlanState(PLAN.case_id, PLAN.plan_version)?.status, 'write_failed');
  } finally {
    await harness.close();
  }
});

test('重放入口的闸口：缺台次号 / 缺操作人 / 没有死信条目，都当場拒', async () => {
  const harness = await setup([reply(503, { message: '排台服务维护中' })]);
  try {
    await assert.rejects(
      () => harness.replay.replayCase('', { actor: 'D0099', case_context: CASE_CONTEXT }),
      /REPLAY_CASE_ID_MISSING|台次号/,
    );
    await assert.rejects(
      () => harness.replay.replayCase(PLAN.case_id, { actor: '', case_context: CASE_CONTEXT }),
      /REPLAY_ACTOR_MISSING|操作人/,
    );
    await assert.rejects(
      () => harness.replay.replayCase(PLAN.case_id, { actor: 'D0099', case_context: CASE_CONTEXT }),
      /REPLAY_ITEM_NOT_FOUND|找不到可重放的死信条目/,
    );
  } finally {
    await harness.close();
  }
});
