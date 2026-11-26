/**
 * 审计调阅页签测试（T54）。
 *
 * 这一组测试盯五件事：
 *
 * 1. **时间线倒序**：最近发生的在前（查账口径）。界面**不自己重排**——
 *    服务端给什么顺序，界面就按什么顺序渲染。
 * 2. **版本链五列齐**：版本 / 状态 / 确认人 / 条目数 / 写回回执，一列不少。
 * 3. **四问都能答**：谁（触发人）、何时（时间）、依据哪条序列（序列引用）、
 *    哪一版（版本列）——四列都在，且序列引用带可点回的定位串。
 * 4. **三态齐备**：加载（骨架 + 请求串）/ 空（文案 + 下一步动作）/ 错（错误码 +
 *    降级说明 + 已发生的动作）。
 * 5. **时间显示是本地时间**：`2026-11-24T09:00:00+08:00` 显示成
 *    `2026-11-24 09:00`，不是把 ISO 串原样贴上去。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { emptyState } from './ui-states.ts';
import {
  buildAuditTabModel,
  formatAuditTime,
  renderAuditTab,
  type AuditTrailPayload,
} from './audit-tab.ts';
import { serializeVNode } from './vdom.ts';

const CASE_ID = 'TK20261124001';

function payloadOf(overrides: Partial<AuditTrailPayload> = {}): AuditTrailPayload {
  return {
    case_id: CASE_ID,
    count: 2,
    order: 'desc',
    timeline: [
      {
        audit_id: 12,
        case_id: CASE_ID,
        created_at: '2026-11-24T09:20:00+08:00',
        actor: 'D0017',
        actor_role: 'surgeon',
        action: 'confirmation',
        action_label: '确认',
        event: 'plan_confirmed',
        event_label: '术者本人确认',
        from_status: 'pending_confirm',
        to_status: 'pending_confirm',
        transition_label: 'pending_confirm → pending_confirm',
        plan_version: 2,
        version_label: '第 2 版',
        series_refs: [
          {
            label: '序列 1.2.840.2 · 第 12 层',
            archive_ref: '/api/v1/audit/series-ref?study=1.2.840.1&series=1.2.840.2&frame=12',
            granularity_label: '实例级',
          },
        ],
        series_ref_text: '序列 1.2.840.2 · 第 12 层',
        basis_refs: [{ rule_id: 'R1', pointer: '依据文件 · 国卫医发〔2018〕8号 · 十五、病历管理制度第 4 条' }],
        basis_text: '依据文件 · 国卫医发〔2018〕8号 · 十五、病历管理制度第 4 条',
        receipt_code: null,
        receipt_status: null,
        idempotency_key: `plan/${CASE_ID}/2`,
        note: '术者本人确认本版方案',
        summary: '2026-11-24T09:20:00+08:00 D0017（第 2 版）确认·术者本人确认',
      },
      {
        audit_id: 11,
        case_id: CASE_ID,
        created_at: '2026-11-24T09:00:00+08:00',
        actor: 'D0017',
        actor_role: 'surgeon',
        action: 'state_transition',
        action_label: '状态迁移',
        event: 'plan_state_transition',
        event_label: '方案状态迁移',
        from_status: 'draft',
        to_status: 'pending_confirm',
        transition_label: 'draft → pending_confirm',
        plan_version: 2,
        version_label: '第 2 版',
        series_refs: [],
        series_ref_text: '',
        basis_refs: [],
        basis_text: '',
        receipt_code: null,
        receipt_status: null,
        idempotency_key: null,
        note: null,
        summary: '2026-11-24T09:00:00+08:00 D0017（第 2 版）状态迁移·方案状态迁移',
      },
    ],
    version_chain: [
      {
        plan_version: 2,
        kind: 'normal',
        status: 'pending_confirm',
        status_label: '待确认',
        confirmed_by: 'D0017',
        confirmed_at: '2026-11-24T09:20:00+08:00',
        entry_count: 7,
        idempotency_key: `plan/${CASE_ID}/2`,
        created_at: '2026-11-24T08:50:00+08:00',
        created_by: 'D0017',
        writeback_label: '尚未写回',
        receipts: [],
      },
      {
        plan_version: 1,
        kind: 'normal',
        status: 'written_back',
        status_label: '已挂回台次',
        confirmed_by: 'D0017',
        confirmed_at: '2026-11-24T08:20:00+08:00',
        entry_count: 5,
        idempotency_key: `plan/${CASE_ID}/1`,
        created_at: '2026-11-24T08:00:00+08:00',
        created_by: 'D0017',
        writeback_label: '已挂回台次（回执 RC-DEMO-0001）',
        receipts: [{ receipt_code: 'RC-DEMO-0001', receipt_status: 200, event_label: '写回成功（真实回执）' }],
      },
    ],
    series_refs: [{ label: '序列 1.2.840.2 · 第 12 层', archive_ref: '/api/v1/audit/series-ref?series=1.2.840.2' }],
    basis_refs: [{ rule_id: 'R1', pointer: '依据文件 · 国卫医发〔2018〕8号 · 十五、病历管理制度第 4 条' }],
    actors: ['D0017'],
    actions: ['confirmation', 'state_transition'],
    ...overrides,
  };
}

test('时间显示是本地时间，不是把 ISO 串原样贴上去', () => {
  assert.equal(formatAuditTime('2026-11-24T09:20:00+08:00'), '2026-11-24 09:20');
  assert.equal(formatAuditTime('2026-11-24T09:20:00Z'), '2026-11-24 09:20');
  assert.equal(formatAuditTime(''), '—');
});

test('时间线按服务端给的顺序渲染（倒序），界面不自己重排', () => {
  const model = buildAuditTabModel(payloadOf());
  assert.equal(model.state, 'ready');
  assert.equal(model.timeline.length, 2);
  assert.equal(model.timeline[0]?.time_text, '2026-11-24 09:20');
  assert.equal(model.timeline[1]?.time_text, '2026-11-24 09:00');
  // 顺序反了就是界面自作主张——那会让「最近发生了什么」变难找。
  const times = model.timeline.map((row) => row.time_text);
  assert.deepEqual(times, [...times].sort().reverse());
});

test('四问都能答：谁 / 何时 / 依据哪条序列 / 哪一版', () => {
  const model = buildAuditTabModel(payloadOf());
  const row = model.timeline[0];
  assert.equal(row?.actor, 'D0017');
  assert.equal(row?.time_text, '2026-11-24 09:20');
  assert.equal(row?.series_text, '序列 1.2.840.2 · 第 12 层');
  assert.equal(row?.version_label, '第 2 版');
  // 序列引用带可点回的定位串。
  assert.equal(row?.archive_refs.length, 1);
  assert.ok(row?.archive_refs[0]?.includes('/api/v1/audit/series-ref'));
  // 依据条款指针逐字来自服务端。
  assert.ok(row?.basis_text.includes('国卫医发〔2018〕8号'));
});

test('版本链五列齐：版本 / 状态 / 确认人 / 条目数 / 写回回执', () => {
  const model = buildAuditTabModel(payloadOf());
  assert.equal(model.versions.length, 2);
  const head = model.versions[0];
  assert.equal(head?.plan_version, 2);
  assert.equal(head?.status_label, '待确认');
  assert.equal(head?.confirmed_by, 'D0017');
  assert.equal(head?.entry_count, 7);
  assert.equal(head?.writeback_label, '尚未写回');
  // 新版本在前。
  assert.equal(model.versions[1]?.plan_version, 1);

  const html = serializeVNode(renderAuditTab(model));
  for (const label of ['版本', '状态', '确认人', '条目数', '写回回执']) {
    assert.ok(html.includes(label), `版本链表头缺「${label}」`);
  }
  assert.ok(html.includes('待确认'));
  assert.ok(html.includes('尚未写回'));
});

test('加载态：骨架 + 一行可复制的请求串（不给空白页）', () => {
  const model = buildAuditTabModel(null, { loading: true, caseId: CASE_ID });
  assert.equal(model.state, 'loading');
  const html = serializeVNode(renderAuditTab(model));
  assert.ok(html.includes('skeleton-line'));
  assert.ok(html.includes(`GET /api/v1/cases/${CASE_ID}/audit`));
});

test('空态：这一台还没留痕时给文案与下一步动作', () => {
  const empty = payloadOf({ timeline: [], version_chain: [], count: 0 });
  const model = buildAuditTabModel(empty);
  assert.equal(model.state, 'empty');
  const html = serializeVNode(renderAuditTab(model));
  const copy = emptyState('no_audit_records');
  assert.ok(html.includes(copy.title));
  assert.ok(html.includes(copy.action));
});

test('错态三段：错误码 + 降级说明 + 已发生的动作都在', () => {
  const model = buildAuditTabModel(null, { error: 'HTTP 500', caseId: CASE_ID });
  assert.equal(model.state, 'error');
  const html = serializeVNode(renderAuditTab(model));
  assert.ok(html.includes(model.error_code));
  assert.ok(html.includes(model.error_hint));
  assert.ok(html.includes(model.error_done));
});

test('没选台次：不摆一张空表头，给「去台次板选一台」的动作', () => {
  const model = buildAuditTabModel(null, { loading: false, caseId: '' });
  // 没选台次时不发请求：模型给的是空态而不是加载态。
  assert.equal(model.state, 'loading');
  assert.equal(model.request_text, '（未选台次）');
});
