/**
 * 确认层测试（T48）。
 *
 * 这一组测试盯四件事：
 *
 * 1. **确认入口的三种口径**：术者本人 → 按钮可点；非术者 → 按钮置灰并说明「谁不是谁」；
 *    没带第二种身份标识 → **入口不出现**（不是置灰）。
 * 2. **拒判要能照着补**：红底卡片带规则号、缺什么、依据指针、条款原文、怎么补。
 * 3. **提示不阻断**：黄底卡片在场时确认照样能做。
 * 4. **渲染快照逐字可比**：确认层渲染成一棵虚拟节点树，序列化成文本后与
 *    `tests/snapshots/confirm-panel.snapshot.txt` 逐字比对——
 *    摘要行、卡片分区、按钮禁用态，改一处就得改快照。
 */

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  buildConfirmPanelModel,
  confirmPanelQuery,
  renderConfirmPanel,
  toRuleCardView,
  type ConfirmPanelPayload,
  type ConfirmRuleCard,
} from './confirm-panel.ts';
import { serializeVNode } from './vdom.ts';

const SNAPSHOT_PATH = new URL('../../tests/snapshots/confirm-panel.snapshot.txt', import.meta.url);

const CASE_ID = 'TK20261124001';
const SURGEON = 'D0017';
const SERIES_A = '1.2.840.113619.2.55.3.604688435.782.1750010001';

/** 造一张拒判卡。 */
function rejectionCard(overrides: Partial<ConfirmRuleCard> = {}): ConfirmRuleCard {
  return {
    rule_id: 'R1',
    title: '方案条目必须绑定到具体影像序列或实例',
    detail: '第 1 条既没有序列标识也没有实例标识：方案条目必须绑定到具体影像序列或实例。',
    missing_fields: ['entries[0].series_instance_uid|sop_instance_uid'],
    basis_pointers: ['domain/corpus/records/core_systems_18_…html · 国卫医发〔2018〕8号 · 十五、病历管理制度第 4 条'],
    clause_text: '……应当……病历……',
    how_to_fix: '给未绑定的条目补上序列 UID 与层号：在影像上重量一次，或让信息科补齐归档引用后再提交。',
    error_code: 'RULE_R1_UNBOUND_ENTRY',
    blocking: true,
    ...overrides,
  };
}

/** 造一张提示卡。 */
function promptCard(overrides: Partial<ConfirmRuleCard> = {}): ConfirmRuleCard {
  return {
    rule_id: 'R6',
    title: '手术安全核查表须纳入病历',
    detail: '方案卡导出缺术者、器械护士、巡回护士签名字段位：缺位只作导出提示，不阻断导出',
    missing_fields: ['signature_slots.surgeon'],
    basis_pointers: ['domain/corpus/records/core_systems_18_…html · 国卫医发〔2018〕8号 · 六、手术安全核查制度第 2 条'],
    clause_text: '……手术安全核查表……',
    how_to_fix: '补齐术者签名字段位后再导出（签字位可先留空，导出后手签亦可）。',
    error_code: null,
    blocking: false,
    ...overrides,
  };
}

/** 造一份载荷。 */
function payloadOf(overrides: Partial<ConfirmPanelPayload> = {}): ConfirmPanelPayload {
  return {
    ok: true,
    case_id: CASE_ID,
    plan_version: 1,
    surgeon_code: SURGEON,
    surgeon_name: '张主治',
    actor_code: SURGEON,
    encounter_no: 'ZY20261124001',
    second_identity: { field: 'patient_id', value: 'P0001' },
    entry_count: 7,
    edit_count: 2,
    bound_series: [
      {
        series_instance_uid: SERIES_A,
        label: '…1750010001',
        entry_count: 7,
        edit_count: 2,
        granularity_counts: { instance: 5, series: 2, unbound: 0 },
      },
    ],
    rejections: [],
    prompts: [promptCard()],
    confirm_entry_visible: true,
    can_confirm: true,
    confirm_disabled_reason: null,
    identity_notes: [
      {
        rule_id: 'R3',
        title: '方案须由术者本人确认',
        pointer: 'domain/corpus/records/core_systems_18_…html · 国卫医发〔2018〕8号 · 八、术前讨论制度第 4 条',
        clause_text: '……术前讨论……术者……',
      },
    ],
    writeback: {
      phase: 'idle',
      label: '待确认',
      detail: '本版方案尚未确认：确认成功后才进入写回队列。',
      error_code: null,
      retry_available: false,
      receipt_code: null,
    },
    message: '可以确认：7 条条目，依据 1 条序列',
    action: '按「确认这一版」提交；提交后进入写回队列，由真实回执决定是否挂回排台。',
    ...overrides,
  };
}

/** 从渲染树里取一个按钮。 */
function buttonOf(tree: string, role: string): string | null {
  const lines = tree.split('\n');
  const index = lines.findIndex((line) => line.includes(`data-role="${role}"`));
  if (index < 0) return null;
  return lines[index] ?? null;
}

/* ------------------------------------------------------------------ */
/* 一、三种确认入口口径                                                  */
/* ------------------------------------------------------------------ */

test('术者本人：确认按钮出现且可点', () => {
  const model = buildConfirmPanelModel(payloadOf());
  const tree = serializeVNode(renderConfirmPanel(model));
  const button = buttonOf(tree, 'confirm-plan');
  assert.ok(button, '确认按钮必须出现');
  assert.ok(!button.includes('disabled'), '术者本人确认按钮不得置灰');
  assert.ok(tree.includes('确认这一版'));
  assert.ok(tree.includes('TK20261124001'));
  assert.ok(tree.includes('方案 v1'));
});

test('非术者登录：按钮置灰并写清「谁不是谁」', () => {
  const model = buildConfirmPanelModel(
    payloadOf({
      actor_code: 'D0099',
      can_confirm: false,
      confirm_disabled_reason: '当前登录工号「D0099」不是本台次术者「D0017」：方案须由术者本人确认后才能挂回排台。',
      rejections: [
        rejectionCard({
          rule_id: 'R3',
          title: '方案须由术者本人确认',
          detail: '确认人「D0099」与本台次术者「D0017」不是同一人：方案须由术者本人确认',
          missing_fields: ['confirmed_by'],
          error_code: 'RULE_R3_NOT_SURGEON',
        }),
      ],
    }),
  );
  const tree = serializeVNode(renderConfirmPanel(model));
  const button = buttonOf(tree, 'confirm-plan');
  assert.ok(button, '入口仍在');
  assert.ok(button.includes('disabled'), '非术者确认按钮必须置灰');
  assert.ok(tree.includes('D0099'), '要写清当前工号');
  assert.ok(tree.includes('RULE_R3_NOT_SURGEON'), '拒判卡要带错误码');
  assert.ok(tree.includes('confirm-card--reject'), '拒判用红底');
});

test('没带第二种身份标识：确认入口不出现（不是置灰）', () => {
  const model = buildConfirmPanelModel(
    payloadOf({
      second_identity: null,
      confirm_entry_visible: false,
      can_confirm: false,
      confirm_disabled_reason:
        '确认动作需要携带第二种身份标识（患者标识 patient_id）：条款要求至少使用两种身份查对方式。',
    }),
    { secondIdentity: '' },
  );
  const tree = serializeVNode(renderConfirmPanel(model));
  assert.equal(buttonOf(tree, 'confirm-plan'), null, '入口不出现');
  assert.ok(tree.includes('patient_id'), '要写清缺哪一种标识');
  assert.ok(tree.includes('确认入口不出现'));
});

/* ------------------------------------------------------------------ */
/* 二、拒判与提示                                                        */
/* ------------------------------------------------------------------ */

test('拒判展示：规则号、缺什么、依据、条款原文、怎么补都在卡上', () => {
  const model = buildConfirmPanelModel(payloadOf({ rejections: [rejectionCard()] }));
  const tree = serializeVNode(renderConfirmPanel(model));
  assert.ok(tree.includes('R1'), '规则号');
  assert.ok(tree.includes('entries[0].series_instance_uid|sop_instance_uid'), '缺什么');
  assert.ok(tree.includes('国卫医发〔2018〕8号'), '依据指针');
  assert.ok(tree.includes('怎么补'), '怎么补');
  assert.ok(tree.includes('本次不挂回排台'), '拒判分区标题');
  assert.ok(tree.includes('confirm-card--reject'));
});

test('提示不阻断：黄底提示在场，确认按钮照样可点', () => {
  const model = buildConfirmPanelModel(payloadOf({ prompts: [promptCard()] }));
  const tree = serializeVNode(renderConfirmPanel(model));
  const button = buttonOf(tree, 'confirm-plan');
  assert.ok(button);
  assert.ok(!button.includes('disabled'), '提示不得阻断确认');
  assert.ok(tree.includes('confirm-card--prompt'), '提示用黄底');
  assert.ok(tree.includes('提示（不阻断确认）'));
  assert.ok(tree.includes('R6'));
});

test('拒判与提示分列，不混排', () => {
  const model = buildConfirmPanelModel(
    payloadOf({ rejections: [rejectionCard()], prompts: [promptCard()] }),
  );
  const tree = serializeVNode(renderConfirmPanel(model));
  const rejectAt = tree.indexOf('confirm-rules--reject');
  const promptAt = tree.indexOf('confirm-rules--prompt');
  assert.ok(rejectAt >= 0 && promptAt >= 0);
  assert.ok(rejectAt < promptAt, '红底分区在前，黄底分区在后');
  assert.ok(tree.includes('拒判（本次不挂回排台）'));
});

/* ------------------------------------------------------------------ */
/* 三、写回三态                                                            */
/* ------------------------------------------------------------------ */

test('写回失败态：徽标、错误码与重试入口都在', () => {
  const model = buildConfirmPanelModel(
    payloadOf({
      writeback: {
        phase: 'write_failed',
        label: '写回失败',
        detail: '写回未成功（错误码 OR_SCHEDULING_503）：本版方案留在本地，条目一条未丢。',
        error_code: 'OR_SCHEDULING_503',
        retry_available: true,
        receipt_code: null,
      },
    }),
  );
  const tree = serializeVNode(renderConfirmPanel(model));
  assert.ok(tree.includes('写回失败'));
  assert.ok(tree.includes('OR_SCHEDULING_503'));
  assert.ok(buttonOf(tree, 'retry-writeback'), '要有重试入口');
  assert.ok(tree.includes('badge--danger'));
});

test('写回中与已写回：徽标分别呈现，不共用一个色', () => {
  const writing = serializeVNode(
    renderConfirmPanel(
      buildConfirmPanelModel(
        payloadOf({
          writeback: {
            phase: 'writing',
            label: '写回中',
            detail: '已确认并进入写回队列。',
            error_code: null,
            retry_available: false,
            receipt_code: null,
          },
        }),
      ),
    ),
  );
  assert.ok(writing.includes('写回中'));
  assert.ok(writing.includes('badge--info'));

  const written = serializeVNode(
    renderConfirmPanel(
      buildConfirmPanelModel(
        payloadOf({
          writeback: {
            phase: 'written_back',
            label: '已写回',
            detail: '本版方案已挂回排台业务系统（回执 RC-20261124-0009）。',
            error_code: null,
            retry_available: false,
            receipt_code: 'RC-20261124-0009',
          },
        }),
      ),
    ),
  );
  assert.ok(written.includes('已写回'));
  assert.ok(written.includes('badge--success'));
});

/* ------------------------------------------------------------------ */
/* 四、请求串与快照                                                        */
/* ------------------------------------------------------------------ */

test('请求串：工号与第二种身份标识都带上，缺省不塞空值', () => {
  const full = confirmPanelQuery(CASE_ID, SURGEON, 'P0001');
  assert.ok(full.includes('actor=D0017'));
  assert.ok(full.includes('patient_id=P0001'));
  const partial = confirmPanelQuery(CASE_ID, SURGEON, '');
  assert.ok(partial.includes('actor=D0017'));
  assert.ok(!partial.includes('patient_id'), '没填就不该带上空参数');
  assert.equal(confirmPanelQuery(CASE_ID, '', ''), '');
});

test('卡片视图：缺字段为空时也要写清「不缺字段，是口径不符」', () => {
  const view = toRuleCardView(rejectionCard({ missing_fields: [] }));
  assert.match(view.missing_text, /口径不符/);
});

test('确认层渲染快照逐字可比', () => {
  const model = buildConfirmPanelModel(
    payloadOf({ rejections: [rejectionCard()], prompts: [promptCard()] }),
  );
  const tree = serializeVNode(renderConfirmPanel(model));
  if (process.env.UPDATE_SNAPSHOTS === '1') {
    writeFileSync(SNAPSHOT_PATH, tree, 'utf8');
  }
  const expected = readFileSync(SNAPSHOT_PATH, 'utf8');
  assert.equal(tree, expected, '确认层渲染与快照不一致（改动请同步更新快照）');
});

test('条款全过时给「没有待处理提示」的空态与下一步动作（不是只留一句绿字）', () => {
  const model = buildConfirmPanelModel(payloadOf({ rejections: [], prompts: [] }));
  assert.ok(model.no_pending_notice, '条款全过时要有「没有待处理提示」这一态');
  assert.equal(model.no_pending_notice!.action, '确认这一版');
  const text = serializeVNode(renderConfirmPanel(model));
  assert.ok(text.includes('这一版方案没有待处理提示'));
  assert.ok(text.includes('confirm-plan-empty'), '空态里要有一个能点的下一步动作');
  assert.ok(text.includes('条款复检全过'), '绿字提示仍要保留');
});

test('有提示时不出现「没有待处理提示」的空态', () => {
  const model = buildConfirmPanelModel(payloadOf({ rejections: [], prompts: [promptCard()] }));
  assert.equal(model.no_pending_notice, null);
});

test('错态三段：错误码 + 降级说明 + 已发生的动作都在', () => {
  const model = buildConfirmPanelModel(null, { loading: false, error: '连接被拒' });
  assert.equal(model.state, 'error');
  assert.equal(model.error!.code, 'CONFIRM_PANEL_FETCH_FAILED');
  const text = serializeVNode(renderConfirmPanel(model));
  assert.ok(text.includes('CONFIRM_PANEL_FETCH_FAILED'), '错态要带错误码');
  assert.ok(text.includes('已发生的动作'), '错态要写清已发生的动作');
  assert.ok(text.includes('下一步'), '错态要写清下一步');
});
