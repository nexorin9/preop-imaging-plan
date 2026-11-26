/**
 * 写回链路的**安全回归**：四类会真出事的场景，逐条钉住。
 *
 * 这四条不是 happy path，是「一次网络抖动 / 一次进程重启 / 一次重复投递 /
 * 一份伪造回执」之后，排台板上会不会出现**两份方案**或**一个假的已写回**：
 *
 *   1. **同键并发** —— 两个带同一把幂等键的写回同时打出去，只产生一份方案；
 *   2. **中断续跑** —— 进程死在写回途中，重启后队列行不丢、不重复写；
 *   3. **重复投递** —— 同一份台次数据从两条通道各到一次，台次、方案都不重复；
 *   4. **回执与状态一致** —— 「已写回」徽标只由真实 2xx / 409 回执驱动。
 *
 * 全部用**真实本地 HTTP 排台替身**（不是 mock fetch）与**真实 SQLite 文件**：
 * 请求头、请求体、响应码都真的过一遍网络栈，数据库的唯一索引与事务也真的生效，
 * 断言才有意义。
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
import { CaseDeliveryIngress } from './ingress.ts';
import { WritebackQueue } from './queue.ts';
import { AuditStore } from '../store/audit.ts';
import { CaseStateStore } from '../store/caseStates.ts';
import { PlanIdempotencyStore } from '../store/planIdempotency.ts';
import { PlanStateStore } from '../store/planStates.ts';
import { WritebackQueueStore } from '../store/writebackQueue.ts';
import { PLAN_ACTOR_ROLES, PLAN_TRANSITION_TRIGGERS } from '../domain/planState.ts';
import { digestPlanSubmission } from '../domain/idempotency.ts';
import { normalizePlanPayload } from './fieldAliases.ts';

const TOKEN = 'safety-token-do-not-log';
const BASE_TIME = Date.parse('2026-11-24T09:00:00.000Z');
const KEY = 'plan/TK20261124001/1';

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

/** 第二版方案（用于「同台次的新版本不受重复投递影响」）。 */
const PLAN_V2 = {
  ...PLAN,
  plan_version: 2,
  entries: [
    {
      ...PLAN.entries[0],
      param_name: '病灶短径',
      value: 60,
      tool_name: 'elliptical_roi',
      sop_instance_uid: null,
      frame_number: null,
      granularity: 'series',
      note: '缺层号，定位精度降为序列级',
    },
  ],
};

interface RecordedRequest {
  url: string;
  method: string;
  idempotencyKey: string | undefined;
  authorization: string | undefined;
  body: string;
}

/**
 * 本地排台替身：**按幂等键去重**。
 *
 * 这正是院内排台系统该有的行为——同一把幂等键只对应一份方案，
 * 第二次来就回 409 并把首次的回执号原样返回。
 * 替身把这个行为做成可断言的事实（`plans` 计数），
 * 回归才有「只产生一份方案」这个可核对的结论。
 */
interface SchedulingStandin {
  baseUrl: string;
  requests: RecordedRequest[];
  /** 排台侧真实留下的方案（按幂等键去重）。 */
  plans: Map<string, { receipt_code: string; accepted_at: string }>;
  close: () => Promise<void>;
}

/** 替身的应答方式。 */
type StandinResponder = (
  request: RecordedRequest,
  index: number,
) => { status: number; body: unknown; raw?: string };

/** 默认应答：首次 201 带回执号，同键再次 409 并回首次回执。 */
function dedupResponder(standin: SchedulingStandin): StandinResponder {
  return (request, index) => {
    const key = request.idempotencyKey ?? '';
    const existing = standin.plans.get(key);
    if (existing) {
      return { status: 409, body: { receipt_code: existing.receipt_code, duplicate: true } };
    }
    const receipt = `RC-20261124-${String(index + 1).padStart(4, '0')}`;
    standin.plans.set(key, { receipt_code: receipt, accepted_at: '2026-11-24T09:00:05+08:00' });
    return { status: 201, body: { receipt_code: receipt, accepted_at: '2026-11-24T09:00:05+08:00' } };
  };
}

async function startScheduling(
  responder?: (standin: SchedulingStandin) => StandinResponder,
): Promise<SchedulingStandin> {
  const requests: RecordedRequest[] = [];
  const plans = new Map<string, { receipt_code: string; accepted_at: string }>();
  const standin: SchedulingStandin = {
    baseUrl: '',
    requests,
    plans,
    close: async () => {},
  };
  const respond = (responder ?? dedupResponder)(standin);

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const record: RecordedRequest = {
        url: req.url ?? '',
        method: req.method ?? '',
        idempotencyKey: req.headers['idempotency-key'] as string | undefined,
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      const index = requests.length;
      requests.push(record);
      const answer = respond(record, index);
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(answer.raw ?? JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  standin.baseUrl = `http://127.0.0.1:${address.port}`;
  standin.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return standin;
}

interface Harness {
  dir: string;
  dbPath: string;
  standin: SchedulingStandin;
  queueStore: WritebackQueueStore;
  planStore: PlanStateStore;
  caseStore: CaseStateStore;
  idempotencyStore: PlanIdempotencyStore;
  auditStore: AuditStore;
  queue: WritebackQueue;
  ingress: CaseDeliveryIngress;
  clock: { ms: number };
  advance(ms: number): void;
  now(): string;
  close(): Promise<void>;
}

async function setup(
  responder?: (standin: SchedulingStandin) => StandinResponder,
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'preop-writeback-safety-'));
  const dbPath = join(dir, 'safety.db');
  const clock = { ms: BASE_TIME };
  const now = (): string => new Date(clock.ms).toISOString();

  const standin = await startScheduling(responder);
  const queueStore = new WritebackQueueStore({ path: dbPath, now });
  const planStore = new PlanStateStore({ path: dbPath, now });
  const caseStore = new CaseStateStore({ path: dbPath, now });
  const idempotencyStore = new PlanIdempotencyStore({ path: dbPath, now });
  const auditStore = new AuditStore({ path: dbPath, now });
  const client = new WritebackClient({
    baseUrl: standin.baseUrl,
    token: TOKEN,
    trustedRoot: standin.baseUrl,
  });
  const queue = new WritebackQueue({ store: queueStore, client, planState: planStore, now });
  const ingress = new CaseDeliveryIngress({
    caseStates: caseStore,
    planIdempotency: idempotencyStore,
    planStates: planStore,
    queue,
  });

  return {
    dir,
    dbPath,
    standin,
    queueStore,
    planStore,
    caseStore,
    idempotencyStore,
    auditStore,
    queue,
    ingress,
    clock,
    advance(ms: number): void {
      clock.ms += ms;
    },
    now,
    close: async () => {
      // 中断续跑那条用例会先关掉这几个连接再重开（模拟进程重启），
      // 收尾时重复关闭要能扛住。
      for (const closeStore of [
        () => queueStore.close(),
        () => planStore.close(),
        () => caseStore.close(),
        () => idempotencyStore.close(),
        () => auditStore.close(),
      ]) {
        try {
          closeStore();
        } catch {
          // 已经关过了：忽略。
        }
      }
      await standin.close();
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

/* ------------------------------------------------------------------ *
 * 1. 同键并发：两个带同一把幂等键的写回并发执行，只产生一份方案
 * ------------------------------------------------------------------ */

test('同键并发抢占：同键第二次提交命中既有记录并回放首次结果（台账里只有一行）', async () => {
  const harness = await setup();
  try {
    const digest = digestPlanSubmission(normalizePlanPayload(PLAN));
    const first = harness.idempotencyStore.claimPlanSubmission({
      case_id: PLAN.case_id,
      plan_version: PLAN.plan_version,
      idempotency_key: KEY,
      content_digest: digest,
      actor: 'D0017',
    });
    assert.equal(first.first_claim, true);
    assert.equal(first.duplicate, false);

    // 首次占用者落首次结果（不落的话后来的重复提交会一直等在「未完成」上）。
    harness.idempotencyStore.completePlanSubmission(KEY, {
      case_id: PLAN.case_id,
      plan_version: PLAN.plan_version,
      idempotency_key: KEY,
      status: 'pending_confirm',
      status_label: '待确认',
      receipt_code: null,
      confirmed_by: 'D0017',
      confirmed_at: '2026-11-24T09:00:00+08:00',
      created_by: 'D0017',
      created_at: harness.now(),
      entry_count: 1,
    });

    // 第二次同键提交：命中既有记录，回放首次结果，**不新建**。
    const second = harness.idempotencyStore.claimPlanSubmission({
      case_id: PLAN.case_id,
      plan_version: PLAN.plan_version,
      idempotency_key: KEY,
      content_digest: digest,
      actor: 'D0017',
    });
    assert.equal(second.first_claim, false, '同键不得第二次占用');
    assert.equal(second.duplicate, true);
    assert.equal(second.first_result?.entry_count, 1, '回放的是首次结果');

    // 幂等台账里只有一行（唯一索引生效）。
    assert.equal(harness.idempotencyStore.listPlansByCase(PLAN.case_id).length, 1);
    assert.equal(harness.idempotencyStore.countPlansByCase(PLAN.case_id), 1);
    assert.equal(
      harness.idempotencyStore.findPlanByKey(KEY)?.submission_count,
      2,
      '重复投递只累加投递次数，不新建记录',
    );
  } finally {
    await harness.close();
  }
});

test('同键并写入队：两次入队只落一行队列行（数据库唯一键 + 事务）', async () => {
  const harness = await setup();
  try {
    registerPendingPlan(harness);
    const first = harness.queue.enqueue(PLAN);
    const second = harness.queue.enqueue(PLAN);

    assert.equal(first.first_enqueue, true);
    assert.equal(second.first_enqueue, false, '同键第二次入队不得新建队列行');
    assert.equal(first.idempotency_key, KEY);
    assert.equal(second.idempotency_key, KEY);
    assert.equal(harness.queueStore.countAll(), 1);
    assert.equal(harness.queueStore.listByCase(PLAN.case_id).length, 1);
  } finally {
    await harness.close();
  }
});

test('同键并发写回（出站层）：两个并发写回请求带同一把幂等键，排台侧只留下一份方案', async () => {
  const harness = await setup();
  try {
    const client = new WritebackClient({
      baseUrl: harness.standin.baseUrl,
      token: TOKEN,
      trustedRoot: harness.standin.baseUrl,
    });

    // 两个并发写回（模拟两个操作员同时点「写回」，或两个服务实例同时在投）。
    const [a, b] = await Promise.all([client.postSurgeryPlan(PLAN), client.postSurgeryPlan(PLAN)]);

    // 出站请求都带同一把幂等键。
    assert.equal(harness.standin.requests.length, 2);
    for (const request of harness.standin.requests) {
      assert.equal(request.idempotencyKey, KEY);
      assert.equal(request.authorization, `Bearer ${TOKEN}`);
      assert.equal(request.url, '/api/v1/surgery-plans');
    }
    // 排台侧按幂等键去重：只留下一份方案。
    assert.equal(harness.standin.plans.size, 1, '排台侧只能有一份方案');
    assert.equal(harness.standin.plans.get(KEY)?.receipt_code, 'RC-20261124-0001');

    // 两把之中恰好一把是 201（首次受理），另一把是 409（幂等冲突）。
    const statuses = [a, b].map((result) => result.http_status).sort();
    assert.deepEqual(statuses, [201, 409]);
    const duplicate = [a, b].find((result) => result.duplicate);
    assert.ok(duplicate, '第二把必须是幂等冲突');
    assert.equal(duplicate?.receipt_code, 'RC-20261124-0001', '幂等冲突回放首次回执号');
  } finally {
    await harness.close();
  }
});

test('同键并发写回（队列层）：第二次投递被当场拒下，不发出第二个请求', async () => {
  const harness = await setup();
  try {
    registerPendingPlan(harness);
    harness.queue.enqueue(PLAN);

    // 两个并发投递（同一个队列行）：第一个占住这一行，第二个被拒。
    const settled = await Promise.allSettled([harness.queue.deliver(KEY), harness.queue.deliver(KEY)]);
    const fulfilled = settled.filter((item) => item.status === 'fulfilled');
    const rejected = settled.filter((item) => item.status === 'rejected');
    assert.equal(fulfilled.length, 1, '同键并发只应有一次投递真的发出去');
    assert.equal(rejected.length, 1);
    const reason = (rejected[0] as PromiseRejectedResult).reason as { code?: string; message?: string };
    assert.equal(reason.code, 'WRITEBACK_QUEUE_INVALID_TRANSITION');
    assert.match(reason.message ?? '', /不能开始投递/);

    // 只发出一个请求，排台侧只有一份方案。
    assert.equal(harness.standin.requests.length, 1);
    assert.equal(harness.standin.requests[0].idempotencyKey, KEY);
    assert.equal(harness.standin.plans.size, 1, '排台侧只能有一份方案');

    // 队列里仍然只有一行（不产生第二份方案）。
    assert.equal(harness.queueStore.countAll(), 1);
    assert.equal(harness.queueStore.findByKey(KEY)?.queue_state, 'succeeded');
    // 方案状态只推进一次，且落在「已写回」。
    assert.equal(harness.planStore.getPlanState(PLAN.case_id, PLAN.plan_version)?.status, 'written_back');
  } finally {
    await harness.close();
  }
});

/* ------------------------------------------------------------------ *
 * 2. 中断续跑：进程死在写回途中，重启后队列行不丢、不重复写
 * ------------------------------------------------------------------ */

test('中断续跑：卡在投递中的队列行被接回待投递，条目一条不丢，重投仍带同一把幂等键，排台侧只有一份方案', async () => {
  const harness = await setup();
  try {
    registerPendingPlan(harness);
    harness.queue.enqueue(PLAN);

    // —— 模拟「进程死在写回途中」：请求已经发出去了（排台侧已收到并建了方案），
    //    但本进程还没来得及把结果写回队列行就退出了。
    const crashedClient = new WritebackClient({
      baseUrl: harness.standin.baseUrl,
      token: TOKEN,
      trustedRoot: harness.standin.baseUrl,
    });
    const sent = await crashedClient.postSurgeryPlan(PLAN);
    assert.equal(sent.http_status, 201);
    assert.equal(harness.standin.plans.size, 1);

    // 队列行停在「投递中」（占用已提交、结果还没写回）——这就是崩溃现场。
    harness.queueStore.patchWithAudit(
      KEY,
      { queue_state: 'retrying', attempt_count: 1, last_attempt_at: harness.now(), next_attempt_at: null },
      null,
    );
    assert.equal(harness.queueStore.findByKey(KEY)?.queue_state, 'retrying');

    // —— 重启：关掉这一侧的连接，用**同一个库文件**重新打开（模拟进程重启）。
    harness.queueStore.close();
    harness.planStore.close();
    harness.auditStore.close();
    const queueStore = new WritebackQueueStore({ path: harness.dbPath, now: harness.now });
    const planStore = new PlanStateStore({ path: harness.dbPath, now: harness.now });
    const auditStore = new AuditStore({ path: harness.dbPath, now: harness.now });
    const client = new WritebackClient({
      baseUrl: harness.standin.baseUrl,
      token: TOKEN,
      trustedRoot: harness.standin.baseUrl,
    });
    const queue = new WritebackQueue({ store: queueStore, client, planState: planStore, now: harness.now });

    try {
      // 队列行没丢：条目、幂等键、载荷都在。
      const survived = queueStore.findByKey(KEY);
      assert.ok(survived, '重启后队列行必须还在');
      assert.equal(survived?.entry_count, 1, '条目一条都不许丢');
      assert.equal(survived?.idempotency_key, KEY);
      assert.ok((survived?.payload_json ?? '').includes('病灶长径'), '载荷必须原样留着');

      // 续跑：卡够久的行被接回「待投递」（计数不清零）。
      harness.advance(120_000);
      const recovered = queue.recoverStuckDeliveries({ staleAfterMs: 60_000 });
      assert.equal(recovered.length, 1);
      assert.equal(recovered[0].queue_state, 'pending');
      assert.equal(recovered[0].attempt_count, 1, '已发出次数不清零');
      assert.equal(recovered[0].retry_count, 0, '退避次数不清零');
      assert.equal(recovered[0].idempotency_key, KEY);

      const row = queueStore.findByKey(KEY);
      assert.equal(row?.queue_state, 'pending');
      assert.equal(row?.entry_count, 1);

      // 续跑留痕：内审要看见「谁在何时把哪一行接了回来」。
      const recoveryAudit = auditStore.list({ event: 'writeback_queue_recovered' });
      assert.equal(recoveryAudit.length, 1);
      assert.equal(recoveryAudit[0].idempotency_key, KEY);
      assert.match(recoveryAudit[0].note ?? '', /进程中断后续跑/);

      // 重投：仍带同一把幂等键，排台侧按 409 幂等冲突返回首次结果——**不产生第二份方案**。
      const run = await queue.processDue();
      assert.equal(run.claimed, 1);
      const delivery = run.deliveries[0];
      assert.equal(delivery.idempotency_key, KEY);
      assert.equal(delivery.receipt_class, 'duplicate');
      assert.equal(delivery.http_status, 409);
      assert.equal(delivery.written_back, true);
      assert.equal(delivery.receipt_code, 'RC-20261124-0001');
      assert.equal(delivery.queue_state, 'succeeded');

      // 排台侧自始至终只有一份方案；两次请求带的是同一把幂等键。
      assert.equal(harness.standin.plans.size, 1, '排台侧不能出现第二份方案');
      assert.equal(harness.standin.requests.length, 2);
      assert.deepEqual(
        harness.standin.requests.map((request) => request.idempotencyKey),
        [KEY, KEY],
      );
      // 方案状态推进到「已写回」，台次板上看到的是这一份。
      assert.equal(planStore.getPlanState(PLAN.case_id, PLAN.plan_version)?.status, 'written_back');
      // 队列仍然只有一行。
      assert.equal(queueStore.countAll(), 1);
    } finally {
      queueStore.close();
      planStore.close();
      auditStore.close();
    }
  } finally {
    await harness.close();
  }
});

test('续跑有阈值：还没卡够久的行不被抢（另一个进程正在投递）', async () => {
  const harness = await setup();
  try {
    registerPendingPlan(harness);
    harness.queue.enqueue(PLAN);
    harness.queueStore.patchWithAudit(
      KEY,
      { queue_state: 'retrying', attempt_count: 1, last_attempt_at: harness.now(), next_attempt_at: null },
      null,
    );

    // 刚占用 10 秒：另一个进程很可能还在投递，不许抢。
    harness.advance(10_000);
    const recovered = harness.queue.recoverStuckDeliveries({ staleAfterMs: 60_000 });
    assert.equal(recovered.length, 0, '没卡够久不得被抢');
    assert.equal(harness.queueStore.findByKey(KEY)?.queue_state, 'retrying');

    // 再等够阈值：这一行才可以被接回。
    harness.advance(60_000);
    const later = harness.queue.recoverStuckDeliveries({ staleAfterMs: 60_000 });
    assert.equal(later.length, 1);
    assert.equal(harness.queueStore.findByKey(KEY)?.queue_state, 'pending');
  } finally {
    await harness.close();
  }
});

test('续跑不认健康的行：正常在跑的一轮投递不会被续跑通道抢走', async () => {
  const harness = await setup();
  try {
    registerPendingPlan(harness);
    harness.queue.enqueue(PLAN);
    // 正常投递一次：拿到真回执，行落在「已挂回台次」。
    const run = await harness.queue.processDue();
    assert.equal(run.deliveries[0].written_back, true);
    assert.equal(harness.queueStore.findByKey(KEY)?.queue_state, 'succeeded');

    // 续跑通道再看一遍：终态行不动。
    const recovered = harness.queue.recoverStuckDeliveries({ staleAfterMs: 0 });
    assert.equal(recovered.length, 0);
    assert.equal(harness.queueStore.findByKey(KEY)?.queue_state, 'succeeded');
    assert.equal(harness.planStore.getPlanState(PLAN.case_id, PLAN.plan_version)?.status, 'written_back');
  } finally {
    await harness.close();
  }
});

/* ------------------------------------------------------------------ *
 * 3. 重复投递：同一份台次数据从两条通道各到一次，台次、方案都不重复
 * ------------------------------------------------------------------ */

test('重复投递（文件投递 + 接口回调同时到）：台次不重复、方案不重复、队列行不重复', async () => {
  const harness = await setup();
  try {
    const byFile = harness.ingress.deliver({
      plan: PLAN,
      channel: 'file_drop',
      actor: 'D0017',
      patient_id: 'P0001',
    });
    const byApi = harness.ingress.deliver({
      plan: PLAN,
      channel: 'scheduling_api',
      actor: 'D0017',
      patient_id: 'P0001',
    });

    // 第一次是首次投递，第二次是重复投递。
    assert.equal(byFile.case_first_registered, true);
    assert.equal(byFile.plan_first_claim, true);
    assert.equal(byFile.plan_duplicate, false);
    assert.equal(byFile.queue_row_created, true);

    assert.equal(byApi.case_first_registered, false, '台次不得重复登记');
    assert.equal(byApi.plan_first_claim, false, '方案不得被第二次占用');
    assert.equal(byApi.plan_duplicate, true, '第二次必须判为重复投递');
    assert.equal(byApi.queue_row_created, false, '队列行不得新建第二行');
    assert.match(byApi.message, /重复投递/);

    // 三层各只有一份。
    assert.equal(harness.caseStore.countCases(), 1);
    assert.equal(harness.idempotencyStore.countPlansByCase(PLAN.case_id), 1);
    assert.equal(harness.queueStore.countAll(), 1);
    assert.equal(harness.queueStore.listByCase(PLAN.case_id).length, 1);

    // 台次状态没被第二次投递冲掉。
    assert.equal(harness.caseStore.getCaseState(PLAN.case_id)?.status, 'scheduled');
    // 方案状态仍然只有一行。
    assert.equal(harness.planStore.getPlanState(PLAN.case_id, PLAN.plan_version)?.status, 'pending_confirm');
  } finally {
    await harness.close();
  }
});

test('重复投递（接口先到、文件后到）：顺序换过来结论不变', async () => {
  const harness = await setup();
  try {
    const byApi = harness.ingress.deliver({
      plan: PLAN,
      channel: 'scheduling_api',
      actor: 'D0017',
      patient_id: 'P0001',
    });
    const byFile = harness.ingress.deliver({
      plan: PLAN,
      channel: 'file_drop',
      actor: 'D0017',
      patient_id: 'P0001',
    });

    assert.equal(byApi.plan_duplicate, false);
    assert.equal(byFile.plan_duplicate, true);
    assert.equal(harness.caseStore.countCases(), 1);
    assert.equal(harness.idempotencyStore.countPlansByCase(PLAN.case_id), 1);
    assert.equal(harness.queueStore.countAll(), 1);
    // 两边认的是同一把幂等键。
    assert.equal(byApi.idempotency_key, byFile.idempotency_key);
  } finally {
    await harness.close();
  }
});

test('重复投递（同一通道重投两遍）：结论与跨通道投递一致', async () => {
  const harness = await setup();
  try {
    harness.ingress.deliver({ plan: PLAN, channel: 'file_drop', actor: 'D0017', patient_id: 'P0001' });
    const again = harness.ingress.deliver({ plan: PLAN, channel: 'file_drop', actor: 'D0017', patient_id: 'P0001' });

    assert.equal(again.plan_duplicate, true);
    assert.equal(again.queue_row_created, false);
    assert.equal(harness.caseStore.countCases(), 1);
    assert.equal(harness.queueStore.countAll(), 1);
  } finally {
    await harness.close();
  }
});

test('同台次的新版本不受重复投递影响：第 2 版是合法的新方案，不是重复', async () => {
  const harness = await setup();
  try {
    harness.ingress.deliver({ plan: PLAN, channel: 'file_drop', actor: 'D0017', patient_id: 'P0001' });
    const v2 = harness.ingress.deliver({
      plan: PLAN_V2,
      channel: 'file_drop',
      actor: 'D0017',
      patient_id: 'P0001',
    });

    assert.equal(v2.plan_duplicate, false, '新版本不是重复投递');
    assert.equal(v2.queue_row_created, true);
    assert.equal(v2.idempotency_key, 'plan/TK20261124001/2');
    // 台次仍然只有一份，方案有两版。
    assert.equal(harness.caseStore.countCases(), 1);
    assert.equal(harness.idempotencyStore.countPlansByCase(PLAN.case_id), 2);
    assert.equal(harness.queueStore.countAll(), 2);
    assert.equal(harness.queueStore.listByCase(PLAN.case_id).length, 2);
  } finally {
    await harness.close();
  }
});

/* ------------------------------------------------------------------ *
 * 4. 回执与状态一致性：「已写回」徽标只由真实 2xx / 409 回执驱动
 * ------------------------------------------------------------------ */

test('回执一致性：2xx 且带回执号 → 徽标与方案状态一起置为已挂回台次', async () => {
  const harness = await setup();
  try {
    registerPendingPlan(harness);
    harness.queue.enqueue(PLAN);
    const run = await harness.queue.processDue();
    const delivery = run.deliveries[0];

    assert.equal(delivery.receipt_class, 'accepted');
    assert.equal(delivery.written_back, true);
    assert.match(delivery.badge, /已挂回台次/);
    assert.equal(delivery.receipt_code, 'RC-20261124-0001');
    assert.equal(harness.planStore.getPlanState(PLAN.case_id, PLAN.plan_version)?.status, 'written_back');
    assert.equal(harness.planStore.getPlanState(PLAN.case_id, PLAN.plan_version)?.status_label, '已写回');
  } finally {
    await harness.close();
  }
});

test('回执一致性：2xx 但没有回执号 → 不置已挂回徽标，方案状态停在待确认', async () => {
  const harness = await setup((standin) => () => ({ status: 200, body: { accepted_at: '2026-11-24T09:00:05+08:00' } }));
  try {
    registerPendingPlan(harness);
    harness.queue.enqueue(PLAN);
    const run = await harness.queue.processDue();
    const delivery = run.deliveries[0];

    assert.equal(delivery.receipt_class, 'accepted_without_receipt');
    assert.equal(delivery.written_back, false, '没有回执号就不许说已挂回');
    assert.doesNotMatch(delivery.badge, /^已挂回台次/);
    assert.equal(delivery.receipt_code, null);
    assert.match(delivery.message, /没给回执号/);
    // 方案状态不许被推进。
    assert.equal(harness.planStore.getPlanState(PLAN.case_id, PLAN.plan_version)?.status, 'pending_confirm');
    // 这一版会被重投（而不是被判成已挂回）。
    assert.equal(harness.queueStore.findByKey(KEY)?.queue_state, 'pending');
    assert.equal(harness.queueStore.findByKey(KEY)?.retry_count, 1);
  } finally {
    await harness.close();
  }
});

test('回执一致性：5xx 响应体里带伪造回执号 → 不认，方案不置已挂回', async () => {
  const harness = await setup((standin) => () => ({
    status: 500,
    body: { receipt_code: 'RC-FAKE-0001', message: '排台侧内部错误' },
  }));
  try {
    registerPendingPlan(harness);
    harness.queue.enqueue(PLAN);
    const run = await harness.queue.processDue();
    const delivery = run.deliveries[0];

    assert.equal(delivery.receipt_class, 'upstream_error');
    assert.equal(delivery.written_back, false, '5xx 里的回执号不算回执');
    assert.equal(delivery.receipt_code, null);
    assert.equal(delivery.http_status, 500);
    assert.equal(harness.planStore.getPlanState(PLAN.case_id, PLAN.plan_version)?.status, 'pending_confirm');
    // 排进退避重投，不是死信。
    assert.equal(harness.queueStore.findByKey(KEY)?.queue_state, 'pending');
    assert.equal(harness.queueStore.findByKey(KEY)?.retry_count, 1);
  } finally {
    await harness.close();
  }
});

test('回执一致性：409 幂等冲突算已挂回台次，但排台侧仍只有一份方案', async () => {
  const harness = await setup();
  try {
    registerPendingPlan(harness);
    harness.queue.enqueue(PLAN);
    // 先手工造一次同键投递，让排台侧建下方案。
    const client = new WritebackClient({
      baseUrl: harness.standin.baseUrl,
      token: TOKEN,
      trustedRoot: harness.standin.baseUrl,
    });
    await client.postSurgeryPlan(PLAN);

    const run = await harness.queue.processDue();
    const delivery = run.deliveries[0];
    assert.equal(delivery.receipt_class, 'duplicate');
    assert.equal(delivery.written_back, true);
    assert.match(delivery.badge, /已挂回台次/);
    assert.equal(delivery.http_status, 409);
    assert.equal(harness.standin.plans.size, 1);
    assert.equal(harness.planStore.getPlanState(PLAN.case_id, PLAN.plan_version)?.status, 'written_back');
  } finally {
    await harness.close();
  }
});

test('回执一致性：队列行被绕开写回客户端改成已挂回，方案状态不被带动（台次板不会误显示已写回）', async () => {
  const harness = await setup();
  try {
    registerPendingPlan(harness);
    harness.queue.enqueue(PLAN);

    // 有人绕过写回客户端直接改库（手改 / 程序 bug）：队列行被写成「已挂回台次」。
    harness.queueStore.patchWithAudit(
      KEY,
      { queue_state: 'succeeded', last_receipt_code: 'RC-FAKE-0002', last_http_status: 201 },
      null,
    );

    // 队列行确实说「已挂回」……
    assert.equal(harness.queueStore.findByKey(KEY)?.queue_state, 'succeeded');
    // ……但方案状态没被带动：徽标以方案状态为准，台次板上仍是「待确认」。
    const state = harness.planStore.getPlanState(PLAN.case_id, PLAN.plan_version);
    assert.equal(state?.status, 'pending_confirm');
    assert.equal(state?.status_label, '待确认');
    assert.notEqual(state?.status_label, '已写回');

    // 这一版不会因为队列行被手改就被当成「已挂回」而重新投递出去
    // （它已经不在待投递队列里），也不会凭空多出第二份方案。
    const run = await harness.queue.processDue();
    assert.equal(run.claimed, 0, '伪造状态不得触发任何出站请求');
    assert.equal(harness.standin.requests.length, 0, '伪造状态不得触发任何出站请求');
    assert.equal(harness.standin.plans.size, 0, '排台侧不得出现任何方案');
  } finally {
    await harness.close();
  }
});
