#!/usr/bin/env node
/**
 * 播种确认层演示数据（真库、真条目、真状态机）。
 *
 * 为什么要这个脚本：确认层（T48）要核的是「这一版方案能不能确认、依据哪条序列、
 * 缺什么、依据哪条条款」。这些结论得有**真的方案条目**才谈得上——
 * 空方案进去只会得到一句「没有条目」，看不出这个产品到底在干什么。
 *
 * 本脚本做四件事，全部走产品自己的模块（不手工塞 SQL）：
 *
 * 1. 读样例台次与样例归档，按 `domain/planEntry.ts` 算出方案条目；
 * 2. 把样例测量写进测量库（方案条目列与确认层读的是同一批条目）；
 * 3. 提交**两版**方案：
 *    - 第 1 版 = 全部条目（含待补条目）→ 用来演示 R1 拒判的展示；
 *    - 第 2 版 = 只含**已绑定**的条目 → 用来演示「可以确认」与写回三态；
 * 4. 把两版都推进到「待确认」（术者已提交、尚未确认）。
 *
 * 「待补条目不进方案版本」是产品口径，不是脚本取巧：没有序列引用的条目
 * 写回时必然被 R1 挡下（R1：方案条目必须绑定到具体影像序列或实例），
 * 它们留在方案条目列里等补齐，不随方案挂回排台。
 *
 * 用法：
 *   PREOP_DB_PATH=/tmp/demo.db node scripts/seed-confirm-demo.ts
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildArchiveIndex, parseArchiveSample } from '../server/src/dicomweb/metadata.ts';
import { buildPlanEntries } from '../server/src/domain/planEntry.ts';
import type { CaseRecord, MeasurementRecord, PlanEntry } from '../server/src/domain/types.ts';
import { MeasurementStore } from '../server/src/measurements/store.ts';
import { PlanStateStore } from '../server/src/store/planStates.ts';
import { PlanVersionStore } from '../server/src/store/planVersions.ts';
import { submitPlanVersion } from '../server/src/store/planVersionFlow.ts';
import { PLAN_ACTOR_ROLES, PLAN_TRANSITION_TRIGGERS } from '../server/src/domain/planState.ts';
import type { RawRecord } from '../server/src/dicomweb/metadata.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function argOf(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  if (index >= 0 && process.argv[index + 1]) return resolve(process.argv[index + 1] as string);
  return fallback;
}

const dbPath = argOf('--db', process.env.PREOP_DB_PATH ?? join(PROJECT_ROOT, 'data', 'preop-imaging-plan.db'));
const casePath = argOf('--case', join(PROJECT_ROOT, 'tests', 'samples', 'case-sample.json'));
const seriesPath = argOf('--series', join(PROJECT_ROOT, 'tests', 'samples', 'dicom-series-sample.json'));

mkdirSync(dirname(dbPath), { recursive: true });

const caseRaw = JSON.parse(readFileSync(casePath, 'utf8')) as {
  case: RawRecord;
  measurements: MeasurementRecord[];
};
/**
 * 台次时间归一（与 `cli.ts` 的 `normalizeScheduledAt` 同一口径：
 * `YYYY-MM-DDTHH:mm:ss+08:00` 与 `YYYY/MM/DD HH:mm` 两种院内常见写法）。
 */
function normalizeScheduledAt(value: string): string {
  const iso = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(:(\d{2}))?([+-]\d{2}:\d{2}|Z)?$/.exec(value);
  if (iso) return value;
  const slash = /^(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (slash) {
    const [, y, m, d, hh, mm, ss] = slash;
    return `${y}-${m}-${d}T${hh}:${mm}:${ss ?? '00'}+08:00`;
  }
  return value;
}

const caseRecord: CaseRecord = {
  ...(caseRaw.case as unknown as CaseRecord),
  scheduled_at: normalizeScheduledAt(String(caseRaw.case.scheduled_at ?? '')),
};
const measurements = caseRaw.measurements ?? [];
const archiveRaw = JSON.parse(readFileSync(seriesPath, 'utf8')) as unknown;
const archive = buildArchiveIndex(parseArchiveSample(archiveRaw));

const outcome = buildPlanEntries(caseRecord, measurements, archive);
const allEntries: PlanEntry[] = outcome.entries;
const boundEntries = allEntries.filter(
  (entry) => entry.granularity === 'instance' || entry.granularity === 'series',
);

const measurementStore = new MeasurementStore({ path: dbPath });
const planStateStore = new PlanStateStore({ path: dbPath });
const planVersionStore = new PlanVersionStore({ path: dbPath });

// 1. 测量记录（方案条目列与确认层读的是同一批）。
let added = 0;
for (const record of measurements) {
  if (measurementStore.has(record.measurement_id)) continue;
  measurementStore.addMeasurement({
    case_id: caseRecord.case_id,
    record: { ...record, created_by: record.created_by ?? caseRecord.surgeon_code },
    actor: record.created_by ?? caseRecord.surgeon_code,
  });
  added += 1;
}

// 2. 两版方案：第 1 版含待补条目（演示 R1），第 2 版只含已绑定条目（演示可确认）。
const versions: Array<{ version: number; entries: PlanEntry[]; note: string }> = [
  { version: 1, entries: allEntries, note: '全量条目（含待补条目）——R1 拒判演示' },
  { version: 2, entries: boundEntries, note: '只含已绑定条目——可确认与写回三态演示' },
];

for (const item of versions) {
  const submitted = submitPlanVersion(
    planVersionStore,
    planStateStore,
    {
      case_id: caseRecord.case_id,
      plan_version: item.version,
      entries: item.entries,
      actor: caseRecord.surgeon_code,
      at: '2026-11-26T08:40:00+08:00',
      note: item.note,
    },
    {},
  );
  const state = planStateStore.getPlanState(caseRecord.case_id, item.version);
  if (state?.status === 'draft') {
    planStateStore.advancePlanState(caseRecord.case_id, item.version, 'pending_confirm', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
      role: PLAN_ACTOR_ROLES.SURGEON,
      actor: caseRecord.surgeon_code,
      case_id: caseRecord.case_id,
      plan_version: item.version,
      note: '术者提交方案待确认',
    });
  }
  console.log(
    `  第 ${item.version} 版：${submitted.record.entry_count} 条（${item.note}）→ 状态 ${planStateStore.getPlanState(caseRecord.case_id, item.version)?.status_label ?? '未知'}`,
  );
}

console.log('确认层演示数据已播种：');
console.log(`  库文件：${dbPath}`);
console.log(`  台次：${caseRecord.case_id}（术者 ${caseRecord.surgeon_code} ${caseRecord.surgeon_name}，患者标识 ${caseRecord.patient_id}）`);
console.log(`  测量：${measurements.length} 条（本次新增 ${added} 条）`);
console.log(`  方案条目：全量 ${allEntries.length} 条 / 已绑定 ${boundEntries.length} 条`);
console.log(`  当前版本：${planVersionStore.getCurrentVersion(caseRecord.case_id) ?? '—'}`);

measurementStore.close();
