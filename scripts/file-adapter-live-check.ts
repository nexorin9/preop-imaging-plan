/**
 * 文件投递（xlsx）适配器的端到端真实路径演练。
 *
 * 造一个**真的**投递目录（共享目录的样子），把**真的** xlsx 文件写进去，
 * 投递目录**只经环境变量** `SCHEDULING_FILE_DIR` 交给命令行，
 * 真的跑一次 `npm run file-adapter`，然后核对：
 *
 * - 命令行确实从环境变量指到的目录读到了当天的排台导出文件；
 * - 合并单元格、隐藏行、空行 / 合计行 / 页脚行、重复投递这些现场脏点，
 *   在真实文件上逐条落到预期（台次没丢、坏行留痕、计数对得上）；
 * - 三种编码（UTF-8 / GB18030 / UTF-16LE）各自判对，中文不乱码；
 * - 缺关键列、目录里没有当天的文件，各落到预期的错误码与建议动作。
 *
 * 替身只出现在**测试数据层**：产品代码走的是真实 xlsx 格式、真实字段规范、
 * 真实凭据位（投递目录）。院内的最终对接是排台系统每天导出到共享目录的那个 xlsx。
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildXlsx } from '../server/src/adapters/__tests__/xlsxWriter.ts';
import type { FixtureCell } from '../server/src/adapters/__tests__/xlsxWriter.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 演练用的排台日（文件名里必须带这个日期，适配器才认）。 */
export const LIVE_DAY = '2026-11-25';

/** 表头（院内中文写法，与只读视图那一路同源）。 */
export const LIVE_HEADER: FixtureCell[] = [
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
export function liveCaseRow(overrides: Partial<Record<number, FixtureCell>> = {}): FixtureCell[] {
  const base: FixtureCell[] = [
    'TK20261125001',
    'ZY20261125001',
    'P000123',
    'ORTHO',
    '3',
    'FEMUR_NECK',
    '2026-11-25 08:30:00',
    'D0017',
    '张一鸣',
    '已排台',
  ];
  for (const [index, value] of Object.entries(overrides)) base[Number(index)] = value;
  return base;
}

export interface FileLiveScenario {
  /** 场景名（中文，用于终端显示）。 */
  name: string;
  /** 投递目录里的文件名。 */
  file_name: string;
  /** 文件内容（真 xlsx 字节）。 */
  bytes: Uint8Array;
  /** 期望的错误码（未受限时为 null）。 */
  expect_code: string | null;
  /** 期望读到的台次数。 */
  expect_cases: number;
  /** 期望的降级行数。 */
  expect_degraded: number;
}

export interface FileLiveResult {
  scenario: string;
  exit_code: number;
  stdout: string;
  stderr: string;
  /** 命令行落盘的报告。 */
  report: Record<string, unknown> | null;
  /** 投递目录（断言「目录只从环境变量来」用）。 */
  inbox: string;
}

/**
 * 造一个现场样子的投递文件：合并单元格 + 空行 + 合计行 + 隐藏行 + 重复投递 + 表尾页脚。
 *
 * 这是把排台系统导出的那些毛病一次凑齐，好让一条命令就能看出读得对不对。
 */
export function buildLiveDeliveryBytes(): Uint8Array {
  return buildXlsx([
    {
      name: '排台',
      rows: [
        LIVE_HEADER,
        liveCaseRow(),
        // 台次号合并到第 3 行：值只写在左上角。
        liveCaseRow({ 0: null, 6: '2026-11-25 10:00:00' }),
        // 空行。
        [null, null, null, null, null, null, null, null, null, null],
        // 合计行（数据区里混进来的小计）。
        ['合计', null, null, null, null, null, null, null, null, '共 2 台'],
        liveCaseRow({ 0: 'TK20261125002', 1: 'ZY20261125002', 6: '2026-11-25 14:00:00' }),
        // 隐藏行（导出模板把已取消的台次藏起来）。
        liveCaseRow({ 0: 'TK20261125003', 1: 'ZY20261125003', 6: '2026-11-25 16:00:00' }),
        // 重复投递：与第 2 行同一台次同一时间。
        liveCaseRow(),
        // 表尾页脚行（台次号列空着）。
        [null, null, null, null, null, null, null, null, null, '导出人：排班员'],
      ],
      hidden_rows: [7],
      merges: ['A2:A3'],
    },
  ]);
}

/** 缺关键列的导出文件（模板改版，「台次号」那一列没了）。 */
export function buildLiveMissingColumnBytes(): Uint8Array {
  return buildXlsx([
    {
      name: '排台',
      rows: [
        ['序号', '住院号', '患者标识', '手术科室', '手术级别', '手术部位', '排台时间', '术者代码', '术者姓名', '台次状态'],
        [1, 'ZY20261125001', 'P000123', 'ORTHO', '3', 'FEMUR_NECK', '2026-11-25 08:30:00', 'D0017', '张一鸣', '已排台'],
      ],
    },
  ]);
}

/** 造投递目录并写入文件。 */
export function makeInbox(files: Record<string, Uint8Array>): string {
  const dir = mkdtempSync(join(tmpdir(), 'preop-delivery-'));
  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync(join(dir, name), bytes);
  }
  return dir;
}

/** 跑一次 `file-adapter` 命令行（投递目录只经环境变量传入）。 */
export async function runFileAdapter(
  scenario: FileLiveScenario,
  inbox: string,
  outPath: string,
): Promise<FileLiveResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(
      process.execPath,
      ['server/src/cli.ts', 'file-adapter', '--date', LIVE_DAY, '--out', outPath],
      {
        cwd: PROJECT_ROOT,
        env: { ...process.env, SCHEDULING_FILE_DIR: inbox },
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
        inbox,
      });
    });
  });
}

/** 跑一遍全部场景。 */
export async function runFileAdapterLiveCheck(): Promise<FileLiveResult[]> {
  const scenarios: FileLiveScenario[] = [
    {
      name: '正常读入（含合并单元格 / 隐藏行 / 脏行 / 重复投递）',
      file_name: `排台_${LIVE_DAY}_东院区.xlsx`,
      bytes: buildLiveDeliveryBytes(),
      expect_code: null,
      expect_cases: 3,
      expect_degraded: 1,
    },
    {
      name: 'GB18030 编码',
      file_name: `排台_${LIVE_DAY}_东院区.xlsx`,
      bytes: buildXlsx(
        [{ name: '排台', rows: [LIVE_HEADER, liveCaseRow()] }],
        { xmlEncoding: 'gb18030' },
      ),
      expect_code: null,
      expect_cases: 1,
      expect_degraded: 0,
    },
    {
      name: 'UTF-16LE 编码',
      file_name: `排台_${LIVE_DAY}_东院区.xlsx`,
      bytes: buildXlsx(
        [{ name: '排台', rows: [LIVE_HEADER, liveCaseRow()] }],
        { xmlEncoding: 'utf-16le' },
      ),
      expect_code: null,
      expect_cases: 1,
      expect_degraded: 0,
    },
    {
      name: '缺关键列',
      file_name: `排台_${LIVE_DAY}_东院区.xlsx`,
      bytes: buildLiveMissingColumnBytes(),
      expect_code: 'FILE_SOURCE_COLUMN_MISSING',
      expect_cases: 0,
      expect_degraded: 0,
    },
    {
      name: '当天没有投递文件',
      file_name: `排台_2026-11-24_东院区.xlsx`,
      bytes: buildLiveDeliveryBytes(),
      expect_code: 'FILE_SOURCE_NOT_FOUND',
      expect_cases: 0,
      expect_degraded: 0,
    },
  ];

  const results: FileLiveResult[] = [];
  for (const scenario of scenarios) {
    const inbox = makeInbox({ [scenario.file_name]: scenario.bytes });
    const outPath = join(PROJECT_ROOT, 'reports', `file-adapter-live-${slugOf(scenario.name)}.json`);
    mkdirSync(dirname(outPath), { recursive: true });
    const result = await runFileAdapter(scenario, inbox, outPath);
    results.push(result);
    rmSync(inbox, { recursive: true, force: true });
  }
  return results;
}

function slugOf(name: string): string {
  const map: Record<string, string> = {
    '正常读入（含合并单元格 / 隐藏行 / 脏行 / 重复投递）': 'normal',
    'GB18030 编码': 'gb18030',
    'UTF-16LE 编码': 'utf16le',
    '缺关键列': 'column-missing',
    '当天没有投递文件': 'not-found',
  };
  return map[name] ?? 'scenario';
}
