/**
 * 确认层接口的断言（T48）。
 *
 * 这一组测试盯三件事：
 *
 * 1. **确认入口的口径**：GET 载荷里术者本人可确认、非术者置灰、没带第二种身份标识
 *    则入口不出现；三处说法必须一致。
 * 2. **确认动作的边界**：非术者确认 → 403 且不写回；没带第二种身份标识 → 400；
 *    条款拒判 → 409 且**一次出站请求都不发**（submitForWriteback 不被调用）。
 * 3. **写回三态**：确认成功后走 M5 队列，界面拿到的写回态由真实回执决定；
 *    写回失败时给错误码与重试入口。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';

import type { CaseRecord, PlanEntry } from '../domain/types.ts';
import { createConfirmPanelHandler } from './confirmPanel.ts';
import type { ConfirmSubmitResult } from './confirmPanel.ts';

const CASE_ID = 'TK20261124001';
const SURGEON = 'D0017';
const SERIES_A = '1.2.840.113619.2.55.3.604688435.782.1750010001';

const CASE_RECORD: CaseRecord = {
  case_id: CASE_ID,
  encounter_no: 'ZY20261124001',
  patient_id: 'P0001',
  dept_code: 'ORTHO',
  operation_level: '三级',
  body_part: 'FEMUR_NECK',
  scheduled_at: '2026-11-24T08:30:00+08:00',
  surgeon_code: SURGEON,
  surgeon_name: '张主治',
  status: 'scheduled',
};

function entryOf(overrides: Partial<PlanEntry> = {}): PlanEntry {
  return {
    param_name: '长度',
    value: 88,
    unit: 'mm',
    tool_name: 'length',
    study_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750000001',
    series_instance_uid: SERIES_A,
    sop_instance_uid: `${SERIES_A}.12`,
    frame_number: 12,
    granularity: 'instance',
    note: '',
    measurement_id: 'M001',
    revision: 1,
    geometry: { length: 88 },
    basis_refs: [],
    ...overrides,
  };
}

/** 起一个只挂确认层路由的本地服务。 */
async function withServer(
  overrides: {
    entries?: PlanEntry[];
    planStatus?: 'pending_confirm' | 'write_failed' | 'written_back';
    queueState?: 'pending' | 'succeeded' | 'dead';
    submit?: (plan: Record<string, unknown>, options: { actor: string }) => Promise<ConfirmSubmitResult>;
    onConfirm?: (caseId: string, planVersion: number, options: { confirmed_by: string }) => void;
  } = {},
): Promise<{
  base: string;
  close: () => Promise<void>;
  confirmed: Array<{ case_id: string; plan_version: number; confirmed_by: string }>;
  submitted: Array<{ actor: string; entries: number }>;
}> {
  const confirmed: Array<{ case_id: string; plan_version: number; confirmed_by: string }> = [];
  const submitted: Array<{ actor: string; entries: number }> = [];
  const handler = createConfirmPanelHandler({
    getCase: (caseId) => (caseId === CASE_ID ? CASE_RECORD : undefined),
    listEntries: () => overrides.entries ?? [entryOf()],
    getPlanState: (_caseId, planVersion) =>
      planVersion === 1 ? { status: overrides.planStatus ?? 'pending_confirm' } : undefined,
    // 方案卡在导出时生成，确认阶段还没有签字位 → R6 给一条黄底提示。
    getSignatureRoles: () => [],
    getQueueRow: () =>
      overrides.queueState
        ? { queue_state: overrides.queueState, receipt_code: overrides.queueState === 'succeeded' ? 'RC-0001' : null }
        : undefined,
    confirmPlan: (caseId, planVersion, options) => {
      confirmed.push({ case_id: caseId, plan_version: planVersion, confirmed_by: options.confirmed_by });
      overrides.onConfirm?.(caseId, planVersion, options);
    },
    submitForWriteback: async (plan, options) => {
      submitted.push({
        actor: options.actor,
        entries: Array.isArray(plan.entries) ? plan.entries.length : 0,
      });
      return (
        (await overrides.submit?.(plan, options)) ?? {
          sent: true,
          queue_state: 'succeeded',
          queue_state_label: '已送达',
          receipt_code: 'RC-20261124-0009',
          http_status: 200,
          error_code: null,
          message: '写回成功：排台系统回执 RC-20261124-0009',
          action: '无需处理。',
          retryable: false,
        }
      );
    },
    now: () => '2026-11-24T09:20:00+08:00',
  });
  const server = createServer((req, res) => {
    if (!handler(req, res)) {
      // 不归本路由管的请求：照常回 404，别把连接挂着（挂着会让测试等下去）。
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'not found' }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
    confirmed,
    submitted,
  };
}

const CONFIRM_URL = `/api/v1/cases/${CASE_ID}/plans/1/confirm`;

test('确认层 GET：术者本人可确认，载荷带台次、版本、条目数、绑定序列与修改次数', async () => {
  const server = await withServer({ entries: [entryOf(), entryOf({ measurement_id: 'M002', revision: 2 })] });
  try {
    const response = await fetch(`${server.base}${CONFIRM_URL}?actor=${SURGEON}&patient_id=P0001`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      ok: boolean;
      case_id: string;
      plan_version: number;
      entry_count: number;
      edit_count: number;
      bound_series: Array<{ series_instance_uid: string; entry_count: number }>;
      confirm_entry_visible: boolean;
      can_confirm: boolean;
      confirm_disabled_reason: string | null;
      rejections: Array<{ rule_id: string }>;
      prompts: Array<{ rule_id: string; blocking: boolean }>;
      writeback: { phase: string; label: string };
    };
    assert.equal(body.ok, true);
    assert.equal(body.case_id, CASE_ID);
    assert.equal(body.plan_version, 1);
    assert.equal(body.entry_count, 2);
    assert.equal(body.edit_count, 1);
    assert.equal(body.bound_series.length, 1);
    assert.equal(body.bound_series[0]?.entry_count, 2);
    assert.equal(body.confirm_entry_visible, true);
    assert.equal(body.can_confirm, true);
    assert.equal(body.confirm_disabled_reason, null);
    assert.equal(body.rejections.length, 0);
    assert.equal(body.prompts.length, 1);
    assert.equal(body.prompts[0]?.blocking, false, '提示不阻断');
    assert.equal(body.writeback.phase, 'idle');
  } finally {
    await server.close();
  }
});

test('确认层 GET：非术者登录时按钮置灰并给出说明（R3 依据可展开）', async () => {
  const server = await withServer();
  try {
    const response = await fetch(`${server.base}${CONFIRM_URL}?actor=D0099&patient_id=P0001`);
    const body = (await response.json()) as {
      confirm_entry_visible: boolean;
      can_confirm: boolean;
      confirm_disabled_reason: string | null;
      identity_notes: Array<{ rule_id: string; pointer: string }>;
      rejections: Array<{ rule_id: string }>;
    };
    assert.equal(body.confirm_entry_visible, true);
    assert.equal(body.can_confirm, false);
    assert.match(body.confirm_disabled_reason ?? '', /D0099/);
    const r3 = body.identity_notes.find((note) => note.rule_id === 'R3');
    assert.ok(r3, 'R3 依据必须可展开');
    assert.match(r3.pointer, /国卫医发〔2018〕8号/);
    assert.ok(
      body.rejections.some((card) => card.rule_id === 'R3'),
      '条款层也要给出 R3 拒判（两处口径一致）',
    );
  } finally {
    await server.close();
  }
});

test('确认层 GET：没带第二种身份标识时确认入口不出现', async () => {
  const server = await withServer();
  try {
    const response = await fetch(`${server.base}${CONFIRM_URL}?actor=${SURGEON}`);
    const body = (await response.json()) as {
      confirm_entry_visible: boolean;
      can_confirm: boolean;
      confirm_disabled_reason: string | null;
      second_identity: unknown;
    };
    assert.equal(body.confirm_entry_visible, false);
    assert.equal(body.can_confirm, false);
    assert.match(body.confirm_disabled_reason ?? '', /patient_id/);
    assert.equal(body.second_identity, null);
  } finally {
    await server.close();
  }
});

test('确认动作：非术者确认 → 403，且不产生确认记录、不写回', async () => {
  const server = await withServer();
  try {
    const response = await fetch(`${server.base}${CONFIRM_URL}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor_code: 'D0099', patient_id: 'P0001' }),
    });
    assert.equal(response.status, 403);
    const body = (await response.json()) as { error: string; message: string; identity_notes: Array<{ rule_id: string }> };
    assert.equal(body.error, 'CONFIRM_NOT_SURGEON');
    assert.match(body.message, /术者本人/);
    assert.ok(body.identity_notes.some((note) => note.rule_id === 'R3'));
    assert.equal(server.confirmed.length, 0, '非术者确认不得留下确认记录');
    assert.equal(server.submitted.length, 0, '非术者确认不得写回');
  } finally {
    await server.close();
  }
});

test('确认动作：没带第二种身份标识 → 400，并说清缺哪一种标识', async () => {
  const server = await withServer();
  try {
    const response = await fetch(`${server.base}${CONFIRM_URL}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor_code: SURGEON }),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as {
      error: string;
      required_second_identity: { field: string; label: string } | null;
    };
    assert.equal(body.error, 'CONFIRM_SECOND_IDENTITY_MISSING');
    assert.equal(body.required_second_identity?.field, 'patient_id');
    assert.equal(body.required_second_identity?.label, '患者标识');
    assert.equal(server.submitted.length, 0);
  } finally {
    await server.close();
  }
});

test('确认动作：条款拒判 → 409，一次出站请求都不发（条目一条未丢）', async () => {
  const unbound = entryOf({ granularity: 'unbound', series_instance_uid: '', sop_instance_uid: '' });
  const server = await withServer({ entries: [unbound] });
  try {
    const response = await fetch(`${server.base}${CONFIRM_URL}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor_code: SURGEON, patient_id: 'P0001' }),
    });
    assert.equal(response.status, 409);
    const body = (await response.json()) as {
      error: string;
      rejections: Array<{ rule_id: string; missing_fields: string[]; basis_pointers: string[]; clause_text: string }>;
    };
    assert.equal(body.error, 'CONFIRM_REJECTED_BY_RULES');
    assert.equal(body.rejections.length, 1);
    assert.equal(body.rejections[0]?.rule_id, 'R1');
    assert.ok(body.rejections[0]?.missing_fields.length);
    assert.match(body.rejections[0]?.basis_pointers.join('；') ?? '', /国卫医发〔2018〕8号/);
    assert.ok(body.rejections[0]?.clause_text.length);
    assert.equal(server.confirmed.length, 0, '拒判不得留下确认记录');
    assert.equal(server.submitted.length, 0, '拒判不得发出写回请求');
  } finally {
    await server.close();
  }
});

test('确认动作：术者本人确认 → 记录一行确认并触发写回，界面拿到已写回态', async () => {
  const server = await withServer();
  try {
    const response = await fetch(`${server.base}${CONFIRM_URL}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor_code: SURGEON, patient_id: 'P0001' }),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      ok: boolean;
      confirmed: boolean;
      writeback: { phase: string; label: string; receipt_code: string | null; retry_available: boolean };
      queue_state: string;
    };
    assert.equal(body.ok, true);
    assert.equal(body.confirmed, true);
    assert.equal(body.writeback.phase, 'written_back');
    assert.equal(body.writeback.label, '已写回');
    assert.equal(body.writeback.receipt_code, 'RC-20261124-0009');
    assert.equal(body.writeback.retry_available, false);
    assert.equal(body.queue_state, 'succeeded');
    assert.equal(server.confirmed.length, 1);
    assert.equal(server.confirmed[0]?.confirmed_by, SURGEON);
    assert.equal(server.submitted.length, 1);
    assert.equal(server.submitted[0]?.actor, SURGEON);
    assert.equal(server.submitted[0]?.entries, 1);
  } finally {
    await server.close();
  }
});

test('确认动作：写回失败 → 界面拿到写回失败态、错误码与重试入口', async () => {
  const server = await withServer({
    submit: async () => ({
      sent: true,
      queue_state: 'dead',
      queue_state_label: '进死信待人工处理',
      receipt_code: null,
      http_status: 503,
      error_code: 'OR_SCHEDULING_503',
      message: '排台系统返回 503：服务暂不可用，本版留在待写队列',
      action: '稍后重试；已进死信的版本要走人工重放通道。',
      retryable: true,
    }),
  });
  try {
    const response = await fetch(`${server.base}${CONFIRM_URL}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor_code: SURGEON, patient_id: 'P0001' }),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      writeback: { phase: string; label: string; error_code: string | null; retry_available: boolean };
    };
    assert.equal(body.writeback.phase, 'write_failed');
    assert.equal(body.writeback.label, '写回失败');
    assert.equal(body.writeback.error_code, 'OR_SCHEDULING_503');
    assert.equal(body.writeback.retry_available, true);
    // 确认记录仍要留下：条目一条未丢。
    assert.equal(server.confirmed.length, 1);
  } finally {
    await server.close();
  }
});

test('确认层路由：台次不存在 → 404，版本不存在 → 404，不回 500', async () => {
  const server = await withServer();
  try {
    const missingCase = await fetch(
      `${server.base}/api/v1/cases/TK999/plans/1/confirm?actor=${SURGEON}&patient_id=P0001`,
    );
    assert.equal(missingCase.status, 404);
    assert.equal(((await missingCase.json()) as { error: string }).error, 'CONFIRM_CASE_NOT_FOUND');

    const missingPlan = await fetch(
      `${server.base}/api/v1/cases/${CASE_ID}/plans/9/confirm?actor=${SURGEON}&patient_id=P0001`,
    );
    assert.equal(missingPlan.status, 404);
    assert.equal(((await missingPlan.json()) as { error: string }).error, 'CONFIRM_PLAN_NOT_FOUND');
  } finally {
    await server.close();
  }
});

test('确认层路由：静态资源与其它路由不受影响（路径前缀不误吞）', async () => {
  const server = await withServer();
  try {
    const response = await fetch(`${server.base}/api/v1/cases/${CASE_ID}/plans/1/state`);
    assert.equal(response.status, 404, '不归本路由管');
  } finally {
    await server.close();
  }
});
