/**
 * 写回重投队列的单测。
 *
 * 测的是**现场会真出事的四条路径**，不是 happy path：
 *   1. 排台侧 5xx 连着来 —— 退避 1s / 4s / 16s，三次退避后进死信；
 *   2. 网络中断 —— 请求根本没送到，退避口径与 5xx 一致；
 *   3. 第一次失败、第二次成功 —— 重投拿到真回执，方案挂回台次；
 *   4. 队列状态迁移 —— 每一次迁移都落审计，非法迁移当场拒。
 *
 * 全部用**真实本地 HTTP 排台替身**（不是 mock fetch）：请求头、请求体、
 * 响应码都是真的过一遍网络栈，断言才有意义。
 *
 * 库用临时文件而不是内存库：`:memory:` 每个连接一份库，
 * 队列 store 与方案状态 store 会对不上（与 `store/planIdempotency.test.ts` 同理）。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { WritebackClient } from './client.ts';
import {
  WRITEBACK_QUEUE_TRANSITIONS,
  WritebackQueue,
  WritebackQueueError,
  findQueueTransition,
} from './queue.ts';
import { WritebackQueueStore } from '../store/writebackQueue.ts';
import { PlanStateStore } from '../store/planStates.ts';
import { AuditStore } from '../store/audit.ts';
import { PLAN_ACTOR_ROLES, PLAN_TRANSITION_TRIGGERS } from '../domain/planState.ts';
import type { PlanStatus } from '../domain/planState.ts';
import { backoffDelayMs, resolveWritebackQueueConfig } from '../config.ts';

const TOKEN = 'queue-token-do-not-log';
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

/** 固定应答（状态码 + JSON 体）。 */
function reply(status: number, payload: unknown): Responder {
  return (res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
}

/** 网络中断：连接直接掐断（排台侧服务重启 / 中间设备断链）。 */
const breakConnection: Responder = (res) => {
  res.socket?.destroy();
};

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

interface Harness {
  dir: string;
  dbPath: string;
  queueStore: WritebackQueueStore;
  planStore: PlanStateStore;
  auditStore: AuditStore;
  queue: WritebackQueue;
  requests: RecordedRequest[];
  /** 当前时刻（毫秒）。 */
  clock: { ms: number };
  /** 推进时钟。 */
  advance(ms: number): void;
  /** 当前时刻（ISO）。 */
  now(): string;
  close(): Promise<void>;
}

async function setup(responders: Responder[]): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'preop-writeback-queue-'));
  const dbPath = join(dir, 'queue.db');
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

  return {
    dir,
    dbPath,
    queueStore,
    planStore,
    auditStore,
    queue,
    requests: scheduling.requests,
    clock,
    advance(ms: number): void {
      clock.ms += ms;
    },
    now,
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

function planStatus(harness: Harness, caseId = PLAN.case_id, version = PLAN.plan_version): PlanStatus | null {
  return harness.planStore.getPlanState(caseId, version)?.status ?? null;
}

/* ------------------------------------------------------------------ *
 * 1. 5xx：三次退避后进终态（死信）
 * ------------------------------------------------------------------ */

test('5xx 连着来：退避 1s / 4s / 16s 各排一次，三次退避后进死信，方案落「写回失败」', async () => {
  const harness = await setup([reply(503, { message: '排台服务维护中' })]);
  try {
    registerPendingPlan(harness);
    harness.queue.enqueue(PLAN);

    // 第 1 次投递：503 → 排 1 秒退避。
    let run = await harness.queue.processDue();
    assert.equal(run.claimed, 1);
    let delivery = run.deliveries[0];
    assert.equal(delivery.receipt_class, 'upstream_error');
    assert.equal(delivery.error_code, 'WRITEBACK_UPSTREAM');
    assert.equal(delivery.queue_state, 'pending');
    assert.equal(delivery.retry_count, 1);
    assert.equal(delivery.backoff_ms, 1000);
    assert.equal(delivery.next_attempt_at, new Date(BASE_TIME + 1000).toISOString());
    assert.equal(delivery.written_back, false);
    // 还没超次，方案状态不推进（仍在待确认）。
    assert.equal(planStatus(harness), 'pending_confirm');

    // 退避未到，不得重投。
    assert.equal(harness.queue.listDue().length, 0);
    harness.advance(999);
    assert.equal(harness.queue.listDue().length, 0);
    harness.advance(1);
    assert.equal(harness.queue.listDue().length, 1);

    // 第 2 次投递：503 → 排 4 秒退避。
    run = await harness.queue.processDue();
    delivery = run.deliveries[0];
    assert.equal(delivery.retry_count, 2);
    assert.equal(delivery.backoff_ms, 4000);
    assert.equal(delivery.next_attempt_at, new Date(BASE_TIME + 1000 + 4000).toISOString());

    // 第 3 次投递：503 → 排 16 秒退避。
    harness.advance(4000);
    run = await harness.queue.processDue();
    delivery = run.deliveries[0];
    assert.equal(delivery.retry_count, 3);
    assert.equal(delivery.backoff_ms, 16000);
    assert.equal(delivery.next_attempt_at, new Date(BASE_TIME + 1000 + 4000 + 16000).toISOString());
    assert.equal(delivery.queue_state, 'pending');

    // 第 4 次投递：503 → 退避用尽，进死信。
    harness.advance(16000);
    run = await harness.queue.processDue();
    delivery = run.deliveries[0];
    assert.equal(delivery.queue_state, 'dead');
    assert.equal(delivery.retry_count, 3);
    assert.equal(delivery.next_attempt_at, null);
    assert.equal(delivery.written_back, false);
    assert.equal(delivery.backoff_ms, null);
    // 终态回写方案状态：超次 → write_failed。
    assert.equal(planStatus(harness), 'write_failed');

    // 合计 4 次投递，全部带同一把幂等键，请求体逐字相同（不产生第二份方案）。
    assert.equal(harness.requests.length, 4);
    for (const request of harness.requests) {
      assert.equal(request.url, '/api/v1/surgery-plans');
      assert.equal(request.method, 'POST');
      assert.equal(request.idempotencyKey, 'plan/TK20261124001/1');
      assert.equal(request.authorization, `Bearer ${TOKEN}`);
    }
    const bodies = new Set(harness.requests.map((request) => request.body));
    assert.equal(bodies.size, 1);

    // 队列里只有一行（同键不新建第二行）。
    assert.equal(harness.queueStore.countAll(), 1);
    const dead = harness.queueStore.listByState('dead');
    assert.equal(dead.length, 1);
    assert.match(dead[0].dead_reason ?? '', /重试 3 次仍未拿到真回执/);
  } finally {
    await harness.close();
  }
});

/* ------------------------------------------------------------------ *
 * 2. 网络中断
 * ------------------------------------------------------------------ */

test('网络中断：请求没送到，按同一套退避口径重排，条目一条不丢', async () => {
  const harness = await setup([breakConnection]);
  try {
    registerPendingPlan(harness);
    harness.queue.enqueue(PLAN);

    const run = await harness.queue.processDue();
    const delivery = run.deliveries[0];
    assert.equal(delivery.receipt_class, 'network_interrupted');
    assert.equal(delivery.error_code, 'WRITEBACK_NETWORK');
    assert.equal(delivery.http_status, 0);
    assert.equal(delivery.queue_state, 'pending');
    assert.equal(delivery.retry_count, 1);
    assert.equal(delivery.backoff_ms, 1000);
    assert.equal(delivery.written_back, false);
    // 方案条目保留在队列里，没有被丢掉。
    assert.equal(harness.queueStore.countAll(), 1);
    assert.equal(planStatus(harness), 'pending_confirm');
  } finally {
    await harness.close();
  }
});

/* ------------------------------------------------------------------ *
 * 3. 重投后成功
 * ------------------------------------------------------------------ */

test('重投后成功：第一次 5xx、第二次 201，拿到真回执后方案挂回台次', async () => {
  const harness = await setup([
    reply(503, { message: '排台服务维护中' }),
    reply(201, { receipt_code: 'RC-20261124-0099', accepted_at: '2026-11-24T09:00:05+08:00' }),
  ]);
  try {
    registerPendingPlan(harness);
    harness.queue.enqueue(PLAN);

    let run = await harness.queue.processDue();
    assert.equal(run.deliveries[0].queue_state, 'pending');
    assert.equal(run.deliveries[0].retry_count, 1);

    harness.advance(1000);
    run = await harness.queue.processDue();
    const delivery = run.deliveries[0];
    assert.equal(delivery.queue_state, 'succeeded');
    assert.equal(delivery.written_back, true);
    assert.equal(delivery.receipt_class, 'accepted');
    assert.equal(delivery.receipt_code, 'RC-20261124-0099');
    assert.equal(delivery.http_status, 201);
    assert.equal(delivery.retry_count, 1);
    assert.equal(delivery.next_attempt_at, null);
    // 终态回写方案状态：succeeded → written_back。
    assert.equal(planStatus(harness), 'written_back');

    // 两次投递带同一把幂等键。
    assert.equal(harness.requests.length, 2);
    assert.deepEqual(
      harness.requests.map((request) => request.idempotencyKey),
      ['plan/TK20261124001/1', 'plan/TK20261124001/1'],
    );
  } finally {
    await harness.close();
  }
});

/* ------------------------------------------------------------------ *
 * 4. 队列状态迁移
 * ------------------------------------------------------------------ */

test('队列状态迁移：pending → retrying → pending → retrying → succeeded，每次迁移落审计', async () => {
  const harness = await setup([
    reply(503, { message: '排台服务维护中' }),
    reply(201, { receipt_code: 'RC-20261124-0100' }),
  ]);
  try {
    registerPendingPlan(harness);
    harness.queue.enqueue(PLAN);

    const states: string[] = [];
    let run = await harness.queue.processDue();
    states.push(run.deliveries[0].queue_state);
    harness.advance(1000);
    run = await harness.queue.processDue();
    states.push(run.deliveries[0].queue_state);

    assert.deepEqual(states, ['pending', 'succeeded']);

    // 审计行：入队 1 行、已发出请求 2 行、退避待重投 1 行、队列投递成功 1 行。
    const events = harness.auditStore
      .list({ case_id: PLAN.case_id })
      .map((entry) => entry.event);
    assert.equal(events.filter((event) => event === 'writeback_queued').length, 1);
    assert.equal(events.filter((event) => event === 'writeback_attempted').length, 2);
    assert.equal(events.filter((event) => event === 'writeback_retrying').length, 1);
    assert.equal(events.filter((event) => event === 'writeback_queue_succeeded').length, 1);
    // 方案推进到「已写回」由方案状态 store 落一行，不与队列行重复。
    assert.equal(events.filter((event) => event === 'writeback_succeeded').length, 1);

    // 迁移表：合法迁移写死，非法迁移查不到。
    assert.ok(findQueueTransition('pending', 'retrying'));
    assert.ok(findQueueTransition('retrying', 'succeeded'));
    assert.ok(findQueueTransition('retrying', 'pending'));
    assert.ok(findQueueTransition('retrying', 'dead'));
    assert.equal(findQueueTransition('succeeded', 'pending'), undefined);
    // 死信仍是终态：自动重投不复活它；只有人工重放通道能接手（dead → retrying）。
    assert.equal(findQueueTransition('dead', 'retrying')?.trigger, 'queue_replayed');
    assert.equal(findQueueTransition('dead', 'pending'), undefined);
    assert.equal(findQueueTransition('dead', 'succeeded'), undefined);
    assert.equal(findQueueTransition('pending', 'succeeded')?.trigger, 'queue_already_written_back');
    // 表里每条迁移的 from 都是已知状态。
    for (const transition of WRITEBACK_QUEUE_TRANSITIONS) {
      assert.ok(['pending', 'retrying', 'succeeded', 'dead'].includes(transition.from));
      assert.ok(['pending', 'retrying', 'succeeded', 'dead'].includes(transition.to));
    }
  } finally {
    await harness.close();
  }
});

/* ------------------------------------------------------------------ *
 * 5. 入队：幂等与闸口
 * ------------------------------------------------------------------ */

test('入队幂等：同一版方案重复入队命中同一行，不新建第二份', async () => {
  const harness = await setup([reply(201, { receipt_code: 'RC-20261124-0101' })]);
  try {
    registerPendingPlan(harness);
    const first = harness.queue.enqueue(PLAN);
    const second = harness.queue.enqueue(PLAN);
    assert.equal(first.first_enqueue, true);
    assert.equal(second.first_enqueue, false);
    assert.equal(first.idempotency_key, 'plan/TK20261124001/1');
    assert.equal(second.idempotency_key, 'plan/TK20261124001/1');
    assert.equal(harness.queueStore.countAll(), 1);
    // 重复入队不重复写审计（一次入队一行）。
    const queued = harness.auditStore
      .list({ case_id: PLAN.case_id })
      .filter((entry) => entry.event === 'writeback_queued');
    assert.equal(queued.length, 1);
  } finally {
    await harness.close();
  }
});

test('入队闸口：未确认、状态不对、版本未登记，都不入队', async () => {
  const harness = await setup([reply(201, { receipt_code: 'RC-20261124-0102' })]);
  try {
    // 未确认。
    assert.throws(
      () => harness.queue.enqueue({ ...PLAN, confirmed_by: '' }),
      (error: unknown) =>
        error instanceof WritebackQueueError && error.code === 'WRITEBACK_QUEUE_PLAN_NOT_CONFIRMED',
    );

    // 版本未登记。
    assert.throws(
      () => harness.queue.enqueue({ ...PLAN, plan_version: 9 }),
      (error: unknown) =>
        error instanceof WritebackQueueError && error.code === 'WRITEBACK_QUEUE_PLAN_STATE_INVALID',
    );

    // 已登记但还在草稿。
    harness.planStore.ensurePlan(PLAN.case_id, PLAN.plan_version, { actor: 'D0017' });
    assert.throws(
      () => harness.queue.enqueue(PLAN),
      (error: unknown) =>
        error instanceof WritebackQueueError && error.code === 'WRITEBACK_QUEUE_PLAN_STATE_INVALID',
    );

    assert.equal(harness.queueStore.countAll(), 0);
  } finally {
    await harness.close();
  }
});

/* ------------------------------------------------------------------ *
 * 6. 不可重试的失败：直接进死信，不消耗退避次数
 * ------------------------------------------------------------------ */
test('写回失败的一版可以再入队：队列重投时先退回「待确认」再送', async () => {
  const harness = await setup([
    reply(503, { message: '排台服务维护中' }),
    reply(201, { receipt_code: 'RC-20261124-0111' }),
  ]);
  try {
    registerPendingPlan(harness);
    harness.queue.enqueue(PLAN);

    // 第 1 次：503 → 退避。
    await harness.queue.processDue();
    assert.equal(planStatus(harness), 'pending_confirm');

    // 把方案推到「写回失败」（模拟上一次投递彻底失败）。
    harness.planStore.advancePlanState(PLAN.case_id, PLAN.plan_version, 'write_failed', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_FAILED,
      role: PLAN_ACTOR_ROLES.SYSTEM,
      actor: 'writeback-queue',
      case_id: PLAN.case_id,
      plan_version: PLAN.plan_version,
      receipt: { receipt_code: 'ERR-SCHED-503', http_status: 503, received_at: harness.now() },
      note: '模拟上一次写回失败',
    });
    assert.equal(planStatus(harness), 'write_failed');

    // 「写回失败」的方案允许再入队（不新建行）。
    const requeued = harness.queue.enqueue(PLAN);
    assert.equal(requeued.first_enqueue, false);
    assert.equal(harness.queueStore.countAll(), 1);

    // 退避到期后重投：先退回「待确认」，拿到回执再落「已写回」。
    harness.advance(1000);
    const run = await harness.queue.processDue();
    assert.equal(run.deliveries[0].queue_state, 'succeeded');
    assert.equal(planStatus(harness), 'written_back');

    // 方案状态历史里能看到「写回失败 → 待确认 → 已写回」这条链。
    const history = harness.planStore.listPlanStateHistory({
      case_id: PLAN.case_id,
      plan_version: PLAN.plan_version,
    });
    assert.deepEqual(
      history.map((entry) => entry.to_status),
      ['pending_confirm', 'write_failed', 'pending_confirm', 'written_back'],
    );
  } finally {
    await harness.close();
  }
});

test('已在死信里的那一版不再自动复活：入队被拒，指向人工重放通道', async () => {
  const harness = await setup([reply(503, { message: '排台服务维护中' })]);
  try {
    registerPendingPlan(harness);
    harness.queue.enqueue(PLAN);
    await harness.queue.processDue();

    // 三次退避用尽 → 进死信。
    harness.advance(1000);
    await harness.queue.processDue();
    harness.advance(4000);
    await harness.queue.processDue();
    harness.advance(16000);
    const run = await harness.queue.processDue();
    assert.equal(run.deliveries[0].queue_state, 'dead');
    assert.equal(planStatus(harness), 'write_failed');

    // 再入队被拒：自动重投的次数已用完，不在这里悄悄复活。
    assert.throws(
      () => harness.queue.enqueue(PLAN),
      (error: unknown) =>
        error instanceof WritebackQueueError && error.code === 'WRITEBACK_QUEUE_ITEM_DEAD',
    );
    // 队列里仍是那一行，条目一条没丢。
    assert.equal(harness.queueStore.countAll(), 1);
    assert.equal(harness.queueStore.listByState('dead').length, 1);
  } finally {
    await harness.close();
  }
});

test('4xx 逐字段驳回：不可重试，直接进死信，方案落「写回失败」，不消耗退避次数', async () => {
  const harness = await setup([
    reply(422, { errors: [{ field: 'entries[0].frame_number', reason: '层号超出序列声明的切片数' }] }),
  ]);
  try {
    registerPendingPlan(harness);
    harness.queue.enqueue(PLAN);

    const run = await harness.queue.processDue();
    const delivery = run.deliveries[0];
    assert.equal(delivery.receipt_class, 'rejected');
    assert.equal(delivery.error_code, 'WRITEBACK_REJECTED');
    assert.equal(delivery.queue_state, 'dead');
    assert.equal(delivery.retry_count, 0);
    assert.equal(delivery.written_back, false);
    assert.equal(planStatus(harness), 'write_failed');

    // 只投了 1 次（4xx 重投多少次都一样）。
    assert.equal(harness.requests.length, 1);
    const dead = harness.queueStore.listByState('dead');
    assert.equal(dead.length, 1);
    assert.match(dead[0].dead_reason ?? '', /逐字段驳回/);
  } finally {
    await harness.close();
  }
});

/* ------------------------------------------------------------------ *
 * 7. 退避口径与配置
 * ------------------------------------------------------------------ */

test('退避口径：第 1 次 1 秒、第 2 次 4 秒、第 3 次 16 秒；超出上限返回 null', () => {
  const config = { base_delay_ms: 1000, factor: 4, max_retries: 3 };
  assert.equal(backoffDelayMs(1, config), 1000);
  assert.equal(backoffDelayMs(2, config), 4000);
  assert.equal(backoffDelayMs(3, config), 16000);
  assert.equal(backoffDelayMs(4, config), null);
  assert.equal(backoffDelayMs(0, config), null);
});

test('退避口径可配置：环境变量覆盖默认值，配错退回默认值', () => {
  const defaults = resolveWritebackQueueConfig({});
  assert.equal(defaults.base_delay_ms, 1000);
  assert.equal(defaults.factor, 4);
  assert.equal(defaults.max_retries, 3);
  assert.equal(defaults.source, 'defaults');

  const overridden = resolveWritebackQueueConfig({
    WRITEBACK_RETRY_BASE_MS: '250',
    WRITEBACK_RETRY_FACTOR: '2',
    WRITEBACK_MAX_RETRIES: '5',
  });
  assert.equal(overridden.base_delay_ms, 250);
  assert.equal(overridden.factor, 2);
  assert.equal(overridden.max_retries, 5);
  assert.equal(overridden.source, 'environment');
  assert.equal(backoffDelayMs(3, overridden), 1000);

  const broken = resolveWritebackQueueConfig({ WRITEBACK_RETRY_BASE_MS: '-5' });
  assert.equal(broken.base_delay_ms, 1000);
  assert.equal(broken.factor, 4);
});
