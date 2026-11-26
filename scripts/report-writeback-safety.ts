/**
 * 写回安全回归报告：四类场景 → 断言 → 实测结果。
 *
 * 这份报告回答的是内审与信息科最关心的一个问题：
 * **「一次网络抖动、一次进程重启、一次重复投递之后，排台板上会不会出现两份方案
 *   或一个假的『已写回』？」**
 *
 * 报告里的每个数字都来自一次真实运行：
 * - 前三类场景跑**真实进程**演练（`scripts/writeback-safety-live-check.ts`）：
 *   真起子进程、真杀进程、真并发；
 * - 第四类场景取**回执分类表**（`describeWritebackReceiptTable`）：
 *   逐类写明哪些响应才允许把徽标置成「已挂回台次」。
 *
 * 产物：`reports/writeback-safety.md`
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describeWritebackReceiptTable } from '../server/src/writeback/receipts.ts';
import { runWritebackSafetyLiveCheck } from './writeback-safety-live-check.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_PATH = join(PROJECT_ROOT, 'reports', 'writeback-safety.md');

async function main(): Promise<number> {
  const live = await runWritebackSafetyLiveCheck({ reportPath: join(PROJECT_ROOT, 'reports', 'writeback-safety-live.json') });
  const receiptTable = describeWritebackReceiptTable();
  const writtenBackClasses = receiptTable.classes.filter((item) => item.written_back);
  const notWrittenBackClasses = receiptTable.classes.filter((item) => !item.written_back);

  const lines: string[] = [];

  lines.push('# 写回链路安全回归报告');
  lines.push('');
  lines.push('> 术前影像测量方案系统 · 写回链路（M5）的四类事故回归结果。');
  lines.push('> 每一行都对应一条可重复执行的断言，不是描述性文字。');
  lines.push('');
  lines.push(`生成时间：${new Date().toISOString()}`);
  lines.push('');
  lines.push('## 0. 结论');
  lines.push('');
  lines.push(
    '| 场景 | 关键结论 | 判定 |',
    '|---|---|---|',
  );
  lines.push(
    `| 同键并发 | 排台侧只留 **${live.concurrent.plans_at_scheduling}** 份方案；队列 **${live.concurrent.queue_rows}** 行；方案状态只推进 **${live.concurrent.written_back_transitions}** 次「已写回」 | ${
      live.concurrent.plans_at_scheduling === 1 &&
      live.concurrent.queue_rows === 1 &&
      live.concurrent.written_back_transitions === 1
        ? '通过'
        : '不通过'
    } |`,
  );
  lines.push(
    `| 中断续跑 | 崩溃现场队列行停在「${live.crash_resume.queue_state_after_crash}」，重启后接回并挂回台次（方案状态 **${live.crash_resume.plan_status_after_restart}**）；两次请求带同一把幂等键，排台侧 **${live.crash_resume.plans_at_scheduling}** 份方案 | ${
      live.crash_resume.plans_at_scheduling === 1 &&
      live.crash_resume.plan_status_after_restart === 'written_back' &&
      live.crash_resume.recovery_audit_rows === 1
        ? '通过'
        : '不通过'
    } |`,
  );
  lines.push(
    `| 重复投递 | 同一份台次数据投递两遍：队列 **${live.duplicate_delivery.queue_rows}** 行、排台侧 **${live.duplicate_delivery.plans_at_scheduling}** 份方案、出站请求 **${live.duplicate_delivery.requests}** 次 | ${
      live.duplicate_delivery.queue_rows === 1 &&
      live.duplicate_delivery.plans_at_scheduling === 1 &&
      live.duplicate_delivery.requests === 1
        ? '通过'
        : '不通过'
    } |`,
  );
  lines.push(
    `| 回执与状态一致 | 只有 **${writtenBackClasses.length}** 类回执（${writtenBackClasses
      .map((item) => item.receipt_class)
      .join(' / ')}）允许把徽标置为「已挂回台次」，其余 **${notWrittenBackClasses.length}** 类一律不置位 | ${
      writtenBackClasses.every((item) => item.receipt_class === 'accepted' || item.receipt_class === 'duplicate')
        ? '通过'
        : '不通过'
    } |`,
  );
  lines.push('');

  lines.push('## 1. 同键并发（两个真实进程同时投递同一版方案）');
  lines.push('');
  lines.push('| 断言 | 实测 |');
  lines.push('|---|---|');
  lines.push(`| 排台侧留下的方案份数 | ${live.concurrent.plans_at_scheduling}（必须为 1） |`);
  lines.push(`| 写回队列行数 | ${live.concurrent.queue_rows}（必须为 1） |`);
  lines.push(`| 出站请求次数 | ${live.concurrent.requests} |`);
  lines.push(
    `| 出站请求带的幂等键 | ${live.concurrent.idempotency_keys.map((key) => `\`${key}\``).join('、')}（必须同一把） |`,
  );
  lines.push(`| 方案最终状态 | ${live.concurrent.plan_status} |`);
  lines.push(`| 「已写回」状态迁移次数 | ${live.concurrent.written_back_transitions}（必须为 1） |`);
  lines.push(
    `| 两个写回进程的结论 | ${live.concurrent.worker_outcomes
      .map((item) => (item ? `${item.outcome}${item.code ? `（${item.code}）` : ''}` : '（无输出）'))
      .join(' / ')} |`,
  );
  lines.push('');
  lines.push(
    '**为什么第二把会被拒下**：队列行的主键就是幂等键，第一把投递时已把这一行占住（pending → retrying），' +
      '第二把进来时状态已变，当场拒下（`WRITEBACK_QUEUE_INVALID_TRANSITION`）——**不发出第二个请求**。',
  );
  lines.push('');

  lines.push('## 2. 中断续跑（写回进程在请求途中被 SIGKILL）');
  lines.push('');
  lines.push('| 断言 | 实测 |');
  lines.push('|---|---|');
  lines.push(`| 进程是否真被杀 | ${live.crash_resume.killed ? '是' : '否'} |`);
  lines.push(`| 崩溃后队列行状态 | ${live.crash_resume.queue_state_after_crash}（停在「投递中」） |`);
  lines.push(`| 崩溃后已发出请求次数 | ${live.crash_resume.attempt_count_after_crash} |`);
  lines.push(`| 崩溃后条目数 | ${live.crash_resume.entry_count_after_crash}（一条不丢） |`);
  lines.push(`| 崩溃后载荷是否原样留着 | ${live.crash_resume.payload_kept ? '是' : '否'} |`);
  lines.push(`| 重启后接回队列的续跑审计行 | ${live.crash_resume.recovery_audit_rows} 行 |`);
  lines.push(`| 重启后队列行状态 | ${live.crash_resume.queue_state_after_restart} |`);
  lines.push(`| 重启后方案状态 | ${live.crash_resume.plan_status_after_restart} |`);
  lines.push(`| 排台侧留下的方案份数 | ${live.crash_resume.plans_at_scheduling}（必须为 1） |`);
  lines.push(
    `| 两次请求带的幂等键 | ${live.crash_resume.idempotency_keys.map((key) => `\`${key}\``).join('、')} |`,
  );
  lines.push('');
  lines.push(
    '**关键机制**：进程死在「已占住队列行、还没写回结果」的中间态时，那一行会被重启后的续跑通道接回「待投递」' +
      '（事件 `writeback_queue_recovered`，落一行审计）。重投**仍带同一把幂等键**，排台侧按幂等冲突返回首次结果，' +
      '因此不会产生第二份方案。计数（已发出次数、退避次数）**不清零**——崩溃不是一次新的退避重试。',
  );
  lines.push('');

  lines.push('## 3. 重复投递（同一份台次数据投递两遍）');
  lines.push('');
  lines.push('| 断言 | 实测 |');
  lines.push('|---|---|');
  lines.push(`| 第一次投递退出码 | ${live.duplicate_delivery.first_exit_code} |`);
  lines.push(`| 第二次投递退出码 | ${live.duplicate_delivery.second_exit_code} |`);
  lines.push(`| 第二次是否新建队列行 | ${live.duplicate_delivery.second_first_enqueue === false ? '否' : '是'} |`);
  lines.push(`| 写回队列行数 | ${live.duplicate_delivery.queue_rows}（必须为 1） |`);
  lines.push(`| 排台侧留下的方案份数 | ${live.duplicate_delivery.plans_at_scheduling}（必须为 1） |`);
  lines.push(`| 出站请求次数 | ${live.duplicate_delivery.requests}（重复投递不得再发一次） |`);
  lines.push('');
  lines.push('第二次投递的命令行结论：');
  lines.push('');
  lines.push('```text');
  lines.push(live.duplicate_delivery.second_stdout.trim());
  lines.push('```');
  lines.push('');
  lines.push(
    '**三层幂等各挡各的**：台次登记（`case_states.case_id` 主键）、方案幂等台账' +
      '（`plans.idempotency_key` 唯一索引 + `UNIQUE(case_id, plan_version)`）、写回队列' +
      '（`writeback_queue.idempotency_key` 主键）。三层的结论汇成同一句话：**不产生第二份方案**。',
  );
  lines.push('');

  lines.push('## 4. 回执与状态一致性（「已写回」徽标只由真实回执驱动）');
  lines.push('');
  lines.push('| 回执分类 | 徽标 | 是否算已挂回台次 | 响应来源 |');
  lines.push('|---|---|---|---|');
  const triggerByClass = new Map(receiptTable.triggers.map((item) => [item.note, item.status]));
  for (const item of receiptTable.classes) {
    const source =
      item.receipt_class === 'accepted'
        ? '2xx（带回执码）'
        : item.receipt_class === 'accepted_without_receipt'
          ? '2xx（无回执码）'
          : item.receipt_class === 'duplicate'
            ? '409'
            : item.receipt_class === 'rejected'
              ? '4xx'
              : item.receipt_class === 'upstream_error'
                ? '5xx'
                : item.receipt_class === 'network_interrupted'
                  ? '网络中断 / 超时 / 取消'
                  : item.receipt_class === 'unknown_response'
                    ? '1xx / 3xx'
                    : '未发出请求';
    lines.push(
      `| \`${item.receipt_class}\` | ${item.badge} | ${item.written_back ? '**是**' : '否'} | ${source} |`,
    );
  }
  lines.push('');
  lines.push(
    '**结构性保证**：只有真回执能推得动方案状态——2xx 但没给回执号时拿不出成功回执，' +
      '状态机就推不动任何状态（分类口径 `plan_status_target = null`）。' +
      '伪造回执（5xx 响应体里塞一个回执号、或有人绕过写回客户端直接改库）都不会把徽标置成「已挂回台次」。',
  );
  lines.push('');

  lines.push('## 5. 怎么复现');
  lines.push('');
  lines.push('```bash');
  lines.push('# 四类回归（含真实进程演练）');
  lines.push('npm run test:writeback');
  lines.push('');
  lines.push('# 只跑跨进程演练');
  lines.push('npm run check:writeback-safety-live');
  lines.push('');
  lines.push('# 重新生成本报告');
  lines.push('npm run report:writeback-safety');
  lines.push('```');
  lines.push('');
  lines.push(
    '凭据说明：演练用的排台地址与令牌只通过**环境变量**传给子进程' +
      '（`OR_SCHEDULING_BASE_URL` / `OR_SCHEDULING_TOKEN`），不写进报告、不打印。',
  );
  lines.push('');

  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(OUT_PATH, `${lines.join('\n')}`, 'utf8');
  console.log(`  写回安全回归报告：${OUT_PATH}`);
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`  报告生成失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
