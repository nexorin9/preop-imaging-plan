/**
 * 台次取数适配层的公共类型与失败契约。
 *
 * 为什么要有这一层：台次事实有三种真实取数形态——
 *   ① 院内 HIS / 手麻系统的只读视图（v_or_case，只读账号）
 *   ② 排台系统每日导出的 xlsx 文件投递（共享目录 / SFTP）
 *   ③ 排台系统的正式接口（GET /api/v1/surgery-cases?date=…）
 * 三种形态的列名写法、编码、时间格式、脏行分布都不一样，但**后面的判定只有一套**：
 * 所有的条款校验、身份查对、模板匹配都建立在同一种 `CaseRecord` 上。
 * 列名对不上、编码不对、时间格式乱，这些问题必须在这一层一次性解决，
 * 绝不能漏到判定内核里——判定内核一旦开始「猜字段」，口径就没法核算了。
 *
 * 本文件只放**类型与失败契约**（接口、错误码、降级报什么）；
 * 别名表与归一化管线在 `caseAdapter.ts`，两者分开是为了让
 * 三个具体适配器（SQL / xlsx / 排台接口）只依赖类型，不依赖实现细节。
 *
 * 失败契约（三个具体适配器共同遵守）：
 * - **行级**：单条坏行 → 该行降级，回报**行号 + 原因 + 错误码**，
 *   其余行照常产出。绝不因为一行脏数据把整批丢掉，也绝不静默丢行。
 * - **批级**：关键列缺失（连台次号都认不出来）→ 整批拒收，
 *   回报**文件名 + 缺失列名**。这时产出的台次列表是空的，
 *   界面必须显示「来源不可用」而不是「今天没有台次」。
 */

import type { CaseRecord } from '../domain/types.ts';

/** `CaseRecord` 的规范字段（取数侧口径，对齐 spec.md §2.1）。 */
export const CASE_FIELDS = [
  'case_id',
  'encounter_no',
  'patient_id',
  'dept_code',
  'operation_level',
  'body_part',
  'scheduled_at',
  'surgeon_code',
  'surgeon_name',
  'patient_name',
  'status',
] as const;

export type CaseField = (typeof CASE_FIELDS)[number];

/** 取数来源标识。 */
export type CaseSourceId = 'his_sql_view' | 'scheduling_xlsx' | 'scheduling_api';

/** 取数时间范围（ISO8601，含 +08:00 时区）。 */
export interface CaseDateRange {
  from: string;
  to: string;
}

/**
 * 行级问题码（降级原因）。
 *
 * - `CASE_ROW_NOT_OBJECT`：这一行不是一个对象（读表读串了）。
 * - `CASE_ROW_MISSING_FIELD`：必填字段在这一行没有值。
 * - `CASE_ROW_BAD_TIME`：排台时间无法解析成时刻。
 * - `CASE_ROW_BAD_STATUS`：台次状态不在四种状态里（不猜、不硬塞）。
 * - `CASE_ROW_DUPLICATE`：同一台次号 + 同一排台时间重复出现（重复投递）。
 * - `CASE_ROW_DUPLICATE_COLUMN`：同一行里两个列名归一到同一个规范字段。
 * - `CASE_ROW_BAD_ENCODING`：这一行有字段按源字符集解不出来（原值已回报，不静默改数据）。
 */
export type CaseRowIssueCode =
  | 'CASE_ROW_NOT_OBJECT'
  | 'CASE_ROW_MISSING_FIELD'
  | 'CASE_ROW_BAD_TIME'
  | 'CASE_ROW_BAD_STATUS'
  | 'CASE_ROW_DUPLICATE'
  | 'CASE_ROW_DUPLICATE_COLUMN'
  | 'CASE_ROW_BAD_ENCODING';

/** 行级问题明细。 */
export interface CaseRowIssue {
  code: CaseRowIssueCode;
  /** 出问题的规范字段；与字段无关的问题为 null。 */
  field: CaseField | null;
  /** 面向用户的说明（中文，直接可读）。 */
  message: string;
}

/** 降级行：这一行没能产出完整台次记录，但留了痕迹。 */
export interface DegradedCaseRow {
  /** 行号（1 起；文件投递场景是工作表里的实际行号）。 */
  row_number: number;
  /** 首要错误码。 */
  code: CaseRowIssueCode;
  /** 首要原因（中文，可直接显示）。 */
  reason: string;
  /** 全部问题（不止一条时都在这里）。 */
  issues: CaseRowIssue[];
  /** 已归一出来的字段值（缺的为 null），供人工补录时参照。 */
  values: Partial<Record<CaseField, string | null>>;
}

/**
 * 来源受限说明：这一路取数整体不可用，界面据此标注「来源受限」并改走别的来源。
 *
 * 院内最常见的四种整体故障各有各的处理动作，不能压成一句「取不到台次」：
 * 连不上（找信息科查网络与账号）、权限不足（找信息科开 SELECT）、视图不存在（找信息科核对库）、
 * 关键列改名（找信息科核对视图定义）。所以受限说明里必须带**原始错误码**与**建议动作**。
 */
export interface CaseSourceRestriction {
  /** 错误码（本产品自定义，界面据此选徽标与文案）。 */
  code: string;
  /** 界面徽标文案（如「来源受限」「需开权限」）。 */
  badge: string;
  /** 面向用户的中文说明。 */
  message: string;
  /** 建议动作：找谁、改什么。 */
  action: string;
  /** 影响范围：只影响本台次，还是影响全部台次。 */
  scope: 'this_case' | 'all_cases';
  /** 降级后改走哪个来源；null 表示没有可退的来源。 */
  fallback_source: CaseSourceId | null;
  /** 原始驱动错误码（如 MySQL errno 1142）；没有则为 null。 */
  original_error_code: number | null;
  /** 排查用细节（不进界面文案）。 */
  detail: string | null;
}

/** 一次取数的结果。 */
export interface CaseFetchResult {
  source: CaseSourceId;
  /** 来源的中文名（界面显示用）。 */
  source_label: string;
  range: CaseDateRange;
  /** 产出完整台次记录的行。 */
  cases: CaseRecord[];
  /** 降级行（不静默丢）。 */
  degraded: DegradedCaseRow[];
  /** 源里根本没有的规范字段（关键字段缺失即整批拒收）。 */
  missing_columns: CaseField[];
  /** 源里实际出现的列名（原样，供核对视图 / 导出模板）。 */
  source_columns: string[];
  fetched_at: string;
  /** 这一路取数是否整体受限（连不上 / 权限不足 / 视图不存在 / 关键列改名）。 */
  source_restricted?: boolean;
  /** 受限说明；未受限时为 null。 */
  restriction?: CaseSourceRestriction | null;
}

/** 取数适配器接口：三种形态各自实现，产出同一结构。 */
export interface CaseSourceAdapter {
  readonly sourceId: CaseSourceId;
  readonly sourceLabel: string;
  fetchCases(range: CaseDateRange): Promise<CaseFetchResult>;
}

/** 适配层错误基类。 */
export class CaseAdapterError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'CaseAdapterError';
    this.code = code;
    this.details = details;
  }
}

/**
 * 整批拒收：关键列缺失。
 *
 * 回报文件名与缺失列名，是为了让信息科对着视图定义逐列核对——
 * 「列改名了」是最常见的现场原因，报一个笼统的「读取失败」没人能修。
 */
export class CaseBatchRejectedError extends CaseAdapterError {
  readonly missing_columns: CaseField[];
  readonly sourceName: string;

  constructor(sourceName: string, missingColumns: CaseField[], message: string) {
    super('CASE_BATCH_REJECTED', message, { source_name: sourceName, missing_columns: missingColumns });
    this.name = 'CaseBatchRejectedError';
    this.sourceName = sourceName;
    this.missing_columns = missingColumns;
  }
}

/** 别名表自身有冲突（同一个列名归一到两个规范字段）——属实现缺陷，当场抛。 */
export class CaseAliasConflictError extends CaseAdapterError {
  constructor(alias: string, fields: CaseField[]) {
    super(
      'CASE_ALIAS_CONFLICT',
      `字段别名表有冲突：「${alias}」同时归一到 ${fields.join(' 与 ')}。`,
      { alias, fields },
    );
    this.name = 'CaseAliasConflictError';
  }
}
