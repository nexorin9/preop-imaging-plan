/**
 * xlsx 读取器（OOXML SpreadsheetML）。
 *
 * 读的是**真实 xlsx 格式**：一个 ZIP 容器，里面是几个 XML 部件——
 *
 *   xl/workbook.xml            工作表清单（表名）
 *   xl/_rels/workbook.xml.rels  工作表部件的路径
 *   xl/sharedStrings.xml        共享字符串表（xlsx 里文字都存在这里，按下标引用）
 *   xl/styles.xml              样式（用来判断某个数字格是不是日期）
 *   xl/worksheets/sheetN.xml   行与单元格
 *
 * 本产品只把排台台次读出来，所以只解析这几件事：
 * - 每行的单元格（列号 → 值）；
 * - 隐藏行（`hidden="1"`）——排台导出里用来藏「已取消的台次」；
 * - 合并单元格区域（`mergeCells`）——台次号那列常被合并；
 * - 日期样式的数字格（Excel 序列号 → `YYYY-MM-DD HH:mm:ss`）。
 *
 * XML 解析用面向标签的扫描（OOXML 是机器生成的，结构固定），
 * 不引第三方解析器；但**文本内容仍走字符集嗅探**——老排台系统导出的
 * xlsx 里 `sharedStrings.xml` 的 XML 声明可能写着 GB18030。
 */

import { decodeBytes, detectCharset, readDeclaredCharset } from './charset.ts';
import { looksLikeZip, readZipArchive, readZipEntry, readZipEntryByName, ZipError } from './zip.ts';

/** 单元格。 */
export interface XlsxCell {
  /** 单元格值（文本 / 数字 / 布尔 / null）。 */
  value: string | number | boolean | null;
  /** 原始文本（数字格保留 `<v>` 原文，避免浮点尾数在转字符串时变形）。 */
  text: string;
  /** 单元格类型：`s` 共享字符串 / `inlineStr` / `str` / `b` 布尔 / `e` 错误 / `n` 数字 / `d` 日期串。 */
  type: string;
  /** 样式索引（判断日期格式用）。 */
  style: number;
}

/** 一行。 */
export interface XlsxRow {
  /** 行号（1 起，工作表内）。 */
  row_number: number;
  /** 是否隐藏行。 */
  hidden: boolean;
  /** 单元格：列索引（0 起）→ 单元格。 */
  cells: Map<number, XlsxCell>;
}

/** 合并区域（1 起行列）。 */
export interface XlsxMergeRange {
  start_row: number;
  start_col: number;
  end_row: number;
  end_col: number;
}

/** 一张工作表。 */
export interface XlsxSheet {
  /** 表名（工作簿里写的名字）。 */
  name: string;
  /** 行。 */
  rows: XlsxRow[];
  /** 合并区域。 */
  merges: XlsxMergeRange[];
}

/** 一个工作簿。 */
export interface XlsxWorkbook {
  sheets: XlsxSheet[];
  /** 读取过程中的告警（不影响读出，但要让上层知道）。 */
  warnings: string[];
  /** 容器格式：`xlsx` = ZIP 容器；`text` = 其实是分隔符文本（常见于改名成 .xlsx 的 CSV）。 */
  container: 'xlsx' | 'text';
  /** 载数据的那个部件用的字符集。 */
  charset: string;
  /** 字符集的判定依据（中文，写进读取报告）。 */
  charset_reason: string;
}

/** 读取 xlsx 失败（抛给上层映射成院内口径）。 */
export class XlsxReadError extends Error {
  readonly code: string;
  readonly detail: string | null;

  constructor(code: string, message: string, detail: string | null = null) {
    super(message);
    this.name = 'XlsxReadError';
    this.code = code;
    this.detail = detail;
  }
}

/* ------------------------------------------------------------------ *
 * XML 小工具
 * ------------------------------------------------------------------ */

/** 解 XML 实体。 */
export function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    const code = Number.parseInt(entity.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : match;
  });
}

/** 解析标签属性（`r="A1" t="s"` → `{r:'A1', t:'s'}`）。 */
export function parseXmlAttributes(tagBody: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_:][\w:.-]*)\s*=\s*"([^"]*)"|([A-Za-z_:][\w:.-]*)\s*=\s*'([^']*)'/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(tagBody)) !== null) {
    const name = match[1] ?? match[3];
    const value = match[2] ?? match[4] ?? '';
    attrs[name] = decodeXmlEntities(value);
  }
  return attrs;
}

/** 列字母 → 列索引（0 起）：`A`→0、`B`→1、`AA`→26。 */
export function columnLetterToIndex(letters: string): number {
  let index = 0;
  for (const letter of letters.toUpperCase()) {
    const code = letter.charCodeAt(0);
    if (code < 65 || code > 90) break;
    index = index * 26 + (code - 64);
  }
  return index - 1;
}

/** 单元格引用 `B12` → { column: 1, row: 12 }。 */
export function parseCellReference(reference: string): { column: number; row: number } {
  const match = /^([A-Za-z]+)(\d+)$/.exec(reference.trim());
  if (!match) return { column: -1, row: -1 };
  return { column: columnLetterToIndex(match[1]), row: Number.parseInt(match[2], 10) };
}

/** 合并区域引用 `A2:B4` → 区域。 */
export function parseMergeReference(reference: string): XlsxMergeRange | null {
  const parts = reference.split(':');
  if (parts.length !== 2) return null;
  const start = parseCellReference(parts[0]);
  const end = parseCellReference(parts[1]);
  if (start.row < 0 || end.row < 0) return null;
  return {
    start_row: Math.min(start.row, end.row),
    start_col: Math.min(start.column, end.column),
    end_row: Math.max(start.row, end.row),
    end_col: Math.max(start.column, end.column),
  };
}

/* ------------------------------------------------------------------ *
 * 样式（判断日期）
 * ------------------------------------------------------------------ */

/** 内置日期格式号（ECMA-376 里这些 numFmtId 是日期 / 时间 / 日期时间）。 */
const BUILTIN_DATE_FORMATS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53,
  54, 55, 56, 57, 58,
]);

/** 自定义格式串里含 y/m/d/h 就当日期看（排除被反斜杠转义的字符与颜色/条件段）。 */
function formatCodeLooksLikeDate(code: string): boolean {
  let cleaned = code.replace(/\[[^\]]*\]/g, '').replace(/"[^"]*"/g, '');
  cleaned = cleaned.replace(/\\./g, '');
  return /[ymdhs]/i.test(cleaned);
}

interface StyleTable {
  /** 样式索引 → 是否日期格式。 */
  is_date: boolean[];
}

function parseStyles(xml: string): StyleTable {
  const customFormats = new Map<number, string>();
  const numFmtRe = /<numFmt\b([^>]*?)\/>/g;
  let match: RegExpExecArray | null;
  while ((match = numFmtRe.exec(xml)) !== null) {
    const attrs = parseXmlAttributes(match[1]);
    const id = Number.parseInt(attrs.numFmtId ?? '', 10);
    if (Number.isFinite(id)) customFormats.set(id, attrs.formatCode ?? '');
  }

  const isDate: boolean[] = [];
  const cellXfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml);
  if (!cellXfs) return { is_date: isDate };
  const xfRe = /<xf\b([^>]*?)(?:\/>|>[\s\S]*?<\/xf>)/g;
  let index = 0;
  while ((match = xfRe.exec(cellXfs[1])) !== null) {
    const attrs = parseXmlAttributes(match[1]);
    const numFmtId = Number.parseInt(attrs.numFmtId ?? '0', 10);
    let date = BUILTIN_DATE_FORMATS.has(numFmtId);
    if (!date && customFormats.has(numFmtId)) {
      date = formatCodeLooksLikeDate(customFormats.get(numFmtId) ?? '');
    }
    isDate[index] = date;
    index += 1;
  }
  return { is_date: isDate };
}

/* ------------------------------------------------------------------ *
 * 共享字符串
 * ------------------------------------------------------------------ */

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let match: RegExpExecArray | null;
  while ((match = siRe.exec(xml)) !== null) {
    let text = '';
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let inner: RegExpExecArray | null;
    while ((inner = tRe.exec(match[1])) !== null) {
      text += decodeXmlEntities(inner[1]);
    }
    strings.push(text);
  }
  return strings;
}

/* ------------------------------------------------------------------ *
 * 工作表
 * ------------------------------------------------------------------ */

const EXCEL_EPOCH_UTC = Date.UTC(1899, 11, 30);
const MS_PER_DAY = 86_400_000;

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

/**
 * Excel 序列号 → `YYYY-MM-DD HH:mm:ss`。
 *
 * 按 1900 纪元（1899-12-30）换算——Excel 把 1900 当闰年，纪元取 12-30 正好对上真实日期。
 * 序列号记的是**墙上时间**（Excel 里没有时区），所以换算出来就是墙上的钟点，
 * 不再做时区平移——平移一次就多挪 8 小时。
 */
export function excelSerialToWallTime(serial: number): string {
  if (!Number.isFinite(serial)) return '';
  const days = Math.floor(serial);
  const fraction = serial - days;
  const epochMs = EXCEL_EPOCH_UTC + days * MS_PER_DAY + Math.round(fraction * MS_PER_DAY);
  const wall = new Date(epochMs);
  return (
    `${wall.getUTCFullYear()}-${pad(wall.getUTCMonth() + 1)}-${pad(wall.getUTCDate())} ` +
    `${pad(wall.getUTCHours())}:${pad(wall.getUTCMinutes())}:${pad(wall.getUTCSeconds())}`
  );
}

function parseSheetXml(
  xml: string,
  sharedStrings: readonly string[],
  styles: StyleTable,
): { rows: XlsxRow[]; merges: XlsxMergeRange[] } {
  const rows: XlsxRow[] = [];
  const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const attrs = parseXmlAttributes(rowMatch[1]);
    const rowNumber = Number.parseInt(attrs.r ?? '0', 10);
    const hidden = attrs.hidden === '1' || attrs.hidden === 'true';
    const cells = new Map<number, XlsxCell>();

    const body = rowMatch[2] ?? '';
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cellMatch: RegExpExecArray | null;
    let fallbackColumn = 0;
    while ((cellMatch = cellRe.exec(body)) !== null) {
      const cellAttrs = parseXmlAttributes(cellMatch[1]);
      const type = cellAttrs.t ?? 'n';
      const style = Number.parseInt(cellAttrs.s ?? '0', 10) || 0;
      const reference = cellAttrs.r ?? '';
      let column = reference ? parseCellReference(reference).column : fallbackColumn;
      if (column < 0) column = fallbackColumn;
      fallbackColumn = column + 1;

      const inner = cellMatch[2] ?? '';
      const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
      const rawValue = vMatch ? decodeXmlEntities(vMatch[1]) : '';

      let text = '';
      let value: string | number | boolean | null = null;

      if (type === 's') {
        const index = Number.parseInt(rawValue, 10);
        text = Number.isFinite(index) ? (sharedStrings[index] ?? '') : '';
        value = text;
      } else if (type === 'inlineStr') {
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let piece: RegExpExecArray | null;
        while ((piece = tRe.exec(inner)) !== null) text += decodeXmlEntities(piece[1]);
        value = text;
      } else if (type === 'str') {
        text = rawValue;
        value = rawValue;
      } else if (type === 'b') {
        text = rawValue;
        value = rawValue === '1' || rawValue === 'true';
      } else if (type === 'e') {
        text = rawValue;
        value = rawValue;
      } else if (type === 'd') {
        text = rawValue;
        value = rawValue;
      } else {
        // 数字格：日期样式先换算成墙上时间，其余保留原始文本（数字格的原文才是准的）。
        text = rawValue;
        if (rawValue === '') {
          value = null;
        } else if (styles.is_date[style]) {
          const serial = Number.parseFloat(rawValue);
          value = Number.isFinite(serial) ? excelSerialToWallTime(serial) : rawValue;
        } else {
          value = rawValue;
        }
      }

      cells.set(column, { value, text, type, style });
    }

    rows.push({ row_number: rowNumber, hidden, cells });
  }

  const merges: XlsxMergeRange[] = [];
  const mergeRe = /<mergeCell\b([^>]*?)\/>/g;
  let mergeMatch: RegExpExecArray | null;
  while ((mergeMatch = mergeRe.exec(xml)) !== null) {
    const attrs = parseXmlAttributes(mergeMatch[1]);
    const range = parseMergeReference(attrs.ref ?? '');
    if (range) merges.push(range);
  }

  return { rows, merges };
}

/* ------------------------------------------------------------------ *
 * 工作簿
 * ------------------------------------------------------------------ */

/** 部件名 → 解码后的 XML 文本与该部件的字符集判定。 */
function decodeXmlPart(
  bytes: Uint8Array,
  override: string | null = null,
): { text: string; charset: string; reason: string } {
  const declared = readDeclaredCharset(bytes);
  const detection = detectCharset(bytes, declared, override);
  if (detection.first_bad_offset !== null) {
    throw new XlsxReadError(
      'XLSX_BAD_CHARSET',
      `部件的字符集认不出：${detection.reason}`,
      `第 ${detection.first_bad_offset} 字节起解不开，原值前 16 字节 ${detection.hex_prefix}`,
    );
  }
  return {
    text: decodeBytes(bytes, detection).text,
    charset: detection.label,
    reason: detection.reason,
  };
}

/**
 * 读工作簿。
 *
 * 容器只有两种可能：
 * - ZIP（真 xlsx）：按 OOXML 部件读；
 * - 文本（其实是被改名成 `.xlsx` 的 CSV / TSV）：按分隔符读。
 *   现场真的见过——排台系统导出 CSV 后直接改后缀发到共享目录。
 *
 * @param options.charset 站点显式配置的字符集；配了就按它读，不再按字节猜。
 *   BOM 仍然最优先——文件对自己的编码的硬声明比外部配置更硬。
 */
export function readXlsx(
  bytes: Uint8Array,
  options: { charset?: string | null } = {},
): XlsxWorkbook {
  const override = options.charset ?? null;
  if (!looksLikeZip(bytes)) {
    return readDelimitedWorkbook(bytes, { charset: override });
  }

  let archive;
  try {
    archive = readZipArchive(bytes);
  } catch (error) {
    if (error instanceof ZipError) {
      throw new XlsxReadError('XLSX_BAD_CONTAINER', `这个 xlsx 打不开：${error.message}`, error.code);
    }
    throw error;
  }

  const warnings: string[] = [];
  let sheetCharset = 'UTF-8';
  let sheetCharsetReason = '部件没有单独的字符集声明，按 UTF-8 读取。';
  const part = (name: string): string | null => {
    const raw = readZipEntryByName(bytes, archive, name);
    if (!raw) return null;
    return decodeXmlPart(raw, override).text;
  };

  const workbookXml = part('xl/workbook.xml');
  if (workbookXml === null) {
    throw new XlsxReadError('XLSX_NO_WORKBOOK', '这个 xlsx 里找不到工作簿部件（xl/workbook.xml）。');
  }
  const relsXml = part('xl/_rels/workbook.xml.rels') ?? '';
  const sharedStringsXml = part('xl/sharedStrings.xml') ?? '';
  const stylesXml = part('xl/styles.xml') ?? '';

  const sharedStrings = parseSharedStrings(sharedStringsXml);
  const styles = parseStyles(stylesXml);

  // rId → 部件路径
  const relTargets = new Map<string, string>();
  const relRe = /<Relationship\b([^>]*?)\/>/g;
  let relMatch: RegExpExecArray | null;
  while ((relMatch = relRe.exec(relsXml)) !== null) {
    const attrs = parseXmlAttributes(relMatch[1]);
    if (attrs.Id && attrs.Target) relTargets.set(attrs.Id, attrs.Target);
  }

  const sheets: XlsxSheet[] = [];
  const sheetRe = /<sheet\b([^>]*?)\/>/g;
  let sheetMatch: RegExpExecArray | null;
  while ((sheetMatch = sheetRe.exec(workbookXml)) !== null) {
    const attrs = parseXmlAttributes(sheetMatch[1]);
    const name = attrs.name ?? '';
    const relId = attrs['r:id'] ?? attrs.id ?? '';
    let target = relId ? (relTargets.get(relId) ?? '') : '';
    if (!target) {
      // 没有关系部件时按序号兜底（第 n 张表 → xl/worksheets/sheet{n}.xml）。
      target = `worksheets/sheet${sheets.length + 1}.xml`;
    }
    if (target.startsWith('/')) target = target.slice(1);
    else if (!target.startsWith('xl/')) target = `xl/${target}`;

    const entry = archive.by_name.get(target);
    if (!entry) {
      warnings.push(`工作表「${name}」的部件 ${target} 不在归档里，已跳过。`);
      continue;
    }
    let sheetXml: string;
    let charset: string;
    let reason: string;
    try {
      const decoded = decodeXmlPart(readZipEntry(bytes, entry), override);
      sheetXml = decoded.text;
      charset = decoded.charset;
      reason = decoded.reason;
    } catch (error) {
      if (error instanceof ZipError) {
        warnings.push(`工作表「${name}」解不开：${error.message}`);
        continue;
      }
      throw error;
    }
    if (sheets.length === 0) {
      sheetCharset = charset;
      sheetCharsetReason = reason;
    }
    const parsed = parseSheetXml(sheetXml, sharedStrings, styles);
    sheets.push({ name, rows: parsed.rows, merges: parsed.merges });
  }

  if (sheets.length === 0) {
    throw new XlsxReadError('XLSX_NO_SHEET', '这个 xlsx 里一张工作表都没读出来。');
  }
  return {
    sheets,
    warnings,
    container: 'xlsx',
    charset: sheetCharset,
    charset_reason: sheetCharsetReason,
  };
}

/**
 * 读被改名成 `.xlsx` 的分隔符文本（CSV / TSV）。
 *
 * 分隔符按出现频次猜（逗号 / 制表符 / 分号），猜不出来按逗号。
 * 行按物理行切（不做引号内换行的完整 CSV 解析——排台导出没有字段内换行）。
 */
export function readDelimitedWorkbook(
  bytes: Uint8Array,
  options: { charset?: string | null } = {},
): XlsxWorkbook {
  const declared = readDeclaredCharset(bytes);
  const detection = detectCharset(bytes, declared, options.charset ?? null);
  if (detection.first_bad_offset !== null) {
    throw new XlsxReadError(
      'XLSX_BAD_CHARSET',
      `这个文件的字符集认不出：${detection.reason}`,
      `第 ${detection.first_bad_offset} 字节起解不开，原值前 16 字节 ${detection.hex_prefix}`,
    );
  }
  const text = decodeBytes(bytes, detection).text;
  const delimiter = guessDelimiter(text);

  const lines = text.split(/\r\n|\n|\r/);
  const rows: XlsxRow[] = [];
  lines.forEach((line, index) => {
    if (line.trim() === '') return;
    const cells = new Map<number, XlsxCell>();
    splitDelimitedLine(line, delimiter).forEach((piece, column) => {
      cells.set(column, { value: piece, text: piece, type: 'str', style: 0 });
    });
    rows.push({ row_number: index + 1, hidden: false, cells });
  });

  return {
    sheets: [{ name: '投递文件', rows, merges: [] }],
    warnings: [],
    container: 'text',
    charset: detection.label,
    charset_reason: detection.reason,
  };
}

/** 猜分隔符：数一遍各候选在首行里出现的次数，取最多的。 */
export function guessDelimiter(text: string): string {
  const firstLine = text.split(/\r\n|\n|\r/)[0] ?? '';
  const candidates = [',', '\t', ';'];
  let best = ',';
  let bestCount = 0;
  for (const candidate of candidates) {
    let count = 0;
    for (const char of firstLine) if (char === candidate) count += 1;
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

/** 按分隔符切一行（支持双引号包裹与转义双引号）。 */
export function splitDelimitedLine(line: string, delimiter: string): string[] {
  const out: string[] = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
      continue;
    }
    if (char === delimiter) {
      out.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  out.push(current);
  return out;
}
