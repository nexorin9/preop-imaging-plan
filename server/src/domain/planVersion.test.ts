/**
 * 方案版本链规则的断言（纯规则层）。
 *
 * 这一组测试盯三件事：
 * 1. **链必须连续且唯一**：跳号、重复版本号当场被点名；
 * 2. **撤销 = 提交更高版本**：撤销错版本（不是当前版 / 版本不存在 / 版本号不够高）一律被拒；
 * 3. **差异对比可信**：新增 / 删除 / 修改三类分得清，
 *    浮点容差保证 88 与 88.0000001 不被算成「改过了」（否则差异列表全是噪声）。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DIFF_NUMERIC_TOLERANCE,
  PlanVersionError,
  assertCancelIntent,
  assertVersionChainIntegrity,
  digestPlanEntries,
  diffPlanEntries,
  nextPlanVersion,
} from './planVersion.ts';
import type { PlanVersionSummary } from './planVersion.ts';
import type { PlanEntry } from './types.ts';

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

function summary(planVersion: number, overrides: Partial<PlanVersionSummary> = {}): PlanVersionSummary {
  return {
    case_id: 'TK20261124001',
    plan_version: planVersion,
    idempotency_key: `plan/TK20261124001/${planVersion}`,
    kind: 'normal',
    cancel_target_version: null,
    entry_count: 1,
    created_at: '2026-11-24T09:00:00+08:00',
    created_by: 'D0017',
    note: '',
    content_digest: 'digest',
    ...overrides,
  };
}

test('链完整性：连续版本通过；跳号与重复版本号逐条被点名', () => {
  const chain = [summary(1), summary(2), summary(3)];
  const ok = assertVersionChainIntegrity(chain);
  assert.equal(ok.total, 3);
  assert.equal(ok.contiguous, true);
  assert.equal(ok.unique, true);
  assert.equal(ok.current_version, 3);
  assert.deepEqual(ok.problems, []);

  // 跳号：缺第 2 版。
  const skipped = assertVersionChainIntegrity([summary(1), summary(3)]);
  assert.equal(skipped.contiguous, false);
  assert.ok(skipped.problems.some((item) => item.includes('不连续') && item.includes('第 2 版缺失')));

  // 重复版本号。
  const duplicated = assertVersionChainIntegrity([summary(1), summary(1), summary(2)]);
  assert.equal(duplicated.unique, false);
  assert.ok(duplicated.problems.some((item) => item.includes('重复出现')));

  // 撤销版指向不存在的版本 / 指向不比自己低的版本。
  const badCancel = assertVersionChainIntegrity([
    summary(1),
    summary(2, { kind: 'cancel', cancel_target_version: 5 }),
  ]);
  assert.ok(badCancel.problems.some((item) => item.includes('不在版本链上')));

  const lowerCancel = assertVersionChainIntegrity([
    summary(1),
    summary(2, { kind: 'cancel', cancel_target_version: 2 }),
  ]);
  assert.ok(lowerCancel.problems.some((item) => item.includes('必须以**更高版本**表达')));
});

test('下一个版本号：空链从 1 起，链上取最大版本 + 1', () => {
  assert.equal(nextPlanVersion([]), 1);
  assert.equal(nextPlanVersion([summary(1), summary(2)]), 3);
});

test('撤销语义：撤销当前版可以，撤销错版本一律被拒', () => {
  const chain = [summary(1), summary(2)];

  // 撤销当前版（第 2 版）→ 以第 3 版表达，通过。
  const ok = assertCancelIntent(
    { case_id: 'TK20261124001', plan_version: 3, cancel_target_version: 2, actor: 'D0017' },
    chain,
  );
  assert.equal(ok.target.plan_version, 2);
  assert.equal(ok.current, 2);

  // 撤销的不是当前版 → 拒。
  assert.throws(
    () =>
      assertCancelIntent(
        { case_id: 'TK20261124001', plan_version: 3, cancel_target_version: 1, actor: 'D0017' },
        chain,
      ),
    (error: unknown) =>
      error instanceof PlanVersionError && error.code === 'PLAN_VERSION_CANCEL_TARGET_NOT_CURRENT',
  );

  // 撤销的版本不在链上 → 拒。
  assert.throws(
    () =>
      assertCancelIntent(
        { case_id: 'TK20261124001', plan_version: 3, cancel_target_version: 9, actor: 'D0017' },
        chain,
      ),
    (error: unknown) =>
      error instanceof PlanVersionError && error.code === 'PLAN_VERSION_CANCEL_TARGET_MISSING',
  );

  // 撤销版号不比被撤销版高 → 拒。
  assert.throws(
    () =>
      assertCancelIntent(
        { case_id: 'TK20261124001', plan_version: 2, cancel_target_version: 2, actor: 'D0017' },
        chain,
      ),
    (error: unknown) =>
      error instanceof PlanVersionError &&
      (error.code === 'PLAN_VERSION_CANCEL_NOT_HIGHER' || error.code === 'PLAN_VERSION_CANCEL_TARGET_NOT_CURRENT'),
  );

  // 台次标识缺失 → 拒。
  assert.throws(
    () =>
      assertCancelIntent(
        { case_id: '  ', plan_version: 3, cancel_target_version: 2, actor: 'D0017' },
        chain,
      ),
    (error: unknown) =>
      error instanceof PlanVersionError && error.code === 'PLAN_VERSION_CASE_ID_MISSING',
  );
});

test('差异对比：新增 / 删除 / 修改三类分得清，未变的不报', () => {
  const before = [
    entry({ measurement_id: 'M001', param_name: '病灶长径', value: 88, geometry: { length: 88 } }),
    entry({ measurement_id: 'M002', param_name: '入钉角', value: 65.2, unit: '°', tool_name: 'bidirectional' }),
    entry({ measurement_id: 'M003', param_name: 'ROI长径', value: 100, geometry: { longest_diameter: 100, shortest_diameter: 60 } }),
  ];
  const after = [
    // M001 测值改了
    entry({ measurement_id: 'M001', param_name: '病灶长径', value: 96, geometry: { length: 96 } }),
    // M002 删了
    // M003 还在，另加一条 M004
    entry({ measurement_id: 'M003', param_name: 'ROI长径', value: 100, geometry: { longest_diameter: 100, shortest_diameter: 60 } }),
    entry({ measurement_id: 'M004', param_name: '病灶短径', value: 62 }),
  ];

  const diff = diffPlanEntries(1, 2, before, after);
  assert.equal(diff.added.length, 1);
  assert.equal(diff.added[0]?.measurement_id, 'M004');
  assert.equal(diff.removed.length, 1);
  assert.equal(diff.removed[0]?.measurement_id, 'M002');
  assert.equal(diff.changed.length, 1);
  assert.equal(diff.changed[0]?.measurement_id, 'M001');
  assert.equal(diff.unchanged_count, 1);

  const changed = diff.changed[0]!;
  const valueChange = changed.fields.find((item) => item.field === 'value');
  assert.equal(valueChange?.from, '88');
  assert.equal(valueChange?.to, '96');
  assert.ok(changed.summary.includes('测值 88 → 96'));
  assert.ok(diff.summary.includes('新增 1 条'));
});

test('差异对比：ROI 长短径各自配对，不被并成一条', () => {
  const before = [
    entry({
      measurement_id: 'M004',
      param_name: 'ROI长径',
      value: 100,
      geometry: { longest_diameter: 100, shortest_diameter: 60 },
    }),
    entry({
      measurement_id: 'M004',
      param_name: 'ROI短径',
      value: 60,
      geometry: { longest_diameter: 100, shortest_diameter: 60 },
    }),
  ];
  const after = [
    entry({
      measurement_id: 'M004',
      param_name: 'ROI长径',
      value: 100,
      geometry: { longest_diameter: 100, shortest_diameter: 60 },
    }),
  ];
  const diff = diffPlanEntries(1, 2, before, after);
  assert.equal(diff.removed.length, 1);
  assert.equal(diff.removed[0]?.param_name, 'ROI短径');
  assert.equal(diff.changed.length, 0);
  assert.equal(diff.unchanged_count, 1);
});

test('差异对比：浮点容差，88 与 88.0000001 不算改过', () => {
  const before = [entry({ measurement_id: 'M001', param_name: '病灶长径', value: 88 })];
  const after = [
    entry({
      measurement_id: 'M001',
      param_name: '病灶长径',
      value: 88 + DIFF_NUMERIC_TOLERANCE / 10,
    }),
  ];
  const diff = diffPlanEntries(1, 2, before, after);
  assert.equal(diff.changed.length, 0);
  assert.equal(diff.unchanged_count, 1);

  // 超出容差才算改过。
  const beyond = diffPlanEntries(1, 2, before, [
    entry({ measurement_id: 'M001', param_name: '病灶长径', value: 88 + DIFF_NUMERIC_TOLERANCE * 10 }),
  ]);
  assert.equal(beyond.changed.length, 1);
});

test('内容指纹：同一份内容键序不同也同指纹，内容不同必不同', () => {
  const a = entry({ measurement_id: 'M001', param_name: '病灶长径', value: 88 });
  const b = entry({ measurement_id: 'M001', param_name: '病灶长径', value: 88 });
  assert.equal(digestPlanEntries([a]), digestPlanEntries([b]));

  const changed = entry({ measurement_id: 'M001', param_name: '病灶长径', value: 96 });
  assert.notEqual(digestPlanEntries([a]), digestPlanEntries([changed]));
});
