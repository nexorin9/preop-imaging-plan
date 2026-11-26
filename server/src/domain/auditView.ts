/**
 * 审计视图（**可读层**）：时间线倒序视图 + 方案版本链视图。
 *
 * 质控与内审调阅时要的不是数据库表，而是两个能一眼看懂的东西：
 *
 * 1. **审计时间线**（`buildAuditTimeline`）：
 *    按时间**倒序**列出每一条动作——触发人、状态变化、依据哪条序列、
 *    哪一版、依据哪条条款。倒序是因为「最近发生了什么」是问得最多的，
 *    正序（最旧在前）适合讲故事，**不适合查账**。
 * 2. **方案版本链**（`buildCaseVersionChain`）：
 *    每一版的版本号、状态、确认人、条目数、写回回执——
 *    回答「这一版是谁确认的、挂回去没有」。
 *
 * 与 `domain/audit.ts` 的分工：`domain/audit.ts` 是**口径**
 * （字段该怎么记），本模块是**视图**（怎么摆给人看）。
 * 两者都是纯函数，不碰数据库——所以界面、服务端渲染与命令行
 * 拿到的结论必然一致。
 */

import type { AuditAction, AuditBasisRef, AuditEvent, AuditRecord, AuditSeriesRef } from './audit.ts';
import { AUDIT_ACTION_LABELS, AUDIT_EVENT_LABELS, describeAuditRecord } from './audit.ts';
import type { PlanVersionSummary } from './planVersion.ts';
import type { PlanStatus } from './types.ts';
import { PLAN_STATUS_LABELS } from './planState.ts';

/* ------------------------------------------------------------------ *
 * 时间线（倒序）
 * ------------------------------------------------------------------ */

/** 审计时间线上的一条（界面直接渲染）。 */
export interface AuditTimelineItem {
  audit_id: number;
  /** 台次号。 */
  case_id: string;
  /** 发生时间。 */
  created_at: string;
  /** 触发人（工号）。 */
  actor: string;
  /** 触发人角色。 */
  actor_role: string | null;
  /** 动作类别（机器值）。 */
  action: AuditAction;
  /** 动作类别中文标签。 */
  action_label: string;
  /** 具体事件（机器值）。 */
  event: AuditEvent;
  /** 具体事件中文标签。 */
  event_label: string;
  /** 迁移前状态。 */
  from_status: string | null;
  /** 迁移后状态。 */
  to_status: string | null;
  /** 状态变化的一行中文（无变化则空串）。 */
  transition_label: string;
  /** 方案版本号（台次级动作为 null）。 */
  plan_version: number | null;
  /** 版本的一行中文（「第 2 版」/「（台次级）」）。 */
  version_label: string;
  /** 依据的序列引用。 */
  series_refs: AuditSeriesRef[];
  /** 序列引用的一行中文。 */
  series_ref_text: string;
  /** 依据的条款指针。 */
  basis_refs: AuditBasisRef[];
  /** 条款指针的一行中文。 */
  basis_text: string;
  /** 回执码。 */
  receipt_code: string | null;
  /** 回执响应码。 */
  receipt_status: number | null;
  /** 幂等键。 */
  idempotency_key: string | null;
  /** 备注。 */
  note: string | null;
  /** 一整行的中文说明。 */
  summary: string;
}

/**
 * 审计记录 → 时间线条目（**倒序**）。
 *
 * 排序口径：先按发生时间倒序，同一时刻再按 `audit_id` 倒序
 * （写入顺序即因果顺序，后写的在前）。
 */
export function buildAuditTimeline(records: readonly AuditRecord[]): AuditTimelineItem[] {
  return [...records]
    .sort((a, b) => {
      if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
      return b.audit_id - a.audit_id;
    })
    .map((record) => toTimelineItem(record));
}

/** 一条审计记录 → 时间线条目。 */
export function toTimelineItem(record: AuditRecord): AuditTimelineItem {
  const transition =
    record.from_status && record.to_status ? `${record.from_status} → ${record.to_status}` : '';
  return {
    audit_id: record.audit_id,
    case_id: record.case_id,
    created_at: record.created_at,
    actor: record.actor,
    actor_role: record.actor_role,
    action: record.action,
    action_label: AUDIT_ACTION_LABELS[record.action] ?? record.action,
    event: record.event,
    event_label: AUDIT_EVENT_LABELS[record.event] ?? record.event,
    from_status: record.from_status,
    to_status: record.to_status,
    transition_label: transition,
    plan_version: record.plan_version,
    version_label: record.plan_version === null ? '（台次级）' : `第 ${record.plan_version} 版`,
    series_refs: record.series_refs,
    series_ref_text: record.series_refs.map((ref) => ref.label).join('、'),
    basis_refs: record.basis_refs,
    basis_text: record.basis_refs.map((ref) => ref.pointer).join('；'),
    receipt_code: record.receipt_code,
    receipt_status: record.receipt_status,
    idempotency_key: record.idempotency_key,
    note: record.note,
    summary: describeAuditRecord(record),
  };
}

/* ------------------------------------------------------------------ *
 * 方案版本链
 * ------------------------------------------------------------------ */

/** 版本链上的一条写回回执。 */
export interface VersionChainReceipt {
  /** 回执码（院内排台系统给的那个）。 */
  receipt_code: string | null;
  /** 回执响应码。 */
  receipt_status: number | null;
  /** 事件中文标签（写回成功 / 写回失败 / 入队待投递 …）。 */
  event_label: string;
  /** 发生时间。 */
  occurred_at: string;
  /** 触发人。 */
  actor: string;
}

/** 版本链上的一版。 */
export interface CaseVersionChainRow {
  /** 版本号。 */
  plan_version: number;
  /** 版本性质：normal = 新方案；cancel = 撤销标记版。 */
  kind: 'normal' | 'cancel';
  /** 撤销版指向被撤销的版本号。 */
  cancel_target_version: number | null;
  /** 方案状态（机器值；没查到时为 null）。 */
  status: PlanStatus | null;
  /** 方案状态中文标签。 */
  status_label: string;
  /** 确认人（工号；没确认过时为 null）。 */
  confirmed_by: string | null;
  /** 确认时间。 */
  confirmed_at: string | null;
  /** 本版条目数。 */
  entry_count: number;
  /** 幂等键。 */
  idempotency_key: string;
  /** 提交时间。 */
  created_at: string;
  /** 提交人。 */
  created_by: string;
  /** 备注（这一版为什么改）。 */
  note: string;
  /** 本版判定所用的判据版本。 */
  rule_set_version: string;
  /** 本版的写回回执（按时间倒序）。 */
  receipts: VersionChainReceipt[];
  /** 写回结论一行中文（「已挂回台次」/「尚未写回」…）。 */
  writeback_label: string;
}

/** 某版的状态（由 `store/planStates.ts` 提供）。 */
export interface VersionStatusInput {
  plan_version: number;
  status: PlanStatus;
  status_label?: string;
}

/** 版本链视图的输入。 */
export interface BuildCaseVersionChainInput {
  /** 版本链（`store/planVersions.ts` 的 `listVersions`）。 */
  versions: readonly PlanVersionSummary[];
  /** 该台次的全部审计行（用来取确认人与写回回执）。 */
  auditRecords: readonly AuditRecord[];
  /** 各版的状态（可选；没有时状态列写「未查到」）。 */
  statuses?: readonly VersionStatusInput[];
}

/**
 * 构造某台次的方案版本链视图。
 *
 * 回答「哪一版是谁确认的、挂回去没有」：
 * - **版本 / 条目数 / 幂等键 / 提交人 / 提交时间** → 版本链本身；
 * - **状态** → 方案状态表（有就写，没有就写「未查到」，**不猜**）；
 * - **确认人 / 确认时间** → 该版最近一条「术者本人确认」审计；
 * - **写回回执** → 该版全部写回类审计行里的回执码与响应码。
 */
export function buildCaseVersionChain(input: BuildCaseVersionChainInput): CaseVersionChainRow[] {
  const statusByVersion = new Map<number, VersionStatusInput>();
  for (const item of input.statuses ?? []) {
    statusByVersion.set(item.plan_version, item);
  }

  const records = [...input.auditRecords].sort((a, b) => {
    if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
    return b.audit_id - a.audit_id;
  });

  return [...input.versions]
    .sort((a, b) => b.plan_version - a.plan_version)
    .map((version) => {
      const statusInput = statusByVersion.get(version.plan_version);
      const versionRecords = records.filter((record) => record.plan_version === version.plan_version);
      const confirmation = versionRecords.find((record) => record.action === 'confirmation');
      const receipts: VersionChainReceipt[] = versionRecords
        .filter((record) => record.action === 'writeback')
        .map((record) => ({
          receipt_code: record.receipt_code,
          receipt_status: record.receipt_status,
          event_label: AUDIT_EVENT_LABELS[record.event] ?? record.event,
          occurred_at: record.created_at,
          actor: record.actor,
        }));

      const status = statusInput?.status ?? null;
      const statusLabel = statusInput
        ? (statusInput.status_label ?? PLAN_STATUS_LABELS[statusInput.status] ?? statusInput.status)
        : '未查到';

      return {
        plan_version: version.plan_version,
        kind: version.kind,
        cancel_target_version: version.cancel_target_version,
        status,
        status_label: statusLabel,
        confirmed_by: confirmation?.actor ?? null,
        confirmed_at: confirmation?.created_at ?? null,
        entry_count: version.entry_count,
        idempotency_key: version.idempotency_key,
        created_at: version.created_at,
        created_by: version.created_by,
        note: version.note,
        rule_set_version: version.rule_set_version,
        receipts,
        writeback_label: describeWriteback(receipts, status),
      };
    });
}

/** 写回结论一行中文。 */
function describeWriteback(receipts: readonly VersionChainReceipt[], status: PlanStatus | null): string {
  if (receipts.length === 0) {
    return status === 'written_back' ? '已挂回台次（回执行面未留痕）' : '尚未写回';
  }
  // 取**最近一次带回执码的**记录判断成败：
  // 成功过又失败过（重试场景）时，以最后一次回执为准。
  const latest = receipts.find((receipt) => receipt.receipt_code !== null) ?? receipts[0];
  if (
    latest.receipt_code !== null &&
    latest.receipt_status !== null &&
    latest.receipt_status < 400
  ) {
    return `已挂回台次（回执 ${latest.receipt_code}）`;
  }
  return latest.event_label;
}
