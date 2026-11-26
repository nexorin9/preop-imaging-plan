/**
 * 条款闸口的端到端真实路径演练。
 *
 * 起一个本地「排台系统」替身（真实 HTTP），把地址与令牌**通过环境变量**交给命令行，
 * 真的跑一次 `npm run writeback`，然后核对排台侧收到的请求数：
 *
 * - **合规方案**：闸口放行 → 排台侧收到 1 次 POST → 命令行退出码 0；
 * - **不合规方案**（确认人不是本台次术者 / 夹带患者可识别明细）：
 *   闸口拒判 → 排台侧收到 **0 次** 请求 → 命令行退出码 1，
 *   报告里逐条写明「哪一条不合规、缺什么、依据哪份文件哪条条款」。
 *
 * 替身只出现在**测试数据层**：产品代码走的是真实协议、真实路径、真实凭据位；
 * 这里验证的是**闸口接在出站请求之前**这条工程事实。
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface GateRecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface GateLiveCheckResult {
  /** 排台侧收到的请求（按发起顺序）。 */
  requests: GateRecordedRequest[];
  /** 命令行退出码。 */
  exit_code: number;
  stdout: string;
  stderr: string;
  /** 命令行落盘的报告路径。 */
  report_path: string;
  /** 本次使用的令牌。 */
  token: string;
  base_url: string;
}

export interface GateLiveCheckOptions {
  /** 方案文件路径。 */
  planPath: string;
  /** 报告落盘路径。 */
  outPath?: string;
  /** 台次上下文文件路径（术者、身份锚点）。 */
  casePath?: string;
  /** 排台侧回执号。 */
  receiptCode?: string;
}

/** 起一个本地排台替身，返回地址与收到的请求。 */
export async function startStandin(receiptCode: string): Promise<{
  baseUrl: string;
  requests: GateRecordedRequest[];
  close: () => Promise<void>;
}> {
  const requests: GateRecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ receipt_code: receiptCode, accepted_at: '2026-11-24T10:00:00+08:00' }),
      );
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

/**
 * 造一份**不合规**的方案样例：把确认人换成不是本台次术者的工号。
 *
 * 这是现场真会出的事：术前讨论换人代确认，方案却还挂着上一位术者的确认。
 */
export function makeNonConfirmingPlan(basePath: string): string {
  const raw = JSON.parse(readFileSync(basePath, 'utf8')) as Record<string, unknown>;
  raw.confirmed_by = 'D0321';
  const dir = mkdtempSync(join(tmpdir(), 'preop-rules-gate-'));
  const out = join(dir, 'plan-not-confirmed-by-surgeon.json');
  writeFileSync(out, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  return out;
}

/** 跑一次写回命令行（凭据只经环境变量传入）。 */
export async function runGateLiveCheck(
  options: GateLiveCheckOptions,
): Promise<GateLiveCheckResult> {
  const outPath = resolve(options.outPath ?? join(PROJECT_ROOT, 'reports', 'rules-gate-live.json'));
  const receiptCode = options.receiptCode ?? 'RC-GATE-0001';
  const token = 'gate-live-check-scheduling-token';

  const standin = await startStandin(receiptCode);
  try {
    const args = [
      join(PROJECT_ROOT, 'server', 'src', 'cli.ts'),
      'writeback',
      '--plan',
      options.planPath,
      '--out',
      outPath,
    ];
    if (options.casePath) {
      args.push('--case', options.casePath);
    }
    const child = spawn(process.execPath, args, {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        OR_SCHEDULING_BASE_URL: standin.baseUrl,
        OR_SCHEDULING_TOKEN: token,
      },
    });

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
