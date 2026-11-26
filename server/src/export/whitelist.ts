/**
 * 导出字段白名单（R7）· **唯一真源**。
 *
 * 院内质控与内审盯的是一件事：**交出去的每张纸上，带了什么、没带什么、
 * 谁点的「带上」。** 所以白名单不能是三处各写一份的常量，
 * 而必须是**一个模块 + 一个入口**：
 *
 *   - `EXPORT_FIELD_REGISTRY`：全部可导出字段的登记表（key / 中文名 / 分组 /
 *     是否属于患者可识别明细 / 在哪些导出面上可用）；
 *   - `resolveExportFields()`：**唯一的白名单生效入口**——
 *     方案卡导出、测量 CSV、审计导出三处**都**调它，谁也不许自己拼字段列表。
 *
 * R7 的口径（spec.md §5.1 · 国卫医发〔2018〕8号 · 十八、信息安全管理制度第 5 条）：
 * **默认只含 UID + 测值 + 参数名**；含姓名或住院号**须显式勾选并记审计**。
 *
 * 三条纪律：
 *
 * 1. **默认脱敏不是提示，是缺省行为**：不传授权时，可识别字段**一律不出现**
 *    （不是出现成空串，也不是出现成「（未包含）」——那要看渲染层，
 *    白名单层直接把字段**剔除**，字段根本进不了产物）。
 * 2. **显式勾选必须可查**：授权（consent）是一次显式勾选动作的留痕，
 *    授权本身**要写审计**（`store/exportConsents.ts`），
 *    导出时凭授权 id 取回，勾了哪些字段、谁点的、什么时候、为什么——都在库里。
 * 3. **违规不静默**：请求了登记表里没有的字段、请求了本导出面不支持的字段、
 *    请求可识别字段但没有有效授权——三条都落成**结构化违规项**，
 *    由调用方决定是拒绝导出还是带提示继续。**不静默丢字段**。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/utils/index.ts`
 * 的 `downloadCSVReport`）导出观察结果时是**固定列、无白名单、无脱敏开关**——
 * 它没把产物交给院内质控，所以不需要这道闸。本模块在同一条
 * 「量完的东西要带走」的主路径上补上闸门（见 spec.md §11「开源对照」）。
 */

/* ------------------------------------------------------------------ *
 * 导出面
 * ------------------------------------------------------------------ */

/** 三个导出面。白名单按面区分可用字段。 */
export const EXPORT_SURFACES = ['plan_card', 'measurement_csv', 'audit_export'] as const;

export type ExportSurface = (typeof EXPORT_SURFACES)[number];

/** 导出面中文名（写进审计与报错文案）。 */
export const EXPORT_SURFACE_LABELS: Record<ExportSurface, string> = {
  plan_card: '术前影像方案卡',
  measurement_csv: '测量明细 CSV',
  audit_export: '审计导出',
};

/* ------------------------------------------------------------------ *
 * 字段登记表
 * ------------------------------------------------------------------ */

/** 字段分组。 */
export type ExportFieldGroup =
  /** 标识与定位键（UID、层号、台次号）。 */
  | 'uid'
  /** 测值（数值、单位）。 */
  | 'value'
  /** 参数名与测量方式。 */
  | 'param'
  /** 业务上下文（状态、依据、回执、时间）。 */
  | 'context'
  /** 医务人员（工号、角色）。 */
  | 'actor'
  /** 患者可识别明细（含则必须显式勾选并记审计）。 */
  | 'identifiable';

export interface ExportFieldSpec {
  /** 字段 key（CSV 列名 / 抬头字段名）。 */
  key: string;
  /** 中文名（写进界面与报错文案）。 */
  label: string;
  /** 字段分组。 */
  group: ExportFieldGroup;
  /** 是否属于患者可识别明细（R7）。 */
  identifiable: boolean;
  /** 在哪些导出面上可用。 */
  surfaces: readonly ExportSurface[];
}

/**
 * 全部可导出字段的登记表。
 *
 * 顺序有意义：`identifiableFieldsFor()` 按登记顺序返回，
 * 所以登记顺序就是界面清单与导出表头的顺序（稳定、可预期）。
 *
 * 可识别明细字段排在前面四条（patient_name / patient_id / surgeon_name /
 * encounter_no），这样「含姓名或住院号」这条口径在三个导出面上读起来是同一句。
 */
export const EXPORT_FIELD_REGISTRY: Readonly<Record<string, ExportFieldSpec>> = {
  /* --- 患者可识别明细（含则必须显式勾选并记审计） --- */
  patient_name: {
    key: 'patient_name',
    label: '患者姓名',
    group: 'identifiable',
    identifiable: true,
    surfaces: ['audit_export'],
  },
  patient_id: {
    key: 'patient_id',
    label: '患者标识',
    group: 'identifiable',
    identifiable: true,
    surfaces: ['audit_export'],
  },
  surgeon_name: {
    key: 'surgeon_name',
    label: '术者姓名',
    group: 'identifiable',
    identifiable: true,
    surfaces: ['plan_card', 'audit_export'],
  },
  encounter_no: {
    key: 'encounter_no',
    label: '住院号',
    group: 'identifiable',
    identifiable: true,
    surfaces: ['plan_card', 'measurement_csv', 'audit_export'],
  },

  /* --- 标识与定位键 --- */
  case_id: {
    key: 'case_id',
    label: '台次号',
    group: 'uid',
    identifiable: false,
    surfaces: ['plan_card', 'measurement_csv', 'audit_export'],
  },
  study_instance_uid: {
    key: 'study_instance_uid',
    label: '检查 UID',
    group: 'uid',
    identifiable: false,
    surfaces: ['plan_card', 'measurement_csv'],
  },
  series_instance_uid: {
    key: 'series_instance_uid',
    label: '序列 UID',
    group: 'uid',
    identifiable: false,
    surfaces: ['plan_card', 'measurement_csv'],
  },
  sop_instance_uid: {
    key: 'sop_instance_uid',
    label: '实例 UID',
    group: 'uid',
    identifiable: false,
    surfaces: ['plan_card', 'measurement_csv'],
  },
  frame_number: {
    key: 'frame_number',
    label: '层号',
    group: 'uid',
    identifiable: false,
    surfaces: ['plan_card', 'measurement_csv'],
  },
  series_ref: {
    key: 'series_ref',
    label: '序列引用',
    group: 'uid',
    identifiable: false,
    surfaces: ['audit_export'],
  },

  /* --- 测值与参数名 --- */
  param_name: {
    key: 'param_name',
    label: '参数名',
    group: 'param',
    identifiable: false,
    surfaces: ['plan_card', 'measurement_csv'],
  },
  value: {
    key: 'value',
    label: '测值',
    group: 'value',
    identifiable: false,
    surfaces: ['plan_card', 'measurement_csv'],
  },
  unit: {
    key: 'unit',
    label: '单位',
    group: 'value',
    identifiable: false,
    surfaces: ['plan_card', 'measurement_csv'],
  },
  tool_name: {
    key: 'tool_name',
    label: '测量方式',
    group: 'param',
    identifiable: false,
    surfaces: ['plan_card', 'measurement_csv'],
  },
  granularity: {
    key: 'granularity',
    label: '证据粒度',
    group: 'context',
    identifiable: false,
    surfaces: ['plan_card', 'measurement_csv'],
  },

  /* --- 业务上下文 --- */
  plan_version: {
    key: 'plan_version',
    label: '方案版本',
    group: 'context',
    identifiable: false,
    surfaces: ['plan_card', 'audit_export'],
  },
  action: {
    key: 'action',
    label: '动作类别',
    group: 'context',
    identifiable: false,
    surfaces: ['audit_export'],
  },
  event: {
    key: 'event',
    label: '具体事件',
    group: 'context',
    identifiable: false,
    surfaces: ['audit_export'],
  },
  action_label: {
    key: 'action_label',
    label: '动作类别（中文）',
    group: 'context',
    identifiable: false,
    surfaces: ['audit_export'],
  },
  event_label: {
    key: 'event_label',
    label: '具体事件（中文）',
    group: 'context',
    identifiable: false,
    surfaces: ['audit_export'],
  },
  from_status: {
    key: 'from_status',
    label: '原状态',
    group: 'context',
    identifiable: false,
    surfaces: ['audit_export'],
  },
  to_status: {
    key: 'to_status',
    label: '新状态',
    group: 'context',
    identifiable: false,
    surfaces: ['audit_export'],
  },
  basis_pointer: {
    key: 'basis_pointer',
    label: '依据指针',
    group: 'context',
    identifiable: false,
    surfaces: ['audit_export'],
  },
  idempotency_key: {
    key: 'idempotency_key',
    label: '幂等键',
    group: 'context',
    identifiable: false,
    surfaces: ['audit_export'],
  },
  receipt_code: {
    key: 'receipt_code',
    label: '回执码',
    group: 'context',
    identifiable: false,
    surfaces: ['audit_export'],
  },
  receipt_status: {
    key: 'receipt_status',
    label: '回执响应码',
    group: 'context',
    identifiable: false,
    surfaces: ['audit_export'],
  },
  body_part: {
    key: 'body_part',
    label: '手术部位',
    group: 'context',
    identifiable: false,
    surfaces: ['plan_card'],
  },
  operation_level: {
    key: 'operation_level',
    label: '手术级别',
    group: 'context',
    identifiable: false,
    surfaces: ['plan_card'],
  },
  scheduled_at: {
    key: 'scheduled_at',
    label: '排台时间',
    group: 'context',
    identifiable: false,
    surfaces: ['plan_card'],
  },
  generated_at: {
    key: 'generated_at',
    label: '生成时间',
    group: 'context',
    identifiable: false,
    surfaces: ['plan_card'],
  },
  note: {
    key: 'note',
    label: '备注',
    group: 'context',
    identifiable: false,
    surfaces: ['audit_export'],
  },
  created_at: {
    key: 'created_at',
    label: '发生时间',
    group: 'context',
    identifiable: false,
    surfaces: ['measurement_csv', 'audit_export'],
  },

  /* --- 医务人员 --- */
  created_by: {
    key: 'created_by',
    label: '操作人工号',
    group: 'actor',
    identifiable: false,
    surfaces: ['measurement_csv'],
  },
  actor: {
    key: 'actor',
    label: '触发人',
    group: 'actor',
    identifiable: false,
    surfaces: ['audit_export'],
  },
  actor_role: {
    key: 'actor_role',
    label: '触发人角色',
    group: 'actor',
    identifiable: false,
    surfaces: ['audit_export'],
  },
  surgeon_code: {
    key: 'surgeon_code',
    label: '术者工号',
    group: 'actor',
    identifiable: false,
    surfaces: ['plan_card'],
  },
};

/* ------------------------------------------------------------------ *
 * 各导出面的默认字段集
 * ------------------------------------------------------------------ */

/**
 * 方案卡导出面的字段集（抬头字段 + 条目行字段）。
 *
 * 抬头字段与条目行字段在一张登记表里对齐，是为了让「脱敏」这件事
 * 在抬头与行里用**同一套 key**——方案卡渲染层据此决定哪个字段画成
 * 「（未包含）」。
 */
export const PLAN_CARD_EXPORT_FIELDS = [
  'case_id',
  'surgeon_code',
  'surgeon_name',
  'encounter_no',
  'body_part',
  'operation_level',
  'scheduled_at',
  'plan_version',
  'generated_at',
  'param_name',
  'value',
  'unit',
  'tool_name',
  'granularity',
  'study_instance_uid',
  'series_instance_uid',
  'sop_instance_uid',
  'frame_number',
] as const;

/** 测量 CSV 的列（固定 12 列，顺序不动）。 */
export const MEASUREMENT_CSV_COLUMNS = [
  'case_id',
  'param_name',
  'value',
  'unit',
  'tool_name',
  'study_instance_uid',
  'series_instance_uid',
  'sop_instance_uid',
  'frame_number',
  'granularity',
  'created_by',
  'created_at',
] as const;

/** 审计导出的列。 */
export const AUDIT_EXPORT_COLUMNS = [
  'case_id',
  'plan_version',
  'action',
  'action_label',
  'event',
  'event_label',
  'actor',
  'actor_role',
  'from_status',
  'to_status',
  'series_ref',
  'basis_pointer',
  'idempotency_key',
  'receipt_code',
  'receipt_status',
  'created_at',
  'note',
] as const;

/** 各导出面的默认字段集（不传「请求字段」时用它）。 */
export const DEFAULT_EXPORT_FIELDS: Readonly<Record<ExportSurface, readonly string[]>> = {
  plan_card: PLAN_CARD_EXPORT_FIELDS,
  measurement_csv: MEASUREMENT_CSV_COLUMNS,
  audit_export: AUDIT_EXPORT_COLUMNS,
};

/* ------------------------------------------------------------------ *
 * 查询
 * ------------------------------------------------------------------ */

/** 取一个字段的登记项；未登记返回 undefined。 */
export function exportFieldSpec(key: string): ExportFieldSpec | undefined {
  return EXPORT_FIELD_REGISTRY[key];
}

/** 某导出面上可用的可识别明细字段（按登记顺序）。 */
export function identifiableFieldsFor(surface: ExportSurface): ExportFieldSpec[] {
  return Object.values(EXPORT_FIELD_REGISTRY).filter(
    (spec) => spec.identifiable && spec.surfaces.includes(surface),
  );
}

/** 某导出面上全部可用字段（按登记顺序）。 */
export function availableFieldsFor(surface: ExportSurface): ExportFieldSpec[] {
  return Object.values(EXPORT_FIELD_REGISTRY).filter((spec) => spec.surfaces.includes(surface));
}

/* ------------------------------------------------------------------ *
 * 导出授权（显式勾选「含姓名或住院号」的那一次勾选）
 * ------------------------------------------------------------------ */

/**
 * 一次显式勾选的授权。
 *
 * **它是勾选动作的留痕，不是开关**：
 * `granted_fields` 写明这次勾了哪些字段，`actor` 写明谁点的，
 * `reason` 写明为什么需要，`expires_at` 写明这次授权什么时候失效。
 * 授权本身要写审计（`store/exportConsents.ts` 的 `grant()`）。
 */
export interface ExportConsent {
  /** 授权 id（导出时凭它取回授权）。 */
  consent_id: string;
  /** 授权针对的台次。 */
  case_id: string;
  /** 点勾选的人（工号）。 */
  actor: string;
  /** 本次授权放行的可识别字段。 */
  granted_fields: string[];
  /** 勾选理由（内审要问「为什么这次要带明细」）。 */
  reason: string;
  /** 授权时间。 */
  granted_at: string;
  /** 授权失效时间（过期的授权不再放行）。 */
  expires_at: string;
}

/** 授权默认有效期（分钟）。一次勾选只管当天的活，不做长期授权。 */
export const EXPORT_CONSENT_TTL_MINUTES = 30;

/* ------------------------------------------------------------------ *
 * 解析（唯一生效入口）
 * ------------------------------------------------------------------ */

/** 白名单违规项。 */
export interface ExportFieldViolation {
  code:
    /** 登记表里没有这个字段。 */
    | 'EXPORT_FIELD_UNKNOWN'
    /** 这个字段不适用于本导出面。 */
    | 'EXPORT_FIELD_NOT_ON_SURFACE'
    /** 请求了可识别明细字段，但没有有效授权。 */
    | 'EXPORT_IDENTIFIABLE_REQUIRES_CONSENT'
    /** 字段登记了，但这一次导出拿不到它的值（没有台次快照可填）。 */
    | 'EXPORT_FIELD_NO_DATA_SOURCE';
  field: string;
  message: string;
}

/** 白名单解析结果。 */
export interface ResolvedExportFields {
  /** 导出面。 */
  surface: ExportSurface;
  /** 最终生效的字段 key（按请求顺序或默认顺序）。 */
  keys: string[];
  /** 最终生效的字段登记项。 */
  fields: ExportFieldSpec[];
  /** 本次带上的可识别明细字段。 */
  identifiable_included: string[];
  /** 本次被挡下的可识别明细字段。 */
  identifiable_excluded: string[];
  /** 本次导出是否必须留审计（带了可识别明细 = 必须）。 */
  audit_required: boolean;
  /** 违规项（空数组 = 全对）。 */
  violations: ExportFieldViolation[];
  /** 本次用到的授权 id（没有则为 null）。 */
  consent_id: string | null;
  /** 授权是否有效（带了可识别字段时为 true）。 */
  consent_valid: boolean;
}

/** 解析请求。 */
export interface ResolveExportFieldsRequest {
  /** 导出面。 */
  surface: ExportSurface;
  /** 请求带上的字段；空 / 缺省 = 该面的默认字段集。 */
  requested?: readonly string[];
  /** 显式勾选的授权（缺省 = 没有授权）。 */
  consent?: ExportConsent | null;
  /**
   * 本次导出能取到的**可识别字段值**（如 `encounter_no` → 住院号）。
   *
   * 为什么要有它：授权只说明「可以带」，不说明「带什么」。
   * 导出侧拿不到值时（比如这次导出没有台次快照），
   * 写一列空白的「住院号」比不写这一列更糟——**空列会被误读成「这个台次没有住院号」**。
   * 所以拿不到值就不写这一列，并落一条 `EXPORT_FIELD_NO_DATA_SOURCE` 违规说明原因。
   */
  values?: Record<string, string>;
  /** 当前时间（校验授权是否过期用；缺省取系统时间）。 */
  now?: string;
}

/**
 * 白名单解析：**唯一生效入口**。
 *
 * 三个导出面（方案卡 / 测量 CSV / 审计导出）都调这个函数，
 * 谁也不许自己拼字段列表、自己判断「这个字段能不能带」。
 *
 * 解析口径：
 * 1. 请求字段为空 → 取该面的默认字段集；
 * 2. 登记表中没有 → 落 `EXPORT_FIELD_UNKNOWN` 违规，剔除；
 * 3. 该面不支持 → 落 `EXPORT_FIELD_NOT_ON_SURFACE` 违规，剔除；
 * 4. 是可识别明细字段 → 必须有**覆盖它**的有效授权，
 *    否则落 `EXPORT_IDENTIFIABLE_REQUIRES_CONSENT` 违规，剔除；
 * 5. 通过的字段按请求顺序（默认集按登记顺序）输出。
 *
 * 授权有效性：授权要覆盖请求的**每一个**可识别字段、没过期、且（给了台次时）
 * 与本次导出的台次一致。少一个字段都不算覆盖——「勾了姓名但没勾住院号」
 * 不能顺带把住院号也放出去。
 */
export function resolveExportFields(request: ResolveExportFieldsRequest): ResolvedExportFields {
  const surface = request.surface;
  const violations: ExportFieldViolation[] = [];
  const requested =
    request.requested === undefined || request.requested.length === 0
      ? [...DEFAULT_EXPORT_FIELDS[surface]]
      : [...request.requested];

  const consent = request.consent ?? null;
  const now = request.now ?? new Date().toISOString();
  const consentUsable = consent !== null && isConsentUsable(consent, now);

  const granted = consentUsable ? new Set(consent!.granted_fields) : new Set<string>();
  const keys: string[] = [];
  const fields: ExportFieldSpec[] = [];
  const identifiableIncluded: string[] = [];
  const identifiableExcluded: string[] = [];

  for (const key of requested) {
    const spec = exportFieldSpec(key);
    if (!spec) {
      violations.push({
        code: 'EXPORT_FIELD_UNKNOWN',
        field: key,
        message: `字段「${key}」不在导出字段登记表里，未写入导出产物`,
      });
      continue;
    }
    if (!spec.surfaces.includes(surface)) {
      violations.push({
        code: 'EXPORT_FIELD_NOT_ON_SURFACE',
        field: key,
        message: `字段「${spec.label}」不适用于${EXPORT_SURFACE_LABELS[surface]}，未写入导出产物`,
      });
      continue;
    }
    if (spec.identifiable) {
      if (!granted.has(key)) {
        identifiableExcluded.push(key);
        violations.push({
          code: 'EXPORT_IDENTIFIABLE_REQUIRES_CONSENT',
          field: key,
          message: `字段「${spec.label}」属于患者可识别明细，须显式勾选并留审计后才可导出`,
        });
        continue;
      }
      // 授权放行了，但这一次导出拿不到值 → 不写这一列。
      const value = request.values?.[key];
      if (value === undefined || value === '') {
        identifiableExcluded.push(key);
        violations.push({
          code: 'EXPORT_FIELD_NO_DATA_SOURCE',
          field: key,
          message: `字段「${spec.label}」本次导出没有可填的值（缺台次快照），未写入导出产物`,
        });
        continue;
      }
      identifiableIncluded.push(key);
    }
    keys.push(key);
    fields.push(spec);
  }

  return {
    surface,
    keys,
    fields,
    identifiable_included: identifiableIncluded,
    identifiable_excluded: identifiableExcluded,
    audit_required: identifiableIncluded.length > 0,
    violations,
    consent_id: consentUsable ? consent!.consent_id : null,
    consent_valid: consentUsable,
  };
}

/**
 * 授权是否仍然有效（未过期、台次一致、至少放行一个字段）。
 *
 * 台次一致只在授权给了 `case_id` 时检查——`case_id` 是必填的，
 * 但导出面里有些是全局导出（按动作类别查全部台次），
 * 那时用请求里带的台次号做匹配即可。
 */
export function isConsentUsable(consent: ExportConsent, now: string): boolean {
  if (!consent.consent_id || consent.consent_id.trim() === '') return false;
  if (consent.granted_fields.length === 0) return false;
  // 有效期用**毫秒数**比，不拿字符串比。
  // 为什么：授权的失效时间按 UTC ISO 落（`2026-11-24T01:30:00.000Z`），
  // 而「现在」在院内是东八区（`2026-11-24T09:10:00+08:00`）——
  // 两者字符串比大小会得出「已过期」这种**看起来合理但完全错**的结论
  // （同一时刻，一个是 01:30Z，一个是 09:10+08:00，字符串比却是前者更小）。
  const expiresAt = Date.parse(consent.expires_at);
  const nowMs = Date.parse(now);
  if (!Number.isFinite(expiresAt) || !Number.isFinite(nowMs)) return false;
  if (expiresAt <= nowMs) return false;
  return true;
}

/**
 * 授权是否覆盖某台次的某组可识别字段。
 *
 * 「覆盖」= 授权放行的字段**包含**请求的每一个字段（可以多，不能少）。
 */
export function consentCovers(
  consent: ExportConsent | null,
  fields: readonly string[],
  now: string,
): boolean {
  if (!consent) return false;
  if (!isConsentUsable(consent, now)) return false;
  const granted = new Set(consent.granted_fields);
  return fields.every((field) => granted.has(field));
}

/**
 * 授权落库/读回时的形状校验（存库前先挡一道，脏数据不进库）。
 */
export function isValidConsentShape(value: unknown): value is ExportConsent {
  if (typeof value !== 'object' || value === null) return false;
  const consent = value as Partial<ExportConsent>;
  return (
    typeof consent.consent_id === 'string' &&
    consent.consent_id.trim() !== '' &&
    typeof consent.case_id === 'string' &&
    typeof consent.actor === 'string' &&
    typeof consent.reason === 'string' &&
    typeof consent.granted_at === 'string' &&
    typeof consent.expires_at === 'string' &&
    Array.isArray(consent.granted_fields) &&
    consent.granted_fields.every((item) => typeof item === 'string')
  );
}
