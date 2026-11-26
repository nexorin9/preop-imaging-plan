/**
 * 排台正式接口（REST）适配器的端到端真实路径断言。
 *
 * 守的是四件事：
 * 1. **凭据只走环境变量**：排台地址与 Bearer 令牌只经环境变量传给子进程，
 *    替身服务收到带令牌的请求，而令牌不出现在命令行回显、报告产物与错误输出里；
 * 2. **真实 HTTP 协议**：请求真的打到 `/api/v1/surgery-cases`，带 `date` 与分页参数；
 * 3. **两种响应形状 + 中英混用列名**：归一后与只读视图 / 文件投递两路逐字段相等；
 * 4. **失败路径各有各的落点**：401 / 5xx / 响应认不出，错误码与建议动作不能压成一句「读不到」。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  LIVE_DAY,
  LIVE_TOKEN,
  LIVE_SCENARIOS,
  runRestAdapterLiveCheck,
} from './rest-adapter-live-check.ts';

interface LiveReport {
  source_restricted: boolean;
  restriction: {
    code: string;
    badge: string;
    message: string;
    action: string;
    fallback_source: string;
    original_error_code: number | null;
  } | null;
  cases: Array<{
    case_id: string;
    encounter_no: string;
    patient_id: string;
    dept_code: string;
    body_part: string;
    scheduled_at: string;
    surgeon_name: string;
    status: string;
  }>;
  degraded: Array<{ row_number: number; code: string; reason: string }>;
  diagnostics: {
    base_url: string;
    endpoint: string;
    requests: Array<{ url: string; status: number | null; authorized: boolean }>;
    request_count: number;
    pages_fetched: number;
    shape: string | null;
    wrapper_key: string | null;
    reported_total: number | null;
    empty: boolean;
    empty_state: string | null;
    retry_count: number;
  };
}

test('排台接口取数：环境变量地址与令牌 → 真实 HTTP → 归一成 CaseRecord，形状 / 分页 / 失败路径逐条落到预期', async () => {
  const results = await runRestAdapterLiveCheck();
  const byScenario = new Map(results.map((result) => [result.scenario, result]));

  // —— 场景一：分页包装 + 英文列名 ——
  const paged = byScenario.get('分页包装（{items,total}）· 英文列名');
  assert.ok(paged);
  assert.equal(paged.exit_code, 0, `命令行失败：${paged.stderr}`);
  const pagedReport = paged.report as unknown as LiveReport;
  assert.ok(pagedReport);
  assert.equal(pagedReport.source_restricted, false);
  assert.equal(pagedReport.cases.length, 2);
  assert.equal(pagedReport.cases[0]!.case_id, 'TK20261125001');
  assert.equal(pagedReport.cases[0]!.encounter_no, 'ZY20261125001');
  assert.equal(pagedReport.cases[0]!.scheduled_at, '2026-11-25T08:30:00+08:00');
  assert.equal(pagedReport.cases[0]!.status, 'scheduled');
  assert.equal(pagedReport.cases[0]!.surgeon_name, '张一鸣');
  assert.equal(pagedReport.cases[1]!.case_id, 'TK20261125002');

  // 真的按 total 翻了页：请求带 page=1 与 page=2。
  assert.equal(pagedReport.diagnostics.pages_fetched, 2);
  assert.equal(pagedReport.diagnostics.reported_total, 2);
  assert.equal(pagedReport.diagnostics.shape, 'paginated');
  assert.equal(pagedReport.diagnostics.wrapper_key, 'items');
  const pages = pagedReport.diagnostics.requests.map((request) =>
    new URL(request.url).searchParams.get('page'),
  );
  assert.deepEqual(pages, ['1', '2']);

  // 凭据位：替身服务收到了带 Bearer 令牌的请求；诊断里只落「是否带凭据」。
  assert.ok(paged.requests.length >= 2);
  for (const request of paged.requests) {
    assert.equal(request.authorization, `Bearer ${LIVE_TOKEN}`);
  }
  for (const request of pagedReport.diagnostics.requests) {
    assert.equal(request.authorized, true);
  }

  // —— 场景二：顶层数组 + 中文列名 ——
  const array = byScenario.get('顶层数组 · 中文列名');
  assert.ok(array);
  assert.equal(array.exit_code, 0, `命令行失败：${array.stderr}`);
  const arrayReport = array.report as unknown as LiveReport;
  assert.equal(arrayReport.source_restricted, false);
  assert.equal(arrayReport.cases.length, 1);
  assert.equal(arrayReport.cases[0]!.case_id, 'TK20261125001');
  assert.equal(arrayReport.cases[0]!.encounter_no, 'ZY20261125001');
  assert.equal(arrayReport.cases[0]!.patient_id, 'P000123');
  assert.equal(arrayReport.cases[0]!.dept_code, 'ORTHO');
  assert.equal(arrayReport.cases[0]!.body_part, 'FEMUR_NECK');
  assert.equal(arrayReport.cases[0]!.scheduled_at, '2026-11-25T08:30:00+08:00');
  assert.equal(arrayReport.cases[0]!.status, 'scheduled');
  assert.equal(arrayReport.diagnostics.shape, 'array');

  // 中英两种列名写法，归一后逐字段相等（与只读视图 / 文件投递两路同一批事实）。
  assert.deepEqual(arrayReport.cases[0], pagedReport.cases[0]);

  // —— 场景三：空结果不是错误 ——
  const empty = byScenario.get('当天没有排台（空结果不是错误）');
  assert.ok(empty);
  assert.equal(empty.exit_code, 0, `命令行失败：${empty.stderr}`);
  const emptyReport = empty.report as unknown as LiveReport;
  assert.equal(emptyReport.source_restricted, false);
  assert.equal(emptyReport.cases.length, 0);
  assert.equal(emptyReport.diagnostics.empty, true);
  assert.ok(emptyReport.diagnostics.empty_state!.includes(LIVE_DAY));
  assert.ok(empty.stdout.includes('空态'));

  // —— 场景四：401 明确提示重新授权 ——
  const unauthorized = byScenario.get('401 未授权');
  assert.ok(unauthorized);
  assert.equal(unauthorized.exit_code, 1);
  const unauthorizedReport = unauthorized.report as unknown as LiveReport;
  assert.equal(unauthorizedReport.source_restricted, true);
  assert.equal(unauthorizedReport.restriction!.code, 'SCHEDULING_API_UNAUTHORIZED');
  assert.equal(unauthorizedReport.restriction!.badge, '需重新授权');
  assert.equal(unauthorizedReport.restriction!.fallback_source, 'scheduling_xlsx');
  assert.ok(unauthorizedReport.restriction!.action.includes('重新签发'));
  assert.ok(unauthorized.stdout.includes('来源受限'));

  // —— 场景五：5xx 交重试，仍失败才报来源受限 ——
  const serverError = byScenario.get('5xx 排台侧报错');
  assert.ok(serverError);
  assert.equal(serverError.exit_code, 1);
  const serverErrorReport = serverError.report as unknown as LiveReport;
  assert.equal(serverErrorReport.restriction!.code, 'SCHEDULING_API_SERVER_ERROR');
  assert.equal(serverErrorReport.restriction!.original_error_code, 503);
  // 重试一次（首投 + 1 次重试）。
  assert.equal(serverErrorReport.diagnostics.retry_count, 1);

  // —— 场景六：响应认不出 ——
  const html = byScenario.get('响应认不出（HTML 错误页）');
  assert.ok(html);
  assert.equal(html.exit_code, 1);
  const htmlReport = html.report as unknown as LiveReport;
  assert.equal(htmlReport.restriction!.code, 'SCHEDULING_API_BAD_RESPONSE');

  // —— 令牌不出现在任何一处回显里 ——
  for (const result of results) {
    assert.ok(!result.stdout.includes(LIVE_TOKEN), `${result.scenario} 的命令行回显里出现了令牌`);
    assert.ok(!result.stderr.includes(LIVE_TOKEN), `${result.scenario} 的错误输出里出现了令牌`);
    assert.ok(
      !JSON.stringify(result.report ?? {}).includes(LIVE_TOKEN),
      `${result.scenario} 的报告产物里出现了令牌`,
    );
  }

  // —— 场景表本身是六条，别悄悄少了 ——
  assert.equal(LIVE_SCENARIOS.length, 6);
});
