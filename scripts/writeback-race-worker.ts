/**
 * 写回并发演练的**子进程工作脚本**（测试用，不是产品功能）。
 *
 * 模拟一次真实的写回投递：打开同一个库文件 → 投递某一条队列行 →
 * 把结果打回 stdout（一行 JSON）。
 *
 * 两个这样的进程**同时**对同一版方案发起投递时，
 * 数据库的唯一键与事务保证只有一把真的把请求发出去；
 * 排台侧再按幂等键去重，最终只留一份方案。
 *
 * 用法：
 *   node scripts/writeback-race-worker.ts --db <库文件> --base-url <排台地址> \
 *     --token <令牌> --key plan/<台次号>/<版本> [--hold-ms <毫秒>]
 *
 * 凭据只从命令行参数与环境变量读，不写进库、不打印。
 */

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { WritebackClient } from '../server/src/writeback/client.ts';
import { WritebackQueue } from '../server/src/writeback/queue.ts';
import { PlanStateStore } from '../server/src/store/planStates.ts';
import { WritebackQueueStore } from '../server/src/store/writebackQueue.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..');

function parseArgs(argv: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag?.startsWith('--') && value !== undefined) {
      result[flag.slice(2)] = value;
      i += 1;
    }
  }
  return result;
}

/** 睡一小会儿（毫秒）：模拟「投递途中」的那段时间。 */
function sleep(ms: number): void {
  if (ms <= 0) return;
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

const args = parseArgs(process.argv.slice(2));
const dbPath = resolve(args.db ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db'));
const baseUrl = args['base-url'] ?? process.env.OR_SCHEDULING_BASE_URL ?? '';
const token = args.token ?? process.env.OR_SCHEDULING_TOKEN ?? '';
const key = (args.key ?? 'plan/TK20261124001/1').trim();
const holdMs = Number.parseInt(args['hold-ms'] ?? '0', 10);

const queueStore = new WritebackQueueStore({ path: dbPath });
const planStore = new PlanStateStore({ path: dbPath });
const client = new WritebackClient({ baseUrl, token, trustedRoot: baseUrl });
const queue = new WritebackQueue({ store: queueStore, client, planState: planStore });

try {
  // 先等一小会儿，让两个进程尽量撞在同一时刻（并发窗口更真实）。
  sleep(holdMs);
  const result = await queue.deliver(key);
  console.log(
    JSON.stringify({
      outcome: 'delivered',
      idempotency_key: result.idempotency_key,
      written_back: result.written_back,
      receipt_class: result.receipt_class,
      receipt_code: result.receipt_code,
      http_status: result.http_status,
      queue_state: result.queue_state,
      plan_status: result.plan_status,
    }),
  );
} catch (error) {
  console.log(
    JSON.stringify({
      outcome: 'refused',
      idempotency_key: key,
      code: (error as { code?: string }).code ?? 'UNKNOWN',
      message: (error as Error).message,
    }),
  );
  process.exitCode = 1;
} finally {
  queueStore.close();
  planStore.close();
}
