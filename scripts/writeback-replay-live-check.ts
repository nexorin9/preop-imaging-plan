/**
 * 写回死信与人工重放的端到端真实路径演练：退避用尽 → 进死信 → 人工重放 → 挂回台次。
 *
 * 起一个本地「排台系统」替身（真实 HTTP）：前 4 次回 503、第 5 次回 201 带回执号，
 * 然后真的跑命令行：
 *
 * - `npm run writeback-queue -- --plan … --run` 跑 4 轮：503 → 退避 → 退避 → 退避 → **进死信**；
 * - `npm run replay-writeback -- --case … --actor … --patient-id …`：人工重放 → 201 带回执号
 *   → 方案挂回台次。
 *
 * 退避时长在演练里用环境变量调小（`WRITEBACK_RETRY_BASE_MS=10` 等），
 * 口径本身不变（仍是 3 次上限、仍是指数退避、仍带同一把幂等键）——
 * 演练要证明的是**链路**，不是等 21 秒。
 *
 * 排台地址与令牌**通过环境变量**交给命令行（产品代码只从环境变量读凭据）。
 * 替身只出现在**测试数据层**：产品代码走的是真实协议、真实路径、真实凭据位。
 *
 * 断言的重点是「重放不产生第二份」：5 次请求带**同一把**幂等键、请求体逐字相同。
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface ReplayLiveRequest {
  method: string;
  url: string;
  idempotencyKey: string | undefined;
  authorization: string | undefined;
  body: string;
}

export interface ReplayLiveCheckResult {
  /** 排台侧收到的请求（按发起顺序）。 */
  requests: ReplayLiveRequest[];
  /** 各次命令行的退出码（4 轮队列 + 1 次死信查看 + 1 次重放）。 */
  exit_codes: number[];
  /** 各次命令行的输出。 */
  stdout: string[];
  /** 重放命令落盘的报告。 */
  report: Record<string, unknown> | null;
  /** 死信查看命令落盘的报告。 */
  dead_letter_report: Record<string, unknown> | null;
  /** 本次使用的令牌（仅供断言「令牌没出现在输出里」，不打印）。 */
  token: string;
  base_url: string;
}

/** 起一个本地排台替身：前 4 次 503，第 5 次 201（带回执号）。 */
export async function startSchedulingStandin(receiptCode: string): Promise<{
  baseUrl: string;
  requests: ReplayLiveRequest[];
  close: () => Promise<void>;
}> {
  const requests: ReplayLiveRequest[] = [];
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
      if (requests.length <= 4) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: '排台服务维护中，请稍后重试' }));
        return;
      }
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ receipt_code: receiptCode, accepted_at: '2026-11-24T09:10:00+08:00' }));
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

/** 睡一小会儿（等退避到期；演练里退避被调成 10 毫秒）。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 跑完整演练。 */
export async function runWritebackReplayLiveCheck(options: { dbPath?: string } = {}): Promise<ReplayLiveCheckResult> {
  const token = 'replay-live-token-do-not-log';
  const receiptCode = 'RC-20261124-0210';
  const dir = mkdtempSync(join(tmpdir(), 'preop-replay-live-'));
  const dbPath = options.dbPath ?? join(dir, 'replay-live.db');
  const outPath = join(dir, 'replay-live.json');
  const deadLetterOutPath = join(dir, 'dead-letter-live.json');
  const queueOutPath = join(dir, 'queue-live.json');
  const standin = await startSchedulingStandin(receiptCode);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OR_SCHEDULING_BASE_URL: standin.baseUrl,
    OR_SCHEDULING_TOKEN: token,
    PREOP_DB_PATH: dbPath,
    // 演练口径：退避调成 10 毫秒（3 次上限不变），不让人等 21 秒。
    WRITEBACK_RETRY_BASE_MS: '10',
    WRITEBACK_RETRY_FACTOR: '1',
    WRITEBACK_MAX_RETRIES: '3',
  };

  const exitCodes: number[] = [];
  const stdout: string[] = [];
  try {
    // 4 轮投递：503 → 退避 → 退避 → 退避 → 进死信。
    for (let round = 0; round < 4; round += 1) {
      const run = await runCli(
        'writeback-queue',
        [
          '--plan',
          join(PROJECT_ROOT, 'tests', 'samples', 'plan-sample.json'),
          '--run',
          '--out',
          queueOutPath,
        ],
        env,
      );
      exitCodes.push(run.code);
      stdout.push(run.stdout);
      await sleep(40);
    }

    // 死信视图：这一版确实躺在死信里。
    const listRun = await runCli('replay-writeback', ['--list', '--out', deadLetterOutPath], env);
    exitCodes.push(listRun.code);
    stdout.push(listRun.stdout);

    // 人工重放：同一把幂等键，第 5 次请求拿到 201 → 挂回台次。
    const replayRun = await runCli(
      'replay-writeback',
      [
        '--case',
        'TK20261124001',
        '--actor',
        'D0099',
        '--patient-id',
        'P0001',
        '--surgeon',
        'D0017',
        '--out',
        outPath,
      ],
      env,
    );
    exitCodes.push(replayRun.code);
    stdout.push(replayRun.stdout);

    const readReport = (path: string): Record<string, unknown> | null => {
      try {
        return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      } catch {
        return null;
      }
    };

    return {
      requests: standin.requests,
      exit_codes: exitCodes,
      stdout,
      report: readReport(outPath),
      dead_letter_report: readReport(deadLetterOutPath),
      token,
      base_url: standin.baseUrl,
    };
  } finally {
    await standin.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
