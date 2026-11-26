/**
 * 实时事件路由：SSE 推送 + 入站回调 + 轮询自检 + 断线补拉快照。
 *
 * 四条路由，职责分得很清：
 *
 * | 路由 | 谁用 | 干什么 |
 * |---|---|---|
 * | `GET /api/v1/events/stream` | 浏览器 | 建立 SSE 连接，事件到达即刷新 |
 * | `POST /api/v1/events/case-changed` | 排台系统 | 入站回调（**仅回调模式**） |
 * | `GET /api/v1/events/poll` | 运维 / 轮询模式 | 轮询自检（**仅轮询模式**） |
 * | `GET /api/v1/events/snapshot?after_id=N` | 浏览器 | 断线重连后补拉快照 |
 *
 * 两条入站路由**互斥**：按配置只开一条，另一条回 409 并说明当前模式——
 * 「两者不同时生效以免重复处理」这条纪律写在路由里，不靠人记。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { readJsonBody } from '../web/body.ts';
import type { InboundEventService, InboundMode, InboundPollSource } from './inbound.ts';
import { INBOUND_MODE_LABELS } from './inbound.ts';
import type { RealtimeEventStore } from './store.ts';
import type { SseHub } from './sse.ts';

/** 路由前缀。 */
export const EVENTS_STREAM_PATH = '/api/v1/events/stream';
export const EVENTS_CASE_CHANGED_PATH = '/api/v1/events/case-changed';
export const EVENTS_POLL_PATH = '/api/v1/events/poll';
export const EVENTS_SNAPSHOT_PATH = '/api/v1/events/snapshot';

export interface RealtimeRoutesOptions {
  /** SSE 推送端。 */
  hub: SseHub;
  /** 入站事件服务。 */
  inbound: InboundEventService;
  /** 事件存储（补拉快照用）。 */
  store: RealtimeEventStore;
  /** 轮询用的台次来源（仅轮询模式需要）。 */
  pollSource?: InboundPollSource;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload, null, 2));
}

/**
 * 生成实时事件路由处理器。
 *
 * 命中路径 → 处理并返回 true；不是本路由 → 返回 false，交给上层继续匹配。
 */
export function createRealtimeRoutes(
  options: RealtimeRoutesOptions,
): (req: IncomingMessage, res: ServerResponse) => boolean {
  const { hub, inbound, store } = options;

  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const rawUrl = req.url ?? '';
    const path = rawUrl.split('?')[0] ?? '';

    // ---- SSE 推送 ----
    if (path === EVENTS_STREAM_PATH) {
      const method = (req.method ?? 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, {
          error: 'SSE_STREAM_METHOD_NOT_ALLOWED',
          message: '实时推送流只接受 GET（浏览器用 EventSource 连接）。',
        });
        return true;
      }
      void hub.attach(req, res).then((result) => {
        if (!result.ok) {
          // 挂载失败时 hub 已经自己回了 503，这里不重复写。
          return;
        }
      });
      return true;
    }

    // ---- 入站回调（仅回调模式）----
    if (path === EVENTS_CASE_CHANGED_PATH) {
      const method = (req.method ?? 'GET').toUpperCase();
      if (method !== 'POST') {
        sendJson(res, 405, {
          error: 'INBOUND_CASE_CHANGED_METHOD_NOT_ALLOWED',
          message: '台次变更回调只接受 POST。',
        });
        return true;
      }
      if (inbound.mode !== 'callback') {
        sendJson(res, 409, {
          error: 'INBOUND_MODE_POLL',
          mode: inbound.mode,
          mode_label: INBOUND_MODE_LABELS[inbound.mode],
          message:
            `当前入站模式是「${INBOUND_MODE_LABELS[inbound.mode]}」，回调通道已关闭：` +
            '两种模式不同时生效，避免同一次台次变更被受理两遍。' +
            '需要改回回调请把配置项 PREOP_INBOUND_MODE 设为 callback 后重启服务。',
        });
        return true;
      }
      void (async () => {
        const body = await readJsonBody(req);
        if (!body.ok) {
          sendJson(res, body.code === 'REQUEST_BODY_TOO_LARGE' ? 413 : 400, {
            error: body.code,
            message: body.message,
          });
          return;
        }
        const payload = (body.value ?? {}) as Record<string, unknown>;
        const caseId =
          (typeof payload.case_id === 'string' && payload.case_id) ||
          (typeof payload.caseId === 'string' && payload.caseId) ||
          '';
        const upstreamEventId =
          (typeof payload.event_id === 'string' && payload.event_id) ||
          (typeof payload.upstream_event_id === 'string' && payload.upstream_event_id) ||
          null;
        try {
          const result = inbound.ingestCaseChanged({
            case_id: caseId,
            payload,
            upstream_event_id: upstreamEventId,
            channel: 'callback',
          });
          sendJson(res, result.accepted ? 200 : 200, {
            accepted: result.accepted,
            duplicate: result.duplicate,
            fingerprint: result.fingerprint,
            event_id: result.event?.event_id ?? null,
            message: result.message,
          });
        } catch (error) {
          const code =
            error && typeof error === 'object' && 'code' in error
              ? String((error as { code: unknown }).code)
              : 'INBOUND_CASE_CHANGED_FAILED';
          sendJson(res, 400, {
            error: code,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      })();
      return true;
    }

    // ---- 轮询自检（仅轮询模式）----
    if (path === EVENTS_POLL_PATH) {
      if (inbound.mode !== 'poll') {
        sendJson(res, 409, {
          error: 'INBOUND_MODE_CALLBACK',
          mode: inbound.mode,
          mode_label: INBOUND_MODE_LABELS[inbound.mode],
          message:
            `当前入站模式是「${INBOUND_MODE_LABELS[inbound.mode]}」，轮询通道已关闭：` +
            '两种模式不同时生效，避免同一次台次变更被受理两遍。' +
            '需要切到轮询请把配置项 PREOP_INBOUND_MODE 设为 poll 后重启服务。',
        });
        return true;
      }
      const url = new URL(rawUrl, 'http://localhost');
      const trigger = url.searchParams.get('now') === '1';
      void (async () => {
        if (trigger && options.pollSource) {
          await inbound.pollOnce(options.pollSource);
        }
        sendJson(res, 200, {
          mode: inbound.mode,
          mode_label: INBOUND_MODE_LABELS[inbound.mode],
          last_poll: inbound.lastPollResult,
          connections: hub.connectionCount,
          latest_event_id: store.latestEventId(),
        });
      })();
      return true;
    }

    // ---- 断线补拉快照 ----
    if (path === EVENTS_SNAPSHOT_PATH) {
      const url = new URL(rawUrl, 'http://localhost');
      const afterRaw = url.searchParams.get('after_id');
      const afterId = Number.parseInt(afterRaw ?? '', 10);
      const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
      const after = Number.isInteger(afterId) && afterId > 0 ? afterId : 0;
      const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 1000) : 200;
      const events = store.listAfter(after, limit);
      sendJson(res, 200, {
        after_id: after,
        count: events.length,
        latest_event_id: store.latestEventId(),
        events,
      });
      return true;
    }

    return false;
  };
}

/** 模式的中文标签（供命令行与界面复用同一份口径）。 */
export function describeInboundMode(mode: InboundMode): string {
  return INBOUND_MODE_LABELS[mode];
}
