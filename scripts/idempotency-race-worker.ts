/**
 * 并发幂等演练的**子进程工作脚本**（测试用，不是产品功能）。
 *
 * 模拟一次真实的方案提交请求的生命周期：
 *   ① 占用幂等键 → ② 写版本内容（这里用一段等待代替耗时业务写）→
 *   ③ 落首次结果。
 *
 * 两个这样的进程**同时**对同一个台次同一版本发起提交时，
 * 数据库的唯一索引保证只有一个走到 ②，另一个在 ① 处读到既有记录并回放首次结果。
 *
 * 用法：
 *   node scripts/idempotency-race-worker.ts --db <库文件> --case-id <台次号> \
 *     --plan-version <n> --actor <工号> --hold-ms <毫秒>
 *
 * 输出一行 JSON 到 stdout（便于父进程解析）。
 */

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { digestPlanEntries } from '../server/src/domain/planVersion.ts';
import type { PlanEntry } from '../server/src/domain/types.ts';
import { PlanIdempotencyStore } from '../server/src/store/planIdempotency.ts';
import { PlanStateStore } from '../server/src/store/planStates.ts';
import { PlanVersionStore } from '../server/src/store/planVersions.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..');

const SERIES_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001';
const SOP_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001.12';

function buildEntry(): PlanEntry {
  return {
    param_name: '病灶长径',
    value: 88,
    unit: 'mm',
    tool_name: 'length',
    study_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750000001',
    series_instance_uid: SERIES_UID,
    sop_instance_uid: SOP_UID,
    frame_number: 12,
    granularity: 'instance',
    note: '',
    measurement_id: 'M001',
    revision: 1,
    geometry: { length: 88 },
    basis_refs: [],
  };
}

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

function sleepSync(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

const args = parseArgs(process.argv.slice(2));
const dbPath = resolve(args.db ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db'));
const caseId = (args['case-id'] ?? 'TK20261124001').trim();
const planVersion = Number.parseInt(args['plan-version'] ?? '1', 10);
const actor = (args.actor ?? 'D0017').trim();
const holdMs = Number.parseInt(args['hold-ms'] ?? '400', 10);

const idempotency = new PlanIdempotencyStore({ path: dbPath, wait_timeout_ms: 10000 });
const versionStore = new PlanVersionStore({ path: dbPath });
const stateStore = new PlanStateStore({ path: dbPath });

try {
  const entries = [buildEntry()];
  const digest = digestPlanEntries(entries);
  const at = new Date().toISOString();

  const claim = idempotency.claimPlanSubmission({
    case_id: caseId,
    plan_version: planVersion,
    content_digest: digest,
    actor,
    at,
  });

  if (claim.duplicate) {
    // 撞上同键的另一次提交：不写第二份，回放首次结果。
    console.log(
      JSON.stringify({
        outcome: 'duplicate',
        idempotency_key: claim.record.idempotency_key,
        first_result: claim.first_result,
        version_rows: versionStore.countVersions(caseId),
      }),
    );
  } else {
    // 首次占用：模拟耗时业务写，再落版本内容与首次结果。
    sleepSync(holdMs);
    const submitted = versionStore.submitVersion({
      case_id: caseId,
      plan_version: planVersion,
      entries,
      actor,
      at,
    });
    stateStore.ensurePlan(caseId, submitted.record.plan_version);
    idempotency.completePlanSubmission(claim.record.idempotency_key, {
      case_id: caseId,
      plan_version: planVersion,
      idempotency_key: claim.record.idempotency_key,
      status: 'draft',
      status_label: '草稿',
      receipt_code: null,
      confirmed_by: null,
      confirmed_at: null,
      created_by: actor,
      created_at: at,
      entry_count: entries.length,
    });
    console.log(
      JSON.stringify({
        outcome: 'first',
        idempotency_key: claim.record.idempotency_key,
        version_rows: versionStore.countVersions(caseId),
      }),
    );
  }
} catch (error) {
  console.log(
    JSON.stringify({
      outcome: 'error',
      code: (error as { code?: string }).code ?? 'UNKNOWN',
      message: (error as Error).message,
    }),
  );
  process.exitCode = 1;
} finally {
  versionStore.close();
  stateStore.close();
  idempotency.close();
}
