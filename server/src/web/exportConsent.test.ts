/**
 * 导出授权接口的单测（R7「显式勾选含明细」的那一次勾选）。
 *
 * 这一组测试盯四件事：
 *
 * 1. **勾选要留痕**：POST 落一次授权，审计表里**同时**多一行
 *    `export_identifiable_optin`（谁、何时、勾了哪些字段、为什么）。
 * 2. **缺「谁」不成立**：没有工号 → 400，不落任何授权。
 * 3. **缺「勾什么」不成立**：没有字段 → 400（默认导出本来就只含 UID、测值与参数名）。
 * 4. **查得到**：GET 列出这个台次上勾过几次（含授权 id、字段、理由、有效期）。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { AuditStore } from '../store/audit.ts';
import { ExportConsentStore } from '../store/exportConsents.ts';
import { createExportConsentHandler } from './exportConsent.ts';

const CASE_ID = 'TK20261124001';
const NOW = '2026-11-24T09:00:00+08:00';

interface Stores {
  audit: AuditStore;
  consents: ExportConsentStore;
  close(): void;
}

function newStores(): Stores {
  const dir = mkdtempSync(join(tmpdir(), 'preop-consent-web-'));
  const dbPath = join(dir, 'consent.db');
  const audit = new AuditStore({ path: dbPath, now: () => NOW });
  const consents = new ExportConsentStore({ path: dbPath, auditStore: audit });
  return {
    audit,
    consents,
    close(): void {
      consents.close();
      audit.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('导出授权接口：勾选落授权 + 写一行审计，缺谁 / 缺字段一律 400', async () => {
  const stores = newStores();
  const { audit, consents } = stores;
  const handler = createExportConsentHandler({ getStore: () => consents, now: () => NOW });
  const server = createServer((req, res) => {
    if (!handler(req, res)) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const path = `/api/v1/cases/${CASE_ID}/export-consents`;

  try {
    // 勾选一次 → 授权行 + 审计行各一行。
    const before = audit.count({ case_id: CASE_ID });
    const granted = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        actor: 'D0017',
        fields: ['surgeon_name', 'encounter_no'],
        reason: '术前讨论需要核对住院号',
      }),
    });
    assert.equal(granted.status, 201);
    const grantedBody = (await granted.json()) as {
      ok: boolean;
      consent: { consent_id: string; granted_fields: string[]; actor: string };
    };
    assert.equal(grantedBody.ok, true);
    assert.equal(grantedBody.consent.actor, 'D0017');
    assert.deepEqual(grantedBody.consent.granted_fields, ['surgeon_name', 'encounter_no']);

    // 审计表里多了一行「显式勾选含明细」。
    assert.equal(audit.count({ case_id: CASE_ID }) - before, 1);
    const rows = audit.list({ case_id: CASE_ID, event: 'export_identifiable_optin' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actor, 'D0017');
    assert.equal(rows[0].created_at, NOW);
    assert.ok(rows[0].note?.includes('术前讨论需要核对住院号'));
    assert.ok(rows[0].note?.includes('encounter_no'));

    // 查得到：这个台次上勾过几次。
    const listed = await fetch(base + path);
    assert.equal(listed.status, 200);
    const listedBody = (await listed.json()) as {
      case_id: string;
      count: number;
      consents: Array<{ consent_id: string; reason: string; granted_fields: string[] }>;
      selectable_fields: Array<{ key: string; label: string }>;
    };
    assert.equal(listedBody.case_id, CASE_ID);
    assert.equal(listedBody.count, 1);
    assert.equal(listedBody.consents[0].consent_id, grantedBody.consent.consent_id);
    assert.equal(listedBody.consents[0].reason, '术前讨论需要核对住院号');
    // 界面上能勾什么，与白名单登记表同源。
    assert.ok(listedBody.selectable_fields.some((field) => field.key === 'encounter_no'));
    assert.ok(listedBody.selectable_fields.some((field) => field.key === 'surgeon_name'));

    // 缺工号 → 400，不落授权、不落审计。
    const noActor = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fields: ['encounter_no'], reason: '没有工号' }),
    });
    assert.equal(noActor.status, 400);
    const noActorBody = (await noActor.json()) as { error: string };
    assert.equal(noActorBody.error, 'EXPORT_CONSENT_ACTOR_MISSING');
    assert.equal(consents.count(), 1);

    // 缺字段 → 400。
    const noFields = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor: 'D0017', fields: [], reason: '没勾' }),
    });
    assert.equal(noFields.status, 400);
    const noFieldsBody = (await noFields.json()) as { error: string };
    assert.equal(noFieldsBody.error, 'EXPORT_CONSENT_FIELDS_EMPTY');
    assert.equal(consents.count(), 1);

    // 审计行数没有被上面两次失败带偏：仍然只有一行勾选留痕。
    assert.equal(audit.count({ case_id: CASE_ID, event: 'export_identifiable_optin' }), 1);

    // 非 GET / POST → 405。
    const deleted = await fetch(base + path, { method: 'DELETE' });
    assert.equal(deleted.status, 405);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    stores.close();
  }
});
