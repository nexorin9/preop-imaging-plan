/**
 * 方案版本链 store 的断言（落库口径 + 链完整性 + 撤销语义）。
 *
 * 这一组测试盯四件事：
 * 1. **版本号连续递增**：第 1、2、3 版依次提交，链完整、指针指到最新一版；
 * 2. **跳号当场拒**：链上只有第 1 版时提交第 3 版被拒，且库一行不动
 *    （版本表、条目表、指针表都不许留下半截记录）；
 * 3. **撤销保留旧版**：撤销靠提交更高版本表达，旧版本的条目一行都不物理删除；
 * 4. **重复提交不产生第二份**：同内容重投返回首次那一版，内容不同则拒。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PlanVersionError } from '../domain/planVersion.ts';
import type { PlanEntry } from '../domain/types.ts';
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

function newStore(): PlanVersionStore {
  return new PlanVersionStore({ now: () => '2026-11-24T09:00:00+08:00' });
}

test('连续版本三条：链完整、指针指到最新一版、每版条目各自独立存', () => {
  const store = newStore();
  try {
    const first = store.submitVersion({
      case_id: CASE_ID,
      plan_version: 1,
      entries: [entry({ measurement_id: 'M001', param_name: '病灶长径', value: 88 })],
      actor: 'D0017',
      at: '2026-11-24T09:00:00+08:00',
    });
    assert.equal(first.duplicate, false);
    assert.equal(first.record.idempotency_key, 'plan/TK20261124001/1');
    assert.equal(first.record.entry_count, 1);

    store.submitVersion({
      case_id: CASE_ID,
      plan_version: 2,
      entries: [
        entry({ measurement_id: 'M001', param_name: '病灶长径', value: 96 }),
        entry({ measurement_id: 'M002', param_name: '入钉角', value: 65.2, unit: '°' }),
      ],
      actor: 'D0017',
      note: '术前讨论后补了入钉角',
      at: '2026-11-24T10:00:00+08:00',
    });

    const third = store.submitVersion({
      case_id: CASE_ID,
      plan_version: 3,
      entries: [entry({ measurement_id: 'M001', param_name: '病灶长径', value: 96 })],
      actor: 'D0017',
      at: '2026-11-24T11:00:00+08:00',
    });
    assert.equal(third.record.plan_version, 3);

    const chain = store.listVersions(CASE_ID);
    assert.deepEqual(chain.map((item) => item.plan_version), [1, 2, 3]);
    assert.equal(store.getCurrentVersion(CASE_ID), 3);
    assert.equal(store.countVersions(CASE_ID), 3);
    assert.equal(store.countEntries(CASE_ID), 4);

    // 每版条目各自独立存：第 1 版仍是 88 mm，第 2 版是 96 mm + 入钉角。
    const v1 = store.listEntries(CASE_ID, 1);
    const v2 = store.listEntries(CASE_ID, 2);
    const v3 = store.listEntries(CASE_ID, 3);
    assert.equal(v1.length, 1);
    assert.equal(v1[0]?.value, 88);
    assert.equal(v2.length, 2);
    assert.equal(v2[0]?.value, 96);
    assert.equal(v3.length, 1);
    assert.equal(v3[0]?.value, 96);

    // 链完整性：连续、唯一、撤销指向合法。
    const integrity = store.chainIntegrity(CASE_ID);
    assert.equal(integrity.total, 3);
    assert.equal(integrity.contiguous, true);
    assert.equal(integrity.unique, true);
    assert.equal(integrity.current_version, 3);
    assert.deepEqual(integrity.problems, []);

    // 第 2 版的备注（为什么改）留在版本行上。
    assert.equal(chain[1]?.note, '术前讨论后补了入钉角');
  } finally {
    store.close();
  }
});

test('跳号提交当场拒：库里的版本、条目与指针一行都不动', () => {
  const store = newStore();
  try {
    store.submitVersion({
      case_id: CASE_ID,
      plan_version: 1,
      entries: [entry({ measurement_id: 'M001', param_name: '病灶长径' })],
      actor: 'D0017',
    });

    const before = store.listVersions(CASE_ID);
    const entriesBefore = store.countEntries(CASE_ID);
    const pointerBefore = store.getCurrentVersion(CASE_ID);

    assert.throws(
      () =>
        store.submitVersion({
          case_id: CASE_ID,
          plan_version: 3,
          entries: [entry({ measurement_id: 'M001', param_name: '病灶长径' })],
          actor: 'D0017',
        }),
      (error: unknown) => error instanceof PlanVersionError && error.code === 'PLAN_VERSION_NOT_CONTIGUOUS',
    );

    assert.deepEqual(store.listVersions(CASE_ID), before);
    assert.equal(store.countVersions(CASE_ID), 1);
    assert.equal(store.countEntries(CASE_ID), entriesBefore);
    assert.equal(store.getCurrentVersion(CASE_ID), pointerBefore);
  } finally {
    store.close();
  }
});

test('撤销保留旧版：以更高版本表达撤销，旧版条目一行都不物理删除', () => {
  const store = newStore();
  try {
    store.submitVersion({
      case_id: CASE_ID,
      plan_version: 1,
      entries: [entry({ measurement_id: 'M001', param_name: '病灶长径', value: 88 })],
      actor: 'D0017',
      at: '2026-11-24T09:00:00+08:00',
    });

    const cancel = store.submitVersion({
      case_id: CASE_ID,
      plan_version: 2,
      entries: [],
      kind: 'cancel',
      cancel_target_version: 1,
      actor: 'D0017',
      note: '术前发现方案不合适，撤销本版',
      at: '2026-11-24T09:30:00+08:00',
    });
    assert.equal(cancel.record.kind, 'cancel');
    assert.equal(cancel.record.cancel_target_version, 1);
    assert.equal(cancel.record.entry_count, 0);

    // 旧版本仍在：条目、版本行都查得到，没有被物理删除。
    const old = store.getVersion(CASE_ID, 1);
    assert.ok(old);
    assert.equal(old?.kind, 'normal');
    assert.equal(store.listEntries(CASE_ID, 1).length, 1);
    assert.equal(store.listEntries(CASE_ID, 1)[0]?.value, 88);
    assert.equal(store.countVersions(CASE_ID), 2);
    assert.equal(store.getCurrentVersion(CASE_ID), 2);

    // 链完整性：撤销指向存在、且以更高版本表达。
    const integrity = store.chainIntegrity(CASE_ID);
    assert.equal(integrity.contiguous, true);
    assert.deepEqual(integrity.problems, []);
  } finally {
    store.close();
  }
});

test('撤销错版本一律被拒：不是当前版 / 版本不存在 / 撤销版带条目', () => {
  const store = newStore();
  try {
    store.submitVersion({
      case_id: CASE_ID,
      plan_version: 1,
      entries: [entry({ measurement_id: 'M001', param_name: '病灶长径' })],
      actor: 'D0017',
    });
    store.submitVersion({
      case_id: CASE_ID,
      plan_version: 2,
      entries: [entry({ measurement_id: 'M001', param_name: '病灶长径', value: 96 })],
      actor: 'D0017',
    });

    // 撤销的不是当前版（第 1 版）→ 拒。
    assert.throws(
      () =>
        store.submitVersion({
          case_id: CASE_ID,
          plan_version: 3,
          entries: [],
          kind: 'cancel',
          cancel_target_version: 1,
          actor: 'D0017',
        }),
      (error: unknown) =>
        error instanceof PlanVersionError && error.code === 'PLAN_VERSION_CANCEL_TARGET_NOT_CURRENT',
    );

    // 撤销的版本不在链上 → 拒。
    assert.throws(
      () =>
        store.submitVersion({
          case_id: CASE_ID,
          plan_version: 3,
          entries: [],
          kind: 'cancel',
          cancel_target_version: 9,
          actor: 'D0017',
        }),
      (error: unknown) =>
        error instanceof PlanVersionError && error.code === 'PLAN_VERSION_CANCEL_TARGET_MISSING',
    );

    // 撤销版带条目 → 拒（撤销是标记，不是又一份方案）。
    assert.throws(
      () =>
        store.submitVersion({
          case_id: CASE_ID,
          plan_version: 3,
          entries: [entry({ measurement_id: 'M001', param_name: '病灶长径' })],
          kind: 'cancel',
          cancel_target_version: 2,
          actor: 'D0017',
        }),
      (error: unknown) =>
        error instanceof PlanVersionError && error.code === 'PLAN_VERSION_CANCEL_ENTRIES_PRESENT',
    );

    // 三次被拒后，库里仍然只有两版，指针没动。
    assert.equal(store.countVersions(CASE_ID), 2);
    assert.equal(store.getCurrentVersion(CASE_ID), 2);
  } finally {
    store.close();
  }
});

test('重复提交不产生第二份：同内容返回首次那一版，内容不同则拒', () => {
  const store = newStore();
  try {
    const first = store.submitVersion({
      case_id: CASE_ID,
      plan_version: 1,
      entries: [entry({ measurement_id: 'M001', param_name: '病灶长径', value: 88 })],
      actor: 'D0017',
    });
    assert.equal(first.duplicate, false);

    // 同版本号 + 同内容 → 不新建，返回首次那一版。
    const again = store.submitVersion({
      case_id: CASE_ID,
      plan_version: 1,
      entries: [entry({ measurement_id: 'M001', param_name: '病灶长径', value: 88 })],
      actor: 'D0017',
    });
    assert.equal(again.duplicate, true);
    assert.equal(again.record.content_digest, first.record.content_digest);
    assert.equal(store.countVersions(CASE_ID), 1);
    assert.equal(store.countEntries(CASE_ID), 1);

    // 同版本号 + 不同内容 → 拒（历史版本不许被顶掉）。
    assert.throws(
      () =>
        store.submitVersion({
          case_id: CASE_ID,
          plan_version: 1,
          entries: [entry({ measurement_id: 'M001', param_name: '病灶长径', value: 96 })],
          actor: 'D0017',
        }),
      (error: unknown) => error instanceof PlanVersionError && error.code === 'PLAN_VERSION_CONFLICT',
    );
    assert.equal(store.listEntries(CASE_ID, 1)[0]?.value, 88);
  } finally {
    store.close();
  }
});

test('版本差异对比：两版条目逐条列出新增 / 删除 / 修改', () => {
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
      entries: [
        entry({ measurement_id: 'M001', param_name: '病灶长径', value: 96 }),
        entry({ measurement_id: 'M003', param_name: '病灶短径', value: 62 }),
      ],
      actor: 'D0017',
    });

    const diff = store.diffVersions(CASE_ID, 1, 2);
    assert.equal(diff.from_version, 1);
    assert.equal(diff.to_version, 2);
    assert.equal(diff.added.length, 1);
    assert.equal(diff.added[0]?.measurement_id, 'M003');
    assert.equal(diff.removed.length, 1);
    assert.equal(diff.removed[0]?.measurement_id, 'M002');
    assert.equal(diff.changed.length, 1);
    assert.equal(diff.changed[0]?.measurement_id, 'M001');
    assert.equal(diff.unchanged_count, 0);
    assert.ok(diff.summary.includes('新增 1 条'));

    // 对比不存在的版本 → 可读错误码，不是 500。
    assert.throws(
      () => store.diffVersions(CASE_ID, 1, 9),
      (error: unknown) => error instanceof PlanVersionError && error.code === 'PLAN_VERSION_NOT_FOUND',
    );
  } finally {
    store.close();
  }
});

test('台次标识 / 版本号 / 提交人缺失当场报错', () => {
  const store = newStore();
  try {
    assert.throws(
      () =>
        store.submitVersion({
          case_id: '  ',
          plan_version: 1,
          entries: [],
          actor: 'D0017',
        }),
      (error: unknown) =>
        error instanceof PlanVersionError && error.code === 'PLAN_VERSION_CASE_ID_MISSING',
    );
    assert.throws(
      () =>
        store.submitVersion({
          case_id: CASE_ID,
          plan_version: 0,
          entries: [],
          actor: 'D0017',
        }),
      (error: unknown) => error instanceof PlanVersionError && error.code === 'PLAN_VERSION_INVALID',
    );
    assert.throws(
      () =>
        store.submitVersion({
          case_id: CASE_ID,
          plan_version: 1,
          entries: [],
          actor: ' ',
        }),
      (error: unknown) =>
        error instanceof PlanVersionError && error.code === 'PLAN_VERSION_ACTOR_MISSING',
    );
    assert.equal(store.countVersions(CASE_ID), 0);
  } finally {
    store.close();
  }
});
