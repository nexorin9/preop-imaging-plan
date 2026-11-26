/**
 * 术前影像方案卡 · **导出页**（T49）。
 *
 * 方案卡（`domain/planCard.ts`）是「卡里有什么」；本模块是「怎么把它交出去」：
 * 一张可打印、可存档、可点回归档、**默认脱敏**的纸。
 *
 * 为什么单独一层，而不是把打印样式塞进 `renderPlanCardHtml`：
 *
 * 1. **两种交付形态，两套落点**。
 *    - 服务端渲染的导出页（`GET /api/v1/cases/{台次号}/plans/{版本号}/plan-card`）：
 *      浏览器里打开就能看、能打印、能勾选「含明细」重新取一版；
 *    - 落盘的文件导出（`npm run plan-card-export`）：**自带样式**（内联 CSS），
 *      拷到别的电脑上、插进病历夹里照样打得出来。
 *    两者渲染的是**同一个模型**（`PlanCardExportPage`），所以纸上那一行
 *    与屏幕上那一行必然逐字相同。
 * 2. **脱敏是默认态，不是提示**。R7 要求「导出字段白名单：默认只含 UID + 测值 +
 *    参数名；含姓名/住院号须显式勾选并记审计」。所以本模块**默认**就不带
 *    术者姓名与住院号；带上它们必须显式勾选，且这一版**必须**留一行审计。
 * 3. **R6 缺签字位只提示、不拦导出**。手术安全核查表要随方案卡进病历，
 *    但一份已经量好的方案卡不该因为「还没签字」就导不出来——签字位留空，
 *    导出后手签亦可。所以缺位时给一条黄底提示 + 缺谁 + 怎么补，导出照走。
 *
 * 打印样式（`@media print`）的口径写在 `web/src/styles/plan-card-export.css`：
 * 去导航与按钮、白底、A4 版心、表头每页重复、**条目行不跨页断开**。
 * 样式文件是唯一真源，本模块只负责把它挂进页面（内联或外链），
 * 不在这里另写一份颜色或字号——那会立刻违反令牌纪律。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/utils/index.ts`
 * 的 `downloadCSVReport`）只提供「观察结果 → CSV 文本 → 下载」这一条出口，
 * **没有**打印样式、没有签字位、没有脱敏开关。本模块把同一条「量完的东西要带走」
 * 的主路径扩成院内场景真正需要的两种带走方式（打印件 + HTML 文件），
 * 并补上源产品没有的 R6 字段位校验与 R7 脱敏默认（见 spec.md §11「开源对照」）。
 */

import type { PlanCard, PlanCardRow } from '../domain/planCard.ts';
import { evaluatePromptRules } from '../rules/hints.ts';
import type { GranularityTone } from '../measurements/granularity.ts';
import { gatePlanCard } from './gate.ts';
import type { ExportConsent, ExportGateResult } from './gate.ts';
import { identifiableFieldsFor } from './whitelist.ts';

/* ------------------------------------------------------------------ *
 * 脱敏策略（R7）
 * ------------------------------------------------------------------ */

/**
 * 方案卡上**属于患者可识别明细**的两个字段。
 *
 * 只列这两个，不多不少：术者姓名与住院号。
 * - 术者工号（D0017）不是患者可识别明细——它标识的是**医务人员**，留它是对的，
 *   备料与术前讨论都要按工号找人；
 * - 住院号是患者标识，默认不带；
 * - 术者姓名不是患者信息，但与住院号同处一份「能对上人」的纸面，
 *   源头上就按「含姓名或住院号须显式勾选并记审计」这条口径一起处理，
 *   免得两张纸上字段各带一半、对不上账。
 */
export const IDENTIFIABLE_EXPORT_FIELDS: ReadonlyArray<{ key: string; label: string }> =
  identifiableFieldsFor('plan_card').map((spec) => ({ key: spec.key, label: spec.label }));

/** 脱敏模式。 */
export type PlanCardExportMode = 'default' | 'explicit';

/** 脱敏说明（导出页抬头下方的灰字，manifest 里也带同一份）。 */
export interface PlanCardExportDeidentification {
  /** 当前模式：`default` = 默认脱敏；`explicit` = 已显式勾选含明细。 */
  mode: PlanCardExportMode;
  /** 本次实际带上的可识别明细字段（字段 key）。 */
  included_identifiable_fields: string[];
  /** 本次被脱敏掉的可识别明细字段（字段 key）。 */
  excluded_identifiable_fields: string[];
  /** 本次导出是否必须留审计（含明细 = 必须留）。 */
  audit_required: boolean;
  /** 一句话说明（写给使用者看）。 */
  note: string;
}

/** 默认脱敏时写在被脱敏字段位置上的占位文案。 */
export const REDACTED_PLACEHOLDER = '（未包含）';

/**
 * 时间戳写成东八区（+08:00）。
 *
 * 院内纸面上看到的都是本地时间；`toISOString()` 给的是 UTC（`…Z`），
 * 术者看到「生成于 2026-11-25T21:10Z」会以为台次日期错了。
 */
export function formatShanghaiTimestamp(now: Date = new Date()): string {
  const shifted = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  return `${shifted.toISOString().slice(0, 19)}+08:00`;
}

/* ------------------------------------------------------------------ *
 * 导出页模型
 * ------------------------------------------------------------------ */

/** 抬头字段。 */
export interface PlanCardExportField {
  label: string;
  value: string;
  /** 是否属于患者可识别明细（R7）。 */
  identifiable: boolean;
  /** 是否因脱敏被替换成占位文案。 */
  redacted: boolean;
}

/** 条目行（方案卡上的一行）。 */
export interface PlanCardExportRow {
  param_name: string;
  value: number | null;
  unit: string;
  tool_label: string;
  geometry_summary: string;
  /** 证据粒度中文标签（与方案条目列、CSV 逐字相同）。 */
  granularity_label: string;
  /** 证据粒度语义色调。 */
  granularity_tone: GranularityTone;
  series_instance_uid: string;
  sop_instance_uid: string;
  frame_number: number | null;
  /** 一行可读引用（序列 · 层）。 */
  evidence_ref: string;
  /** 依据摘要（R1 等）。 */
  basis_summary: string;
  note: string;
  measurement_id: string;
  revision: number;
}

/** 三方签名字段位。 */
export interface PlanCardExportSignatureSlot {
  role: string;
  label: string;
  /** 该字段位是否已存在（缺位时为 false，导出页画成虚线并写清缺谁）。 */
  present: boolean;
  /** 缺位时的一句话说明。 */
  missing_note: string;
}

/** 导出页上的一条提示（R6 缺签字位等）。 */
export interface PlanCardExportHint {
  rule_id: string;
  /** 呈现色调：`prompt` = 黄底提示（不阻断导出）；`ok` = 绿底已齐。 */
  tone: 'prompt' | 'ok';
  title: string;
  detail: string;
  /** 条款原文（逐字）。 */
  clause_text: string;
  /** 依据指针（文件 + 文号 + 条款）。 */
  basis: string[];
  /** 建议动作。 */
  action: string;
}

/** 导出页模型（渲染的输入，也是 manifest 的来源）。 */
export interface PlanCardExportPage {
  /** 导出文件名（含台次号与版本号）。 */
  file_name: string;
  /** 页面标题。 */
  title: string;
  case_id: string;
  plan_version: number;
  generated_at: string;
  /** 导出人（工号）。 */
  actor: string;
  /** 抬头字段（已按脱敏策略处理）。 */
  fields: PlanCardExportField[];
  rows: PlanCardExportRow[];
  signature_slots: PlanCardExportSignatureSlot[];
  hints: PlanCardExportHint[];
  deidentification: PlanCardExportDeidentification;
  /** 条目数统计（按证据粒度）。 */
  counts: { total: number; instance: number; series: number; unbound: number };
  /** 存 PDF 的操作说明（打印路径）。 */
  print_steps: string[];
}

/* ------------------------------------------------------------------ *
 * 文件名
 * ------------------------------------------------------------------ */

/**
 * 导出文件名：**必须含台次号与版本号**。
 *
 * 理由很实际：一份台次会导出好几版方案卡，文件名里没有版本号，
 * 病历夹里就会出现三张「术前影像方案卡」，分不清哪张是哪一版。
 * 命名用 ASCII（`plan-card-TK20261124001-v2.html`）——病历夹里的文件
 * 要在 Windows 共享盘、内网 FTP 与打印队列之间走动，中文名在部分环境会变乱码。
 */
export function planCardExportFileName(caseId: string, planVersion: number): string {
  const safeCase = (caseId ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '-');
  const casePart = safeCase === '' ? 'unknown-case' : safeCase;
  const version = Number.isFinite(planVersion) ? Math.trunc(planVersion) : 0;
  return `plan-card-${casePart}-v${version}.html`;
}

/* ------------------------------------------------------------------ *
 * 组装
 * ------------------------------------------------------------------ */

/** 组装导出页的入参。 */
export interface BuildPlanCardExportInput {
  /** 方案卡（抬头与条目行的真源）。 */
  card: PlanCard;
  /**
   * 显式勾选「含姓名或住院号」的**留痕授权**。
   *
   * 缺省 = 默认脱敏。**没有授权就放行可识别字段 = R7 破口**，
   * 所以这里只认授权（授权由 `store/exportConsents.ts` 落库，
   * 勾选动作本身已经写了一行审计）。
   */
  consent?: ExportConsent | null;
  /**
   * 界面上「含姓名与住院号」那个勾选框是否被勾上。
   *
   * 它只是**意图**：勾上但拿不出留痕授权时，字段**照样不放行**，
   * 并在脱敏说明里写明为什么没放行。
   */
  includeIdentifiable?: boolean;
  /** 当前时间（校验授权是否过期；缺省取系统时间）。 */
  now?: string;
  /** 已存在的三方签名字段位角色（R6 校验用）。 */
  signatureRoles?: readonly string[];
  /** 导出人（工号）。 */
  actor?: string;
  /** 生成时间（注入以便复现）。 */
  generatedAt?: string;
}

/** 测量工具的中文名（与方案条目列、CSV 同一口径）。 */
const TOOL_LABELS: Record<string, string> = {
  length: '长度测量',
  bidirectional: '双向夹角',
  arrow: '方向标记',
  elliptical_roi: '椭圆 ROI',
};

/** 存 PDF 的操作说明（浏览器打印对话框的路径，院内 PC 通用）。 */
export const PLAN_CARD_PRINT_STEPS = [
  '点工具条上的「打印 / 存为 PDF」，在打印对话框的目标位置选「另存为 PDF」。',
  '纸张选 A4、方向纵向、缩放选「默认」，页边距沿用页面自带版心（上下 14mm、左右 12mm）。',
  '勾选「背景图形」——证据粒度徽标（实例级 / 序列级 / 待补）靠底色区分，不勾会打成一片白。',
  '导出后核对三处：抬头台次号与版本号、每行的序列 UID 与层号、页脚三方签字位。',
];

function escapeHtml(value: unknown): string {
  const text = value === undefined || value === null ? '' : String(value);
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 一行条目 → 导出页行。 */
function toExportRow(row: PlanCardRow): PlanCardExportRow {
  return {
    param_name: row.param_name,
    value: row.value,
    unit: row.unit,
    tool_label: TOOL_LABELS[row.tool_name] ?? row.tool_name,
    geometry_summary: row.geometry_summary,
    granularity_label: row.granularity_label,
    granularity_tone: row.granularity_tone,
    series_instance_uid: row.series_instance_uid,
    sop_instance_uid: row.sop_instance_uid,
    frame_number: row.frame_number,
    evidence_ref: row.evidence_ref,
    basis_summary: row.basis_summary,
    note: row.note,
    measurement_id: row.measurement_id,
    revision: row.revision,
  };
}

/**
 * 组装导出页模型。
 *
 * 三件事在这一步定死，后面渲染与落盘都照它走：
 * 1. **脱敏**：默认不带给定的两个可识别字段（术者姓名 / 住院号）；
 * 2. **R6 字段位校验**：用 `rules/hints.ts` 的 R6 算子判一次——
 *    **复用同一份判据**，不在导出页里另写一套「谁该签字」；
 * 3. **签字位缺失只提示**：缺位时给黄底提示 + 缺谁 + 怎么补，**不拦导出**。
 */
export function buildPlanCardExportPage(
  input: BuildPlanCardExportInput,
): PlanCardExportPage {
  const { card } = input;
  const ticked = input.includeIdentifiable === true;
  const signatureRoles = (input.signatureRoles ?? []).map((role) => role.trim()).filter((role) => role !== '');

  // 白名单闸门（`export/gate.ts`）：方案卡导出与测量 CSV、审计导出**共用**这一处。
  // 可识别字段（术者姓名 / 住院号）**必须有留痕的授权**才放行——
  // 勾上了但没有授权，等于没勾。
  const planCardGate = gatePlanCard({
    consent: input.consent ?? null,
    values: {
      surgeon_name: card.header.surgeon_name,
      encounter_no: card.header.encounter_no,
    },
    now: input.now,
  });
  const includedIdentifiable = new Set(planCardGate.included_identifiable_fields);
  const includeIdentifiable = includedIdentifiable.size > 0;

  const deidentification = buildDeidentification(planCardGate.gate, ticked);
  // 生成时间统一走东八区（+08:00）——纸面上看到的必须是本地时间。
  const generatedAt = input.generatedAt ?? formatShanghaiTimestamp();

  // 抬头：台次号 / 术者 / 部位 / 手术级别 / 排台时间 —— 一行一个字段，便于打印时扫读。
  // `key` 对应白名单登记表里的字段 key——抬头能不能带这个字段，由闸门说了算。
  const rawFields: Array<{ key: string; label: string; value: string; identifiable: boolean }> = [
    { key: 'case_id', label: '台次号', value: card.header.case_id, identifiable: false },
    { key: 'surgeon_code', label: '术者工号', value: card.header.surgeon_code, identifiable: false },
    { key: 'surgeon_name', label: '术者姓名', value: card.header.surgeon_name, identifiable: true },
    { key: 'encounter_no', label: '住院号', value: card.header.encounter_no, identifiable: true },
    { key: 'body_part', label: '手术部位', value: card.header.body_part, identifiable: false },
    { key: 'operation_level', label: '手术级别', value: card.header.operation_level, identifiable: false },
    { key: 'scheduled_at', label: '排台时间', value: card.header.scheduled_at, identifiable: false },
    { key: 'plan_version', label: '方案版本', value: `第 ${card.header.plan_version} 版`, identifiable: false },
    { key: 'generated_at', label: '生成时间', value: generatedAt, identifiable: false },
  ];

  const fields: PlanCardExportField[] = rawFields.map((field) => {
    const redact = field.identifiable && !includedIdentifiable.has(field.key);
    return {
      label: field.label,
      value: redact ? REDACTED_PLACEHOLDER : field.value,
      identifiable: field.identifiable,
      redacted: redact,
    };
  });

  const slots = card.signature_slots.map((slot) => {
    const present = signatureRoles.includes(slot.role);
    return {
      role: slot.role,
      label: slot.label,
      present,
      missing_note: present ? '' : `缺${slot.label}签名字段位（导出后手签亦可）`,
    };
  });

  const hints = buildSignatureHints(signatureRoles);

  const rows = card.rows.map(toExportRow);

  return {
    file_name: planCardExportFileName(card.header.case_id, card.header.plan_version),
    title: `术前影像方案卡 · ${card.header.case_id} · 第 ${card.header.plan_version} 版`,
    case_id: card.header.case_id,
    plan_version: card.header.plan_version,
    generated_at: generatedAt,
    actor: input.actor ?? card.header.surgeon_code,
    fields,
    rows,
    signature_slots: slots,
    hints,
    deidentification,
    counts: {
      total: rows.length,
      instance: rows.filter((row) => row.granularity_label === '实例级').length,
      series: rows.filter((row) => row.granularity_label === '序列级').length,
      unbound: rows.filter((row) => row.granularity_label === '待补').length,
    },
    print_steps: [...PLAN_CARD_PRINT_STEPS],
  };
}

/**
 * 脱敏说明。
 *
 * 口径全部来自闸门结果（`export/gate.ts`）：
 * - `identifiable_included` 非空 → `explicit`（带了明细，按 R7 必须留审计）；
 * - `identifiable_excluded` 非空 → `default`（一个可识别字段都没放行）。
 *
 * `ticked` 只用来把「勾了但没放行」这件事**说清楚**——
 * 勾选框勾上了，但这次拿不出留痕的授权（谁点的、什么时候、为什么都没记），
 * 那就照实说，不让使用者以为「勾了怎么还是（未包含）」。
 */
export function buildDeidentification(
  gate: ExportGateResult,
  ticked = false,
): PlanCardExportDeidentification {
  const included = [...gate.identifiable_included];
  const excluded = [...gate.identifiable_excluded];
  const explicit = included.length > 0;
  return {
    mode: explicit ? 'explicit' : 'default',
    included_identifiable_fields: included,
    excluded_identifiable_fields: excluded,
    audit_required: explicit,
    note: explicit
      ? '本次导出已显式勾选「含姓名与住院号」，按 R7 留一行审计（谁、何时、哪一版）。'
      : ticked
        ? '已勾选「含姓名与住院号」，但本次拿不出留痕的勾选授权（谁点的、什么时候、为什么都没记录），因此未放行：默认脱敏。'
        : '默认脱敏：只含 UID、测值与参数名。术者姓名与住院号未包含；需要时在页面上显式勾选并留审计。',
  };
}

/**
 * R6 签字位校验结论（转成导出页上的提示条）。
 *
 * 判据来自 `rules/hints.ts` 的 `checkR6`——**同一份**。
 * 缺位 → 一条黄底提示（缺谁、依据、怎么补）；齐了 → 一条绿底说明。
 * 两种情况都**不拦导出**。
 */
function buildSignatureHints(signatureRoles: readonly string[]): PlanCardExportHint[] {
  const evaluation = evaluatePromptRules({ signatures: { roles: [...signatureRoles] } });
  const finding = evaluation.findings.find((item) => item.rule_id === 'R6');
  if (!finding) return [];
  return [
    {
      rule_id: 'R6',
      tone: finding.verdict === 'prompted' ? 'prompt' : 'ok',
      title: finding.title,
      detail: finding.detail,
      clause_text: finding.clause_text,
      basis: finding.basis.map((pointer) => pointer.pointer),
      action: finding.action,
    },
  ];
}

/* ------------------------------------------------------------------ *
 * 渲染
 * ------------------------------------------------------------------ */

/** 渲染入参。 */
export interface RenderPlanCardExportOptions {
  /**
   * 内联样式（**单文件导出用**）：自带样式，拷到任何机器上打得出来。
   * 传 null 则外链服务端上的样式文件（浏览器里看的那一版用这个）。
   */
  inlineStyles?: { tokens: string; export: string } | null;
  /**
   * 相对路径外链（**归档目录用**）。
   *
   * 归档是一个**目录**：样式文件与 HTML 并排放在一起，整目录拷走照样打得出来。
   * 相比内联的好处有两处：
   * 1. **HTML 体积小一个数量级**——一份归档只带一份样式，不带 N 份重复的内联样式；
   * 2. **令牌层仍是令牌层**——样式文件叫 `tokens.css`，
   *    颜色值就集中在那一个文件里，不会散进每一份 HTML（改一次色不用重出全部归档）。
   *
   * 与 `inlineStyles` 互斥：给了这个就不内联。
   */
  styleLinks?: { tokens: string; export: string } | null;
  /** 客户端脚本地址（浏览器里看的那一版用；文件导出为 null）。 */
  scriptUrl?: string | null;
  /** 内联客户端脚本（文件导出用：自带脚本，拷到任何机器上照样能打印、能复制 UID）。 */
  inlineScript?: string | null;
  /** 「下载 HTML 文件」的链接（浏览器里看的那一版用；文件导出为 null）。 */
  downloadUrl?: string | null;
  /**
   * 是否可交互（默认 true）。
   *
   * 文件导出那一版是**快照**：勾选「含明细」需要回服务端取，脱离服务就取不到，
   * 所以那一版的勾选框置灰并写清原因——置灰比给一个点了没反应的框好。
   */
  interactive?: boolean;
}

/**
 * 渲染导出页 HTML。
 *
 * 页面结构与 `web/src/styles/plan-card-export.css` 一一对应：
 * 工具条（`no-print`，打印时整条去掉）→ 纸张（抬头 / 提示条 / 条目表 / 签字区 / 页脚）。
 */
export function renderPlanCardExportHtml(
  page: PlanCardExportPage,
  options: RenderPlanCardExportOptions = {},
): string {
  const inline = options.inlineStyles ?? null;
  const links = options.styleLinks ?? null;
  const styleBlock = inline
    ? `<style>\n${inline.tokens}\n${inline.export}\n</style>`
    : links
      ? `<link rel="stylesheet" href="${escapeHtml(links.tokens)}" />\n<link rel="stylesheet" href="${escapeHtml(links.export)}" />`
      : `<link rel="stylesheet" href="/src/styles/tokens.css" />\n<link rel="stylesheet" href="/src/styles/plan-card-export.css" />`;

  const headFields = page.fields
    .map(
      (field) => `      <div class="head-grid__item${field.identifiable ? ' head-grid__item--identifiable' : ''}">
        <dt>${escapeHtml(field.label)}</dt>
        <dd>${escapeHtml(field.value)}</dd>
      </div>`,
    )
    .join('\n');

  const hints = page.hints
    .map(
      (hint) => `      <div class="hint hint--${hint.tone === 'prompt' ? 'prompt' : 'ok'}">
        <p class="hint__title">${escapeHtml(hint.rule_id)} · ${escapeHtml(hint.title)}</p>
        <p class="hint__detail">${escapeHtml(hint.detail)}</p>
        ${hint.clause_text ? `<p class="hint__basis">条款原文：${escapeHtml(hint.clause_text)}</p>` : ''}
        ${hint.basis.length > 0 ? `<p class="hint__basis">依据：${escapeHtml(hint.basis.join('；'))}</p>` : ''}
        <p class="hint__action">${escapeHtml(hint.action)}</p>
      </div>`,
    )
    .join('\n');

  const bodyRows = page.rows
    .map(
      (row) => `      <tr data-granularity="${escapeHtml(row.granularity_label)}" data-measurement-id="${escapeHtml(row.measurement_id)}">
        <td>${escapeHtml(row.param_name)}</td>
        <td class="num">${escapeHtml(row.value ?? '—')}${escapeHtml(row.unit)}</td>
        <td><span class="badge badge--${escapeHtml(row.granularity_tone)}">${escapeHtml(row.granularity_label)}</span></td>
        <td class="ref">
          <span class="uid" data-copyable="1">${escapeHtml(row.series_instance_uid || '（未绑定序列）')}</span>
          <span class="ref__frame">${row.frame_number === null ? '层号未记录' : `层 ${row.frame_number}`}</span>
        </td>
        <td>${escapeHtml(row.tool_label)}${row.geometry_summary ? ` · ${escapeHtml(row.geometry_summary)}` : ''}</td>
        <td class="basis">${escapeHtml(row.basis_summary)}</td>
        <td>${escapeHtml(row.note)}</td>
      </tr>`,
    )
    .join('\n');

  const signatureSlots = page.signature_slots
    .map(
      (slot) => `      <div class="sig${slot.present ? '' : ' sig--missing'}">
        <span class="sig__role">${escapeHtml(slot.label)}</span>
        <span class="sig__line"></span>
        <span class="sig__date">日期：</span>
        ${slot.present ? '' : `<span class="sig__missing">${escapeHtml(slot.missing_note)}</span>`}
      </div>`,
    )
    .join('\n');

  const printSteps = page.print_steps
    .map((step, index) => `      <li>${escapeHtml(step)}</li>`)
    .join('\n');

  const identifiableChecked = page.deidentification.mode === 'explicit' ? ' checked' : '';
  const interactive = options.interactive !== false;
  const downloadLink = options.downloadUrl
    ? `<a class="btn" href="${escapeHtml(options.downloadUrl)}" data-role="download">下载 HTML 文件</a>`
    : '';
  const scriptTag = options.inlineScript
    ? `<script>\n${options.inlineScript}\n</script>`
    : options.scriptUrl
      ? `<script type="module" src="${escapeHtml(options.scriptUrl)}"></script>`
      : '';
  const identifiableControl = interactive
    ? `<input type="checkbox" id="include-identifiable" data-role="include-identifiable"${identifiableChecked} />`
    : `<input type="checkbox" id="include-identifiable" data-role="include-identifiable"${identifiableChecked} disabled />`;

  return `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(page.title)}</title>
${styleBlock}
</head>
<body class="export-page"
      data-case-id="${escapeHtml(page.case_id)}"
      data-plan-version="${escapeHtml(page.plan_version)}"
      data-export-mode="${escapeHtml(page.deidentification.mode)}"
      data-file-name="${escapeHtml(page.file_name)}">
  <div class="toolbar no-print">
    <span class="toolbar__title">术前影像方案卡</span>
    <span class="toolbar__file">${escapeHtml(page.file_name)}</span>
    <div class="toolbar__actions">
      <button class="btn btn--primary" type="button" data-role="print">打印 / 存为 PDF</button>
      ${downloadLink}
    </div>
    <p class="toolbar__note">${escapeHtml(page.deidentification.note)}</p>
    <p class="toolbar__steps">
      <label class="toolbar__label" for="include-identifiable">
        ${identifiableControl}
        含术者姓名与住院号（含明细会留一行审计：谁、何时、哪一版）${interactive ? '' : '　本文件是离线快照，勾选框已置灰：需要含明细请在服务端的导出页重新导出'}
      </label>
    </p>
  </div>

  <main class="sheet">
    <header class="sheet__head">
      <h1 class="sheet__title">术前影像方案卡</h1>
      <p class="sheet__sub">${escapeHtml(page.case_id)} · 第 ${escapeHtml(page.plan_version)} 版 · 生成于 ${escapeHtml(page.generated_at)} · 导出人 ${escapeHtml(page.actor)}</p>
      <dl class="head-grid">
${headFields}
      </dl>
    </header>

    <section class="hints">
${hints}
    </section>

    <table class="entries">
      <caption>共 ${escapeHtml(page.counts.total)} 条：实例级 ${escapeHtml(page.counts.instance)} 条 · 序列级 ${escapeHtml(page.counts.series)} 条 · 待补 ${escapeHtml(page.counts.unbound)} 条</caption>
      <thead>
        <tr>
          <th scope="col">参数</th>
          <th scope="col">数值</th>
          <th scope="col">证据粒度</th>
          <th scope="col">证据引用（序列 · 层）</th>
          <th scope="col">测量方式</th>
          <th scope="col">依据</th>
          <th scope="col">备注</th>
        </tr>
      </thead>
      <tbody>
${bodyRows}
      </tbody>
    </table>

    <section class="signatures">
      <h2 class="signatures__title">签署（手术安全核查表随本卡纳入病历）</h2>
      <p class="signatures__note">三方签字位缺位不影响导出，导出后手签亦可。</p>
      <div class="signatures__row">
${signatureSlots}
      </div>
    </section>

    <footer class="sheet__foot">
      <p><strong>存成 PDF 的路径：</strong></p>
      <ol>
${printSteps}
      </ol>
      <p>本卡默认脱敏：只含 UID、测值与参数名。含姓名或住院号须显式勾选，并按 R7 留一行审计。</p>
    </footer>
  </main>

  <div class="toast" data-role="toast" hidden></div>
${scriptTag}
</body>
</html>
`;
}

/**
 * 导出清单（manifest）：落盘后与文件一起给使用者与内审看。
 *
 * 字段与 `reports/plan-card-export.json` 一一对应，便于机器核对：
 * 文件名、字节数、脱敏模式、带上的可识别字段、R6 结论、条目数。
 */
export interface PlanCardExportManifest {
  file_name: string;
  bytes: number;
  case_id: string;
  plan_version: number;
  actor: string;
  generated_at: string;
  deidentification: PlanCardExportDeidentification;
  signature_roles: string[];
  missing_signature_roles: string[];
  r6: { verdict: 'satisfied' | 'prompted' | 'not_applicable'; detail: string };
  counts: { total: number; instance: number; series: number; unbound: number };
  audit_required: boolean;
}

/** 由导出页模型产出清单。 */
export function buildPlanCardExportManifest(
  page: PlanCardExportPage,
  bytes: number,
): PlanCardExportManifest {
  const r6 = page.hints.find((hint) => hint.rule_id === 'R6');
  return {
    file_name: page.file_name,
    bytes,
    case_id: page.case_id,
    plan_version: page.plan_version,
    actor: page.actor,
    generated_at: page.generated_at,
    deidentification: page.deidentification,
    signature_roles: page.signature_slots.filter((slot) => slot.present).map((slot) => slot.role),
    missing_signature_roles: page.signature_slots
      .filter((slot) => !slot.present)
      .map((slot) => slot.role),
    r6: {
      verdict: r6 ? (r6.tone === 'prompt' ? 'prompted' : 'satisfied') : 'not_applicable',
      detail: r6?.detail ?? '',
    },
    counts: page.counts,
    audit_required: page.deidentification.audit_required,
  };
}
