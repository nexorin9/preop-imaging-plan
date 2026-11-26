/**
 * 台次取数：字段别名表与统一归一化管线。
 *
 * 这一层解决的是「同一份台次事实，三种来源写法不同」的问题：
 *
 * | 来源 | 典型列名写法 |
 * |---|---|
 * | HIS / 手麻只读视图 `v_or_case` | 台次号、住院号、患者标识、手术科室、手术级别、手术部位、排台时间、术者代码、术者姓名、台次状态 |
 * | 排台每日导出 xlsx | 同上中文写法，或 case_id / encounter_no / body_part / scheduled_at 等英文写法 |
 * | 排台正式接口 | 英文驼峰写法 caseId / encounterNo / scheduledAt |
 *
 * 归一化管线只有一条，三个适配器共用：
 *
 *   原始行 → 列名归一（别名表） → 逐字段取值 → 逐字段归一（时间/编码/空串）
 *          → 必填校验 → 去重 → 完整台次记录 / 降级行
 *
 * 三条纪律：
 * 1. **别名只认白名单**：不搞「中文去掉就是英文」的模糊猜测——
 *    「床号」这种词被猜成某个字段，就是一份错的台次挂进了台次板。
 * 2. **空串就是没有**：空串归一成 null（缺值），不归一成字符串「''」。
 * 3. **坏行留痕**：单行坏 → 该行降级并回报行号与原因；
 *    关键列缺 → 整批拒收并回报文件名与缺失列名。
 *
 * 口径边界（容易踩的坑，写在这里）：
 * - **取数侧**的「病例号」按**就诊/住院标识**处理（`encounter_no`），
 *   因为源系统台次表里这一列就是病案号 / 就诊号那一栏；
 * - **写回侧**的「病例号」指排台系统方案主键（`case_id`，见 `writeback/fieldAliases.ts`），
 *   因为那是排台系统回执字段的写法。
 *   两张表作用域不同（一张读源系统台次表，一张投影排台方案体），
 *   各自内部不允许一个列名归一到两个字段。
 */

import type { CaseRecord } from '../domain/types.ts';
import {
  CaseAliasConflictError,
  CaseBatchRejectedError,
} from './types.ts';
import type {
  CaseField,
  CaseRowIssue,
  DegradedCaseRow,
} from './types.ts';

/**
 * 字段别名表：规范名 → 源里可能出现的列名。
 *
 * 顺序即优先级：规范名（英文）排最前，其后是同义写法。
 * 一行里同时出现两种写法时，取排在前面的那个，并记一条
 * `CASE_ROW_DUPLICATE_COLUMN`（不阻断该行，但要让人知道源表有冗余列）。
 */
export const CASE_FIELD_ALIASES: Record<CaseField, readonly string[]> = {
  case_id: ['case_id', 'caseId', 'caseID', '台次号', '手术台次号', '排台号', '排台台次号', '手术台次'],
  encounter_no: [
    'encounter_no',
    'encounterNo',
    'encounter_id',
    '住院号',
    '就诊号',
    '住院流水号',
    '病例号',
  ],
  patient_id: [
    'patient_id',
    'patientId',
    '患者标识',
    '患者ID',
    '患者标识号',
    '住院标识',
  ],
  dept_code: ['dept_code', 'deptCode', '科室编码', '科室代码', '手术科室', '科室'],
  operation_level: [
    'operation_level',
    'operationLevel',
    '手术级别',
    '手术等级',
    '台级别',
    '级别',
  ],
  body_part: [
    'body_part',
    'bodyPart',
    'operative_site',
    '手术部位',
    '部位编码',
    '手术部位编码',
    '部位',
  ],
  scheduled_at: [
    'scheduled_at',
    'scheduledAt',
    'operation_time',
    '排台时间',
    '计划手术时间',
    '手术时间',
    '台次时间',
  ],
  surgeon_code: [
    'surgeon_code',
    'surgeonCode',
    '术者代码',
    '术者工号',
    '主刀医师工号',
    '主刀代码',
    '术者编码',
  ],
  surgeon_name: [
    'surgeon_name',
    'surgeonName',
    '术者姓名',
    '主刀医师',
    '术者',
    '手术医师',
  ],
  patient_name: ['patient_name', 'patientName', '患者姓名', '患者名称', '姓名'],
  status: [
    'status',
    'case_status',
    'caseStatus',
    '台次状态',
    '排台状态',
    '手术状态',
    '状态',
  ],
};

/**
 * 关键字段：源里**没有这些列**就整批拒收。
 *
 * 判据是「没有它就认不出这是哪台手术」：
 * 台次号（认台次）、住院号（认患者，主绑定键）、排台时间（认排台日）、台次状态（认台次阶段）。
 */
export const CASE_CRITICAL_FIELDS: readonly CaseField[] = [
  'case_id',
  'encounter_no',
  'scheduled_at',
  'status',
];

/** 必填字段：行里没有值就这一行降级（对齐 spec.md §2.1）。 */
export const CASE_REQUIRED_FIELDS: readonly CaseField[] = [
  'case_id',
  'encounter_no',
  'patient_id',
  'dept_code',
  'operation_level',
  'body_part',
  'scheduled_at',
  'surgeon_code',
  'surgeon_name',
  'status',
];

/** 可选字段：缺了不影响这一行（明细默认不导出，R7）。 */
export const CASE_OPTIONAL_FIELDS: readonly CaseField[] = ['patient_name'];

/** 台次状态取值（spec.md §2.5 的四态）与源里常见写法的对应。 */
export const CASE_STATUS_ALIASES: Record<string, string> = {
  scheduled: 'scheduled',
  已排台: 'scheduled',
  排台: 'scheduled',
  待手术: 'scheduled',
  in_progress: 'in_progress',
  进行中: 'in_progress',
  手术中: 'in_progress',
  confirmed: 'confirmed',
  已确认: 'confirmed',
  cancelled: 'cancelled',
  已取消: 'cancelled',
  取消: 'cancelled',
};

/** 状态归一时接受的状态取值（写进报错文案，让人知道该填什么）。 */
export const CASE_STATUS_VALUES = ['scheduled', 'in_progress', 'confirmed', 'cancelled'] as const;

/** 编码类字段：统一大写并去掉所有空白（`" OR THO "` → `ORTHO`）。 */
const CODE_FIELDS: readonly CaseField[] = ['dept_code', 'body_part'];

/** 枚举类字段：归一到 spec.md §2.5 的四态。 */
const STATUS_FIELD: CaseField = 'status';

/**
 * 阻断性问题：出现任意一条，这一行就不产出台次记录（降级并留痕）。
 * 重复列只是提醒，不阻断。
 */
const BLOCKING_ISSUE_CODES = new Set<string>([
  'CASE_ROW_NOT_OBJECT',
  'CASE_ROW_MISSING_FIELD',
  'CASE_ROW_BAD_TIME',
  'CASE_ROW_BAD_STATUS',
  'CASE_ROW_BAD_ENCODING',
]);

/**
 * 别名索引的键规范化：中文原样匹配，英文大小写不敏感。
 * 与写回侧的 `writeback/fieldAliases.ts` 同一套规则（两张表作用域不同）。
 */
export function caseAliasKey(name: string): string {
  const trimmed = name.trim();
  return /^[A-Za-z0-9_\-.]+$/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

/** 由别名表建索引：别名 → 规范名。同一个别名归一到两个字段时当场抛。 */
export function buildCaseAliasIndex(
  aliases: Record<string, readonly string[]> = CASE_FIELD_ALIASES,
): Map<string, CaseField> {
  const index = new Map<string, CaseField>();
  for (const [canonical, list] of Object.entries(aliases) as Array<[CaseField, readonly string[]]>) {
    const keys = [canonical, ...list];
    for (const key of keys) {
      const indexKey = caseAliasKey(key);
      const existing = index.get(indexKey);
      if (existing && existing !== canonical) {
        throw new CaseAliasConflictError(key, [existing, canonical]);
      }
      index.set(indexKey, canonical);
    }
  }
  return index;
}

const CASE_ALIAS_INDEX = buildCaseAliasIndex();

/** 查一个列名对应的规范字段；认不出返回 null。 */
export function resolveCaseColumn(name: string): CaseField | null {
  return CASE_ALIAS_INDEX.get(caseAliasKey(name)) ?? null;
}

/** 上海时区偏移（毫秒）。本产品的排台时间一律按院内本地时区理解。 */
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

/** 把一个时刻格式化成 `YYYY-MM-DDTHH:mm:ss+08:00`。 */
export function formatShanghai(epochMs: number): string {
  const shifted = new Date(epochMs + SHANGHAI_OFFSET_MS);
  return (
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}` +
    `T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}+08:00`
  );
}

/**
 * 把一个「墙上时间」格式化成 `YYYY-MM-DDTHH:mm:ss+08:00`。
 *
 * 墙上时间 = 没有时区的字面时刻（`2026-11-25 08:30`、Excel 序列号……）。
 * 院内台次表里的排台时间就是墙上时间：它写的是「这台手术排在 25 号早上八点半」，
 * 不是某个绝对时刻。所以按院内本地时区（+08:00）理解，不做时区换算。
 */
export function formatShanghaiWall(wallUtcMs: number): string {
  return formatShanghai(wallUtcMs - SHANGHAI_OFFSET_MS);
}

/** 不带时区的日期时间：`2026-11-25 08:30`、`2026/11/25 08:30`、`2026年11月25日 08:30`。 */
const NAIVE_TIME_RE =
  /^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{2}))?)?$/;

/** 带时区偏移的时间：`2026-11-25T08:30:00+08:00` / `...Z`。 */
const OFFSET_TIME_RE =
  /^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{1,2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

/** Excel 序列号纪元（1899-12-30）。Excel 把 1900 当闰年，纪元取 12-30 正好对上真实日期。 */
const EXCEL_EPOCH_UTC = Date.UTC(1899, 11, 30);
const MS_PER_DAY = 86_400_000;

/**
 * 时间归一：把源里的各种写法统一成 `YYYY-MM-DDTHH:mm:ss+08:00`。
 *
 * 支持：
 * - 带偏移的 ISO（`+08:00` / `Z`）→ 换算到 +08:00；
 * - 不带时区的常见写法（`2026-11-25 08:30` / `2026/11/25 08:30` / `2026年11月25日 08:30`）→ 按院内本地时区（+08:00）理解；
 * - 只到日期（`2026-11-25`）→ 当天 00:00:00+08:00；
 * - Excel 序列号（xlsx 导出常见）→ 按 1900 纪元换算。
 *
 * 解析不出来返回 null（调用方据此降级该行），**不猜**。
 */
export function normalizeCaseTime(value: unknown): string | null {
  if (value === null || value === undefined) return null;

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value < 1 || value > 2_958_465) return null;
    const days = Math.floor(value);
    const fraction = value - days;
    const epochMs = EXCEL_EPOCH_UTC + days * MS_PER_DAY + Math.round(fraction * MS_PER_DAY);
    return formatShanghaiWall(epochMs);
  }

  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;

  const offsetMatch = OFFSET_TIME_RE.exec(trimmed);
  if (offsetMatch) {
    const [, y, mo, d, h, mi, s, zone] = offsetMatch;
    const base = Date.UTC(
      Number(y),
      Number(mo) - 1,
      Number(d),
      Number(h),
      Number(mi),
      Number(s ?? '0'),
    );
    if (!Number.isFinite(base)) return null;
    let offsetMinutes = 0;
    if (zone !== 'Z') {
      const sign = zone.startsWith('-') ? -1 : 1;
      const digits = zone.slice(1).replace(':', '');
      offsetMinutes = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)));
    }
    return formatShanghai(base - offsetMinutes * 60_000);
  }

  const naiveMatch = NAIVE_TIME_RE.exec(trimmed);
  if (!naiveMatch) return null;
  const [, y, mo, d, h, mi, s] = naiveMatch;
  const epochMs = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h ?? '0'),
    Number(mi ?? '0'),
    Number(s ?? '0'),
  );
  if (!Number.isFinite(epochMs)) return null;
  const probe = new Date(epochMs);
  // 月 13 日 / 日 32 日在 Date 里会溢出，这里回检一次（年份 0–99 也会被特殊处理）。
  if (probe.getUTCMonth() !== Number(mo) - 1 || probe.getUTCDate() !== Number(d)) return null;
  if (Number(y) >= 0 && Number(y) < 100) return null;
  return formatShanghaiWall(epochMs);
}

/** 编码归一：去首尾空白 → 去掉内部所有空白 → 大写。 */
export function normalizeCaseCode(value: string | null): string | null {
  if (value === null) return null;
  const compact = value.replace(/\s+/g, '');
  if (compact === '') return null;
  return compact.toUpperCase();
}

/** 普通字符串归一：去首尾空白；空串归一成 null。 */
export function normalizeCaseText(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** 状态归一：认 spec.md §2.5 的四态与常见中文写法；认不出返回 null（不猜）。 */
export function normalizeCaseStatus(value: string | null): string | null {
  if (value === null) return null;
  const key = value.trim().toLowerCase();
  if (key === '') return null;
  return CASE_STATUS_ALIASES[key] ?? null;
}

/**
 * 一个原始列名在这个字段的别名清单里排第几（越小越优先）。
 * 认不出返回 `Number.MAX_SAFE_INTEGER`。
 */
function aliasPriority(field: CaseField, rawKey: string): number {
  const list = [field, ...CASE_FIELD_ALIASES[field]];
  const rawNorm = caseAliasKey(rawKey);
  for (let i = 0; i < list.length; i += 1) {
    if (caseAliasKey(list[i]) === rawNorm) return i;
  }
  return Number.MAX_SAFE_INTEGER;
}

/**
 * 原始行里取一个规范字段的值。
 *
 * 命中的列按别名优先级排序（规范名排最前），取第一个当值；
 * 其余命中的列记为重复列（源表有冗余列，要让人知道，但不阻断这一行）。
 */
function pickColumnValue(
  raw: Record<string, unknown>,
  field: CaseField,
): { value: unknown; column: string | null; duplicate: string[] } {
  const matches: Array<{ key: string; priority: number; value: unknown }> = [];
  for (const key of Object.keys(raw)) {
    if (resolveCaseColumn(key) !== field) continue;
    matches.push({ key, priority: aliasPriority(field, key), value: raw[key] });
  }
  if (matches.length === 0) {
    return { value: undefined, column: null, duplicate: [] };
  }
  matches.sort((a, b) => a.priority - b.priority);
  return {
    value: matches[0].value,
    column: matches[0].key,
    duplicate: matches.slice(1).map((match) => match.key),
  };
}

function readTextValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return normalizeCaseText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

/** 单行归一结果。 */
export interface NormalizedCaseRowResult {
  /** 归一后的字段值（缺失为 null）。 */
  values: Partial<Record<CaseField, string | null>>;
  /** 这一行的问题（空数组表示没问题）。 */
  issues: CaseRowIssue[];
  /** 阻断性问题存在时为 true（该行不产出台次记录）。 */
  blocked: boolean;
}

/** 单行归一的可选入参。 */
export interface NormalizeCaseRowOptions {
  /** 源里没有这一列的字段：按未知处理但不阻断该行（见 `NormalizeCaseRowsOptions.optionalFields`）。 */
  optionalFields?: readonly CaseField[];
  /** 读表阶段先发现的问题（解码失败等），并进该行的问题列表。 */
  extraIssues?: readonly CaseRowIssue[];
}

/** 归一单行。 */
export function normalizeCaseRow(
  raw: unknown,
  rowNumber: number,
  options: NormalizeCaseRowOptions = {},
): NormalizedCaseRowResult {
  const values: Partial<Record<CaseField, string | null>> = {};
  const issues: CaseRowIssue[] = [...(options.extraIssues ?? [])];

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    issues.push({
      code: 'CASE_ROW_NOT_OBJECT',
      field: null,
      message: `第 ${rowNumber} 行不是一个数据行（读到的是 ${raw === null ? '空值' : typeof raw}），已跳过。`,
    });
    return { values, issues, blocked: true };
  }

  const row = raw as Record<string, unknown>;

  for (const field of Object.keys(CASE_FIELD_ALIASES) as CaseField[]) {
    const picked = pickColumnValue(row, field);
    if (picked.duplicate.length > 0) {
      issues.push({
        code: 'CASE_ROW_DUPLICATE_COLUMN',
        field,
        message:
          `第 ${rowNumber} 行里「${picked.duplicate.join('」「')}」与「${picked.column}」` +
          `归一后都是 ${field}，本次取「${picked.column}」。`,
      });
    }

    if (picked.column === null) {
      values[field] = null;
      continue;
    }

    const text = readTextValue(picked.value);
    if (field === STATUS_FIELD) {
      const status = normalizeCaseStatus(text);
      if (status === null && text !== null) {
        issues.push({
          code: 'CASE_ROW_BAD_STATUS',
          field,
          message:
            `第 ${rowNumber} 行的台次状态「${text}」不在四种状态里` +
            `（${CASE_STATUS_VALUES.join(' / ')}），该行已降级。`,
        });
        values[field] = null;
        continue;
      }
      values[field] = status;
      continue;
    }

    if (field === 'scheduled_at') {
      const time = normalizeCaseTime(picked.value);
      if (time === null && text !== null) {
        issues.push({
          code: 'CASE_ROW_BAD_TIME',
          field,
          message: `第 ${rowNumber} 行的排台时间「${text}」解析不出时刻，该行已降级。`,
        });
        values[field] = null;
        continue;
      }
      values[field] = time;
      continue;
    }

    if (CODE_FIELDS.includes(field)) {
      values[field] = normalizeCaseCode(text);
      continue;
    }

    values[field] = text;
  }

  const optional = new Set<CaseField>(options.optionalFields ?? []);
  const missing = CASE_REQUIRED_FIELDS.filter((field) => {
    if (optional.has(field)) return false;
    const value = values[field];
    return value === null || value === undefined || value === '';
  });
  if (missing.length > 0) {
    issues.push({
      code: 'CASE_ROW_MISSING_FIELD',
      field: missing[0],
      message:
        `第 ${rowNumber} 行缺必填字段：${missing.join('、')}，该行已降级` +
        `（其余台次照常读入）。`,
    });
  }

  const blocking = issues.some((issue) => BLOCKING_ISSUE_CODES.has(issue.code));

  return { values, issues, blocked: blocking };
}

/** 一批原始行的归一结果。 */
export interface NormalizedCaseBatch {
  /** 产出完整台次记录的行。 */
  cases: CaseRecord[];
  /** 降级行（不静默丢）。 */
  degraded: DegradedCaseRow[];
  /** 源里没有的规范字段。 */
  missing_columns: CaseField[];
  /** 源里实际出现的列名。 */
  source_columns: string[];
}

/** 归一一批原始行的入参。 */
export interface NormalizeCaseRowsOptions {
  /** 来源名（文件名 / 视图名 / 接口名）；整批拒收时回报给用户。 */
  sourceName: string;
  /** 行号偏移：文件投递时给工作表实际行号，接口 / 视图时给 0。 */
  rowOffset?: number;
  /**
   * 逐行的实际行号（按下标一一对应）。
   *
   * 为什么需要它：文件投递的工作表里，被跳过的行（空行 / 合计行 / 页脚行 / 隐藏行）
   * 会让「下标 + 1」和工作表里的实际行号对不上——报「第 12 行」，人在 Excel 里翻不到。
   * 给了这个数组就按它报行号；不给就沿用 `rowOffset + 下标 + 1`（视图 / 接口两路不变）。
   */
  rowNumbers?: readonly number[];
  /**
   * 「源里根本没有这一列」的字段：这些维度按**未知**处理（值为 null），
   * 但**不**把整行判成缺必填字段。
   *
   * 为什么要单列一份：源缺列与行里这一格为空是两回事——
   * 行里为空是这一台次的数据问题（该行降级，让人去补录）；
   * 源里没有这一列是**整个视图的字段改名**（这台手术的部位栏整个不见了）。
   * 后者若按行级处理，满屏都是降级行、台次板直接空掉，反而看不出「视图改过字段」这个真原因。
   * 所以：视图缺列 → 该维度全表记为未知并回报给信息科，行仍然产出台次。
   */
  optionalFields?: readonly CaseField[];
  /**
   * 逐行的额外问题（按行号）：读表阶段先发现的问题（解码失败、列重复等）。
   * 这些问题会并进该行的问题列表；若为阻断性问题，该行降级。
   */
  extraIssues?: ReadonlyMap<number, CaseRowIssue[]>;
}

/**
 * 归一一批原始行。
 *
 * - 关键列缺失 → 抛 `CaseBatchRejectedError`（整批拒收，回报文件名与缺失列名）；
 * - 单行坏 → 该行进 `degraded`，其余行照常产出；
 * - 同一台次号 + 同一排台时间重复 → 后出现的行按重复投递降级。
 */
export function normalizeCaseRows(
  rows: readonly unknown[],
  options: NormalizeCaseRowsOptions,
): NormalizedCaseBatch {
  const sourceColumns: string[] = [];
  const seenColumns = new Set<string>();
  for (const raw of rows) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
    for (const key of Object.keys(raw as Record<string, unknown>)) {
      if (seenColumns.has(key)) continue;
      seenColumns.add(key);
      sourceColumns.push(key);
    }
  }

  const present = new Set<CaseField>();
  for (const column of sourceColumns) {
    const field = resolveCaseColumn(column);
    if (field) present.add(field);
  }
  const missingColumns = (Object.keys(CASE_FIELD_ALIASES) as CaseField[]).filter(
    (field) => !present.has(field),
  );

  const missingCritical = CASE_CRITICAL_FIELDS.filter((field) => missingColumns.includes(field));
  if (missingCritical.length > 0) {
    throw new CaseBatchRejectedError(
      options.sourceName,
      missingCritical,
      `来源「${options.sourceName}」缺关键列：${missingCritical.join('、')}，整批拒收（本次读到 0 条台次）。`,
    );
  }

  const offset = options.rowOffset ?? 0;
  const cases: CaseRecord[] = [];
  const degraded: DegradedCaseRow[] = [];
  const seenKeys = new Map<string, number>();

  rows.forEach((raw, index) => {
    const rowNumber = options.rowNumbers?.[index] ?? offset + index + 1;
    const result = normalizeCaseRow(raw, rowNumber, {
      optionalFields: options.optionalFields,
      extraIssues: options.extraIssues?.get(rowNumber),
    });
    const primary = result.issues.find((issue) => BLOCKING_ISSUE_CODES.has(issue.code));

    if (primary === undefined) {
      const caseId = result.values.case_id ?? '';
      const scheduledAt = result.values.scheduled_at ?? '';
      const dedupeKey = `${caseId} ${scheduledAt}`;
      const previous = seenKeys.get(dedupeKey);
      if (previous !== undefined) {
        degraded.push({
          row_number: rowNumber,
          code: 'CASE_ROW_DUPLICATE',
          reason: `第 ${rowNumber} 行与第 ${previous} 行是同一台次（${caseId} @ ${scheduledAt}），按重复投递降级。`,
          issues: [
            {
              code: 'CASE_ROW_DUPLICATE',
              field: 'case_id',
              message: `第 ${rowNumber} 行与第 ${previous} 行重复（${caseId} @ ${scheduledAt}），本次只保留第一次出现的。`,
            },
          ],
          values: result.values,
        });
        return;
      }
      seenKeys.set(dedupeKey, rowNumber);

      cases.push({
        case_id: caseId,
        encounter_no: result.values.encounter_no ?? '',
        patient_id: result.values.patient_id ?? '',
        dept_code: result.values.dept_code ?? '',
        operation_level: result.values.operation_level ?? '',
        body_part: result.values.body_part ?? '',
        scheduled_at: scheduledAt,
        surgeon_code: result.values.surgeon_code ?? '',
        surgeon_name: result.values.surgeon_name ?? '',
        ...(result.values.patient_name ? { patient_name: result.values.patient_name } : {}),
        status: result.values.status ?? '',
      });
      return;
    }

    degraded.push({
      row_number: rowNumber,
      code: primary?.code ?? 'CASE_ROW_MISSING_FIELD',
      reason: primary?.message ?? `第 ${rowNumber} 行无法归一，已降级。`,
      issues: result.issues,
      values: result.values,
    });
  });

  return { cases, degraded, missing_columns: missingColumns, source_columns: sourceColumns };
}

/** 别名表的可读清单（写 README 与数据契约文档用）。 */
export function describeCaseAliasTable(): Array<{
  field: CaseField;
  aliases: readonly string[];
}> {
  return (Object.keys(CASE_FIELD_ALIASES) as CaseField[]).map((field) => ({
    field,
    aliases: CASE_FIELD_ALIASES[field],
  }));
}
