/**
 * 归档编排（T55 · M11-b）：把「方案卡 / CSV / 审计包 / 清单」四样产物
 * 一次性打成一个包，顺带做两道自检。
 *
 * 编排层只做四件事，**判断全在既有模块里**：
 *
 * | 事 | 谁来判断 |
 * |---|---|
 * | 方案卡长什么样 | `export/planCardExport.ts` |
 * | 方案条目 CSV 怎么序列化 | `domain/planEntry.ts` 的 `toCsv` |
 * | 证据包含哪四段 | `export/auditPackage.ts` |
 * | 两份产物对不对得上 | `export/consistency.ts` |
 * | 产物里漏没漏患者信息 | `export/privacy.ts` |
 *
 * 编排层**不重判**任何一件事——它只是把几份判定拼起来、落盘、出结论。
 *
 * 两条纪律：
 *
 * 1. **一致性不过就不算归档成功**。方案卡与 CSV 对不上时，
 *    这批产物不进归档目录（或进目录但清单里明确标 `mismatched` 且命令退出码非 0）。
 *    「归档成功」这句话必须意味着「纸和表对得上」。
 * 2. **漏出患者信息时退出码非 0**。默认脱敏下产物里出现住院号 / 姓名，
 *    就是出了事故——要停下来让人看见，不是写个提示继续跑。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/utils/index.ts`
 * 的 `downloadCSVReport`）导出后**没有归档这一步**——它只负责「下载这一份」。
 * 本模块在同一条主路径上加了院内场景必需的收口（多产物成套 + 交叉对账 +
 * 脱敏兜底），见 spec.md §11「开源对照」。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { ArchiveIndex } from '../dicomweb/metadata.ts';
import type { AuditRecord } from '../domain/audit.ts';
import { buildPlanCard } from '../domain/planCard.ts';
import { toCsv } from '../domain/planEntry.ts';
import type { CaseRecord, PlanEntry } from '../domain/types.ts';
import { buildAuditPackage } from './auditPackage.ts';
import type { AuditPackage, WritebackReceipt } from './auditPackage.ts';
import {
  ARCHIVE_ROOT_DIR,
  archiveDirectoryFor,
  archiveFileName,
  buildArchiveManifest,
  fingerprintArtifact,
} from './archive.ts';
import type { ArchiveArtifactEntry, ArchiveArtifactKind, ArchiveManifest } from './archive.ts';
import { parseCsv, verifyCardAgainstCsv } from './consistency.ts';
import type { ConsistencyReport } from './consistency.ts';
import {
  buildPlanCardExportPage,
  buildPlanCardExportManifest,
  renderPlanCardExportHtml,
} from './planCardExport.ts';
import { scanArtifactForLeaks } from './privacy.ts';
import type { IdentifiableLeak, IdentifiableValue } from './privacy.ts';
import { gatePlanCard } from './gate.ts';
import type { ExportConsent } from './gate.ts';
import { UTF8_BOM } from './measurements.ts';
import { formatShanghaiTimestamp } from './planCardExport.ts';
import { buildPlanIdempotencyKey } from '../domain/idempotency.ts';

/** 编排入参。 */
export interface BuildArchiveBundleInput {
  /** 台次事实（抬头用）。 */
  caseRecord: CaseRecord;
  /** 方案版本号。 */
  planVersion: number;
  /** 这一版的方案条目（**方案卡与 CSV 都从这一份出**，所以两者必然同源）。 */
  entries: readonly PlanEntry[];
  /** 写回回执。 */
  receipts: readonly WritebackReceipt[];
  /** 该台次的审计流水。 */
  auditRecords: readonly AuditRecord[];
  /** 归档索引（元数据快照用；缺省则该段为空）。 */
  archiveIndex?: ArchiveIndex | null;
  /** 显式勾选含明细的授权（缺省 = 默认脱敏）。 */
  consent?: ExportConsent | null;
  /** 界面上「含姓名与住院号」是否被勾上（勾了但没授权 = 照样不放行）。 */
  includeIdentifiable?: boolean;
  /** 导出人（工号）。 */
  actor?: string;
  /** 生成时刻（注入以便复现）。 */
  generatedAt?: string;
  /** 归档根目录（绝对路径）。 */
  rootDir: string;
  /** 方案卡导出页的样式（内联进 HTML，拷到别的机器上照样打得出来）。 */
  styles: { tokens: string; export: string };
  /** 方案卡导出页的客户端脚本（内联）。 */
  clientScript?: string | null;
  /** 条目来源（`database` = 取自库里的那一版；`sample_slice` = 取自竖切样例）。 */
  entriesSource?: string;
}

/** 编排结果。 */
export interface ArchiveBundleResult {
  /** 归档目录（绝对路径）。 */
  directory: string;
  /** 落盘的文件（相对归档根）。 */
  files: ArchiveArtifactEntry[];
  /** 归档清单。 */
  manifest: ArchiveManifest;
  /** 方案卡与 CSV 的对账结论。 */
  consistency: ConsistencyReport;
  /** 审计包（同时落盘）。 */
  auditPackage: AuditPackage;
  /** 患者可识别明细漏出项（空数组 = 干净）。 */
  leaks: IdentifiableLeak[];
  /** 已授权放行的可识别字段（显式勾选且留了审计的那些）。 */
  allowedIdentifiableFields: string[];
}

/**
 * 组装并落盘一个归档包。
 *
 * 落盘顺序：先算内容 → 再对账与扫漏 → 最后写文件。
 * **先算后写**是为了让「对不上」的情形不必靠删文件来收拾：
 * 不一致时把结论写进清单（`consistency.verdict`）并让调用方拿到非 0 退出码。
 */
export function buildArchiveBundle(input: BuildArchiveBundleInput): ArchiveBundleResult {
  const generatedAt = input.generatedAt ?? formatShanghaiTimestamp();
  const caseId = input.caseRecord.case_id;

  // 方案卡：抬头 + 条目行（与 CSV 同源，都是这一份 entries）。
  const card = buildPlanCard({
    caseRecord: input.caseRecord,
    entries: [...input.entries],
    planVersion: input.planVersion,
    generatedAt,
  });

  // 脱敏闸门：方案卡导出面（R7）。可识别字段必须有留痕授权才放行。
  const gate = gatePlanCard({
    consent: input.consent ?? null,
    values: {
      surgeon_name: card.header.surgeon_name,
      encounter_no: card.header.encounter_no,
    },
  });
  const includedIdentifiable = [...gate.gate.identifiable_included];
  const allowedIdentifiableFields = includedIdentifiable.map((key) =>
    key === 'surgeon_name' ? '术者姓名' : key === 'encounter_no' ? '住院号' : key,
  );

  const page = buildPlanCardExportPage({
    card,
    consent: input.consent ?? null,
    includeIdentifiable: input.includeIdentifiable === true,
    actor: input.actor ?? card.header.surgeon_code,
    generatedAt,
  });
  // 归档是**目录**：样式与 HTML 并排摆着，整目录拷走照样打得出来。
  // 样式不内联进 HTML——一份归档只带一份样式，改一次色不用重出全部归档，
  // 而且颜色值仍集中在叫 `tokens.css` 的那一个文件里（令牌层还是令牌层）。
  const cardHtml = renderPlanCardExportHtml(page, {
    styleLinks: { tokens: 'tokens.css', export: 'plan-card-export.css' },
    inlineScript: input.clientScript ?? null,
    interactive: false,
  });

  // 方案条目 CSV：与方案卡同源，带 UTF-8 BOM（Excel 直接打开不乱码）。
  const entriesCsv = `${UTF8_BOM}${toCsv([...input.entries])}`;

  // 证据包：条目 + 回执 + 审计流水 + 元数据快照。
  const auditPackage = buildAuditPackage({
    case_id: caseId,
    plan_version: input.planVersion,
    generated_at: generatedAt,
    idempotency_key: buildPlanIdempotencyKey(caseId, input.planVersion),
    entries: input.entries,
    receipts: input.receipts,
    audit_records: input.auditRecords,
    archive_index: input.archiveIndex ?? null,
    deidentification: {
      mode: includedIdentifiable.length > 0 ? 'explicit' : 'default',
      included_identifiable_fields: includedIdentifiable,
      excluded_identifiable_fields: [...gate.gate.identifiable_excluded],
      audit_required: gate.gate.audit_required,
      note: page.deidentification.note,
    },
  });
  const packageJson = `${JSON.stringify(auditPackage, null, 2)}\n`;

  // 对账：方案卡的每一行 ↔ CSV 的每一行。
  const parsed = parseCsv(entriesCsv);
  const cardRows = card.rows.map((row) => ({
    measurement_id: row.measurement_id,
    param_name: row.param_name,
    value: row.value,
    unit: row.unit,
    granularity_label: row.granularity_label,
    series_instance_uid: row.series_instance_uid,
    frame_number: row.frame_number,
  }));
  const consistency = verifyCardAgainstCsv(cardRows, parsed);

  // 脱敏兜底：产物全文里不该出现患者可识别明细。
  const sensitive: IdentifiableValue[] = [
    { label: '住院号', value: input.caseRecord.encounter_no ?? '' },
    { label: '患者姓名', value: (input.caseRecord as { patient_name?: string }).patient_name ?? '' },
    { label: '患者标识', value: input.caseRecord.patient_id ?? '' },
    { label: '术者姓名', value: input.caseRecord.surgeon_name ?? '' },
  ];
  const leaks = [
    ...scanArtifactForLeaks(cardHtml, sensitive, { allowed: allowedIdentifiableFields }),
    ...scanArtifactForLeaks(entriesCsv, sensitive, { allowed: allowedIdentifiableFields, isCsv: true }),
    ...scanArtifactForLeaks(packageJson, sensitive, { allowed: allowedIdentifiableFields }),
  ];

  // 落盘：目录按台次与版本分；文件名含台次号与版本号。
  const directory = join(input.rootDir, archiveDirectoryFor(caseId, input.planVersion));
  mkdirSync(directory, { recursive: true });

  const artifacts: Array<{ kind: ArchiveArtifactKind; content: string }> = [
    { kind: 'plan_card', content: cardHtml },
    { kind: 'plan_entries_csv', content: entriesCsv },
    { kind: 'audit_package', content: packageJson },
    { kind: 'tokens_css', content: input.styles.tokens },
    { kind: 'export_css', content: input.styles.export },
  ];

  const files: ArchiveArtifactEntry[] = [];
  for (const artifact of artifacts) {
    const fileName = archiveFileName(artifact.kind, caseId, input.planVersion);
    const target = join(directory, fileName);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, artifact.content, 'utf8');
    const fingerprint = fingerprintArtifact(artifact.content);
    files.push({
      kind: artifact.kind,
      file_name: fileName,
      relative_path: join(archiveDirectoryFor(caseId, input.planVersion), fileName),
      bytes: fingerprint.bytes,
      sha256: fingerprint.sha256,
      generated_at: generatedAt,
    });
  }

  // 归档清单：产物清单 + 脱敏状态 + 核对面 + 对账结论。
  // 清单只记**三样业务产物**的指纹：样式文件是同一份 CSS 的副本，
  // 记不记都一样（它的真源在 web/src/styles/ 下）。
  const manifest = buildArchiveManifest({
    case_id: caseId,
    plan_version: input.planVersion,
    generated_at: generatedAt,
    directory: archiveDirectoryFor(caseId, input.planVersion),
    artifacts: files.filter(
      (artifact) =>
        artifact.kind === 'plan_card' ||
        artifact.kind === 'plan_entries_csv' ||
        artifact.kind === 'audit_package',
    ),
    deidentification: {
      mode: includedIdentifiable.length > 0 ? 'explicit' : 'default',
      included_identifiable_fields: includedIdentifiable,
      excluded_identifiable_fields: [...gate.gate.identifiable_excluded],
      audit_required: gate.gate.audit_required,
      note: page.deidentification.note,
    },
    rows: cardRows.map((row) => ({
      measurement_id: row.measurement_id,
      param_name: row.param_name,
      value: row.value,
      unit: row.unit,
      granularity: row.granularity_label,
      series_instance_uid: row.series_instance_uid,
      frame_number: row.frame_number,
    })),
    consistency: {
      card_rows: consistency.card_rows,
      csv_rows: consistency.csv_rows,
      matched_rows: consistency.matched_rows,
      mismatched_rows: consistency.mismatched_rows,
      note: consistency.note,
    },
  });
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestName = archiveFileName('manifest', caseId, input.planVersion);
  writeFileSync(join(directory, manifestName), manifestJson, 'utf8');
  const manifestFingerprint = fingerprintArtifact(manifestJson);
  files.push({
    kind: 'manifest',
    file_name: manifestName,
    relative_path: join(archiveDirectoryFor(caseId, input.planVersion), manifestName),
    bytes: manifestFingerprint.bytes,
    sha256: manifestFingerprint.sha256,
    generated_at: generatedAt,
  });

  return {
    directory,
    files,
    manifest,
    consistency,
    auditPackage,
    leaks,
    allowedIdentifiableFields,
  };
}

/**
 * **事后复核**一份已落盘的归档包。
 *
 * 归档不是「写出去就完了」——病历夹里的东西过几个月还要拿出来对。
 * 这一步只依赖归档目录里的几样东西（清单 + CSV + 方案卡 HTML），
 * **不碰数据库、不碰运行中的服务**：内审拿到一个目录就能自己复核。
 *
 * 复核三件事：
 * 1. **指纹**：每个产物的 sha256 与清单里记的对不对得上（有没有被换过）；
 * 2. **逐行对账**：CSV 的每一行 ↔ 清单里的核对面（纸上那 88mm 和表里那 88mm 是不是同一个数）；
 * 3. **列级脱敏**：CSV 表头里有没有多出来的敏感列名。
 *
 * 值级脱敏（住院号 / 姓名有没有出现在正文里）**在归档那一刻查**——
 * 那时才知道本台次的真实取值；事后复核没有源数据，查不了，
 * 所以只留**列级**这一道（它不依赖源数据，事后仍然查得动）。
 */
export function verifyArchivedBundle(directory: string): {
  fingerprints_ok: boolean;
  fingerprint_failures: string[];
  consistency: ConsistencyReport;
  leaks: IdentifiableLeak[];
  verdict: 'verified' | 'mismatch' | 'tampered' | 'leaked';
} {
  const manifestName = readdirSync(directory).find((name) => name.startsWith('manifest-'));
  if (!manifestName) {
    throw new Error(`归档目录里找不到清单文件：${directory}`);
  }
  const manifest = JSON.parse(readFileSync(join(directory, manifestName), 'utf8')) as ArchiveManifest;

  const fingerprintFailures: string[] = [];
  for (const artifact of manifest.artifacts) {
    const path = join(directory, artifact.file_name);
    if (!existsSync(path)) {
      fingerprintFailures.push(`${artifact.file_name}：文件不在归档目录里`);
      continue;
    }
    const fingerprint = fingerprintArtifact(readFileSync(path));
    if (fingerprint.sha256 !== artifact.sha256) {
      fingerprintFailures.push(`${artifact.file_name}：指纹与清单不符（可能被换过）`);
    }
  }

  // 逐行对账：拿清单里的核对面当「方案卡那一侧」，与磁盘上的 CSV 对。
  const csvArtifact = manifest.artifacts.find((artifact) => artifact.kind === 'plan_entries_csv');
  const csvPath = csvArtifact ? join(directory, csvArtifact.file_name) : '';
  const csv =
    csvPath && existsSync(csvPath)
      ? parseCsv(readFileSync(csvPath, 'utf8'))
      : { columns: [], rows: [], issues: ['归档目录里找不到方案条目 CSV'] };
  const consistency = verifyCardAgainstCsv(
    manifest.rows.map((row) => ({
      measurement_id: row.measurement_id,
      param_name: row.param_name,
      value: row.value,
      unit: row.unit,
      granularity_label: row.granularity,
      series_instance_uid: row.series_instance_uid,
      frame_number: row.frame_number,
    })),
    csv,
  );

  // 列级脱敏：CSV 表头里有没有多出来的敏感列名。
  const leaks: IdentifiableLeak[] =
    csvArtifact && existsSync(csvPath)
      ? scanArtifactForLeaks(readFileSync(csvPath, 'utf8'), [], { isCsv: true })
      : [];

  const verdict: 'verified' | 'mismatch' | 'tampered' | 'leaked' =
    fingerprintFailures.length > 0
      ? 'tampered'
      : leaks.length > 0
        ? 'leaked'
        : consistency.verdict === 'aligned'
          ? 'verified'
          : 'mismatch';

  return {
    fingerprints_ok: fingerprintFailures.length === 0,
    fingerprint_failures: fingerprintFailures,
    consistency,
    leaks,
    verdict,
  };
}

/**
 * 从写回队列行与审计流水里收写回回执。
 *
 * 两处都收，因为它们答的不是同一个问题：
 * - **队列行**答「这条现在什么状态、投了几次」；
 * - **审计流水**答「哪一次拿到了什么回执」。
 *
 * 只有队列行没有回执码（还没投出去），只有审计行没有队列态（那会儿的状态）。
 */
export function collectWritebackReceipts(
  queueRows: ReadonlyArray<{
    idempotency_key: string;
    plan_version: number;
    queue_state: string;
    attempt_count: number;
    last_receipt_code: string | null;
    last_http_status: number | null;
    last_error_code: string | null;
    updated_at: string;
  }>,
  auditRecords: readonly AuditRecord[],
): WritebackReceipt[] {
  const receipts: WritebackReceipt[] = [];

  for (const row of queueRows) {
    receipts.push({
      idempotency_key: row.idempotency_key,
      plan_version: row.plan_version,
      receipt_code: row.last_receipt_code,
      receipt_status: row.last_http_status,
      receipt_class: row.last_error_code,
      queue_state: row.queue_state,
      attempt_count: row.attempt_count,
      occurred_at: row.updated_at,
      note: row.last_receipt_code
        ? `队列态 ${row.queue_state}，已投递 ${row.attempt_count} 次，拿到回执 ${row.last_receipt_code}`
        : `队列态 ${row.queue_state}，已投递 ${row.attempt_count} 次，尚未拿到回执${row.last_error_code ? `（最后错误 ${row.last_error_code}）` : ''}`,
    });
  }

  for (const record of auditRecords) {
    if (record.action !== 'writeback') continue;
    receipts.push({
      idempotency_key: record.idempotency_key ?? '',
      plan_version: record.plan_version ?? 0,
      receipt_code: record.receipt_code,
      receipt_status: record.receipt_status,
      receipt_class: null,
      queue_state: null,
      attempt_count: null,
      occurred_at: record.created_at,
      note: record.note ?? '',
    });
  }

  return receipts.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
}
