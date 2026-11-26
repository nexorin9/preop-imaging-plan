/**
 * 方案版本链查询接口的断言（只读路由）。
 *
 * 这一组测试盯三件事：
 * 1. 载荷答得出「这台手术的方案长了几版、当前是哪一版、上一版改了什么」；
 * 2. 路由**只读**：没有任何一条 HTTP 写入口能改版本链（提交 / 撤销是业务动作）；
 * 3. 缺台次 / 版本号非法 / 版本不存在 → 400 / 404 + 可读错误码，不是 500。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';

import type { PlanEntry } from '../domain/types.ts';
import { PlanVersionStore } from '../store/planVersions.ts';
import { createRequestHandler } from './handler.ts';
import { PLAN_VERSION_PREFIX, createPlanVersionHandler } from './planVersions.ts';

const CASE_ID = 'TK20261124001';
const SERIES_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001';
const SOP_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001.12';

function entry(overrides: Partial<PlanEntry> & { measurement_id: string; param_name: string }): PlanEntry {
  return {
    value: 88,
    unit: 'mm',
    tool_name: 'length',
    study_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750000001',
    series_instance_uid: SERIES_UID,
    sop_instance_uid: SOP_UID,
    frame_number: 12,
    granularity: 'instance',
    note: '',
    revision: 1,
    geometry: { length: 88 },
    basis_refs: [],
    ...overrides,
  };
}

function newStore(): PlanVersionStore {
  return new PlanVersionStore({ now: () => '2026-11-24T09:00:00+08:00' });
}

async function withServer(
  store: PlanVersionStore,
  run: (base: string) => Promise<void>,
): Promise<void> {
  const handler = createRequestHandler({
    webRoot: join(process.cwd(), 'web'),
    getSlice: () => ({ case_id: CASE_ID, entries: [], warnings: [] }),
    planVersions: createPlanVersionHandler({ getStore: () => store }),
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('版本链查询接口：版本列表、当前版本指针、链完整性、某一版明细与两版差异', async () => {
  const store = newStore();
  try {
    store.submitVersion({
      case_id: CASE_ID,
      plan_version: 1,
      entries: [
        entry({ measurement_id: 'M001', param_name: '病灶长径', value: 88 }),
        entry({ measurement_id: 'M002', param_name: '入钉角', value: 65.2, unit: '°' }),
      ],
      actor: 'D0017',
    });
    store.submitVersion({
      case_id: CASE_ID,
      plan_version: 2,
      entries: [entry({ measurement_id: 'M001', param_name: '病灶长径', value: 96 })],
      actor: 'D0017',
    });

    await withServer(store, async (base) => {
      const list = await fetch(`${base}${PLAN_VERSION_PREFIX}${CASE_ID}/plans/versions`);
      assert.equal(list.status, 200);
      const listBody = (await list.json()) as {
        current_version: number;
        count: number;
        versions: Array<{
          plan_version: number;
          entry_count: number;
          kind: string;
          kind_label: string;
          is_current: boolean;
          idempotency_key: string;
          diff_from_previous?: {
            from_version: number;
            changed: number;
            added: number;
            removed: number;
            changes: string[];
          } | null;
        }>;
        chain_integrity: { contiguous: boolean; unique: boolean; problems: string[] };
      };
      assert.equal(listBody.count, 2);
      assert.equal(listBody.current_version, 2);
      assert.equal(listBody.versions[0]?.plan_version, 1);
      assert.equal(listBody.versions[0]?.entry_count, 2);
      assert.equal(listBody.versions[0]?.is_current, false);
      assert.equal(listBody.versions[1]?.is_current, true);
      assert.equal(listBody.versions[1]?.kind_label, '新方案');
      assert.equal(listBody.versions[0]?.idempotency_key, 'plan/TK20261124001/1');
      assert.equal(listBody.chain_integrity.contiguous, true);
      assert.equal(listBody.chain_integrity.unique, true);
      assert.deepEqual(listBody.chain_integrity.problems, []);

      // 第 1 版没有「与上一版的差异」，第 2 版有。
      assert.equal(listBody.versions[0]?.diff_from_previous, null);
      assert.equal(listBody.versions[1]?.diff_from_previous?.from_version, 1);
      assert.equal(listBody.versions[1]?.diff_from_previous?.changed, 1);
      assert.equal(listBody.versions[1]?.diff_from_previous?.added, 0);
      assert.equal(listBody.versions[1]?.diff_from_previous?.removed, 1);
      assert.ok(listBody.versions[1]?.diff_from_previous?.changes.some((item) => item.includes('88 → 96')));

      const detail = await fetch(`${base}${PLAN_VERSION_PREFIX}${CASE_ID}/plans/versions/1`);
      assert.equal(detail.status, 200);
      const detailBody = (await detail.json()) as {
        plan_version: number;
        entry_count: number;
        entries: Array<{ measurement_id: string; param_name: string; value: number }>;
      };
      assert.equal(detailBody.plan_version, 1);
      assert.equal(detailBody.entry_count, 2);
      assert.equal(detailBody.entries.length, 2);
      assert.equal(detailBody.entries[0]?.measurement_id, 'M001');
      assert.equal(detailBody.entries[0]?.value, 88);

      const diff = await fetch(`${base}${PLAN_VERSION_PREFIX}${CASE_ID}/plans/versions/diff?from=1&to=2`);
      assert.equal(diff.status, 200);
      const diffBody = (await diff.json()) as {
        from_version: number;
        to_version: number;
        added: unknown[];
        removed: unknown[];
        changed: Array<{ measurement_id: string; summary: string }>;
        unchanged_count: number;
      };
      assert.equal(diffBody.from_version, 1);
      assert.equal(diffBody.to_version, 2);
      assert.equal(diffBody.added.length, 0);
      assert.equal(diffBody.removed.length, 1);
      assert.equal(diffBody.changed.length, 1);
      assert.equal(diffBody.changed[0]?.measurement_id, 'M001');
      assert.ok(diffBody.changed[0]?.summary.includes('88 → 96'));

      // 版本不存在 → 404 + 可读错误码
      const missing = await fetch(`${base}${PLAN_VERSION_PREFIX}${CASE_ID}/plans/versions/9`);
      assert.equal(missing.status, 404);
      const missingBody = (await missing.json()) as { error: string };
      assert.equal(missingBody.error, 'PLAN_VERSION_NOT_FOUND');

      // 版本号非法 → 400
      const badVersion = await fetch(`${base}${PLAN_VERSION_PREFIX}${CASE_ID}/plans/versions/abc`);
      assert.equal(badVersion.status, 400);
      const badVersionBody = (await badVersion.json()) as { error: string };
      assert.equal(badVersionBody.error, 'PLAN_VERSION_INVALID');

      // 差异对比缺版本号 → 400
      const badDiff = await fetch(`${base}${PLAN_VERSION_PREFIX}${CASE_ID}/plans/versions/diff`);
      assert.equal(badDiff.status, 400);
      const badDiffBody = (await badDiff.json()) as { error: string };
      assert.equal(badDiffBody.error, 'PLAN_VERSION_INVALID');
    });
  } finally {
    store.close();
  }
});

test('版本链路由只读：POST / PUT 不改版本链，也不新增版本', async () => {
  const store = newStore();
  try {
    store.submitVersion({
      case_id: CASE_ID,
      plan_version: 1,
      entries: [entry({ measurement_id: 'M001', param_name: '病灶长径', value: 88 })],
      actor: 'D0017',
    });
    const before = store.listVersions(CASE_ID);

    await withServer(store, async (base) => {
      const post = await fetch(`${base}${PLAN_VERSION_PREFIX}${CASE_ID}/plans/versions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ plan_version: 2, entries: [] }),
      });
      assert.equal(post.status, 405);
      const postBody = (await post.json()) as { error: string };
      assert.equal(postBody.error, 'PLAN_VERSION_ROUTE_READ_ONLY');

      const put = await fetch(`${base}${PLAN_VERSION_PREFIX}${CASE_ID}/plans/versions/1`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'cancelled' }),
      });
      assert.equal(put.status, 405);
    });

    assert.deepEqual(store.listVersions(CASE_ID), before);
    assert.equal(store.countVersions(CASE_ID), 1);
  } finally {
    store.close();
  }
});
