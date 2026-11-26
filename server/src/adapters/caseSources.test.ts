/**
 * 台次取数来源解析与降级接力的断言。
 *
 * 这一组测试盯三件事：
 * 1. **来源顺序可配置**：`PREOP_CASE_SOURCE` 指定首选来源，其余按默认顺序补在后面；
 * 2. **降级接力**：一路整体受限就改走下一路，**每一路的尝试结果都留痕**
 *    （谁成功、谁受限、为什么）；不许静默换源；
 * 3. **全部不可用时如实回报**：ok=false + 受限说明 + 尝试链，绝不假装「今天没有台次」。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { CaseDateRange, CaseFetchResult, CaseSourceAdapter, CaseSourceId } from './types.ts';
import {
  DEFAULT_CASE_SOURCE_ORDER,
  fetchCasesFromSources,
  resolveCaseSourceOrder,
  resolveCaseSourcePreference,
} from './caseSources.ts';

const RANGE: CaseDateRange = {
  from: '2026-11-25T00:00:00+08:00',
  to: '2026-11-25T23:59:59+08:00',
};

/** 造一个只回报结果的假适配器（不碰网络与文件系统）。 */
function fakeAdapter(
  sourceId: CaseSourceId,
  outcome: { restricted?: boolean; missingColumns?: string[]; caseCount?: number },
): CaseSourceAdapter & { calls: number } {
  const adapter = {
    sourceId,
    sourceLabel: `适配器:${sourceId}`,
    calls: 0,
    async fetchCases(): Promise<CaseFetchResult> {
      adapter.calls += 1;
      const missing = outcome.missingColumns ?? [];
      const restricted = outcome.restricted === true;
      return {
        source: sourceId,
        source_label: adapter.sourceLabel,
        range: RANGE,
        cases: restricted || missing.length > 0 ? [] : [],
        degraded: [],
        missing_columns: missing,
        source_columns: [],
        fetched_at: '2026-11-25T07:40:12+08:00',
        source_restricted: restricted,
        restriction: restricted
          ? {
              code: 'SOURCE_RESTRICTED',
              badge: '来源受限',
              message: `${sourceId} 不可用`,
              action: '联系信息科',
              scope: 'all_cases' as const,
              fallback_source: null,
              original_error_code: null,
              detail: null,
            }
          : null,
      };
    },
  };
  return adapter;
}

test('未配置 PREOP_CASE_SOURCE 时按自动接力，顺序是接口 → 视图 → 文件投递', () => {
  const preference = resolveCaseSourcePreference({});
  assert.equal(preference.preference, 'auto');
  assert.deepEqual(resolveCaseSourceOrder(preference.preference), [
    'scheduling_api',
    'his_sql_view',
    'scheduling_xlsx',
  ]);
  assert.deepEqual([...DEFAULT_CASE_SOURCE_ORDER], [
    'scheduling_api',
    'his_sql_view',
    'scheduling_xlsx',
  ]);
});

test('指定首选来源时，该来源排最前，其余按默认顺序补在后面', () => {
  const preference = resolveCaseSourcePreference({ PREOP_CASE_SOURCE: 'scheduling_xlsx' });
  assert.equal(preference.preference, 'scheduling_xlsx');
  assert.deepEqual(resolveCaseSourceOrder(preference.preference), [
    'scheduling_xlsx',
    'scheduling_api',
    'his_sql_view',
  ]);
});

test('认不出的来源值退回自动接力，并在说明里写明', () => {
  const preference = resolveCaseSourcePreference({ PREOP_CASE_SOURCE: 'weird_source' });
  assert.equal(preference.preference, 'auto');
  assert.ok(preference.note.includes('不是已知来源'));
});

test('首选来源可用时只试一路，不发多余的出站请求', async () => {
  const api = fakeAdapter('scheduling_api', {});
  const view = fakeAdapter('his_sql_view', { restricted: true });
  const file = fakeAdapter('scheduling_xlsx', { restricted: true });
  const outcome = await fetchCasesFromSources(
    new Map<CaseSourceId, CaseSourceAdapter>([
      ['scheduling_api', api],
      ['his_sql_view', view],
      ['scheduling_xlsx', file],
    ]),
    ['scheduling_api', 'his_sql_view', 'scheduling_xlsx'],
    RANGE,
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.source, 'scheduling_api');
  assert.equal(api.calls, 1);
  assert.equal(view.calls, 0);
  assert.equal(file.calls, 0);
  assert.equal(outcome.attempts.length, 1);
});

test('首选来源受限时改走下一路，每一路的尝试结果都留痕', async () => {
  const api = fakeAdapter('scheduling_api', { restricted: true });
  const view = fakeAdapter('his_sql_view', { restricted: true });
  const file = fakeAdapter('scheduling_xlsx', {});
  const outcome = await fetchCasesFromSources(
    new Map<CaseSourceId, CaseSourceAdapter>([
      ['scheduling_api', api],
      ['his_sql_view', view],
      ['scheduling_xlsx', file],
    ]),
    ['scheduling_api', 'his_sql_view', 'scheduling_xlsx'],
    RANGE,
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.source, 'scheduling_xlsx');
  assert.equal(api.calls, 1);
  assert.equal(view.calls, 1);
  assert.equal(file.calls, 1);
  assert.equal(outcome.attempts.length, 3);
  assert.equal(outcome.attempts[0]?.restricted, true);
  assert.equal(outcome.attempts[1]?.restricted, true);
  assert.equal(outcome.attempts[2]?.ok, true);
  assert.ok((outcome.attempts[0]?.detail ?? '').includes('不可用'));
});

test('关键列缺失（整批拒收）同样算这一路不可用，改走下一路', async () => {
  const api = fakeAdapter('scheduling_api', { missingColumns: ['case_id', 'scheduled_at'] });
  const file = fakeAdapter('scheduling_xlsx', {});
  const outcome = await fetchCasesFromSources(
    new Map<CaseSourceId, CaseSourceAdapter>([
      ['scheduling_api', api],
      ['scheduling_xlsx', file],
    ]),
    ['scheduling_api', 'scheduling_xlsx'],
    RANGE,
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.source, 'scheduling_xlsx');
  assert.ok((outcome.attempts[0]?.detail ?? '').includes('整批拒收'));
  assert.ok((outcome.attempts[0]?.detail ?? '').includes('case_id'));
});

test('全部来源都不可用：ok=false + 受限说明 + 完整尝试链', async () => {
  const api = fakeAdapter('scheduling_api', { restricted: true });
  const view = fakeAdapter('his_sql_view', { restricted: true });
  const outcome = await fetchCasesFromSources(
    new Map<CaseSourceId, CaseSourceAdapter>([
      ['scheduling_api', api],
      ['his_sql_view', view],
    ]),
    ['scheduling_api', 'his_sql_view'],
    RANGE,
  );
  assert.equal(outcome.ok, false);
  assert.equal(outcome.result, null);
  assert.equal(outcome.source, null);
  assert.equal(outcome.attempts.length, 2);
  assert.ok(outcome.restriction, '全部不可用时要有受限说明');
  assert.equal(outcome.restriction?.badge, '来源受限');
});

test('适配器抛异常时记成这一路不可用，继续试下一路', async () => {
  const throwing: CaseSourceAdapter = {
    sourceId: 'scheduling_api',
    sourceLabel: '适配器:scheduling_api',
    async fetchCases(): Promise<CaseFetchResult> {
      throw new Error('连接被拒');
    },
  };
  const file = fakeAdapter('scheduling_xlsx', {});
  const outcome = await fetchCasesFromSources(
    new Map<CaseSourceId, CaseSourceAdapter>([
      ['scheduling_api', throwing],
      ['scheduling_xlsx', file],
    ]),
    ['scheduling_api', 'scheduling_xlsx'],
    RANGE,
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.source, 'scheduling_xlsx');
  assert.ok((outcome.attempts[0]?.detail ?? '').includes('连接被拒'));
  assert.equal(outcome.attempts[0]?.restricted, true);
});
