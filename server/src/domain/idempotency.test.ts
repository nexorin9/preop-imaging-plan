/**
 * 幂等键口径的单元测试（纯规则，不碰数据库）。
 *
 * 这一组测试盯四件事：
 * 1. 键的形态固定为 `plan/{台次号}/{正整数版本号}`，解析能还原台次与版本；
 * 2. **键不接受请求体自由指定**：带错键当场拒（对不上 / 形态不合两种错法）；
 * 3. 台次号缺失、版本号非法当场拒，不拼出一个废键；
 * 4. 内容指纹与版本链用的是同一套算法（同一份内容两次算出来必须一样）。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  PLAN_IDEMPOTENCY_KEY_PATTERN,
  PlanIdempotencyError,
  assertIdempotencyKeyMatches,
  buildPlanIdempotencyKey,
  describeIdempotencyKey,
  digestPlanSubmission,
  parsePlanIdempotencyKey,
} from './idempotency.ts';
import { buildVersionIdempotencyKey, digestPlanEntries } from './planVersion.ts';
import type { PlanEntry } from './types.ts';

const CASE_ID = 'TK20261124001';

function entry(overrides: Partial<PlanEntry> = {}): PlanEntry {
  return {
    param_name: '病灶长径',
    value: 88,
    unit: 'mm',
    tool_name: 'length',
    study_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750000001',
    series_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750010001',
    sop_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750010001.12',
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

test('键的形态固定为 plan/{台次号}/{正整数版本号}，解析能还原台次与版本', () => {
  assert.equal(buildPlanIdempotencyKey(CASE_ID, 3), 'plan/TK20261124001/3');
  assert.equal(buildPlanIdempotencyKey(`  ${CASE_ID}  `, 1), 'plan/TK20261124001/1');
  assert.ok(PLAN_IDEMPOTENCY_KEY_PATTERN.test('plan/TK20261124001/1'));
  assert.ok(!PLAN_IDEMPOTENCY_KEY_PATTERN.test('plan/TK20261124001/0'));
  assert.ok(!PLAN_IDEMPOTENCY_KEY_PATTERN.test('plan/TK20261124001/-1'));
  assert.ok(!PLAN_IDEMPOTENCY_KEY_PATTERN.test('plan//1'));
  assert.ok(!PLAN_IDEMPOTENCY_KEY_PATTERN.test('planx/TK20261124001/1'));
  assert.ok(!PLAN_IDEMPOTENCY_KEY_PATTERN.test('plan/TK20261124001/1/x'));
});

test('键口径只有一处真源：版本链与状态机拼出来的键与这里一致', () => {
  assert.equal(buildVersionIdempotencyKey(CASE_ID, 2), buildPlanIdempotencyKey(CASE_ID, 2));
});

test('解析：合规键还原台次与版本，不合规键返回 null（不做尽力解析）', () => {
  assert.deepEqual(parsePlanIdempotencyKey('plan/TK20261124001/7'), {
    case_id: 'TK20261124001',
    plan_version: 7,
  });
  assert.equal(parsePlanIdempotencyKey('plan/TK20261124001/x'), null);
  assert.equal(parsePlanIdempotencyKey('plan/TK20261124001/0'), null);
  assert.equal(parsePlanIdempotencyKey('随手写的键'), null);
  assert.equal(parsePlanIdempotencyKey(''), null);
});

test('键不接受请求体自由指定：带错键当场拒（对不上 → MISMATCH，形态不合 → INVALID）', () => {
  assert.throws(
    () =>
      assertIdempotencyKeyMatches({
        case_id: CASE_ID,
        plan_version: 2,
        provided_key: 'plan/TK20261124001/3',
      }),
    (error: unknown) =>
      error instanceof PlanIdempotencyError && error.code === 'PLAN_IDEMPOTENCY_KEY_MISMATCH',
  );
  // 别的台次的键：同样拒（防串台）。
  assert.throws(
    () =>
      assertIdempotencyKeyMatches({
        case_id: CASE_ID,
        plan_version: 2,
        provided_key: 'plan/TK20261124002/2',
      }),
    (error: unknown) =>
      error instanceof PlanIdempotencyError && error.code === 'PLAN_IDEMPOTENCY_KEY_MISMATCH',
  );
  // 形态就不合：拒。
  assert.throws(
    () =>
      assertIdempotencyKeyMatches({
        case_id: CASE_ID,
        plan_version: 2,
        provided_key: '随手写的键',
      }),
    (error: unknown) =>
      error instanceof PlanIdempotencyError && error.code === 'PLAN_IDEMPOTENCY_KEY_INVALID',
  );
  // 不带键：按派生键放行（键由服务端算）。
  assert.equal(
    assertIdempotencyKeyMatches({ case_id: CASE_ID, plan_version: 2 }),
    'plan/TK20261124001/2',
  );
  // 带对了：放行。
  assert.equal(
    assertIdempotencyKeyMatches({
      case_id: CASE_ID,
      plan_version: 2,
      provided_key: 'plan/TK20261124001/2',
    }),
    'plan/TK20261124001/2',
  );
});

test('台次号缺失 / 版本号非法当场拒，不拼出一个废键', () => {
  assert.throws(
    () => buildPlanIdempotencyKey('   ', 1),
    (error: unknown) =>
      error instanceof PlanIdempotencyError && error.code === 'PLAN_IDEMPOTENCY_CASE_ID_MISSING',
  );
  assert.throws(
    () => buildPlanIdempotencyKey(CASE_ID, 0),
    (error: unknown) =>
      error instanceof PlanIdempotencyError && error.code === 'PLAN_IDEMPOTENCY_VERSION_INVALID',
  );
  assert.throws(
    () => buildPlanIdempotencyKey(CASE_ID, 1.5),
    (error: unknown) =>
      error instanceof PlanIdempotencyError && error.code === 'PLAN_IDEMPOTENCY_VERSION_INVALID',
  );
});

test('键的中文说明写清是哪个台次的哪一版', () => {
  assert.ok(describeIdempotencyKey('plan/TK20261124001/7').includes('台次 TK20261124001 第 7 版'));
  assert.ok(describeIdempotencyKey('随手写的键').includes('无法解析'));
});

test('内容指纹与版本链同源：同一份内容两次算出来必须一样，键序不同也算一样', () => {
  const a = entry();
  const b = entry();
  assert.equal(digestPlanEntries([a]), digestPlanEntries([b]));
  assert.equal(digestPlanSubmission([a]), digestPlanEntries([a]));

  // 键序不同（对象字段顺序）也要算成同一份。
  const reordered = {
    granularity: a.granularity,
    frame_number: a.frame_number,
    sop_instance_uid: a.sop_instance_uid,
    series_instance_uid: a.series_instance_uid,
    study_instance_uid: a.study_instance_uid,
    tool_name: a.tool_name,
    unit: a.unit,
    value: a.value,
    note: a.note,
    measurement_id: a.measurement_id,
    revision: a.revision,
    geometry: a.geometry,
    basis_refs: a.basis_refs,
    param_name: a.param_name,
  } as PlanEntry;
  assert.equal(digestPlanEntries([reordered]), digestPlanEntries([a]));

  // 内容不同 → 指纹不同。
  assert.notEqual(digestPlanEntries([entry({ value: 120 })]), digestPlanEntries([a]));
});
