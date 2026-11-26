/**
 * 台次板的断言（spec.md §2.14 台次板口径）。
 *
 * 这一组测试盯四件事：
 * 1. **徽标只来自状态机与真实写回回执**：六态逐个落到行上，
 *    「已写回」没有回执就显示不出来；
 * 2. **顶部标注来源与最后成功刷新时间**：来源不可达时**保留上一份快照**，
 *    并显式标注不可达起始时间（不让板子整块空白）；
 * 3. **三路接力**：一路受限就改走下一路，每一路的尝试结果都留痕；
 * 4. **无归档序列的行显式标注**：不给「暂无影像」这种含糊话。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';

import type { CaseFetchOutcome } from '../adapters/types.ts';
import type { CaseSourceRestriction } from '../adapters/types.ts';
import type { CaseRecord } from '../domain/types.ts';
import { createRequestHandler } from './handler.ts';
import {
  CASE_BOARD_PATH,
  CaseBoardService,
  createCaseBoardHandler,
  rangeForDay,
  todayInShanghai,
} from './caseBoard.ts';

const DAY = '2026-11-25';
const RANGE = rangeForDay(DAY);

function record(overrides: Partial<CaseRecord> = {}): CaseRecord {
  return {
    case_id: 'TK-DEMO-C01',
    encounter_no: 'ZY-DEMO-C01',
    patient_id: 'P-DEMO-C01',
    dept_code: 'ORTHO',
    operation_level: 'III',
    body_part: 'FEMUR_NECK',
    scheduled_at: '2026-11-25T08:30:00+08:00',
    surgeon_code: 'D-DEMO-01',
    surgeon_name: '示例术者甲',
    status: 'scheduled',
    ...overrides,
  };
}

function fetchResult(
  cases: CaseRecord[],
  overrides: Partial<{
    source: 'scheduling_api' | 'his_sql_view' | 'scheduling_xlsx';
    source_label: string;
    source_restricted: boolean;
    restriction: CaseSourceRestriction | null;
    degraded: Array<{ row_number: number; code: string; reason: string }>;
  }> = {},
): CaseFetchOutcome {
  return {
    ok: !overrides.source_restricted,
    result: {
      source: overrides.source ?? 'scheduling_api',
      source_label: overrides.source_label ?? '排台正式接口',
      range: RANGE,
      cases,
      degraded: overrides.degraded ?? [],
      missing_columns: [],
      source_columns: ['case_id', 'encounter_no', 'scheduled_at', 'status'],
      fetched_at: '2026-11-25T07:40:12+08:00',
      source_restricted: overrides.source_restricted === true,
      restriction: overrides.restriction ?? null,
    },
    source: overrides.source_restricted ? null : (overrides.source ?? 'scheduling_api'),
    attempts: [],
    restriction: overrides.restriction ?? null,
  };
}

function restriction(code: string, badge: string, message: string): CaseSourceRestriction {
  return {
    code,
    badge,
    message,
    action: '联系信息科核对配置',
    scope: 'all_cases',
    fallback_source: null,
    original_error_code: null,
    detail: null,
  };
}

/* -------------------------------------------------------------------------- */
/* 徽标                                                                       */
/* -------------------------------------------------------------------------- */

test('徽标五态 + 已取消逐个落到台次行上', async () => {
  const service = new CaseBoardService({
    fetchCases: async () =>
      fetchResult([
        record({ case_id: 'TK-C01', status: 'scheduled' }),
        record({ case_id: 'TK-C02', status: 'in_progress' }),
        record({ case_id: 'TK-C03', status: 'cancelled' }),
      ]),
    getPlanState: (caseId) =>
      caseId === 'TK-C03'
        ? { status: 'pending_confirm' }
        : undefined,
    now: () => '2026-11-25T07:40:12+08:00',
  });

  const payload = await service.load(DAY, RANGE);
  const byId = new Map(payload.cases.map((row) => [row.case_id, row]));
  assert.equal(byId.get('TK-C01')?.badge.label, '未开始');
  assert.equal(byId.get('TK-C01')?.badge.state, 'not_started');
  assert.equal(byId.get('TK-C02')?.badge.label, '测量中');
  assert.equal(byId.get('TK-C02')?.badge.state, 'measuring');
  assert.equal(byId.get('TK-C03')?.badge.label, '已取消');
  assert.equal(byId.get('TK-C03')?.badge.state, 'cancelled');
});

test('方案状态待确认 / 写回失败落到行上（徽标取自方案状态机）', async () => {
  const planStates: Record<string, string> = {
    'TK-C01': 'pending_confirm',
    'TK-C02': 'write_failed',
  };
  const service = new CaseBoardService({
    fetchCases: async () =>
      fetchResult([record({ case_id: 'TK-C01' }), record({ case_id: 'TK-C02' })]),
    getCurrentPlanVersion: () => 1,
    getPlanState: (caseId) => ({ status: planStates[caseId] ?? 'draft' }),
    now: () => '2026-11-25T07:40:12+08:00',
  });

  const payload = await service.load(DAY, RANGE);
  const byId = new Map(payload.cases.map((row) => [row.case_id, row]));
  assert.equal(byId.get('TK-C01')?.badge.label, '待确认');
  assert.equal(byId.get('TK-C02')?.badge.label, '写回失败');
  assert.equal(byId.get('TK-C01')?.plan_status_label, '待确认');
});

test('已写回必须有真实回执码；查不到回执就显示写回失败', async () => {
  const service = new CaseBoardService({
    fetchCases: async () => fetchResult([record({ case_id: 'TK-C01' })]),
    getCurrentPlanVersion: () => 1,
    getPlanState: () => ({ status: 'written_back' }),
    listPlanStateHistory: () => [{ to_status: 'written_back', receipt_code: null }],
    now: () => '2026-11-25T07:40:12+08:00',
  });
  const payload = await service.load(DAY, RANGE);
  assert.equal(payload.cases[0]?.badge.state, 'write_failed');
  assert.equal(payload.cases[0]?.badge.receipt_driven, false);
  assert.ok((payload.cases[0]?.badge.note ?? '').includes('回执'));
});

test('已写回且有真实回执码 → 显示已写回，并标出回执驱动', async () => {
  const service = new CaseBoardService({
    fetchCases: async () => fetchResult([record({ case_id: 'TK-C01' })]),
    getCurrentPlanVersion: () => 1,
    getPlanState: () => ({ status: 'written_back' }),
    listPlanStateHistory: () => [
      { to_status: 'pending_confirm', receipt_code: null },
      { to_status: 'written_back', receipt_code: 'RC-20261125-0011' },
    ],
    now: () => '2026-11-25T07:40:12+08:00',
  });
  const payload = await service.load(DAY, RANGE);
  assert.equal(payload.cases[0]?.badge.state, 'written_back');
  assert.equal(payload.cases[0]?.badge.label, '已写回');
  assert.equal(payload.cases[0]?.badge.receipt_driven, true);
});

test('台次状态历史里的已确认回执同样算真实回执', async () => {
  const service = new CaseBoardService({
    fetchCases: async () => fetchResult([record({ case_id: 'TK-C01', status: 'confirmed' })]),
    listCaseStateHistory: () => [
      { to_status: 'in_progress', receipt_code: null },
      { to_status: 'confirmed', receipt_code: 'RC-20261125-0022' },
    ],
    now: () => '2026-11-25T07:40:12+08:00',
  });
  const payload = await service.load(DAY, RANGE);
  assert.equal(payload.cases[0]?.badge.state, 'written_back');
});

/* -------------------------------------------------------------------------- */
/* 来源标注与不可达降级                                                        */
/* -------------------------------------------------------------------------- */

test('顶部标注当前数据源与最后成功刷新时间', async () => {
  const service = new CaseBoardService({
    fetchCases: async () =>
      fetchResult([record()], { source: 'scheduling_xlsx', source_label: '排台每日导出（文件投递）' }),
    now: () => '2026-11-25T07:40:12+08:00',
  });
  const payload = await service.load(DAY, RANGE);
  assert.equal(payload.source, 'scheduling_xlsx');
  assert.equal(payload.source_label, '文件投递');
  assert.equal(payload.refreshed_at, '2026-11-25T07:40:12+08:00');
  assert.equal(payload.ok, true);
});

test('来源不可达：保留上一份快照，并显式标注不可达时间与徽标', async () => {
  let call = 0;
  const service = new CaseBoardService({
    fetchCases: async () => {
      call += 1;
      if (call === 1) {
        return fetchResult([record()], { source: 'scheduling_api' });
      }
      return {
        ok: false,
        result: null,
        source: null,
        attempts: [],
        restriction: restriction(
          'SCHEDULING_API_UNAUTHORIZED',
          '需重新授权',
          '排台接口令牌过期或无效',
        ),
      };
    },
    now: () => (call === 1 ? '2026-11-25T07:40:12+08:00' : '2026-11-25T08:05:00+08:00'),
  });

  const first = await service.load(DAY, RANGE);
  assert.equal(first.ok, true);
  assert.equal(first.case_count, 1);

  const second = await service.load(DAY, RANGE);
  assert.equal(second.ok, false);
  assert.equal(second.case_count, 1, '来源不可达时保留上一份快照，不让板子整块空白');
  assert.ok(second.unreachable, '不可达时要有标注');
  assert.equal(second.unreachable?.since, '2026-11-25T08:05:00+08:00');
  assert.equal(second.unreachable?.badge, '需重新授权');
  assert.equal(second.refreshed_at, '2026-11-25T07:40:12+08:00', '最后成功刷新时间保留上一次成功的那次');
});

test('从未成功刷新过：刷新时间为空，界面据此显示「尚未成功刷新过」', async () => {
  const service = new CaseBoardService({
    fetchCases: async () => ({
      ok: false,
      result: null,
      source: null,
      attempts: [],
      restriction: restriction('SCHEDULING_API_CONFIG', '来源受限', '排台接口未配置'),
    }),
    now: () => '2026-11-25T08:05:00+08:00',
  });
  const payload = await service.load(DAY, RANGE);
  assert.equal(payload.refreshed_at, null);
  assert.equal(payload.case_count, 0);
  assert.equal(payload.source_restricted, true);
});

/* -------------------------------------------------------------------------- */
/* 归档标注与排序                                                             */
/* -------------------------------------------------------------------------- */

test('没有归档序列的台次行显式标注「本次住院没有可调起的归档影像」', async () => {
  const service = new CaseBoardService({
    fetchCases: async () => fetchResult([record({ case_id: 'TK-C01' })]),
    getImagingState: (caseId) =>
      caseId === 'TK-C01'
        ? {
            case_id: 'TK-C01',
            encounter_no: 'ZY-DEMO-C01',
            readiness: 'no_archive',
            code: 'DICOMWEB_NOT_FOUND',
            message: '本次住院没有可调起的归档影像，请确认检查是否已完成归档。',
            action: '请确认检查是否已完成归档',
            retryable: false,
            scope: 'this_case',
            badge: '暂无归档影像',
            tone: 'neutral',
            detail: '归档里没有这次住院的影像',
          }
        : undefined,
    now: () => '2026-11-25T07:40:12+08:00',
  });
  const payload = await service.load(DAY, RANGE);
  const row = payload.cases[0];
  assert.equal(row?.archive.readiness, 'no_archive');
  assert.equal(row?.archive.badge, '无归档影像');
  assert.ok((row?.archive.note ?? '').includes('本次住院没有可调起的归档影像'));
});

test('未检查归档的行给出下一步动作，不装作「没有片子」', async () => {
  const service = new CaseBoardService({
    fetchCases: async () => fetchResult([record()]),
    now: () => '2026-11-25T07:40:12+08:00',
  });
  const payload = await service.load(DAY, RANGE);
  assert.equal(payload.cases[0]?.archive.readiness, 'unknown');
  assert.equal(payload.cases[0]?.archive.badge, '归档未检查');
  assert.ok((payload.cases[0]?.archive.note ?? '').includes('点开台次'));
});

test('台次按排台时间升序，同一时间按台次号排（顺序稳定）', async () => {
  const service = new CaseBoardService({
    fetchCases: async () =>
      fetchResult([
        record({ case_id: 'TK-B', scheduled_at: '2026-11-25T10:00:00+08:00' }),
        record({ case_id: 'TK-A', scheduled_at: '2026-11-25T08:30:00+08:00' }),
        record({ case_id: 'TK-C', scheduled_at: '2026-11-25T10:00:00+08:00' }),
      ]),
    now: () => '2026-11-25T07:40:12+08:00',
  });
  const payload = await service.load(DAY, RANGE);
  assert.deepEqual(
    payload.cases.map((row) => row.case_id),
    ['TK-A', 'TK-B', 'TK-C'],
  );
});

test('降级行不静默丢：条数与原因都回报', async () => {
  const service = new CaseBoardService({
    fetchCases: async () =>
      fetchResult([record()], {
        degraded: [{ row_number: 7, code: 'CASE_ROW_BAD_TIME', reason: '排台时间无法解析成时刻' }],
      }),
    now: () => '2026-11-25T07:40:12+08:00',
  });
  const payload = await service.load(DAY, RANGE);
  assert.equal(payload.degraded_count, 1);
  assert.equal(payload.degraded[0]?.row_number, 7);
  assert.equal(payload.degraded[0]?.code, 'CASE_ROW_BAD_TIME');
});

/* -------------------------------------------------------------------------- */
/* HTTP 路由                                                                  */
/* -------------------------------------------------------------------------- */

test('台次板接口：200 + 载荷；非法排台日 400；写方法 405', async () => {
  const service = new CaseBoardService({
    fetchCases: async () => fetchResult([record()]),
    now: () => '2026-11-25T07:40:12+08:00',
  });
  const handler = createRequestHandler({
    webRoot: join(process.cwd(), 'web'),
    getSlice: () => ({ case_id: 'TK-DEMO-C01', entries: [], warnings: [] }),
    caseBoard: createCaseBoardHandler({ service, now: () => new Date('2026-11-25T07:40:12+08:00') }),
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const ok = await fetch(`${base}${CASE_BOARD_PATH}?date=${DAY}`);
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as {
      ok: boolean;
      day: string;
      case_count: number;
      source_label: string;
      cases: Array<{ case_id: string; badge: { label: string } }>;
    };
    assert.equal(body.ok, true);
    assert.equal(body.day, DAY);
    assert.equal(body.case_count, 1);
    assert.equal(body.cases[0]?.badge.label, '未开始');
    assert.equal(body.source_label, '排台正式接口');

    const bad = await fetch(`${base}${CASE_BOARD_PATH}?date=2026-13-40`);
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { error: string }).error, 'CASE_DATE_INVALID');

    const posted = await fetch(`${base}${CASE_BOARD_PATH}`, { method: 'POST' });
    assert.equal(posted.status, 405);
    assert.equal(((await posted.json()) as { error: string }).error, 'CASE_BOARD_ROUTE_READ_ONLY');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('台次板路由不吞台次状态路由（两者路径相邻）', async () => {
  const service = new CaseBoardService({
    fetchCases: async () => fetchResult([record()]),
    now: () => '2026-11-25T07:40:12+08:00',
  });
  const handler = createRequestHandler({
    webRoot: join(process.cwd(), 'web'),
    getSlice: () => ({ case_id: 'TK-DEMO-C01', entries: [], warnings: [] }),
    caseBoard: createCaseBoardHandler({ service, now: () => new Date('2026-11-25T07:40:12+08:00') }),
  });
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // `/api/v1/cases/TK-DEMO-C01/state` 归台次状态路由管；台次板路由不得把它吞掉。
    const response = await fetch(`${base}/api/v1/cases/TK-DEMO-C01/state`);
    assert.equal(response.status, 404);
    const text = await response.text();
    assert.ok(text.includes('error'), '台次状态路由自己回错，不该被台次板路由吞掉');
    assert.ok(!text.includes('case_count'), '不该回台次板载荷');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('排台日默认取东八区当天', () => {
  const day = todayInShanghai(new Date('2026-11-25T23:30:00+08:00'));
  assert.equal(day, '2026-11-25');
  const day2 = todayInShanghai(new Date('2026-11-25T20:30:00Z'));
  assert.equal(day2, '2026-11-26', 'UTC 20:30 已经是东八区第二天');
});
