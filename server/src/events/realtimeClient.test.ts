/**
 * 浏览器端实时客户端（T44）单测：断线重连后补拉快照。
 *
 * 传输层（EventSource / fetch）用替身注入，所以这段逻辑能在 Node 里跑，
 * 不必开浏览器，也不必依赖真实服务。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RealtimeClient } from '../../../web/src/realtime.ts';
import type { EventSourceLike, RealtimeSnapshot } from '../../../web/src/realtime.ts';

/** 一个可手动触发 open / error / 消息的 EventSource 替身。 */
class FakeEventSource implements EventSourceLike {
  readonly url: string;
  closed = false;
  private readonly listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    const bucket = this.listeners.get(type) ?? [];
    bucket.push(listener);
    this.listeners.set(type, bucket);
  }

  close(): void {
    this.closed = true;
  }

  /** 触发一个事件。 */
  emit(type: string, data?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data });
    }
  }
}

function frame(eventId: number, eventType: string, caseId: string): string {
  return JSON.stringify({
    event_id: eventId,
    event_type: eventType,
    case_id: caseId,
    plan_version: null,
    payload: {},
    occurred_at: '2026-11-25T07:00:00+08:00',
  });
}

test('断线重连补拉：重连后按 after_id 补齐断线期间错过的事件', async () => {
  let source: FakeEventSource | null = null;
  const fetchedUrls: string[] = [];
  const events: number[] = [];
  const snapshots: RealtimeSnapshot[] = [];
  const statuses: string[] = [];

  const snapshot: RealtimeSnapshot = {
    after_id: 1,
    count: 2,
    latest_event_id: 3,
    events: [
      {
        event_id: 2,
        event_type: 'case_changed',
        case_id: 'TK20261124004',
        plan_version: null,
        payload: {},
        occurred_at: '2026-11-25T07:05:00+08:00',
      },
      {
        event_id: 3,
        event_type: 'plan_state_changed',
        case_id: 'TK20261124004',
        plan_version: 1,
        payload: {},
        occurred_at: '2026-11-25T07:06:00+08:00',
      },
    ],
  };

  const client = new RealtimeClient({
    streamUrl: '/api/v1/events/stream',
    snapshotUrl: '/api/v1/events/snapshot',
    onEvent: (event) => events.push(event.event_id),
    onSnapshot: (value) => snapshots.push(value),
    onStatus: (status) => statuses.push(status),
    createEventSource: (url) => {
      source = new FakeEventSource(url);
      return source;
    },
    fetchSnapshot: async (url) => {
      fetchedUrls.push(url);
      return snapshot;
    },
  });

  client.connect();
  const fake = source as unknown as FakeEventSource;

  // 首次连接：收到一条实时事件。
  fake.emit('open');
  fake.emit('case_changed', frame(1, 'case_changed', 'TK20261124004'));
  assert.deepEqual(events, [1]);
  assert.equal(client.lastEventId, 1);
  assert.deepEqual(fetchedUrls, [], '首次连接不必补拉');

  // 断线：浏览器会自己重连。
  fake.emit('error');
  assert.equal(client.status, 'reconnecting');

  // 重连成功 → 补拉快照。
  fake.emit('open');
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(fetchedUrls.length, 1);
  assert.match(fetchedUrls[0] ?? '', /after_id=1/);
  assert.deepEqual(events, [1, 2, 3]);
  assert.equal(snapshots.length, 1);
  assert.equal(client.lastEventId, 3);
  assert.ok(statuses.includes('reconnecting'));
  assert.ok(statuses.includes('open'));
});

test('补拉与实时重叠：序号不大于已收到的就跳过，不重复应用', async () => {
  let source: FakeEventSource | null = null;
  const events: number[] = [];
  const client = new RealtimeClient({
    streamUrl: '/api/v1/events/stream',
    snapshotUrl: '/api/v1/events/snapshot',
    onEvent: (event) => events.push(event.event_id),
    createEventSource: (url) => {
      source = new FakeEventSource(url);
      return source;
    },
    fetchSnapshot: async () => ({
      after_id: 2,
      count: 1,
      latest_event_id: 2,
      events: [
        {
          event_id: 2,
          event_type: 'case_changed',
          case_id: 'TK1',
          plan_version: null,
          payload: {},
          occurred_at: '2026-11-25T07:00:00+08:00',
        },
      ],
    }),
  });

  client.connect();
  const fake = source as unknown as FakeEventSource;
  fake.emit('open');
  fake.emit('case_changed', frame(2, 'case_changed', 'TK1'));
  assert.deepEqual(events, [2]);

  // 补拉回来的这条已经在手上 → 不重复应用。
  await client.refillSnapshot();
  assert.deepEqual(events, [2]);
});

test('补拉失败不掀桌子：状态转重连，界面继续用手上已有的状态', async () => {
  let source: FakeEventSource | null = null;
  const statuses: string[] = [];
  const client = new RealtimeClient({
    streamUrl: '/api/v1/events/stream',
    snapshotUrl: '/api/v1/events/snapshot',
    onStatus: (status, detail) => statuses.push(detail ? `${status}:${detail}` : status),
    createEventSource: (url) => {
      source = new FakeEventSource(url);
      return source;
    },
    fetchSnapshot: async () => {
      throw new Error('HTTP 503');
    },
  });

  client.connect();
  const fake = source as unknown as FakeEventSource;
  fake.emit('open');
  const result = await client.refillSnapshot();
  assert.equal(result, null);
  assert.ok(statuses.some((line) => line.includes('补拉断线期间的状态失败')));
});
