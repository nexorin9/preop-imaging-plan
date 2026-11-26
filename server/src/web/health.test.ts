/**
 * 健康检查端点断言（M10-c）。
 *
 * 三条纪律：
 * 1. `/healthz` **恒回 200**——归档挂了、排台挂了都不许让它变红；
 * 2. 载荷带进程、库、队列、最近取数四段事实（由运维通道提供）；
 * 3. 取载荷失败时**降级但不报错**（端点仍然 200，只是把错误写进载荷）。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { IncomingMessage, ServerResponse } from 'node:http';

import { createRequestHandler } from './handler.ts';

interface Captured {
  status: number;
  body: string;
}

function callHealthz(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Captured {
  let status = 0;
  let body = '';
  const req = { method: 'GET', url: '/healthz', headers: {} } as unknown as IncomingMessage;
  const res = {
    writeHead(code: number) {
      status = code;
      return res;
    },
    end(chunk?: string) {
      body = chunk ?? '';
      return res;
    },
  } as unknown as ServerResponse;
  handler(req, res);
  return { status, body };
}

test('M10-c · /healthz 带运维载荷回 200', () => {
  const handler = createRequestHandler({
    webRoot: 'web',
    getSlice: () => ({ case_id: 'TK20261124001', entries: [], warnings: [] }),
    getHealth: () => ({
      status: 'ok',
      service: 'preop-imaging-plan',
      database: { path: '/data/preop.db', writable: true, pending_migrations: 0 },
      queue: { backlog: 0, dead: 0 },
      last_pull: { at: '2026-11-24T08:58:00+08:00', source: '台次板快照', message: '最近一次取数成功。' },
    }),
  });

  const captured = callHealthz(handler);
  assert.equal(captured.status, 200);
  const payload = JSON.parse(captured.body) as Record<string, unknown>;
  assert.equal(payload.status, 'ok');
  assert.ok(payload.database);
  assert.ok(payload.queue);
  assert.ok(payload.last_pull);
});

test('M10-c · 取载荷抛异常时端点仍回 200，并把错误写进载荷', () => {
  const handler = createRequestHandler({
    webRoot: 'web',
    getSlice: () => ({ case_id: 'TK20261124001', entries: [], warnings: [] }),
    getHealth: () => {
      throw new Error('队列表打不开');
    },
  });

  const captured = callHealthz(handler);
  assert.equal(captured.status, 200, '健康检查不许因为取载荷失败而变红');
  const payload = JSON.parse(captured.body) as Record<string, unknown>;
  assert.equal(payload.status, 'degraded');
  assert.match(String(payload.error), /队列表打不开/);
});

test('M10-c · 没有接运维载荷时退回最小载荷，仍回 200', () => {
  const handler = createRequestHandler({
    webRoot: 'web',
    getSlice: () => ({ case_id: 'TK20261124001', entries: [], warnings: [] }),
  });

  const captured = callHealthz(handler);
  assert.equal(captured.status, 200);
  const payload = JSON.parse(captured.body) as Record<string, unknown>;
  assert.equal(payload.status, 'ok');
  assert.equal(payload.service, 'preop-imaging-plan');
  assert.equal(payload.node_version, process.version);
});
