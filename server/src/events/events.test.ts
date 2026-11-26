/**
 * 实时推送（T44）单测：SSE 推送、入站双模式、回调去重、轮询自检。
 *
 * 全部走**真实 HTTP 服务**（不是 mock fetch）：SSE 的流式响应、心跳、
 * `Last-Event-ID` 这些行为在替身上测不出来。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { EventBus } from './bus.ts';
import { InboundEventService, resolveInboundMode } from './inbound.ts';
import { createRealtimeRoutes, EVENTS_CASE_CHANGED_PATH, EVENTS_POLL_PATH, EVENTS_SNAPSHOT_PATH, EVENTS_STREAM_PATH } from './routes.ts';
import { RealtimeEventStore } from './store.ts';
import { SseHub } from './sse.ts';
import { EventTailer } from './tailer.ts';
import { REALTIME_EVENT_TYPES } from './types.ts';
import { REALTIME_EVENT_TYPES as WEB_CLIENT_EVENT_TYPES } from '../../../web/src/realtime.ts';

const WEB_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'web');

interface Harness {
  baseUrl: string;
  bus: EventBus;
  hub: SseHub;
  store: RealtimeEventStore;
  inbound: InboundEventService;
  close: () => Promise<void>;
}

function startHarness(options: { mode?: 'callback' | 'poll' } = {}): Promise<Harness> {
  const store = new RealtimeEventStore({ path: ':memory:' });
  const bus = new EventBus();
  const hub = new SseHub({
    bus,
    heartbeatMs: 50,
    retryMs: 100,
    // 断线重连补拉：按 Last-Event-ID 把错过的事件补回去（与服务进程同一口径）。
    replay: (lastEventId) => store.listAfter(lastEventId),
  });
  const inbound = new InboundEventService({
    store,
    bus,
    mode: options.mode ?? 'callback',
  });
  const routes = createRealtimeRoutes({ hub, inbound, store });

  const server = createServer((req, res) => {
    if (routes(req, res)) return;
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        bus,
        hub,
        store,
        inbound,
        close: async () => {
          hub.closeAll();
          await new Promise<void>((done) => server.close(() => done()));
          store.close();
        },
      });
    });
  });
}

/** 一条已打开的 SSE 连接（测试用）。 */
interface StreamHandle {
  /** 读到下一个**带事件名**的帧（心跳注释行会被跳过）；超时返回空串。 */
  readFrame: (waitMs?: number) => Promise<string>;
  /** 关掉连接。 */
  close: () => void;
}

/** 打开一条 SSE 连接。 */
async function openStream(baseUrl: string, lastEventId?: number): Promise<StreamHandle> {
  const controller = new AbortController();
  const headers: Record<string, string> = { accept: 'text/event-stream' };
  if (lastEventId !== undefined) headers['last-event-id'] = String(lastEventId);
  const response = await fetch(`${baseUrl}${EVENTS_STREAM_PATH}`, { headers, signal: controller.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const readFrame = async (waitMs = 5000): Promise<string> => {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const index = buffer.indexOf('\n\n');
      if (index >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        // 事件帧形如 `id: 1` + `event: case_changed` + `data: {...}`：
        // 判「这一帧里有没有事件名」，不能判「第一行是不是 event:」。
        if (/^event:/m.test(frame)) return frame;
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return '';
      const timeout = new Promise<{ timedOut: true }>((resolve) => {
        const timer = setTimeout(() => resolve({ timedOut: true }), remaining);
        timer.unref?.();
      });
      const chunk = await Promise.race([reader.read(), timeout]);
      if ('timedOut' in chunk) return '';
      if (chunk.done) return '';
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  };

  return {
    readFrame,
    close: () => {
      controller.abort();
      reader.cancel().catch(() => {});
    },
  };
}

test('推送到达一条：排台回调 → SSE 帧送到浏览器', { timeout: 20000 }, async () => {
  const harness = await startHarness();
  const stream = await openStream(harness.baseUrl);
  try {
    // 等连接挂上（attach 是异步的）。
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(harness.hub.connectionCount, 1);

    const response = await fetch(`${harness.baseUrl}${EVENTS_CASE_CHANGED_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ case_id: 'TK20261124001', scheduled_at: '2026-11-25T08:00:00+08:00' }),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { accepted: boolean; event_id: number };
    assert.equal(body.accepted, true);
    assert.equal(typeof body.event_id, 'number');

    const frame = await stream.readFrame();
    assert.match(frame, /^id: \d+$/m);
    assert.match(frame, /^event: case_changed$/m);
    assert.match(frame, /TK20261124001/);
  } finally {
    stream.close();
    await harness.close();
  }
});

test('重复回调去重一条：同一台次同一变更重复到达只处理一次', { timeout: 20000 }, async () => {
  const harness = await startHarness();
  const stream = await openStream(harness.baseUrl);
  try {
    await new Promise((resolve) => setTimeout(resolve, 30));
    const payload = JSON.stringify({ case_id: 'TK20261124002', status: 'scheduled' });

    const first = await fetch(`${harness.baseUrl}${EVENTS_CASE_CHANGED_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    });
    const firstBody = (await first.json()) as { accepted: boolean; duplicate: boolean; fingerprint: string };
    assert.equal(firstBody.accepted, true);
    assert.equal(firstBody.duplicate, false);

    const second = await fetch(`${harness.baseUrl}${EVENTS_CASE_CHANGED_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    });
    const secondBody = (await second.json()) as { accepted: boolean; duplicate: boolean; fingerprint: string };
    assert.equal(secondBody.accepted, false);
    assert.equal(secondBody.duplicate, true);
    assert.equal(secondBody.fingerprint, firstBody.fingerprint);

    // 库里的事件只有一条（重复的那次没落事件），去重台账也只有一行。
    const events = harness.store.listAfter(0);
    assert.equal(events.length, 1);
    assert.equal(harness.store.countInboundEvents(), 1);

    // SSE 只收到一帧：第二帧要么没来，要么是心跳注释行。
    const frame = await stream.readFrame();
    assert.match(frame, /^event: case_changed$/m);
    const secondFrame = await stream.readFrame(600);
    assert.equal(secondFrame, '', '重复回调不应再推一帧事件（心跳注释行不算事件帧）');
  } finally {
    stream.close();
    await harness.close();
  }
});

test('轮询模式一条：轮询模式下回调通道关闭，轮询通道受理变更', { timeout: 20000 }, async () => {
  const harness = await startHarness({ mode: 'poll' });

  // 回调通道关闭：回 409，并说明当前模式。
  const callback = await fetch(`${harness.baseUrl}${EVENTS_CASE_CHANGED_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ case_id: 'TK20261124003' }),
  });
  assert.equal(callback.status, 409);
  const callbackBody = (await callback.json()) as { error: string; mode: string };
  assert.equal(callbackBody.error, 'INBOUND_MODE_POLL');
  assert.equal(callbackBody.mode, 'poll');

  // 轮询通道可用：跑一轮（来源是替身，只在本测试数据层）。
  const source = {
    fetchCases: async () => ({
      source: 'scheduling_api' as const,
      source_label: '排台接口',
      range: { from: '2026-11-25T00:00:00', to: '2026-11-26T00:00:00' },
      cases: [
        {
          case_id: 'TK20261124003',
          encounter_no: 'ZY20261124003',
          patient_id: 'P0003',
          dept_code: 'ORTHO',
          operation_level: '3',
          body_part: 'FEMUR_NECK',
          scheduled_at: '2026-11-25T08:00:00+08:00',
          surgeon_code: 'D0017',
          surgeon_name: '',
          patient_name: '',
          status: 'scheduled',
        },
      ],
      degraded: [],
      missing_columns: [],
      source_columns: [],
      fetched_at: '2026-11-25T07:00:00+08:00',
    }),
  };
  const first = await harness.inbound.pollOnce(source);
  assert.equal(first.accepted, 1);
  assert.equal(first.changed, 1);
  assert.equal(first.total, 1);

  // 内容没变的第二轮：判未变更，不重复落事件。
  const second = await harness.inbound.pollOnce(source);
  assert.equal(second.changed, 0);
  assert.equal(second.unchanged, 1);
  assert.equal(second.accepted, 0);
  assert.equal(harness.store.listAfter(0).length, 1);

  const status = await fetch(`${harness.baseUrl}${EVENTS_POLL_PATH}`);
  assert.equal(status.status, 200);
  const statusBody = (await status.json()) as { mode: string; last_poll: { total: number } };
  assert.equal(statusBody.mode, 'poll');
  assert.equal(statusBody.last_poll.total, 1);

  await harness.close();
});

test('断线重连补拉一条：重连后按 after_id 补齐断线期间错过的事件', { timeout: 20000 }, async () => {
  const harness = await startHarness();
  try {
    // 先落两条事件（模拟断线期间发生的两次变更）。
    harness.store.appendEvent({
      event_type: 'case_changed',
      case_id: 'TK20261124004',
      plan_version: null,
      payload: { scheduled_at: '2026-11-25T08:00:00+08:00' },
      occurred_at: '2026-11-25T07:00:00+08:00',
    });
    harness.store.appendEvent({
      event_type: 'plan_state_changed',
      case_id: 'TK20261124004',
      plan_version: 1,
      payload: { status: 'written_back' },
      occurred_at: '2026-11-25T07:05:00+08:00',
    });

    // 带 Last-Event-ID=0 重连：服务端应把错过的事件补回来。
    const stream = await openStream(harness.baseUrl, 0);
    try {
      const first = await stream.readFrame();
      assert.match(first, /^event: case_changed$/m);
      const second = await stream.readFrame();
      assert.match(second, /^event: plan_state_changed$/m);
    } finally {
      stream.close();
    }

    // 浏览器端补拉快照：after_id=1 只给更新的那一条。
    const snapshot = await fetch(`${harness.baseUrl}${EVENTS_SNAPSHOT_PATH}?after_id=1`);
    assert.equal(snapshot.status, 200);
    const body = (await snapshot.json()) as { count: number; events: { event_id: number }[] };
    assert.equal(body.count, 1);
    assert.equal(body.events[0]?.event_id, 2);
  } finally {
    await harness.close();
  }
});

test('连接数上限：超限回 503 并写明原因', { timeout: 20000 }, async () => {
  const store = new RealtimeEventStore({ path: ':memory:' });
  const bus = new EventBus();
  const hub = new SseHub({ bus, maxConnections: 1, heartbeatMs: 1000 });
  const inbound = new InboundEventService({ store, bus });
  const routes = createRealtimeRoutes({ hub, inbound, store });
  const server = createServer((req, res) => {
    if (routes(req, res)) return;
    res.writeHead(404).end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const controller = new AbortController();
  try {
    const first = await fetch(`${baseUrl}${EVENTS_STREAM_PATH}`, { signal: controller.signal });
    assert.equal(first.status, 200);
    const second = await fetch(`${baseUrl}${EVENTS_STREAM_PATH}`, { signal: controller.signal });
    assert.equal(second.status, 503);
    const body = (await second.json()) as { error: string; message: string };
    assert.equal(body.error, 'SSE_CONNECTION_LIMIT');
    assert.match(body.message, /连接数已达上限/);
  } finally {
    controller.abort();
    hub.closeAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test('心跳与断开清理：定时写心跳注释行，连接断开后摘掉名额', { timeout: 20000 }, async () => {
  const store = new RealtimeEventStore({ path: ':memory:' });
  const bus = new EventBus();
  const hub = new SseHub({ bus, heartbeatMs: 30 });
  const inbound = new InboundEventService({ store, bus });
  const routes = createRealtimeRoutes({ hub, inbound, store });
  const server = createServer((req, res) => {
    if (routes(req, res)) return;
    res.writeHead(404).end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const controller = new AbortController();
  try {
    const response = await fetch(`${baseUrl}${EVENTS_STREAM_PATH}`, { signal: controller.signal });
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.includes(': ping')) break;
    }
    assert.match(text, /: ping/, '心跳注释行应写出');
    assert.equal(hub.connectionCount, 1);

    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(hub.connectionCount, 0, '断开后连接应被摘掉，不占名额');
  } finally {
    hub.closeAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test('订阅者之间互不影响：一个订阅者抛异常不带倒其他订阅者', () => {
  const bus = new EventBus();
  const seen: number[] = [];
  bus.subscribe('case_changed', () => {
    throw new Error('浏览器连接刚好断了');
  });
  bus.subscribe('case_changed', (event) => {
    seen.push(event.event_id);
  });
  const notified = bus.publish({
    event_id: 1,
    event_type: 'case_changed',
    case_id: 'TK1',
    plan_version: null,
    payload: {},
    occurred_at: '2026-11-25T07:00:00+08:00',
  });
  assert.equal(notified, 2);
  assert.deepEqual(seen, [1]);
});

test('模式解析：配错退回默认并说明；认得的取值照用', () => {
  assert.equal(resolveInboundMode({}).mode, 'callback');
  assert.equal(resolveInboundMode({}).source, 'defaults');
  assert.equal(resolveInboundMode({ PREOP_INBOUND_MODE: 'poll' }).mode, 'poll');
  assert.equal(resolveInboundMode({ PREOP_INBOUND_MODE: 'poll' }).source, 'environment');
  const bad = resolveInboundMode({ PREOP_INBOUND_MODE: 'websocket' });
  assert.equal(bad.mode, 'callback');
  assert.match(bad.warning ?? '', /不是认识的模式/);
});

test('事件类型词表：服务端与浏览器端一致（防止两边各写一套）', () => {
  assert.deepEqual([...WEB_CLIENT_EVENT_TYPES].sort(), [...REALTIME_EVENT_TYPES].sort());
});

test('跨进程补拉：别的进程写进 events 表的事件被搬到总线上', async () => {
  const store = new RealtimeEventStore({ path: ':memory:' });
  const bus = new EventBus();
  const seen: number[] = [];
  bus.subscribe('*', (event) => seen.push(event.event_id));
  const tailer = new EventTailer({ store, bus, intervalMs: 20 });

  try {
    // 补拉器从「当前最新」开始（服务刚起来不该把历史倒给浏览器）。
    tailer.start();
    assert.equal(tailer.lastEventId, 0);

    // 模拟后台进程（写回队列）写进同一张表的一行。
    store.appendEvent({
      event_type: 'writeback_receipt',
      case_id: 'TK20261124005',
      plan_version: 1,
      payload: { receipt_class: 'accepted_with_code', written_back: true },
      occurred_at: '2026-11-25T07:10:00+08:00',
    });

    const moved = await tailer.tick();
    assert.equal(moved, 1);
    assert.deepEqual(seen, [1]);
    assert.equal(tailer.lastEventId, 1);

    // 再跑一轮：没有新事件，不重复发。
    assert.equal(await tailer.tick(), 0);
    assert.deepEqual(seen, [1]);
  } finally {
    tailer.stop();
    store.close();
  }
});
