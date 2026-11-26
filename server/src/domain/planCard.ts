/**
 * 术前影像方案卡（数据装配 + 一份最小 HTML 骨架）。
 *
 * 方案卡是术者真正带走的产物：给器械护士备料、给术前讨论做底稿。
 * 它与 CSV 导出、界面方案条目列**共用同一份证据粒度文案**
 * （`measurements/granularity.ts`），所以「序列级」这三个字在三处长得一样——
 * 术前讨论底稿上写着序列级，CSV 里也是序列级，屏幕上还是序列级。
 *
 * 每行都必须带：
 * - 测值与单位；
 * - 证据粒度（实例级 / 序列级 / 待补）——序列级**必须显式标出**，
 *   不许只在库里存个字段、在纸上不写；
 * - 可点回的证据引用（序列 UID + 实例 UID + 层号）。
 *
 * 本模块只管「卡里有什么」与一份最小 HTML 骨架；
 * 打印样式、文件导出命名与三方签字位的细化由方案卡导出页任务承接。
 */

import { buildEvidenceRef, granularityLabel, granularityTone } from '../measurements/granularity.ts';
import type { GranularityTone } from '../measurements/granularity.ts';
import { geometrySummary } from './planEntry.ts';
import { basisSummary } from './ruleBasis.ts';
import type {
  CaseRecord,
  EntryBasisRef,
  EntryGeometry,
  Granularity,
  PlanEntry,
} from './types.ts';

/** 方案卡抬头。 */
export interface PlanCardHeader {
  case_id: string;
  encounter_no: string;
  body_part: string;
  operation_level: string;
  scheduled_at: string;
  surgeon_code: string;
  surgeon_name: string;
  plan_version: number;
  generated_at: string;
}

/** 方案卡条目行。 */
export interface PlanCardRow {
  param_name: string;
  value: number | null;
  unit: string;
  tool_name: string;
  /** 证据粒度（机器值）。 */
  granularity: Granularity;
  /** 证据粒度中文标签——方案卡、CSV、界面三处同源。 */
  granularity_label: string;
  /** 证据粒度语义色调。 */
  granularity_tone: GranularityTone;
  /** 可点回的证据引用（序列 UID + 实例 UID + 层号）。 */
  series_instance_uid: string;
  sop_instance_uid: string;
  frame_number: number | null;
  /** 一行可读引用，如「序列 1.2.34.56 · 层 12」。 */
  evidence_ref: string;
  note: string;
  measurement_id: string;
  revision: number;
  /** 几何结果快照：让方案卡能重现测量方式（ROI 的长短径成对出现）。 */
  geometry: EntryGeometry;
  /** 几何结果的可读摘要（如「长径 100mm · 短径 60mm」）。 */
  geometry_summary: string;
  /** 命中的规则与依据指针（依据文件 + 文号 + 条款）。 */
  basis_refs: EntryBasisRef[];
  /** 依据摘要（如「R1 · 十五、病历管理制度第 4 条」）。 */
  basis_summary: string;
}

/** 三方签名字段位（术者 / 器械 / 巡回）。 */
export interface PlanCardSignatureSlot {
  role: string;
  label: string;
  signed_by: string;
  signed_at: string;
}

/** 方案卡。 */
export interface PlanCard {
  header: PlanCardHeader;
  rows: PlanCardRow[];
  signature_slots: PlanCardSignatureSlot[];
  counts: {
    total: number;
    instance: number;
    series: number;
    unbound: number;
  };
}

/** 三方签字位的固定清单（顺序即打印顺序）。 */
export const PLAN_CARD_SIGNATURE_ROLES: ReadonlyArray<{ role: string; label: string }> = [
  { role: 'surgeon', label: '术者' },
  { role: 'scrub_nurse', label: '器械护士' },
  { role: 'circulating_nurse', label: '巡回护士' },
];

export interface BuildPlanCardInput {
  caseRecord: CaseRecord;
  entries: PlanEntry[];
  planVersion?: number;
  generatedAt?: string;
}

/**
 * 装配方案卡。
 *
 * 粒度分布（counts）一并产出：术前讨论底稿上要能一眼看到
 * 「这台手术有几条是序列级、还差几处待补」。
 */
export function buildPlanCard(input: BuildPlanCardInput): PlanCard {
  const { caseRecord, entries } = input;
  const planVersion = input.planVersion ?? 1;

  const rows: PlanCardRow[] = entries.map((entry) => {
    const ref = buildEvidenceRef({
      frame_number: entry.frame_number,
      reference_series_uid: entry.series_instance_uid,
      sop_instance_uid: entry.sop_instance_uid,
    });
    const geometry = entry.geometry ?? {};
    const basisRefs = entry.basis_refs ?? [];
    return {
      param_name: entry.param_name,
      value: entry.value,
      unit: entry.unit,
      tool_name: entry.tool_name,
      granularity: entry.granularity,
      granularity_label: granularityLabel(entry.granularity),
      granularity_tone: granularityTone(entry.granularity),
      series_instance_uid: entry.series_instance_uid,
      sop_instance_uid: entry.sop_instance_uid,
      frame_number: entry.frame_number,
      evidence_ref: ref.text,
      note: entry.note,
      measurement_id: entry.measurement_id,
      revision: entry.revision,
      geometry,
      geometry_summary: geometrySummary(geometry, entry.unit),
      basis_refs: basisRefs,
      basis_summary: basisRefs.map((item) => basisSummary(item)).join('；'),
    };
  });

  const counts = {
    total: rows.length,
    instance: rows.filter((row) => row.granularity === 'instance').length,
    series: rows.filter((row) => row.granularity === 'series').length,
    unbound: rows.filter((row) => row.granularity === 'unbound').length,
  };

  return {
    header: {
      case_id: caseRecord.case_id,
      encounter_no: caseRecord.encounter_no,
      body_part: caseRecord.body_part,
      operation_level: caseRecord.operation_level,
      scheduled_at: caseRecord.scheduled_at,
      surgeon_code: caseRecord.surgeon_code,
      surgeon_name: caseRecord.surgeon_name,
      plan_version: planVersion,
      generated_at: input.generatedAt ?? new Date().toISOString(),
    },
    rows,
    signature_slots: PLAN_CARD_SIGNATURE_ROLES.map((role) => ({
      role: role.role,
      label: role.label,
      signed_by: '',
      signed_at: '',
    })),
    counts,
  };
}

/** HTML 转义（方案卡上不得出现未转义的尖括号）。 */
function escapeHtml(value: unknown): string {
  const text = value === undefined || value === null ? '' : String(value);
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 渲染方案卡 HTML（最小骨架）。
 *
 * 抬头 + 条目表（含证据粒度列）+ 三方签名字段位。
 * 打印样式与文件导出命名由方案卡导出页任务补齐。
 */
export function renderPlanCardHtml(card: PlanCard): string {
  const header = card.header;
  const headCells = [
    '参数',
    '数值',
    '证据粒度',
    '证据引用（序列 · 层）',
    '测量方式',
    '依据',
    '备注',
  ];
  const bodyRows = card.rows
    .map(
      (row) => `      <tr data-granularity="${escapeHtml(row.granularity)}">
        <td>${escapeHtml(row.param_name)}</td>
        <td class="num">${escapeHtml(row.value ?? '—')}${escapeHtml(row.unit)}</td>
        <td class="gran gran--${escapeHtml(row.granularity_tone)}">${escapeHtml(row.granularity_label)}</td>
        <td class="ref">${escapeHtml(row.evidence_ref)}</td>
        <td>${escapeHtml(row.tool_name)}${row.geometry_summary ? ` · ${escapeHtml(row.geometry_summary)}` : ''}</td>
        <td class="basis">${escapeHtml(row.basis_summary)}</td>
        <td>${escapeHtml(row.note)}</td>
      </tr>`,
    )
    .join('\n');

  const signatureRows = card.signature_slots
    .map(
      (slot) => `      <div class="sig">
        <span class="sig__role">${escapeHtml(slot.label)}</span>
        <span class="sig__line"></span>
        <span class="sig__date">日期：</span>
      </div>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>术前影像方案卡 ${escapeHtml(header.case_id)} · 第 ${escapeHtml(header.plan_version)} 版</title>
</head>
<body>
  <h1>术前影像方案卡</h1>
  <dl class="head">
    <dt>台次号</dt><dd>${escapeHtml(header.case_id)}</dd>
    <dt>住院号</dt><dd>${escapeHtml(header.encounter_no)}</dd>
    <dt>手术部位</dt><dd>${escapeHtml(header.body_part)}</dd>
    <dt>手术级别</dt><dd>${escapeHtml(header.operation_level)}</dd>
    <dt>排台时间</dt><dd>${escapeHtml(header.scheduled_at)}</dd>
    <dt>术者</dt><dd>${escapeHtml(header.surgeon_name || header.surgeon_code)}（${escapeHtml(header.surgeon_code)}）</dd>
    <dt>方案版本</dt><dd>第 ${escapeHtml(header.plan_version)} 版</dd>
    <dt>生成时间</dt><dd>${escapeHtml(header.generated_at)}</dd>
  </dl>
  <p class="counts">共 ${escapeHtml(card.counts.total)} 条：实例级 ${escapeHtml(card.counts.instance)} 条 · 序列级 ${escapeHtml(card.counts.series)} 条 · 待补 ${escapeHtml(card.counts.unbound)} 条</p>
  <table class="entries">
    <thead>
      <tr>${headCells.map((cell) => `<th scope="col">${escapeHtml(cell)}</th>`).join('')}</tr>
    </thead>
    <tbody>
${bodyRows}
    </tbody>
  </table>
  <section class="signatures">
    <h2>签署</h2>
${signatureRows}
  </section>
</body>
</html>
`;
}
