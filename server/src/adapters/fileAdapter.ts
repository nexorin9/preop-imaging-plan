/**
 * 台次取数第 3 段：排台每日导出的 **xlsx 文件投递**适配器。
 *
 * 这是三种取数形态里最脏的一路，也是医院现场最常用的一路：
 * 排台系统每天早上把当天的手术排台表导成一个 xlsx，放到共享目录（或 SFTP 落地目录），
 * 信息科或者排班员把链接发到工作群里，谁都能下载。
 *
 * 现场真实存在的脏点（本适配器逐条处理）：
 *
 * | 脏点 | 现场样子 | 本产品的处理 |
 * |---|---|---|
 * | 合并单元格 | 台次号那列被合并成一格（值只写在第一行） | 合并区域向下填充，读到每一行 |
 * | 编码混编 | UTF-8 / GB18030 / UTF-16LE 混在同一目录里 | 按字节嗅探，认不出就报第几个字节解不开 |
 * | 隐藏行 | 导出模板把「已取消的台次」藏起来 | 跳过隐藏行，并把条数写进读取报告 |
 * | 空行与合计行 | 数据区里混着小计、合计、表尾页脚 | 空行 / 合计 / 小计 / 页脚行剔除并计数 |
 * | 重复投递 | 同一个文件重发一遍，或两个院区文件内容重叠 | 按 `case_id + scheduled_at` 去重 |
 * | 缺关键列 | 导出模板改版，「台次号」那一列没了 | 整批拒收，回报文件名 + 缺失列名 + 首个受影响行号 |
 *
 * 取数配置（目录、院区、工作表）只从环境变量读；
 * 读出来的原始行一律交给 `caseAdapter.ts` 的**同一条归一化管线**，
 * 和只读视图、排台接口两路共用——三条纪律（别名只认白名单 / 空串就是没有 / 坏行留痕）在这里一样成立。
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';

import type { CaseRecord } from '../domain/types.ts';
import {
  CASE_CRITICAL_FIELDS,
  CASE_FIELD_ALIASES,
  CASE_REQUIRED_FIELDS,
  normalizeCaseRows,
  resolveCaseColumn,
} from './caseAdapter.ts';
import type { CaseField, CaseSourceAdapter, CaseSourceRestriction, CaseDateRange, CaseFetchResult, CaseSourceId } from './types.ts';
import { readXlsx, XlsxReadError } from './xlsxReader.ts';
import type { XlsxMergeRange, XlsxRow, XlsxSheet } from './xlsxReader.ts';
import { silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';

/* ------------------------------------------------------------------ *
 * 错误码与院内口径
 * ------------------------------------------------------------------ */

/** 文件投递侧错误码。 */
export const FILE_SOURCE_ERROR_CODES = [
  'FILE_SOURCE_CONFIG',
  'FILE_SOURCE_NOT_FOUND',
  'FILE_SOURCE_UNREADABLE',
  'FILE_SOURCE_BAD_CHARSET',
  'FILE_SOURCE_COLUMN_MISSING',
  'FILE_SOURCE_NO_HEADER',
] as const;

export type FileSourceErrorCode = (typeof FILE_SOURCE_ERROR_CODES)[number];

export interface FileSourceDegradation {
  code: FileSourceErrorCode;
  /** 界面徽标文案。 */
  badge: string;
  /** 面向用户的中文说明。 */
  message: string;
  /** 建议动作（找谁、改什么）。 */
  action: string;
  /** 影响范围。 */
  scope: 'this_case' | 'all_cases';
  /** 降级后改走哪个来源。 */
  fallback_source: CaseSourceId | null;
  /** 是否值得重试。 */
  retryable: boolean;
}

export const FILE_SOURCE_DEGRADATIONS: Record<FileSourceErrorCode, FileSourceDegradation> = {
  FILE_SOURCE_CONFIG: {
    code: 'FILE_SOURCE_CONFIG',
    badge: '未配置投递目录',
    message: '排台每日导出的投递目录未配置，本次台次改从排台正式接口取。',
    action: '请信息科在服务环境里配置 SCHEDULING_FILE_DIR（共享目录或 SFTP 落地目录）后重启服务。',
    scope: 'all_cases',
    fallback_source: 'scheduling_api',
    retryable: false,
  },
  FILE_SOURCE_NOT_FOUND: {
    code: 'FILE_SOURCE_NOT_FOUND',
    badge: '当日投递缺失',
    message: '共享目录里找不到当天的排台导出文件，本次台次改从排台正式接口取。',
    action: '请排班员确认当天的排台表是否已导出到共享目录；文件名需带日期（如 排台_2026-11-25_东院区.xlsx）。',
    scope: 'all_cases',
    fallback_source: 'scheduling_api',
    retryable: true,
  },
  FILE_SOURCE_UNREADABLE: {
    code: 'FILE_SOURCE_UNREADABLE',
    badge: '文件读不出',
    message: '投递文件打不开（不是有效的 xlsx，或文件被截断），本次台次改从排台正式接口取。',
    action: '请排班员重新导出一次；导出过程中被占用或下载不完整都会导致这种情况。',
    scope: 'all_cases',
    fallback_source: 'scheduling_api',
    retryable: true,
  },
  FILE_SOURCE_BAD_CHARSET: {
    code: 'FILE_SOURCE_BAD_CHARSET',
    badge: '编码认不出',
    message: '投递文件的字符集既不是 UTF-8 也不是 GB18030，已按原字节回报，未做猜测，本次台次改从排台正式接口取。',
    action: '请排班员用 Excel 另存为「CSV UTF-8」或「Excel 工作簿(*.xlsx)」重新导出一次。',
    scope: 'all_cases',
    fallback_source: 'scheduling_api',
    retryable: false,
  },
  FILE_SOURCE_COLUMN_MISSING: {
    code: 'FILE_SOURCE_COLUMN_MISSING',
    badge: '导出表头改动',
    message: '投递文件里找不到关键列（台次号 / 住院号 / 排台时间 / 台次状态），该文件整批拒收。',
    action: '请排班员核对导出模板是否改过列名；改完后在本产品里刷新取数即可，不必改代码。',
    scope: 'all_cases',
    fallback_source: 'scheduling_api',
    retryable: false,
  },
  FILE_SOURCE_NO_HEADER: {
    code: 'FILE_SOURCE_NO_HEADER',
    badge: '表头认不出',
    message: '投递文件里认不出表头（找不到能对上台次字段的列名），该文件整批拒收。',
    action: '请排班员确认导出的是排台表（表头含台次号 / 住院号 / 排台时间），不是别的统计表。',
    scope: 'all_cases',
    fallback_source: 'scheduling_api',
    retryable: false,
  },
};

/* ------------------------------------------------------------------ *
 * 配置
 * ------------------------------------------------------------------ */

/** 投递目录配置。 */
export interface SchedulingFileConfig {
  /** 投递目录（共享目录 / SFTP 落地目录）。 */
  dir: string;
  /** 院区筛选（为空表示不筛，当天下所有院区的文件都读）。 */
  campus: string | null;
  /** 指定工作表名（为空表示自动选：认出的台次列最多的那张表）。 */
  sheet: string | null;
  /** 显式字符集（为空表示按字节嗅探）。 */
  charset: string | null;
  /** 表头扫描行数（前 N 行里找表头）。 */
  header_scan_rows: number;
  /** 台次号列是否向下继承上一非空值。 */
  inherit_case_id: boolean;
}

export type SchedulingFileConfigResult =
  | { ok: true; config: SchedulingFileConfig }
  | { ok: false; code: FileSourceErrorCode; message: string; missing: string[] };

/**
 * 从环境变量读投递目录配置。
 *
 * 目录路径不是凭据，但也只从环境变量读——路径写死在代码里，
 * 换一台部署机（排台室 PC / 信息科服务器）就得改代码。
 */
export function readSchedulingFileConfig(
  env: NodeJS.ProcessEnv = process.env,
  defaultDir?: string,
): SchedulingFileConfigResult {
  const dir = (env.SCHEDULING_FILE_DIR ?? defaultDir ?? '').trim();
  if (dir === '') {
    return {
      ok: false,
      code: 'FILE_SOURCE_CONFIG',
      message: '排台投递目录未配置（SCHEDULING_FILE_DIR 为空）。',
      missing: ['SCHEDULING_FILE_DIR'],
    };
  }
  const campus = (env.SCHEDULING_FILE_CAMPUS ?? '').trim();
  const sheet = (env.SCHEDULING_FILE_SHEET ?? '').trim();
  const charset = (env.SCHEDULING_FILE_CHARSET ?? '').trim();
  const scanRaw = Number((env.SCHEDULING_FILE_HEADER_SCAN ?? '').trim() || '20');
  const headerScanRows = Number.isFinite(scanRaw) && scanRaw > 0 ? Math.floor(scanRaw) : 20;
  const inheritRaw = (env.SCHEDULING_FILE_INHERIT_CASE_ID ?? '').trim().toLowerCase();
  const inheritCaseId = inheritRaw === '' ? true : inheritRaw !== '0' && inheritRaw !== 'false';

  return {
    ok: true,
    config: {
      dir,
      campus: campus === '' ? null : campus,
      sheet: sheet === '' ? null : sheet,
      charset: charset === '' ? null : charset,
      header_scan_rows: headerScanRows,
      inherit_case_id: inheritCaseId,
    },
  };
}

/* ------------------------------------------------------------------ *
 * 文件名约定
 * ------------------------------------------------------------------ */

/** 投递文件名解析结果。 */
export interface DeliveryFileName {
  file_name: string;
  /** 文件名里的日期（`YYYY-MM-DD`）；没有则 null。 */
  date: string | null;
  /** 院区（文件名里日期之后、以分隔符开头的部分）；没有则 null。 */
  campus: string | null;
  /** 文件名前缀（如「排台」）。 */
  prefix: string;
  /** 扩展名（小写，不含点）。 */
  extension: string;
}

const DELIVERY_EXTENSIONS = new Set(['xlsx', 'xlsm', 'csv', 'txt']);
const DATE_PATTERN = /(\d{4})-(\d{2})-(\d{2})/;

/**
 * 解析投递文件名。
 *
 * 约定：`排台_2026-11-25_东院区.xlsx` —— 前缀 + 日期 + 院区。
 * 院区段以分隔符（`_` / `-`）开头才算院区；否则它是标题的一部分
 * （`2026-11-25排台表.xlsx` 里没有院区）。
 */
export function parseDeliveryFileName(fileName: string): DeliveryFileName {
  const name = basename(fileName);
  const extension = extname(name).replace(/^\./, '').toLowerCase();
  const stem = extension ? name.slice(0, name.length - extension.length - 1) : name;
  const match = DATE_PATTERN.exec(stem);

  if (!match) {
    return { file_name: name, date: null, campus: null, prefix: stem, extension };
  }

  const date = `${match[1]}-${match[2]}-${match[3]}`;
  const prefix = stem.slice(0, match.index).replace(/[_-]+$/, '');
  const tail = stem.slice(match.index + match[0].length);
  const campus = /^[_-]/.test(tail) ? tail.replace(/^[_-]+/, '') || null : null;

  return { file_name: name, date, campus, prefix, extension };
}

/** 是不是本产品会读的投递文件（扩展名 + 文件名里有日期）。 */
export function isDeliveryFileName(fileName: string): boolean {
  const parsed = parseDeliveryFileName(fileName);
  return DELIVERY_EXTENSIONS.has(parsed.extension) && parsed.date !== null;
}

/* ------------------------------------------------------------------ *
 * 表头识别
 * ------------------------------------------------------------------ */

/** 认出的表头。 */
export interface SheetHeader {
  /** 表头所在行号（工作表内，1 起）。 */
  row_number: number;
  /** 表头行之前的行数（标题行、说明行）。 */
  title_rows: number;
  /** 逐列的识别结果。 */
  columns: Array<{ column_index: number; source_name: string; field: CaseField }>;
  /** 规范字段 → 列。 */
  by_field: Map<CaseField, { column_index: number; source_name: string }>;
}

/**
 * 在工作表里找表头行。
 *
 * 判据：认出的台次列最多的那一行。认不出台次列的行（比如第一行的「XX医院手术排台表」标题）
 * 得分低，自然被跳过。
 */
export function detectHeader(rows: readonly XlsxRow[], maxScanRows = 20): SheetHeader | null {
  let best: { row: XlsxRow; columns: SheetHeader['columns'] } | null = null;

  for (const row of rows.slice(0, maxScanRows)) {
    const columns: SheetHeader['columns'] = [];
    const seen = new Set<CaseField>();
    for (const [columnIndex, cell] of row.cells) {
      const sourceName = cell.text.trim();
      if (sourceName === '') continue;
      const field = resolveCaseColumn(sourceName);
      if (field === null || seen.has(field)) continue;
      seen.add(field);
      columns.push({ column_index: columnIndex, source_name: sourceName, field });
    }
    if (columns.length === 0) continue;
    if (best === null || columns.length > best.columns.length) {
      best = { row, columns };
    }
  }

  if (!best || best.columns.length < 2) return null;

  const byField = new Map<CaseField, { column_index: number; source_name: string }>();
  for (const column of best.columns) {
    byField.set(column.field, { column_index: column.column_index, source_name: column.source_name });
  }
  return {
    row_number: best.row.row_number,
    title_rows: best.row.row_number - 1,
    columns: best.columns,
    by_field: byField,
  };
}

/** 表头里缺的关键字段（关键字段缺 → 整批拒收）。 */
export function missingCriticalColumns(header: SheetHeader): CaseField[] {
  return CASE_CRITICAL_FIELDS.filter((field) => !header.by_field.has(field));
}

/* ------------------------------------------------------------------ *
 * 行整理
 * ------------------------------------------------------------------ */

/** 合计 / 小计行（数据区里混进来的汇总行）。 */
const TOTAL_ROW_PATTERN = /^(合\s*计|小\s*计|总\s*计|累\s*计|total|subtotal|grand\s*total)$/i;

/** 一行整理后的结果。 */
export interface CleanedSheetRows {
  /** 数据行（已按表头列名拼成记录）。 */
  records: Array<{ row_number: number; record: Record<string, unknown> }>;
  /** 逐行的实际行号（供归一化管线报真实行号）。 */
  row_numbers: number[];
  /** 统计。 */
  stats: {
    title_rows: number;
    empty_rows: number;
    total_rows: number;
    footer_rows: number;
    hidden_rows: number;
    merged_ranges: number;
    inherited_case_id_rows: number;
    /** 数据区第一行（缺关键列时报「首个受影响行号」用）。 */
    first_data_row: number | null;
  };
}

function cellText(cell: { value: string | number | boolean | null } | undefined): string {
  if (!cell) return '';
  if (cell.value === null || cell.value === undefined) return '';
  if (typeof cell.value === 'boolean') return cell.value ? 'TRUE' : 'FALSE';
  return String(cell.value).trim();
}

/**
 * 合并单元格向下填充。
 *
 * xlsx 里合并区域的值**只写在左上角那一格**，其余格是空的。
 * 不填下来的话，排台号那列从第二行起全是空，读出来的台次就是残的。
 */
export function applyMergeFill(
  rows: readonly XlsxRow[],
  merges: readonly XlsxMergeRange[],
): number {
  const index = new Map<number, XlsxRow>();
  for (const row of rows) index.set(row.row_number, row);

  let filled = 0;
  for (const merge of merges) {
    const source = index.get(merge.start_row)?.cells.get(merge.start_col);
    if (!source || source.value === null || source.value === '') continue;
    for (let rowNumber = merge.start_row; rowNumber <= merge.end_row; rowNumber += 1) {
      const row = index.get(rowNumber);
      if (!row) continue;
      for (let column = merge.start_col; column <= merge.end_col; column += 1) {
        const existing = row.cells.get(column);
        if (existing && existing.value !== null && existing.value !== '') continue;
        row.cells.set(column, { ...source });
      }
    }
    filled += 1;
  }
  return filled;
}

/**
 * 整理工作表的数据行。
 *
 * 顺序有讲究：
 * 1. 先按合并区域填充（值只在左上角的那批行要填下来）；
 * 2. 再分类：隐藏行跳过、空行剔除、合计 / 小计行剔除；
 * 3. 再找数据区末尾（最后一个有台次号的行），它之后的算页脚行剔除；
 * 4. 最后台次号列的空格按「继承上一非空值」补上（有的导出只做了视觉合并，没写合并区域）。
 */
export function cleanSheetRows(
  sheet: XlsxSheet,
  header: SheetHeader,
  options: { inheritCaseId: boolean },
): CleanedSheetRows {
  const mergedRanges = applyMergeFill(sheet.rows, sheet.merges);

  const stats = {
    title_rows: header.title_rows,
    empty_rows: 0,
    total_rows: 0,
    footer_rows: 0,
    hidden_rows: 0,
    merged_ranges: mergedRanges,
    inherited_case_id_rows: 0,
    first_data_row: null,
  };

  const caseIdColumn = header.by_field.get('case_id')?.column_index ?? -1;

  interface Candidate {
    row: XlsxRow;
    row_number: number;
  }
  const candidates: Candidate[] = [];

  for (const row of sheet.rows) {
    if (row.row_number <= header.row_number) continue;

    if (row.hidden) {
      stats.hidden_rows += 1;
      continue;
    }

    const nonEmpty = Array.from(row.cells.values()).filter(
      (cell) => cellText(cell) !== '',
    );
    if (nonEmpty.length === 0) {
      stats.empty_rows += 1;
      continue;
    }
    if (nonEmpty.some((cell) => TOTAL_ROW_PATTERN.test(cellText(cell)))) {
      stats.total_rows += 1;
      continue;
    }
    candidates.push({ row, row_number: row.row_number });
  }

  // 数据区末尾：最后一个「像数据」的行。它之后的行是表尾页脚。
  //
  // 「像数据」不能只看台次号那一列：导出模板做了视觉合并时，台次号列在组内是空的
  // （值只在第一行），按台次号判会把组内行当成页脚裁掉。
  // 所以三个信号列任一非空即算数据行：台次号 / 住院号 / 排台时间。
  const signalColumns = [
    caseIdColumn,
    header.by_field.get('encounter_no')?.column_index ?? -1,
    header.by_field.get('scheduled_at')?.column_index ?? -1,
  ].filter((column) => column >= 0);

  const isDataRow = (row: XlsxRow): boolean =>
    signalColumns.some((column) => cellText(row.cells.get(column)) !== '');

  // 一个信号列都没有时（关键列全缺，那种文件会被整批拒收）判不出数据区末尾，
  // 这时不做页脚裁剪——按「末尾之后都算页脚」会把整张表裁光，报出去的首个受影响行号也就错了。
  let lastDataIndex = signalColumns.length === 0 ? candidates.length - 1 : -1;
  candidates.forEach((candidate, index) => {
    if (isDataRow(candidate.row)) lastDataIndex = index;
  });

  // 数据区第一行（缺关键列时报「首个受影响行号」用）。
  const firstDataRow = candidates.length > 0 ? candidates[0].row_number : null;

  const records: Array<{ row_number: number; record: Record<string, unknown> }> = [];
  const rowNumbers: number[] = [];
  const encounterColumn = header.by_field.get('encounter_no')?.column_index ?? -1;
  const caseIdKey = header.by_field.get('case_id')?.source_name ?? 'case_id';
  let inheritedCaseId = '';
  let inheritedEncounterNo = '';

  candidates.forEach((candidate, index) => {
    if (index > lastDataIndex) {
      stats.footer_rows += 1;
      return;
    }

    const record: Record<string, unknown> = {};
    for (const column of header.columns) {
      record[column.source_name] = candidate.row.cells.get(column.column_index)?.value ?? null;
    }

    // 台次号列的空格按「继承上一非空值」补上。
    //
    // 只在**能证明是同一台**时才继承：住院号与上一行一致（或表里没有住院号这一列，
    // 无从证伪）。住院号不一样说明这是另一台手术，台次号空着就是缺值，
    // 让它继承会把一台手术挂到别人的台次号下——宁可让它降级等人补录。
    if (options.inheritCaseId && caseIdColumn >= 0) {
      const current = cellText(candidate.row.cells.get(caseIdColumn));
      const encounter = encounterColumn >= 0 ? cellText(candidate.row.cells.get(encounterColumn)) : '';
      const sameEncounter = encounter === '' || inheritedEncounterNo === '' || encounter === inheritedEncounterNo;
      if (current === '' && inheritedCaseId !== '' && sameEncounter) {
        record[caseIdKey] = inheritedCaseId;
        stats.inherited_case_id_rows += 1;
      } else if (current !== '') {
        inheritedCaseId = current;
        inheritedEncounterNo = encounter;
      }
    }

    records.push({ row_number: candidate.row_number, record });
    rowNumbers.push(candidate.row_number);
  });

  stats.first_data_row = firstDataRow;
  return { records, row_numbers: rowNumbers, stats };
}

/* ------------------------------------------------------------------ *
 * 诊断
 * ------------------------------------------------------------------ */

/** 一个投递文件的读取结果（写进读取报告）。 */
export interface DeliveryFileReport {
  file_name: string;
  /** 文件名里解析出的日期 / 院区。 */
  date: string | null;
  campus: string | null;
  /** 容器格式。 */
  container: 'xlsx' | 'text';
  /** 字符集与判定依据。 */
  charset: string;
  charset_reason: string;
  /** 用到的工作表。 */
  sheet_name: string;
  /** 表头行号。 */
  header_row_number: number;
  /** 认出的列名（原样）。 */
  source_columns: string[];
  /** 关键列缺失。 */
  missing_critical_columns: CaseField[];
  /** 读到的行统计。 */
  stats: CleanedSheetRows['stats'];
  /** 产出与降级。 */
  case_count: number;
  degraded_count: number;
  /** 这个文件是否被整批拒收。 */
  rejected: boolean;
  /** 拒收原因。 */
  rejection_code: FileSourceErrorCode | null;
  rejection_message: string | null;
  /** 首个受影响的行号（关键列缺失时）。 */
  first_affected_row: number | null;
}

/** 一次取数的诊断。 */
export interface SchedulingFileDiagnostics {
  /** 投递目录。 */
  dir: string;
  /** 院区筛选。 */
  campus: string | null;
  /** 命中的文件。 */
  matched_files: string[];
  /** 逐个文件的读取情况。 */
  files: DeliveryFileReport[];
  /** 总台次数。 */
  case_count: number;
  /** 总降级行数。 */
  degraded_count: number;
}

/* ------------------------------------------------------------------ *
 * 适配器
 * ------------------------------------------------------------------ */

export interface SchedulingFileAdapterOptions {
  /** 环境变量来源（测试可注入）。 */
  env?: NodeJS.ProcessEnv;
  /** 结构化日志器。 */
  logger?: StructuredLogger;
  /** 取时函数（测试可注入）。 */
  now?: () => string;
  /** 投递目录默认值（测试可注入）。 */
  defaultDir?: string;
}

/** 排台每日导出（文件投递）适配器。 */
export class SchedulingFileAdapter implements CaseSourceAdapter {
  readonly sourceId = 'scheduling_xlsx' as const;
  readonly sourceLabel = '排台每日导出（文件投递）';

  private readonly env: NodeJS.ProcessEnv;
  private readonly logger: StructuredLogger;
  private readonly now: () => string;
  private readonly defaultDir: string | undefined;

  constructor(options: SchedulingFileAdapterOptions = {}) {
    this.env = options.env ?? process.env;
    this.logger = options.logger ?? silentLogger;
    this.now = options.now ?? (() => new Date().toISOString());
    this.defaultDir = options.defaultDir;
  }

  /** 取指定排台日的台次。 */
  async fetchCases(range: CaseDateRange): Promise<CaseFetchResult> {
    const configResult = readSchedulingFileConfig(this.env, this.defaultDir);
    if (!configResult.ok) {
      this.logger.warn('scheduling_file.config_missing', { missing: configResult.missing });
      return this.restrictedResult(range, configResult.code, configResult.message, null);
    }
    const config = configResult.config;

    if (!existsSync(config.dir)) {
      this.logger.warn('scheduling_file.dir_missing', { dir: config.dir });
      return this.restrictedResult(
        range,
        'FILE_SOURCE_NOT_FOUND',
        `排台投递目录「${config.dir}」不存在或不可访问。`,
        null,
        { dir: config.dir },
      );
    }

    const day = range.from.slice(0, 10);
    const candidates = this.listDeliveryFiles(config.dir, day, config.campus);
    if (candidates.length === 0) {
      this.logger.warn('scheduling_file.no_delivery', { dir: config.dir, day, campus: config.campus });
      return this.restrictedResult(
        range,
        'FILE_SOURCE_NOT_FOUND',
        `排台投递目录「${config.dir}」里没有 ${day} 的排台导出文件` +
          (config.campus ? `（院区：${config.campus}）` : '') +
          '，本次台次改从排台正式接口取。',
        null,
        { dir: config.dir },
      );
    }

    const cases: CaseRecord[] = [];
    const degraded: ReturnType<typeof normalizeCaseRows>['degraded'] = [];
    const fileReports: DeliveryFileReport[] = [];
    const sourceColumns: string[] = [];
    const seenColumns = new Set<string>();
    const missingColumns = new Set<CaseField>();
    const seenKeys = new Map<string, string>();

    for (const fileName of candidates) {
      const filePath = join(config.dir, fileName);
      const parsedName = parseDeliveryFileName(fileName);
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(readFileSync(filePath));
      } catch (error) {
        this.logger.warn('scheduling_file.read_failed', { file: fileName });
        fileReports.push({
          file_name: fileName,
          date: parsedName.date,
          campus: parsedName.campus,
          container: 'xlsx',
          charset: '—',
          charset_reason: '文件读不出来（权限或文件已被移走）。',
          sheet_name: '—',
          header_row_number: 0,
          source_columns: [],
          missing_critical_columns: [],
          stats: emptyStats(),
          case_count: 0,
          degraded_count: 0,
          rejected: true,
          rejection_code: 'FILE_SOURCE_UNREADABLE',
          rejection_message: `文件「${fileName}」读不出来：${error instanceof Error ? error.message : String(error)}`,
          first_affected_row: null,
        });
        continue;
      }

      let workbook;
      try {
        workbook = readXlsx(bytes, { charset: config.charset });
      } catch (error) {
        const xlsxCode = error instanceof XlsxReadError ? error.code : 'FILE_SOURCE_UNREADABLE';
        // 字符集认不出 → 单独一个错误码（现场动作不同：让排班员重新导出）。
        const rejectionCode: FileSourceErrorCode =
          xlsxCode === 'XLSX_BAD_CHARSET' ? 'FILE_SOURCE_BAD_CHARSET' : 'FILE_SOURCE_UNREADABLE';
        this.logger.warn('scheduling_file.parse_failed', { file: fileName, code: xlsxCode });
        fileReports.push({
          file_name: fileName,
          date: parsedName.date,
          campus: parsedName.campus,
          container: 'xlsx',
          charset: rejectionCode === 'FILE_SOURCE_BAD_CHARSET' ? '认不出' : '—',
          charset_reason:
            rejectionCode === 'FILE_SOURCE_BAD_CHARSET'
              ? (error instanceof XlsxReadError ? error.message : String(error))
              : '文件读不出工作表。',
          sheet_name: '—',
          header_row_number: 0,
          source_columns: [],
          missing_critical_columns: [],
          stats: emptyStats(),
          case_count: 0,
          degraded_count: 0,
          rejected: true,
          rejection_code: rejectionCode,
          rejection_message:
            rejectionCode === 'FILE_SOURCE_BAD_CHARSET'
              ? `文件「${fileName}」的字符集认不出：${error instanceof Error ? error.message : String(error)}` +
                (error instanceof XlsxReadError && error.detail ? `（${error.detail}）` : '')
              : `文件「${fileName}」读不出工作表：${error instanceof Error ? error.message : String(error)}`,
          first_affected_row: null,
        });
        continue;
      }

      for (const warning of workbook.warnings) {
        this.logger.warn('scheduling_file.sheet_warning', { file: fileName, warning });
      }

      // 选表：指定了就用它；否则挑「认出的台次列最多」的那张。
      const sheet = this.selectSheet(workbook.sheets, config.sheet, config.header_scan_rows);
      if (!sheet) {
        fileReports.push({
          file_name: fileName,
          date: parsedName.date,
          campus: parsedName.campus,
          container: workbook.container,
          charset: workbook.charset,
          charset_reason: workbook.charset_reason,
          sheet_name: '—',
          header_row_number: 0,
          source_columns: [],
          missing_critical_columns: [],
          stats: emptyStats(),
          case_count: 0,
          degraded_count: 0,
          rejected: true,
          rejection_code: 'FILE_SOURCE_NO_HEADER',
          rejection_message: `文件「${fileName}」里认不出表头（没有能对上台次字段的列名）。`,
          first_affected_row: null,
        });
        continue;
      }

      const header = detectHeader(sheet.rows, config.header_scan_rows);
      if (!header) {
        fileReports.push({
          file_name: fileName,
          date: parsedName.date,
          campus: parsedName.campus,
          container: workbook.container,
          charset: workbook.charset,
          charset_reason: workbook.charset_reason,
          sheet_name: sheet.name,
          header_row_number: 0,
          source_columns: [],
          missing_critical_columns: [],
          stats: emptyStats(),
          case_count: 0,
          degraded_count: 0,
          rejected: true,
          rejection_code: 'FILE_SOURCE_NO_HEADER',
          rejection_message: `文件「${fileName}」的工作表「${sheet.name}」里认不出表头。`,
          first_affected_row: null,
        });
        continue;
      }

      const missingCritical = missingCriticalColumns(header);
      const cleaned = cleanSheetRows(sheet, header, { inheritCaseId: config.inherit_case_id });
      const firstAffectedRow = cleaned.stats.first_data_row;

      if (missingCritical.length > 0) {
        const detail = missingCritical
          .map((field) => `${field}（表里可能叫：${CASE_FIELD_ALIASES[field].slice(0, 4).join(' / ')}）`)
          .join('、');
        const message =
          `文件「${fileName}」的工作表「${sheet.name}」里找不到关键列：${detail}，` +
          `该文件整批拒收` +
          (firstAffectedRow !== null ? `（首个受影响行：第 ${firstAffectedRow} 行）` : '') +
          '。';
        this.logger.warn('scheduling_file.critical_columns_missing', {
          file: fileName,
          missing: missingCritical,
        });
        fileReports.push({
          file_name: fileName,
          date: parsedName.date,
          campus: parsedName.campus,
          container: workbook.container,
          charset: workbook.charset,
          charset_reason: workbook.charset_reason,
          sheet_name: sheet.name,
          header_row_number: header.row_number,
          source_columns: header.columns.map((column) => column.source_name),
          missing_critical_columns: missingCritical,
          stats: cleaned.stats,
          case_count: 0,
          degraded_count: 0,
          rejected: true,
          rejection_code: 'FILE_SOURCE_COLUMN_MISSING',
          rejection_message: message,
          first_affected_row: firstAffectedRow,
        });
        continue;
      }

      const batch = normalizeCaseRows(
        cleaned.records.map((entry) => entry.record),
        {
          sourceName: fileName,
          rowNumbers: cleaned.row_numbers,
          optionalFields: CASE_REQUIRED_FIELDS.filter((field) => !header.by_field.has(field)),
        },
      );

      // 跨文件去重：同一份台次从两个通道各到一次（排台导出重发、或两个院区文件内容重叠）。
      for (const record of batch.cases) {
        const key = `${record.case_id} ${record.scheduled_at}`;
        const previous = seenKeys.get(key);
        if (previous !== undefined) {
          degraded.push({
            row_number: 0,
            code: 'CASE_ROW_DUPLICATE',
            reason:
              `文件「${fileName}」里的台次 ${record.case_id} @ ${record.scheduled_at} ` +
              `与文件「${previous}」重复，按重复投递去重，本次只保留第一次出现的。`,
            issues: [
              {
                code: 'CASE_ROW_DUPLICATE',
                field: 'case_id',
                message:
                  `文件「${fileName}」里的台次 ${record.case_id} @ ${record.scheduled_at} ` +
                  `与文件「${previous}」重复，本次只保留第一次出现的。`,
              },
            ],
            values: record as unknown as Record<string, string | null>,
          });
          continue;
        }
        seenKeys.set(key, fileName);
        cases.push(record);
      }
      degraded.push(...batch.degraded);

      for (const column of header.columns) {
        if (seenColumns.has(column.source_name)) continue;
        seenColumns.add(column.source_name);
        sourceColumns.push(column.source_name);
      }
      for (const field of batch.missing_columns) missingColumns.add(field);

      fileReports.push({
        file_name: fileName,
        date: parsedName.date,
        campus: parsedName.campus,
        container: workbook.container,
        charset: workbook.charset,
        charset_reason: workbook.charset_reason,
        sheet_name: sheet.name,
        header_row_number: header.row_number,
        source_columns: header.columns.map((column) => column.source_name),
        missing_critical_columns: [],
        stats: cleaned.stats,
        case_count: batch.cases.length,
        degraded_count: batch.degraded.length,
        rejected: false,
        rejection_code: null,
        rejection_message: null,
        first_affected_row: null,
      });
    }

    // 全部文件都被拒收 → 这一路整体受限（界面显示「来源受限」，不是「今天没有台次」）。
    const accepted = fileReports.filter((report) => !report.rejected);
    if (accepted.length === 0) {
      const first = fileReports[0];
      const code = (first?.rejection_code ?? 'FILE_SOURCE_UNREADABLE') as FileSourceErrorCode;
      const message =
        first?.rejection_message ?? '投递目录里的文件一个都没读出来，本次台次改从排台正式接口取。';
      return this.restrictedResult(range, code, message, null, {
        files: fileReports,
        matched_files: candidates,
        dir: config.dir,
      });
    }

    const diagnostics: SchedulingFileDiagnostics = {
      dir: config.dir,
      campus: config.campus,
      matched_files: candidates,
      files: fileReports,
      case_count: cases.length,
      degraded_count: degraded.length,
    };

    this.logger.info('scheduling_file.fetched', {
      dir: config.dir,
      files: candidates.length,
      cases: cases.length,
      degraded: degraded.length,
    });

    return {
      source: this.sourceId,
      source_label: this.sourceLabel,
      range,
      cases,
      degraded,
      missing_columns: Array.from(missingColumns),
      source_columns: sourceColumns,
      fetched_at: this.now(),
      source_restricted: false,
      restriction: null,
      diagnostics,
    } as CaseFetchResult & { diagnostics: SchedulingFileDiagnostics };
  }

  /** 列出当天（可选按院区）的投递文件，按文件名排序。 */
  private listDeliveryFiles(dir: string, day: string, campus: string | null): string[] {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return [];
    }
    return entries
      .filter((name) => {
        const parsed = parseDeliveryFileName(name);
        if (!isDeliveryFileName(name)) return false;
        if (parsed.date !== day) return false;
        if (campus !== null && parsed.campus !== campus) return false;
        try {
          return statSync(join(dir, name)).isFile();
        } catch {
          return false;
        }
      })
      .sort();
  }

  /** 选工作表：指定了就用它；否则挑认出的台次列最多的那张。 */
  private selectSheet(
    sheets: readonly XlsxSheet[],
    preferred: string | null,
    headerScanRows: number,
  ): XlsxSheet | null {
    if (sheets.length === 0) return null;
    if (preferred !== null) {
      return sheets.find((sheet) => sheet.name === preferred) ?? null;
    }
    let best: XlsxSheet | null = null;
    let bestScore = 0;
    for (const sheet of sheets) {
      const header = detectHeader(sheet.rows, headerScanRows);
      if (!header) continue;
      if (header.columns.length > bestScore) {
        best = sheet;
        bestScore = header.columns.length;
      }
    }
    return best ?? sheets[0];
  }

  /** 构造「整路受限」的结果。 */
  private restrictedResult(
    range: CaseDateRange,
    code: FileSourceErrorCode,
    message: string,
    originalErrorCode: number | null,
    extra: { files?: DeliveryFileReport[]; matched_files?: string[]; dir?: string } = {},
  ): CaseFetchResult {
    const degradation = FILE_SOURCE_DEGRADATIONS[code];
    const restriction: CaseSourceRestriction = {
      code,
      badge: degradation.badge,
      message,
      action: degradation.action,
      scope: degradation.scope,
      fallback_source: degradation.fallback_source,
      original_error_code: originalErrorCode,
      detail: extra.files?.length ? extra.files.map((file) => file.rejection_message ?? file.file_name).join('；') : null,
    };
    const diagnostics: SchedulingFileDiagnostics = {
      dir: extra.dir ?? '',
      campus: null,
      matched_files: extra.matched_files ?? [],
      files: extra.files ?? [],
      case_count: 0,
      degraded_count: 0,
    };
    return {
      source: this.sourceId,
      source_label: this.sourceLabel,
      range,
      cases: [],
      degraded: [],
      missing_columns: [],
      source_columns: [],
      fetched_at: this.now(),
      source_restricted: true,
      restriction,
      diagnostics,
    } as CaseFetchResult & { diagnostics: SchedulingFileDiagnostics };
  }
}

function emptyStats(): CleanedSheetRows['stats'] {
  return {
    title_rows: 0,
    empty_rows: 0,
    total_rows: 0,
    footer_rows: 0,
    hidden_rows: 0,
    merged_ranges: 0,
    inherited_case_id_rows: 0,
    first_data_row: null,
  };
}
