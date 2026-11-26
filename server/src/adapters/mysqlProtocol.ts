/**
 * MySQL / MariaDB 线上协议客户端（只读场景的最小可用子集）。
 *
 * 为什么自己写而不是引三方驱动：
 * - 本产品对院内库的访问只有一条：**只读账号查只读视图**。
 *   通用驱动会把「连不上」「权限不足」「视图不存在」「列改名」压成同一个异常，
 *   而这四类在院内的处理动作完全不同（找信息科开权限 / 换账号 / 核对视图定义 / 改视图）。
 *   自己持有错误包原文，才能把这些现场事故区分开。
 * - 零运行时依赖：院内离线部署不用带 node_modules（与本项目其余部分一致）。
 *
 * 实现范围（够用即可，不做完整协议）：
 * - 握手包 v10 + `mysql_native_password` / `caching_sha2_password`（快速认证路径）
 * - `COM_QUERY` 文本协议：列定义 + 行数据（长度编码字符串）
 * - 服务端错误包（errno + SQLSTATE + 消息）原样透出，供上层映射
 * - `SET NAMES <charset>` 显式声明客户端与结果集字符集
 *
 * 不做：预处理语句（COM_STMT_*）、事务、压缩、TLS 握手。
 * 本产品只在院内内网用只读账号取数，传输层由院内网络域负责；
 * 若日后要跨网段访问，改用带 TLS 的驱动并在本文件外层补一层 TLS 终结即可，
 * 上层适配器（sqlAdapter.ts）不感知这一层。
 */

import { createHash } from 'node:crypto';
import { connect as netConnect } from 'node:net';
import type { Socket } from 'node:net';

/* ------------------------------------------------------------------ *
 * 协议常量
 * ------------------------------------------------------------------ */

const CLIENT_LONG_PASSWORD = 0x00000001;
const CLIENT_LONG_FLAG = 0x00000004;
const CLIENT_CONNECT_WITH_DB = 0x00000008;
const CLIENT_PROTOCOL_41 = 0x00000200;
const CLIENT_TRANSACTIONS = 0x00002000;
const CLIENT_SECURE_CONNECTION = 0x00008000;
const CLIENT_PLUGIN_AUTH = 0x00080000;

const COM_QUIT = 0x01;
const COM_QUERY = 0x03;

const MAX_PACKET_SIZE = 0x0100_0000;

/** 字符集名 → 握手包里的 charset 编号。 */
const CHARSET_IDS: Record<string, number> = {
  utf8: 33,
  utf8mb3: 33,
  utf8mb4: 45,
  gbk: 28,
  gb18030: 28,
  big5: 1,
  latin1: 8,
};

/** 字符集名 → TextDecoder 标签（Node 自带完整 ICU，GB18030 / GBK 均可解）。 */
const DECODER_LABELS: Record<string, string> = {
  utf8: 'utf-8',
  utf8mb3: 'utf-8',
  utf8mb4: 'utf-8',
  gbk: 'gbk',
  gb18030: 'gb18030',
  big5: 'big5',
  latin1: 'latin1',
};

/** 本模块支持的字符集（白名单：不允许任意串进 `SET NAMES`）。 */
export const SUPPORTED_CHARSETS = Object.keys(CHARSET_IDS);

/** 字符集名 → TextDecoder 标签；不支持则抛错。 */
export function decoderLabelForCharset(charset: string): string {
  const key = charset.trim().toLowerCase();
  const label = DECODER_LABELS[key];
  if (!label) {
    throw new MySqlProtocolError(
      `MYSQL_UNSUPPORTED_CHARSET`,
      `不支持的字符集「${charset}」；本产品支持：${SUPPORTED_CHARSETS.join(' / ')}。`,
      'protocol',
    );
  }
  return label;
}

/* ------------------------------------------------------------------ *
 * 错误
 * ------------------------------------------------------------------ */

/** 错误种类：决定上层怎么映射成院内口径。 */
export type MySqlErrorKind = 'server' | 'network' | 'timeout' | 'auth' | 'protocol';

/** MySQL 协议层错误。 */
export class MySqlProtocolError extends Error {
  readonly code: string;
  readonly kind: MySqlErrorKind;
  /** 服务端 errno（服务端错误包才有）。 */
  readonly errno: number | null;
  /** 服务端 SQLSTATE（服务端错误包才有）。 */
  readonly sqlState: string | null;

  constructor(
    code: string,
    message: string,
    kind: MySqlErrorKind,
    errno: number | null = null,
    sqlState: string | null = null,
  ) {
    super(message);
    this.name = 'MySqlProtocolError';
    this.code = code;
    this.kind = kind;
    this.errno = errno;
    this.sqlState = sqlState;
  }
}

/* ------------------------------------------------------------------ *
 * 字节流：把 socket 的分片还原成按长度取字节
 * ------------------------------------------------------------------ */

interface StreamWaiter {
  need: number;
  resolve: (chunk: Buffer) => void;
  reject: (error: Error) => void;
}

class ByteStream {
  private chunks: Buffer[] = [];
  private size = 0;
  private waiters: StreamWaiter[] = [];
  private failure: Error | null = null;

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    this.pump();
  }

  fail(error: Error): void {
    this.failure = error;
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter.reject(error);
  }

  read(size: number): Promise<Buffer> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.size >= size) return Promise.resolve(this.take(size));
    return new Promise<Buffer>((resolve, reject) => {
      this.waiters.push({ need: size, resolve, reject });
    });
  }

  private pump(): void {
    while (this.waiters.length > 0) {
      const waiter = this.waiters[0]!;
      if (this.size < waiter.need) break;
      this.waiters.shift();
      waiter.resolve(this.take(waiter.need));
    }
  }

  private take(size: number): Buffer {
    const out = Buffer.alloc(size);
    let filled = 0;
    while (filled < size) {
      const head = this.chunks[0]!;
      const need = size - filled;
      if (head.length <= need) {
        head.copy(out, filled);
        filled += head.length;
        this.chunks.shift();
      } else {
        head.copy(out, filled, 0, need);
        this.chunks[0] = head.subarray(need);
        filled = size;
      }
    }
    this.size -= size;
    return out;
  }
}

/* ------------------------------------------------------------------ *
 * 长度编码（length-encoded）读写
 * ------------------------------------------------------------------ */

function readLengthEncodedInt(payload: Buffer, offset: number): { value: number; next: number } {
  const first = payload[offset];
  if (first === undefined) throw new MySqlProtocolError('MYSQL_BAD_PACKET', '数据包不完整（长度编码为空）。', 'protocol');
  if (first < 0xfb) return { value: first, next: offset + 1 };
  if (first === 0xfb) return { value: -1, next: offset + 1 }; // NULL
  if (first === 0xfc) {
    return { value: payload.readUInt16LE(offset + 1), next: offset + 3 };
  }
  if (first === 0xfd) {
    return { value: payload.readUIntLE(offset + 1, 3), next: offset + 4 };
  }
  const value = payload.readUInt32LE(offset + 1);
  return { value, next: offset + 5 };
}

function readLengthEncodedString(payload: Buffer, offset: number): { value: Buffer; next: number } {
  const { value, next } = readLengthEncodedInt(payload, offset);
  if (value < 0) return { value: Buffer.alloc(0), next };
  const end = next + value;
  return { value: payload.subarray(next, end), next: end };
}

function skipLengthEncodedString(payload: Buffer, offset: number): number {
  return readLengthEncodedString(payload, offset).next;
}

function skipLengthEncodedInt(payload: Buffer, offset: number): number {
  return readLengthEncodedInt(payload, offset).next;
}

/* ------------------------------------------------------------------ *
 * 认证
 * ------------------------------------------------------------------ */

/** `mysql_native_password`：SHA1(password) XOR SHA1(scramble + SHA1(SHA1(password)))。 */
export function nativePasswordToken(password: string, scramble: Buffer): Buffer {
  if (password === '') return Buffer.alloc(0);
  const stage1 = createHash('sha1').update(password, 'utf8').digest();
  const stage2 = createHash('sha1')
    .update(Buffer.concat([scramble, createHash('sha1').update(stage1).digest()]))
    .digest();
  const token = Buffer.alloc(stage1.length);
  for (let i = 0; i < stage1.length; i += 1) {
    token[i] = stage1[i]! ^ stage2[i % stage2.length]!;
  }
  return token;
}

/** `caching_sha2_password` 快速认证路径。 */
export function cachingSha2Token(password: string, scramble: Buffer): Buffer {
  if (password === '') return Buffer.alloc(0);
  const h1 = createHash('sha256').update(password, 'utf8').digest();
  const h2 = createHash('sha256').update(h1).digest();
  const h3 = createHash('sha256').update(Buffer.concat([h2, scramble])).digest();
  const token = Buffer.alloc(h1.length);
  for (let i = 0; i < h1.length; i += 1) {
    token[i] = h1[i]! ^ h3[i % h3.length]!;
  }
  return token;
}

function authToken(plugin: string, password: string, scramble: Buffer): Buffer {
  switch (plugin) {
    case 'mysql_native_password':
      return nativePasswordToken(password, scramble);
    case 'caching_sha2_password':
      return cachingSha2Token(password, scramble);
    default:
      throw new MySqlProtocolError(
        'MYSQL_AUTH_PLUGIN_UNSUPPORTED',
        `账号使用的认证插件「${plugin}」本产品不支持；请信息科把只读账号改为 mysql_native_password 或 caching_sha2_password。`,
        'auth',
      );
  }
}

/* ------------------------------------------------------------------ *
 * 客户端
 * ------------------------------------------------------------------ */

export interface MySqlConnectOptions {
  host: string;
  port: number;
  user: string;
  password: string;
  /** 库名（视图所在库）；留空则不指定库。 */
  database?: string;
  /** 客户端与结果集字符集（如 gbk / utf8mb4）。 */
  charset?: string;
  /** 连接超时（毫秒）。 */
  connectTimeoutMs?: number;
  /** 语句超时（毫秒）。 */
  timeoutMs?: number;
}

/** 一次查询的结果：列名与原始字节（解码交给上层，因为不同来源字符集可能不同）。 */
export interface MySqlQueryResult {
  columns: string[];
  rows: Array<Array<Buffer | null>>;
  /** OK 包里的受影响行数；查询无结果集时为 null。 */
  affectedRows: number | null;
}

interface Handshake {
  serverVersion: string;
  connectionId: number;
  capabilityFlags: number;
  charset: number;
  scramble: Buffer;
  authPlugin: string;
}

/** MySQL 连接。 */
export class MySqlClient {
  private readonly socket: Socket;
  private readonly stream = new ByteStream();
  private readonly timeoutMs: number;
  private closed = false;

  private constructor(socket: Socket, timeoutMs: number) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
  }

  /** 连接并完成握手认证。 */
  static async connect(options: MySqlConnectOptions): Promise<MySqlClient> {
    const charset = (options.charset ?? 'utf8mb4').trim().toLowerCase();
    const charsetId = CHARSET_IDS[charset];
    if (charsetId === undefined) {
      throw new MySqlProtocolError(
        'MYSQL_UNSUPPORTED_CHARSET',
        `不支持的字符集「${options.charset}」；本产品支持：${SUPPORTED_CHARSETS.join(' / ')}。`,
        'protocol',
      );
    }

    const connectTimeoutMs = options.connectTimeoutMs ?? 8000;
    const timeoutMs = options.timeoutMs ?? 8000;
    const socket = netConnect({ host: options.host, port: options.port });
    const client = new MySqlClient(socket, timeoutMs);

    socket.on('data', (chunk: Buffer) => client.stream.push(chunk));
    socket.on('error', (error: Error) => {
      client.stream.fail(
        new MySqlProtocolError('MYSQL_NETWORK', `连接 MySQL 失败：${error.message}`, 'network'),
      );
    });
    socket.on('timeout', () => {
      client.stream.fail(
        new MySqlProtocolError('MYSQL_TIMEOUT', '连接 MySQL 超时。', 'timeout'),
      );
      socket.destroy();
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        socket.removeListener('timeout', onTimeout);
        reject(
          new MySqlProtocolError('MYSQL_NETWORK', `连接 MySQL 失败：${error.message}`, 'network'),
        );
      };
      const onTimeout = (): void => {
        socket.removeListener('error', onError);
        reject(new MySqlProtocolError('MYSQL_TIMEOUT', '连接 MySQL 超时。', 'timeout'));
        socket.destroy();
      };
      socket.once('error', onError);
      socket.once('timeout', onTimeout);
      socket.once('connect', () => {
        socket.removeListener('error', onError);
        socket.removeListener('timeout', onTimeout);
        resolve();
      });
    });

    socket.setTimeout(timeoutMs);

    try {
      await client.handshake(options, charset, charsetId);
    } catch (error) {
      socket.destroy();
      throw error;
    }
    return client;
  }

  /** 握手 + 认证 + `SET NAMES`。 */
  private async handshake(
    options: MySqlConnectOptions,
    charset: string,
    charsetId: number,
  ): Promise<void> {
    const first = await this.readPacket();
    const handshake = parseHandshake(first.payload);
    if (handshake.serverVersion === '') {
      throw new MySqlProtocolError('MYSQL_BAD_PACKET', '服务端握手包不完整。', 'protocol');
    }

    let plugin = handshake.authPlugin;
    let scramble = handshake.scramble;

    let capabilities =
      CLIENT_LONG_PASSWORD |
      CLIENT_LONG_FLAG |
      CLIENT_PROTOCOL_41 |
      CLIENT_TRANSACTIONS |
      CLIENT_SECURE_CONNECTION |
      CLIENT_PLUGIN_AUTH;
    if (options.database) capabilities |= CLIENT_CONNECT_WITH_DB;

    this.writePacket(
      buildHandshakeResponse({
        capabilities,
        charsetId,
        user: options.user,
        password: options.password,
        database: options.database,
        plugin,
        scramble,
      }),
      1,
    );

    for (;;) {
      const packet = await this.readPacket();
      const marker = packet.payload[0];
      if (marker === 0x00) return; // OK：认证通过
      if (marker === 0xff) throw parseServerError(packet.payload);
      if (marker === 0xfe) {
        // AuthSwitchRequest：换插件后重新算一次认证串。
        const switchInfo = parseAuthSwitch(packet.payload);
        plugin = switchInfo.plugin;
        scramble = switchInfo.scramble;
        this.writePacket(authToken(plugin, options.password, scramble), packet.seq + 1);
        continue;
      }
      if (marker === 0x01) {
        // AuthMoreData：caching_sha2 的快速认证成功标记是 0x03；
        // 0x04 表示服务端要求完整认证（RSA 加密密码），本产品不支持。
        const flag = packet.payload[1];
        if (flag === 0x03) continue;
        if (flag === 0x04) {
          throw new MySqlProtocolError(
            'MYSQL_AUTH_FULL_REQUIRED',
            '服务端要求完整认证（RSA 加密密码）；本产品的只读账号请使用 mysql_native_password 或已缓存口令的 caching_sha2_password。',
            'auth',
          );
        }
        throw new MySqlProtocolError(
          'MYSQL_AUTH_UNSUPPORTED',
          `服务端返回了不支持的认证数据（0x${(flag ?? 0).toString(16)}）。`,
          'auth',
        );
      }
      throw new MySqlProtocolError(
        'MYSQL_BAD_PACKET',
        `握手阶段收到无法识别的数据包（首字节 0x${(marker ?? 0).toString(16)}）。`,
        'protocol',
      );
    }
  }

  /** 执行一条 SQL 文本语句。 */
  async query(sql: string): Promise<MySqlQueryResult> {
    this.writePacket(Buffer.concat([Buffer.from([COM_QUERY]), Buffer.from(sql, 'utf8')]), 0);

    const first = await this.readPacket();
    const marker = first.payload[0];
    if (marker === 0xff) throw parseServerError(first.payload);
    if (marker === 0x00) {
      return { columns: [], rows: [], affectedRows: readLengthEncodedInt(first.payload, 1).value };
    }
    if (marker === 0xfb) {
      throw new MySqlProtocolError('MYSQL_LOCAL_INFILE', '不支持 LOCAL INFILE 请求。', 'protocol');
    }

    const columnCount = readLengthEncodedInt(first.payload, 0).value;
    const columns: string[] = [];
    for (let i = 0; i < columnCount; i += 1) {
      const packet = await this.readPacket();
      columns.push(parseColumnDefinition(packet.payload).name);
    }

    const rows: Array<Array<Buffer | null>> = [];
    for (;;) {
      const packet = await this.readPacket();
      const payload = packet.payload;
      if (payload.length > 0 && payload[0] === 0xff) throw parseServerError(payload);
      if (payload.length > 0 && payload[0] === 0xfe && payload.length < 9) break; // EOF
      rows.push(parseTextRow(payload, columns.length));
    }
    return { columns, rows, affectedRows: null };
  }

  /** 关闭连接（发 COM_QUIT 再断）。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.writePacket(Buffer.from([COM_QUIT]), 0);
    } catch {
      // 连接已断：忽略。
    }
    this.socket.destroy();
  }

  private async readPacket(): Promise<{ seq: number; payload: Buffer }> {
    const header = await this.stream.read(4);
    const length = header.readUIntLE(0, 3);
    const seq = header[3] ?? 0;
    const payload = length === 0 ? Buffer.alloc(0) : await this.stream.read(length);
    return { seq, payload };
  }

  private writePacket(payload: Buffer, seq: number): void {
    const header = Buffer.alloc(4);
    header.writeUIntLE(payload.length, 0, 3);
    header[3] = seq & 0xff;
    this.socket.write(Buffer.concat([header, payload]));
  }
}

/* ------------------------------------------------------------------ *
 * 包解析
 * ------------------------------------------------------------------ */

function parseHandshake(payload: Buffer): Handshake {
  let offset = 0;
  offset += 1; // 协议版本（10）
  const versionEnd = payload.indexOf(0, offset);
  const serverVersion = payload.subarray(offset, versionEnd === -1 ? payload.length : versionEnd).toString('utf8');
  offset = versionEnd === -1 ? payload.length : versionEnd + 1;

  const connectionId = payload.readUInt32LE(offset);
  offset += 4;
  const scramble1 = payload.subarray(offset, offset + 8);
  offset += 8;
  offset += 1; // filler
  const capabilityLower = payload.readUInt16LE(offset);
  offset += 2;
  const charset = payload[offset] ?? 0;
  offset += 1;
  offset += 2; // 状态标志
  const capabilityUpper = payload.readUInt16LE(offset);
  offset += 2;
  const authDataLength = payload[offset] ?? 0;
  offset += 1;
  offset += 10; // 保留位

  const capabilityFlags = capabilityLower | (capabilityUpper << 16);
  let scramble2 = Buffer.alloc(0);
  if ((capabilityFlags & CLIENT_SECURE_CONNECTION) !== 0) {
    const length = Math.max(13, authDataLength - 8);
    scramble2 = payload.subarray(offset, offset + length);
    offset += length;
  }

  let authPlugin = 'mysql_native_password';
  if ((capabilityFlags & CLIENT_PLUGIN_AUTH) !== 0) {
    const end = payload.indexOf(0, offset);
    authPlugin = payload.subarray(offset, end === -1 ? payload.length : end).toString('utf8');
  }

  const scramble = Buffer.concat([scramble1, scramble2]).subarray(0, 20);
  return { serverVersion, connectionId, capabilityFlags, charset, scramble, authPlugin };
}

function buildHandshakeResponse(options: {
  capabilities: number;
  charsetId: number;
  user: string;
  password: string;
  database?: string;
  plugin: string;
  scramble: Buffer;
}): Buffer {
  const parts: Buffer[] = [];
  const capabilities = Buffer.alloc(4);
  capabilities.writeUInt32LE(options.capabilities, 0);
  parts.push(capabilities);

  const maxPacket = Buffer.alloc(4);
  maxPacket.writeUInt32LE(MAX_PACKET_SIZE, 0);
  parts.push(maxPacket);

  parts.push(Buffer.from([options.charsetId]));
  parts.push(Buffer.alloc(23));

  parts.push(Buffer.from(options.user, 'utf8'));
  parts.push(Buffer.from([0]));

  const token = authToken(options.plugin, options.password, options.scramble);
  parts.push(Buffer.from([token.length]));
  parts.push(token);

  if ((options.capabilities & CLIENT_CONNECT_WITH_DB) !== 0 && options.database) {
    parts.push(Buffer.from(options.database, 'utf8'));
    parts.push(Buffer.from([0]));
  }
  if ((options.capabilities & CLIENT_PLUGIN_AUTH) !== 0) {
    parts.push(Buffer.from(options.plugin, 'utf8'));
    parts.push(Buffer.from([0]));
  }
  return Buffer.concat(parts);
}

function parseAuthSwitch(payload: Buffer): { plugin: string; scramble: Buffer } {
  let offset = 1;
  const end = payload.indexOf(0, offset);
  const plugin = payload.subarray(offset, end === -1 ? payload.length : end).toString('utf8');
  offset = end === -1 ? payload.length : end + 1;
  const scramble = payload.subarray(offset, offset + 20);
  return { plugin, scramble };
}

function parseServerError(payload: Buffer): MySqlProtocolError {
  const errno = payload.readUInt16LE(1);
  const sqlState = payload.subarray(4, 9).toString('ascii');
  const message = payload.subarray(9).toString('utf8');
  return new MySqlProtocolError('MYSQL_SERVER_ERROR', message, 'server', errno, sqlState);
}

function parseColumnDefinition(payload: Buffer): { name: string; charset: number } {
  let offset = 0;
  offset = skipLengthEncodedString(payload, offset); // catalog
  offset = skipLengthEncodedString(payload, offset); // schema
  offset = skipLengthEncodedString(payload, offset); // table
  offset = skipLengthEncodedString(payload, offset); // org_table
  const name = readLengthEncodedString(payload, offset).value.toString('utf8');
  offset = readLengthEncodedString(payload, offset).next; // org_name
  offset = skipLengthEncodedInt(payload, offset); // 固定字段长度
  const charset = payload.readUInt16LE(offset);
  return { name, charset };
}

function parseTextRow(payload: Buffer, columnCount: number): Array<Buffer | null> {
  const row: Array<Buffer | null> = [];
  let offset = 0;
  for (let i = 0; i < columnCount; i += 1) {
    if (payload[offset] === 0xfb) {
      row.push(null);
      offset += 1;
      continue;
    }
    const read = readLengthEncodedString(payload, offset);
    row.push(read.value);
    offset = read.next;
  }
  return row;
}
