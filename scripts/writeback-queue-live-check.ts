/**
 * 写回重投队列的端到端真实路径演练：退避 → 重投 → 挂回台次。
 *
 * 起一个本地「排台系统」替身（真实 HTTP），第一次回 503、第二次回 201，
 * 然后真的跑两次 `npm run writeback-queue -- --run`：
 *
 * - 第 1 次：503 → 队列按 1 秒退避把这一版排进下次投递（条目不丢、方案不推进）；
 * - 第 2 次（退避到期后）：201 带回执号 → 队列终态「已挂回台次」，方案状态推进到「已写回」。
 *
 * 排台地址与令牌**通过环境变量**交给命令行（产品代码只从环境变量读凭据）。
 * 替身只出现在**测试数据层**：产品代码走的是真实协议、真实路径、真实凭据位。
 *
 * 断言的重点是「重投不产生第二份」：两次请求带**同一把**幂等键、请求体逐字相同。
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface QueueLiveRequest {
  method: string;
  url: string;
  idempotencyKey: string | undefined;
  authorization: string | undefined;
  body: string;
}

export interface QueueLiveCheckResult {
  /** 排台侧收到的请求（按发起顺序）。 */
  requests: QueueLiveRequest[];
  /** 两次命令行的退出码。 */
  exit_codes: number[];
  /** 两次命令行的标准输出。 */
  stdout: string[];
  /** 命令行落盘的报告。 */
  report: Record<string, unknown> | null;
  /** 本次使用的令牌（仅供断言「令牌没出现在日志里」，不打印）。 */
  token: string;
  base_url: string;
}

/** 起一个本地排台替身：第一次 503、第二次 201（带回执号）。 */
export async function startSchedulingStandin(receiptCode: string): Promise<{
  baseUrl: string;
  requests: QueueLiveRequest[];
  close: () => Promise<void>;
}> {
  const requests: QueueLiveRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        idempotencyKey: req.headers['idempotency-key'] as string | undefined,
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if (requests.length === 1) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: '排台服务维护中，请稍后重试' }));
        return;
      }
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ receipt_code: receiptCode, accepted_at: '2026-11-24T09:00:05+08:00' }));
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

/** 跑一次命令行（真实子进程，凭据走环境变量）。 */
function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn('node', [join(PROJECT_ROOT, 'server', 'src', 'cli.ts'), 'writeback-queue', ...args], {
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

/** 睡一会儿（等退避到期）。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 跑完整演练。 */
export async function runWritebackQueueLiveCheck(options: { dbPath?: string } = {}): Promise<QueueLiveCheckResult> {
  const token = 'queue-live-token-do-not-log';
  const receiptCode = 'RC-20261124-0110';
  const dir = mkdtempSync(join(tmpdir(), 'preop-queue-live-'));
  const dbPath = options.dbPath ?? join(dir, 'queue-live.db');
  const outPath = join(dir, 'queue-live.json');
  const standin = await startSchedulingStandin(receiptCode);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OR_SCHEDULING_BASE_URL: standin.baseUrl,
    OR_SCHEDULING_TOKEN: token,
    PREOP_DB_PATH: dbPath,
  };

  const exitCodes: number[] = [];
  const stdout: string[] = [];
  try {
    // 第 1 轮：503 → 排 1 秒退避。
    const first = await runCli(['--plan', join(PROJECT_ROOT, 'tests', 'samples', 'plan-sample.json'), '--run', '--out', outPath], env);
    exitCodes.push(first.code);
    stdout.push(first.stdout);

    // 等退避到期（默认第 1 次退避 1 秒）。
    await sleep(1400);

    // 第 2 轮：201 → 挂回台次。
    const second = await runCli(['--plan', join(PROJECT_ROOT, 'tests', 'samples', 'plan-sample.json'), '--run', '--out', outPath], env);
    exitCodes.push(second.code);
    stdout.push(second.stdout);

    let report: Record<string, unknown> | null = null;
    try {
      const { readFileSync } = await import('node:fs');
      report = JSON.parse(readFileSync(outPath, 'utf8')) as Record<string, unknown>;
    } catch {
      report = null;
    }

    return {
      requests: standin.requests,
      exit_codes: exitCodes,
      stdout,
      report,
      token,
      base_url: standin.baseUrl,
    };
  } finally {
    await standin.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
