/**
 * 写回安全回归的**真实进程演练**：跨进程边界跑三场事故。
 *
 * 与 `server/src/writeback/safety.test.ts` 的分工：
 * 单测在**一个进程**里把四类场景钉住；本演练把其中三场放到**真实进程**上跑——
 * 因为「进程死在写回途中」「两个实例同时投递」这两件事，
 * 只有真的起子进程、真的杀进程、真的并发，才是那一回事。
 *
 * 三场演练：
 *
 * 1. **同键并发** —— 两个写回进程同时投递同一版方案：
 *    数据库的唯一键与事务决定只有一把真的发出去，排台侧只留一份方案。
 * 2. **中断续跑** —— 写回进程在请求途中被 `SIGKILL`：
 *    队列行卡在「投递中」，重启后被接回队列，重投仍带同一把幂等键，
 *    排台侧**仍然只有一份方案**。
 * 3. **重复投递** —— 同一份台次数据投递两遍：
 *    台次、方案、队列行都只有一份。
 *
 * 排台地址与令牌**通过环境变量**交给子进程（产品代码只从环境变量读凭据）。
 * 替身只出现在**测试数据层**：产品代码走的是真实协议、真实路径、真实凭据位。
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PlanStateStore } from '../server/src/store/planStates.ts';
import { WritebackQueueStore } from '../server/src/store/writebackQueue.ts';
import { AuditStore } from '../server/src/store/audit.ts';
import { WritebackClient } from '../server/src/writeback/client.ts';
import { WritebackQueue } from '../server/src/writeback/queue.ts';
import { PLAN_ACTOR_ROLES, PLAN_TRANSITION_TRIGGERS } from '../server/src/domain/planState.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 排台替身收到的一次请求。 */
export interface SafetyLiveRequest {
  method: string;
  url: string;
  idempotencyKey: string | undefined;
  authorization: string | undefined;
  body: string;
}

/** 排台替身。 */
export interface SafetyStandin {
  baseUrl: string;
  requests: SafetyLiveRequest[];
  /** 排台侧真实留下的方案（按幂等键去重）。 */
  plans: Map<string, { receipt_code: string; accepted_at: string }>;
  /** 放行卡住的那次响应（演练 B 用）。 */
  release: () => void;
  close: () => Promise<void>;
}

/**
 * 起一个本地排台替身：按幂等键去重。
 *
 * `hangFirst=true` 时，第一次请求**只建方案不回响应**——
 * 这正是「请求已经送到排台侧、但回执没回来」的现场，
 * 演练 B 要在进程被杀的这一刻把请求留住。
 */
export async function startSafetyStandin(options: { hangFirst?: boolean } = {}): Promise<SafetyStandin> {
  const requests: SafetyLiveRequest[] = [];
  const plans = new Map<string, { receipt_code: string; accepted_at: string }>();
  let releaseFirst: (() => void) | null = null;
  const held = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const record: SafetyLiveRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        idempotencyKey: req.headers['idempotency-key'] as string | undefined,
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      const index = requests.length;
      requests.push(record);
      const key = record.idempotencyKey ?? '';
      const existing = plans.get(key);
      if (existing) {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ receipt_code: existing.receipt_code, duplicate: true }));
        return;
      }
      const receipt = `RC-20261124-${String(index + 1).padStart(4, '0')}`;
      plans.set(key, { receipt_code: receipt, accepted_at: '2026-11-24T09:00:05+08:00' });
      if (options.hangFirst && index === 0) {
        // 第一次请求：建了方案，但**不回响应**（模拟回执在路上丢了）。
        void held.then(() => {
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ receipt_code: receipt, accepted_at: '2026-11-24T09:00:05+08:00' }));
        });
        return;
      }
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ receipt_code: receipt, accepted_at: '2026-11-24T09:00:05+08:00' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    plans,
    release: () => {
      releaseFirst?.();
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** 跑一次命令行（真实子进程，凭据走环境变量）。 */
function runCli(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn('node', [join(PROJECT_ROOT, 'server', 'src', 'cli.ts'), command, ...args], {
      cwd: PROJECT_ROOT,
      env,
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.on('close', (code) => resolve({ code: code ?? 0, stdout }));
  });
}

/** 跑一次写回并发工作脚本（真实子进程）。 */
function runWorker(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn('node', [join(PROJECT_ROOT, 'scripts', 'writeback-race-worker.ts'), ...args], {
      cwd: PROJECT_ROOT,
      env,
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.on('close', (code) => resolve({ code: code ?? 0, stdout }));
  });
}

/** 起一个写回进程并等它把请求送到排台侧（用于「在投递途中杀掉它」）。 */
function spawnCliAndWaitForRequest(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  standin: SafetyStandin,
  waitMs: number,
): Promise<{ child: ReturnType<typeof spawn>; killed: boolean }> {
  return new Promise((resolve) => {
    const child = spawn('node', [join(PROJECT_ROOT, 'server', 'src', 'cli.ts'), command, ...args], {
      cwd: PROJECT_ROOT,
      env,
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    const started = Date.now();
    const timer = setInterval(() => {
      if (standin.requests.length > 0) {
        clearInterval(timer);
        // 请求已经送到排台侧：此刻杀掉进程（模拟「死在写回途中」）。
        child.kill('SIGKILL');
        resolve({ child, killed: true });
        return;
      }
      if (Date.now() - started > waitMs) {
        clearInterval(timer);
        child.kill('SIGKILL');
        resolve({ child, killed: false });
      }
    }, 20);
    child.on('close', () => {
      clearInterval(timer);
    });
  });
}

/** 睡一小会儿（毫秒）。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 读一行 JSON（子进程输出）。 */
function parseJsonLine(stdout: string): Record<string, unknown> | null {
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      return JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
  }
  return null;
}

/** 演练结果。 */
export interface WritebackSafetyLiveResult {
  /** 同键并发演练。 */
  concurrent: {
    worker_outcomes: Array<Record<string, unknown> | null>;
    exit_codes: number[];
    requests: number;
    idempotency_keys: string[];
    plans_at_scheduling: number;
    queue_rows: number;
    plan_status: string | null;
    written_back_transitions: number;
  };
  /** 中断续跑演练。 */
  crash_resume: {
    killed: boolean;
    queue_state_after_crash: string | null;
    attempt_count_after_crash: number | null;
    entry_count_after_crash: number | null;
    payload_kept: boolean;
    restart_exit_code: number;
    restart_requests: number;
    idempotency_keys: string[];
    plans_at_scheduling: number;
    queue_state_after_restart: string | null;
    plan_status_after_restart: string | null;
    recovery_audit_rows: number;
    /** 重启那一轮命令行的输出（中文结论）。 */
    restart_stdout: string;
  };
  /** 重复投递演练。 */
  duplicate_delivery: {
    first_exit_code: number;
    second_exit_code: number;
    second_first_enqueue: boolean | null;
    requests: number;
    idempotency_keys: string[];
    plans_at_scheduling: number;
    queue_rows: number;
    /** 第二次投递命令行的输出（中文结论）。 */
    second_stdout: string;
  };
  /** 落盘的报告路径。 */
  report_path: string;
}

/** 跑完整的三场演练。 */
export async function runWritebackSafetyLiveCheck(
  options: { dir?: string; reportPath?: string } = {},
): Promise<WritebackSafetyLiveResult> {
  const token = 'safety-live-token-do-not-log';
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'preop-writeback-safety-live-'));
  const planPath = join(PROJECT_ROOT, 'tests', 'samples', 'plan-sample.json');
  const reportPath =
    options.reportPath ?? join(PROJECT_ROOT, 'reports', 'writeback-safety-live.json');

  /* ---------------- 演练 A：同键并发（两个真实进程同时投递） ---------------- */
  const dbA = join(dir, 'concurrent.db');
  const standinA = await startSafetyStandin();
  const envA: NodeJS.ProcessEnv = {
    ...process.env,
    OR_SCHEDULING_BASE_URL: standinA.baseUrl,
    OR_SCHEDULING_TOKEN: token,
    PREOP_DB_PATH: dbA,
    WRITEBACK_STUCK_AFTER_MS: '0',
  };

  // 先入队（父进程做，与 CLI 同一套 store）。
  {
    const queueStore = new WritebackQueueStore({ path: dbA });
    const planStore = new PlanStateStore({ path: dbA });
    const client = new WritebackClient({
      baseUrl: standinA.baseUrl,
      token,
      trustedRoot: standinA.baseUrl,
    });
    const queue = new WritebackQueue({ store: queueStore, client, planState: planStore });
    const raw = JSON.parse(readFileSync(planPath, 'utf8')) as Record<string, unknown>;
    planStore.ensurePlan(String(raw.case_id), Number(raw.plan_version), { actor: 'D0017' });
    planStore.advancePlanState(String(raw.case_id), Number(raw.plan_version), 'pending_confirm', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
      role: PLAN_ACTOR_ROLES.SURGEON,
      actor: 'D0017',
      case_id: String(raw.case_id),
      plan_version: Number(raw.plan_version),
      note: '演练 A：术者提交方案待确认',
    });
    queue.enqueue(raw);
    queueStore.close();
    planStore.close();
  }

  // 两个写回进程同时投递同一版方案。
  const workerArgs = ['--db', dbA, '--base-url', standinA.baseUrl, '--token', token, '--key', 'plan/TK20261124001/1'];
  const [workerA, workerB] = await Promise.all([
    runWorker(workerArgs, envA),
    runWorker(workerArgs, envA),
  ]);

  const queueStoreA = new WritebackQueueStore({ path: dbA });
  const planStoreA = new PlanStateStore({ path: dbA });
  const concurrent: WritebackSafetyLiveResult['concurrent'] = {
    worker_outcomes: [parseJsonLine(workerA.stdout), parseJsonLine(workerB.stdout)],
    exit_codes: [workerA.code, workerB.code],
    requests: standinA.requests.length,
    idempotency_keys: standinA.requests.map((request) => request.idempotencyKey ?? ''),
    plans_at_scheduling: standinA.plans.size,
    queue_rows: queueStoreA.countAll(),
    plan_status: planStoreA.getPlanState('TK20261124001', 1)?.status ?? null,
    written_back_transitions: planStoreA
      .listPlanStateHistory({ case_id: 'TK20261124001' })
      .filter((entry) => entry.to_status === 'written_back').length,
  };
  queueStoreA.close();
  planStoreA.close();
  await standinA.close();

  /* ---------------- 演练 B：中断续跑（进程在写回途中被杀掉） ---------------- */
  const dbB = join(dir, 'crash.db');
  const standinB = await startSafetyStandin({ hangFirst: true });
  const envB: NodeJS.ProcessEnv = {
    ...process.env,
    OR_SCHEDULING_BASE_URL: standinB.baseUrl,
    OR_SCHEDULING_TOKEN: token,
    PREOP_DB_PATH: dbB,
    // 演练口径：卡住的行立刻续跑（不等默认的 60 秒阈值）。
    WRITEBACK_STUCK_AFTER_MS: '0',
  };

  const { killed } = await spawnCliAndWaitForRequest(
    'writeback-queue',
    ['--plan', planPath, '--run', '--out', join(dir, 'crash-first.json')],
    envB,
    standinB,
    8000,
  );
  await sleep(120);

  // 崩溃现场：队列行停在「投递中」，条目一条不丢。
  const queueStoreB = new WritebackQueueStore({ path: dbB });
  const crashedRow = queueStoreB.findByKey('plan/TK20261124001/1');
  const crashSnapshot = {
    killed,
    queue_state_after_crash: crashedRow?.queue_state ?? null,
    attempt_count_after_crash: crashedRow?.attempt_count ?? null,
    entry_count_after_crash: crashedRow?.entry_count ?? null,
    payload_kept: (crashedRow?.payload_json ?? '').includes('病灶长径'),
  };
  queueStoreB.close();

  // 重启：同一套命令行、同一把幂等键。
  standinB.release();
  const restart = await runCli(
    'writeback-queue',
    ['--plan', planPath, '--run', '--out', join(dir, 'crash-restart.json')],
    envB,
  );

  const queueStoreB2 = new WritebackQueueStore({ path: dbB });
  const planStoreB2 = new PlanStateStore({ path: dbB });
  const auditStoreB2 = new AuditStore({ path: dbB });
  const crashResume: WritebackSafetyLiveResult['crash_resume'] = {
    ...crashSnapshot,
    restart_exit_code: restart.code,
    restart_requests: standinB.requests.length,
    idempotency_keys: standinB.requests.map((request) => request.idempotencyKey ?? ''),
    plans_at_scheduling: standinB.plans.size,
    queue_state_after_restart: queueStoreB2.findByKey('plan/TK20261124001/1')?.queue_state ?? null,
    plan_status_after_restart: planStoreB2.getPlanState('TK20261124001', 1)?.status ?? null,
    recovery_audit_rows: auditStoreB2.list({ event: 'writeback_queue_recovered' }).length,
    restart_stdout: restart.stdout,
  };
  queueStoreB2.close();
  planStoreB2.close();
  auditStoreB2.close();
  await standinB.close();

  /* ---------------- 演练 C：重复投递（同一份数据投递两遍） ---------------- */
  const dbC = join(dir, 'duplicate.db');
  const standinC = await startSafetyStandin();
  const envC: NodeJS.ProcessEnv = {
    ...process.env,
    OR_SCHEDULING_BASE_URL: standinC.baseUrl,
    OR_SCHEDULING_TOKEN: token,
    PREOP_DB_PATH: dbC,
    WRITEBACK_STUCK_AFTER_MS: '0',
  };
  const first = await runCli(
    'writeback-queue',
    ['--plan', planPath, '--run', '--out', join(dir, 'dup-first.json')],
    envC,
  );
  const second = await runCli(
    'writeback-queue',
    ['--plan', planPath, '--run', '--out', join(dir, 'dup-second.json')],
    envC,
  );
  const secondReport = (() => {
    try {
      return JSON.parse(readFileSync(join(dir, 'dup-second.json'), 'utf8')) as Record<string, unknown>;
    } catch {
      return null;
    }
  })();
  const queueStoreC = new WritebackQueueStore({ path: dbC });
  const duplicate: WritebackSafetyLiveResult['duplicate_delivery'] = {
    first_exit_code: first.code,
    second_exit_code: second.code,
    second_first_enqueue:
      typeof (secondReport?.enqueued as { first_enqueue?: boolean } | undefined)?.first_enqueue ===
      'boolean'
        ? (secondReport?.enqueued as { first_enqueue: boolean }).first_enqueue
        : null,
    requests: standinC.requests.length,
    idempotency_keys: standinC.requests.map((request) => request.idempotencyKey ?? ''),
    plans_at_scheduling: standinC.plans.size,
    queue_rows: queueStoreC.countAll(),
    second_stdout: second.stdout,
  };
  queueStoreC.close();
  await standinC.close();

  const result: WritebackSafetyLiveResult = {
    concurrent,
    crash_resume: crashResume,
    duplicate_delivery: duplicate,
    report_path: reportPath,
  };

  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');

  if (!options.dir) {
    rmSync(dir, { recursive: true, force: true });
  }

  return result;
}
