/**
 * 字段别名表：排台侧的列名有**中文写法**与**英文写法**两套，序列化前统一到英文规范名。
 *
 * 为什么需要这张表：院内排台系统的导出模板与接口字段长期是中文列名
 * （病例号 / 住院号 / 方案版本 / 序列UID / 层号……），而本产品内部一律用英文规范名。
 * 两侧直接对撞，会出现「同一份方案，两边字段名不一样」——最典型的现场事故是
 * 中文列名的 `住院号` 没被认出来，写回时住院号字段空着，排台上挂了一份没有住院号的方案，
 * 器械岗按台次号去找手术位，找不到人。
 *
 * 所以口径是**先归一再序列化**：
 * 1. `normalizePlanPayload` 把中文列名与英文列名一并归一到规范名（内部形态）；
 * 2. `writeback/body.ts` 再把规范形态投影成写回契约（顶层 7 字段 + 条目 7 字段）。
 *
 * 两条纪律：
 * - **认不出的字段不静默丢**：宁可当场拒（`WRITEBACK_FIELD_UNKNOWN`），
 *   也不能把一个排台侧新增的列名悄悄扔掉——丢了就等于没写回去，但界面显示「已写回」。
 * - **别名只认白名单**：不搞「中文去掉就是英文」这种模糊猜测，
 *   避免「床号」这种词被猜成某个字段后写回一份错的方案。
 */

import { WritebackError } from './errors.ts';

/** 方案对象（内部形态）的规范字段。 */
export const CANONICAL_PLAN_FIELDS = [
  'case_id',
  'encounter_no',
  'plan_version',
  'status',
  'entries',
  'confirmed_by',
  'confirmed_at',
  'idempotency_key',
] as const;

export type CanonicalPlanField = (typeof CANONICAL_PLAN_FIELDS)[number];

/** 方案条目（内部形态）的规范字段。 */
export const CANONICAL_ENTRY_FIELDS = [
  'param_name',
  'value',
  'unit',
  'tool_name',
  'study_instance_uid',
  'series_instance_uid',
  'sop_instance_uid',
  'frame_number',
  'granularity',
  'note',
  'measurement_id',
  'revision',
] as const;

export type CanonicalEntryField = (typeof CANONICAL_ENTRY_FIELDS)[number];

/** 方案级字段别名：规范名 → 排台侧可能出现的写法。 */
export const PLAN_FIELD_ALIASES: Record<CanonicalPlanField, readonly string[]> = {
  case_id: ['病例号', '病例编号', '手术病例号', 'case_id', 'caseId', 'caseID'],
  encounter_no: ['住院号', '就诊号', '住院流水号', 'encounter_no', 'encounterNo'],
  plan_version: ['方案版本', '方案版本号', '版本号', 'plan_version', 'planVersion'],
  status: ['方案状态', '状态', 'status'],
  entries: ['方案条目', '测量条目', '条目', 'entries', 'entryList'],
  confirmed_by: ['确认人', '确认人工号', '术者工号', 'confirmed_by', 'confirmedBy'],
  confirmed_at: ['确认时间', 'confirmed_at', 'confirmedAt'],
  idempotency_key: ['幂等键', 'idempotency_key', 'idempotencyKey'],
};

/** 条目级字段别名：规范名 → 排台侧可能出现的写法。 */
export const ENTRY_FIELD_ALIASES: Record<CanonicalEntryField, readonly string[]> = {
  param_name: ['参数名', '参数名称', '测量参数', 'param_name', 'paramName'],
  value: ['数值', '测量值', '值', 'value'],
  unit: ['单位', 'unit'],
  tool_name: ['测量方式', '工具', '量具', 'tool_name', 'toolName'],
  study_instance_uid: ['检查UID', '检查实例UID', 'study_instance_uid', 'studyInstanceUid'],
  series_instance_uid: ['序列UID', 'series_instance_uid', 'seriesInstanceUid'],
  sop_instance_uid: ['实例UID', 'sop_instance_uid', 'sopInstanceUid'],
  frame_number: ['层号', '帧号', '断层号', 'frame_number', 'frameNumber'],
  granularity: ['证据粒度', '定位粒度', 'granularity'],
  note: ['备注', '说明', 'note', 'remark'],
  measurement_id: ['测量编号', 'measurement_id', 'measurementId'],
  revision: ['修订号', 'revision'],
};

/**
 * 别名索引的键规范化：中文原样匹配，英文大小写不敏感。
 */
function aliasKey(name: string): string {
  const trimmed = name.trim();
  // 纯 ASCII 视为英文写法，统一小写；含中文的原样保留。
  return /^[A-Za-z0-9_\-.]+$/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

/** 由别名表建索引：别名 → 规范名。 */
export function buildAliasIndex(
  aliases: Record<string, readonly string[]>,
): Map<string, string> {
  const index = new Map<string, string>();
  for (const [canonical, list] of Object.entries(aliases)) {
    index.set(aliasKey(canonical), canonical);
    for (const alias of list) {
      index.set(aliasKey(alias), canonical);
    }
  }
  return index;
}

const PLAN_ALIAS_INDEX = buildAliasIndex(PLAN_FIELD_ALIASES);
const ENTRY_ALIAS_INDEX = buildAliasIndex(ENTRY_FIELD_ALIASES);

/** 查一个键对应的规范名；认不出返回 null。 */
export function resolveAlias(
  name: string,
  scope: 'plan' | 'entry',
): CanonicalPlanField | CanonicalEntryField | null {
  const index = scope === 'plan' ? PLAN_ALIAS_INDEX : ENTRY_ALIAS_INDEX;
  return (index.get(aliasKey(name)) as CanonicalPlanField | CanonicalEntryField | undefined) ?? null;
}

/** 归一后的方案条目（内部形态）。 */
export interface NormalizedPlanEntry {
  param_name: string;
  value: number | null;
  unit: string;
  tool_name: string | null;
  study_instance_uid: string | null;
  series_instance_uid: string | null;
  sop_instance_uid: string | null;
  frame_number: number | null;
  granularity: string | null;
  note: string | null;
  measurement_id: string | null;
  revision: number | null;
}

/** 归一后的方案对象（内部形态）。 */
export interface NormalizedPlan {
  case_id: string;
  encounter_no: string;
  plan_version: number;
  status: string;
  entries: NormalizedPlanEntry[];
  confirmed_by: string | null;
  confirmed_at: string | null;
  idempotency_key: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(message: string, detail?: string): WritebackError {
  return new WritebackError('WRITEBACK_PAYLOAD_INVALID', { message, detail });
}

/** 字符串取值：去首尾空白，空串按「没有」处理。 */
function readString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return null;
}

/** 数值取值：接受数字与数字串；其它一律 null（不猜、不四舍五入）。 */
function readNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** 正整数取值（版本号、层号）。 */
function readPositiveInt(value: unknown): number | null {
  const parsed = readNumber(value);
  if (parsed === null) return null;
  if (!Number.isInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

function unknownFieldError(scope: 'plan' | 'entry', field: string): WritebackError {
  return new WritebackError(
    'WRITEBACK_FIELD_UNKNOWN',
    {
      message: `方案${scope === 'plan' ? '对象' : '条目'}里有认不出的字段「${field}」，为避免丢字段本次没有向排台系统发出请求。`,
      detail: `未识别字段：${field}`,
    },
  );
}

/**
 * 归一条方案条目（中文列名与英文列名一并吃下）。
 */
export function normalizePlanEntry(raw: unknown, index: number): NormalizedPlanEntry {
  if (!isPlainObject(raw)) {
    throw invalid(`方案第 ${index + 1} 条条目不是一个对象。`);
  }
  const values: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    const canonical = resolveAlias(key, 'entry');
    if (!canonical) {
      throw unknownFieldError('entry', key);
    }
    if (canonical in values) {
      throw invalid(
        `方案第 ${index + 1} 条条目里字段「${key}」与另一个写法重复（归一后都是 ${canonical}）。`,
      );
    }
    values[canonical] = value;
  }

  const paramName = readString(values.param_name);
  if (!paramName) {
    throw invalid(`方案第 ${index + 1} 条条目缺少参数名（param_name / 参数名）。`);
  }

  return {
    param_name: paramName,
    value: readNumber(values.value),
    unit: readString(values.unit) ?? '',
    tool_name: readString(values.tool_name),
    study_instance_uid: readString(values.study_instance_uid),
    series_instance_uid: readString(values.series_instance_uid),
    sop_instance_uid: readString(values.sop_instance_uid),
    frame_number: readPositiveInt(values.frame_number),
    granularity: readString(values.granularity),
    note: readString(values.note),
    measurement_id: readString(values.measurement_id),
    revision: readNumber(values.revision),
  };
}

/**
 * 归一方案对象：中文列名与英文列名一并归一到英文规范名。
 *
 * 必填：台次号、住院号、方案版本、方案状态；条目可为空数组。
 * 其余字段缺省按「没有」处理（confirmed_by / confirmed_at 留空由规则引擎 R3 判）。
 */
export function normalizePlanPayload(raw: unknown): NormalizedPlan {
  if (!isPlainObject(raw)) {
    throw invalid('待写回的方案不是一个对象，无法归一字段。');
  }
  const values: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    const canonical = resolveAlias(key, 'plan');
    if (!canonical) {
      throw unknownFieldError('plan', key);
    }
    if (canonical in values) {
      throw invalid(`方案对象里字段「${key}」与另一个写法重复（归一后都是 ${canonical}）。`);
    }
    values[canonical] = value;
  }

  const caseId = readString(values.case_id);
  if (!caseId) {
    throw invalid('待写回的方案缺台次号（case_id / 病例号）。');
  }
  const encounterNo = readString(values.encounter_no);
  if (!encounterNo) {
    throw invalid('待写回的方案缺住院号（encounter_no / 住院号）。');
  }
  const planVersion = readPositiveInt(values.plan_version);
  if (planVersion === null) {
    throw invalid(
      `待写回的方案版本号必须是正整数（plan_version / 方案版本），收到的是「${String(values.plan_version ?? '')}」。`,
    );
  }
  const status = readString(values.status);
  if (!status) {
    throw invalid('待写回的方案缺方案状态（status / 方案状态）。');
  }

  const rawEntries = values.entries;
  if (rawEntries !== undefined && rawEntries !== null && !Array.isArray(rawEntries)) {
    throw invalid('待写回的方案里方案条目（entries / 方案条目）不是一个数组。');
  }
  const entries = Array.isArray(rawEntries)
    ? rawEntries.map((entry, index) => normalizePlanEntry(entry, index))
    : [];

  return {
    case_id: caseId,
    encounter_no: encounterNo,
    plan_version: planVersion,
    status,
    entries,
    confirmed_by: readString(values.confirmed_by),
    confirmed_at: readString(values.confirmed_at),
    idempotency_key: readString(values.idempotency_key),
  };
}

/** 别名表的可读清单（写 README 与运维说明用）。 */
export function describeAliasTable(): Array<{
  scope: 'plan' | 'entry';
  canonical: string;
  aliases: readonly string[];
}> {
  const out: Array<{ scope: 'plan' | 'entry'; canonical: string; aliases: readonly string[] }> = [];
  for (const [canonical, aliases] of Object.entries(PLAN_FIELD_ALIASES)) {
    out.push({ scope: 'plan', canonical, aliases });
  }
  for (const [canonical, aliases] of Object.entries(ENTRY_FIELD_ALIASES)) {
    out.push({ scope: 'entry', canonical, aliases });
  }
  return out;
}
