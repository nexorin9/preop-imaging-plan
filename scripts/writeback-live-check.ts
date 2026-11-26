/**
 * 写回链路的端到端真实路径演练。
 *
 * 起一个本地「排台系统」替身（真实 HTTP），把地址与令牌**通过环境变量**交给命令行，
 * 真的跑一次 `npm run writeback`，然后核对排台侧收到的请求：
 *
 * - 方法与路径：`POST /api/v1/surgery-plans`
 * - 凭据：`Authorization: Bearer <环境变量里的令牌>`
 * - 幂等键：`Idempotency-Key: plan/{台次号}/{版本号}`
 * - 请求体：顶层 7 字段 + 每条条目 7 字段（逐字段核对）
 *
 * 中文列名与英文列名两份方案各发一次，两次请求体必须**逐字段相等**——
 * 这条断言守住的是「排台侧换个列名就丢字段」那个现场事故。
 *
 * 替身只出现在**测试数据层**：产品代码走的是真实协议、真实路径、真实凭据位。
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface LiveRecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

export interface LiveCheckResult {
  /** 排台侧收到的请求（按发起顺序）。 */
  requests: LiveRecordedRequest[];
  /** 命令行退出码。 */
  exit_code: number;
  stdout: string;
  stderr: string;
  /** 命令行落盘的报告路径。 */
  report_path: string;
  /** 本次使用的令牌（仅供断言「令牌没出现在日志里」，不打印）。 */
  token: string;
  base_url: string;
}

export interface LiveCheckOptions {
  /** 方案文件（默认中文列名样例）。 */
  planPath?: string;
  /** 报告落盘路径。 */
  outPath?: string;
  /** 排台侧回执号。 */
  receiptCode?: string;
}

/** 起一个本地排台替身，返回地址与收到的请求。 */
export async function startSchedulingStandin(receiptCode: string): Promise<{
  baseUrl: string;
  requests: LiveRecordedRequest[];
  close: () => Promise<void>;
}> {
  const requests: LiveRecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown = raw;
      try {
        body = JSON.parse(raw) as unknown;
      } catch {
        // 保留原文，便于断言时看清发出去的是什么。
      }
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          receipt_code: receiptCode,
          accepted_at: '2026-11-25T11:00:00+08:00',
          case_id: 'TK20261124001',
          plan_version: 1,
          status: 'written_back',
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/** 跑一次写回命令行（凭据只经环境变量传入）。 */
export async function runWritebackLiveCheck(
  options: LiveCheckOptions = {},
): Promise<LiveCheckResult> {
  const planPath = resolve(options.planPath ?? join(PROJECT_ROOT, 'tests', 'samples', 'plan-sample-cn.json'));
  const outPath = resolve(options.outPath ?? join(PROJECT_ROOT, 'reports', 'writeback-live.json'));
  const receiptCode = options.receiptCode ?? 'RC-LIVE-0001';
  const token = 'live-check-scheduling-token';

  const standin = await startSchedulingStandin(receiptCode);
  try {
    const child = spawn(
      process.execPath,
      [join(PROJECT_ROOT, 'server', 'src', 'cli.ts'), 'writeback', '--plan', planPath, '--out', outPath],
      {
        cwd: PROJECT_ROOT,
        env: {
          ...process.env,
          OR_SCHEDULING_BASE_URL: standin.baseUrl,
          OR_SCHEDULING_TOKEN: token,
        },
      },
    );

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const exitCode = await new Promise<number>((resolve) => {
      child.on('close', (code) => resolve(code ?? -1));
    });

    return {
      requests: standin.requests,
      exit_code: exitCode,
      stdout,
      stderr,
      report_path: outPath,
      token,
      base_url: standin.baseUrl,
    };
  } finally {
    await standin.close();
  }
}
