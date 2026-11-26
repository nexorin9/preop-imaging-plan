/**
 * 存储层断言：schema 唯一真源、版本化迁移、基础读写。
 *
 * 这一组测试盯的是「库结构与落库口径」，不是业务规则：
 * 1. **迁移幂等**：同一个库跑两遍迁移不报错、不重复建表，台账只记一次；
 * 2. **唯一键在数据库层挡死**：同台次同版本只能有一份方案、同幂等键只能有一行队列；
 * 3. **审计只追加**：表上触发器把裸 SQL 的 UPDATE / DELETE 也挡下；
 * 4. **老库能升**：老库里的条目表换名后行一条不少；
 * 5. **repository 的四个写入口**：台次快照 upsert、方案版本追加、队列入队、审计追加。
 */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { CaseRecord, PlanEntry } from '../domain/types.ts';
import { PlanVersionError } from '../domain/planVersion.ts';
import {
  EXPECTED_INDEXES,
  EXPECTED_TABLES,
  MIGRATIONS,
  currentSchemaVersion,
  ensureSchema,
  indexExists,
  migrate,
  tableExists,
  triggerExists,
} from './migrate.ts';
import { SCHEMA_VERSION } from './schema.ts';
import {
  RepositoryError,
  appendAudit,
  appendEvent,
  appendPlanVersion,
  enqueueWriteback,
  getCaseSnapshot,
  getQueuedWriteback,
  listCaseSnapshots,
  listEvents,
  upsertCaseSnapshot,
} from './repository.ts';

const CASE_ID = 'TK20261124001';

/** 临时库（文件库：内存库不支持多连接共享，这里要能开两条连接验证）。 */
function tempDb(): { db: DatabaseSync; dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'preop-store-'));
  const path = join(dir, 'store.db');
  const db = new DatabaseSync(path);
  return { db, dir, path };
}

function sampleCase(overrides: Partial<CaseRecord> = {}): CaseRecord {
  return {
    case_id: CASE_ID,
    encounter_no: 'ZY20261124001',
    patient_id: 'P0001',
    dept_code: 'ORTHO',
    operation_level: '3',
    body_part: 'FEMUR_NECK',
    scheduled_at: '2026-11-24T08:30:00+08:00',
    surgeon_code: 'D0017',
    surgeon_name: '张三',
    patient_name: '李四',
    status: 'scheduled',
    ...overrides,
  };
}

function sampleEntry(overrides: Partial<PlanEntry> = {}): PlanEntry {
  return {
    param_name: '病灶长径',
    value: 88,
    unit: 'mm',
    tool_name: 'length',
    study_instance_uid: '1.2.840.113619.2.55.3.1',
    series_instance_uid: '1.2.840.113619.2.55.3.1.7',
    sop_instance_uid: '1.2.840.113619.2.55.3.1.7.12',
    frame_number: 18,
    granularity: 'instance',
    note: '',
    measurement_id: 'M003',
    revision: 1,
    geometry: { length: 88 },
    basis_refs: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 一、迁移：幂等、可重复执行
// ---------------------------------------------------------------------------

test('迁移：空库跑一遍就把全库表建齐，台账记下版本号', () => {
  const { db, dir } = tempDb();
  try {
    const result = migrate(db, { now: () => '2026-11-25T09:00:00+08:00' });
    assert.equal(result.from_version, 0);
    assert.equal(result.to_version, SCHEMA_VERSION);
    assert.equal(result.applied.length, MIGRATIONS.length);
    assert.deepEqual(
      result.applied.map((item) => item.version),
      MIGRATIONS.map((item) => item.version),
    );
    for (const name of EXPECTED_TABLES) {
      assert.ok(tableExists(db, name), `缺表：${name}`);
    }
    const ledger = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as {
      version: number;
      name: string;
      applied_at: string;
    }[];
    assert.equal(ledger.length, MIGRATIONS.length);
    assert.equal(ledger[0].applied_at, '2026-11-25T09:00:00+08:00');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移：同一个库跑两遍仍绿——不报错、不重复建表、台账不重复记', () => {
  const { db, dir } = tempDb();
  try {
    const first = migrate(db);
    assert.equal(first.applied.length, MIGRATIONS.length);
    const tablesAfterFirst = EXPECTED_TABLES.filter((name) => tableExists(db, name)).length;
    const rowsAfterFirst = (
      db.prepare('SELECT COUNT(*) AS total FROM schema_migrations').get() as { total: number }
    ).total;

    const second = migrate(db);
    assert.equal(second.applied.length, 0, '第二遍不该再执行任何迁移');
    assert.equal(second.skipped.length, MIGRATIONS.length);
    assert.equal(second.from_version, SCHEMA_VERSION);
    assert.equal(second.to_version, SCHEMA_VERSION);
    assert.deepEqual(second.drifted, []);

    const tablesAfterSecond = EXPECTED_TABLES.filter((name) => tableExists(db, name)).length;
    assert.equal(tablesAfterSecond, tablesAfterFirst);
    const rowsAfterSecond = (
      db.prepare('SELECT COUNT(*) AS total FROM schema_migrations').get() as { total: number }
    ).total;
    assert.equal(rowsAfterSecond, rowsAfterFirst, '台账不该重复记');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移：第三遍、第四遍照样绿（启动即跑迁移不是一次性动作）', () => {
  const { db, dir } = tempDb();
  try {
    migrate(db);
    migrate(db);
    const third = migrate(db);
    assert.equal(third.applied.length, 0);
    assert.equal(currentSchemaVersion(db), SCHEMA_VERSION);
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS total FROM schema_migrations').get() as { total: number }).total,
      MIGRATIONS.length,
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移：老库里的条目表换名成 plan_entries，行一条不少', () => {
  const { db, dir } = tempDb();
  try {
    // 造一个「老库」：条目表叫 plan_version_entries，列是旧口径。
    db.exec(`
      CREATE TABLE plan_version_entries (
        case_id        TEXT NOT NULL,
        plan_version   INTEGER NOT NULL,
        entry_index    INTEGER NOT NULL,
        measurement_id TEXT NOT NULL,
        param_name     TEXT NOT NULL,
        entry_json     TEXT NOT NULL,
        PRIMARY KEY (case_id, plan_version, entry_index)
      );
    `);
    const legacy = JSON.stringify(sampleEntry());
    db.prepare(
      `INSERT INTO plan_version_entries (case_id, plan_version, entry_index, measurement_id, param_name, entry_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(CASE_ID, 1, 0, 'M003', '病灶长径', legacy);

    const result = migrate(db);
    assert.equal(result.applied.length, MIGRATIONS.length);
    assert.ok(!tableExists(db, 'plan_version_entries'), '老表应当被换掉');
    assert.ok(tableExists(db, 'plan_entries'), '新表应当在');
    const rows = db
      .prepare('SELECT * FROM plan_entries WHERE case_id = ? AND plan_version = ?')
      .all(CASE_ID, 1) as Record<string, unknown>[];
    assert.equal(rows.length, 1, '搬行后条目一条都不能少');
    assert.equal(rows[0].measurement_id, 'M003');
    assert.equal(rows[0].series_instance_uid, '1.2.840.113619.2.55.3.1.7');
    assert.equal(rows[0].frame_number, 18);
    assert.equal(rows[0].granularity, 'instance');
    assert.equal(rows[0].value, 88);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 二、关键约束：唯一键、只追加、索引
// ---------------------------------------------------------------------------

test('唯一键：同台次同版本只能有一份方案（数据库层拒绝，不是应用层自觉）', () => {
  const { db, dir } = tempDb();
  try {
    ensureSchema(db);
    const insert = db.prepare(
      `INSERT INTO plans
         (idempotency_key, case_id, plan_version, claim_state, content_digest,
          first_seen_at, last_seen_at, submitted_by)
       VALUES (?, ?, ?, 'pending', 'digest-1', '2026-11-24T09:00:00+08:00', '2026-11-24T09:00:00+08:00', 'D0017')`,
    );
    insert.run('plan/TK20261124001/1', CASE_ID, 1);
    // 同键不同幂等键、同台次同版本 → 唯一索引 idx_plans_case_version 挡下
    assert.throws(
      () => insert.run('plan/TK20261124001/1-alt', CASE_ID, 1),
      /UNIQUE constraint failed: plans.case_id, plans.plan_version/,
    );
    // 幂等键本身也是主键
    assert.throws(
      () => insert.run('plan/TK20261124001/1', CASE_ID, 2),
      /UNIQUE constraint failed: plans.idempotency_key/,
    );
    assert.equal((db.prepare('SELECT COUNT(*) AS total FROM plans').get() as { total: number }).total, 1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('唯一键：同一幂等键只能占一行队列（重投不产生第二份方案）', () => {
  const { db, dir } = tempDb();
  try {
    ensureSchema(db);
    const insert = db.prepare(
      `INSERT INTO writeback_queue
         (queue_id, case_id, plan_version, idempotency_key, queue_state, max_retries,
          payload_json, enqueued_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', 3, '{}', '2026-11-24T09:00:00+08:00', '2026-11-24T09:00:00+08:00')`,
    );
    insert.run('plan/TK20261124001/1', CASE_ID, 1, 'plan/TK20261124001/1');
    assert.throws(
      () => insert.run('plan/TK20261124001/1', CASE_ID, 1, 'plan/TK20261124001/1'),
      /UNIQUE constraint failed: writeback_queue.idempotency_key/,
    );
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS total FROM writeback_queue').get() as { total: number }).total,
      1,
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('审计只追加：裸 SQL 的 UPDATE 与 DELETE 都被表上触发器挡下', () => {
  const { db, dir } = tempDb();
  try {
    ensureSchema(db);
    assert.ok(triggerExists(db, 'trg_audit_log_no_update'));
    assert.ok(triggerExists(db, 'trg_audit_log_no_delete'));
    db.prepare(
      `INSERT INTO audit_log (case_id, action, event, actor, created_at)
       VALUES (?, 'state_transition', 'case_opened', 'D0017', '2026-11-24T09:00:00+08:00')`,
    ).run(CASE_ID);
    assert.throws(
      () => db.prepare("UPDATE audit_log SET actor = 'D9999'").run(),
      /AUDIT_LOG_IMMUTABLE/,
    );
    assert.throws(() => db.prepare('DELETE FROM audit_log').run(), /AUDIT_LOG_IMMUTABLE/);
    const row = db.prepare('SELECT actor FROM audit_log').get() as { actor: string };
    assert.equal(row.actor, 'D0017', '审计行必须原样留着');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('索引：任务要求的四个索引与方案条目查询索引都在', () => {
  const { db, dir } = tempDb();
  try {
    ensureSchema(db);
    for (const name of EXPECTED_INDEXES) {
      assert.ok(indexExists(db, name), `缺索引：${name}`);
    }
    // 台次按状态 + 排台时间查；审计按台次 + 时间查；队列按状态取件。
    const plan = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_cases_status_scheduled'")
      .get() as { sql: string };
    assert.match(plan.sql, /status/);
    assert.match(plan.sql, /scheduled_at/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 三、repository：四个写入口 + 查询
// ---------------------------------------------------------------------------

test('台次快照 upsert：同一台次只更新那一行，且不落患者姓名（R7）', () => {
  const { db, dir } = tempDb();
  try {
    ensureSchema(db);
    const first = upsertCaseSnapshot(db, sampleCase(), { now: () => '2026-11-24T09:00:00+08:00' });
    assert.equal(first.case_id, CASE_ID);
    assert.equal(first.surgeon_name, '张三');

    const second = upsertCaseSnapshot(
      db,
      sampleCase({ status: 'in_progress', scheduled_at: '2026-11-24T10:30:00+08:00' }),
      { now: () => '2026-11-24T09:05:00+08:00' },
    );
    assert.equal(second.status, 'in_progress');
    assert.equal(second.scheduled_at, '2026-11-24T10:30:00+08:00');
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS total FROM cases').get() as { total: number }).total,
      1,
      '同一台次只能有一条快照',
    );
    const columns = (db.prepare('PRAGMA table_info(cases)').all() as { name: string }[]).map((c) => c.name);
    assert.ok(!columns.includes('patient_name'), '快照里不该有患者姓名');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('台次快照：查询按状态与排台时间过滤，空条件返回全部', () => {
  const { db, dir } = tempDb();
  try {
    ensureSchema(db);
    upsertCaseSnapshot(db, sampleCase());
    upsertCaseSnapshot(
      db,
      sampleCase({
        case_id: 'TK20261124002',
        status: 'in_progress',
        scheduled_at: '2026-11-25T08:30:00+08:00',
      }),
    );
    assert.equal(listCaseSnapshots(db).length, 2);
    assert.equal(listCaseSnapshots(db, { status: 'in_progress' }).length, 1);
    assert.equal(
      listCaseSnapshots(db, { scheduled_from: '2026-11-25T00:00:00+08:00' })[0].case_id,
      'TK20261124002',
    );
    assert.equal(getCaseSnapshot(db, CASE_ID)?.case_id, CASE_ID);
    assert.equal(getCaseSnapshot(db, 'TK-不存在'), null);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('方案版本追加：版本行、条目行、当前版本指针同事务落库', () => {
  const { db, dir } = tempDb();
  try {
    ensureSchema(db);
    const result = appendPlanVersion(
      db,
      {
        case_id: CASE_ID,
        plan_version: 1,
        entries: [sampleEntry()],
        actor: 'D0017',
        note: '术前讨论用',
        at: '2026-11-24T09:10:00+08:00',
      },
      { now: () => '2026-11-24T09:10:00+08:00' },
    );
    assert.equal(result.entry_count, 1);
    assert.equal(result.record.idempotency_key, `plan/${CASE_ID}/1`);
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS total FROM plan_versions').get() as { total: number }).total,
      1,
    );
    const entries = db
      .prepare('SELECT * FROM plan_entries WHERE case_id = ? AND plan_version = 1')
      .all(CASE_ID) as Record<string, unknown>[];
    assert.equal(entries.length, 1);
    assert.equal(entries[0].series_instance_uid, '1.2.840.113619.2.55.3.1.7');
    assert.equal(entries[0].frame_number, 18);
    assert.equal(entries[0].granularity, 'instance');
    const pointer = db.prepare('SELECT current_version FROM plan_version_pointer WHERE case_id = ?').get(CASE_ID) as {
      current_version: number;
    };
    assert.equal(pointer.current_version, 1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('方案版本追加：跳号拒绝、同版本同内容不新建第二份、同版本异内容拒绝', () => {
  const { db, dir } = tempDb();
  try {
    ensureSchema(db);
    appendPlanVersion(db, { case_id: CASE_ID, plan_version: 1, entries: [sampleEntry()], actor: 'D0017' });

    // 跳号
    assert.throws(
      () =>
        appendPlanVersion(db, {
          case_id: CASE_ID,
          plan_version: 3,
          entries: [sampleEntry()],
          actor: 'D0017',
        }),
      (error: unknown) => error instanceof PlanVersionError && error.code === 'PLAN_VERSION_NOT_CONTIGUOUS',
    );
    // 同版本同内容 → 不新建第二份
    const again = appendPlanVersion(db, {
      case_id: CASE_ID,
      plan_version: 1,
      entries: [sampleEntry()],
      actor: 'D0017',
    });
    assert.equal(again.record.entry_count, 1);
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS total FROM plan_versions').get() as { total: number }).total,
      1,
    );
    // 同版本异内容 → 拒
    assert.throws(
      () =>
        appendPlanVersion(db, {
          case_id: CASE_ID,
          plan_version: 1,
          entries: [sampleEntry({ value: 120, geometry: { length: 120 } })],
          actor: 'D0017',
        }),
      (error: unknown) => error instanceof PlanVersionError && error.code === 'PLAN_VERSION_CONFLICT',
    );
    // 版本链没被动过
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS total FROM plan_entries').get() as { total: number }).total,
      1,
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('方案版本追加：台次号缺失 / 版本号非法 / 提交人缺失都当场拒，不写半截', () => {
  const { db, dir } = tempDb();
  try {
    ensureSchema(db);
    assert.throws(
      () => appendPlanVersion(db, { case_id: '', plan_version: 1, entries: [], actor: 'D0017' }),
      (error: unknown) => error instanceof RepositoryError && error.code === 'REPOSITORY_CASE_ID_MISSING',
    );
    assert.throws(
      () => appendPlanVersion(db, { case_id: CASE_ID, plan_version: 0, entries: [], actor: 'D0017' }),
      (error: unknown) => error instanceof RepositoryError && error.code === 'REPOSITORY_PLAN_VERSION_INVALID',
    );
    assert.throws(
      () => appendPlanVersion(db, { case_id: CASE_ID, plan_version: 1, entries: [], actor: '  ' }),
      (error: unknown) => error instanceof RepositoryError && error.code === 'REPOSITORY_PLAN_VERSION_INVALID',
    );
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS total FROM plan_versions').get() as { total: number }).total,
      0,
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('队列入队：同一幂等键重复入队命中既有行，不新建第二行', () => {
  const { db, dir } = tempDb();
  try {
    ensureSchema(db);
    const input = {
      idempotency_key: `plan/${CASE_ID}/1`,
      case_id: CASE_ID,
      plan_version: 1,
      payload_json: JSON.stringify({ entries: [] }),
      entry_count: 0,
      max_retries: 3,
      at: '2026-11-24T09:20:00+08:00',
    };
    const first = enqueueWriteback(db, input, { now: () => '2026-11-24T09:20:00+08:00' });
    assert.equal(first.first_enqueue, true);
    assert.equal(first.record.queue_state, 'pending');

    const second = enqueueWriteback(db, input, { now: () => '2026-11-24T09:25:00+08:00' });
    assert.equal(second.first_enqueue, false, '同键重复入队不得新建');
    assert.equal(second.record.enqueued_at, '2026-11-24T09:20:00+08:00', '首次入队时间不该被覆盖');
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS total FROM writeback_queue').get() as { total: number }).total,
      1,
    );
    assert.equal(getQueuedWriteback(db, `plan/${CASE_ID}/1`)?.queue_id, `plan/${CASE_ID}/1`);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('审计追加：一行一行往上加，改不了也删不掉', () => {
  const { db, dir } = tempDb();
  try {
    ensureSchema(db);
    const record = appendAudit(
      db,
      {
        case_id: CASE_ID,
        plan_version: 1,
        action: 'confirmation',
        event: 'plan_confirmed',
        actor: 'D0017',
        actor_role: 'surgeon',
        note: '术者本人确认',
        created_at: '2026-11-24T09:30:00+08:00',
      },
      { now: () => '2026-11-24T09:30:00+08:00' },
    );
    assert.ok(record.audit_id > 0);
    assert.equal(record.actor, 'D0017');
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS total FROM audit_log').get() as { total: number }).total,
      1,
    );
    assert.throws(() => db.prepare('UPDATE audit_log SET note = ?').run('改一下'), /AUDIT_LOG_IMMUTABLE/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('事件表：追加后能按 id 增量读（实时推送的事件流）', () => {
  const { db, dir } = tempDb();
  try {
    ensureSchema(db);
    const first = appendEvent(
      db,
      { event_type: 'plan_written_back', case_id: CASE_ID, plan_version: 1, payload: { ok: true } },
      { now: () => '2026-11-24T09:40:00+08:00' },
    );
    const second = appendEvent(
      db,
      { event_type: 'case_state_changed', case_id: CASE_ID, payload: { to: 'confirmed' } },
      { now: () => '2026-11-24T09:41:00+08:00' },
    );
    assert.ok(second.event_id > first.event_id);
    assert.equal(listEvents(db).length, 2);
    assert.equal(listEvents(db, { after_id: first.event_id }).length, 1);
    assert.equal(listEvents(db, { case_id: CASE_ID, event_type: 'plan_written_back' }).length, 1);
    const row = listEvents(db, { event_type: 'plan_written_back' })[0];
    assert.deepEqual(JSON.parse(row.payload_json), { ok: true });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移与 repository 在同一个库文件上协同：两个连接看到同一份数据', () => {
  const { db, dir, path } = tempDb();
  try {
    ensureSchema(db);
    upsertCaseSnapshot(db, sampleCase());
    const second = new DatabaseSync(path);
    try {
      // 第二个连接打开老库：迁移已记过版本号，直接跳过，不重复建表。
      const result = migrate(second);
      assert.equal(result.applied.length, 0);
      assert.equal(result.skipped.length, MIGRATIONS.length);
      assert.equal(
        (second.prepare('SELECT COUNT(*) AS total FROM cases').get() as { total: number }).total,
        1,
      );
    } finally {
      second.close();
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
