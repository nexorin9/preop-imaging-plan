#!/usr/bin/env node
/**
 * 存储容量测算（M8-b · 归档与保留期）。
 *
 * ## 为什么要有这个脚本
 *
 * 「保留最近 3 年」这句话要落地，就得先知道一年会攒多少字节。
 * 凭印象拍数字（"大概几 MB 吧"）撑不过第二次内审——**库到底会不会变成
 * 排台室的负担**这个问题必须有一个能复算的数。
 *
 * 所以这里不猜：
 * 1. 按本产品的**真实动作流**逐条列出「一台手术会产生哪些事件、哪些审计行」；
 * 2. 用**真实的表结构**（`store/schema.ts` 的 DDL，含索引与触发器）灌入 N 台手术的数据；
 * 3. 用 SQLite 的 `dbstat` 量**实际占用字节**（含索引页，不含空表壳）；
 * 4. 按日均 10–20 台折算年量与保留期峰值，落 `reports/storage-capacity.json`。
 *
 * 结论写在 `docs/storage.md` 的「容量估算」一节，数字来自本脚本的产物。
 *
 * 用法：`npm run report:storage-capacity`（可 `--cases N` 调整模拟台数）。
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { migrate } from '../server/src/store/migrate.ts';
import { appendAuditPartitionRow, appendEventPartitionRow } from '../server/src/store/retention.ts';
import type { AuditAction, AuditEntryInput, AuditEvent } from '../server/src/domain/audit.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 日均台次（产品定位里的下限与上限，见 spec.md 第 1 节）。 */
const CASES_PER_DAY_LOW = 10;
const CASES_PER_DAY_HIGH = 20;

/** 保留年数（与 `store/retention.ts` 的默认值一致）。 */
const RETAIN_YEARS = 3;

/**
 * 一台手术会产生的事件（`events` 表）。
 *
 * 逐条对应本产品的真实动作流，不是拍脑袋的数：
 * 排台快照同步 → 台次状态迁移 → 方案状态迁移（4 态里的每次推进）→ 术者确认
 * → 写回尝试与回执 → 队列状态 → 两次导出 → 术前讨论结论 → 测量批次落库。
 */
const EVENT_TEMPLATES: Array<{ event_type: string; payload: unknown }> = [
  { event_type: 'case_snapshot_updated', payload: { status: 'scheduled', source: 'or_scheduling_api' } },
  { event_type: 'case_state_changed', payload: { from: 'scheduled', to: 'in_progress' } },
  { event_type: 'plan_state_changed', payload: { from: 'draft', to: 'pending_confirm', plan_version: 1 } },
  { event_type: 'plan_state_changed', payload: { from: 'pending_confirm', to: 'written_back', plan_version: 1 } },
  { event_type: 'plan_confirmed', payload: { plan_version: 1, confirmed_by: 'D0017' } },
  { event_type: 'writeback_attempted', payload: { attempt: 1, idempotency_key: 'plan/TK20261124001/1' } },
  { event_type: 'writeback_receipt_received', payload: { receipt_code: 'RC-20261125-0011', http_status: 200 } },
  { event_type: 'writeback_queue_changed', payload: { from: 'pending', to: 'succeeded' } },
  { event_type: 'plan_card_exported', payload: { rows: 7, format: 'html' } },
  { event_type: 'measurements_exported', payload: { rows: 7, format: 'csv' } },
  { event_type: 'consult_note_recorded', payload: { source: 'live', conclusion_chars: 48 } },
  { event_type: 'measurement_batch_saved', payload: { count: 7, tool: 'length' } },
];

/**
 * 一台手术会产生���审计行（`audit_log` 表）。
 *
 * 与 `store/audit.ts` 的写入点一一对应：台次状态迁移（2 次）、方案状态迁移（2 次）、
 * 术者确认、写回尝试、写回成功、两次导出、术前讨论结论。
 */
const AUDIT_TEMPLATES: Array<{
  action: AuditAction;
  event: AuditEvent;
  series_refs: unknown[];
  basis_refs: unknown[];
  note: string;
}> = [
  {
    action: 'state_transition',
    event: 'case_state_transition',
    series_refs: [],
    basis_refs: [],
    note: '台次状态推进',
  },
  {
    action: 'state_transition',
    event: 'case_state_transition',
    series_refs: [],
    basis_refs: [],
    note: '台次状态推进',
  },
  {
    action: 'state_transition',
    event: 'plan_state_transition',
    series_refs: [],
    basis_refs: [],
    note: '方案状态推进',
  },
  {
    action: 'state_transition',
    event: 'plan_state_transition',
    series_refs: [],
    basis_refs: [],
    note: '方案状态推进',
  },
  {
    action: 'confirmation',
    event: 'plan_confirmed',
    series_refs: [],
    basis_refs: [],
    note: '术者本人确认本版方案，确认后方可写回排台',
  },
  {
    action: 'writeback',
    event: 'writeback_attempted',
    series_refs: [],
    basis_refs: [],
    note: '写回请求已发出',
  },
  {
    action: 'writeback',
    event: 'writeback_succeeded',
    series_refs: [],
    basis_refs: [],
    note: '写回成功（真实回执）',
  },
  {
    action: 'export',
    event: 'plan_card_exported',
    series_refs: [],
    basis_refs: [],
    note: '导出方案卡',
  },
  {
    action: 'export',
    event: 'measurements_exported',
    series_refs: [],
    basis_refs: [],
    note: '导出测量明细',
  },
  {
    action: 'consult_note',
    event: 'consult_note_recorded',
    series_refs: [],
    basis_refs: [],
    note: '术前讨论结论已记入病历（真实回执）',
  },
];

/** 从库里量一张表（含其索引）占用的字节。 */
function tableBytes(db: DatabaseSync, table: string): number {
  const rows = db
    .prepare(
      `SELECT name, SUM(pgsize) AS bytes FROM dbstat
        WHERE name = ? OR name IN (SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?)
        GROUP BY name`,
    )
    .all(table, table) as { name: string; bytes: number }[];
  return rows.reduce((total, row) => total + Number(row.bytes ?? 0), 0);
}

function main(): number {
  let cases = 200;
  let outPath = join(PROJECT_ROOT, 'reports', 'storage-capacity.json');
  for (let i = 2; i < process.argv.length; i += 1) {
    if (process.argv[i] === '--cases' && process.argv[i + 1]) {
      cases = Number.parseInt(process.argv[i + 1], 10);
      i += 1;
    } else if (process.argv[i] === '--out' && process.argv[i + 1]) {
      outPath = resolve(process.argv[i + 1]);
      i += 1;
    }
  }
  if (!Number.isInteger(cases) || cases < 1) {
    console.error(`模拟台数必须是正整数：--cases ${cases}`);
    return 1;
  }

  const dbPath = join(PROJECT_ROOT, 'data', 'storage-capacity-probe.db');
  mkdirSync(dirname(dbPath), { recursive: true });
  rmSync(dbPath, { force: true });
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });

  const db = new DatabaseSync(dbPath);
  try {
    migrate(db);
    const now = '2026-06-10T08:00:00+08:00';
    let eventRows = 0;
    let auditRows = 0;

    for (let caseIndex = 0; caseIndex < cases; caseIndex += 1) {
      const caseId = `TK2026${String(caseIndex + 1).padStart(6, '0')}`;
      for (const template of EVENT_TEMPLATES) {
        const row = db
          .prepare(
            `INSERT INTO events (event_type, case_id, plan_version, payload_json, created_by, occurred_at)
             VALUES (?, ?, 1, ?, 'D0017', ?)`,
          )
          .run(template.event_type, caseId, JSON.stringify(template.payload), now);
        const eventId = Number((row as { lastInsertRowid?: number | bigint }).lastInsertRowid ?? 0);
        appendEventPartitionRow(db, { event_type: template.event_type, case_id: caseId, payload: template.payload }, now, eventId);
        eventRows += 1;
      }
      for (const template of AUDIT_TEMPLATES) {
        const entry: AuditEntryInput = {
          case_id: caseId,
          plan_version: 1,
          action: template.action,
          event: template.event,
          actor: 'D0017',
          actor_role: 'surgeon',
          series_refs: template.series_refs as never,
          basis_refs: template.basis_refs as never,
          note: template.note,
          created_at: now,
        };
        const row = db
          .prepare(
            `INSERT INTO audit_log
               (case_id, plan_version, action, event, actor, actor_role, from_status, to_status,
                series_refs, basis_refs, idempotency_key, receipt_code, receipt_status, note, created_at)
             VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, NULL, NULL, ?, ?)`,
          )
          .run(
            caseId,
            1,
            template.action,
            template.event,
            'D0017',
            'surgeon',
            JSON.stringify(template.series_refs),
            JSON.stringify(template.basis_refs),
            template.note,
            now,
          );
        const auditId = Number((row as { lastInsertRowid?: number | bigint }).lastInsertRowid ?? 0);
        appendAuditPartitionRow(db, entry, now, auditId);
        auditRows += 1;
      }
    }

    const eventsBytes = tableBytes(db, 'events');
    const eventsPartitionBytes = tableBytes(db, 'events_2026');
    const auditBytes = tableBytes(db, 'audit_log');
    const auditPartitionBytes = tableBytes(db, 'audit_2026');

    const perEventBytes = eventRows > 0 ? eventsBytes / eventRows : 0;
    const perEventPartitionBytes = eventRows > 0 ? eventsPartitionBytes / eventRows : 0;
    const perAuditBytes = auditRows > 0 ? auditBytes / auditRows : 0;
    const perAuditPartitionBytes = auditRows > 0 ? auditPartitionBytes / auditRows : 0;

    // 一年：日均 10–20 台 × 365 天。
    const casesPerYearLow = CASES_PER_DAY_LOW * 365;
    const casesPerYearHigh = CASES_PER_DAY_HIGH * 365;
    const eventsPerYearLow = casesPerYearLow * EVENT_TEMPLATES.length;
    const eventsPerYearHigh = casesPerYearHigh * EVENT_TEMPLATES.length;
    const auditsPerYearLow = casesPerYearLow * AUDIT_TEMPLATES.length;
    const auditsPerYearHigh = casesPerYearHigh * AUDIT_TEMPLATES.length;

    const mb = (bytes: number): number => Math.round((bytes / (1024 * 1024)) * 100) / 100;
    const perYearLow =
      eventsPerYearLow * (perEventBytes + perEventPartitionBytes) +
      auditsPerYearLow * (perAuditBytes + perAuditPartitionBytes);
    const perYearHigh =
      eventsPerYearHigh * (perEventBytes + perEventPartitionBytes) +
      auditsPerYearHigh * (perAuditBytes + perAuditPartitionBytes);

    const report = {
      generated_at: new Date().toISOString(),
      method:
        '用真实 DDL（含索引与触发器）灌入模拟台数，用 SQLite dbstat 量实际占用字节，再按日均台次折算年量',
      probe: {
        cases,
        events_per_case: EVENT_TEMPLATES.length,
        audit_rows_per_case: AUDIT_TEMPLATES.length,
        event_rows: eventRows,
        audit_rows: auditRows,
      },
      measured_bytes: {
        events_table: eventsBytes,
        events_2026_partition: eventsPartitionBytes,
        audit_log_table: auditBytes,
        audit_2026_partition: auditPartitionBytes,
      },
      per_row_bytes: {
        event_in_live_table: Math.round(perEventBytes * 100) / 100,
        event_in_partition: Math.round(perEventPartitionBytes * 100) / 100,
        audit_in_live_table: Math.round(perAuditBytes * 100) / 100,
        audit_in_partition: Math.round(perAuditPartitionBytes * 100) / 100,
      },
      annual: {
        cases_per_day: [CASES_PER_DAY_LOW, CASES_PER_DAY_HIGH],
        cases_per_year: [casesPerYearLow, casesPerYearHigh],
        events_per_year: [eventsPerYearLow, eventsPerYearHigh],
        audit_rows_per_year: [auditsPerYearLow, auditsPerYearHigh],
        bytes_per_year: [mb(perYearLow), mb(perYearHigh)],
      },
      retention: {
        retain_years: RETAIN_YEARS,
        peak_bytes: [mb(perYearLow * RETAIN_YEARS), mb(perYearHigh * RETAIN_YEARS)],
        peak_mb: [mb(perYearLow * RETAIN_YEARS), mb(perYearHigh * RETAIN_YEARS)],
      },
      note:
        '当年数据在实时表与年度分区表各存一份（实时表是查询面，分区表是按年抽档面），' +
        '因此单行成本按两处相加计。',
    };

    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    console.log(
      `容量测算：${cases} 台模拟台次 → 每台 ${EVENT_TEMPLATES.length} 条事件 / ` +
        `${AUDIT_TEMPLATES.length} 行审计`,
    );
    console.log(
      `单行占用：事件 ${Math.round(perEventBytes)} B（实时表）/ ` +
        `${Math.round(perEventPartitionBytes)} B（分区表）；` +
        `审计 ${Math.round(perAuditBytes)} B / ${Math.round(perAuditPartitionBytes)} B`,
    );
    console.log(
      `年增量：${mb(perYearLow)}–${mb(perYearHigh)} MB` +
        `（事件 ${eventsPerYearLow}–${eventsPerYearHigh} 条 / 审计 ${auditsPerYearLow}–${auditsPerYearHigh} 行）`,
    );
    console.log(`保留 ${RETAIN_YEARS} 年峰值：${mb(perYearLow * RETAIN_YEARS)}–${mb(perYearHigh * RETAIN_YEARS)} MB`);
    console.log(`产物：${outPath}`);
    return 0;
  } finally {
    db.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
}

process.exitCode = main();
