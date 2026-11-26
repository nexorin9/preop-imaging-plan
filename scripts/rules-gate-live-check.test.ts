/**
 * 条款闸口的端到端真实路径断言。
 *
 * 这一组守的是本任务最核心的工程事实：**闸口接在出站请求之前**。
 * 判不过时排台系统那边必须**一个请求都收不到**——
 * 不是「先发出去再撤回」，那样排台侧已经产生了一份不该存在的方案。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { makeNonConfirmingPlan, runGateLiveCheck } from './rules-gate-live-check.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CASE_SAMPLE = join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json');
const PLAN_SAMPLE = join(PROJECT_ROOT, 'tests', 'samples', 'plan-sample.json');

test('合规方案：闸口放行，真实 HTTP POST 打到排台系统并拿回执', async () => {
  const result = await runGateLiveCheck({
    planPath: PLAN_SAMPLE,
    casePath: CASE_SAMPLE,
    outPath: join(PROJECT_ROOT, 'reports', 'rules-gate-live-allowed.json'),
  });

  assert.equal(result.exit_code, 0, `命令行失败：${result.stderr}`);
  assert.equal(result.requests.length, 1, '合规方案应当发出 1 次请求');
  assert.equal(result.requests[0]?.method, 'POST');
  assert.equal(result.requests[0]?.url, '/api/v1/surgery-plans');
  assert.match(result.stdout, /条款闸口：R1 \/ R3 \/ R5 \/ R7 \/ R9 五条全过/);

  const report = JSON.parse(readFileSync(result.report_path, 'utf8')) as Record<string, unknown>;
  const rules = report.rules as Record<string, unknown>;
  assert.equal(rules.writable, true);
  const findings = rules.findings as Array<Record<string, unknown>>;
  assert.equal(findings.length, 5);
  assert.ok(findings.every((finding) => finding.verdict === 'satisfied'));
});

test('不合规方案：闸口拒判，排台系统一次请求都没收到', async () => {
  const badPlan = makeNonConfirmingPlan(PLAN_SAMPLE);
  const result = await runGateLiveCheck({
    planPath: badPlan,
    casePath: CASE_SAMPLE,
    outPath: join(PROJECT_ROOT, 'reports', 'rules-gate-live-rejected.json'),
  });

  assert.equal(result.exit_code, 1, '拒判时命令行应当以非 0 退出码收场');
  assert.equal(result.requests.length, 0, '被条款拦下时排台系统不得收到任何请求');
  assert.match(result.stderr, /条款闸口未通过/);
  assert.match(result.stderr, /R3/);
  // 依据指针要打出来：内审与质控要能追到「按哪条条款拒的」。
  assert.match(result.stderr, /国卫医发〔2018〕8号/);
  assert.match(result.stderr, /本次未发出请求/);

  const report = JSON.parse(readFileSync(result.report_path, 'utf8')) as Record<string, unknown>;
  assert.equal(report.mode, 'rejected_by_rules');
  assert.equal(report.result, null);
  const rules = report.rules as Record<string, unknown>;
  assert.equal(rules.writable, false);
  const findings = rules.findings as Array<Record<string, unknown>>;
  const r3 = findings.find((finding) => finding.rule_id === 'R3');
  assert.equal(r3?.verdict, 'rejected');
  assert.equal(r3?.error_code, 'RULE_R3_NOT_SURGEON');
  assert.ok(Array.isArray(r3?.basis) && (r3?.basis as string[]).length > 0);
  // 令牌不得出现在输出与报告里。
  assert.ok(!result.stdout.includes(result.token));
  assert.ok(!result.stderr.includes(result.token));
  assert.ok(!readFileSync(result.report_path, 'utf8').includes(result.token));
});
