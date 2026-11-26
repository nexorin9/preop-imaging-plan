/**
 * 排台正式接口（REST）适配器的端到端真实路径演练。
 *
 * 起一个**真的** HTTP 服务（`node:http`），按排台厂商的真实接口形状应答
 * `GET /api/v1/surgery-cases?date=…&page=…&pageSize=…`，
 * 然后真的跑一次 `npm run rest-adapter`，核对：
 *
 * - 请求真的打到了 HTTP 服务的 `/api/v1/surgery-cases`，并带上了 Bearer 令牌；
 * - 两种响应形状（顶层数组 / `{items,total}` 分页包装）都吃得下；
 * - 中英混用列名归一后与只读视图、文件投递两路**逐字段相等**；
 * - 分页按 `total` 翻页，翻页参数真的带上了；
 * - 空结果是空态（不是错误）；
 * - 401 / 5xx / 响应认不出 各落到预期的错误码与建议动作。
 *
 * 替身只出现在**测试数据层**：产品代码走的是真实 HTTP、真实 REST 路径、
 * 真实字段规范、真实凭据位（环境变量）。院内的最终对接就是排台系统那个 REST 接口。
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 演练用的排台日。 */
export const LIVE_DAY = '2026-11-25';

/** 演练用的排台令牌（只经环境变量传给子进程）。 */
export const LIVE_TOKEN = 'live-scheduling-token-9f2c';

/** 英文驼峰写法的台次（排台厂商 A 的形状）。 */
export const EN_ROWS: Array<Record<string, unknown>> = [
  {
    caseId: 'TK20261125001',
    encounterNo: 'ZY20261125001',
    patientId: 'P000123',
    deptCode: 'ORTHO',
    operationLevel: '3',
    bodyPart: 'FEMUR_NECK',
    scheduledAt: '2026-11-25 08:30:00',
    surgeonCode: 'D0017',
    surgeonName: '张一鸣',
    caseStatus: '已排台',
  },
  {
    caseId: 'TK20261125002',
    encounterNo: 'ZY20261125002',
    patientId: 'P000124',
    deptCode: 'ORTHO',
    operationLevel: '3',
    bodyPart: 'TIBIA_PROX',
    scheduledAt: '2026-11-25 10:00:00',
    surgeonCode: 'D0017',
    surgeonName: '张一鸣',
    caseStatus: '已排台',
  },
];

/** 中文写法的台次（排台厂商 B 的形状，与只读视图 / 文件投递同一批事实）。 */
export const CN_ROWS: Array<Record<string, unknown>> = [
  {
    台次号: 'TK20261125001',
    住院号: 'ZY20261125001',
    患者标识: 'P000123',
    手术科室: 'ORTHO',
    手术级别: '3',
    手术部位: 'FEMUR_NECK',
    排台时间: '2026-11-25 08:30:00',
    术者代码: 'D0017',
    术者姓名: '张一鸣',
    台次状态: '已排台',
  },
];

/** 一个演练场景。 */
export interface RestLiveScenario {
  /** 场景名（中文，用于终端显示）。 */
  name: string;
  /** 服务端对台次接口的应答方式。 */
  respond: 'paged' | 'array' | 'empty' | 'unauthorized' | 'server_error' | 'html';
  /** 期望的错误码（未受限时为 null）。 */
  expect_code: string | null;
  /** 期望读到的台次数。 */
  expect_cases: number;
  /** 期望的降级行数。 */
  expect_degraded: number;
  /** 期望翻的页数。 */
  expect_pages: number | null;
}

/** 演练场景表。 */
export const LIVE_SCENARIOS: RestLiveScenario[] = [
  {
    name: '分页包装（{items,total}）· 英文列名',
    respond: 'paged',
    expect_code: null,
    expect_cases: 2,
    expect_degraded: 0,
    expect_pages: 2,
  },
  {
    name: '顶层数组 · 中文列名',
    respond: 'array',
    expect_code: null,
    expect_cases: 1,
    expect_degraded: 0,
    expect_pages: 1,
  },
  {
    name: '当天没有排台（空结果不是错误）',
    respond: 'empty',
    expect_code: null,
    expect_cases: 0,
    expect_degraded: 0,
    expect_pages: 1,
  },
  {
    name: '401 未授权',
    respond: 'unauthorized',
    expect_code: 'SCHEDULING_API_UNAUTHORIZED',
    expect_cases: 0,
    expect_degraded: 0,
    expect_pages: null,
  },
  {
    name: '5xx 排台侧报错',
    respond: 'server_error',
    expect_code: 'SCHEDULING_API_SERVER_ERROR',
    expect_cases: 0,
    expect_degraded: 0,
    expect_pages: null,
  },
  {
    name: '响应认不出（HTML 错误页）',
    respond: 'html',
    expect_code: 'SCHEDULING_API_BAD_RESPONSE',
    expect_cases: 0,
    expect_degraded: 0,
    expect_pages: null,
  },
];

/** 起一个真的排台接口替身服务。 */
export interface SchedulingStub {
  /** 服务根地址。 */
  baseUrl: string;
  /** 收到的请求（地址 + 请求头）。 */
  requests: Array<{ url: string; authorization: string | null }>;
  /** 关掉服务。 */
  close: () => Promise<void>;
}

export async function startSchedulingStub(scenario: RestLiveScenario): Promise<SchedulingStub> {
  const requests: Array<{ url: string; authorization: string | null }> = [];

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '';
    requests.push({
      url,
      authorization: req.headers.authorization ?? null,
    });

    const send = (status: number, body: string, contentType = 'application/json'): void => {
      res.writeHead(status, { 'Content-Type': contentType });
      res.end(body);
    };

    if (!url.startsWith('/api/v1/surgery-cases')) {
      send(404, JSON.stringify({ message: 'no such endpoint' }));
      return;
    }

    // 令牌必须带上：这是本演练要守的「凭据位」纪律。
    if (req.headers.authorization !== `Bearer ${LIVE_TOKEN}`) {
      send(401, JSON.stringify({ message: 'token invalid' }));
      return;
    }

    switch (scenario.respond) {
      case 'unauthorized':
        send(401, JSON.stringify({ message: 'token expired' }));
        return;
      case 'server_error':
        send(503, JSON.stringify({ message: 'busy' }));
        return;
      case 'html':
        send(200, '<html><body>502 Bad Gateway</body></html>', 'text/html');
        return;
      case 'empty':
        send(200, JSON.stringify({ items: [], total: 0 }));
        return;
      case 'array':
        send(200, JSON.stringify(CN_ROWS));
        return;
      case 'paged':
      default: {
        const parsed = new URL(url, 'http://localhost');
        const page = Number.parseInt(parsed.searchParams.get('page') ?? '1', 10);
        // 服务端每页只给 1 条（真实厂商常见的默认页长就是很小）：
        // 第一页 1 条、第二页 1 条，正好逼出「按 total 翻页」这条路径。
        const serverPageSize = 1;
        const start = (page - 1) * serverPageSize;
        const items = EN_ROWS.slice(start, start + serverPageSize);
        send(200, JSON.stringify({ items, total: EN_ROWS.length }));
        return;
      }
    }
  });

  await new Promise<void>((resolvePromise) => {
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
      }),
  };
}

/** 跑一次 `rest-adapter` 命令行（地址与令牌只经环境变量传入）。 */
export interface RestLiveResult {
  scenario: string;
  exit_code: number;
  stdout: string;
  stderr: string;
  /** 命令行落盘的报告。 */
  report: Record<string, unknown> | null;
  /** 替身服务收到的请求。 */
  requests: Array<{ url: string; authorization: string | null }>;
}

export async function runRestAdapter(
  scenario: RestLiveScenario,
  stub: SchedulingStub,
  outPath: string,
): Promise<RestLiveResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(
      process.execPath,
      ['server/src/cli.ts', 'rest-adapter', '--date', LIVE_DAY, '--out', outPath],
      {
        cwd: PROJECT_ROOT,
        env: {
          ...process.env,
          OR_SCHEDULING_BASE_URL: stub.baseUrl,
          OR_SCHEDULING_TOKEN: LIVE_TOKEN,
          OR_SCHEDULING_TRUSTED_ROOT: stub.baseUrl,
          OR_SCHEDULING_API_MAX_RETRIES: '1',
          OR_SCHEDULING_API_RETRY_BASE_MS: '10',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('close', (code) => {
      let report: Record<string, unknown> | null = null;
      try {
        report = JSON.parse(readFileSync(outPath, 'utf8')) as Record<string, unknown>;
      } catch {
        report = null;
      }
      resolvePromise({
        scenario: scenario.name,
        exit_code: code ?? -1,
        stdout,
        stderr,
        report,
        requests: stub.requests,
      });
    });
  });
}

/** 跑一遍全部场景。 */
export async function runRestAdapterLiveCheck(): Promise<RestLiveResult[]> {
  const results: RestLiveResult[] = [];
  for (const scenario of LIVE_SCENARIOS) {
    const stub = await startSchedulingStub(scenario);
    const outPath = join(PROJECT_ROOT, 'reports', `rest-adapter-live-${slugOf(scenario.name)}.json`);
    mkdirSync(dirname(outPath), { recursive: true });
    try {
      const result = await runRestAdapter(scenario, stub, outPath);
      results.push(result);
    } finally {
      await stub.close();
      rmSync(outPath, { force: true });
    }
  }
  return results;
}

function slugOf(name: string): string {
  const map: Record<string, string> = {
    '分页包装（{items,total}）· 英文列名': 'paged',
    '顶层数组 · 中文列名': 'array',
    '当天没有排台（空结果不是错误）': 'empty',
    '401 未授权': 'unauthorized',
    '5xx 排台侧报错': 'server-error',
    '响应认不出（HTML 错误页）': 'html',
  };
  return map[name] ?? 'scenario';
}
