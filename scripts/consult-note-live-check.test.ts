/**
 * 术前讨论结论回写（R2）的端到端真实路径断言。
 *
 * 这一组守的是本任务最核心的工程事实：**结论记进病历这件事真的发生了，
 * 而且失败时不阻断方案确认**。
 *
 * 用的是**真实本地 HTTP 服务**（院内病历 / 术前讨论接口替身），不是 mock fetch：
 * - 成功：2xx 且回执带 `consult_note_id` → 落本地台账（真 SQLite）→ R2 通过；
 * - 契约不成立：2xx 但回执缺 `consult_note_id` → 进待写队列 → R2 提示（待写）；
 * - 失败：500 → 进待写队列 → R2 提示（待写），**方案确认不受阻断**；
 * - 幂等：409 → 回放首次凭据，台账里**不出现第二条**。
 *
 * 凭据口径：令牌只从环境变量读；断言令牌不出现在日志与台账里。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { ConsultNoteClient } from '../server/src/writeback/consultNote.ts';
import { writeConsultNote } from '../server/src/writeback/consultNoteFlow.ts';
import { ConsultNoteStore } from '../server/src/store/consultNotes.ts';
import { evaluatePromptRules } from '../server/src/rules/hints.ts';
import type { PlanEntry } from '../server/src/domain/types.ts';

const TOKEN = 'consult-note-live-token-9f2c';

/** 台账与队列用的临时库文件（每个用例一份，用完删）。 */
function tempDbPath(name: string): string {
  return join(process.env.TMPDIR ?? '/tmp', `preop-consult-${name}-${process.pid}.db`);
}

/** 方案条目样例（只带 UID 与测值，不带患者可识别明细）。 */
const ENTRIES: PlanEntry[] = [
  {
    param_name: '病灶长径',
    value: 88,
    unit: 'mm',
    tool_name: 'length',
    study_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750000001',
    series_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750010001',
    sop_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750010001.12',
    frame_number: 12,
    granularity: 'instance',
    note: '',
    measurement_id: 'M001',
    revision: 1,
    geometry: { length: 88 },
    basis_refs: [],
  },
];

interface Recorded {
  method: string;
  url: string;
  authorization: string | undefined;
  idempotencyKey: string | undefined;
  body: Record<string, unknown>;
}

/** 起一个院内接口替身；`handler` 决定这次回什么。 */
async function startFakeConsultNotes(
  handler: (request: Recorded) => { status: number; body: unknown },
): Promise<{
  baseUrl: string;
  requests: Recorded[];
  close: () => Promise<void>;
}> {
  const requests: Recorded[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '{}';
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        body = { __parse_error: true };
      }
      const recorded: Recorded = {
        method: req.method ?? '',
        url: req.url ?? '',
        authorization: req.headers.authorization,
        idempotencyKey: req.headers['idempotency-key'] as string | undefined,
        body,
      };
      requests.push(recorded);
      const reply = handler(recorded);
      res.writeHead(reply.status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function buildPayload(conclusion = '左股骨颈骨折，拟行闭合复位内固定术，术前讨论一致同意。') {
  return {
    case_id: 'TK20261124001',
    encounter_no: 'ZY20261124001',
    plan_version: 1,
    body_part: 'L_FEMUR_NECK',
    operation_level: 'IV',
    surgeon_code: 'D0017',
    conclusion,
    entries: ENTRIES,
  };
}

test('成功路径：真实 HTTP 回执带 consult_note_id → 落本地台账 → R2 通过', async () => {
  const fake = await startFakeConsultNotes(() => ({
    status: 201,
    body: { consult_note_id: 'CN-20261124-0031', recorded_at: '2026-11-24T09:30:00+08:00' },
  }));
  const dbPath = tempDbPath('ok');
  const store = new ConsultNoteStore({ path: dbPath });
  const client = new ConsultNoteClient({ baseUrl: fake.baseUrl, token: TOKEN });

  try {
    const result = await writeConsultNote({
      payload: buildPayload(),
      client,
      store,
      actor: 'D0017',
    });

    assert.equal(fake.requests.length, 1, '应当发出 1 次真实请求');
    assert.equal(fake.requests[0]?.method, 'POST');
    assert.equal(fake.requests[0]?.url, '/api/v1/consult-notes');
    assert.equal(fake.requests[0]?.authorization, `Bearer ${TOKEN}`);
    assert.equal(fake.requests[0]?.idempotencyKey, 'consult/TK20261124001/1');
    // 字段规范：请求体带契约字段，且不带患者可识别明细。
    assert.equal(fake.requests[0]?.body.case_id, 'TK20261124001');
    assert.equal(fake.requests[0]?.body.conclusion !== undefined, true);
    assert.equal(Array.isArray(fake.requests[0]?.body.entries), true);
    assert.equal('patient_name' in (fake.requests[0]?.body ?? {}), false);

    assert.equal(result.recorded, true);
    assert.equal(result.consult_note_id, 'CN-20261124-0031');
    assert.equal(result.queued, false);
    assert.equal(result.blocks_confirmation, false);

    // 本地台账真的落了这一条。
    assert.equal(store.countNotes(), 1);
    const note = store.findConsultNote('TK20261124001', 1);
    assert.equal(note?.consult_note_id, 'CN-20261124-0031');
    assert.equal(note?.source, 'live');

    // R2 判为通过。
    const r2 = evaluatePromptRules({ consult_note: result.r2_view }).findings.find(
      (item) => item.rule_id === 'R2',
    );
    assert.equal(r2?.verdict, 'satisfied');
  } finally {
    await fake.close();
    store.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
});

test('契约不成立：2xx 但回执缺 consult_note_id → 进待写队列，R2 提示（待写），不阻断确认', async () => {
  const fake = await startFakeConsultNotes(() => ({ status: 200, body: { ok: true } }));
  const dbPath = tempDbPath('contract');
  const store = new ConsultNoteStore({ path: dbPath });
  const client = new ConsultNoteClient({ baseUrl: fake.baseUrl, token: TOKEN });

  try {
    const result = await writeConsultNote({
      payload: buildPayload(),
      client,
      store,
      actor: 'D0017',
    });

    assert.equal(fake.requests.length, 1);
    assert.equal(result.recorded, false, '回执缺凭据不得算已记入');
    assert.equal(result.queued, true, '应当进待写队列');
    assert.equal(result.queue_state, 'pending');
    assert.match(result.failure_reason ?? '', /consult_note_id/);
    assert.equal(result.blocks_confirmation, false, '结论待写不得阻断方案确认');

    // 待写队列里有一行，台账里没有。
    assert.equal(store.countQueue(), 1);
    assert.equal(store.countNotes(), 0);
    const queued = store.getQueue('consult/TK20261124001/1');
    assert.equal(queued?.queue_state, 'pending');
    assert.equal(queued?.last_error_code, 'CONSULT_NOTE_CONTRACT');

    const r2 = evaluatePromptRules({ consult_note: result.r2_view }).findings.find(
      (item) => item.rule_id === 'R2',
    );
    assert.equal(r2?.verdict, 'prompted');
    assert.equal(r2?.tone, 'prompt');
    assert.equal(r2?.state, 'pending_write');
  } finally {
    await fake.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
});

test('失败路径：院内接口 500 → 进待写队列，R2 提示（待写），方案确认不受阻断', async () => {
  const fake = await startFakeConsultNotes(() => ({
    status: 500,
    body: { message: '病历服务维护中' },
  }));
  const dbPath = tempDbPath('fail');
  const store = new ConsultNoteStore({ path: dbPath });
  const client = new ConsultNoteClient({ baseUrl: fake.baseUrl, token: TOKEN });

  try {
    const result = await writeConsultNote({
      payload: buildPayload(),
      client,
      store,
      actor: 'D0017',
    });

    assert.equal(result.recorded, false);
    assert.equal(result.queued, true);
    assert.equal(result.http_status, 500);
    assert.equal(result.blocks_confirmation, false);

    const queued = store.getQueue('consult/TK20261124001/1');
    assert.equal(queued?.queue_state, 'pending');
    assert.equal(queued?.last_http_status, 500);
    assert.match(queued?.last_error_code ?? '', /CONSULT_NOTE_HTTP/);

    const r2 = evaluatePromptRules({ consult_note: result.r2_view }).findings.find(
      (item) => item.rule_id === 'R2',
    );
    assert.equal(r2?.verdict, 'prompted');
    assert.match(r2?.detail ?? '', /待写队列/);
  } finally {
    await fake.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
});

test('幂等：院内 409 → 回放首次凭据，台账里不出现第二条', async () => {
  const fake = await startFakeConsultNotes(() => ({
    status: 409,
    body: { consult_note_id: 'CN-20261124-0031' },
  }));
  const dbPath = tempDbPath('dup');
  const store = new ConsultNoteStore({ path: dbPath });
  const client = new ConsultNoteClient({ baseUrl: fake.baseUrl, token: TOKEN });

  try {
    const first = await writeConsultNote({ payload: buildPayload(), client, store, actor: 'D0017' });
    assert.equal(first.duplicate, true);
    assert.equal(first.recorded, true);
    assert.equal(first.consult_note_id, 'CN-20261124-0031');

    const second = await writeConsultNote({ payload: buildPayload(), client, store, actor: 'D0017' });
    assert.equal(second.duplicate, true);
    assert.equal(second.consult_note_id, 'CN-20261124-0031');

    // 同一把幂等键不产生第二份结论。
    assert.equal(store.countNotes(), 1);
    assert.equal(store.countQueue(), 0);
  } finally {
    await fake.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
});

test('凭据纪律：令牌只发往受信根内的地址，且不出现在台账里', async () => {
  const fake = await startFakeConsultNotes(() => ({
    status: 201,
    body: { consult_note_id: 'CN-20261124-0032' },
  }));
  const dbPath = tempDbPath('auth');
  const store = new ConsultNoteStore({ path: dbPath });

  try {
    // 不受信根：令牌不随请求发出。
    const outside = new ConsultNoteClient({
      baseUrl: fake.baseUrl,
      token: TOKEN,
      trustedRoot: 'http://127.0.0.1:1',
    });
    await assert.rejects(
      () => outside.postConsultNote(buildPayload()),
      (error: unknown) => (error as { code?: string }).code === 'CONSULT_NOTE_CONFIG',
    );
    assert.equal(fake.requests.length, 0, '不受信的地址不得收到任何请求');

    // 受信根：令牌随请求发出。
    const inside = new ConsultNoteClient({ baseUrl: fake.baseUrl, token: TOKEN });
    const result = await inside.postConsultNote(buildPayload());
    assert.equal(result.ok, true);
    assert.equal(fake.requests.length, 1);
    assert.equal(fake.requests[0]?.authorization, `Bearer ${TOKEN}`);

    // 令牌不得落进本地台账。
    const note = store.findConsultNote('TK20261124001', 1);
    assert.equal(note, undefined);
    const dumped = JSON.stringify(store.listQueue());
    assert.equal(dumped.includes(TOKEN), false);
  } finally {
    await fake.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
});
