/**
 * 提交一版方案的业务流断言（版本链 + 方案状态机一起跑）。
 *
 * 这一组测试盯两件事：
 * 1. **每一版都有自己独立的状态**：提交第 1 版后状态行落在「草稿」，
 *    提交撤销版后状态行落在「已作废」——版本链与状态机不打架。
 * 2. **撤销走状态机**：`plan_state_history` 里留下「谁在何时把第几版撤销了」这一行审计，
 *    不是直接往库里写个 cancelled 状态了事。
 *
 * 两个 store 必须落在**同一个库文件**里（`store/db.ts` 的路径解析是唯一真源），
 * 所以这里用临时文件而不是内存库——`:memory:` 每个连接一份库，两个 store 会对不上。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { PlanEntry } from '../domain/types.ts';
import { PlanStateStore } from './planStates.ts';
import { submitPlanVersion } from './planVersionFlow.ts';
import { PlanVersionStore } from './planVersions.ts';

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

function newStores(): { versionStore: PlanVersionStore; stateStore: PlanStateStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'preop-plan-version-'));
  const path = join(dir, 'plan-version.db');
  return {
    versionStore: new PlanVersionStore({ path, now: () => '2026-11-24T09:00:00+08:00' }),
    stateStore: new PlanStateStore({ path, now: () => '2026-11-24T09:00:00+08:00' }),
    dir,
  };
}

test('提交普通版：版本行、条目、指针与状态行一起落；状态留在「草稿」', () => {
  const { versionStore, stateStore, dir } = newStores();
  try {
    const outcome = submitPlanVersion(versionStore, stateStore, {
      case_id: CASE_ID,
      entries: [entry({ measurement_id: 'M001', param_name: '病灶长径', value: 88 })],
      actor: 'D0017',
      at: '2026-11-24T09:00:00+08:00',
    });

    assert.equal(outcome.duplicate, false);
    assert.equal(outcome.record.plan_version, 1);
    assert.equal(outcome.status, 'draft');
    assert.equal(outcome.status_label, '草稿');
    assert.equal(outcome.current_version, 1);
    assert.equal(outcome.state_advanced, false);

    // 状态机那边也登记了这一版（每一版都有自己独立的状态）。
    assert.equal(stateStore.getPlanState(CASE_ID, 1)?.status, 'draft');
    // 登记不是推进：状态历史此时还没有行。
    assert.equal(stateStore.countHistory(CASE_ID), 0);
    assert.equal(versionStore.listEntries(CASE_ID, 1).length, 1);
  } finally {
    versionStore.close();
    stateStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('提交撤销版：状态推进到「已作废」，审计行留下谁撤的；旧版保留可回查', () => {
  const { versionStore, stateStore, dir } = newStores();
  try {
    submitPlanVersion(versionStore, stateStore, {
      case_id: CASE_ID,
      entries: [entry({ measurement_id: 'M001', param_name: '病灶长径', value: 88 })],
      actor: 'D0017',
      at: '2026-11-24T09:00:00+08:00',
    });

    const cancel = submitPlanVersion(versionStore, stateStore, {
      case_id: CASE_ID,
      entries: [],
      kind: 'cancel',
      cancel_target_version: 1,
      actor: 'D0031',
      note: '术前发现方案不合适，撤销本版',
      at: '2026-11-24T09:30:00+08:00',
    });

    assert.equal(cancel.record.plan_version, 2);
    assert.equal(cancel.record.kind, 'cancel');
    assert.equal(cancel.record.cancel_target_version, 1);
    assert.equal(cancel.status, 'cancelled');
    assert.equal(cancel.status_label, '已作废');
    assert.equal(cancel.state_advanced, true);

    // 审计行：走的是状态机的合法迁移（draft → cancelled），留痕完整。
    const history = stateStore.listPlanStateHistory({ case_id: CASE_ID, plan_version: 2 });
    assert.equal(history.length, 1);
    assert.equal(history[0]?.from_status, 'draft');
    assert.equal(history[0]?.to_status, 'cancelled');
    assert.equal(history[0]?.trigger, 'plan_cancelled');
    assert.equal(history[0]?.actor, 'D0031');
    assert.equal(history[0]?.idempotency_key, 'plan/TK20261124001/2');

    // 旧版本一行都没物理删除：条目、状态、版本行都还在。
    assert.equal(versionStore.getVersion(CASE_ID, 1)?.kind, 'normal');
    assert.equal(versionStore.listEntries(CASE_ID, 1).length, 1);
    assert.equal(versionStore.listEntries(CASE_ID, 1)[0]?.value, 88);
    assert.equal(stateStore.getPlanState(CASE_ID, 1)?.status, 'draft');
  } finally {
    versionStore.close();
    stateStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('重复提交同一版：不新建第二份，也不重复推进状态', () => {
  const { versionStore, stateStore, dir } = newStores();
  try {
    const first = submitPlanVersion(versionStore, stateStore, {
      case_id: CASE_ID,
      entries: [entry({ measurement_id: 'M001', param_name: '病灶长径', value: 88 })],
      actor: 'D0017',
      at: '2026-11-24T09:00:00+08:00',
    });
    assert.equal(first.duplicate, false);

    const again = submitPlanVersion(versionStore, stateStore, {
      case_id: CASE_ID,
      entries: [entry({ measurement_id: 'M001', param_name: '病灶长径', value: 88 })],
      actor: 'D0017',
      at: '2026-11-24T09:05:00+08:00',
    });
    assert.equal(again.duplicate, true);
    assert.equal(again.record.content_digest, first.record.content_digest);
    assert.equal(again.state_advanced, false);
    assert.equal(versionStore.countVersions(CASE_ID), 1);
    assert.equal(versionStore.countEntries(CASE_ID), 1);
    assert.equal(stateStore.countHistory(CASE_ID), 0);
  } finally {
    versionStore.close();
    stateStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
