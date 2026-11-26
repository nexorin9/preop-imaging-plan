/**
 * 写回安全回归的**真实进程演练**的断言。
 *
 * 跑三场事故，每场都有可核对的结论：
 *   1. 同键并发 —— 两个真实进程同时投递同一版方案，排台侧只留一份方案；
 *   2. 中断续跑 —— 写回进程在请求途中被 `SIGKILL`，重启后接回队列，
 *      重投仍带同一把幂等键，排台侧仍只有一份方案；
 *   3. 重复投递 —— 同一份台次数据投递两遍，台次 / 方案 / 队列行都只有一份。
 *
 * 断言里刻意不出现令牌：令牌只从环境变量进子进程，不进报告也不进输出。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { runWritebackSafetyLiveCheck } from './writeback-safety-live-check.ts';

test('写回安全演练：同键并发 / 中断续跑 / 重复投递三场事故都不产生第二份方案', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'preop-writeback-safety-live-test-'));
  try {
    const result = await runWritebackSafetyLiveCheck({
      dir,
      reportPath: join(dir, 'writeback-safety-live.json'),
    });

    /* ---- 演练 A：同键并发 ---- */
    assert.ok(result.concurrent, '同键并发演练必须有结果');
    assert.equal(
      result.concurrent.plans_at_scheduling,
      1,
      '两个进程并发投递同一版方案，排台侧只能留下一份方案',
    );
    assert.equal(result.concurrent.queue_rows, 1, '队列只能有一行');
    assert.ok(
      result.concurrent.idempotency_keys.every((key) => key === 'plan/TK20261124001/1'),
      '所有出站请求必须带同一把幂等键',
    );
    assert.ok(result.concurrent.requests >= 1, '至少要真的发出去一次');
    assert.equal(result.concurrent.plan_status, 'written_back', '方案最终必须挂回台次');
    assert.equal(
      result.concurrent.written_back_transitions,
      1,
      '方案状态只允许推进一次「已写回」',
    );

    /* ---- 演练 B：中断续跑 ---- */
    assert.ok(result.crash_resume, '中断续跑演练必须有结果');
    assert.equal(result.crash_resume.killed, true, '必须真的把写回进程杀掉');
    assert.equal(
      result.crash_resume.queue_state_after_crash,
      'retrying',
      '崩溃现场：队列行停在「投递中」',
    );
    assert.equal(result.crash_resume.attempt_count_after_crash, 1, '占用已提交、结果没写回');
    assert.equal(result.crash_resume.entry_count_after_crash, 3, '条目一条都不许丢');
    assert.equal(result.crash_resume.payload_kept, true, '载荷必须原样留着');
    assert.equal(
      result.crash_resume.plans_at_scheduling,
      1,
      '崩溃前请求已经送到排台侧，重投不得产生第二份方案',
    );
    assert.equal(result.crash_resume.restart_exit_code, 0, '重启后那一轮必须跑通');
    assert.equal(result.crash_resume.recovery_audit_rows, 1, '续跑必须留一行审计');
    assert.equal(result.crash_resume.queue_state_after_restart, 'succeeded', '重启后这一版挂回台次');
    assert.equal(result.crash_resume.plan_status_after_restart, 'written_back');
    assert.equal(result.crash_resume.restart_requests, 2, '崩溃那次 + 重启那次，一共两次请求');
    assert.deepEqual(
      result.crash_resume.idempotency_keys,
      ['plan/TK20261124001/1', 'plan/TK20261124001/1'],
      '两次请求带的是同一把幂等键',
    );

    /* ---- 演练 C：重复投递 ---- */
    assert.ok(result.duplicate_delivery, '重复投递演练必须有结果');
    assert.equal(result.duplicate_delivery.first_exit_code, 0);
    assert.equal(result.duplicate_delivery.second_exit_code, 0);
    assert.equal(
      result.duplicate_delivery.second_first_enqueue,
      false,
      '第二次投递不得新建队列行',
    );
    assert.match(result.duplicate_delivery.second_stdout, /重复投递/);
    assert.equal(result.duplicate_delivery.queue_rows, 1, '队列只能有一行');
    assert.equal(result.duplicate_delivery.plans_at_scheduling, 1, '排台侧只能有一份方案');
    assert.equal(result.duplicate_delivery.requests, 1, '重复投递不得再发一次请求');

    /* ---- 报告落盘 + 令牌不外泄 ---- */
    const report = readFileSync(result.report_path, 'utf8');
    assert.ok(report.includes('crash_resume'), '报告必须落盘');
    assert.ok(!report.includes('safety-live-token'), '令牌不得出现在报告里');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
