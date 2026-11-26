/**
 * 测量导出 CSV 的单测。
 *
 * 覆盖任务要求的三组主断言（BOM 存在性、转义正确性、行数与筛选结果一致），
 * 外加四条院内硬纪律：列序固定、不导患者可识别明细（R7）、
 * 单位口径冲突不静默换算、绑定缺键不静默丢行。
 *
 * 断言口径：
 * - BOM：文本以 U+FEFF 开头；写盘后前三字节是 EF BB BF（Excel 认的 UTF-8 BOM）；
 * - 转义：字段含逗号 / 双引号 / 换行 / 首尾空白 / 生僻字时，解析回来逐字相等；
 * - 行数：导出的测量集合与 `filterByCase` 的筛选结果一一对应，
 *   行数 = 筛选条数 + ROI 测量条数（ROI 拆长径 / 短径两行，短径不丢）；
 * - 单位冲突：mm 与 cm 两条各留原单位原测值，导出层不换算。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { MeasurementRecord } from '../domain/types.ts';
import { filterByCase, storedToFilterable } from '../measurements/filters.ts';
import {
  FORBIDDEN_EXPORT_FIELDS,
  MEASUREMENT_EXPORT_COLUMNS,
  UTF8_BOM,
  buildExportLines,
  escapeCsvField,
  exportMeasurementsCsv,
  findForbiddenExportFields,
  measurementsToCsv,
  selectRowsForCase,
  type MeasurementExportRow,
} from './measurements.ts';

/** 极简 CSV 解析（RFC 4180 口径）：用于把导出文本解回单元格，验证转义没有丢信息。 */
function parseCsv(text: string): string[][] {
  const body = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (inQuotes) {
      if (ch === '"') {
        if (body[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === ',') {
      row.push(field);
      field = '';
      continue;
    }
    if (ch === '\r') {
      if (body[i + 1] === '\n') {
        continue;
      }
      field += ch;
      continue;
    }
    if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      continue;
    }
    field += ch;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const CASE_A = 'C2026112401';
const CASE_B = 'C2026112402';

/** 六条样例：两个台次、四类工具、一条缺层号、一条缺绑定键、一条单位口径冲突。 */
function fixture(): MeasurementExportRow[] {
  const make = (
    partial: Partial<MeasurementRecord> & Pick<MeasurementRecord, 'measurement_id' | 'tool_name'>,
  ): MeasurementRecord =>
    ({
      points: [],
      unit: 'mm',
      created_by: 'D0017',
      created_at: '2026-11-24T09:12:00+08:00',
      revision: 1,
      ...partial,
    }) as MeasurementRecord;

  return [
    {
      case_id: CASE_A,
      record: make({
        measurement_id: 'M001',
        tool_name: 'length',
        length: 88,
        study_instance_uid: '1.2.840.113619.2.55.3.1',
        reference_series_uid: '1.2.840.113619.2.55.3.1.7',
        sop_instance_uid: '1.2.840.113619.2.55.3.1.7.22',
        frame_number: 18,
      }),
    },
    {
      case_id: CASE_A,
      record: make({
        measurement_id: 'M002',
        tool_name: 'bidirectional',
        unit: '°',
        length: 65.2,
        study_instance_uid: '1.2.840.113619.2.55.3.1',
        reference_series_uid: '1.2.840.113619.2.55.3.1.7',
        sop_instance_uid: '1.2.840.113619.2.55.3.1.7.23',
        frame_number: 12,
      }),
    },
    {
      case_id: CASE_A,
      record: make({
        measurement_id: 'M003',
        tool_name: 'elliptical_roi',
        length: 100,
        longest_diameter: 100,
        shortest_diameter: 60,
        study_instance_uid: '1.2.840.113619.2.55.3.1',
        reference_series_uid: '1.2.840.113619.2.55.3.1.7',
        sop_instance_uid: '1.2.840.113619.2.55.3.1.7.24',
        frame_number: 20,
      }),
    },
    {
      // 缺层号 → 序列级
      case_id: CASE_A,
      record: make({
        measurement_id: 'M004',
        tool_name: 'length',
        length: 52,
        study_instance_uid: '1.2.840.113619.2.55.3.1',
        reference_series_uid: '1.2.840.113619.2.55.3.1.8',
        sop_instance_uid: '1.2.840.113619.2.55.3.1.8.31',
      }),
    },
    {
      // 缺绑定键 → 待补
      case_id: CASE_A,
      record: make({
        measurement_id: 'M005',
        tool_name: 'length',
        length: 40,
      }),
    },
    {
      // 单位口径冲突（cm）→ 各自保留原单位，导出层不换算
      case_id: CASE_A,
      record: make({
        measurement_id: 'M006',
        tool_name: 'length',
        unit: 'cm',
        length: 88,
        study_instance_uid: '1.2.840.113619.2.55.3.1',
        reference_series_uid: '1.2.840.113619.2.55.3.1.7',
        sop_instance_uid: '1.2.840.113619.2.55.3.1.7.25',
        frame_number: 18,
      }),
    },
    {
      case_id: CASE_B,
      record: make({
        measurement_id: 'M101',
        tool_name: 'length',
        length: 30,
        study_instance_uid: '1.2.840.113619.2.55.3.2',
        reference_series_uid: '1.2.840.113619.2.55.3.2.7',
        sop_instance_uid: '1.2.840.113619.2.55.3.2.7.41',
        frame_number: 9,
      }),
    },
  ];
}

test('导出文本带 UTF-8 BOM：文本以 U+FEFF 开头，写盘后前三字节为 EF BB BF', () => {
  const { csv } = exportMeasurementsCsv(fixture(), CASE_A);
  assert.equal(csv.charCodeAt(0), 0xfeff);
  assert.ok(csv.startsWith(UTF8_BOM));

  const dir = mkdtempSync(join(tmpdir(), 'preop-export-bom-'));
  const file = join(dir, 'measurements.csv');
  writeFileSync(file, csv, 'utf8');
  const bytes = readFileSync(file);
  assert.deepEqual([bytes[0], bytes[1], bytes[2]], [0xef, 0xbb, 0xbf]);
  // BOM 之后的第一个字符是表头的 c，不是乱码。
  assert.equal(bytes[3], 0x63);
});

test('转义正确性：逗号 / 双引号 / 换行 / 首尾空白 / 生僻字解回来逐字相等', () => {
  const nasty = '病灶,直径"最大"\n第二行 𡈽龘 ';
  const rows: MeasurementExportRow[] = [
    {
      case_id: CASE_A,
      record: {
        measurement_id: 'MX',
        tool_name: 'length',
        points: [],
        unit: 'mm',
        param_name: nasty,
        length: 12.5,
        study_instance_uid: '1.2.3',
        reference_series_uid: '1.2.3.4',
        sop_instance_uid: '1.2.3.4.5',
        frame_number: 3,
        created_by: 'D0017',
        created_at: '2026-11-24T09:12:00+08:00',
        revision: 1,
      },
    },
  ];

  const { csv } = exportMeasurementsCsv(rows, CASE_A);
  const parsed = parseCsv(csv);
  assert.equal(parsed.length, 2, '表头 + 1 行数据');
  assert.equal(parsed[0]?.join(','), MEASUREMENT_EXPORT_COLUMNS.join(','));
  assert.equal(parsed[1]?.length, MEASUREMENT_EXPORT_COLUMNS.length, '字段数与列序一致');
  assert.equal(parsed[1]?.[1], nasty, '原样解回来：逗号 / 引号 / 换行 / 空白 / 生僻字都不丢');

  // 落盘再解一次，确认写盘编码也没吃掉生僻字。
  const dir = mkdtempSync(join(tmpdir(), 'preop-export-encoding-'));
  const file = join(dir, 'measurements.csv');
  writeFileSync(file, csv, 'utf8');
  const reread = parseCsv(readFileSync(file, 'utf8'));
  assert.equal(reread[1]?.[1], nasty);

  // 单字段转义口径：引号双写、分隔符加引号、首尾空白加引号。
  assert.equal(escapeCsvField('a,b'), '"a,b"');
  assert.equal(escapeCsvField('say "hi"'), '"say ""hi"""');
  assert.equal(escapeCsvField('line1\nline2'), '"line1\nline2"');
  assert.equal(escapeCsvField(' pad '), '" pad "');
  assert.equal(escapeCsvField('plain'), 'plain');
  assert.equal(escapeCsvField(null), '');
});

test('行数与筛选结果一致：导出的测量集合与 filterByCase 结果一一对应', () => {
  const rows = fixture();
  const filterable = rows.map((row) => storedToFilterable({ case_id: row.case_id, record: row.record }));
  const expected = filterByCase(filterable, CASE_A);

  const { lines, rows: selected } = exportMeasurementsCsv(rows, CASE_A);
  assert.equal(selected.length, expected.length, '筛中的条数一致');
  assert.deepEqual(
    selected.map((r) => r.record.measurement_id).sort(),
    expected.map((m) => m.measurement_id).sort(),
    '筛中的测量标识集合一致',
  );

  // 行数 = 筛选条数 + ROI 条数（ROI 拆长径 / 短径两行）。
  const roiCount = expected.filter((m) => m.tool_name === 'elliptical_roi').length;
  assert.equal(lines.length, expected.length + roiCount);
  assert.equal(lines.length, 7, 'CASE_A 六条测量，其中一条 ROI → 七行');

  // 顺序沿用筛选口径（层号 → 创建时间 → 测量标识），不另写一套。
  const selectedIds = selected.map((r) => r.record.measurement_id);
  assert.deepEqual(
    selectedIds,
    expected.map((m) => m.measurement_id),
    '导出顺序 = 筛选顺序',
  );

  // 别的台次不会被混进来。
  const other = exportMeasurementsCsv(rows, CASE_B);
  assert.equal(other.rows.length, 1);
  assert.equal(other.lines.length, 1);
  assert.equal(other.lines[0]?.case_id, CASE_B);
});

test('列序固定：表头逐字等于约定的 12 列', () => {
  const { csv } = exportMeasurementsCsv(fixture(), CASE_A);
  const header = parseCsv(csv)[0]?.join(',');
  assert.equal(
    header,
    'case_id,param_name,value,unit,tool_name,study_instance_uid,series_instance_uid,sop_instance_uid,frame_number,granularity,created_by,created_at',
  );
});

test('不导患者可识别明细（R7）：表头不含姓名 / 住院号 / 患者号', () => {
  const { csv } = exportMeasurementsCsv(fixture(), CASE_A);
  assert.deepEqual(findForbiddenExportFields(csv), [], '白名单镜像检查无命中');
  const header = parseCsv(csv)[0] ?? [];
  for (const field of FORBIDDEN_EXPORT_FIELDS) {
    assert.ok(!header.includes(field), `表头不应出现 ${field}`);
  }
});

test('单位口径冲突不静默换算：mm 与 cm 两条各留原单位原测值', () => {
  const { lines } = exportMeasurementsCsv(fixture(), CASE_A);
  const mm = lines.find((l) => l.param_name === '长度' && l.unit === 'mm');
  const cm = lines.find((l) => l.unit === 'cm');
  assert.equal(mm?.value, 88);
  assert.equal(cm?.value, 88);
  assert.equal(cm?.unit, 'cm', '导出层不把 cm 换算成 mm');
  assert.notEqual(mm?.unit, cm?.unit);
});

test('绑定缺键不静默丢行：缺层号落序列级，缺绑定键落待补', () => {
  const { lines } = exportMeasurementsCsv(fixture(), CASE_A);
  const seriesLevel = lines.find((l) => l.frame_number === null && l.granularity === '序列级');
  const pending = lines.find((l) => l.granularity === '待补');
  assert.ok(seriesLevel, '缺层号的条目照样导出，粒度写序列级');
  assert.equal(seriesLevel?.frame_number, null);
  assert.ok(pending, '缺绑定键的条目照样导出，粒度写待补');
  assert.equal(pending?.series_instance_uid, '');
  assert.equal(pending?.sop_instance_uid, '');
});

test('测值口径：只带点位的原始记录按几何算子算，落库测值直接用，算不出就留空', () => {
  const base = {
    measurement_id: 'M900',
    tool_name: 'length' as const,
    points: [
      { x: 120.5, y: 240.25 },
      { x: 208.5, y: 240.25 },
    ],
    unit: 'mm',
    created_by: 'D0017',
    created_at: '2026-11-24T09:12:00+08:00',
    revision: 1,
  };

  // 1) 只带点位 → 按几何算子算出 88mm（与方案条目同一套算子）。
  const computed = exportMeasurementsCsv([{ case_id: CASE_A, record: base }], CASE_A);
  assert.equal(computed.lines[0]?.value, 88);

  // 2) 库里已落库的测值直接用，不重算（免得与库里对不上）。
  const stored = exportMeasurementsCsv(
    [{ case_id: CASE_A, record: { ...base, length: 99 } }],
    CASE_A,
  );
  assert.equal(stored.lines[0]?.value, 99);

  // 3) 算不出来（点数不足）→ 留空，不写 0、不写 NaN。
  const broken = exportMeasurementsCsv(
    [{ case_id: CASE_A, record: { ...base, points: [{ x: 1, y: 1 }] } }],
    CASE_A,
  );
  assert.equal(broken.lines[0]?.value, null);
  assert.ok(!/NaN/.test(broken.csv), 'CSV 里不出现 NaN');
});

test('只读：导出不改源记录，也不改入参顺序', () => {  const rows = fixture();
  const before = JSON.stringify(rows);
  exportMeasurementsCsv(rows, CASE_A);
  buildExportLines(rows);
  selectRowsForCase(rows, CASE_A);
  assert.equal(JSON.stringify(rows), before, '源记录逐字未变');
});

test('空结果不报错：台次号写错时导出空表（只有表头），而不是抛异常', () => {
  const { csv, lines, rows } = exportMeasurementsCsv(fixture(), 'C9999999999');
  assert.equal(lines.length, 0);
  assert.equal(rows.length, 0);
  assert.ok(csv.startsWith(UTF8_BOM));
  assert.equal(parseCsv(csv).length, 1, '只剩表头');
});

test('measurementsToCsv 只吃 buildExportLines 的产物：列值与列序一一对应', () => {
  const rows = fixture();
  const lines = buildExportLines(rows);
  const parsed = parseCsv(measurementsToCsv(lines));
  assert.equal(parsed.length, lines.length + 1);
  for (const [index, line] of lines.entries()) {
    const parsedRow = parsed[index + 1] ?? [];
    assert.equal(parsedRow[0], line.case_id);
    assert.equal(parsedRow[1], line.param_name);
    assert.equal(parsedRow[2], line.value === null ? '' : String(line.value));
    assert.equal(parsedRow[9], line.granularity);
  }
});
