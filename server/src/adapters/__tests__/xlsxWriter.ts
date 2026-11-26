/**
 * xlsx 夹具写出器（**测试数据层**）。
 *
 * 为什么要自己写：单测要的是**真 xlsx 文件**，不是内存里捏出来的对象。
 * 捏对象测出来的「解析器」只测了捏的那一半——合并单元格、隐藏行、
 * 共享字符串下标、日期样式这些真实结构全绕过去了。
 *
 * 这里按 OOXML 规范写出一个最小但**结构完整**的 xlsx：
 * `[Content_Types].xml` / `_rels/.rels` / `xl/workbook.xml` /
 * `xl/_rels/workbook.xml.rels` / `xl/sharedStrings.xml` / `xl/styles.xml` /
 * `xl/worksheets/sheetN.xml`，外面套一层自己写的 ZIP。
 *
 * 支持现场那几个脏点：
 * - 合并单元格（`mergeCells`）；
 * - 隐藏行（`hidden="1"`）；
 * - 共享字符串表下标引用；
 * - 日期样式的数字格（Excel 序列号 → 墙上时间）；
 * - 整个 XML 部件用 GB18030 或 UTF-16LE 编码（老排台系统导出的真实情况）。
 *
 * 本文件只在测试里用，不进产品主路径。
 */

import { deflateRawSync } from 'node:zlib';

/* ------------------------------------------------------------------ *
 * CRC32（ZIP 条目校验用）
 * ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[index]) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/* ------------------------------------------------------------------ *
 * ZIP 写出
 * ------------------------------------------------------------------ */

interface ZipPart {
  name: string;
  data: Uint8Array;
}

function writeUint16(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value & 0xffff, true);
}

function writeUint32(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value >>> 0, true);
}

/** 写一个 ZIP（deflate 压缩，方法 8）。 */
export function buildZip(parts: readonly ZipPart[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  // DOS 时间固定（夹具不需要真实时间，固定值才能保证逐字节可复现）。
  const dosTime = 0;
  const dosDate = 0x2821; // 2020-01-01

  for (const part of parts) {
    const nameBytes = new Uint8Array(Buffer.from(part.name, 'utf8'));
    const compressed = new Uint8Array(deflateRawSync(part.data));
    const checksum = crc32(part.data);

    const local = new Uint8Array(30 + nameBytes.length);
    const localView = new DataView(local.buffer);
    writeUint32(localView, 0, 0x04034b50);
    writeUint16(localView, 4, 20);
    writeUint16(localView, 6, 0);
    writeUint16(localView, 8, 8);
    writeUint16(localView, 10, dosTime);
    writeUint16(localView, 12, dosDate);
    writeUint32(localView, 14, checksum);
    writeUint32(localView, 18, compressed.length);
    writeUint32(localView, 22, part.data.length);
    writeUint16(localView, 26, nameBytes.length);
    writeUint16(localView, 28, 0);
    local.set(nameBytes, 30);

    chunks.push(local, compressed);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(centralHeader.buffer);
    writeUint32(centralView, 0, 0x02014b50);
    writeUint16(centralView, 4, 20);
    writeUint16(centralView, 6, 20);
    writeUint16(centralView, 8, 0);
    writeUint16(centralView, 10, 8);
    writeUint16(centralView, 12, dosTime);
    writeUint16(centralView, 14, dosDate);
    writeUint32(centralView, 16, checksum);
    writeUint32(centralView, 20, compressed.length);
    writeUint32(centralView, 24, part.data.length);
    writeUint16(centralView, 28, nameBytes.length);
    writeUint16(centralView, 30, 0);
    writeUint16(centralView, 32, 0);
    writeUint16(centralView, 34, 0);
    writeUint16(centralView, 36, 0);
    writeUint32(centralView, 38, 0);
    writeUint32(centralView, 42, offset);
    centralHeader.set(nameBytes, 46);
    central.push(centralHeader);

    offset += local.length + compressed.length;
  }

  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  writeUint32(eocdView, 0, 0x06054b50);
  writeUint16(eocdView, 4, 0);
  writeUint16(eocdView, 6, 0);
  writeUint16(eocdView, 8, parts.length);
  writeUint16(eocdView, 10, parts.length);
  writeUint32(eocdView, 12, centralSize);
  writeUint32(eocdView, 16, offset);
  writeUint16(eocdView, 20, 0);

  const total = offset + centralSize + eocd.length;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of [...chunks, ...central, eocd]) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * xlsx 部件
 * ------------------------------------------------------------------ */

/** 单元格夹具值。 */
export type FixtureCell =
  | string
  | number
  | boolean
  | null
  /** Excel 序列号（写成数字格 + 日期样式）。 */
  | { serial: number };

/** 一张工作表的夹具。 */
export interface FixtureSheet {
  /** 表名。 */
  name: string;
  /** 行（每行一个数组，列从 A 开始）。 */
  rows: FixtureCell[][];
  /** 隐藏行的行号（1 起）。 */
  hidden_rows?: number[];
  /** 合并区域（如 `A2:A4`）。 */
  merges?: string[];
}

/** 写出选项。 */
export interface BuildXlsxOptions {
  /** XML 部件的编码（默认 UTF-8）。 */
  xmlEncoding?: 'utf-8' | 'gb18030' | 'utf-16le';
  /** 用共享字符串表（默认 true；false 时用内联字符串）。 */
  sharedStrings?: boolean;
}

function columnLetter(index: number): string {
  let letters = '';
  let value = index + 1;
  while (value > 0) {
    const remainder = (value - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    value = Math.floor((value - 1) / 26);
  }
  return letters;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* ------------------------------------------------------------------ *
 * 文本编码（夹具侧）
 * ------------------------------------------------------------------ */

/**
 * GB18030 编码表（**用解码器反查出来的**）。
 *
 * Node 的 `TextEncoder` 只认 UTF-8，`TextDecoder` 才认 gb18030——
 * 想造一个「真·GB18030 字节」的文件，只能拿解码器当oracle：
 * 逐个试探双字节组合，看它解出来是哪个字，反向建表。
 * 全表 2 万多字，探一遍 6 毫秒，只在测试里跑一次。
 *
 * 只覆盖 GBK 的双字节区（GB18030 的四字节区只多覆盖生僻字，夹具用不上）。
 */
let gb18030Table: Map<string, number[]> | null = null;

function buildGb18030Table(): Map<string, number[]> {
  const decoder = new TextDecoder('gb18030');
  const table = new Map<string, number[]>();
  const buffer = new Uint8Array(2);
  for (let lead = 0x81; lead <= 0xfe; lead += 1) {
    for (let trail = 0x40; trail <= 0xfe; trail += 1) {
      buffer[0] = lead;
      buffer[1] = trail;
      let text: string;
      try {
        text = decoder.decode(buffer);
      } catch {
        continue;
      }
      if (text.length !== 1) continue;
      if (text.codePointAt(0) === 0xfffd) continue;
      if (!table.has(text)) table.set(text, [lead, trail]);
    }
  }
  return table;
}

/** 按指定编码把文本编成字节。 */
export function encodeText(
  text: string,
  encoding: 'utf-8' | 'gb18030' | 'utf-16le',
): Uint8Array {
  if (encoding === 'utf-8') return new Uint8Array(Buffer.from(text, 'utf8'));
  if (encoding === 'utf-16le') return new Uint8Array(Buffer.from(text, 'utf16le'));

  if (gb18030Table === null) gb18030Table = buildGb18030Table();
  const out: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x80) {
      out.push(code);
      continue;
    }
    const pair = gb18030Table.get(char);
    if (!pair) {
      throw new Error(`夹具里有 GB18030 编不出来的字符：「${char}」（U+${code.toString(16)}）。`);
    }
    out.push(pair[0], pair[1]);
  }
  return new Uint8Array(out);
}

/** Excel 序列号 → 日期样式用的数字（1900 纪元）。 */
function excelSerial(dateTime: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(dateTime);
  if (!match) return 0;
  const epoch = Date.UTC(1899, 11, 30);
  const days = (Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) - epoch) / 86_400_000;
  const seconds = Number(match[4]) * 3600 + Number(match[5]) * 60 + Number(match[6] ?? '0');
  return days + seconds / 86_400;
}

/**
 * 写出一个 xlsx。
 *
 * 编码整包切换：`xmlEncoding: 'gb18030'` 时所有 XML 部件都用 GB18030 编码，
 * 且 XML 声明里写 `encoding="GB18030"`——这是老排台系统（POI 导出）的真实产物。
 */
export function buildXlsx(
  sheets: readonly FixtureSheet[],
  options: BuildXlsxOptions = {},
): Uint8Array {
  const encoding = options.xmlEncoding ?? 'utf-8';
  const useSharedStrings = options.sharedStrings !== false;

  const encoder = (text: string): Uint8Array => encodeText(text, encoding);
  const declaration =
    encoding === 'utf-8'
      ? '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      : encoding === 'gb18030'
        ? '<?xml version="1.0" encoding="GB18030" standalone="yes"?>'
        : '<?xml version="1.0" encoding="UTF-16LE" standalone="yes"?>';

  const sharedStrings: string[] = [];
  const sharedIndex = new Map<string, number>();

  const sheetXml = sheets.map((sheet) => {
    const rowsXml: string[] = [];
    sheet.rows.forEach((row, rowIndex) => {
      const rowNumber = rowIndex + 1;
      const hidden = sheet.hidden_rows?.includes(rowNumber) ? ' hidden="1"' : '';
      const cellsXml: string[] = [];
      row.forEach((cell, columnIndex) => {
        if (cell === null || cell === undefined) return;
        const reference = `${columnLetter(columnIndex)}${rowNumber}`;
        if (typeof cell === 'object' && 'serial' in cell) {
          cellsXml.push(`<c r="${reference}" s="1"><v>${cell.serial}</v></c>`);
          return;
        }
        if (typeof cell === 'number') {
          cellsXml.push(`<c r="${reference}"><v>${cell}</v></c>`);
          return;
        }
        if (typeof cell === 'boolean') {
          cellsXml.push(`<c r="${reference}" t="b"><v>${cell ? 1 : 0}</v></c>`);
          return;
        }
        if (useSharedStrings) {
          let index = sharedIndex.get(cell);
          if (index === undefined) {
            index = sharedStrings.length;
            sharedStrings.push(cell);
            sharedIndex.set(cell, index);
          }
          cellsXml.push(`<c r="${reference}" t="s"><v>${index}</v></c>`);
          return;
        }
        cellsXml.push(`<c r="${reference}" t="inlineStr"><is><t>${escapeXml(cell)}</t></is></c>`);
      });
      rowsXml.push(
        cellsXml.length > 0
          ? `<row r="${rowNumber}"${hidden}>${cellsXml.join('')}</row>`
          : `<row r="${rowNumber}"${hidden}/>`,
      );
    });

    const mergeXml =
      sheet.merges && sheet.merges.length > 0
        ? `<mergeCells count="${sheet.merges.length}">${sheet.merges
            .map((ref) => `<mergeCell ref="${ref}"/>`)
            .join('')}</mergeCells>`
        : '';

    return (
      `${declaration}` +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      `<sheetData>${rowsXml.join('')}</sheetData>` +
      mergeXml +
      '</worksheet>'
    );
  });

  const contentTypes =
    `${declaration}` +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    (useSharedStrings
      ? '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>'
      : '') +
    sheets
      .map(
        (_sheet, index) =>
          `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
      )
      .join('') +
    '</Types>';

  const rootRels =
    `${declaration}` +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';

  const workbook =
    `${declaration}` +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets>${sheets
      .map((sheet, index) => `<sheet name="${escapeXml(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
      .join('')}</sheets>` +
    '</workbook>';

  const workbookRels =
    `${declaration}` +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    sheets
      .map(
        (_sheet, index) =>
          `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`,
      )
      .join('') +
    '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '</Relationships>';

  // styles：第 0 个 xf 是普通格式，第 1 个（s="1"）是日期格式。
  const styles =
    `${declaration}` +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<numFmts count="1"><numFmt numFmtId="176" formatCode="yyyy\\-mm\\-dd\\ hh:mm:ss"/></numFmts>' +
    '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="176" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>' +
    '</styleSheet>';

  const parts: ZipPart[] = [
    { name: '[Content_Types].xml', data: encoder(contentTypes) },
    { name: '_rels/.rels', data: encoder(rootRels) },
    { name: 'xl/workbook.xml', data: encoder(workbook) },
    { name: 'xl/_rels/workbook.xml.rels', data: encoder(workbookRels) },
    { name: 'xl/styles.xml', data: encoder(styles) },
  ];
  if (useSharedStrings) {
    parts.push({
      name: 'xl/sharedStrings.xml',
      data: encoder(
        `${declaration}` +
          '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="' +
          `${sharedStrings.length}" uniqueCount="${sharedStrings.length}">` +
          sharedStrings.map((text) => `<si><t>${escapeXml(text)}</t></si>`).join('') +
          '</sst>',
      ),
    });
  }
  sheets.forEach((_sheet, index) => {
    parts.push({ name: `xl/worksheets/sheet${index + 1}.xml`, data: encoder(sheetXml[index]) });
  });

  return buildZip(parts);
}

/** 写出一个被改名成 `.xlsx` 的 CSV（分隔符文本容器）。 */
export function buildDelimitedText(
  rows: readonly (readonly string[])[],
  options: { delimiter?: string; encoding?: 'utf-8' | 'utf-16le' | 'gb18030'; bom?: boolean } = {},
): Uint8Array {
  const delimiter = options.delimiter ?? ',';
  const encoding = options.encoding ?? 'utf-8';
  const encoder = (text: string): Uint8Array => encodeText(text, encoding);
  const body = rows.map((row) => row.join(delimiter)).join('\r\n');
  const payload = encoder(body);
  if (!options.bom) return payload;
  const bom =
    encoding === 'utf-16le'
      ? new Uint8Array([0xff, 0xfe])
      : encoding === 'gb18030'
        ? new Uint8Array([0x84, 0x31])
        : new Uint8Array([0xef, 0xbb, 0xbf]);
  const out = new Uint8Array(bom.length + payload.length);
  out.set(bom, 0);
  out.set(payload, bom.length);
  return out;
}

/** 把 `2026-11-25 08:30:00` 转成 Excel 序列号（夹具里写日期格用）。 */
export { excelSerial };
