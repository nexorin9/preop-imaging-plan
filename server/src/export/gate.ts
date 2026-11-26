/**
 * 导出闸门（R7）· **白名单的唯一生效点**。
 *
 * R7 的口径（spec.md §5.1 · 国卫医发〔2018〕8号 · 十八、信息安全管理制度第 5 条）：
 * **导出字段白名单：默认只含 UID + 测值 + 参数名；含姓名/住院号须显式勾选并记审计。**
 *
 * 这条口径落成三处导出面：
 *   - `plan_card`        术前影像方案卡（HTML 可打印 + 文件导出）
 *   - `measurement_csv`  测量明细 CSV（UTF-8 BOM）
 *   - `audit_export`     审计导出（CSV + 清单）
 *
 * 三处**共用本模块这一个闸门**。谁也不许自己拼字段列表、自己判断
 * 「这个字段能不能带」。理由很实在：白名单一旦分家，内审问起
 * 「上次那份 CSV 里为什么有住院号」时，就没有一个地方能答上来。
 *
 * 闸门只做四件事：
 * 1. 按导出面取默认字段集（登记表在 `whitelist.ts`，本模块**不复制**）；
 * 2. 判定可识别明细字段要不要放行——**必须有留痕的授权**
 *    （`store/exportConsents.ts` 的授权台账，勾选动作本身已写审计）；
 * 3. 把违规项结构化返回（**不静默丢字段**）；
 * 4. 报告本次导出**是否必须留审计**（带了可识别明细 = 必须）。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/utils/index.ts`
 * 的 `downloadCSVReport`：第 31 行 import、第 119 行进 utils 聚合、第 174 行命名导出）
 * 把「观察结果 → CSV」挂在 utils 聚合出口上——**摘录范围内看不到字段登记表、
 * 白名单或脱敏开关**（它没把产物交给院内质控，所以不需要这道闸）。
 * 本模块在同一条「量完的东西要带走」的主路径上补上闸门（见 spec.md §11「开源对照」）。
 */

import {
  DEFAULT_EXPORT_FIELDS,
  EXPORT_FIELD_REGISTRY,
  EXPORT_SURFACES,
  availableFieldsFor,
  identifiableFieldsFor,
  resolveExportFields,
} from './whitelist.ts';
import type {
  ExportConsent,
  ExportFieldSpec,
  ExportSurface,
  ResolvedExportFields,
} from './whitelist.ts';

export type { ExportConsent, ExportFieldSpec, ExportSurface };

/** 三个导出面（与白名单登记表同源，本模块不另写一份）。 */
export const EXPORT_GATE_SURFACES = EXPORT_SURFACES;

/* ------------------------------------------------------------------ *
 * 闸门请求与结果
 * ------------------------------------------------------------------ */

/** 闸门请求。 */
export interface ExportGateRequest {
  /** 导出面。 */
  surface: ExportSurface;
  /** 请求带上的字段；空 / 缺省 = 该面的默认字段集。 */
  requested?: readonly string[];
  /** 显式勾选的授权（缺省 = 没有授权 = 默认脱敏）。 */
  consent?: ExportConsent | null;
  /** 本次导出能取到的可识别字段值（如 `encounter_no` → 住院号）。 */
  values?: Record<string, string>;
  /** 当前时间（校验授权是否过期）。 */
  now?: string;
}

/** 闸门结果（在白名单解析结果上加两件事：带没带明细、带的是哪些字段）。 */
export interface ExportGateResult extends ResolvedExportFields {
  /** 本次是否真的带上了患者可识别明细。 */
  includes_identifiable: boolean;
  /** 本次带上的是哪些可识别字段（登记项）。 */
  identifiable_fields: ExportFieldSpec[];
  /** 本次被挡下的可识别字段（登记项）。 */
  blocked_identifiable_fields: ExportFieldSpec[];
}

/**
 * 过闸：**唯一的白名单生效入口**。
 *
 * 三个导出面都调它。调用方拿到的 `keys` 就是这次产物**实际写出的列**——
 * 列序也由它决定，导出模块不再另写一份列序常量。
 */
export function applyExportGate(request: ExportGateRequest): ExportGateResult {
  const resolved = resolveExportFields({
    surface: request.surface,
    requested: request.requested,
    consent: request.consent ?? null,
    values: request.values,
    now: request.now,
  });
  const identifiableFields = resolved.identifiable_included
    .map((key) => EXPORT_FIELD_REGISTRY[key])
    .filter((spec): spec is ExportFieldSpec => spec !== undefined);
  const blockedFields = resolved.identifiable_excluded
    .map((key) => EXPORT_FIELD_REGISTRY[key])
    .filter((spec): spec is ExportFieldSpec => spec !== undefined);

  return {
    ...resolved,
    includes_identifiable: resolved.identifiable_included.length > 0,
    identifiable_fields: identifiableFields,
    blocked_identifiable_fields: blockedFields,
  };
}

/* ------------------------------------------------------------------ *
 * 三个导出面的生效点
 * ------------------------------------------------------------------ */

/** 测量明细 CSV 的过闸结果。 */
export interface MeasurementCsvGate {
  /** 本次实际写出的列（顺序即表头顺序）。 */
  columns: string[];
  /** 闸门结果（含违规项与是否必须留审计）。 */
  gate: ExportGateResult;
}

/** 测量明细 CSV 过闸。 */
export function gateMeasurementCsv(request: Omit<ExportGateRequest, 'surface'>): MeasurementCsvGate {
  const gate = applyExportGate({ ...request, surface: 'measurement_csv' });
  return { columns: gate.keys, gate };
}

/** 方案卡过闸结果。 */
export interface PlanCardGate {
  /** 本次实际写出的抬头字段 key。 */
  header_fields: string[];
  /** 本次实际写出的条目行字段 key。 */
  row_fields: string[];
  /** 本次放行的可识别字段 key（抬头那一组）。 */
  included_identifiable_fields: string[];
  /** 本次被挡下的可识别字段 key。 */
  excluded_identifiable_fields: string[];
  /** 闸门结果。 */
  gate: ExportGateResult;
}

/**
 * 方案卡抬头字段与条目行字段的分界。
 *
 * 方案卡的纸面是「抬头一行 + 每条一行」，两类字段的渲染方式不同，
 * 所以要在闸门结果里分开给。但**分界表在本模块里只有这一份**——
 * 导出模块不许自己判断「这个字段算抬头还是算行」。
 */
const PLAN_CARD_HEADER_FIELDS = new Set<string>([
  'case_id',
  'surgeon_code',
  'surgeon_name',
  'encounter_no',
  'body_part',
  'operation_level',
  'scheduled_at',
  'plan_version',
  'generated_at',
]);

/** 方案卡过闸。 */
export function gatePlanCard(request: Omit<ExportGateRequest, 'surface'>): PlanCardGate {
  const gate = applyExportGate({ ...request, surface: 'plan_card' });
  const headerFields = gate.keys.filter((key) => PLAN_CARD_HEADER_FIELDS.has(key));
  const rowFields = gate.keys.filter((key) => !PLAN_CARD_HEADER_FIELDS.has(key));
  return {
    header_fields: headerFields,
    row_fields: rowFields,
    included_identifiable_fields: gate.identifiable_included,
    excluded_identifiable_fields: gate.identifiable_excluded,
    gate,
  };
}

/** 审计导出过闸结果。 */
export interface AuditExportGate {
  /** 本次实际写出的列。 */
  columns: string[];
  /** 闸门结果。 */
  gate: ExportGateResult;
}

/** 审计导出过闸。 */
export function gateAuditExport(request: Omit<ExportGateRequest, 'surface'>): AuditExportGate {
  const gate = applyExportGate({ ...request, surface: 'audit_export' });
  return { columns: gate.keys, gate };
}

/* ------------------------------------------------------------------ *
 * 自查（机检用）
 * ------------------------------------------------------------------ */

/** 一个导出面的闸门覆盖情况。 */
export interface ExportGateCoverage {
  surface: ExportSurface;
  /** 默认字段数。 */
  default_field_count: number;
  /** 该面可用的字段总数。 */
  available_field_count: number;
  /** 该面的可识别字段 key。 */
  identifiable_fields: string[];
  /** 默认字段集里带上的可识别字段 key（默认应当只有需要显式勾选的那些）。 */
  default_identifiable_fields: string[];
}

/**
 * 闸门覆盖自查：三个导出面是否都登记在白名单里、各自能放行什么。
 *
 * 这条函数是**机检**用的——T54 的单测拿它逐面核对，
 * 防止以后有人加了第四个导出面却忘了接闸门。
 */
export function exportGateCoverage(): ExportGateCoverage[] {
  return EXPORT_GATE_SURFACES.map((surface) => ({
    surface,
    default_field_count: DEFAULT_EXPORT_FIELDS[surface].length,
    available_field_count: availableFieldsFor(surface).length,
    identifiable_fields: identifiableFieldsFor(surface).map((spec) => spec.key),
    default_identifiable_fields: DEFAULT_EXPORT_FIELDS[surface].filter((key) => {
      const spec = EXPORT_FIELD_REGISTRY[key];
      return spec !== undefined && spec.identifiable;
    }),
  }));
}
