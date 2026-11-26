/**
 * 判据版本追踪的测试（spec.md §5.4）。
 *
 * 这一组测试盯的是四件事：
 *
 * 1. **规则或依据改了，版本号必须递增**——否则「当时按哪版判的」这个答案会前后不一致；
 * 2. **同一份判据，版本号必须稳定**——同一把指纹不能重排号；
 * 3. **判定结果与方案条目都带着版本号**——不带着就等于没追踪；
 * 4. **按台次 + 方案版本能回看当时的判据集合**——查不到时要如实说查不到。
 *
 * 全部用临时目录，不碰仓库里的判据版本登记表。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { RULE_BASIS } from './basis.ts';
import { buildArchiveIndex, parseArchiveSample } from '../dicomweb/metadata.ts';
import type { RawRecord } from '../dicomweb/metadata.ts';
import { buildPlanEntries, toCsv } from '../domain/planEntry.ts';
import { PlanVersionStore } from '../store/planVersions.ts';
import { recallRuleSetForPlanVersion } from '../store/ruleSetRecall.ts';
import { assertWritable } from './engine.ts';
import { evaluateCase, loadGoldFixtures } from './evaluate.ts';
import {
  RuleSetRegistryError,
  computeRuleSetDigest,
  currentRuleSetVersionLabel,
  readRuleSetRegistry,
  recallRuleSetByLabel,
  resolveRuleSetVersion,
} from './version.ts';
import type { CaseRecord, MeasurementRecord } from '../domain/types.ts';

const STUDY_UID = '1.2.840.113619.2.55.3.604688435.782.1750000001';
const SERIES_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001';
const SOP_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001.12';

const CASE_RECORD: CaseRecord = {
  case_id: 'TK20261124001',
  encounter_no: 'ZY20261124001',
  patient_id: 'P0001',
  dept_code: 'GK',
  operation_level: 'IV',
  body_part: 'L_FEMUR_NECK',
  scheduled_at: '2026-11-25T08:30:00+08:00',
  surgeon_code: 'D0017',
  surgeon_name: '示例术者',
  status: 'scheduled',
};

const ARCHIVE_RAW: RawRecord = {
  series: [
    {
      seriesInstanceUid: SERIES_UID,
      studyInstanceUid: STUDY_UID,
      instances: [{ sopInstanceUid: SOP_UID, seriesInstanceUid: SERIES_UID, instanceNumber: 12 }],
    },
  ],
};

function measurement(overrides: Partial<MeasurementRecord> = {}): MeasurementRecord {
  return {
    measurement_id: 'M001',
    tool_name: 'length',
    points: [
      { x: 120.5, y: 240.25 },
      { x: 208.5, y: 240.25 },
    ],
    unit: 'mm',
    study_instance_uid: STUDY_UID,
    reference_series_uid: SERIES_UID,
    sop_instance_uid: SOP_UID,
    frame_number: 12,
    created_by: 'D0017',
    created_at: '2026-11-24T09:12:00+08:00',
    revision: 1,
    ...overrides,
  };
}

/** 临时目录（每个用例一个，结束即删）。 */
function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'preop-ruleset-'));
}

test('规则改动后判据版本递增；同一份判据版本号稳定（只增不改，不重排号）', () => {
  const dir = tempDir();
  try {
    const registryPath = join(dir, 'rule-versions.json');

    const v1 = resolveRuleSetVersion({ registry_path: registryPath });
    assert.equal(v1.version, 1, '第一份判据应当是第 1 版');
    assert.equal(v1.label, 'rv-0001');

    // 改一条规则的判定算子 → 指纹变 → 版本递增。
    const changedRules = {
      ...RULE_BASIS,
      R1: { ...RULE_BASIS.R1, operator: `${RULE_BASIS.R1.operator}（本轮改过）` },
    };
    const v2 = resolveRuleSetVersion({ registry_path: registryPath, rules: changedRules });
    assert.equal(v2.version, 2, '规则定义改了，版本号必须递增');
    assert.equal(v2.label, 'rv-0002');
    assert.notEqual(v2.digest, v1.digest, '规则改了，指纹必须不一样');
    assert.notEqual(v2.rule_digest, v1.rule_digest, '规则定义哈希必须变');

    // 回到原来的判据 → 仍然是第 1 版（账本只增不改，不重排号）。
    const v1Again = resolveRuleSetVersion({ registry_path: registryPath });
    assert.equal(v1Again.version, 1, '同一份判据不得重排版本号');
    assert.equal(v1Again.digest, v1.digest);

    const registry = readRuleSetRegistry(registryPath);
    assert.equal(registry.versions.length, 2, '账本里应当只有两行（追加，不覆盖）');
    assert.deepEqual(
      registry.versions.map((item) => item.version),
      [1, 2],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('依据文件内容改了，依据哈希必须变（判据版本随之递增）', () => {
  const dir = tempDir();
  try {
    const first = join(dir, 'basis-a.html');
    const second = join(dir, 'basis-b.html');
    writeFileSync(first, '<p>术前讨论的结论应当记入病历。</p>', 'utf8');
    writeFileSync(second, '<p>术前讨论的结论应当记入病历，并留存。</p>', 'utf8');

    const digestA = computeRuleSetDigest({ basis_files: [first] });
    const digestB = computeRuleSetDigest({ basis_files: [second] });
    assert.notEqual(digestA.basis_digest, digestB.basis_digest, '依据文件内容改了，依据哈希必须变');
    assert.notEqual(digestA.digest, digestB.digest, '依据改了，总指纹必须变');

    // 同一份依据 → 指纹稳定（重复算两次一致）。
    const again = computeRuleSetDigest({ basis_files: [first] });
    assert.equal(again.digest, digestA.digest, '同一份判据重复计算必须得到同一个指纹');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('判定结果与方案条目都带着判据版本号（CSV 里也落盘）', () => {
  const archive = buildArchiveIndex(parseArchiveSample(ARCHIVE_RAW));
  const outcome = buildPlanEntries(CASE_RECORD, [measurement()], archive);
  const label = currentRuleSetVersionLabel();

  assert.equal(outcome.entries.length, 1);
  assert.equal(
    outcome.entries[0]?.rule_set_version,
    label,
    '每条方案条目都要带上判据版本号：否则内审问「按哪版判的」没人答得上来',
  );

  const csv = toCsv(outcome.entries);
  const lines = csv.trim().split('\n');
  assert.ok((lines[0] ?? '').includes('rule_set_version'), 'CSV 表头要有判据版本列');
  assert.ok((lines[1] ?? '').includes(label), 'CSV 行里要有具体的判据版本号');

  // 写回前的闸口结论同样带版本号。
  const evaluation = assertWritable({
    raw_payload: { case_id: CASE_RECORD.case_id, entries: [] },
    plan: {
      case_id: CASE_RECORD.case_id,
      encounter_no: CASE_RECORD.encounter_no,
      plan_version: 1,
      status: 'pending_confirm',
      entries: [],
      confirmed_by: CASE_RECORD.surgeon_code,
      idempotency_key: `plan/${CASE_RECORD.case_id}/1`,
    },
    case_context: {
      case_id: CASE_RECORD.case_id,
      encounter_no: CASE_RECORD.encounter_no,
      patient_id: CASE_RECORD.patient_id,
      surgeon_code: CASE_RECORD.surgeon_code,
    },
  });
  assert.equal(evaluation.rule_set_version, label, '闸口结论也要带判据版本号');

  // 金标准判定结果同样带版本号。
  const fixtures = loadGoldFixtures(join(process.cwd(), 'tests', 'gold'));
  const first = evaluateCase(fixtures[0]);
  assert.equal(first.rule_set_version, label, '每条判定结果都要带判据版本号');
});

test('按台次 + 方案版本能回看当时的判据集合；查不到时如实说查不到', () => {
  const dir = tempDir();
  try {
    const registryPath = join(dir, 'rule-versions.json');
    const dbPath = join(dir, 'preop.db');

    // 登记当前判据版本，得到一个确切的版本号。
    const version = resolveRuleSetVersion({ registry_path: registryPath });
    assert.equal(version.version, 1);

    const store = new PlanVersionStore({ path: dbPath });
    try {
      store.submitVersion({
        case_id: CASE_RECORD.case_id,
        plan_version: 1,
        entries: [],
        actor: 'D0017',
        rule_set_version: version.label,
      });
    } finally {
      store.close();
    }

    const recall = recallRuleSetForPlanVersion({
      case_id: CASE_RECORD.case_id,
      plan_version: 1,
      db_path: dbPath,
      registry_path: registryPath,
    });
    assert.equal(recall.found, true, '这一版记了判据版本号，应当能回看');
    assert.equal(recall.rule_set_version, version.label);
    assert.equal(recall.version?.version, version.version);
    assert.ok((recall.version?.snapshot.rows.length ?? 0) > 0, '回看要给出当时的判据集合快照');
    assert.ok(
      (recall.version?.snapshot.rows ?? []).some((row) => row.rule_id === 'R1'),
      '快照里应当有 R1（依据与算子都在）',
    );

    // 查一个不存在的方案版本 → 查不到，写清原因。
    const missing = recallRuleSetForPlanVersion({
      case_id: CASE_RECORD.case_id,
      plan_version: 9,
      db_path: dbPath,
      registry_path: registryPath,
    });
    assert.equal(missing.found, false);
    assert.match(missing.reason, /版本链上没有第 9 版/);

    // 标签在账本里查不到 → 查不到，不拿当前判据凑数。
    const orphan = recallRuleSetByLabel('rv-9999', {
      registry_path: registryPath,
      case_id: CASE_RECORD.case_id,
      plan_version: 1,
    });
    assert.equal(orphan.found, false);
    assert.match(orphan.reason, /查不到/);
    assert.equal(orphan.version, null, '查不到时不得拿当前判据顶替');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('版本链上每一版都记着自己是在哪一版判据下产出的', () => {
  const dir = tempDir();
  try {
    const registryPath = join(dir, 'rule-versions.json');
    const dbPath = join(dir, 'preop.db');
    const version = resolveRuleSetVersion({ registry_path: registryPath });

    const store = new PlanVersionStore({ path: dbPath, registry_path: registryPath });
    try {
      const submitted = store.submitVersion({
        case_id: 'TK20261124999',
        plan_version: 1,
        entries: [],
        actor: 'D0017',
      });
      assert.equal(
        submitted.record.rule_set_version,
        version.label,
        '没显式给判据版本时，应当记成当前判据版本',
      );

      const listed = store.listVersions('TK20261124999');
      assert.equal(listed[0]?.rule_set_version, version.label, '版本链读出来也要带判据版本号');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('登记表损坏时报错，不静默重建（重排版本号会让「当时按哪版判的」前后不一致）', () => {
  const dir = tempDir();
  try {
    const registryPath = join(dir, 'rule-versions.json');
    writeFileSync(registryPath, '{ 这不是合法 JSON', 'utf8');
    assert.throws(
      () => readRuleSetRegistry(registryPath),
      (error: unknown) => error instanceof RuleSetRegistryError && error.code === 'RULE_SET_REGISTRY_CORRUPTED',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
