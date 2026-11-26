/**
 * SSE 推送端：把事件总线上的事件推到浏览器（`text/event-stream`）。
 *
 * 本产品是**常驻服务 + 实时界面**（编排层锁定的形态），推送是形态的一部分：
 * 术者确认后，器械岗那边的台次板必须**当场**看到「已挂回台次」，
 * 而不是等他手动刷一次页面。所以这一层要处理的事比「把字符串写出去」多：
 *
 * 1. **连接数上限**：院内一台排台室机器通常只有几个浏览器标签开着，
 *    但也要防住连接泄漏把进程拖垮。超限回 503 + 可读原因，不静默丢连接。
 * 2. **心跳**：院院内网有代理会掐掉空闲连接，心跳（注释行）让链路保持活着，
 *    也让服务端知道这条连接还在。默认 15 秒一次。
 * 3. **断开清理**：浏览器关标签、网络断开时立刻摘掉连接，不留空连接占名额。
 * 4. **断线补拉**：浏览器自带 `Last-Event-ID` 头（自动重连时带上），
 *    服务端按这个号把错过的事件补回去——「不丢状态」靠的是这一段，
 *    而不是靠前端自觉记着最后一条。
 *
 * 与源产品的关系：源产品用 `PubSubService` 在**同一浏览器进程内**广播事件
 * （`github_ref/viewers/platform/core/src/services/index.ts` 导出的
 * `pubSubServiceInterface`）；本产品把这条总线**拉长到服务端**——
 * 事件先落 `events` 表（可回溯），再由这里扇出到浏览器。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';
import type { EventBus } from './bus.ts';
import type { RealtimeEvent } from './types.ts';

/** SSE 默认参数（口径写在产品承诺里，不是散落的魔数）。 */
export const SSE_DEFAULTS = {
  /** 同时在线连接数上限。 */
  max_connections: 64,
  /** 心跳间隔（毫秒）。 */
  heartbeat_ms: 15000,
  /** 浏览器重连等待时长（毫秒；写在 `retry:` 帧里）。 */
  retry_ms: 3000,
} as const;

/** 环境变量名（写进 `.env.example`，只列变量名不列值）。 */
export const SSE_ENV_KEYS = {
  max_connections: 'PREOP_SSE_MAX_CONNECTIONS',
  heartbeat_ms: 'PREOP_SSE_HEARTBEAT_MS',
  retry_ms: 'PREOP_SSE_RETRY_MS',
} as const;

/** 一条已建立的 SSE 连接。 */
export interface SseConnectionInfo {
  connection_id: string;
  /** 该连接已经收到的最大事件序号（补拉时按它算差集）。 */
  last_event_id: number;
  connected_at: string;
}

export interface SseHubOptions {
  /** 事件总线（订阅 `'*'`）。 */
  bus: EventBus;
  /** 结构化日志器。 */
  logger?: StructuredLogger;
  /** 连接数上限。 */
  maxConnections?: number;
  /** 心跳间隔（毫秒）。 */
  heartbeatMs?: number;
  /** 浏览器重连等待时长（毫秒）。 */
  retryMs?: number;
  /** 时钟注入（测试用）。 */
  now?: () => string;
  /** 连接号生成（测试用，保证可复现）。 */
  idFactory?: () => string;
  /** 补拉：按最后收到的 `event_id` 取回错过的事件。 */
  replay?: (lastEventId: number) => RealtimeEvent[] | Promise<RealtimeEvent[]>;
}

/** 挂载结果：要么建立连接成功，要么给出可读的拒绝原因。 */
export type SseAttachResult =
  | { ok: true; connection_id: string; replayed: number }
  | { ok: false; code: 'SSE_CONNECTION_LIMIT'; message: string; limit: number };

function readPositiveInt(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

/** 从环境变量解析 SSE 参数（配错退回默认值，不静默用一个来路不明的数）。 */
export function resolveSseConfig(
  env: Record<string, string | undefined> = process.env,
): {
  max_connections: number;
  heartbeat_ms: number;
  retry_ms: number;
  source: 'defaults' | 'environment';
} {
  const max = readPositiveInt(env[SSE_ENV_KEYS.max_connections]);
  const heartbeat = readPositiveInt(env[SSE_ENV_KEYS.heartbeat_ms]);
  const retry = readPositiveInt(env[SSE_ENV_KEYS.retry_ms]);
  const source =
    max === null && heartbeat === null && retry === null ? 'defaults' : 'environment';
  return {
    max_connections: max ?? SSE_DEFAULTS.max_connections,
    heartbeat_ms: heartbeat ?? SSE_DEFAULTS.heartbeat_ms,
    retry_ms: retry ?? SSE_DEFAULTS.retry_ms,
    source,
  };
}

interface SseConnection {
  connection_id: string;
  res: ServerResponse;
  last_event_id: number;
  connected_at: string;
}

export class SseHub {
  private readonly bus: EventBus;
  private readonly logger: StructuredLogger;
  private readonly maxConnections: number;
  private readonly heartbeatMs: number;
  private readonly retryMs: number;
  private readonly now: () => string;
  private readonly idFactory: () => string;
  private readonly replayFn?: (lastEventId: number) => RealtimeEvent[] | Promise<RealtimeEvent[]>;
  private readonly connections = new Map<string, SseConnection>();
  private readonly unsubscribe: () => void;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private counter = 0;

  constructor(options: SseHubOptions) {
    this.bus = options.bus;
    this.logger = options.logger ?? silentLogger;
    this.maxConnections = options.maxConnections ?? SSE_DEFAULTS.max_connections;
    this.heartbeatMs = options.heartbeatMs ?? SSE_DEFAULTS.heartbeat_ms;
    this.retryMs = options.retryMs ?? SSE_DEFAULTS.retry_ms;
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? (() => `sse-${Date.now().toString(36)}-${(this.counter += 1)}`);
    this.replayFn = options.replay;
    // 订阅总线：谁来发事件都走这一条路，不给「直接从别处写 SSE」留缝。
    this.unsubscribe = this.bus.subscribe('*', (event) => {
      this.push(event);
    });
  }

  /** 当前在线连接数。 */
  get connectionCount(): number {
    return this.connections.size;
  }

  /** 连接快照（运维自检用）。 */
  listConnections(): SseConnectionInfo[] {
    return [...this.connections.values()].map((conn) => ({
      connection_id: conn.connection_id,
      last_event_id: conn.last_event_id,
      connected_at: conn.connected_at,
    }));
  }

  /**
   * 建立一条 SSE 连接。
   *
   * 浏览器自带 `Last-Event-ID` 头（自动重连时带上）：有值就先补拉，
   * 补拉的帧写在实时帧前面，客户端看到的顺序仍是按事件发生顺序。
   */
  async attach(req: IncomingMessage, res: ServerResponse): Promise<SseAttachResult> {
    if (this.connections.size >= this.maxConnections) {
      const message =
        `实时推送连接数已达上限（${this.maxConnections} 条）：` +
        '请关闭不用的台次板页面后重试；这条限制防的是连接泄漏把排台室机器拖垮。';
      this.logger.warn('sse_connection_rejected', {
        reason: 'SSE_CONNECTION_LIMIT',
        limit: this.maxConnections,
        current: this.connections.size,
      });
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'SSE_CONNECTION_LIMIT', message }, null, 2));
      return { ok: false, code: 'SSE_CONNECTION_LIMIT', message, limit: this.maxConnections };
    }

    const connectionId = this.idFactory();
    const requestedLastEventId = readLastEventId(req);
    // 没带 Last-Event-ID = 新连接：不补拉（界面要的是当前状态，不是整段历史）。
    const lastEventId = requestedLastEventId ?? 0;

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      // 反向代理（Nginx）默认会缓冲 SSE，缓冲会让「实时」变成「几十秒后一起到」。
      'x-accel-buffering': 'no',
    });
    res.write(`retry: ${this.retryMs}\n\n`);
    res.write(': connected\n\n');

    this.connections.set(connectionId, {
      connection_id: connectionId,
      res,
      last_event_id: lastEventId,
      connected_at: this.now(),
    });
    this.ensureHeartbeat();

    const cleanup = (): void => {
      this.connections.delete(connectionId);
      if (this.connections.size === 0) this.stopHeartbeat();
    };
    // **只听 `res` 的 close，不听 `req` 的 close**。
    // 这是个踩过的坑：Node 的 `IncomingMessage` 在请求体读完时就会发 'close'
    // （GET 请求没有请求体 → 立刻就发），照着它做清理，SSE 连接会在建好
    // 的同一瞬间被摘掉，界面永远收不到事件。
    // 响应对象的 'close' 才是「这条连接真的断了」的信号。
    res.on('close', cleanup);
    res.on('error', cleanup);

    let replayed = 0;
    if (requestedLastEventId !== null && this.replayFn) {
      try {
        const missed = await this.replayFn(requestedLastEventId);
        for (const event of missed) {
          this.writeFrame(res, event);
          // 补拉的帧也算「已收到」：否则紧接着来的实时帧会被当成重复帧丢掉。
          const conn = this.connections.get(connectionId);
          if (conn) conn.last_event_id = Math.max(conn.last_event_id, event.event_id);
          replayed += 1;
        }
      } catch (error) {
        // 补拉失败不阻断连接：连上了总比连不上强，客户端会自己再拉一次快照。
        this.logger.warn('sse_replay_failed', {
          last_event_id: requestedLastEventId,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }

    this.logger.info('sse_connected', {
      connection_id: connectionId,
      last_event_id: lastEventId,
      replayed,
      connections: this.connections.size,
    });
    return { ok: true, connection_id: connectionId, replayed };
  }

  /** 把一条事件写给所有在线连接（返回写成功的连接数）。 */
  push(event: RealtimeEvent): number {
    let written = 0;
    for (const conn of [...this.connections.values()]) {
      // 已经发过的事件不重发：同一条事件可能既走进程内总线、
      // 又被跨进程补拉捞回来（见 `events/tailer.ts`）。
      if (event.event_id <= conn.last_event_id) continue;
      if (this.writeFrame(conn.res, event)) {
        conn.last_event_id = Math.max(conn.last_event_id, event.event_id);
        written += 1;
      } else {
        // 写失败（连接已断）：摘掉，不让它继续占名额。
        this.connections.delete(conn.connection_id);
      }
    }
    return written;
  }

  /** 关掉全部连接（进程退出、测试收尾用）。 */
  closeAll(): void {
    for (const conn of [...this.connections.values()]) {
      try {
        conn.res.end();
      } catch {
        // 连接已断时忽略。
      }
    }
    this.connections.clear();
    this.stopHeartbeat();
    this.unsubscribe();
  }

  /** 写一帧；写失败返回 false（连接已断）。 */
  private writeFrame(res: ServerResponse, event: RealtimeEvent): boolean {
    try {
      const payload = JSON.stringify({
        event_id: event.event_id,
        event_type: event.event_type,
        case_id: event.case_id,
        plan_version: event.plan_version,
        payload: event.payload,
        occurred_at: event.occurred_at,
      });
      res.write(`id: ${event.event_id}\nevent: ${event.event_type}\ndata: ${payload}\n\n`);
      return true;
    } catch {
      return false;
    }
  }

  /** 心跳：注释行，保活 + 让服务端知道连接还在。 */
  private ensureHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      for (const conn of [...this.connections.values()]) {
        try {
          conn.res.write(': ping\n\n');
        } catch {
          this.connections.delete(conn.connection_id);
        }
      }
      if (this.connections.size === 0) this.stopHeartbeat();
    }, this.heartbeatMs);
    // 心跳不该拖住进程退出。
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (!this.heartbeatTimer) return;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }
}

/**
 * 读浏览器带来的「最后收到的事件号」。
 *
 * 浏览器自动重连时会带 `Last-Event-ID` 头；手工拼 URL 时也允许
 * `?last_event_id=123`（便于运维用 curl 补拉）。
 *
 * 口径：**没带就是没带**（返回 null），与「带了 0」分开——
 * 前者是新连接（不该把整段历史倒给它，界面要的是当前状态），
 * 后者是「我一条都还没收到」（该把事件补齐）。
 */
export function readLastEventId(req: IncomingMessage): number | null {
  const header = req.headers['last-event-id'];
  const rawHeader = Array.isArray(header) ? header[0] : header;
  if (typeof rawHeader === 'string' && rawHeader.trim() !== '') {
    const fromHeader = Number.parseInt(rawHeader.trim(), 10);
    if (Number.isInteger(fromHeader) && fromHeader >= 0) return fromHeader;
  }

  const url = req.url ?? '';
  const queryIndex = url.indexOf('?');
  if (queryIndex < 0) return null;
  const params = new URLSearchParams(url.slice(queryIndex + 1));
  const rawQuery = params.get('last_event_id');
  if (rawQuery !== null && rawQuery.trim() !== '') {
    const fromQuery = Number.parseInt(rawQuery.trim(), 10);
    if (Number.isInteger(fromQuery) && fromQuery >= 0) return fromQuery;
  }
  return null;
}
