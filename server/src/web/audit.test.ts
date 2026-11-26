/**
 * 审计查询接口的断言（只读路由）。
 *
 * 这一组测试盯三件事：
 * 1. 路由**只读**：没有任何一条 HTTP 写入口能改审计行（表层有触发器兜底，
 *    接口层也不开写口子——两道防线都要在）；
 * 2. 载荷答得出「谁 / 何时 / 依据哪条序列 / 哪一版」，序列引用**可点**；
 * 3. 缺台次 / 非法动作类别 → 400 + 可读错误码，不是 500。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { AuditStore } from '../store/audit.ts';
import { PlanStateStore } from '../store/planStates.ts';
import { PlanVersionStore } from '../store/planVersions.ts';
import { PLAN_ACTOR_ROLES, PLAN_TRANSITION_TRIGGERS } from '../domain/planState.ts';
import { collectBasisRefs, collectSeriesRefs } from '../domain/audit.ts';
import { createRequestHandler } from './handler.ts';
import { AUDIT_CASE_PREFIX, AUDIT_GLOBAL_PATH, AUDIT_SERIES_REF_ROUTE, createAuditHandler } from './audit.ts';

const CASE_ID = 'TK20261124001';

interface TrailBody {
  case_id: string;
  count: number;
  actors: string[];
  actions: string[];
  timeline: Array<{
    audit_id: number;
    actor: string;
    created_at: string;
    action: string;
    action_label: string;
    event_label: string;
    from_status: string | null;
    to_status: string | null;
    plan_version: number | null;
    summary: string;
    series_refs: Array<{
      series_instance_uid: string;
      sop_instance_uid: string | null;
      frame_number: number | null;
      granularity: string;
      granularity_label: string;
      archive_ref: string;
      label: string;
    }>;
    basis_refs: Array<{ rule_id: string; pointer: string }>;
  }>;
  versions: Array<{ plan_version: number | null; count: number }>;
  order?: string;
  version_chain: Array<{
    plan_version: number;
    status_label: string;
    confirmed_by: string | null;
    entry_count: number;
    writeback_label: string;
    idempotency_key: string;
  }>;
  series_refs: Array<{ series_instance_uid: string; archive_ref: string }>;
  basis_refs: Array<{ rule_id: string; basis_doc_number: string; basis_clause: string }>;
}

interface WebStores {
  planState: PlanStateStore;
  planVersions: PlanVersionStore;
  audit: AuditStore;
  close(): void;
}

/**
 * 状态 store 与审计 store 各开一个连接，`:memory:` 每个连接一份库会对不上，
 * 因此用临时文件库；每次调用换一个临时目录，测试之间不留残行。
 */
function newStores(): WebStores {
  const dir = mkdtempSync(join(tmpdir(), 'preop-audit-web-'));
  const dbPath = join(dir, 'audit.db');
  const planState = new PlanStateStore({ path: dbPath, now: () => '2026-11-24T09:00:00+08:00' });
  const planVersions = new PlanVersionStore({ path: dbPath, now: () => '2026-11-24T09:00:00+08:00' });
  const audit = new AuditStore({ path: dbPath, now: () => '2026-11-24T09:00:00+08:00' });
  return {
    planState,
    planVersions,
    audit,
    close(): void {
      planState.close();
      planVersions.close();
      audit.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('审计查询接口：台次可读视图 + 全局三维度查询 + 只读闸口', async () => {
  const stores = newStores();
  const { planState, planVersions, audit } = stores;
  const handler = createRequestHandler({
    webRoot: join(process.cwd(), 'web'),
    getSlice: () => ({ case_id: CASE_ID, entries: [], warnings: [] }),
    audit: createAuditHandler({
      getStore: () => audit,
      getVersions: (caseId) => planVersions.listVersions(caseId),
      getStatuses: (caseId) =>
        planState.listPlanStates(caseId).map((record) => ({
          plan_version: record.plan_version,
          status: record.status,
          status_label: record.status_label,
        })),
    }),
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    planState.ensurePlan(CASE_ID, 1);
    planVersions.submitVersion({
      case_id: CASE_ID,
      plan_version: 1,
      entries: [],
      actor: 'D0017',
      note: '第一版方案',
      at: '2026-11-24T08:50:00+08:00',
    });
    planState.advancePlanState(CASE_ID, 1, 'pending_confirm', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
      role: PLAN_ACTOR_ROLES.SURGEON,
      actor: 'D0017',
      case_id: CASE_ID,
      plan_version: 1,
      at: '2026-11-24T09:00:00+08:00',
    });
    planState.confirmPlan(CASE_ID, 1, {
      confirmed_by: 'D0017',
      at: '2026-11-24T09:20:00+08:00',
    });

    // 台次审计：答得出四个问题。
    const trailResponse = await fetch(`${base}${AUDIT_CASE_PREFIX}${CASE_ID}/audit`);
    assert.equal(trailResponse.status, 200);
    const trail = (await trailResponse.json()) as TrailBody;
    assert.equal(trail.case_id, CASE_ID);
    assert.equal(trail.count, 2);
    assert.deepEqual(trail.actors, ['D0017']);
    assert.deepEqual([...trail.actions].sort(), ['confirmation', 'state_transition']);
    assert.equal(trail.versions.length, 1);
    assert.equal(trail.versions[0].plan_version, 1);
    for (const row of trail.timeline) {
      assert.equal(row.actor, 'D0017');
      assert.equal(row.created_at.trim().length > 0, true);
      assert.equal(row.summary.includes('D0017'), true);
      assert.equal(row.action_label.trim().length > 0, true);
    }

    // 时间线是**倒序**的：最近发生的在前（查账口径，不是讲故事口径）。
    assert.equal(trail.order, 'desc');
    const times = trail.timeline.map((row) => row.created_at);
    const sortedDesc = [...times].sort().reverse();
    assert.deepEqual(times, sortedDesc);

    // 方案版本链：版本 / 状态 / 确认人 / 条目数 / 写回回执。
    assert.equal(trail.version_chain.length, 1);
    const chain = trail.version_chain[0];
    assert.equal(chain?.plan_version, 1);
    assert.equal(chain?.confirmed_by, 'D0017');
    assert.equal(chain?.idempotency_key, `plan/${CASE_ID}/1`);
    assert.equal(chain?.status_label.trim().length > 0, true);
    assert.equal(chain?.writeback_label.includes('尚未写回'), true);

    // 全局查询：按动作类别 / 按操作人。
    const byAction = await fetch(`${base}${AUDIT_GLOBAL_PATH}?action=confirmation`);
    assert.equal(byAction.status, 200);
    const actionBody = (await byAction.json()) as { count: number; records: unknown[] };
    assert.equal(actionBody.count, 1);
    assert.equal(actionBody.records.length, 1);

    const byActor = await fetch(`${base}${AUDIT_GLOBAL_PATH}?actor=D0017`);
    assert.equal(byActor.status, 200);
    const actorBody = (await byActor.json()) as { count: number };
    assert.equal(actorBody.count, 2);

    // 非法动作类别 → 400，不是 500。
    const bad = await fetch(`${base}${AUDIT_GLOBAL_PATH}?action=不存在的动作`);
    assert.equal(bad.status, 400);
    const badBody = (await bad.json()) as { error: string };
    assert.equal(badBody.error, 'AUDIT_ACTION_INVALID');

    // 只读闸口：POST / PUT 一律 405，不改审计行。
    const before = audit.count();
    const posted = await fetch(`${base}${AUDIT_GLOBAL_PATH}`, { method: 'POST' });
    assert.equal(posted.status, 405);
    const postedBody = (await posted.json()) as { error: string };
    assert.equal(postedBody.error, 'AUDIT_ROUTE_READ_ONLY');

    const putCase = await fetch(`${base}${AUDIT_CASE_PREFIX}${CASE_ID}/audit`, { method: 'PUT' });
    assert.equal(putCase.status, 405);
    assert.equal(audit.count(), before);

    // 缺台次号 → 400。
    const missing = await fetch(`${base}${AUDIT_CASE_PREFIX}/audit`);
    assert.equal(missing.status, 400);
    const missingBody = (await missing.json()) as { error: string };
    assert.equal(missingBody.error, 'AUDIT_CASE_ID_MISSING');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    stores.close();
  }
});

test('序列引用解析路由：三元组展开、缺字段降级、只读闸口', async () => {
  const stores = newStores();
  const { audit } = stores;
  const handler = createRequestHandler({
    webRoot: join(process.cwd(), 'web'),
    getSlice: () => ({ case_id: CASE_ID, entries: [], warnings: [] }),
    audit: createAuditHandler({ getStore: () => audit }),
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const full = await fetch(
      `${base}${AUDIT_SERIES_REF_ROUTE}?study=1.2.840.1&series=1.2.840.2&sop=1.2.840.3&frame=12`,
    );
    assert.equal(full.status, 200);
    const fullBody = (await full.json()) as {
      granularity: string;
      granularity_label: string;
      frame_number: number | null;
      missing_fields: string[];
    };
    assert.equal(fullBody.granularity, 'instance');
    assert.equal(fullBody.granularity_label, '实例级');
    assert.equal(fullBody.frame_number, 12);
    assert.deepEqual(fullBody.missing_fields, []);

    // 缺层号 → 降为序列级，并写明缺哪个键。
    const seriesOnly = await fetch(`${base}${AUDIT_SERIES_REF_ROUTE}?series=1.2.840.2`);
    assert.equal(seriesOnly.status, 200);
    const seriesBody = (await seriesOnly.json()) as {
      granularity: string;
      missing_fields: string[];
      note: string;
    };
    assert.equal(seriesBody.granularity, 'series');
    assert.equal(seriesBody.missing_fields.includes('frame_number'), true);
    assert.equal(seriesBody.note.includes('序列级'), true);

    // 缺序列 UID → 400。
    const bad = await fetch(`${base}${AUDIT_SERIES_REF_ROUTE}?study=1.2.840.1`);
    assert.equal(bad.status, 400);
    const badBody = (await bad.json()) as { error: string };
    assert.equal(badBody.error, 'AUDIT_SERIES_REF_INCOMPLETE');

    // 只读闸口。
    const posted = await fetch(`${base}${AUDIT_SERIES_REF_ROUTE}?series=1.2.840.2`, {
      method: 'POST',
    });
    assert.equal(posted.status, 405);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    stores.close();
  }
});

test('序列引用与依据指针能被审计行带着走（可点 + 有条款出处）', () => {
  const stores = newStores();
  const { planState, audit } = stores;
  try {
    const entries = [
      {
        param_name: '病灶长径',
        value: 88,
        unit: 'mm',
        tool_name: 'length' as const,
        study_instance_uid: '1.2.840.1',
        series_instance_uid: '1.2.840.2',
        sop_instance_uid: '1.2.840.3',
        frame_number: 12,
        granularity: 'instance' as const,
        note: '',
        measurement_id: 'M001',
        revision: 1,
        geometry: { length: 88 },
        basis_refs: [],
      },
    ];
    planState.ensurePlan(CASE_ID, 1);
    planState.advancePlanState(CASE_ID, 1, 'pending_confirm', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
      role: PLAN_ACTOR_ROLES.SURGEON,
      actor: 'D0017',
      case_id: CASE_ID,
      plan_version: 1,
      series_refs: collectSeriesRefs(entries),
      basis_refs: collectBasisRefs(entries),
      at: '2026-11-24T09:00:00+08:00',
    });

    const rows = audit.listByCase(CASE_ID);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].series_refs.length, 1);
    assert.equal(
      rows[0].series_refs[0].archive_ref,
      '/api/v1/audit/series-ref?study=1.2.840.1&series=1.2.840.2&sop=1.2.840.3&frame=12',
    );
  } finally {
    stores.close();
  }
});
