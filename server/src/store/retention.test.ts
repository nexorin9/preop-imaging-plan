/**
 * 归档与保留期断言（M8-b）。
 *
 * 这一组测试盯的是**存储演进**，不是业务规则：
 * 1. **按年落分区表**：事件与审计按自己的年份落到 `events_2026` / `audit_2026`；
 * 2. **跨年自动建表**：写到 2027 年的行自动建 `audit_2027`，不塞进错年份的表；
 * 3. **滚动保留**：保留窗口外��年度分区表整表删除，逐表记清理日志；
 * 4. **可重入**：重复跑不报错、不重复删表、不重复写清理日志；
 * 5. **实时表只留工作集**：跨年的行搬进分区表后，实时表里不再留副本；
 * 6. **判定证据不动**：`tests/gold/` 与 `reports/gold-matrix.*` 不会被归档任务碰到；
 * 7. **用量说得清**：每张表几行、占多少字节，能被接口读出来。
 */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { AuditEntryInput } from '../domain/audit.ts';
import { appendAuditRow } from './audit.ts';
import { migrate } from './migrate.ts';
import { appendEvent } from './repository.ts';
import {
  DEFAULT_RETAIN_YEARS,
  PROTECTED_EVIDENCE_PATTERNS,
  RetentionError,
  assertNotProtectedEvidence,
  clearPartitionWriteFailures,
  ensurePartitionTable,
  listCleanupLog,
  listPartitionTables,
  partitionTableName,
  recentPartitionWriteFailures,
  runRetention,
  storageUsage,
  yearOfTimestamp,
} from './retention.ts';

const CASE_ID = 'TK20261124001';

/** 临时文件库（归档任务要跑 DROP TABLE，内存库也支持，但文件库更接近现场）。 */
function tempDb(): { db: DatabaseSync; dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'preop-retention-'));
  const path = join(dir, 'retention.db');
  const db = new DatabaseSync(path);
  migrate(db);
  return { db, dir, path };
}

/** 一行审计（只带必填字段）。 */
function auditEntry(at: string, overrides: Partial<AuditEntryInput> = {}): AuditEntryInput {
  return {
    case_id: CASE_ID,
    plan_version: 1,
    action: 'confirmation',
    event: 'plan_confirmed',
    actor: 'D0017',
    actor_role: 'surgeon',
    created_at: at,
    ...overrides,
  };
}

test('M8-b · 按年落分区表：审计与事件各落进自己年份的表', () => {
  const { db, dir } = tempDb();
  try {
    const at = '2026-03-05T09:12:00+08:00';
    const record = appendAuditRow(db, auditEntry(at), () => at);
    assert.equal(record.case_id, CASE_ID);

    const events = appendEvent(
      db,
      { event_type: 'plan_state_changed', case_id: CASE_ID, plan_version: 1, payload: { to: 'written_back' } },
      { now: () => at },
    );
    assert.ok(events.event_id > 0);

    const partitions = listPartitionTables(db);
    const names = partitions.map((item) => item.table);
    assert.ok(names.includes('audit_2026'), `审计应落 audit_2026，实际：${names.join('、')}`);
    assert.ok(names.includes('events_2026'), `事件应落 events_2026，实际：${names.join('、')}`);

    const auditRows = db.prepare('SELECT COUNT(*) AS n FROM audit_2026').get() as { n: number };
    const eventRows = db.prepare('SELECT COUNT(*) AS n FROM events_2026').get() as { n: number };
    assert.equal(auditRows.n, 1);
    assert.equal(eventRows.n, 1);

    // 分区表里的 id 与实时表一致：同一行在哪张表都能对上号。
    const liveAudit = db.prepare('SELECT audit_id FROM audit_log').get() as { audit_id: number };
    const partAudit = db.prepare('SELECT audit_id FROM audit_2026').get() as { audit_id: number };
    assert.equal(partAudit.audit_id, liveAudit.audit_id);
    const liveEvent = db.prepare('SELECT event_id FROM events').get() as { event_id: number };
    const partEvent = db.prepare('SELECT event_id FROM events_2026').get() as { event_id: number };
    assert.equal(partEvent.event_id, liveEvent.event_id);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M8-b · 跨年自动落新表：写到 2027 年的行自动建 audit_2027，不塞进 2026 的表', () => {
  const { db, dir } = tempDb();
  try {
    const in2026 = '2026-12-31T23:50:00+08:00';
    const in2027 = '2027-01-01T00:10:00+08:00';
    appendAuditRow(db, auditEntry(in2026), () => in2026);
    appendAuditRow(db, auditEntry(in2027), () => in2027);

    const names = listPartitionTables(db).map((item) => item.table);
    assert.ok(names.includes('audit_2026'));
    assert.ok(names.includes('audit_2027'), `跨年应自动建 audit_2027，实际：${names.join('、')}`);

    const y2026 = db.prepare('SELECT COUNT(*) AS n FROM audit_2026').get() as { n: number };
    const y2027 = db.prepare('SELECT COUNT(*) AS n FROM audit_2027').get() as { n: number };
    assert.equal(y2026.n, 1);
    assert.equal(y2027.n, 1);

    // 事件侧同样跨年建表。
    appendEvent(
      db,
      { event_type: 'case_changed', case_id: CASE_ID, payload: {} },
      { now: () => in2027 },
    );
    const eventNames = listPartitionTables(db).map((item) => item.table);
    assert.ok(eventNames.includes('events_2027'));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M8-b · 滚动清理：保留窗口外的年度分区表整表删除并逐表记日志', () => {
  const { db, dir } = tempDb();
  try {
    const now = '2026-06-10T08:00:00+08:00';
    // 造三年跨度的分区表：2023（过期）、2025（保留）、2026（当年）。
    for (const year of [2023, 2025, 2026]) {
      ensurePartitionTable(db, 'audit', year);
      ensurePartitionTable(db, 'events', year);
      db.prepare(
        `INSERT INTO audit_${year}
           (audit_id, case_id, plan_version, action, event, actor, series_refs, basis_refs, created_at)
         VALUES (?, ?, 1, 'confirmation', 'plan_confirmed', 'D0017', '[]', '[]', ?)`,
      ).run(year, CASE_ID, `${year}-05-01T09:00:00+08:00`);
      db.prepare(
        `INSERT INTO events_${year}
           (event_id, event_type, case_id, plan_version, payload_json, created_by, occurred_at)
         VALUES (?, 'case_changed', ?, 1, '{}', 'D0017', ?)`,
      ).run(year, CASE_ID, `${year}-05-01T09:00:00+08:00`);
    }

    const result = runRetention(db, { retainYears: 3, now: () => now });
    assert.equal(result.retain_years, 3);
    assert.equal(result.current_year, 2026);
    assert.equal(result.cutoff_year, 2024);

    const droppedNames = result.dropped.map((item) => item.table).sort();
    assert.deepEqual(droppedNames, ['audit_2023', 'events_2023'], `过期表应被整表删除，实际：${droppedNames.join('、')}`);

    // 到期的表确实没了，保留期的表还在。
    const names = listPartitionTables(db).map((item) => item.table);
    assert.ok(!names.includes('audit_2023'));
    assert.ok(names.includes('audit_2025'));
    assert.ok(names.includes('audit_2026'));

    // 逐表清理日志：删了什么、删了多少行，写进 archive_cleanup_log。
    const log = listCleanupLog(db);
    const dropEntries = log.filter((entry) => entry.action === 'drop');
    assert.equal(dropEntries.length, 2);
    for (const entry of dropEntries) {
      assert.equal(entry.rows, 1);
      assert.equal(entry.retain_years, 3);
      assert.match(entry.detail, /超出保留窗口/);
      assert.equal(entry.occurred_at, now);
    }
    assert.ok(log.some((entry) => entry.target_table === 'audit_2023'));
    assert.ok(log.some((entry) => entry.target_table === 'events_2023'));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M8-b · 可重入：重复执行不报错、不重复删表、不重复写清理日志', () => {
  const { db, dir } = tempDb();
  try {
    const now = '2026-06-10T08:00:00+08:00';
    for (const year of [2023, 2025]) {
      ensurePartitionTable(db, 'audit', year);
      db.prepare(
        `INSERT INTO audit_${year}
           (audit_id, case_id, plan_version, action, event, actor, series_refs, basis_refs, created_at)
         VALUES (?, ?, 1, 'confirmation', 'plan_confirmed', 'D0017', '[]', '[]', ?)`,
      ).run(year, CASE_ID, `${year}-05-01T09:00:00+08:00`);
    }

    const first = runRetention(db, { retainYears: 3, now: () => now });
    assert.equal(first.dropped.length, 1);
    const logAfterFirst = listCleanupLog(db).length;

    const second = runRetention(db, { retainYears: 3, now: () => now });
    assert.equal(second.dropped.length, 0, '第二趟不该再删表');
    assert.equal(second.moved.length, 0, '第二趟不该再搬行');
    assert.equal(second.cleanup_log.length, 0, '第二趟不该再写清理日志');
    assert.equal(listCleanupLog(db).length, logAfterFirst, '清理日志行数不该变');

    // 保留期的表还在，数据没丢。
    const kept = db.prepare('SELECT COUNT(*) AS n FROM audit_2025').get() as { n: number };
    assert.equal(kept.n, 1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M8-b · 实时表只留工作集：跨年的行搬进分区表后实时表不再留副本', () => {
  const { db, dir } = tempDb();
  try {
    const now = '2026-06-10T08:00:00+08:00';
    const lastYear = '2025-12-31T23:00:00+08:00';
    const thisYear = '2026-02-01T08:00:00+08:00';
    appendAuditRow(db, auditEntry(lastYear), () => lastYear);
    appendAuditRow(db, auditEntry(thisYear), () => thisYear);
    appendEvent(db, { event_type: 'case_changed', case_id: CASE_ID, payload: {} }, { now: () => lastYear });
    appendEvent(db, { event_type: 'case_changed', case_id: CASE_ID, payload: {} }, { now: () => thisYear });

    const result = runRetention(db, { retainYears: 3, now: () => now });
    assert.equal(result.moved.length, 2, '审计与事件各搬 1 年');
    assert.deepEqual(
      result.moved.map((item) => `${item.table}:${item.rows}`).sort(),
      ['audit_2025:1', 'events_2025:1'],
    );

    // 实时表只剩当年的行。
    const liveAudit = db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number };
    const liveEvent = db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number };
    assert.equal(liveAudit.n, 1);
    assert.equal(liveEvent.n, 1);

    // 搬走的行在分区表里，一条不少。
    const partAudit = db.prepare('SELECT COUNT(*) AS n FROM audit_2025').get() as { n: number };
    const partEvent = db.prepare('SELECT COUNT(*) AS n FROM events_2025').get() as { n: number };
    assert.equal(partAudit.n, 1);
    assert.equal(partEvent.n, 1);

    // 实时表重建后，审计表仍然不可改不可删（触发器跟着新表重建了）。
    assert.throws(
      () => db.prepare("UPDATE audit_log SET actor = 'X'").run(),
      /AUDIT_LOG_IMMUTABLE/,
      '重建后的审计表仍须挡住裸 SQL 的 UPDATE',
    );
    assert.throws(
      () => db.prepare('DELETE FROM audit_log').run(),
      /AUDIT_LOG_IMMUTABLE/,
      '重建后的审计表仍须挡住裸 SQL 的 DELETE',
    );

    // id 不因重建而重排：重建后新写的审计 id 接着往后走。
    const before = db.prepare('SELECT MAX(audit_id) AS m FROM audit_log').get() as { m: number };
    const after = appendAuditRow(db, auditEntry(thisYear), () => thisYear);
    assert.ok(after.audit_id > before.m, '重建后 audit_id 仍须单调递增，不能与归档表撞号');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M8-b · 判定证据不受归档影响：tests/gold 与 reports/gold-matrix.* 不会被删', () => {
  const { db, dir } = tempDb();
  try {
    const projectRoot = join(dir, 'project');
    const goldDir = join(projectRoot, 'tests', 'gold');
    const reportsDir = join(projectRoot, 'reports');
    mkdirSync(goldDir, { recursive: true });
    mkdirSync(reportsDir, { recursive: true });
    writeFileSync(join(goldDir, 'GOLD-001.json'), '{"case_id":"GOLD-001"}\n', 'utf8');
    writeFileSync(join(reportsDir, 'gold-matrix.json'), '{"precision":0.93}\n', 'utf8');

    const fingerprint = (path: string): string =>
      createHash('sha256').update(readFileSync(path)).digest('hex');
    const goldBefore = fingerprint(join(goldDir, 'GOLD-001.json'));
    const matrixBefore = fingerprint(join(reportsDir, 'gold-matrix.json'));

    // 归档任务跑一遍（含一次整表删除）。
    ensurePartitionTable(db, 'audit', 2023);
    runRetention(db, { retainYears: 3, now: () => '2026-06-10T08:00:00+08:00' });

    // 证据文件原封不动。
    assert.equal(fingerprint(join(goldDir, 'GOLD-001.json')), goldBefore);
    assert.equal(fingerprint(join(reportsDir, 'gold-matrix.json')), matrixBefore);
    assert.ok(existsSync(join(goldDir, 'GOLD-001.json')));
    assert.ok(existsSync(join(reportsDir, 'gold-matrix.json')));

    // 断言本身可执行：把受保护路径交给守卫，它当场拦下。
    assert.throws(
      () => assertNotProtectedEvidence(['reports/gold-matrix.json']),
      (error: unknown) =>
        error instanceof RetentionError && error.code === 'RETENTION_PROTECTED_TARGET',
      '守卫必须拦下受保护的判定证据路径',
    );
    assert.throws(
      () => assertNotProtectedEvidence(['tests/gold/GOLD-001.json']),
      (error: unknown) =>
        error instanceof RetentionError && error.code === 'RETENTION_PROTECTED_TARGET',
    );
    // 普通目标不受影响。
    assert.doesNotThrow(() => assertNotProtectedEvidence(['audit_2023']));
    assert.deepEqual([...PROTECTED_EVIDENCE_PATTERNS], ['tests/gold', 'reports/gold-matrix']);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M8-b · 用量统计说得清：每张表几行、占多少字节', () => {
  const { db, dir } = tempDb();
  try {
    const at = '2026-03-05T09:12:00+08:00';
    appendAuditRow(db, auditEntry(at), () => at);
    appendEvent(db, { event_type: 'case_changed', case_id: CASE_ID, payload: { a: 1 } }, { now: () => at });

    const usage = storageUsage(db, () => at);
    assert.ok(usage.page_size > 0);
    assert.ok(usage.page_count > 0);
    assert.equal(usage.total_bytes, usage.page_size * usage.page_count);

    const byName = new Map(usage.tables.map((item) => [item.name, item]));
    assert.ok(byName.has('audit_log'));
    assert.ok(byName.has('audit_2026'));
    assert.ok(byName.has('events_2026'));
    assert.equal(byName.get('audit_2026')?.kind, 'partition');
    assert.equal(byName.get('audit_log')?.kind, 'live');
    assert.equal(byName.get('audit_log')?.rows, 1);
    assert.equal(byName.get('audit_2026')?.rows, 1);
    assert.ok((byName.get('audit_2026')?.bytes ?? 0) > 0, '分区表占用字节必须能从 dbstat 读出来');
    assert.ok(usage.partitions.some((item) => item.table === 'audit_2026'));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M8-b · 分区写失败看得见且不阻断业务写', () => {
  const { db, dir } = tempDb();
  try {
    clearPartitionWriteFailures();
    // 先造一张与年度分区表同名的「障碍表」：结构不对，写入必然失败。
    db.exec('CREATE TABLE audit_2026 (wrong_column TEXT)');
    const at = '2026-03-05T09:12:00+08:00';

    // 审计行照常写进实时表——分区写失败不阻断业务写。
    const record = appendAuditRow(db, auditEntry(at), () => at);
    assert.equal(record.case_id, CASE_ID);
    const live = db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number };
    assert.equal(live.n, 1);

    // 失败被记进失败桶，看得见。
    const failures = recentPartitionWriteFailures();
    assert.equal(failures.length, 1);
    assert.equal(failures[0].kind, 'audit');
    assert.ok(failures[0].reason.length > 0);

    // 用量接口里也能读到失败。
    const usage = storageUsage(db, () => at);
    assert.equal(usage.partition_write_failures.length, 1);
    clearPartitionWriteFailures();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M8-b · 当年分区表补齐：分区写失败漏掉的行会被归档任务补上', () => {
  const { db, dir } = tempDb();
  try {
    const now = '2026-06-10T08:00:00+08:00';
    // 造一行「当年」的审计，并模拟当年分区表写失败（分区表结构不对）。
    db.exec('CREATE TABLE audit_2026 (wrong_column TEXT)');
    const at = '2026-02-01T08:00:00+08:00';
    appendAuditRow(db, auditEntry(at), () => at);
    const liveRows = db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number };
    assert.equal(liveRows.n, 1);

    // 把结构不对的分区表换成正确的（模拟「分区表缺失或写失败后被修好」）。
    db.exec('DROP TABLE audit_2026');
    const result = runRetention(db, { retainYears: 3, now: () => now });

    // 当年分区表被补齐：这一行现在在分区表里，行数与实时表一致。
    const partitionRows = db.prepare('SELECT COUNT(*) AS n FROM audit_2026').get() as { n: number };
    assert.equal(partitionRows.n, 1);
    assert.equal(result.backfilled.length, 1);
    assert.equal(result.backfilled[0].table, 'audit_2026');
    assert.equal(result.backfilled[0].rows, 1);
    // 当年的行仍留在实时表工作集里（没被搬走）。
    const after = db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number };
    assert.equal(after.n, 1);
    assert.equal(result.moved.length, 0);

    // 再跑一趟：不重复补写（分区表已齐），也不重复写清理日志。
    const logCount = listCleanupLog(db).length;
    const second = runRetention(db, { retainYears: 3, now: () => now });
    assert.equal(second.backfilled.length, 0);
    assert.equal(listCleanupLog(db).length, logCount);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M8-b · 口径自检：年份解析、表名反解、保留年数校验', () => {
  assert.equal(yearOfTimestamp('2026-03-05T09:12:00+08:00'), 2026);
  assert.equal(yearOfTimestamp('2026-03-05T09:12:00.000Z'), 2026);
  assert.equal(yearOfTimestamp('not-a-date'), undefined);
  assert.equal(yearOfTimestamp(''), undefined);
  assert.equal(yearOfTimestamp(null), undefined);
  assert.equal(yearOfTimestamp(new Date('2027-01-01T00:00:00Z')), 2027);

  assert.equal(partitionTableName('events', 2026), 'events_2026');
  assert.equal(partitionTableName('audit', 2026), 'audit_2026');

  const { db, dir } = tempDb();
  try {
    assert.throws(
      () => runRetention(db, { retainYears: 0 }),
      (error: unknown) =>
        error instanceof RetentionError && error.code === 'RETENTION_RETAIN_YEARS_INVALID',
      '保留年数必须是正整数',
    );
    assert.equal(DEFAULT_RETAIN_YEARS, 3);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
