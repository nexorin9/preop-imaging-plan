/**
 * 确认层的判定与载荷装配测试（T48）。
 *
 * 这一组测试盯五件事——每一条都对应现场真实会问的问题：
 *
 * 1. **术者本人才能确认**：当前工号不是本台次术者 → 按钮置灰并写清「谁不是谁」，
 *    R3 依据可展开。
 * 2. **没带第二种身份标识 → 确认入口不出现**：不是置灰（置灰会被当成系统坏了），
 *    而是说清缺哪一种标识（R5）。
 * 3. **拒判要能照着补**：每条红底卡片都带规则号、缺什么、依据（文件 · 文号 · 条款原文）、
 *    怎么补——不许只给一个红叉。
 * 4. **提示不阻断**：黄底卡片在场时，确认照样能做。
 * 5. **写回三态只由真实回执驱动**：写回中 / 已写回 / 写回失败（带错误码与重试入口）。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { evaluatePromptRules } from '../rules/hints.ts';
import { assertWritable } from '../rules/engine.ts';
import { buildPlanIdempotencyKey } from '../domain/idempotency.ts';
import type { PlanEntry } from '../domain/types.ts';
import {
  buildConfirmPanel,
  groupBoundSeries,
  resolveConfirmIdentity,
  resolveWritebackPhase,
} from './panel.ts';
import type { ConfirmPanelInput } from './panel.ts';

const CASE_ID = 'TK20261124001';
const SURGEON = 'D0017';
const SERIES_A = '1.2.840.113619.2.55.3.604688435.782.1750010001';
const SERIES_B = '1.2.840.113619.2.55.3.604688435.782.1750010002';

/** 造一条方案条目。 */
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

/** 造一份条款判定输入（术者本人 + 身份齐 + 条目已绑）。 */
function ruleInputOf(entries: PlanEntry[], actorCode: string, patientId: string | null) {
  const rawPayload = {
    case_id: CASE_ID,
    encounter_no: 'ZY20261124001',
    plan_version: 1,
    status: 'pending_confirm',
    confirmed_by: actorCode,
    confirmed_at: '2026-11-24T09:20:00+08:00',
    idempotency_key: buildPlanIdempotencyKey(CASE_ID, 1),
    entries: entries.map((entry) => ({
      param_name: entry.param_name,
      value: entry.value,
      unit: entry.unit,
      tool_name: entry.tool_name,
      study_instance_uid: entry.study_instance_uid,
      series_instance_uid: entry.series_instance_uid,
      sop_instance_uid: entry.sop_instance_uid,
      frame_number: entry.frame_number,
      granularity: entry.granularity,
      note: entry.note,
      measurement_id: entry.measurement_id,
      revision: entry.revision,
    })),
  };
  return assertWritable({
    raw_payload: rawPayload as unknown as Record<string, unknown>,
    plan: rawPayload as never,
    case_context: {
      case_id: CASE_ID,
      encounter_no: 'ZY20261124001',
      patient_id: patientId,
      surgeon_code: SURGEON,
      surgeon_code_at_confirm: actorCode,
      archive_patient_id: 'P0001',
    },
    recorded_surgeon: SURGEON,
  });
}

/** 造一份确认层输入。 */
function panelInputOf(overrides: Partial<ConfirmPanelInput> = {}): ConfirmPanelInput {
  const entries = overrides.entries ?? [entryOf()];
  const actorCode = overrides.actor_code ?? SURGEON;
  const patientId = overrides.second_identity ?? 'P0001';
  return {
    case_id: CASE_ID,
    plan_version: 1,
    surgeon_code: SURGEON,
    surgeon_name: '张主治',
    actor_code: actorCode,
    encounter_no: 'ZY20261124001',
    second_identity: patientId,
    entries,
    plan_status: 'pending_confirm',
    queue_state: null,
    hard: ruleInputOf(entries, actorCode, patientId),
    prompts: evaluatePromptRules({ signatures: { roles: [] } }),
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* 一、术者本人确认                                                      */
/* ------------------------------------------------------------------ */

test('确认人校验：术者本人可确认，非术者按钮置灰并写清「谁不是谁」', () => {
  const identity = resolveConfirmIdentity({
    actor_code: SURGEON,
    surgeon_code: SURGEON,
    second_identity: 'P0001',
  });
  assert.equal(identity.entry_visible, true);
  assert.equal(identity.can_click, true);
  assert.equal(identity.disabled_reason, null);
  // R3 依据可展开：指针里要有文号与条款。
  const r3 = identity.notes.find((note) => note.rule_id === 'R3');
  assert.ok(r3, 'R3 依据必须可展开');
  assert.match(r3.pointer, /国卫医发〔2018〕8号/);
  assert.ok(r3.clause_text.length > 0, 'R3 条款原文不得为空');

  const other = resolveConfirmIdentity({
    actor_code: 'D0099',
    surgeon_code: SURGEON,
    second_identity: 'P0001',
  });
  assert.equal(other.entry_visible, true, '身份不对时入口仍在，只是按钮置灰');
  assert.equal(other.can_click, false);
  assert.match(other.disabled_reason ?? '', /D0099/);
  assert.match(other.disabled_reason ?? '', /D0017/);
  assert.match(other.disabled_reason ?? '', /术者本人/);
});

/* ------------------------------------------------------------------ */
/* 二、第二种身份标识                                                    */
/* ------------------------------------------------------------------ */

test('第二种身份标识没带：确认入口不出现，并说清缺哪一种标识（R5）', () => {
  const identity = resolveConfirmIdentity({
    actor_code: SURGEON,
    surgeon_code: SURGEON,
    second_identity: null,
  });
  assert.equal(identity.entry_visible, false, '入口不出现，不是置灰');
  assert.equal(identity.can_click, false);
  assert.match(identity.disabled_reason ?? '', /patient_id/);
  assert.match(identity.disabled_reason ?? '', /患者标识/);
  const r5 = identity.notes.find((note) => note.rule_id === 'R5');
  assert.ok(r5, 'R5 依据必须可展开');
  assert.match(r5.pointer, /国卫医发〔2018〕8号/);

  const payload = buildConfirmPanel(panelInputOf({ second_identity: null }));
  assert.equal(payload.confirm_entry_visible, false);
  assert.equal(payload.can_confirm, false);
  assert.match(payload.confirm_disabled_reason ?? '', /患者标识/);
});

/* ------------------------------------------------------------------ */
/* 三、拒判展示                                                          */
/* ------------------------------------------------------------------ */

test('拒判展示：每条红底卡片带规则号、缺什么、依据原文与怎么补', () => {
  // 未绑定序列的条目 → R1 拒判。
  const unbound = entryOf({ granularity: 'unbound', series_instance_uid: '', sop_instance_uid: '' });
  const payload = buildConfirmPanel(panelInputOf({ entries: [unbound] }));

  assert.equal(payload.can_confirm, false, '有拒判就不许确认');
  assert.equal(payload.rejections.length, 1);
  const card = payload.rejections[0];
  assert.equal(card.rule_id, 'R1');
  assert.equal(card.blocking, true);
  assert.ok(card.detail.length > 0, '必须写清缺什么');
  assert.ok(card.missing_fields.length > 0, '必须逐个字段名点名');
  assert.ok(card.basis_pointers.length > 0, '必须给出依据指针');
  assert.match(card.basis_pointers.join('；'), /国卫医发〔2018〕8号/);
  assert.ok(card.clause_text.length > 0, '必须给出条款原文');
  assert.ok(card.how_to_fix.length > 0, '必须给出怎么补');
  assert.match(payload.confirm_disabled_reason ?? '', /R1/);
});

test('非术者确认走条款层也是拒判：R3 落到红底卡片上', () => {
  const payload = buildConfirmPanel(panelInputOf({ actor_code: 'D0099' }));
  const r3 = payload.rejections.find((card) => card.rule_id === 'R3');
  assert.ok(r3, 'R3 必须以拒判卡出现');
  assert.match(r3.detail, /不是同一人|不是本台次术者/);
  assert.equal(payload.can_confirm, false);
});

/* ------------------------------------------------------------------ */
/* 四、提示不阻断                                                        */
/* ------------------------------------------------------------------ */

test('提示展示：黄底卡片在场时确认照做（提示不阻断）', () => {
  const payload = buildConfirmPanel(panelInputOf());
  assert.equal(payload.prompts.length, 1, 'R6 缺签名字段位应给一条黄底提示');
  const prompt = payload.prompts[0];
  assert.equal(prompt.rule_id, 'R6');
  assert.equal(prompt.blocking, false, '提示不阻断');
  assert.ok(prompt.clause_text.length > 0, '提示要带条款原文');
  assert.ok(prompt.how_to_fix.length > 0, '提示要给建议动作');
  assert.equal(payload.can_confirm, true, '有提示也要能确认');
  assert.equal(payload.rejections.length, 0);
});

/* ------------------------------------------------------------------ */
/* 五、写回三态                                                          */
/* ------------------------------------------------------------------ */

test('写回三态：写回中 / 已写回 / 写回失败，都由事实驱动', () => {
  const writing = resolveWritebackPhase({ plan_status: 'pending_confirm', queue_state: 'pending' });
  assert.equal(writing.phase, 'writing');
  assert.equal(writing.label, '写回中');

  const written = resolveWritebackPhase({ plan_status: 'written_back', queue_state: 'succeeded' });
  assert.equal(written.phase, 'written_back');
  assert.equal(written.label, '已写回');

  const failed = resolveWritebackPhase({ plan_status: 'write_failed', queue_state: 'dead' });
  assert.equal(failed.phase, 'write_failed');
  assert.equal(failed.label, '写回失败');
  assert.equal(failed.retry_available, true, '写回失败要给重试入口');

  const idle = resolveWritebackPhase({ plan_status: 'draft', queue_state: null });
  assert.equal(idle.phase, 'idle');
});

test('写回失败态：错误码与重试入口都摆在载荷上', () => {
  const payload = buildConfirmPanel(
    panelInputOf({ plan_status: 'write_failed', queue_state: 'dead', error_code: 'OR_SCHEDULING_503' }),
  );
  assert.equal(payload.writeback.phase, 'write_failed');
  assert.equal(payload.writeback.error_code, 'OR_SCHEDULING_503');
  assert.equal(payload.writeback.retry_available, true);
  assert.match(payload.writeback.detail, /条目一条未丢/);
});

test('已写回只认真实回执：回执码写进载荷，没回执不编', () => {
  const withReceipt = buildConfirmPanel(
    panelInputOf({ plan_status: 'written_back', queue_state: 'succeeded', receipt_code: 'RC-20261124-0007' }),
  );
  assert.equal(withReceipt.writeback.receipt_code, 'RC-20261124-0007');
  assert.match(withReceipt.writeback.detail, /RC-20261124-0007/);

  const withoutReceipt = buildConfirmPanel(
    panelInputOf({ plan_status: 'written_back', queue_state: 'succeeded' }),
  );
  assert.equal(withoutReceipt.writeback.receipt_code, null);
});

/* ------------------------------------------------------------------ */
/* 六、条目与序列清单                                                    */
/* ------------------------------------------------------------------ */

test('绑定序列清单：按序列归并，修改次数与粒度分布都算清', () => {
  const entries = [
    entryOf(),
    entryOf({
      measurement_id: 'M002',
      granularity: 'series',
      frame_number: null,
      revision: 3,
      series_instance_uid: SERIES_B,
      sop_instance_uid: `${SERIES_B}.3`,
    }),
    entryOf({
      measurement_id: 'M003',
      granularity: 'unbound',
      series_instance_uid: '',
      sop_instance_uid: '',
    }),
  ];
  const grouped = groupBoundSeries(entries);
  assert.equal(grouped.length, 3);
  assert.equal(grouped[0]?.series_instance_uid, SERIES_A);
  assert.equal(grouped[0]?.entry_count, 1);
  assert.equal(grouped[0]?.granularity_counts.instance, 1);
  assert.equal(grouped[1]?.edit_count, 2, 'revision 3 = 改过 2 次');
  assert.equal(grouped[2]?.series_instance_uid, '', '未绑定的排在最后');
  assert.match(grouped[2]?.label ?? '', /未绑定序列/);

  const payload = buildConfirmPanel(panelInputOf({ entries }));
  assert.equal(payload.entry_count, 3, '条目一条不能少');
  assert.equal(payload.edit_count, 2);
});

test('面板不静默丢条目：条目数与来源条数一致', () => {
  const entries = [entryOf(), entryOf({ measurement_id: 'M002' }), entryOf({ measurement_id: 'M003' })];
  const payload = buildConfirmPanel(panelInputOf({ entries }));
  assert.equal(payload.entry_count, entries.length);
});
