/**
 * 本地「院内 HIS / 手麻只读视图」替身：**只出现在测试数据层**。
 *
 * 它说 MySQL / MariaDB 的**线上协议**（握手 v10、`mysql_native_password` 认证、
 * `COM_QUERY` 文本协议、OK / ERR / EOF 包），因此产品代码走的是真实协议、真实字段规范、
 * 真实凭据位——替身只顶替「那台真的 HIS 库」。
 *
 * 重要：本文件**独立实现**了协议封包与认证串计算（不 import 产品侧的封包代码），
 * 这样产品侧写错协议时测试才会红，而不是两边一起错、一起绿。
 *
 * 用途边界（写在这里，别在别处混用）：
 * - 用来验证「连不上 / 权限不足 / 视图缺列 / 客户端编码非 UTF-8」四条现场故障路径；
 * - **不是**最终对接方式：院内的真实对接是 `HIS_DB_*` 环境变量指向的真实只读视图。
 */

import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';

/* ------------------------------------------------------------------ *
 * 能力标志（与产品侧同值，但各自独立写一遍）
 * ------------------------------------------------------------------ */

const CLIENT_CONNECT_WITH_DB = 0x00000008;
const CLIENT_SECURE_CONNECTION = 0x00008000;
const CLIENT_PLUGIN_AUTH = 0x00080000;

/** 固定 scramble，保证测试可复现（真实库里是随机的）。 */
const STUB_SCRAMBLE = Buffer.from(
  Array.from({ length: 20 }, (_, index) => index + 1),
);

/* ------------------------------------------------------------------ *
 * 字符集编码器（从平台自带解码器反查编码表）
 * ------------------------------------------------------------------ */

const gbkEncoderCache = new Map<string, Map<string, Buffer>>();

/**
 * 由平台自带的 TextDecoder 反查出一张「字符 → GBK 字节」表。
 *
 * Node 只有 UTF-8 的 TextEncoder，GBK 没有官方编码器；但解码器是全的，
 * 于是把 GBK 的双字节区（lead 0x81–0xFE × trail 0x40–0xFE）逐个解出来建反表。
 * 代价是几万次解码（一次性，约几十毫秒），换来测试数据里真实的中文 GBK 字节。
 */
export function gbkEncodeTable(): Map<string, Buffer> {
  const cached = gbkEncoderCache.get('gbk');
  if (cached) return cached;

  const table = new Map<string, Buffer>();
  const decoder = new TextDecoder('gbk');
  for (let lead = 0x81; lead <= 0xfe; lead += 1) {
    for (let trail = 0x40; trail <= 0xfe; trail += 1) {
      if (trail === 0x7f) continue;
      const bytes = Buffer.from([lead, trail]);
      const text = decoder.decode(bytes);
      if (text.length === 1 && text !== '�' && !table.has(text)) {
        table.set(text, bytes);
      }
    }
  }
  gbkEncoderCache.set('gbk', table);
  return table;
}

/** 按字符集把字符串编码成字节（utf-8 走内置，其余走反表）。 */
export function encodeForCharset(value: string, charset: string): Buffer {
  const key = charset.toLowerCase();
  if (key === 'utf8' || key === 'utf8mb3' || key === 'utf8mb4' || key === 'utf-8') {
    return Buffer.from(value, 'utf8');
  }
  if (key === 'latin1') return Buffer.from(value, 'latin1');
  const table = gbkEncodeTable();
  const out: number[] = [];
  for (const char of value) {
    // ASCII 单字节区原样保留。
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x80) {
      out.push(code);
      continue;
    }
    const bytes = table.get(char);
    if (!bytes) {
      // 表里没有的字符（生僻字 / 扩展区）用 '?' 占位——真实库里就是问号。
      out.push(0x3f);
      continue;
    }
    out.push(bytes[0]!, bytes[1]!);
  }
  return Buffer.from(out);
}

/* ------------------------------------------------------------------ *
 * 替身配置
 * ------------------------------------------------------------------ */

/** 一行视图数据：列名 → 值（字符串按字符集编码；Buffer 原样下发；null 为 SQL NULL）。 */
export type StubRow = Record<string, string | Buffer | null>;

/** 命中某条语句时直接回错误包。 */
export interface StubErrorRule {
  /** 匹配 SQL 文本。 */
  match: RegExp;
  /** MySQL errno。 */
  errno: number;
  /** SQLSTATE。 */
  sqlState: string;
  /** 错误消息。 */
  message: string;
}

export interface MysqlStubOptions {
  /** 视图列名（按此顺序下发）。 */
  columns: string[];
  /** 视图数据行。 */
  rows: StubRow[];
  /** 期望的账号（默认 or_reader）。 */
  user?: string;
  /** 期望的口令（默认 stub-password）。 */
  password?: string;
  /** 错误规则：命中即回错误包。 */
  errors?: StubErrorRule[];
  /** 视图名（默认 v_or_case）。 */
  view?: string;
  /** 握手包里的服务端版本号。 */
  serverVersion?: string;
}

export interface MysqlStub {
  host: string;
  port: number;
  /** 收到过的语句（按顺序）。 */
  statements: string[];
  /** 客户端声明的字符集（`SET NAMES` 之后）。 */
  charset: string;
  close: () => Promise<void>;
}

/* ------------------------------------------------------------------ *
 * 独立实现的协议封包
 * ------------------------------------------------------------------ */

function writePacket(socket: Socket, seq: number, payload: Buffer): void {
  const header = Buffer.alloc(4);
  header.writeUIntLE(payload.length, 0, 3);
  header[3] = seq & 0xff;
  socket.write(Buffer.concat([header, payload]));
}

function lenencInt(value: number): Buffer {
  if (value < 0xfb) return Buffer.from([value]);
  if (value <= 0xffff) {
    const buf = Buffer.alloc(3);
    buf[0] = 0xfc;
    buf.writeUInt16LE(value, 1);
    return buf;
  }
  const buf = Buffer.alloc(4);
  buf[0] = 0xfd;
  buf.writeUIntLE(value, 1, 3);
  return buf;
}

function lenencString(value: Buffer): Buffer {
  return Buffer.concat([lenencInt(value.length), value]);
}

function buildOkPacket(): Buffer {
  return Buffer.concat([
    Buffer.from([0x00]),
    lenencInt(0),
    lenencInt(0),
    Buffer.from([0x02, 0x00]),
    Buffer.from([0x00, 0x00]),
  ]);
}

function buildErrPacket(errno: number, sqlState: string, message: string): Buffer {
  return Buffer.concat([
    Buffer.from([0xff]),
    Buffer.from([errno & 0xff, (errno >> 8) & 0xff]),
    Buffer.from('#', 'ascii'),
    Buffer.from(sqlState, 'ascii'),
    Buffer.from(message, 'utf8'),
  ]);
}

function buildEofPacket(): Buffer {
  return Buffer.concat([Buffer.from([0xfe]), Buffer.from([0x00, 0x00]), Buffer.from([0x02, 0x00])]);
}

function buildColumnDefinition(name: string, charsetId: number): Buffer {
  return Buffer.concat([
    lenencString(Buffer.from('def', 'utf8')),
    lenencString(Buffer.from('or_case', 'utf8')),
    lenencString(Buffer.from('v_or_case', 'utf8')),
    lenencString(Buffer.from('v_or_case', 'utf8')),
    lenencString(Buffer.from(name, 'utf8')),
    lenencString(Buffer.from(name, 'utf8')),
    lenencInt(0x0c),
    Buffer.from([charsetId & 0xff, (charsetId >> 8) & 0xff]),
    Buffer.from([0xff, 0xff, 0xff, 0x00]),
    Buffer.from([0xfd]), // VAR_STRING
    Buffer.from([0x00, 0x00]),
    Buffer.from([0x00]),
    Buffer.from([0x00, 0x00]),
  ]);
}

/** 独立实现的 native password 认证串（与产品侧同算法，各自写一遍）。 */
function expectedAuthToken(password: string, scramble: Buffer): Buffer {
  const stage1 = createHash('sha1').update(password, 'utf8').digest();
  const stage2 = createHash('sha1')
    .update(Buffer.concat([scramble, createHash('sha1').update(stage1).digest()]))
    .digest();
  const token = Buffer.alloc(stage1.length);
  for (let i = 0; i < stage1.length; i += 1) {
    token[i] = stage1[i]! ^ stage2[i]!;
  }
  return token;
}

function readCString(payload: Buffer, offset: number): { value: string; next: number } {
  const end = payload.indexOf(0, offset);
  if (end === -1) {
    return { value: payload.subarray(offset).toString('utf8'), next: payload.length };
  }
  return { value: payload.subarray(offset, end).toString('utf8'), next: end + 1 };
}

/* ------------------------------------------------------------------ *
 * 替身主体
 * ------------------------------------------------------------------ */

/** 起一个本地只读视图替身。 */
export async function startMysqlStub(options: MysqlStubOptions): Promise<MysqlStub> {
  const user = options.user ?? 'or_reader';
  const password = options.password ?? 'stub-password';
  const view = options.view ?? 'v_or_case';
  const statements: string[] = [];
  let charset = 'utf8mb4';

  const server: Server = createServer((socket: Socket) => {
    let buffer = Buffer.alloc(0);
    let authenticated = false;
    let handshakePayload: Buffer | null = null;

    const handshake = Buffer.concat([
      Buffer.from([10]),
      Buffer.from(`${options.serverVersion ?? '8.0.36-stub'}\0`, 'utf8'),
      (() => {
        const id = Buffer.alloc(4);
        id.writeUInt32LE(1001, 0);
        return id;
      })(),
      STUB_SCRAMBLE.subarray(0, 8),
      Buffer.from([0x00]),
      Buffer.from([0x0f, 0xa2]), // 能力标志低 16 位（长口令 / 长标志 / 指定库 / 协议 4.1 / 事务 / 安全连接）
      Buffer.from([0x2d]), // utf8_general_ci
      Buffer.from([0x02, 0x00]),
      Buffer.from([0x08, 0x00]), // 能力标志高 16 位（认证插件）
      Buffer.from([0x15]), // auth plugin data 长度 21
      Buffer.alloc(10),
      Buffer.concat([STUB_SCRAMBLE.subarray(8), Buffer.from([0x00])]),
      Buffer.from('mysql_native_password\0', 'utf8'),
    ]);
    writePacket(socket, 0, handshake);

    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 4) return;
        const length = buffer.readUIntLE(0, 3);
        if (buffer.length < 4 + length) return;
        const payload = buffer.subarray(4, 4 + length);
        buffer = buffer.subarray(4 + length);

        if (!authenticated) {
          handshakePayload = payload;
          const capabilities = payload.readUInt32LE(0);
          let offset = 4 + 4 + 1 + 23;
          const name = readCString(payload, offset);
          offset = name.next;
          const authLength = payload[offset] ?? 0;
          offset += 1;
          const token = payload.subarray(offset, offset + authLength);
          offset += authLength;
          if ((capabilities & CLIENT_CONNECT_WITH_DB) !== 0) {
            offset = readCString(payload, offset).next;
          }
          const plugin = (capabilities & CLIENT_PLUGIN_AUTH) !== 0
            ? readCString(payload, offset).value
            : 'mysql_native_password';

          if (name.value !== user) {
            writePacket(
              socket,
              2,
              buildErrPacket(1045, '28000', `Access denied for user '${name.value}'@'localhost'`),
            );
            socket.end();
            return;
          }
          if (plugin !== 'mysql_native_password') {
            writePacket(
              socket,
              2,
              buildErrPacket(1275, '28000', `Unsupported auth plugin '${plugin}'`),
            );
            socket.end();
            return;
          }
          if (!token.equals(expectedAuthToken(password, STUB_SCRAMBLE))) {
            writePacket(
              socket,
              2,
              buildErrPacket(1045, '28000', `Access denied for user '${name.value}'@'localhost'`),
            );
            socket.end();
            return;
          }
          authenticated = true;
          writePacket(socket, 2, buildOkPacket());
          continue;
        }

        const command = payload[0];
        if (command === 0x01) {
          socket.end();
          return;
        }
        if (command !== 0x03) {
          writePacket(socket, 1, buildErrPacket(1047, '08S01', 'Unknown command'));
          continue;
        }
        const sql = payload.subarray(1).toString('utf8');
        statements.push(sql);
        handleQuery(socket, sql);
      }
    });

    socket.on('error', () => {
      // 客户端断开：忽略。
    });

    function handleQuery(socket: Socket, sql: string): void {
      const trimmed = sql.trim();

      if (/^SET\s+NAMES/i.test(trimmed)) {
        const match = /SET\s+NAMES\s+([A-Za-z0-9_]+)/i.exec(trimmed);
        if (match?.[1]) charset = match[1].toLowerCase();
        writePacket(socket, 1, buildOkPacket());
        return;
      }

      const rule = (options.errors ?? []).find((item) => item.match.test(trimmed));
      if (rule) {
        writePacket(socket, 1, buildErrPacket(rule.errno, rule.sqlState, rule.message));
        return;
      }

      // 只回列名、不回数据：视图结构探测。
      if (/LIMIT\s+0\s*$/i.test(trimmed)) {
        writePacket(socket, 1, lenencInt(options.columns.length));
        for (const column of options.columns) {
          writePacket(socket, 1, buildColumnDefinition(column, 45));
        }
        writePacket(socket, 1, buildEofPacket());
        return;
      }

      writePacket(socket, 1, lenencInt(options.columns.length));
      for (const column of options.columns) {
        writePacket(socket, 1, buildColumnDefinition(column, 45));
      }
      for (const row of options.rows) {
        const cells: Buffer[] = [];
        for (const column of options.columns) {
          const value = row[column];
          if (value === undefined || value === null) {
            cells.push(Buffer.from([0xfb]));
            continue;
          }
          const bytes = Buffer.isBuffer(value) ? value : encodeForCharset(value, charset);
          cells.push(lenencString(bytes));
        }
        writePacket(socket, 1, Buffer.concat(cells));
      }
      writePacket(socket, 1, buildEofPacket());
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;

  return {
    host: '127.0.0.1',
    port: address.port,
    statements,
    get charset(): string {
      return charset;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
