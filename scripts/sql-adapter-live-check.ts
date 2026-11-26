/**
 * 只读 SQL 视图适配器的端到端真实路径演练。
 *
 * 起一个本地「院内 HIS / 手麻只读视图」替身（**真实 MySQL 协议**），
 * 把连接信息**通过环境变量**交给命令行，真的跑一次 `npm run sql-adapter`，然后核对：
 *
 * - 命令行确实用环境变量里的账号口令连上了（替身侧认证通过才发列）；
 * - 探视图结构 → 按时间窗取数 → 走同一条归一化管线；
 * - 口令**不出现在**命令行输出、报告产物与日志里；
 * - 四条现场失败路径各自落到预期的错误码与建议动作。
 *
 * 替身只出现在**测试数据层**：产品代码走的是真实协议、真实字段规范、真实凭据位。
 * 院内的最终对接是 `HIS_DB_*` 指向的真实只读视图（本环境无法直连，未实连范围见 progress.txt）。
 */

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startMysqlStub } from '../server/src/adapters/__tests__/mysqlServerStub.ts';
import type { StubRow } from '../server/src/adapters/__tests__/mysqlServerStub.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 视图列名（院内常见中文写法）。 */
export const LIVE_VIEW_COLUMNS = [
  '台次号',
  '住院号',
  '患者标识',
  '手术科室',
  '手术级别',
  '手术部位',
  '排台时间',
  '术者代码',
  '术者姓名',
  '台次状态',
];

/** 一条正常台次（脱敏）。 */
export const LIVE_VIEW_ROW: StubRow = {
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
};

/** 演练用的口令（只经环境变量传入，不打印）。 */
export const LIVE_DB_PASSWORD = 'live-check-readonly-password';

export interface SqlLiveScenario {
  /** 场景名（中文，用于终端显示）。 */
  name: string;
  /** 产物文件名用的短标识（ASCII）。 */
  slug: string;
  /** 视图列名。 */
  columns?: string[];
  /** 视图数据行。 */
  rows?: StubRow[];
  /** 错误规则（命中即回错误包）。 */
  errors?: Array<{ match: RegExp; errno: number; sqlState: string; message: string }>;
  /** 客户端字符集。 */
  charset?: string;
  /** 期望的错误码（未受限时为 null）。 */
  expect_code: string | null;
}

export interface SqlLiveResult {
  scenario: string;
  exit_code: number;
  stdout: string;
  stderr: string;
  /** 命令行落盘的报告。 */
  report: Record<string, unknown> | null;
  /** 替身侧收到的语句。 */
  statements: string[];
  /** 本次使用的口令（仅供断言「口令没出现在任何产物里」，不打印）。 */
  password: string;
}

/** 跑一次 `sql-adapter` 命令行（连接信息只经环境变量传入）。 */
async function runSqlAdapter(
  scenario: SqlLiveScenario,
  outPath: string,
): Promise<SqlLiveResult> {
  const stub = await startMysqlStub({
    columns: scenario.columns ?? LIVE_VIEW_COLUMNS,
    rows: scenario.rows ?? [LIVE_VIEW_ROW],
    errors: scenario.errors,
    password: LIVE_DB_PASSWORD,
  });
  try {
    const child = spawn(
      process.execPath,
      [join(PROJECT_ROOT, 'server', 'src', 'cli.ts'), 'sql-adapter', '--date', '2026-11-25', '--out', outPath],
      {
        cwd: PROJECT_ROOT,
        env: {
          ...process.env,
          HIS_DB_HOST: stub.host,
          HIS_DB_PORT: String(stub.port),
          HIS_DB_NAME: 'his_db',
          HIS_DB_USER: 'or_reader',
          HIS_DB_PASSWORD: LIVE_DB_PASSWORD,
          HIS_DB_CHARSET: scenario.charset ?? 'utf8mb4',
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
    const exitCode = await new Promise<number>((resolvePromise) => {
      child.on('close', (code) => resolvePromise(code ?? -1));
    });

    let report: Record<string, unknown> | null = null;
    try {
      report = JSON.parse(readFileSync(outPath, 'utf8')) as Record<string, unknown>;
    } catch {
      report = null;
    }

    return {
      scenario: scenario.name,
      exit_code: exitCode,
      stdout,
      stderr,
      report,
      statements: [...stub.statements],
      password: LIVE_DB_PASSWORD,
    };
  } finally {
    await stub.close();
  }
}

/** 四个场景：正常读入 + 三条现场失败路径。 */
export const LIVE_SCENARIOS: SqlLiveScenario[] = [
  { name: '正常读入', slug: 'ok', expect_code: null },
  {
    name: '权限不足',
    slug: 'permission-denied',
    expect_code: 'HIS_SQL_PERMISSION_DENIED',
    errors: [
      {
        match: /SELECT .* FROM `v_or_case`/i,
        errno: 1142,
        sqlState: '42000',
        message: "SELECT command denied to user 'or_reader'@'10.0.0.8' for table 'v_or_case'",
      },
    ],
  },
  {
    name: '关键列改名',
    slug: 'column-missing',
    expect_code: 'HIS_SQL_COLUMN_MISSING',
    columns: LIVE_VIEW_COLUMNS.filter((column) => column !== '台次号'),
  },
  {
    name: '客户端编码非 UTF-8',
    slug: 'gbk-encoding',
    expect_code: null,
    charset: 'gbk',
    rows: [
      LIVE_VIEW_ROW,
      { ...LIVE_VIEW_ROW, 台次号: 'TK20261125002', 术者姓名: Buffer.from([0xff, 0xfe, 0x41]) },
    ],
  },
];

/** 逐场景跑一遍，返回每个场景的结果。 */
export async function runSqlAdapterLiveCheck(
  options: { outDir?: string } = {},
): Promise<SqlLiveResult[]> {
  const outDir = options.outDir ?? join(PROJECT_ROOT, 'reports');
  const results: SqlLiveResult[] = [];
  for (const scenario of LIVE_SCENARIOS) {
    // 正常读入这一场落到规范路径，发布产物里的 reports/sql-adapter.json 就是它。
    const outPath =
      scenario.name === '正常读入'
        ? join(outDir, 'sql-adapter.json')
        : join(outDir, `sql-adapter-live-${scenario.slug}.json`);
    results.push(await runSqlAdapter(scenario, outPath));
  }
  return results;
}
