/**
 * 审计域口径：动作分类、序列引用三元组、依据指针、可读视图文案。
 *
 * 质控与内审问的是四个问题：
 *   「某台次的方案是什么时候、由谁确认的、依据哪条序列、哪一版？」
 * 本模块把这四个问题变成**一行审计记录里可查的字段**：
 *   - `actor` + `created_at` → 谁 / 何时；
 *   - `series_refs[]` → 依据哪条序列（每个引用都带 UID 三元组 + 层号 + 可点击定位串）；
 *   - `plan_version` → 哪一版；
 *   - `basis_refs[]` → 依据哪条条款（文件 + 文号 + 条款 + 原文摘录）。
 *
 * 与 `domain/planState.ts` / `domain/caseState.ts` 的分工：
 * 状态机是**纯规则**（能不能推进、谁有资格推进）；
 * 本模块是**口径**（推进这件事该怎么被记下来）；
 * `store/audit.ts` 是**落地**（只追加的审计表 + 查询）。
 *
 * 为什么单独成一层而不是塞进状态机：
 * 审计的写入方不止状态机——确认、写回、导出、重放都会留痕，
 * 它们的字段口径必须一致，否则内审拼不出完整的一条链。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/services/index.ts`
 * 注册的 `MeasurementService`）的 `EVENTS.MEASUREMENT_ADDED / UPDATED / REMOVED`
 * 已经确立了「**事件流只追加、不改写**」的做法；本模块把同一做法抬到
 * 「方案 / 台次 / 写回 / 导出 / 重放」这一层——院内排台业务要的是
 * 「谁在何时把这一版挂回台次的」，源产品的测量级事件回答不了（见 spec.md §11「开源对照」）。
 */

import type { BasisPointer, Granularity, PlanEntry } from './types.ts';
import { granularityLabel } from '../measurements/granularity.ts';

/* ------------------------------------------------------------------ *
 * 动作分类
 * ------------------------------------------------------------------ */

/**
 * 审计动作的五个类别。
 *
 * 这五类就是院内会查的五件事：**状态迁移 / 确认 / 写回 / 导出 / 重放**。
 * 一个业务动作只落**一行**审计——同一件事记两行，事后对不上账，
 * 比少记一行更难查。
 */
export const AUDIT_ACTIONS = [
  'state_transition',
  'confirmation',
  'writeback',
  'export',
  'replay',
  'consult_note',
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** 动作类别中文标签。 */
export const AUDIT_ACTION_LABELS: Record<AuditAction, string> = {
  state_transition: '状态迁移',
  confirmation: '确认',
  writeback: '写回',
  export: '导出',
  replay: '重放',
  consult_note: '术前讨论结论回写',
};

/**
 * 审计事件（动作类别下的具体事实）。
 *
 * 事件与类别分开，是因为内审常问「写回**失败**的那次是什么时候」——
 * 只按「写回」一个类别查，失败与成功混在一起，还得自己分辨。
 */
export const AUDIT_EVENTS = [
  'case_state_transition',
  'plan_state_transition',
  'plan_version_submitted',
  'plan_confirmed',
  'writeback_attempted',
  'writeback_succeeded',
  'writeback_failed',
  'writeback_queued',
  'writeback_retrying',
  'writeback_queue_succeeded',
  'writeback_dead_lettered',
  'writeback_state_unlinked',
  'writeback_queue_recovered',
  'plan_card_exported',
  'measurements_exported',
  'export_identifiable_optin',
  'writeback_replayed',
  'consult_note_recorded',
  'consult_note_pending',
] as const;

export type AuditEvent = (typeof AUDIT_EVENTS)[number];

/** 事件中文标签。 */
export const AUDIT_EVENT_LABELS: Record<AuditEvent, string> = {
  case_state_transition: '台次状态迁移',
  plan_state_transition: '方案状态迁移',
  plan_version_submitted: '提交方案版本',
  plan_confirmed: '术者本人确认',
  writeback_attempted: '写回请求已发出',
  writeback_succeeded: '写回成功（真实回执）',
  writeback_failed: '写回失败（真实失败回执）',
  writeback_queued: '入队待投递（写回队列）',
  writeback_retrying: '退避待重投（写回队列）',
  writeback_queue_succeeded: '队列投递成功（拿到真实回执）',
  writeback_dead_lettered: '进死信待人工处理（写回队列）',
  writeback_state_unlinked: '写回结果未能回写方案状态',
  writeback_queue_recovered: '中断后续跑（写回队列）',
  plan_card_exported: '导出术前影像方案卡',
  measurements_exported: '导出测量明细 CSV',
  export_identifiable_optin: '显式勾选导出含可识别明细（R7）',
  writeback_replayed: '写回重放（人工重投）',
  consult_note_recorded: '术前讨论结论已记入病历（真实回执）',
  consult_note_pending: '术前讨论结论待写（未记入病历）',
};

/** 事件 → 动作类别的对应表（写审计时用它兜底校验，防止事件与动作打架）。 */
export const AUDIT_EVENT_ACTIONS: Record<AuditEvent, AuditAction> = {
  case_state_transition: 'state_transition',
  plan_state_transition: 'state_transition',
  plan_version_submitted: 'state_transition',
  plan_confirmed: 'confirmation',
  writeback_attempted: 'writeback',
  writeback_succeeded: 'writeback',
  writeback_failed: 'writeback',
  writeback_queued: 'writeback',
  writeback_retrying: 'writeback',
  writeback_queue_succeeded: 'writeback',
  writeback_dead_lettered: 'writeback',
  writeback_state_unlinked: 'writeback',
  writeback_queue_recovered: 'writeback',
  plan_card_exported: 'export',
  measurements_exported: 'export',
  export_identifiable_optin: 'export',
  writeback_replayed: 'replay',
  consult_note_recorded: 'consult_note',
  consult_note_pending: 'consult_note',
};

/** 判断一个值是不是已知动作类别。 */
export function isAuditAction(value: unknown): value is AuditAction {
  return typeof value === 'string' && (AUDIT_ACTIONS as readonly string[]).includes(value);
}

/** 判断一个值是不是已知事件。 */
export function isAuditEvent(value: unknown): value is AuditEvent {
  return typeof value === 'string' && (AUDIT_EVENTS as readonly string[]).includes(value);
}

/* ------------------------------------------------------------------ *
 * 序列引用三元组
 * ------------------------------------------------------------------ */

/**
 * 审计里的一条序列引用（**可点击的定位三元组**）。
 *
 * 三元组 = `study_instance_uid` + `series_instance_uid` + `sop_instance_uid`，
 * 外加 `frame_number`（层号）。层号缺的时候粒度降为 `series`，
 * 引用仍然指向那条序列——**宁可粗一点，也不要给一个看似精确的假依据**。
 *
 * `archive_ref` 是这条引用的**可点击定位串**：产品内的相对路由，
 * 不含归档主机名与凭据（凭据不落审计表）。
 */
export interface AuditSeriesRef {
  study_instance_uid: string;
  series_instance_uid: string;
  sop_instance_uid: string | null;
  frame_number: number | null;
  /** 证据粒度（实例级 / 序列级 / 待补）。 */
  granularity: Granularity;
  /** 证据粒度中文标签。 */
  granularity_label: string;
  /** 序列描述（归档侧读到的原文，可能含生僻字）。 */
  series_description: string | null;
  /** 可点击定位串（点回归档该序列该层）。 */
  archive_ref: string;
  /** 一行中文说明（「哪条序列 · 哪一层」）。 */
  label: string;
}

/** 审计里的一条依据指针（文件 + 文号 + 条款 + 原文摘录）。 */
export interface AuditBasisRef {
  rule_id: string;
  /** 依据文件（工程不变量为空串）。 */
  basis_file: string;
  /** 文号（工程不变量为空串）。 */
  basis_doc_number: string;
  /** 条款。 */
  basis_clause: string;
  /** 原文摘录。 */
  basis_text: string;
  /** 一行完整指针。 */
  pointer: string;
}

/** 审计路由前缀（序列引用解析用）。 */
export const AUDIT_SERIES_REF_PATH = '/api/v1/audit/series-ref';

/**
 * 拼一条序列引用的可点击定位串。
 *
 * 用**产品内相对路由**而不是归档直链，原因有两条：
 * 1. 归档主机地址是部署配置，会变；审计表不该把某次部署的主机名焊死在行里；
 * 2. 归档直链要带令牌，令牌绝不能进审计表。
 *
 * 路由本身不取数、不带凭据，只把三元组交回给界面，由界面去归档调起。
 */
export function buildArchiveRef(ref: {
  study_instance_uid: string;
  series_instance_uid: string;
  sop_instance_uid?: string | null;
  frame_number?: number | null;
}): string {
  const params = new URLSearchParams();
  if (ref.study_instance_uid) params.set('study', ref.study_instance_uid);
  if (ref.series_instance_uid) params.set('series', ref.series_instance_uid);
  if (ref.sop_instance_uid) params.set('sop', ref.sop_instance_uid);
  if (typeof ref.frame_number === 'number' && Number.isFinite(ref.frame_number)) {
    params.set('frame', String(ref.frame_number));
  }
  const query = params.toString();
  return query === '' ? AUDIT_SERIES_REF_PATH : `${AUDIT_SERIES_REF_PATH}?${query}`;
}

/**
 * 由一条方案条目构造序列引用。
 *
 * 条目里 UID 缺失时**照实记空**，不猜值：粒度标 `unbound`，
 * `archive_ref` 指向解析路由（由它回报「缺哪个键」）。
 */
export function buildSeriesRef(entry: PlanEntry): AuditSeriesRef {
  const study = (entry.study_instance_uid ?? '').trim();
  const series = (entry.series_instance_uid ?? '').trim();
  const sop = (entry.sop_instance_uid ?? '').trim();
  const frame = typeof entry.frame_number === 'number' ? entry.frame_number : null;
  const granularity: Granularity =
    entry.granularity === 'instance' || entry.granularity === 'series' ? entry.granularity : 'unbound';

  const label =
    granularity === 'instance'
      ? `序列 ${series || '（未记录）'} · 第 ${frame ?? '?'} 层`
      : granularity === 'series'
        ? `序列 ${series || '（未记录）'}（缺层号，只能定位到序列）`
        : `待补：${entry.note || '条目未绑定到序列或实例'}`;

  return {
    study_instance_uid: study,
    series_instance_uid: series,
    sop_instance_uid: sop === '' ? null : sop,
    frame_number: frame,
    granularity,
    granularity_label: granularityLabel(granularity),
    series_description: null,
    archive_ref: buildArchiveRef({ study_instance_uid: study, series_instance_uid: series, sop_instance_uid: sop, frame_number: frame }),
    label,
  };
}

/**
 * 收集一批条目的序列引用（按 study+series+sop+层号去重，保持出现顺序）。
 *
 * 去重口径：同一条序列被十条条目引用时，审计里只记一条引用 + 计数，
 * 不然内审看到的引用条数会被条目数淹没。
 */
export function collectSeriesRefs(entries: readonly PlanEntry[]): AuditSeriesRef[] {
  const seen = new Map<string, AuditSeriesRef>();
  for (const entry of entries) {
    const ref = buildSeriesRef(entry);
    const key = `${ref.study_instance_uid}|${ref.series_instance_uid}|${ref.sop_instance_uid ?? ''}|${ref.frame_number ?? ''}`;
    if (!seen.has(key)) {
      seen.set(key, ref);
    }
  }
  return [...seen.values()];
}

/**
 * 收集一批条目的依据指针（按指针去重，保持出现顺序）。
 *
 * 依据来自条目上的 `basis_refs`——**判定内核已经写好的指针**，
 * 审计只是把同一份指针抄进审计行，不重新判一遍（免得两处口径漂移）。
 */
export function collectBasisRefs(entries: readonly PlanEntry[]): AuditBasisRef[] {
  const seen = new Map<string, AuditBasisRef>();
  for (const entry of entries) {
    for (const basis of entry.basis_refs ?? []) {
      for (const pointer of basis.basis ?? []) {
        const key = pointer.pointer;
        if (seen.has(key)) continue;
        seen.set(key, {
          rule_id: basis.rule_id,
          basis_file: pointer.basis_file,
          basis_doc_number: pointer.basis_doc_number,
          basis_clause: pointer.basis_clause,
          basis_text: pointer.basis_text,
          pointer: pointer.pointer,
        });
      }
    }
  }
  return [...seen.values()];
}

/** 由 `BasisPointer` 直接转成审计依据引用。 */
export function toAuditBasisRef(ruleId: string, pointer: BasisPointer): AuditBasisRef {
  return {
    rule_id: ruleId,
    basis_file: pointer.basis_file,
    basis_doc_number: pointer.basis_doc_number,
    basis_clause: pointer.basis_clause,
    basis_text: pointer.basis_text,
    pointer: pointer.pointer,
  };
}

/* ------------------------------------------------------------------ *
 * 审计行
 * ------------------------------------------------------------------ */

/** 写入一行审计的输入。 */
export interface AuditEntryInput {
  /** 台次标识。 */
  case_id: string;
  /** 方案版本号；台次级动作为 null。 */
  plan_version?: number | null;
  /** 动作类别。 */
  action: AuditAction;
  /** 具体事件。 */
  event: AuditEvent;
  /** 操作人（工号）。 */
  actor: string;
  /** 操作人角色（术者 / 排台岗 / 系统 …）。 */
  actor_role?: string | null;
  /** 迁移前状态；非迁移动作为 null。 */
  from_status?: string | null;
  /** 迁移后状态；非迁移动作为 null。 */
  to_status?: string | null;
  /** 依据的序列引用（可点击三元组）。 */
  series_refs?: AuditSeriesRef[];
  /** 依据的条款指针。 */
  basis_refs?: AuditBasisRef[];
  /** 幂等键（写回相关动作有）。 */
  idempotency_key?: string | null;
  /** 回执码（写回相关动作有）。 */
  receipt_code?: string | null;
  /** 回执响应码（写回相关动作有）。 */
  receipt_status?: number | null;
  /** 备注。 */
  note?: string | null;
  /** 发生时间；缺省由 store 取当前时间。 */
  created_at?: string;
}

/** 库里的一行审计。 */
export interface AuditRecord {
  audit_id: number;
  case_id: string;
  plan_version: number | null;
  action: AuditAction;
  event: AuditEvent;
  actor: string;
  actor_role: string | null;
  from_status: string | null;
  to_status: string | null;
  series_refs: AuditSeriesRef[];
  basis_refs: AuditBasisRef[];
  idempotency_key: string | null;
  receipt_code: string | null;
  receipt_status: number | null;
  note: string | null;
  created_at: string;
}

/** 审计查询的筛选条件。 */
export interface AuditFilter {
  case_id?: string;
  action?: AuditAction;
  event?: AuditEvent;
  actor?: string;
  plan_version?: number;
}

/**
 * 一行审计的中文说明（回答「谁 / 何时 / 依据哪条序列 / 哪一版」）。
 *
 * 这一行是给**不熟悉系统的人**看的：质控护士、内审老师、科室主任。
 * 他们要的是一句话能读懂的事实，不是一堆字段名。
 */
export function describeAuditRecord(record: AuditRecord): string {
  const version = record.plan_version === null ? '（台次级）' : `第 ${record.plan_version} 版`;
  const action = AUDIT_ACTION_LABELS[record.action] ?? record.action;
  const event = AUDIT_EVENT_LABELS[record.event] ?? record.event;
  const transition =
    record.from_status && record.to_status
      ? `（${record.from_status} → ${record.to_status}）`
      : '';
  const series =
    record.series_refs.length > 0
      ? `；依据 ${record.series_refs.map((ref) => ref.label).join('、')}`
      : '';
  const basis =
    record.basis_refs.length > 0
      ? `；条款 ${record.basis_refs.map((ref) => ref.rule_id).join('、')}`
      : '';
  const receipt = record.receipt_code ? `；回执 ${record.receipt_code}` : '';
  return `${record.created_at} ${record.actor}（${version}）${action}·${event}${transition}${series}${basis}${receipt}`;
}
