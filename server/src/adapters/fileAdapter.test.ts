/**
 * 文件投递（xlsx）适配器的单测。
 *
 * 全部对着**真 xlsx 文件**跑：夹具由 `__tests__/xlsxWriter.ts` 按 OOXML 规范写出来
 * （真 ZIP 容器、真共享字符串表、真合并区域、真隐藏行），落到临时目录后由适配器读。
 * 不是内存里捏对象——捏对象测不到「合并单元格里值只写在左上角」这种真结构。
 *
 * 覆盖的现场脏点（与 spec.md §8「文件投递（补充）」一栏一一对应）：
 * 合并单元格 / 编码嗅探（UTF-8、GB18030、UTF-16LE）/ 脏行 / 隐藏行 / 重复投递 / 缺关键列。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  SchedulingFileAdapter,
  parseDeliveryFileName,
  isDeliveryFileName,
  readSchedulingFileConfig,
  detectHeader,
} from './fileAdapter.ts';
import type { SchedulingFileDiagnostics } from './fileAdapter.ts';
import { buildDelimitedText, buildXlsx, excelSerial } from './__tests__/xlsxWriter.ts';
import type { FixtureCell } from './__tests__/xlsxWriter.ts';

const RANGE = { from: '2026-11-25T00:00:00+08:00', to: '2026-11-26T00:00:00+08:00' };

/** 表头（院内中文写法，与只读视图那一路同源）。 */
const HEADER = ['台次号', '住院号', '患者标识', '手术科室', '手术级别', '手术部位', '排台时间', '术者代码', '术者姓名', '台次状态'];

/** 一条正常台次的单元格（顺序同 HEADER）。 */
function caseRow(overrides: Partial<Record<number, FixtureCell>> = {}): FixtureCell[] {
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

/** 建一个临时投递目录，写入若干文件，返回目录与清理函数。 */
function withInbox(files: Record<string, Uint8Array>): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'preop-file-'));
  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync(join(dir, name), bytes);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 拿诊断（适配器把诊断挂在结果上）。 */
function diagnosticsOf(result: unknown): SchedulingFileDiagnostics {
  return (result as { diagnostics: SchedulingFileDiagnostics }).diagnostics;
}

/* ------------------------------------------------------------------ *
 * 文件名约定
 * ------------------------------------------------------------------ */

test('文件名约定：前缀 + 日期 + 院区，日期认不出来就不是投递文件', () => {
  const parsed = parseDeliveryFileName('排台_2026-11-25_东院区.xlsx');
  assert.equal(parsed.date, '2026-11-25');
  assert.equal(parsed.campus, '东院区');
  assert.equal(parsed.prefix, '排台');
  assert.equal(parsed.extension, 'xlsx');
  assert.equal(isDeliveryFileName('排台_2026-11-25_东院区.xlsx'), true);

  // 日期后面紧跟标题（没有分隔符）不算院区。
  const noCampus = parseDeliveryFileName('2026-11-25排台表.xlsx');
  assert.equal(noCampus.date, '2026-11-25');
  assert.equal(noCampus.campus, null);

  // 没有日期的文件名不参与投递（免得把别的表读进来）。
  assert.equal(isDeliveryFileName('排班表.xlsx'), false);
  assert.equal(isDeliveryFileName('排台_2026-11-25_东院区.pdf'), false);
});

test('投递目录配置只从环境变量读，缺目录就报缺哪个变量', () => {
  const missing = readSchedulingFileConfig({});
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.code, 'FILE_SOURCE_CONFIG');
    assert.deepEqual(missing.missing, ['SCHEDULING_FILE_DIR']);
  }

  const ok = readSchedulingFileConfig({
    SCHEDULING_FILE_DIR: '/shared/scheduling',
    SCHEDULING_FILE_CAMPUS: '东院区',
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.config.dir, '/shared/scheduling');
    assert.equal(ok.config.campus, '东院区');
    assert.equal(ok.config.inherit_case_id, true);
  }
});

/* ------------------------------------------------------------------ *
 * 正常读入
 * ------------------------------------------------------------------ */

test('正常读入：xlsx 台次归一成 CaseRecord，列名走别名表', async () => {
  const inbox = withInbox({
    '排台_2026-11-25_东院区.xlsx': buildXlsx([
      { name: '排台', rows: [HEADER as FixtureCell[], caseRow()] },
    ]),
  });
  try {
    const adapter = new SchedulingFileAdapter({
      env: { SCHEDULING_FILE_DIR: inbox.dir },
      now: () => '2026-11-25T08:00:00+08:00',
    });
    const result = await adapter.fetchCases(RANGE);

    assert.equal(result.source, 'scheduling_xlsx');
    assert.equal(result.source_restricted, false);
    assert.equal(result.cases.length, 1);
    assert.equal(result.degraded.length, 0);
    assert.equal(result.cases[0].case_id, 'TK20261125001');
    assert.equal(result.cases[0].encounter_no, 'ZY20261125001');
    assert.equal(result.cases[0].scheduled_at, '2026-11-25T08:30:00+08:00');
    assert.equal(result.cases[0].status, 'scheduled');
    assert.equal(result.cases[0].surgeon_name, '张一鸣');
    assert.equal(result.cases[0].dept_code, 'ORTHO');

    const diagnostics = diagnosticsOf(result);
    assert.equal(diagnostics.files.length, 1);
    assert.equal(diagnostics.files[0].charset, 'UTF-8');
    assert.equal(diagnostics.files[0].sheet_name, '排台');
    assert.equal(diagnostics.files[0].rejected, false);
  } finally {
    inbox.cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * 合并单元格
 * ------------------------------------------------------------------ */

test('合并单元格：台次号那列被合并时，值向下填到每一行，不丢台次', async () => {
  const inbox = withInbox({
    '排台_2026-11-25_东院区.xlsx': buildXlsx([
      {
        name: '排台',
        rows: [
          HEADER as FixtureCell[],
          // 台次号合并到第 3 行：值只写在左上角（第 2 行），第 3 行的台次号格是空的。
          caseRow(),
          caseRow({ 0: null, 6: '2026-11-25 10:00:00' }),
        ],
        merges: ['A2:A3'],
      },
    ]),
  });
  try {
    const adapter = new SchedulingFileAdapter({ env: { SCHEDULING_FILE_DIR: inbox.dir } });
    const result = await adapter.fetchCases(RANGE);

    // 两行都读出台次，且台次号来自合并区的左上角。
    assert.equal(result.cases.length, 2);
    assert.equal(result.degraded.length, 0);
    assert.equal(result.cases[0].case_id, 'TK20261125001');
    assert.equal(result.cases[1].case_id, 'TK20261125001');
    assert.equal(result.cases[0].scheduled_at, '2026-11-25T08:30:00+08:00');
    assert.equal(result.cases[1].scheduled_at, '2026-11-25T10:00:00+08:00');

    const diagnostics = diagnosticsOf(result);
    assert.equal(diagnostics.files[0].stats.merged_ranges, 1);
    // 合并填充已经补上了台次号，不需要再走「继承上一非空值」。
    assert.equal(diagnostics.files[0].stats.inherited_case_id_rows, 0);
  } finally {
    inbox.cleanup();
  }
});

test('台次号列没写合并区域但留了空格时按「继承上一非空值」补；住院号不同的不继承', async () => {
  const inbox = withInbox({
    '排台_2026-11-25_东院区.xlsx': buildXlsx([
      {
        name: '排台',
        rows: [
          HEADER as FixtureCell[],
          caseRow(),
          // 同一台次的两行：台次号留空（导出时做了视觉合并但没写合并区域）。
          caseRow({ 0: null, 6: '2026-11-25 10:00:00' }),
          // 另一台手术：台次号留空、住院号也不同 → 不该继承上一行的台次号。
          caseRow({ 0: null, 1: 'ZY20261125002', 6: '2026-11-25 12:00:00' }),
        ],
      },
    ]),
  });
  try {
    const adapter = new SchedulingFileAdapter({ env: { SCHEDULING_FILE_DIR: inbox.dir } });
    const result = await adapter.fetchCases(RANGE);

    const diagnostics = diagnosticsOf(result);
    assert.equal(diagnostics.files[0].stats.inherited_case_id_rows, 1);

    const inherited = result.cases.find((record) => record.scheduled_at === '2026-11-25T10:00:00+08:00');
    assert.ok(inherited, '继承台次号的那一行应当读出台次');
    assert.equal(inherited.case_id, 'TK20261125001');

    // 住院号不同的那一行不继承 → 台次号缺 → 该行降级并留痕，不静默挂到别人的台次上。
    const other = result.cases.find((record) => record.scheduled_at === '2026-11-25T12:00:00+08:00');
    assert.equal(other, undefined);
    assert.equal(result.degraded.length, 1);
    assert.equal(result.degraded[0].code, 'CASE_ROW_MISSING_FIELD');
    assert.equal(result.degraded[0].row_number, 4);
  } finally {
    inbox.cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * 编码嗅探（三条）
 * ------------------------------------------------------------------ */

test('编码嗅探一：GB18030 编码的 xlsx 按字节嗅探出来，中文不乱码', async () => {
  const inbox = withInbox({
    '排台_2026-11-25_东院区.xlsx': buildXlsx(
      [{ name: '排台', rows: [HEADER as FixtureCell[], caseRow()] }],
      { xmlEncoding: 'gb18030' },
    ),
  });
  try {
    const adapter = new SchedulingFileAdapter({ env: { SCHEDULING_FILE_DIR: inbox.dir } });
    const result = await adapter.fetchCases(RANGE);

    assert.equal(result.source_restricted, false);
    assert.equal(result.cases.length, 1);
    assert.equal(result.cases[0].surgeon_name, '张一鸣');

    const diagnostics = diagnosticsOf(result);
    assert.equal(diagnostics.files[0].charset, 'GB18030');
    assert.match(diagnostics.files[0].charset_reason, /GB18030/);
  } finally {
    inbox.cleanup();
  }
});

test('编码嗅探二：UTF-16LE 编码的 xlsx 按 0x00 字节规律判出来', async () => {
  const inbox = withInbox({
    '排台_2026-11-25_东院区.xlsx': buildXlsx(
      [{ name: '排台', rows: [HEADER as FixtureCell[], caseRow()] }],
      { xmlEncoding: 'utf-16le' },
    ),
  });
  try {
    const adapter = new SchedulingFileAdapter({ env: { SCHEDULING_FILE_DIR: inbox.dir } });
    const result = await adapter.fetchCases(RANGE);

    assert.equal(result.source_restricted, false);
    assert.equal(result.cases.length, 1);
    assert.equal(result.cases[0].surgeon_name, '张一鸣');

    const diagnostics = diagnosticsOf(result);
    assert.equal(diagnostics.files[0].charset, 'UTF-16LE');
  } finally {
    inbox.cleanup();
  }
});

test('编码嗅探三：UTF-8 BOM 的分隔符文本（改名成 .xlsx 的 CSV）按 BOM 判出来', async () => {
  const inbox = withInbox({
    '排台_2026-11-25_东院区.xlsx': buildDelimitedText(
      [HEADER, ['TK20261125001', 'ZY20261125001', 'P000123', 'ORTHO', '3', 'FEMUR_NECK', '2026-11-25 08:30:00', 'D0017', '张一鸣', '已排台']],
      { encoding: 'utf-8', bom: true },
    ),
  });
  try {
    const adapter = new SchedulingFileAdapter({ env: { SCHEDULING_FILE_DIR: inbox.dir } });
    const result = await adapter.fetchCases(RANGE);

    assert.equal(result.source_restricted, false);
    assert.equal(result.cases.length, 1);
    assert.equal(result.cases[0].case_id, 'TK20261125001');

    const diagnostics = diagnosticsOf(result);
    assert.equal(diagnostics.files[0].container, 'text');
    assert.equal(diagnostics.files[0].charset, 'UTF-8');
    assert.match(diagnostics.files[0].charset_reason, /BOM/);
  } finally {
    inbox.cleanup();
  }
});

test('编码嗅探失败：既不是 UTF-8 也不是 GB18030 时整批拒收，并回报第几个字节解不开', async () => {
  // 造一段非法字节：UTF-8 解不开、GB18030 也解不开（0xFF 后面跟的不是合法双字节组合）。
  const broken = new Uint8Array([0x3c, 0x3f, 0x78, 0x6d, 0x6c, 0x20, 0xff, 0xfe, 0xfd, 0xfc, 0x00]);
  const inbox = withInbox({ '排台_2026-11-25_东院区.xlsx': broken });
  try {
    const adapter = new SchedulingFileAdapter({ env: { SCHEDULING_FILE_DIR: inbox.dir } });
    const result = await adapter.fetchCases(RANGE);

    assert.equal(result.source_restricted, true);
    assert.equal(result.cases.length, 0);
    assert.equal(result.restriction?.code, 'FILE_SOURCE_BAD_CHARSET');
    assert.match(result.restriction?.message ?? '', /字节/);
    assert.match(result.restriction?.detail ?? '', /字节|原值/);
  } finally {
    inbox.cleanup();
  }
});

test('显式配置字符集：GB18030 字节恰好也是合法 UTF-8 时，按配置读才对，不按猜的读', async () => {
  // 这是现场最难缠的一种：某些汉字的 GB18030 字节**同时是合法 UTF-8**
  // （「陆」= 0xC1 0xC6、「石」= 0xCA 0xD0），于是按 UTF-8 严格解码整段成立，
  // 嗅探判成 UTF-8，中文读出来是「һ֣лФ」这种看不出错的东西——
  // 没有替换字符、没有异常，脏数据就这么进库了。
  //
  // 院内排班员知道自家导出系统写的是 GB18030，配置 `SCHEDULING_FILE_CHARSET` 后按它读。
  // 表头用英文写法，让整个文件（除术者姓名外）都落在 ASCII 上，
  // 这样「按 UTF-8 解得开」这个前提才成立，测试才打得到点上。
  const EN_HEADER = [
    'case_id', 'encounter_no', 'patient_id', 'dept_code', 'operation_level',
    'body_part', 'scheduled_at', 'surgeon_code', 'surgeon_name', 'status',
  ];
  const EN_ROW = [
    'TK20261125001', 'ZY20261125001', 'P000123', 'ORTHO', '3',
    'FEMUR_NECK', '2026-11-25 08:30:00', 'D0017', '陆石', 'scheduled',
  ];
  const bytes = buildDelimitedText([EN_HEADER, EN_ROW], { encoding: 'gb18030' });

  const inbox = withInbox({ '排台_2026-11-25_东院区.xlsx': bytes });
  try {
    // 不配：嗅探按 UTF-8 判（字节确实合法），中文读成乱码但**没有报错**。
    const sniffed = new SchedulingFileAdapter({ env: { SCHEDULING_FILE_DIR: inbox.dir } });
    const sniffedResult = await sniffed.fetchCases(RANGE);
    assert.equal(sniffedResult.source_restricted, false);
    assert.equal(sniffedResult.cases.length, 1);
    assert.notEqual(sniffedResult.cases[0].surgeon_name, '陆石');
    assert.equal(diagnosticsOf(sniffedResult).files[0].charset, 'UTF-8');

    // 配了：按站点配置的字符集读，中文对了。
    const configured = new SchedulingFileAdapter({
      env: { SCHEDULING_FILE_DIR: inbox.dir, SCHEDULING_FILE_CHARSET: 'gb18030' },
    });
    const configuredResult = await configured.fetchCases(RANGE);
    assert.equal(configuredResult.source_restricted, false);
    assert.equal(configuredResult.cases.length, 1);
    assert.equal(configuredResult.cases[0].surgeon_name, '陆石');
    assert.equal(configuredResult.cases[0].case_id, 'TK20261125001');

    const fileReport = diagnosticsOf(configuredResult).files[0];
    assert.equal(fileReport.charset, 'GB18030');
    assert.match(fileReport.charset_reason, /配置/);
  } finally {
    inbox.cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * 脏行
 * ------------------------------------------------------------------ */

test('脏行：空行、合计行、表尾页脚行剔除并计数，隐藏行跳过也计数', async () => {
  const inbox = withInbox({
    '排台_2026-11-25_东院区.xlsx': buildXlsx([
      {
        name: '排台',
        rows: [
          HEADER as FixtureCell[],
          caseRow(),
          // 空行。
          [null, null, null, null, null, null, null, null, null, null],
          // 合计行（数据区里混进来的小计）。
          ['合计', null, null, null, null, null, null, null, null, '共 1 台'],
          caseRow({ 0: 'TK20261125002', 1: 'ZY20261125002', 6: '2026-11-25 14:00:00' }),
          // 隐藏行（导出模板把已取消的台次藏起来）。
          caseRow({ 0: 'TK20261125003', 1: 'ZY20261125003', 6: '2026-11-25 16:00:00' }),
          // 表尾页脚行（台次号列空着）。
          [null, null, null, null, null, null, null, null, null, '导出人：张三'],
        ],
        hidden_rows: [6],
      },
    ]),
  });
  try {
    const adapter = new SchedulingFileAdapter({ env: { SCHEDULING_FILE_DIR: inbox.dir } });
    const result = await adapter.fetchCases(RANGE);

    assert.equal(result.cases.length, 2);
    assert.equal(result.cases[0].case_id, 'TK20261125001');
    assert.equal(result.cases[1].case_id, 'TK20261125002');
    assert.equal(result.degraded.length, 0);

    const stats = diagnosticsOf(result).files[0].stats;
    assert.equal(stats.empty_rows, 1);
    assert.equal(stats.total_rows, 1);
    assert.equal(stats.footer_rows, 1);
    assert.equal(stats.hidden_rows, 1);
  } finally {
    inbox.cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * 重复投递
 * ------------------------------------------------------------------ */

test('重复投递：同一个台次在同一批里出现两次只保留第一次，第二次降级留痕', async () => {
  const inbox = withInbox({
    '排台_2026-11-25_东院区.xlsx': buildXlsx([
      {
        name: '排台',
        rows: [
          HEADER as FixtureCell[],
          caseRow(),
          caseRow(),
        ],
      },
    ]),
  });
  try {
    const adapter = new SchedulingFileAdapter({ env: { SCHEDULING_FILE_DIR: inbox.dir } });
    const result = await adapter.fetchCases(RANGE);

    assert.equal(result.cases.length, 1);
    assert.equal(result.degraded.length, 1);
    assert.equal(result.degraded[0].code, 'CASE_ROW_DUPLICATE');
    assert.equal(result.degraded[0].row_number, 3);
    assert.match(result.degraded[0].reason, /重复/);
  } finally {
    inbox.cleanup();
  }
});

test('重复投递：两个院区的文件里同一台次重复，跨文件也只保留一份', async () => {
  const inbox = withInbox({
    '排台_2026-11-25_东院区.xlsx': buildXlsx([
      { name: '排台', rows: [HEADER as FixtureCell[], caseRow()] },
    ]),
    '排台_2026-11-25_西院区.xlsx': buildXlsx([
      { name: '排台', rows: [HEADER as FixtureCell[], caseRow()] },
    ]),
  });
  try {
    const adapter = new SchedulingFileAdapter({ env: { SCHEDULING_FILE_DIR: inbox.dir } });
    const result = await adapter.fetchCases(RANGE);

    assert.equal(result.cases.length, 1);
    assert.equal(result.degraded.length, 1);
    assert.equal(result.degraded[0].code, 'CASE_ROW_DUPLICATE');
    assert.match(result.degraded[0].reason, /西院区|东院区/);
  } finally {
    inbox.cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * 缺关键列 → 整批拒收
 * ------------------------------------------------------------------ */

test('缺关键列：整批拒收并回报文件名、缺失列名与首个受影响行号', async () => {
  // 表头里把「台次号」换成了别的列名 → 认不出台次号这一关键列。
  const headerWithoutCaseId = ['序号', '住院号', '患者标识', '手术科室', '手术级别', '手术部位', '排台时间', '术者代码', '术者姓名', '台次状态'];
  const inbox = withInbox({
    '排台_2026-11-25_东院区.xlsx': buildXlsx([
      {
        name: '排台',
        rows: [
          headerWithoutCaseId as FixtureCell[],
          [1, 'ZY20261125001', 'P000123', 'ORTHO', '3', 'FEMUR_NECK', '2026-11-25 08:30:00', 'D0017', '张一鸣', '已排台'],
        ],
      },
    ]),
  });
  try {
    const adapter = new SchedulingFileAdapter({ env: { SCHEDULING_FILE_DIR: inbox.dir } });
    const result = await adapter.fetchCases(RANGE);

    assert.equal(result.source_restricted, true);
    assert.equal(result.cases.length, 0);
    assert.equal(result.restriction?.code, 'FILE_SOURCE_COLUMN_MISSING');
    assert.equal(result.restriction?.badge, '导出表头改动');
    assert.match(result.restriction?.message ?? '', /排台_2026-11-25_东院区\.xlsx/);
    assert.match(result.restriction?.message ?? '', /case_id/);
    assert.match(result.restriction?.detail ?? '', /首个受影响行：第 2 行/);
  } finally {
    inbox.cleanup();
  }
});

test('认不出表头：文件里没有能对上台次字段的列名时整批拒收', async () => {
  const inbox = withInbox({
    '排台_2026-11-25_东院区.xlsx': buildXlsx([
      { name: '统计', rows: [['科室', '例数'], ['骨科', '12']] },
    ]),
  });
  try {
    const adapter = new SchedulingFileAdapter({ env: { SCHEDULING_FILE_DIR: inbox.dir } });
    const result = await adapter.fetchCases(RANGE);

    assert.equal(result.source_restricted, true);
    assert.equal(result.cases.length, 0);
    assert.equal(result.restriction?.code, 'FILE_SOURCE_NO_HEADER');
  } finally {
    inbox.cleanup();
  }
});

test('当天没有投递文件：报「当日投递缺失」而不是「今天没有台次」', async () => {
  const inbox = withInbox({
    '排台_2026-11-24_东院区.xlsx': buildXlsx([
      { name: '排台', rows: [HEADER as FixtureCell[], caseRow()] },
    ]),
  });
  try {
    const adapter = new SchedulingFileAdapter({ env: { SCHEDULING_FILE_DIR: inbox.dir } });
    const result = await adapter.fetchCases(RANGE);

    assert.equal(result.source_restricted, true);
    assert.equal(result.cases.length, 0);
    assert.equal(result.restriction?.code, 'FILE_SOURCE_NOT_FOUND');
    assert.equal(result.restriction?.fallback_source, 'scheduling_api');
    assert.match(result.restriction?.action ?? '', /排班员/);
  } finally {
    inbox.cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * 其他现场细节
 * ------------------------------------------------------------------ */

test('日期格式的单元格按 Excel 序列号换算成院内墙上时间', async () => {
  const inbox = withInbox({
    '排台_2026-11-25_东院区.xlsx': buildXlsx([
      {
        name: '排台',
        rows: [
          HEADER as FixtureCell[],
          caseRow({ 6: { serial: excelSerial('2026-11-25 08:30:00') } }),
        ],
      },
    ]),
  });
  try {
    const adapter = new SchedulingFileAdapter({ env: { SCHEDULING_FILE_DIR: inbox.dir } });
    const result = await adapter.fetchCases(RANGE);

    assert.equal(result.cases.length, 1);
    assert.equal(result.cases[0].scheduled_at, '2026-11-25T08:30:00+08:00');
  } finally {
    inbox.cleanup();
  }
});

test('表头识别：认出的台次列最多的那张表胜出，标题行不算表头', () => {
  const rows = [
    { row_number: 1, hidden: false, cells: new Map([[0, { value: 'XX医院手术排台表', text: 'XX医院手术排台表', type: 's', style: 0 }]]) },
    {
      row_number: 2,
      hidden: false,
      cells: new Map([
        [0, { value: '台次号', text: '台次号', type: 's', style: 0 }],
        [1, { value: '排台时间', text: '排台时间', type: 's', style: 0 }],
        [2, { value: '台次状态', text: '台次状态', type: 's', style: 0 }],
      ]),
    },
  ];
  const header = detectHeader(rows);
  assert.ok(header);
  assert.equal(header.row_number, 2);
  assert.equal(header.title_rows, 1);
  assert.equal(header.columns.length, 3);
  assert.equal(header.by_field.get('case_id')?.source_name, '台次号');
});

test('院区筛选：配置了院区就只读那个院区的文件', async () => {
  const inbox = withInbox({
    '排台_2026-11-25_东院区.xlsx': buildXlsx([
      { name: '排台', rows: [HEADER as FixtureCell[], caseRow()] },
    ]),
    '排台_2026-11-25_西院区.xlsx': buildXlsx([
      { name: '排台', rows: [HEADER as FixtureCell[], caseRow({ 0: 'TK20261125009' })] },
    ]),
  });
  try {
    const adapter = new SchedulingFileAdapter({
      env: { SCHEDULING_FILE_DIR: inbox.dir, SCHEDULING_FILE_CAMPUS: '西院区' },
    });
    const result = await adapter.fetchCases(RANGE);

    assert.equal(result.cases.length, 1);
    assert.equal(result.cases[0].case_id, 'TK20261125009');
    assert.equal(diagnosticsOf(result).matched_files.length, 1);
  } finally {
    inbox.cleanup();
  }
});
