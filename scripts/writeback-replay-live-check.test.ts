/**
 * 写回死信与人工重放的端到端演练断言（`npm run check:writeback-replay-live`）。
 *
 * 断言的是**现场会出事的地方**：
 * - 退避用尽后这一版确实躺在死信里，条目一条没丢；
 * - 人工重放带**同一把**幂等键（不产生第二份方案），拿到真回执才挂回台次；
 * - 复检四条（R1 / R3 / R5 / R7）逐条给出结论；
 * - 重放留痕：谁重放、何时、原错误码、新结果；
 * - 令牌不出现在命令行输出与报告里。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { runWritebackReplayLiveCheck } from './writeback-replay-live-check.ts';

test('端到端：退避用尽进死信 → 人工重放 → 挂回台次，重放带同一把幂等键', async () => {
  const result = await runWritebackReplayLiveCheck();

  // 4 轮队列投递 + 1 次死信查看 + 1 次重放，全部退出码 0。
  assert.deepEqual(result.exit_codes, [0, 0, 0, 0, 0, 0]);

  // 排台侧收到 5 次请求：方法、路径、凭据、幂等键逐条核对。
  assert.equal(result.requests.length, 5);
  for (const request of result.requests) {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/api/v1/surgery-plans');
    assert.equal(request.idempotencyKey, 'plan/TK20261124001/1');
    assert.equal(request.authorization, `Bearer ${result.token}`);
  }
  // 请求体逐字相同：重放送的是同一份方案，不产生第二份。
  const bodies = new Set(result.requests.map((request) => request.body));
  assert.equal(bodies.size, 1);
  const body = JSON.parse(result.requests[0].body) as Record<string, unknown>;
  assert.equal(body.case_id, 'TK20261124001');
  assert.equal(body.plan_version, 1);
  assert.equal((body.entries as unknown[]).length, 3);

  // 死信视图：这一版躺在死信里，最后错误码与重试次数说得清。
  const deadLetters = result.dead_letter_report as {
    dead_letter_count?: number;
    dead_letters?: Array<Record<string, unknown>>;
  } | null;
  assert.ok(deadLetters, '应当落盘死信查看报告');
  assert.equal(deadLetters.dead_letter_count, 1);
  const dead = deadLetters.dead_letters?.[0];
  assert.equal(dead?.case_id, 'TK20261124001');
  assert.equal(dead?.plan_version, 1);
  assert.equal(dead?.last_error_code, 'WRITEBACK_UPSTREAM');
  assert.equal(dead?.retry_count, 3);
  assert.equal(dead?.entry_count, 3);
  assert.match(String(dead?.entries_disposition), /原样保留|一条不丢/);

  // 重放报告：复检四条全过、拿到真回执、方案挂回台次。
  const report = result.report as {
    results?: Array<Record<string, unknown>>;
    precheck?: { passed?: boolean; findings?: Array<Record<string, unknown>> };
  } | null;
  assert.ok(report, '应当落盘重放报告');
  const replay = report.results?.[0];
  assert.equal(replay?.outcome, 'succeeded');
  assert.equal(replay?.written_back, true);
  assert.equal(replay?.receipt_code, 'RC-20261124-0210');
  assert.equal(replay?.http_status, 201);
  assert.equal(replay?.previous_error_code, 'WRITEBACK_UPSTREAM');
  assert.equal(replay?.plan_status, 'written_back');
  assert.equal(replay?.plan_status_before, 'write_failed');
  assert.equal(replay?.idempotency_key, 'plan/TK20261124001/1');
  const precheck = replay?.precheck as { passed?: boolean; findings?: Array<Record<string, unknown>> } | undefined;
  assert.equal(precheck?.passed, true);
  assert.deepEqual(
    precheck?.findings?.map((finding) => finding.rule_id),
    ['R1', 'R3', 'R5', 'R7'],
  );

  // 命令行输出是中文摘要，不是堆栈。
  const lastStdout = result.stdout[result.stdout.length - 1];
  assert.match(lastStdout, /重放/);
  assert.match(lastStdout, /已挂回台次/);
  assert.match(lastStdout, /RC-20261124-0210/);
  assert.equal(lastStdout.includes('at Object.'), false);

  // 令牌不出现在命令行输出与报告里。
  assert.equal(result.stdout.join('\n').includes(result.token), false);
  assert.equal(JSON.stringify(report).includes(result.token), false);
});
