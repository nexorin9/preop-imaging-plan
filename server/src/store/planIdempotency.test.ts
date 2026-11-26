/**
 * 幂等键与重复提交去重的断言（R9：同台次同版本重复提交不得产生第二份方案）。
 *
 * 这一组测试盯四件事：
 *
 * 1. **键由台次与版本共同决定**：请求体自由指定别的键当场被拒；
 * 2. **同键重投回放首次结果**：包括首次的回执码与确认时间——不是回放一个空壳；
 * 3. **并发重投只有一个写成功**：数据库唯一索引 + 事务保证，另一个读既有记录；
 * 4. **台次上确实只有一份方案**：可查询验证（版本链 1 版 / 条目 1 条 / 台账 1 行）。
 *
 * 第 3 条用**两个真实子进程**同时提交来验：同一进程里两次调用会被事件循环串行化，
 * 证明不了「两个请求并发到达」这件事；子进程各有各的 SQLite 连接，才是真并发。
 *
 * 三个 store 必须落在**同一个库文件**里（`store/db.ts` 的路径解析是唯一真源），
 * 所以这里用临时文件而不是内存库——`:memory:` 每个连接一份库，几个 store 会对不上。
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { PlanIdempotencyError } from '../domain/idempotency.ts';
import {
  assertIdempotencyKeyMatches,
  buildPlanIdempotencyKey,
} from '../domain/idempotency.ts';
import { PlanVersionError } from '../domain/planVersion.ts';
import type { PlanEntry } from '../domain/types.ts';
import { DatabaseSync } from 'node:sqlite';
import { PlanIdempotencyStore } from './planIdempotency.ts';
import { PlanStateStore } from './planStates.ts';
import { submitPlanVersion } from './planVersionFlow.ts';
import { PlanVersionStore } from './planVersions.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..', '..', '..');
const WORKER = join(PROJECT_ROOT, 'scripts', 'idempotency-race-worker.ts');

const CASE_ID = 'TK20261124001';
const SERIES_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001';
const SOP_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001.12';
const AT = '2026-11-24T09:00:00+08:00';

function entry(overrides: Partial<PlanEntry> = {}): PlanEntry {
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
    ...overrides,
  };
}

interface Stores {
  versionStore: PlanVersionStore;
  stateStore: PlanStateStore;
  idempotency: PlanIdempotencyStore;
  dir: string;
  path: string;
}

function newStores(): Stores {
  const dir = mkdtempSync(join(tmpdir(), 'preop-idempotency-'));
  const path = join(dir, 'plan-idempotency.db');
  return {
    versionStore: new PlanVersionStore({ path, now: () => AT }),
    stateStore: new PlanStateStore({ path, now: () => AT }),
    idempotency: new PlanIdempotencyStore({ path, now: () => AT }),
    dir,
    path,
  };
}

function closeStores(stores: Stores): void {
  stores.versionStore.close();
  stores.stateStore.close();
  stores.idempotency.close();
  rmSync(stores.dir, { recursive: true, force: true });
}

/** 起一个并发演练子进程。 */
function runWorker(path: string, holdMs: number): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      [
        WORKER,
        '--db',
        path,
        '--case-id',
        CASE_ID,
        '--plan-version',
        '1',
        '--actor',
        'D0017',
        '--hold-ms',
        String(holdMs),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      if (code !== 0) {
        rejectPromise(new Error(`并发演练子进程退出码 ${String(code)}：${stderr}`));
        return;
      }
      try {
        resolvePromise(JSON.parse(stdout.trim()) as Record<string, unknown>);
      } catch (error) {
        rejectPromise(new Error(`并发演练子进程输出不是 JSON：${stdout}（${String(error)}）`));
      }
    });
  });
}

test('幂等键口径：派生键 = plan/{台次号}/{正整数版本号}（键口径的详细断言见 domain/idempotency.test.ts）', () => {
  assert.equal(buildPlanIdempotencyKey(CASE_ID, 3), 'plan/TK20261124001/3');
  assert.equal(buildPlanIdempotencyKey(`  ${CASE_ID}  `, 1), 'plan/TK20261124001/1');
});

test('键不接受请求体自由指定：带错键当场拒（对不上 → MISMATCH，形态不合 → INVALID）', () => {
  // 与台次 / 版本对不上：拒。
  assert.throws(
    () =>
      assertIdempotencyKeyMatches({
        case_id: CASE_ID,
        plan_version: 2,
        provided_key: 'plan/TK20261124001/3',
      }),
    (error: unknown) =>
      error instanceof PlanIdempotencyError && error.code === 'PLAN_IDEMPOTENCY_KEY_MISMATCH',
  );
  // 形态就不合：拒。
  assert.throws(
    () =>
      assertIdempotencyKeyMatches({
        case_id: CASE_ID,
        plan_version: 2,
        provided_key: '随手写的键',
      }),
    (error: unknown) =>
      error instanceof PlanIdempotencyError && error.code === 'PLAN_IDEMPOTENCY_KEY_INVALID',
  );
});

test('同键顺序重投：回放首次结果（含首次回执码与确认时间），不新建第二份', () => {
  const stores = newStores();
  try {
    const first = stores.idempotency.claimPlanSubmission({
      case_id: CASE_ID,
      plan_version: 1,
      content_digest: 'digest-A',
      actor: 'D0017',
      at: AT,
    });
    assert.equal(first.first_claim, true);
    assert.equal(first.duplicate, false);
    assert.equal(first.record.claim_state, 'pending');

    stores.idempotency.completePlanSubmission(first.record.idempotency_key, {
      case_id: CASE_ID,
      plan_version: 1,
      idempotency_key: first.record.idempotency_key,
      status: 'draft',
      status_label: '草稿',
      receipt_code: null,
      confirmed_by: null,
      confirmed_at: null,
      created_by: 'D0017',
      created_at: AT,
      entry_count: 1,
    });
    // 写回拿到真实回执 + 术者本人确认：补进首次结果。
    stores.idempotency.attachReceipt(first.record.idempotency_key, {
      receipt_code: 'RC-20261125-0011',
      http_status: 200,
    });
    stores.idempotency.attachConfirmation(first.record.idempotency_key, {
      confirmed_by: 'D0017',
      confirmed_at: '2026-11-24T10:20:00+08:00',
    });

    const again = stores.idempotency.claimPlanSubmission({
      case_id: CASE_ID,
      plan_version: 1,
      content_digest: 'digest-A',
      actor: 'D0018',
      at: '2026-11-24T10:30:00+08:00',
    });
    assert.equal(again.duplicate, true);
    assert.equal(again.first_claim, false);
    assert.equal(again.record.idempotency_key, 'plan/TK20261124001/1');
    // 回放的是**首次**的结果，不是本次的。
    assert.equal(again.first_result?.receipt_code, 'RC-20261125-0011');
    assert.equal(again.first_result?.confirmed_by, 'D0017');
    assert.equal(again.first_result?.confirmed_at, '2026-11-24T10:20:00+08:00');
    assert.equal(again.first_result?.created_by, 'D0017');
    // 投递计数 +1，首次时间不动。
    assert.equal(again.record.submission_count, 2);
    assert.equal(again.record.first_seen_at, AT);
    assert.equal(again.record.last_seen_at, '2026-11-24T10:30:00+08:00');
    // 台账上仍然只有一行。
    assert.equal(stores.idempotency.countPlansByCase(CASE_ID), 1);
  } finally {
    closeStores(stores);
  }
});

test('同键重投后台次上只存在一份方案：版本链 1 版 / 条目 1 条 / 台账 1 行', () => {
  const stores = newStores();
  try {
    const options = { idempotency: stores.idempotency };
    const first = submitPlanVersion(
      stores.versionStore,
      stores.stateStore,
      { case_id: CASE_ID, entries: [entry()], actor: 'D0017', at: AT },
      options,
    );
    assert.equal(first.duplicate, false);
    assert.equal(first.idempotency_key, 'plan/TK20261124001/1');

    const again = submitPlanVersion(
      stores.versionStore,
      stores.stateStore,
      { case_id: CASE_ID, entries: [entry()], actor: 'D0017', at: '2026-11-24T09:05:00+08:00' },
      options,
    );
    assert.equal(again.duplicate, true);
    assert.equal(again.record.plan_version, 1);
    assert.equal(again.idempotency_key, 'plan/TK20261124001/1');
    assert.equal(again.first_result?.created_at, AT);

    // 可查询验证：这一台次上只有一份方案。
    assert.equal(stores.versionStore.countVersions(CASE_ID), 1);
    assert.equal(stores.versionStore.countEntries(CASE_ID), 1);
    assert.equal(stores.idempotency.countPlansByCase(CASE_ID), 1);
    assert.equal(stores.stateStore.countHistory(CASE_ID), 0);
  } finally {
    closeStores(stores);
  }
});

test('并发重投（两个独立连接同时占用同一键）：唯一索引挡住第二次插入，另一个读既有记录', () => {
  const stores = newStores();
  const second = new PlanIdempotencyStore({ path: stores.path, now: () => AT });
  try {
    const a = stores.idempotency.claimPlanSubmission({
      case_id: CASE_ID,
      plan_version: 1,
      content_digest: 'digest-A',
      actor: 'D0017',
      at: AT,
    });
    assert.equal(a.first_claim, true);
    stores.idempotency.completePlanSubmission(a.record.idempotency_key, {
      case_id: CASE_ID,
      plan_version: 1,
      idempotency_key: a.record.idempotency_key,
      status: 'draft',
      status_label: '草稿',
      receipt_code: 'RC-20261125-0011',
      confirmed_by: null,
      confirmed_at: null,
      created_by: 'D0017',
      created_at: AT,
      entry_count: 1,
    });

    // 第二个连接（另一个进程 / 另一个窗口的连接）：唯一索引挡住插入，读既有记录。
    const b = second.claimPlanSubmission({
      case_id: CASE_ID,
      plan_version: 1,
      content_digest: 'digest-A',
      actor: 'D0018',
      at: '2026-11-24T09:10:00+08:00',
    });
    assert.equal(b.duplicate, true);
    assert.equal(b.first_claim, false);
    assert.equal(b.record.idempotency_key, 'plan/TK20261124001/1');
    assert.equal(b.first_result?.receipt_code, 'RC-20261125-0011');

    // 台账仍然只有一行（唯一索引生效）。
    assert.equal(stores.idempotency.countPlansByCase(CASE_ID), 1);
    const rows = second.listPlansByCase(CASE_ID);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.submission_count, 2);

    // 直接用另一条连接硬插同一个键：唯一索引把它挡掉（changes = 0）。
    const raw = new DatabaseSync(stores.path, { timeout: 5000 });
    try {
      const inserted = raw
        .prepare(
          `INSERT INTO plans
             (idempotency_key, case_id, plan_version, claim_state, content_digest,
              first_seen_at, last_seen_at, submitted_by, submission_count)
           VALUES (?, ?, 1, 'pending', 'digest-X', ?, ?, 'D9999', 1)
           ON CONFLICT(idempotency_key) DO NOTHING`,
        )
        .run('plan/TK20261124001/1', CASE_ID, AT, AT);
      assert.equal(Number(inserted.changes), 0);
      const total = raw
        .prepare('SELECT COUNT(*) AS total FROM plans WHERE idempotency_key = ?')
        .get('plan/TK20261124001/1') as { total: number };
      assert.equal(total.total, 1);
    } finally {
      raw.close();
    }
  } finally {
    second.close();
    closeStores(stores);
  }
});

test('并发重投（两个真实进程同时提交同一键）：只有一份方案，另一个回放首次结果', async () => {
  const stores = newStores();
  try {
    const [a, b] = await Promise.all([runWorker(stores.path, 500), runWorker(stores.path, 500)]);

    // 一个是首次，另一个是重复。
    const outcomes = [a.outcome, b.outcome].sort();
    assert.deepEqual(outcomes, ['duplicate', 'first']);

    // 首次那一个把版本写进去了；重复那一个没有写第二份。
    assert.equal(stores.versionStore.countVersions(CASE_ID), 1);
    assert.equal(stores.versionStore.countEntries(CASE_ID), 1);
    assert.equal(stores.idempotency.countPlansByCase(CASE_ID), 1);

    // 两个进程拿到的幂等键一致；重复那一个回放到了首次结果。
    const first = a.outcome === 'first' ? a : b;
    const duplicate = a.outcome === 'first' ? b : a;
    assert.equal(first.idempotency_key, 'plan/TK20261124001/1');
    assert.equal(duplicate.idempotency_key, 'plan/TK20261124001/1');
    assert.equal(duplicate.first_result?.created_by, 'D0017');
  } finally {
    closeStores(stores);
  }
});

test('同键但内容不同：按冲突拒，不静默覆盖首次那份', () => {
  const stores = newStores();
  try {
    const options = { idempotency: stores.idempotency };
    submitPlanVersion(
      stores.versionStore,
      stores.stateStore,
      { case_id: CASE_ID, entries: [entry()], actor: 'D0017', at: AT },
      options,
    );

    assert.throws(
      () =>
        submitPlanVersion(
          stores.versionStore,
          stores.stateStore,
          {
            case_id: CASE_ID,
            plan_version: 1,
            entries: [entry({ value: 120, measurement_id: 'M002' })],
            actor: 'D0017',
            at: '2026-11-24T09:10:00+08:00',
          },
          options,
        ),
      (error: unknown) => error instanceof PlanVersionError && error.code === 'PLAN_VERSION_CONFLICT',
    );

    // 首次那份一条没动。
    assert.equal(stores.versionStore.countEntries(CASE_ID), 1);
    assert.equal(stores.versionStore.listEntries(CASE_ID, 1)[0]?.value, 88);
    assert.equal(stores.idempotency.countPlansByCase(CASE_ID), 1);
  } finally {
    closeStores(stores);
  }
});

test('业务写失败时释放占用：重试还能提交上去（不把一次失败变成永久拒绝）', () => {
  const stores = newStores();
  try {
    const claim = stores.idempotency.claimPlanSubmission({
      case_id: CASE_ID,
      plan_version: 1,
      content_digest: 'digest-A',
      actor: 'D0017',
      at: AT,
    });
    assert.equal(claim.first_claim, true);
    assert.equal(stores.idempotency.countPlansByCase(CASE_ID), 1);

    // 业务写失败 → 释放占用。
    assert.equal(stores.idempotency.releasePlanSubmission(claim.record.idempotency_key), true);
    assert.equal(stores.idempotency.countPlansByCase(CASE_ID), 0);

    // 重试：能重新占到同一个键。
    const retry = stores.idempotency.claimPlanSubmission({
      case_id: CASE_ID,
      plan_version: 1,
      content_digest: 'digest-A',
      actor: 'D0017',
      at: '2026-11-24T09:20:00+08:00',
    });
    assert.equal(retry.first_claim, true);
    assert.equal(retry.duplicate, false);
    assert.equal(stores.idempotency.countPlansByCase(CASE_ID), 1);
  } finally {
    closeStores(stores);
  }
});

test('已完成的那份不被后续释放抹掉：重复提交拿到的仍是首次结果', () => {
  const stores = newStores();
  try {
    const claim = stores.idempotency.claimPlanSubmission({
      case_id: CASE_ID,
      plan_version: 1,
      content_digest: 'digest-A',
      actor: 'D0017',
      at: AT,
    });
    stores.idempotency.completePlanSubmission(claim.record.idempotency_key, {
      case_id: CASE_ID,
      plan_version: 1,
      idempotency_key: claim.record.idempotency_key,
      status: 'draft',
      status_label: '草稿',
      receipt_code: 'RC-20261125-0011',
      confirmed_by: 'D0017',
      confirmed_at: '2026-11-24T10:20:00+08:00',
      created_by: 'D0017',
      created_at: AT,
      entry_count: 1,
    });

    // 已完成的占用释放不掉（那是首次结果）。
    assert.equal(stores.idempotency.releasePlanSubmission(claim.record.idempotency_key), false);
    assert.equal(stores.idempotency.countPlansByCase(CASE_ID), 1);
    const first = stores.idempotency.getFirstResult('plan/TK20261124001/1');
    assert.equal(first?.receipt_code, 'RC-20261125-0011');
    assert.equal(first?.confirmed_at, '2026-11-24T10:20:00+08:00');
  } finally {
    closeStores(stores);
  }
});
