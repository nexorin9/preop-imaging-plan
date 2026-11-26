/**
 * 排台正式接口（REST）适配器的单测。
 *
 * 覆盖的现场事实（与 spec.md §8「正式接口（写回）」同一行的读侧一一对应）：
 * - 响应两种形状：顶层数组 与 `{items, total}` 分页包装；
 * - 列名中英混用（甚至同一条记录里两种都写）；
 * - 分页：按 `total` 翻页，翻页上限可配；
 * - 空结果**不是错误**（当天没排台就是没排台）；
 * - 失败路径各有各的落点：401 重新授权 / 403 无权 / 404 路径不对 / 5xx 交重试 /
 *   超时 / 网络中断 / 响应认不出 / 关键列改名 / 未配置 / 地址不在受信根内。
 *
 * 断言的重点是**错误码与建议动作**能不能区分开——压成一句「读不到台次」就没法派工。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  SCHEDULING_API_DEGRADATIONS,
  SchedulingApiAdapter,
  buildSchedulingCasesUrl,
  parseSchedulingApiPayload,
  readSchedulingApiConfig,
} from './restAdapter.ts';
import { SchedulingFileAdapter } from './fileAdapter.ts';
import type {
  SchedulingApiDiagnostics,
  SchedulingFetchLike,
  SchedulingHttpResponseLike,
} from './restAdapter.ts';

const RANGE = { from: '2026-11-25T00:00:00+08:00', to: '2026-11-26T00:00:00+08:00' };

const ENV = {
  OR_SCHEDULING_BASE_URL: 'https://or-scheduling.internal.example',
  OR_SCHEDULING_TOKEN: 'tok-scheduling-abc123',
} as NodeJS.ProcessEnv;

/** 一条正常台次（英文驼峰写法）。 */
const EN_ROW = {
  caseId: 'TK20261125001',
  encounterNo: 'ZY20261125001',
  patientId: 'P000123',
  deptCode: 'ORTHO',
  operationLevel: '3',
  bodyPart: 'FEMUR_NECK',
  scheduledAt: '2026-11-25 08:30:00',
  surgeonCode: 'D0017',
  surgeonName: '张一鸣',
  caseStatus: '已排台',
};

/** 同一条台次的中文写法（与只读视图 / 文件投递同一批事实）。 */
const CN_ROW = {
  台次号: 'TK20261125001',
  住院号: 'ZY20261125001',
  患者标识: 'P000123',
  手术科室: 'ORTHO',
  手术级别: '3',
  手术部位: 'FEMUR_NECK',
  排台时间: '2026-11-25 08:30:00',
  术者代码: 'D0017',
  术者姓名: '张一鸣',
  台次状态: '已排台',
};

interface StubCall {
  url: string;
  headers: Record<string, string>;
}

interface StubResponse {
  status: number;
  body: unknown;
  /** 原始文本（默认由 body 序列化得到）。 */
  text?: string;
}

/** 造一个 fetch 替身：按调用次序返回预设响应，并记录每次调用的地址与请求头。 */
function stubFetch(responses: StubResponse[]): { fetch: SchedulingFetchLike; calls: StubCall[] } {
  const calls: StubCall[] = [];
  let index = 0;
  const fetchImpl: SchedulingFetchLike = async (url, init) => {
    calls.push({ url, headers: { ...(init?.headers ?? {}) } });
    const preset = responses[Math.min(index, responses.length - 1)];
    index += 1;
    const text = preset.text ?? (preset.body === undefined ? '' : JSON.stringify(preset.body));
    const response: SchedulingHttpResponseLike = {
      ok: preset.status >= 200 && preset.status < 300,
      status: preset.status,
      headers: { get: () => 'application/json' },
      text: async () => text,
    };
    return response;
  };
  return { fetch: fetchImpl, calls };
}

/** 拿诊断（适配器把诊断挂在结果上）。 */
function diagnosticsOf(result: unknown): SchedulingApiDiagnostics {
  return (result as { diagnostics: SchedulingApiDiagnostics }).diagnostics;
}

/** 造一个适配器（注入替身 fetch 与不睡的退避）。 */
function makeAdapter(fetchImpl: SchedulingFetchLike, env: NodeJS.ProcessEnv = ENV) {
  return new SchedulingApiAdapter({
    env,
    fetchImpl,
    sleep: async () => {},
    now: () => Date.UTC(2026, 10, 25, 0, 30, 0),
  });
}

/* ------------------------------------------------------------------ *
 * 配置
 * ------------------------------------------------------------------ */

test('配置：缺地址或令牌就点名缺哪一项；地址不是 http(s) 直接拒', () => {
  const missingBase = readSchedulingApiConfig({ OR_SCHEDULING_TOKEN: 't' });
  assert.equal(missingBase.ok, false);
  assert.deepEqual(missingBase.ok === false ? missingBase.missing : [], ['OR_SCHEDULING_BASE_URL']);

  const missingToken = readSchedulingApiConfig({ OR_SCHEDULING_BASE_URL: 'https://a.example' });
  assert.equal(missingToken.ok, false);
  assert.deepEqual(missingToken.ok === false ? missingToken.missing : [], ['OR_SCHEDULING_TOKEN']);

  const bad = readSchedulingApiConfig({
    OR_SCHEDULING_BASE_URL: 'ftp://a.example',
    OR_SCHEDULING_TOKEN: 't',
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.ok === false ? bad.code : '', 'SCHEDULING_API_CONFIG');

  const ok = readSchedulingApiConfig(ENV);
  assert.equal(ok.ok, true);
  assert.equal(ok.ok === true ? ok.config.pageSize : 0, 200);
  assert.equal(ok.ok === true ? ok.config.maxPages : 0, 20);
  // 受信根默认取排台系统自身。
  assert.equal(ok.ok === true ? ok.config.trustedRoot : '', 'https://or-scheduling.internal.example');
});

/* ------------------------------------------------------------------ *
 * 响应形状
 * ------------------------------------------------------------------ */

test('响应形状：顶层数组与 {items,total} 分页包装都吃得下；认不出返回 null', () => {
  const arrayShape = parseSchedulingApiPayload([EN_ROW]);
  assert.equal(arrayShape?.shape, 'array');
  assert.equal(arrayShape?.items.length, 1);
  assert.equal(arrayShape?.total, 1);

  const paged = parseSchedulingApiPayload({ items: [EN_ROW], total: 37 });
  assert.equal(paged?.shape, 'paginated');
  assert.equal(paged?.wrapper_key, 'items');
  assert.equal(paged?.total, 37);

  // total 写成字符串也要认（部分厂商这么干）。
  assert.equal(parseSchedulingApiPayload({ items: [], total: '12' })?.total, 12);

  // 同义包装键。
  assert.equal(parseSchedulingApiPayload({ data: [EN_ROW] })?.wrapper_key, 'data');
  assert.equal(parseSchedulingApiPayload({ list: [EN_ROW] })?.wrapper_key, 'list');
  assert.equal(parseSchedulingApiPayload({ rows: [EN_ROW] })?.wrapper_key, 'rows');
  assert.equal(parseSchedulingApiPayload({ records: [EN_ROW] })?.wrapper_key, 'records');

  // 认不出：HTML 错误页 / 字符串 / null 都返回 null（不猜）。
  assert.equal(parseSchedulingApiPayload('<html>502</html>'), null);
  assert.equal(parseSchedulingApiPayload('{"ok":true}'), null);
  assert.equal(parseSchedulingApiPayload(null), null);
});

/* ------------------------------------------------------------------ *
 * 请求地址
 * ------------------------------------------------------------------ */

test('请求地址：带 date 与分页参数；跨天窗口额外带起止时刻', () => {
  const url = new URL(
    buildSchedulingCasesUrl(
      'https://or-scheduling.internal.example/',
      { from: '2026-11-25T00:00:00+08:00', to: '2026-11-25T23:59:59+08:00' },
      2,
      200,
    ),
  );
  assert.equal(url.pathname, '/api/v1/surgery-cases');
  assert.equal(url.searchParams.get('date'), '2026-11-25');
  assert.equal(url.searchParams.get('page'), '2');
  assert.equal(url.searchParams.get('pageSize'), '200');
  // 单日窗口只给 date，不带起止时刻。
  assert.equal(url.searchParams.get('from'), null);

  const span = new URL(
    buildSchedulingCasesUrl(
      'https://or-scheduling.internal.example',
      { from: '2026-11-25T00:00:00+08:00', to: '2026-11-27T00:00:00+08:00' },
      1,
      50,
    ),
  );
  assert.equal(span.searchParams.get('from'), '2026-11-25T00:00:00+08:00');
  assert.equal(span.searchParams.get('to'), '2026-11-27T00:00:00+08:00');
});

/* ------------------------------------------------------------------ *
 * 两种响应形状
 * ------------------------------------------------------------------ */

test('响应形状一：顶层数组 → 归一成 CaseRecord，令牌挂在受信根内的请求上', async () => {
  const { fetch, calls } = stubFetch([{ status: 200, body: [EN_ROW] }]);
  const result = await makeAdapter(fetch).fetchCases(RANGE);

  assert.equal(result.source_restricted, false);
  assert.equal(result.cases.length, 1);
  assert.equal(result.cases[0]!.case_id, 'TK20261125001');
  assert.equal(result.cases[0]!.encounter_no, 'ZY20261125001');
  assert.equal(result.cases[0]!.scheduled_at, '2026-11-25T08:30:00+08:00');
  assert.equal(result.cases[0]!.status, 'scheduled');
  assert.equal(result.cases[0]!.surgeon_name, '张一鸣');
  assert.equal(result.cases[0]!.body_part, 'FEMUR_NECK');

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.headers.Authorization, 'Bearer tok-scheduling-abc123');

  const diagnostics = diagnosticsOf(result);
  assert.equal(diagnostics.shape, 'array');
  assert.equal(diagnostics.pages_fetched, 1);
  assert.equal(diagnostics.empty, false);
});

test('响应形状二：{items,total} 分页包装 → 同一条台次，字段逐个对上', async () => {
  const { fetch } = stubFetch([{ status: 200, body: { items: [EN_ROW], total: 1 } }]);
  const result = await makeAdapter(fetch).fetchCases(RANGE);

  assert.equal(result.source_restricted, false);
  assert.equal(result.cases.length, 1);
  assert.equal(result.cases[0]!.case_id, 'TK20261125001');
  assert.equal(result.cases[0]!.dept_code, 'ORTHO');

  const diagnostics = diagnosticsOf(result);
  assert.equal(diagnostics.shape, 'paginated');
  assert.equal(diagnostics.wrapper_key, 'items');
  assert.equal(diagnostics.reported_total, 1);
});

/* ------------------------------------------------------------------ *
 * 中英列名混用
 * ------------------------------------------------------------------ */

test('中英列名混用：走同一张别名表，归一结果与只读视图 / 文件投递两路逐字段相等', async () => {
  const { fetch } = stubFetch([{ status: 200, body: [CN_ROW] }]);
  const result = await makeAdapter(fetch).fetchCases(RANGE);

  assert.equal(result.source_restricted, false);
  assert.equal(result.cases.length, 1);

  const cn = result.cases[0]!;
  assert.equal(cn.case_id, 'TK20261125001');
  assert.equal(cn.encounter_no, 'ZY20261125001');
  assert.equal(cn.patient_id, 'P000123');
  assert.equal(cn.dept_code, 'ORTHO');
  assert.equal(cn.operation_level, '3');
  assert.equal(cn.body_part, 'FEMUR_NECK');
  assert.equal(cn.scheduled_at, '2026-11-25T08:30:00+08:00');
  assert.equal(cn.surgeon_code, 'D0017');
  assert.equal(cn.surgeon_name, '张一鸣');
  assert.equal(cn.status, 'scheduled');

  // 同一份台次事实，换一种列名写法，产出的 CaseRecord 必须逐字段相等。
  const { fetch: enFetch } = stubFetch([{ status: 200, body: [EN_ROW] }]);
  const enResult = await makeAdapter(enFetch).fetchCases(RANGE);
  assert.deepEqual(enResult.cases[0], cn);
});

test('同一条记录里中英两种列名都写：按别名优先级取值并留痕，不静默取错', async () => {
  const { fetch } = stubFetch([
    {
      status: 200,
      body: [
        {
          ...EN_ROW,
          台次号: 'TK20261125999',
          排台时间: '2026-11-25 09:00:00',
        },
      ],
    },
  ]);
  const result = await makeAdapter(fetch).fetchCases(RANGE);

  // 规范英文名优先级高于中文别名，取 caseId 的值。
  assert.equal(result.cases[0]!.case_id, 'TK20261125001');
  // 排台时间两处都写了：别名表里英文驼峰名排在中文别名前面，取英文那一份，
  // 并在行的问题列表里记一条 CASE_ROW_DUPLICATE_COLUMN（不静默取错、也不阻断这一行）。
  assert.equal(result.cases[0]!.scheduled_at, '2026-11-25T08:30:00+08:00');
});

/* ------------------------------------------------------------------ *
 * 分页
 * ------------------------------------------------------------------ */

test('分页：按 total 翻页，翻够为止；每页都带 page 参数', async () => {
  const page1 = Array.from({ length: 2 }, (_, i) => ({
    ...EN_ROW,
    caseId: `TK2026112500${i + 1}`,
    encounterNo: `ZY2026112500${i + 1}`,
  }));
  const page2 = [{ ...EN_ROW, caseId: 'TK20261125003', encounterNo: 'ZY20261125003' }];

  const { fetch, calls } = stubFetch([
    { status: 200, body: { items: page1, total: 3 } },
    { status: 200, body: { items: page2, total: 3 } },
  ]);
  const result = await makeAdapter(fetch).fetchCases(RANGE);

  assert.equal(result.cases.length, 3);
  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[0]!.url).searchParams.get('page'), '1');
  assert.equal(new URL(calls[1]!.url).searchParams.get('page'), '2');
  assert.equal(new URL(calls[1]!.url).searchParams.get('date'), '2026-11-25');

  const diagnostics = diagnosticsOf(result);
  assert.equal(diagnostics.pages_fetched, 2);
  assert.equal(diagnostics.reported_total, 3);
  assert.equal(diagnostics.truncated, false);
});

test('分页翻到上限：已读到的台次照常给出来，并回报还差多少条（不静默截断）', async () => {
  const page = Array.from({ length: 2 }, (_, i) => ({
    ...EN_ROW,
    caseId: `TK2026112500${i + 1}`,
    encounterNo: `ZY2026112500${i + 1}`,
  }));

  const { fetch, calls } = stubFetch([{ status: 200, body: { items: page, total: 99 } }]);
  const adapter = new SchedulingApiAdapter({
    env: { ...ENV, OR_SCHEDULING_API_MAX_PAGES: '1' },
    fetchImpl: fetch,
    sleep: async () => {},
  });
  const result = await adapter.fetchCases(RANGE);

  assert.equal(result.source_restricted, false);
  assert.equal(result.cases.length, 2);
  assert.equal(calls.length, 1);

  const diagnostics = diagnosticsOf(result);
  assert.equal(diagnostics.truncated, true);
  assert.equal(diagnostics.missing_by_truncation, 97);
  assert.ok(diagnostics.warnings.some((w) => w.includes('翻页上限')));
});

/* ------------------------------------------------------------------ *
 * 空结果
 * ------------------------------------------------------------------ */

test('空结果：不是错误，是空态（当天确实没排台）', async () => {
  const { fetch } = stubFetch([{ status: 200, body: { items: [], total: 0 } }]);
  const result = await makeAdapter(fetch).fetchCases(RANGE);

  assert.equal(result.source_restricted, false);
  assert.equal(result.cases.length, 0);
  assert.equal(result.degraded.length, 0);

  const diagnostics = diagnosticsOf(result);
  assert.equal(diagnostics.empty, true);
  assert.ok(diagnostics.empty_state!.includes('2026-11-25'));
  assert.ok(diagnostics.empty_state!.includes('确实没有排台'));
});

/* ------------------------------------------------------------------ *
 * 失败路径
 * ------------------------------------------------------------------ */

test('401：明确提示重新授权，退出到排台每日导出文件', async () => {
  const { fetch } = stubFetch([{ status: 401, body: { message: 'token expired' } }]);
  const result = await makeAdapter(fetch).fetchCases(RANGE);

  assert.equal(result.source_restricted, true);
  assert.equal(result.restriction!.code, 'SCHEDULING_API_UNAUTHORIZED');
  assert.equal(result.restriction!.badge, '需重新授权');
  assert.equal(result.restriction!.fallback_source, 'scheduling_xlsx');
  assert.ok(result.restriction!.action.includes('重新签发'));
  assert.equal(result.cases.length, 0);
});

test('403 与 404 各有各的落点，不与 401 混成一条', async () => {
  const forbidden = await makeAdapter(stubFetch([{ status: 403, body: {} }]).fetch).fetchCases(RANGE);
  assert.equal(forbidden.restriction!.code, 'SCHEDULING_API_FORBIDDEN');
  assert.equal(forbidden.restriction!.badge, '无权读取');

  const notFound = await makeAdapter(stubFetch([{ status: 404, body: {} }]).fetch).fetchCases(RANGE);
  assert.equal(notFound.restriction!.code, 'SCHEDULING_API_NOT_FOUND');
  assert.ok(notFound.restriction!.action.includes('/api/v1/surgery-cases'));
});

test('5xx：自动重试到上限仍失败才报来源受限；重试次数进诊断', async () => {
  const { fetch, calls } = stubFetch([{ status: 503, body: { message: 'busy' } }]);
  const adapter = new SchedulingApiAdapter({
    env: { ...ENV, OR_SCHEDULING_API_MAX_RETRIES: '2' },
    fetchImpl: fetch,
    sleep: async () => {},
  });
  const result = await adapter.fetchCases(RANGE);

  assert.equal(result.source_restricted, true);
  assert.equal(result.restriction!.code, 'SCHEDULING_API_SERVER_ERROR');
  assert.equal(result.restriction!.original_error_code, 503);
  assert.equal(calls.length, 3); // 首次 + 2 次重试
  assert.equal(diagnosticsOf(result).retry_count, 2);
});

test('5xx 重试后成功：照常读出台次，不报受限', async () => {
  const { fetch, calls } = stubFetch([
    { status: 500, body: { message: 'oops' } },
    { status: 200, body: [EN_ROW] },
  ]);
  const result = await makeAdapter(fetch).fetchCases(RANGE);

  assert.equal(result.source_restricted, false);
  assert.equal(result.cases.length, 1);
  assert.equal(calls.length, 2);
});

test('网络中断：自动重试；401 不重试（重试也没用）', async () => {
  let attempts = 0;
  const networkFetch: SchedulingFetchLike = async () => {
    attempts += 1;
    throw new Error('fetch failed: ECONNREFUSED');
  };
  const adapter = new SchedulingApiAdapter({
    env: { ...ENV, OR_SCHEDULING_API_MAX_RETRIES: '2' },
    fetchImpl: networkFetch,
    sleep: async () => {},
  });
  const result = await adapter.fetchCases(RANGE);
  assert.equal(result.restriction!.code, 'SCHEDULING_API_NETWORK');
  assert.equal(attempts, 3);

  let unauthorizedAttempts = 0;
  const unauthorizedFetch: SchedulingFetchLike = async () => {
    unauthorizedAttempts += 1;
    const response: SchedulingHttpResponseLike = {
      ok: false,
      status: 401,
      headers: { get: () => null },
      text: async () => '{}',
    };
    return response;
  };
  await makeAdapter(unauthorizedFetch).fetchCases(RANGE);
  assert.equal(unauthorizedAttempts, 1);
});

test('超时：报来源超时且可重试，不挂起', async () => {
  const slowFetch: SchedulingFetchLike = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
  const adapter = new SchedulingApiAdapter({
    env: { ...ENV, OR_SCHEDULING_TIMEOUT_MS: '60' },
    fetchImpl: slowFetch,
    sleep: async () => {},
  });
  const result = await adapter.fetchCases(RANGE);
  assert.equal(result.restriction!.code, 'SCHEDULING_API_TIMEOUT');
  assert.equal(SCHEDULING_API_DEGRADATIONS.SCHEDULING_API_TIMEOUT.retryable, true);
});

test('响应认不出：HTML 错误页 / 空体都不当成空台次，报来源受限', async () => {
  const html = await makeAdapter(
    stubFetch([{ status: 200, body: undefined, text: '<html>502 Bad Gateway</html>' }]).fetch,
  ).fetchCases(RANGE);
  assert.equal(html.restriction!.code, 'SCHEDULING_API_BAD_RESPONSE');

  const noList = await makeAdapter(stubFetch([{ status: 200, body: { ok: true } }]).fetch).fetchCases(
    RANGE,
  );
  assert.equal(noList.restriction!.code, 'SCHEDULING_API_BAD_RESPONSE');
});

test('关键列改名：整批拒收并回报缺哪些字段（不是一行行降级）', async () => {
  const { fetch } = stubFetch([
    {
      status: 200,
      body: [{ 序号: 1, 住院号: 'ZY20261125001', 排台时间: '2026-11-25 08:30:00' }],
    },
  ]);
  const result = await makeAdapter(fetch).fetchCases(RANGE);

  assert.equal(result.source_restricted, true);
  assert.equal(result.restriction!.code, 'SCHEDULING_API_COLUMN_MISSING');
  assert.equal(result.cases.length, 0);
  assert.ok(result.restriction!.detail!.includes('case_id'));
});

test('未配置：点名缺哪个环境变量，不发请求', async () => {
  let called = 0;
  const fetchImpl: SchedulingFetchLike = async () => {
    called += 1;
    throw new Error('should not be called');
  };
  const adapter = new SchedulingApiAdapter({
    env: { OR_SCHEDULING_BASE_URL: 'https://or-scheduling.internal.example' },
    fetchImpl,
  });
  const result = await adapter.fetchCases(RANGE);

  assert.equal(result.source_restricted, true);
  assert.equal(result.restriction!.code, 'SCHEDULING_API_CONFIG');
  assert.ok(result.restriction!.detail!.includes('OR_SCHEDULING_TOKEN'));
  assert.equal(called, 0);
});

test('地址不在受信排台根内：令牌不随请求发出，也不发这个请求', async () => {
  let called = 0;
  const fetchImpl: SchedulingFetchLike = async () => {
    called += 1;
    throw new Error('should not be called');
  };
  const adapter = new SchedulingApiAdapter({
    env: {
      ...ENV,
      OR_SCHEDULING_TRUSTED_ROOT: 'https://another-system.internal.example',
    },
    fetchImpl,
  });
  const result = await adapter.fetchCases(RANGE);

  assert.equal(result.source_restricted, true);
  assert.equal(result.restriction!.code, 'SCHEDULING_API_CONFIG');
  assert.ok(result.restriction!.detail!.includes('trusted_root'));
  assert.equal(called, 0);
});

/* ------------------------------------------------------------------ *
 * 时间窗兜底与脏行
 * ------------------------------------------------------------------ */

test('排台侧不按 date 过滤时，按时间窗兜底（别的日子不混进来）', async () => {
  const { fetch } = stubFetch([
    {
      status: 200,
      body: [
        EN_ROW,
        { ...EN_ROW, caseId: 'TK20261126001', encounterNo: 'ZY20261126001', scheduledAt: '2026-11-26 08:30:00' },
      ],
    },
  ]);
  const result = await makeAdapter(fetch).fetchCases(RANGE);

  assert.equal(result.cases.length, 1);
  assert.equal(result.cases[0]!.case_id, 'TK20261125001');
});

test('单行坏：其余行照常读入，坏行降级留痕（不整批丢）', async () => {
  const { fetch } = stubFetch([
    {
      status: 200,
      body: [
        EN_ROW,
        { ...EN_ROW, caseId: 'TK20261125002', encounterNo: 'ZY20261125002', caseStatus: '不存在的状态' },
      ],
    },
  ]);
  const result = await makeAdapter(fetch).fetchCases(RANGE);

  assert.equal(result.source_restricted, false);
  assert.equal(result.cases.length, 1);
  assert.equal(result.degraded.length, 1);
  assert.equal(result.degraded[0]!.code, 'CASE_ROW_BAD_STATUS');
  assert.equal(result.degraded[0]!.row_number, 2);
});

test('令牌不出现在日志与诊断里（只落「本次是否带凭据」这个布尔位）', async () => {  const lines: string[] = [];
  const logger = {
    log: () => {},
    debug: () => {},
    info: (event: string, fields?: Record<string, unknown>) => {
      lines.push(JSON.stringify({ event, fields }));
    },
    warn: (event: string, fields?: Record<string, unknown>) => {
      lines.push(JSON.stringify({ event, fields }));
    },
    error: () => {},
  };
  const { fetch } = stubFetch([{ status: 200, body: [EN_ROW] }]);
  const adapter = new SchedulingApiAdapter({ env: ENV, fetchImpl: fetch, logger, sleep: async () => {} });
  const result = await adapter.fetchCases(RANGE);

  const diagnostics = diagnosticsOf(result);
  assert.equal(diagnostics.requests[0]!.authorized, true);
  assert.ok(!JSON.stringify(diagnostics).includes('tok-scheduling-abc123'));
  assert.ok(!lines.join('\n').includes('tok-scheduling-abc123'));
});

/* ------------------------------------------------------------------ *
 * 跨路相等：排台接口这一路与文件投递那一路读同一批事实
 * ------------------------------------------------------------------ */

test('跨路相等：排台接口读到的台次与文件投递读到的同一批事实逐字段相等', async () => {
  // 文件投递那一路：读真的 xlsx（tests/samples/delivery 里那份带现场毛病的导出件）。
  const fileAdapter = new SchedulingFileAdapter({
    env: { SCHEDULING_FILE_DIR: 'tests/samples/delivery' } as NodeJS.ProcessEnv,
  });
  const fileResult = await fileAdapter.fetchCases({
    from: '2026-11-25T00:00:00+08:00',
    to: '2026-11-25T23:59:59+08:00',
  });
  assert.equal(fileResult.source_restricted, false);
  assert.ok(fileResult.cases.length >= 1);

  // 排台接口那一路：同样的事实，厂商用英文驼峰列名返回。
  const { fetch } = stubFetch([{ status: 200, body: [EN_ROW] }]);
  const restResult = await makeAdapter(fetch).fetchCases(RANGE);
  assert.equal(restResult.source_restricted, false);

  // 两路走的是同一条归一化管线，产出的 CaseRecord 必须逐字段相等。
  assert.deepEqual(restResult.cases[0], fileResult.cases[0]);
});
