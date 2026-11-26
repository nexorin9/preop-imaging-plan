/**
 * ZIP（PKZIP）最小读取器。
 *
 * 为什么自建：xlsx 就是一个 ZIP 容器（`[Content_Types].xml` + `xl/workbook.xml`
 * + `xl/worksheets/sheetN.xml` …）。排台每日导出的投递文件只需要**读**，
 * 为了读 5 个部件引一整个 ZIP 库不划算；Node 自带 `zlib.inflateRawSync`
 * 能解开 deflate 条目，剩下的就是照着规范读中央目录。
 *
 * 只支持本产品用得到的部分：
 * - 压缩方式 0（存储）与 8（deflate）；
 * - 不支持 ZIP64（排台导出文件只有几百 KB，用不上）；
 * - 不支持加密条目（通用位标志 bit 0）——直接报错，不猜。
 *
 * 失败一律抛 `ZipError`（带错误码），由调用方映射成院内口径，
 * 不在这里吞异常，也不返回半个结果。
 */

import { inflateRawSync } from 'node:zlib';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

/** EOCD 固定 22 字节 + 最长 65535 字节注释。 */
const EOCD_MIN_SIZE = 22;
const MAX_COMMENT = 0xffff;

export class ZipError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ZipError';
    this.code = code;
  }
}

/** 中央目录里的一条记录。 */
export interface ZipEntry {
  /** 条目名（如 `xl/workbook.xml`）。 */
  name: string;
  /** 压缩方式：0 = 存储，8 = deflate。 */
  method: number;
  /** 压缩后字节数。 */
  compressed_size: number;
  /** 解压后字节数。 */
  uncompressed_size: number;
  /** 本地文件头偏移。 */
  local_header_offset: number;
  /** 通用位标志（bit 0 = 加密，bit 3 = 数据描述符）。 */
  flags: number;
}

/** 一个 ZIP 归档的中央目录。 */
export interface ZipArchive {
  entries: ZipEntry[];
  by_name: Map<string, ZipEntry>;
}

/**
 * 读中央目录。
 *
 * 做法：从文件尾往前找 EOCD 签名（注释最长 65535 字节，所以回看窗口有限），
 * 拿到中央目录偏移与条数，再逐条解析中央目录记录。
 */
export function readZipArchive(bytes: Uint8Array): ZipArchive {
  if (bytes.length < EOCD_MIN_SIZE) {
    throw new ZipError('ZIP_TRUNCATED', '文件太短，不是一个完整的 ZIP 容器。');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const windowStart = Math.max(0, bytes.length - EOCD_MIN_SIZE - MAX_COMMENT);
  let eocd = -1;
  for (let offset = bytes.length - EOCD_MIN_SIZE; offset >= windowStart; offset -= 1) {
    if (view.getUint32(offset, true) === EOCD_SIGNATURE) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) {
    throw new ZipError('ZIP_NO_EOCD', '文件里找不到 ZIP 中央目录结尾记录（不是 ZIP 容器）。');
  }

  const entry_count = view.getUint16(eocd + 10, true);
  const central_size = view.getUint32(eocd + 12, true);
  const central_offset = view.getUint32(eocd + 16, true);

  if (central_offset === 0xffffffff || entry_count === 0xffff) {
    throw new ZipError('ZIP64_UNSUPPORTED', '这是 ZIP64 归档，排台导出文件不使用该格式。');
  }
  if (central_offset + central_size > bytes.length) {
    throw new ZipError('ZIP_TRUNCATED', 'ZIP 中央目录指向的位置超出文件长度，文件可能被截断。');
  }

  const entries: ZipEntry[] = [];
  let cursor = central_offset;
  for (let index = 0; index < entry_count; index += 1) {
    if (cursor + 46 > bytes.length) {
      throw new ZipError('ZIP_TRUNCATED', 'ZIP 中央目录记录不完整，文件可能被截断。');
    }
    if (view.getUint32(cursor, true) !== CENTRAL_SIGNATURE) {
      throw new ZipError('ZIP_BAD_CENTRAL', 'ZIP 中央目录记录签名不对，文件不是标准 ZIP。');
    }
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const compressed_size = view.getUint32(cursor + 20, true);
    const uncompressed_size = view.getUint32(cursor + 24, true);
    const name_length = view.getUint16(cursor + 28, true);
    const extra_length = view.getUint16(cursor + 30, true);
    const comment_length = view.getUint16(cursor + 32, true);
    const local_header_offset = view.getUint32(cursor + 42, true);

    const name_bytes = bytes.subarray(cursor + 46, cursor + 46 + name_length);
    const name = decodeUtf8Lossy(name_bytes);

    entries.push({
      name,
      method,
      compressed_size,
      uncompressed_size,
      local_header_offset,
      flags,
    });

    cursor += 46 + name_length + extra_length + comment_length;
  }

  const by_name = new Map<string, ZipEntry>();
  for (const entry of entries) {
    if (!by_name.has(entry.name)) by_name.set(entry.name, entry);
  }
  return { entries, by_name };
}

/**
 * 解出一个条目的内容。
 *
 * 注意：**压缩后的大小以中央目录为准**（本地头里的尺寸在开了数据描述符时是 0，
 * 那是规范允许的写法）。本地头只用来定位数据起点。
 */
export function readZipEntry(bytes: Uint8Array, entry: ZipEntry): Uint8Array {
  if ((entry.flags & 0x01) !== 0) {
    throw new ZipError('ZIP_ENCRYPTED', `条目「${entry.name}」是加密的，本产品不读加密归档。`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header = entry.local_header_offset;
  if (header + 30 > bytes.length) {
    throw new ZipError('ZIP_TRUNCATED', `条目「${entry.name}」的本地文件头超出文件长度。`);
  }
  if (view.getUint32(header, true) !== LOCAL_SIGNATURE) {
    throw new ZipError('ZIP_BAD_LOCAL', `条目「${entry.name}」的本地文件头签名不对。`);
  }
  const name_length = view.getUint16(header + 26, true);
  const extra_length = view.getUint16(header + 28, true);
  const data_start = header + 30 + name_length + extra_length;
  const data_end = data_start + entry.compressed_size;
  if (data_end > bytes.length) {
    throw new ZipError('ZIP_TRUNCATED', `条目「${entry.name}」的数据段超出文件长度。`);
  }

  const raw = bytes.subarray(data_start, data_end);
  if (entry.method === 0) return raw;
  if (entry.method === 8) {
    try {
      return new Uint8Array(inflateRawSync(raw));
    } catch (error) {
      throw new ZipError(
        'ZIP_INFLATE_FAILED',
        `条目「${entry.name}」解不开：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  throw new ZipError('ZIP_UNSUPPORTED_METHOD', `条目「${entry.name}」用了不支持的压缩方式 ${entry.method}。`);
}

/** 解出指定名字的条目；不存在时返回 null。 */
export function readZipEntryByName(
  bytes: Uint8Array,
  archive: ZipArchive,
  name: string,
): Uint8Array | null {
  const entry = archive.by_name.get(name);
  if (!entry) return null;
  return readZipEntry(bytes, entry);
}

/** 文件是不是 ZIP 容器（读前 4 字节签名）。 */
export function looksLikeZip(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
  );
}

/** UTF-8 容错解码（只用于条目名这类元数据；业务数据一律走字符集嗅探）。 */
function decodeUtf8Lossy(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}
