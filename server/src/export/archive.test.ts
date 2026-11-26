/**
 * 归档包测试（T55 · M11-b）。
 *
 * 这一组测试盯八件事：
 *
 * 1. **归档目录与文件名**：按台次与版本分目录；文件名必含台次号与版本号。
 * 2. **归档清单**：产物清单 + 字节数 + 指纹 + 脱敏状态 + 对账结论。
 * 3. **逐行对账**：方案卡的每一行 ↔ CSV 的每一行，参数 / 测值 / 单位 /
 *    粒度 / 序列引用 / 层号全部对上；对不上时逐条报出差异。
 * 4. **CSV 解析**：引号包裹、字段内换行、双写引号、BOM、列数不符。
 * 5. **审计包四段**：条目 + 写回回执 + 审计流水 + 元数据快照，缺什么写什么。
 * 6. **脱敏兜底**：产物里漏出住院号 / 姓名时判漏出；显式授权放行的那几项不算。
 * 7. **默认脱敏**：归档产物里不含术者姓名与住院号。
 * 8. **打印样式定稿**：A4 版心 / 去交互元素 / 条目行不跨页 / 签字区不跨页。
 *
 * 外加一组**落盘级**断言（真起一次归档，读回磁盘上的文件核对）。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildArchiveIndex, parseArchiveSample } from '../dicomweb/metadata.ts';
import { buildPlanCard } from '../domain/planCard.ts';
import type { CaseRecord, PlanEntry } from '../domain/types.ts';
import {
  archiveDirectoryFor,
  archiveFileName,
  buildArchiveManifest,
  fingerprintArtifact,
  sanitizeCaseId,
} from './archive.ts';
import { buildArchiveBundle, collectWritebackReceipts, verifyArchivedBundle } from './archiveBundle.ts';
import { buildAuditPackage, buildMetadataSnapshot } from './auditPackage.ts';
import { parseCsv, verifyCardAgainstCsv } from './consistency.ts';
import { scanArtifactForLeaks, scanForIdentifiableLeak } from './privacy.ts';
import type { AuditRecord } from '../domain/audit.ts';

const PROJECT_ROOT = join(import.meta.dirname, '..', '..', '..');

const CASE_RECORD: CaseRecord = {
  case_id: 'TK20261124001',
  encounter_no: 'ZY20261124001',
  patient_id: 'P0001',
  dept_code: 'ORTHO',
  operation_level: '三级',
  body_part: 'FEMUR_NECK',
  scheduled_at: '2026-11-24T08:00:00+08:00',
  surgeon_code: 'D0017',
  surgeon_name: '张某某',
  status: 'scheduled',
};

/** 三条条目：实例级 / 序列级 / 待补。 */
function entriesOf(): PlanEntry[] {
  return [
    {
      param_name: '病灶长径',
      value: 88,
      unit: 'mm',
      tool_name: 'length',
      study_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750000001',
      series_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750010001',
      sop_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750010001.12',
      frame_number: 12,
      granularity: 'instance',
      note: '',
      measurement_id: 'M001',
      revision: 1,
      geometry: { length: 88 },
      basis_refs: [],
      rule_set_version: 'rv-0003',
    },
    {
      param_name: '病灶 ROI长径',
      value: 100,
      unit: 'mm',
      tool_name: 'elliptical_roi',
      study_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750000001',
      series_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750010002',
      sop_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750010002.22',
      frame_number: null,
      granularity: 'series',
      note: '缺层号，证据粒度降为序列级',
      measurement_id: 'M002',
      revision: 1,
      geometry: { longest_diameter: 100, shortest_diameter: 60 },
      basis_refs: [],
      rule_set_version: 'rv-0003',
    },
    {
      param_name: '入钉方向',
      value: null,
      unit: 'mm',
      tool_name: 'arrow',
      study_instance_uid: '',
      series_instance_uid: '',
      sop_instance_uid: '',
      frame_number: null,
      granularity: 'unbound',
      note: '缺绑定键',
      measurement_id: 'M003',
      revision: 1,
      geometry: {},
      basis_refs: [],
      rule_set_version: 'rv-0003',
    },
  ];
}

/* ------------------------------------------------------------------ *
 * 1. 归档目录与文件名
 * ------------------------------------------------------------------ */

test('归档目录按台次与版本分；文件名必含台次号与版本号', () => {
  assert.equal(archiveDirectoryFor('TK20261124001', 1), 'TK20261124001/v1');
  assert.equal(archiveDirectoryFor('TK20261124001', 3), 'TK20261124001/v3');

  const card = archiveFileName('plan_card', 'TK20261124001', 2);
  assert.ok(card.includes('TK20261124001'), '文件名必须含台次号');
  assert.ok(card.includes('v2'), '文件名必须含版本号');
  assert.ok(card.endsWith('.html'));

  const csv = archiveFileName('plan_entries_csv', 'TK20261124001', 2);
  assert.ok(csv.endsWith('.csv'));
  const pkg = archiveFileName('audit_package', 'TK20261124001', 2);
  assert.ok(pkg.endsWith('.json'));
  const manifest = archiveFileName('manifest', 'TK20261124001', 2);
  assert.ok(manifest.endsWith('.json'));
  assert.ok(manifest.startsWith('manifest-'));

  // 样式文件不按台次分副本：一份归档只带一份样式。
  assert.equal(archiveFileName('tokens_css', 'TK20261124001', 2), 'tokens.css');
  assert.equal(archiveFileName('export_css', 'TK20261124001', 2), 'plan-card-export.css');
});

test('台次号里带非法字符时文件名不越出目录', () => {
  assert.equal(sanitizeCaseId('TK/2026..11'), 'TK-2026.11');
  assert.equal(sanitizeCaseId('   '), 'unknown-case');
  const name = archiveFileName('plan_card', '../../etc/passwd', 1);
  assert.ok(!name.includes('/'), '文件名里不得出现路径分隔符');
  assert.ok(!name.includes('..'), '文件名里不得出现路径穿越');
});

test('归档清单：产物清单 + 指纹 + 脱敏状态 + 对账结论', () => {
  const fingerprint = fingerprintArtifact('术前影像方案卡');
  assert.ok(fingerprint.bytes > 0);
  assert.match(fingerprint.sha256, /^[0-9a-f]{64}$/);
  // 同内容同指纹，不同内容不同指纹——清单才答得出「还是不是当初那一份」。
  assert.equal(fingerprintArtifact('abc').sha256, fingerprintArtifact('abc').sha256);
  assert.notEqual(fingerprintArtifact('abc').sha256, fingerprintArtifact('abd').sha256);

  const manifest = buildArchiveManifest({
    case_id: 'TK20261124001',
    plan_version: 1,
    generated_at: '2026-11-26T09:00:00+08:00',
    directory: 'TK20261124001/v1',
    artifacts: [
      {
        kind: 'plan_card',
        file_name: 'plan-card-TK20261124001-v1.html',
        relative_path: 'TK20261124001/v1/plan-card-TK20261124001-v1.html',
        bytes: 100,
        sha256: 'a'.repeat(64),
        generated_at: '2026-11-26T09:00:00+08:00',
      },
    ],
    deidentification: {
      mode: 'default',
      included_identifiable_fields: [],
      excluded_identifiable_fields: ['surgeon_name', 'encounter_no'],
      audit_required: false,
      note: '默认脱敏',
    },
    consistency: {
      card_rows: 7,
      csv_rows: 7,
      matched_rows: 7,
      mismatched_rows: 0,
      note: '逐行对上',
    },
  });
  assert.equal(manifest.schema, 'preop-artifact-archive/v1');
  assert.equal(manifest.artifacts.length, 1);
  assert.equal(manifest.deidentification.mode, 'default');
  assert.equal(manifest.consistency.mismatched_rows, 0);
});

/* ------------------------------------------------------------------ *
 * 2. CSV 解析
 * ------------------------------------------------------------------ */

test('CSV 解析：BOM / 引号 / 字段内换行 / 双写引号 / 列数不符', () => {
  const csv =
    '﻿case_id,param_name,value,note\n' +
    'TK1,长度,88,"含逗号, 与引号""q"""\n' +
    'TK2,夹角,65.2,"跨行\n第二行"\n' +
    'TK3,短径,28,\n';
  const parsed = parseCsv(csv);
  assert.deepEqual(parsed.columns, ['case_id', 'param_name', 'value', 'note']);
  assert.equal(parsed.rows.length, 3);
  assert.equal(parsed.rows[0]?.cells.note, '含逗号, 与引号"q"');
  assert.equal(parsed.rows[1]?.cells.note, '跨行\n第二行');
  assert.equal(parsed.rows[2]?.cells.value, '28');
  assert.deepEqual(parsed.issues, []);
});

test('CSV 解析：列数不符要报出来（不能静默补空）', () => {
  const parsed = parseCsv('a,b,c\n1,2\n');
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.issues.length, 1);
  assert.match(parsed.issues[0] ?? '', /列数不符/);
});

test('CSV 解析：空表头与末尾换行不算问题', () => {
  assert.deepEqual(parseCsv('').issues, ['CSV 是空的：没有表头']);
  const parsed = parseCsv('a,b\n1,2\n');
  assert.equal(parsed.rows.length, 1);
  assert.deepEqual(parsed.issues, []);
});

/* ------------------------------------------------------------------ *
 * 3. 逐行对账
 * ------------------------------------------------------------------ */

test('对账：方案卡与 CSV 逐行对上（参数 / 测值 / 单位 / 粒度 / 序列引用 / 层号）', () => {
  const card = buildPlanCard({
    caseRecord: CASE_RECORD,
    entries: entriesOf(),
    planVersion: 1,
  });
  const csv = parseCsv(
    [
      'param_name,value,unit,granularity,series_instance_uid,frame_number,measurement_id',
      '病灶长径,88,mm,实例级,1.2.840.113619.2.55.3.604688435.782.1750010001,12,M001',
      '病灶 ROI长径,100,mm,序列级,1.2.840.113619.2.55.3.604688435.782.1750010002,,M002',
      '入钉方向,,mm,待补,,,M003',
    ].join('\n'),
  );
  const report = verifyCardAgainstCsv(
    card.rows.map((row) => ({
      measurement_id: row.measurement_id,
      param_name: row.param_name,
      value: row.value,
      unit: row.unit,
      granularity_label: row.granularity_label,
      series_instance_uid: row.series_instance_uid,
      frame_number: row.frame_number,
    })),
    csv,
  );
  assert.equal(report.verdict, 'aligned');
  assert.equal(report.card_rows, 3);
  assert.equal(report.csv_rows, 3);
  assert.equal(report.matched_rows, 3);
  assert.equal(report.mismatched_rows, 0);
});

test('对账：测值 / 粒度 / 序列引用对不上时逐条报出差异（不静默丢弃）', () => {
  const card = buildPlanCard({
    caseRecord: CASE_RECORD,
    entries: entriesOf(),
    planVersion: 1,
  });
  const csv = parseCsv(
    [
      'param_name,value,unit,granularity,series_instance_uid,frame_number,measurement_id',
      '病灶长径,99,mm,实例级,1.2.840.113619.2.55.3.604688435.782.1750010001,12,M001',
      '病灶 ROI长径,100,mm,序列级,1.2.840.113619.2.55.3.604688435.782.1750010002,,M002',
      '入钉方向,,mm,待补,,,M003',
    ].join('\n'),
  );
  const report = verifyCardAgainstCsv(
    card.rows.map((row) => ({
      measurement_id: row.measurement_id,
      param_name: row.param_name,
      value: row.value,
      unit: row.unit,
      granularity_label: row.granularity_label,
      series_instance_uid: row.series_instance_uid,
      frame_number: row.frame_number,
    })),
    csv,
  );
  assert.equal(report.verdict, 'mismatched');
  assert.equal(report.mismatched_rows, 1);
  const mismatch = report.mismatches[0];
  assert.equal(mismatch?.row_key, 'M001 / 病灶长径');
  assert.deepEqual(
    mismatch?.fields.map((field) => field.name),
    ['value'],
  );
  assert.equal(mismatch?.fields[0]?.card, '88');
  assert.equal(mismatch?.fields[0]?.csv, '99');
});

test('对账：CSV 里多出来的行也算差异（表里多了一条纸上看不到的数）', () => {
  const card = buildPlanCard({
    caseRecord: CASE_RECORD,
    entries: entriesOf().slice(0, 1),
    planVersion: 1,
  });
  const csv = parseCsv(
    [
      'param_name,value,unit,granularity,series_instance_uid,frame_number,measurement_id',
      '病灶长径,88,mm,实例级,1.2.840.113619.2.55.3.604688435.782.1750010001,12,M001',
      '多出来的一条,50,mm,实例级,1.2.840,3,M009',
    ].join('\n'),
  );
  const report = verifyCardAgainstCsv(
    card.rows.map((row) => ({
      measurement_id: row.measurement_id,
      param_name: row.param_name,
      value: row.value,
      unit: row.unit,
      granularity_label: row.granularity_label,
      series_instance_uid: row.series_instance_uid,
      frame_number: row.frame_number,
    })),
    csv,
  );
  assert.equal(report.verdict, 'mismatched');
  assert.ok(report.mismatches.some((item) => item.fields[0]?.card === '（方案卡上没有这一行）'));
});

/* ------------------------------------------------------------------ *
 * 4. 审计包四段
 * ------------------------------------------------------------------ */

test('审计包：四段齐全，缺什么写什么（不静默省略整段）', () => {
  const auditRecords: AuditRecord[] = [
    {
      audit_id: 1,
      case_id: 'TK20261124001',
      plan_version: 1,
      action: 'confirmation',
      event: 'plan_confirmed',
      actor: 'D0017',
      actor_role: 'surgeon',
      from_status: 'pending_confirm',
      to_status: 'draft',
      series_refs: [],
      basis_refs: [],
      idempotency_key: 'plan/TK20261124001/1',
      receipt_code: null,
      receipt_status: null,
      note: '术者本人确认',
      created_at: '2026-11-24T09:20:00+08:00',
    },
  ];
  const pkg = buildAuditPackage({
    case_id: 'TK20261124001',
    plan_version: 1,
    generated_at: '2026-11-26T09:00:00+08:00',
    idempotency_key: 'plan/TK20261124001/1',
    entries: entriesOf(),
    receipts: [],
    audit_records: auditRecords,
    archive_index: null,
    deidentification: {
      mode: 'default',
      included_identifiable_fields: [],
      excluded_identifiable_fields: ['surgeon_name', 'encounter_no'],
      audit_required: false,
      note: '默认脱敏',
    },
  });
  assert.equal(pkg.schema, 'preop-audit-package/v1');
  assert.equal(pkg.counts.entries, 3);
  assert.equal(pkg.counts.instance, 1);
  assert.equal(pkg.counts.series, 1);
  assert.equal(pkg.counts.unbound, 1);
  assert.equal(pkg.counts.receipts, 0);
  assert.equal(pkg.counts.audit_records, 1);
  // 元数据快照为空时那一段仍在，且写明为什么空。
  assert.equal(pkg.sections.length, 4);
  const snapshotSection = pkg.sections.find((section) => section.key === 'metadata_snapshot');
  assert.match(snapshotSection?.note ?? '', /没有可用的归档索引/);
  // 审计流水倒序（最近在前）。
  assert.equal(pkg.audit_trail.length, 1);
  assert.equal(pkg.audit_trail[0]?.event_label, '术者本人确认');
});

test('元数据快照：只快照本方案引用到的序列，并列出引用到的实例与层号', () => {
  const archive = buildArchiveIndex(
    parseArchiveSample(
      JSON.parse(
        readFileSync(join(PROJECT_ROOT, 'tests', 'samples', 'dicom-series-sample.json'), 'utf8'),
      ),
    ),
  );
  const snapshot = buildMetadataSnapshot(entriesOf(), archive);
  assert.equal(snapshot.length, 2);
  const first = snapshot.find((item) => item.series_instance_uid.endsWith('1750010001'));
  assert.ok(first, '应快照到第一条序列');
  assert.equal(first?.series_description, '左股骨颈 CT 定位');
  assert.equal(first?.modality, 'CT');
  assert.equal(first?.number_of_instances, 3);
  assert.equal(first?.referenced_instances.length, 1);
  assert.equal(first?.referenced_instances[0]?.frame_number, 12);
});

test('写回回执：队列行与审计流水两处都收（前者答状态，后者答回执）', () => {
  const receipts = collectWritebackReceipts(
    [
      {
        idempotency_key: 'plan/TK20261124001/1',
        plan_version: 1,
        queue_state: 'succeeded',
        attempt_count: 1,
        last_receipt_code: 'RC-20261124-0001',
        last_http_status: 200,
        last_error_code: null,
        updated_at: '2026-11-24T09:35:00+08:00',
      },
    ],
    [
      {
        audit_id: 3,
        case_id: 'TK20261124001',
        plan_version: 1,
        action: 'writeback',
        event: 'writeback_succeeded',
        actor: 'writeback-queue',
        actor_role: null,
        from_status: null,
        to_status: null,
        series_refs: [],
        basis_refs: [],
        idempotency_key: 'plan/TK20261124001/1',
        receipt_code: 'RC-20261124-0001',
        receipt_status: 200,
        note: '写回成功',
        created_at: '2026-11-24T09:35:00+08:00',
      },
    ],
  );
  assert.equal(receipts.length, 2);
  assert.ok(receipts.some((receipt) => receipt.queue_state === 'succeeded'));
  assert.ok(receipts.some((receipt) => receipt.receipt_code === 'RC-20261124-0001'));
});

/* ------------------------------------------------------------------ *
 * 5. 脱敏兜底
 * ------------------------------------------------------------------ */

test('脱敏兜底：产物里出现住院号 / 姓名时判漏出', () => {
  const values = [
    { label: '住院号', value: 'ZY20261124001' },
    { label: '患者姓名', value: '示例患者' },
    { label: '术者姓名', value: '张某某' },
  ];
  const leaks = scanForIdentifiableLeak(
    '抬头：住院号 ZY20261124001，术者 张某某',
    values,
  );
  assert.equal(leaks.length, 2);
  assert.ok(leaks.some((leak) => leak.label === '住院号'));
  assert.ok(leaks.some((leak) => leak.label === '术者姓名'));
  // 上下文要能定位，但不许把整份产物抄进报告。
  assert.ok((leaks[0]?.context.length ?? 0) <= 60);
});

test('脱敏兜底：显式授权放行的那几项不算漏出', () => {
  const values = [{ label: '住院号', value: 'ZY20261124001' }];
  assert.equal(scanForIdentifiableLeak('住院号 ZY20261124001', values).length, 1);
  assert.equal(scanForIdentifiableLeak('住院号 ZY20261124001', values, ['住院号']).length, 0);
});

test('脱敏兜底：CSV 表头里多出来的敏感列名也要报', () => {
  const leaks = scanArtifactForLeaks('case_id,patient_name,value\nTK1,示例患者,88\n', [], {
    isCsv: true,
  });
  assert.ok(leaks.some((leak) => leak.kind === 'column'));
});

/* ------------------------------------------------------------------ *
 * 6. 落盘级断言
 * ------------------------------------------------------------------ */

test('归档包落盘：四样产物齐 + 清单对得上 + 默认脱敏 + 逐行对上', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preop-archive-'));
  try {
    const result = buildArchiveBundle({
      caseRecord: CASE_RECORD,
      planVersion: 1,
      entries: entriesOf(),
      receipts: [],
      auditRecords: [],
      archiveIndex: null,
      rootDir: dir,
      styles: { tokens: ':root { --color-surface: var(--c-paper-50); }', export: '@media print { .no-print { display: none !important; } }' },
      generatedAt: '2026-11-26T09:00:00+08:00',
    });

    assert.equal(result.consistency.verdict, 'aligned');
    assert.equal(result.consistency.matched_rows, 3);
    assert.deepEqual(result.leaks, []);

    const files = readdirSync(result.directory).sort();
    assert.deepEqual(files, [
      'audit-package-TK20261124001-v1.json',
      'manifest-TK20261124001-v1.json',
      'plan-card-TK20261124001-v1.html',
      'plan-card-export.css',
      'plan-entries-TK20261124001-v1.csv',
      'tokens.css',
    ]);

    // 清单里的指纹与磁盘上的文件对得上。
    const manifest = JSON.parse(
      readFileSync(join(result.directory, 'manifest-TK20261124001-v1.json'), 'utf8'),
    ) as { artifacts: Array<{ file_name: string; bytes: number; sha256: string }> };
    for (const artifact of manifest.artifacts) {
      const content = readFileSync(join(result.directory, artifact.file_name));
      assert.equal(content.byteLength, artifact.bytes, `${artifact.file_name} 字节数对不上`);
      assert.equal(fingerprintArtifact(content).sha256, artifact.sha256);
    }

    // 默认脱敏：方案卡里不出现术者姓名与住院号。
    const html = readFileSync(join(result.directory, 'plan-card-TK20261124001-v1.html'), 'utf8');
    assert.ok(!html.includes('张某某'), '默认脱敏下方案卡不得带术者姓名');
    assert.ok(!html.includes('ZY20261124001'), '默认脱敏下方案卡不得带住院号');

    // 样式是**并排的兄弟文件**（相对路径引用）：整目录拷走照样打得出来，
    // 且颜色值集中在叫 tokens.css 的那一个文件里。
    assert.ok(html.includes('href="tokens.css"'), '方案卡应相对引用 tokens.css');
    assert.ok(html.includes('href="plan-card-export.css"'), '方案卡应相对引用导出样式');
    assert.ok(!html.includes('<style>'), '样式不应内联进归档里的 HTML');
    assert.ok(readFileSync(join(result.directory, 'tokens.css'), 'utf8').includes('--color-surface'));

    // CSV 带 UTF-8 BOM（Excel 直接打开不乱码）。
    const csv = readFileSync(join(result.directory, 'plan-entries-TK20261124001-v1.csv'));
    assert.equal(csv[0], 0xef);
    assert.equal(csv[1], 0xbb);
    assert.equal(csv[2], 0xbf);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('归档包事后复核：产物被动过之后复核判 tampered（不装作没发生）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preop-archive-tamper-'));
  try {
    const result = buildArchiveBundle({
      caseRecord: CASE_RECORD,
      planVersion: 1,
      entries: entriesOf(),
      receipts: [],
      auditRecords: [],
      archiveIndex: null,
      rootDir: dir,
      styles: { tokens: '', export: '' },
      generatedAt: '2026-11-26T09:00:00+08:00',
    });
    // 刚归档完：复核通过。
    const fresh = verifyArchivedBundle(result.directory);
    assert.equal(fresh.verdict, 'verified');
    assert.equal(fresh.fingerprints_ok, true);
    assert.equal(fresh.consistency.matched_rows, 3);

    // 有人把 CSV 里的测值改了 → 指纹对不上，复核判 tampered。
    const csvPath = join(result.directory, 'plan-entries-TK20261124001-v1.csv');
    writeFileSync(csvPath, readFileSync(csvPath, 'utf8').replace('88,mm', '99,mm'), 'utf8');
    const tampered = verifyArchivedBundle(result.directory);
    assert.equal(tampered.verdict, 'tampered');
    assert.equal(tampered.fingerprints_ok, false);
    assert.ok(tampered.fingerprint_failures.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('归档包事后复核：清单里的核对面与磁盘上的 CSV 逐行对上（不装本系统也能复核）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preop-archive-recheck-'));
  try {
    const result = buildArchiveBundle({
      caseRecord: CASE_RECORD,
      planVersion: 1,
      entries: entriesOf(),
      receipts: [],
      auditRecords: [],
      archiveIndex: null,
      rootDir: dir,
      styles: { tokens: '', export: '' },
      generatedAt: '2026-11-26T09:00:00+08:00',
    });
    const manifest = JSON.parse(
      readFileSync(join(result.directory, 'manifest-TK20261124001-v1.json'), 'utf8'),
    ) as { rows: Array<{ measurement_id: string; param_name: string; value: number | null }> };
    // 核对面逐行记着方案卡那一侧的取值——这是事后能自己复核的前提。
    assert.equal(manifest.rows.length, 3);
    assert.equal(manifest.rows[0]?.measurement_id, 'M001');
    assert.equal(manifest.rows[0]?.value, 88);
    assert.equal(manifest.rows[2]?.value, null);

    const recheck = verifyArchivedBundle(result.directory);
    assert.equal(recheck.consistency.verdict, 'aligned');
    assert.equal(recheck.consistency.card_rows, 3);
    assert.equal(recheck.consistency.csv_rows, 3);
    assert.equal(recheck.consistency.matched_rows, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 7. 打印样式定稿
 * ------------------------------------------------------------------ */

test('打印样式定稿：A4 版心 / 去交互元素 / 条目行不跨页 / 签字区不跨页', () => {
  const css = readFileSync(join(PROJECT_ROOT, 'web', 'src', 'styles', 'plan-card-export.css'), 'utf8');
  const printBlock = css.slice(css.indexOf('@media print'));
  assert.ok(printBlock.includes('@page'), '打印样式缺 A4 版心设置');
  assert.ok(printBlock.includes('size: A4'), '打印样式缺 A4 纸张');
  assert.ok(printBlock.includes('margin: 14mm 12mm'), '打印样式缺版心边距');
  assert.ok(printBlock.includes('.no-print'), '打印样式没去掉导航与按钮');
  assert.ok(printBlock.includes('.toast'), '打印样式没去掉复制反馈浮层');
  assert.ok(printBlock.includes('.entries tr'), '打印样式没保护条目行不跨页');
  assert.ok(printBlock.includes('break-inside: avoid'), '打印样式缺 break-inside 保护');
  assert.ok(printBlock.includes('.signatures'), '打印样式没保护签字区整体不跨页');
  assert.ok(printBlock.includes('display: table-header-group'), '打印样式没让表头每页重复');
});
