/**
 * 审计导出（CSV + 清单）——**白名单三处生效点之一**。
 *
 * 质控与内审调阅时要的是一份能存进卷宗的证据：某台次方案
 * 「什么时候、由谁确认、依据哪条序列、哪一版」。这份东西不能是界面截图，
 * 得是一张**能逐行核对**的表。
 *
 * 三条纪律：
 *
 * 1. **走统一白名单**（`export/whitelist.ts`）——本模块**不自己**判断
 *    「这个字段能不能带」。方案卡导出、测量 CSV、审计导出三处共用
 *    同一个 `resolveExportFields()`，谁也不许各写一份。
 * 2. **默认脱敏**：默认列集里没有姓名、住院号、患者号。
 *    要带 → 显式勾选并留审计（授权台账 `store/exportConsents.ts`），
 *    本模块**只认授权 id**，自己不去猜「有没有人勾过」。
 * 3. **不静默丢字段**：请求了白名单外的字段 → 落结构化违规项，
 *    由调用方决定是拒绝还是提示；**不装作没看见**。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/utils/index.ts`
 * 的 `downloadCSVReport`）的导出只有「观察结果 → CSV」这一条，
 * 没有审计维度。本模块是同一套 CSV 产出方式（UTF-8 BOM + 固定列序 +
 * 按台次筛选）在**审计维度**上的展开（见 spec.md §11「开源对照」）。
 */

import type { AuditRecord } from '../domain/audit.ts';
import { AUDIT_ACTION_LABELS, AUDIT_EVENT_LABELS } from '../domain/audit.ts';
import { buildAuditTimeline } from '../domain/auditView.ts';
import { escapeCsvField, UTF8_BOM } from './measurements.ts';
import { gateAuditExport } from './gate.ts';
import type { ExportConsent, ExportGateResult } from './gate.ts';
import { AUDIT_EXPORT_COLUMNS } from './whitelist.ts';

export { AUDIT_EXPORT_COLUMNS };

/** 审计导出的一行（列值已算好）。 */
export interface AuditExportLine {
  case_id: string;
  plan_version: string;
  action: string;
  action_label: string;
  event: string;
  event_label: string;
  actor: string;
  actor_role: string;
  from_status: string;
  to_status: string;
  series_ref: string;
  basis_pointer: string;
  idempotency_key: string;
  receipt_code: string;
  receipt_status: string;
  created_at: string;
  note: string;
}

/** 导出选项。 */
export interface AuditExportOptions {
  /** 请求带上的字段（空 = 默认列集）。 */
  requested?: readonly string[];
  /** 显式勾选的授权（缺省 = 默认脱敏）。 */
  consent?: ExportConsent | null;
  /** 当前时间（校验授权是否过期）。 */
  now?: string;
}

/** 一条审计记录 → 一行导出值。 */
export function toAuditExportLine(record: AuditRecord): AuditExportLine {
  return {
    case_id: record.case_id,
    plan_version: record.plan_version === null ? '（台次级）' : String(record.plan_version),
    action: record.action,
    action_label: AUDIT_ACTION_LABELS[record.action] ?? record.action,
    event: record.event,
    event_label: AUDIT_EVENT_LABELS[record.event] ?? record.event,
    actor: record.actor,
    actor_role: record.actor_role ?? '',
    from_status: record.from_status ?? '',
    to_status: record.to_status ?? '',
    series_ref: record.series_refs.map((ref) => ref.label).join('；'),
    basis_pointer: record.basis_refs.map((ref) => ref.pointer).join('；'),
    idempotency_key: record.idempotency_key ?? '',
    receipt_code: record.receipt_code ?? '',
    receipt_status: record.receipt_status === null ? '' : String(record.receipt_status),
    created_at: record.created_at,
    note: record.note ?? '',
  };
}

/**
 * 审计记录 → 导出行。
 *
 * 顺序沿用时间线口径（**倒序**）：调阅的人先看最近发生了什么。
 */
export function buildAuditExportLines(
  records: readonly AuditRecord[],
  options: AuditExportOptions = {},
): AuditExportLine[] {
  void options;
  return buildAuditTimeline(records).map((item) => ({
    case_id: item.case_id,
    plan_version: item.plan_version === null ? '（台次级）' : String(item.plan_version),
    action: item.action,
    action_label: item.action_label,
    event: item.event,
    event_label: item.event_label,
    actor: item.actor,
    actor_role: item.actor_role ?? '',
    from_status: item.from_status ?? '',
    to_status: item.to_status ?? '',
    series_ref: item.series_ref_text,
    basis_pointer: item.basis_text,
    idempotency_key: item.idempotency_key ?? '',
    receipt_code: item.receipt_code ?? '',
    receipt_status: item.receipt_status === null ? '' : String(item.receipt_status),
    created_at: item.created_at,
    note: item.note ?? '',
  }));
}

/**
 * 审计记录 → CSV 文本（含 BOM 头）。
 *
 * 列序由白名单解析结果决定（`resolved.keys`），**不是**这里另写一份。
 */
export function exportAuditCsv(
  records: readonly AuditRecord[],
  options: AuditExportOptions = {},
): { csv: string; lines: AuditExportLine[]; resolved: ExportGateResult } {
  const { columns, gate: resolved } = gateAuditExport({
    requested: options.requested,
    consent: options.consent ?? null,
    now: options.now,
  });
  const lines = buildAuditExportLines(records, options);
  const rows: string[] = [columns.join(',')];
  for (const line of lines) {
    rows.push(
      columns
        .map((key) => escapeCsvField(line[key as keyof AuditExportLine]))
        .join(','),
    );
  }
  return { csv: `${UTF8_BOM}${rows.join('\n')}\n`, lines, resolved };
}

/** 审计导出清单（落盘时一并写，说明这次导出了什么、带了什么、没带什么）。 */
export interface AuditExportManifest {
  case_id: string;
  generated_at: string;
  row_count: number;
  /** 实际导出的列。 */
  columns: string[];
  /** 本次带上的可识别明细字段（空 = 默认脱敏）。 */
  identifiable_included: string[];
  /** 本次被挡下的可识别明细字段。 */
  identifiable_excluded: string[];
  /** 是否必须留审计。 */
  audit_required: boolean;
  /** 本次用到的授权 id。 */
  consent_id: string | null;
  /** 违规项。 */
  violations: Array<{ code: string; field: string; message: string }>;
  /** 一行中文说明。 */
  note: string;
}

/** 组装审计导出清单。 */
export function buildAuditExportManifest(input: {
  case_id: string;
  generated_at: string;
  row_count: number;
  resolved: ExportGateResult;
}): AuditExportManifest {
  const { resolved } = input;
  return {
    case_id: input.case_id,
    generated_at: input.generated_at,
    row_count: input.row_count,
    columns: resolved.keys,
    identifiable_included: resolved.identifiable_included,
    identifiable_excluded: resolved.identifiable_excluded,
    audit_required: resolved.audit_required,
    consent_id: resolved.consent_id,
    violations: resolved.violations.map((violation) => ({
      code: violation.code,
      field: violation.field,
      message: violation.message,
    })),
    note: resolved.audit_required
      ? '本次导出已显式勾选含可识别明细，按 R7 留一行审计（谁、何时、哪一版）。'
      : '默认脱敏：只含 UID、测值与参数名，未包含姓名与住院号。',
  };
}
