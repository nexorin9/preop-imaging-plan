/**
 * 方案版本链：同一台次下方案一版一版往前长，改方案走**新版本**，旧版本保留可回查。
 *
 * 这是本产品与「Excel 方案表 + PPT 截图」的第二个本质差别（第一个是证据粒度）：
 * Excel 里改一次方案就是覆盖一格，**改之前长什么样根本查不到**；
 * 术前讨论时医生问「上午那版量的是多少」，没有人答得上来。
 *
 * 三条纪律：
 *
 * 1. **版本号连续递增且不重复**：同一台次的版本号必须是 1、2、3……
 *    跳号提交当场拒（`PLAN_VERSION_NOT_CONTIGUOUS`），
 *    因为跳号会让「这一版是改哪一版改出来的」这条链断掉。
 * 2. **撤销 = 提交更高版本且该版 status=cancelled**，不是删掉旧版。
 *    旧版本的条目、状态历史、审计行**一行都不物理删除**——
 *    质控与内审调阅时查得到「这台手术的方案改过几次、每次改了什么」。
 * 3. **重复提交不产生第二份**：同一版本号、同一份内容再提交一次，
 *    返回首次那一版（`duplicate=true`），不新建、不覆盖；
 *    同一版本号、内容不同则拒（`PLAN_VERSION_CONFLICT`），
 *    免得历史版本被后来的内容悄悄顶掉。
 *
 * 与源产品的关系：源产品（`platform/core/src/services/index.ts` 注册的
 * `MeasurementService`）**没有方案、版本与幂等键**这套院内排台业务概念，
 * 只有测量记录的增删改与 revision 快照。源产品能借的只有两处做法：
 * - `platform/core/src/utils/index.ts` 第 32 行 import / 第 107 行导出的
 *   `isEqualWithin`：**浮点容差比较**——版本差异对比时 88 与 88.0000001
 *   不该被算成「改过了」，否则术者看到的差异列表全是噪声；
 * - `MeasurementService` 的 **revision 快照 + REMOVED 只追加不物理删**：
 *   「旧版保留可回查」沿用同一份做法，只是把粒度从测量抬到方案版本。
 *
 * 与 `domain/planState.ts` 的分工：状态机管「这一版走到哪一步」，
 * 本模块管「这一台次的版本怎么串起来、撤销怎么表达、这次改了什么」。
 */

import { granularityLabel } from '../measurements/granularity.ts';
import { buildPlanIdempotencyKey, digestPlanSubmission } from './idempotency.ts';
import type { PlanEntry } from './types.ts';

/** 版本链错误码。 */
export const PLAN_VERSION_ERROR_CODES = [
  'PLAN_VERSION_CASE_ID_MISSING',
  'PLAN_VERSION_INVALID',
  'PLAN_VERSION_ACTOR_MISSING',
  'PLAN_VERSION_NOT_CONTIGUOUS',
  'PLAN_VERSION_DUPLICATED',
  'PLAN_VERSION_CONFLICT',
  'PLAN_VERSION_NOT_FOUND',
  'PLAN_VERSION_CHAIN_BROKEN',
  'PLAN_VERSION_CANCEL_TARGET_MISSING',
  'PLAN_VERSION_CANCEL_TARGET_NOT_CURRENT',
  'PLAN_VERSION_CANCEL_NOT_HIGHER',
  'PLAN_VERSION_CANCEL_ENTRIES_PRESENT',
] as const;

export type PlanVersionErrorCode = (typeof PLAN_VERSION_ERROR_CODES)[number];

/** 版本链错误：带错误码，界面与命令行直接显示。 */
export class PlanVersionError extends Error {
  readonly code: PlanVersionErrorCode;
  /** 相关版本号（出错时给出上下文）。 */
  readonly plan_version: number | null;
  readonly target_version: number | null;

  constructor(
    code: PlanVersionErrorCode,
    message: string,
    plan_version: number | null = null,
    target_version: number | null = null,
  ) {
    super(message);
    this.name = 'PlanVersionError';
    this.code = code;
    this.plan_version = plan_version;
    this.target_version = target_version;
  }
}

/** 版本性质。 */
export type PlanVersionKind = 'normal' | 'cancel';

/** 版本链上的一版（领域口径，不含落库细节）。 */
export interface PlanVersionSummary {
  case_id: string;
  plan_version: number;
  idempotency_key: string;
  /** 本版性质：normal = 新方案；cancel = 撤销标记版。 */
  kind: PlanVersionKind;
  /** 撤销版指向被撤销的版本号；普通版为 null。 */
  cancel_target_version: number | null;
  entry_count: number;
  created_at: string;
  created_by: string;
  note: string;
  /** 内容指纹（同一份内容重复提交据此判重）。 */
  content_digest: string;
  /**
   * 本版判定时所用的判据版本（`rv-0001` 形态）。
   *
   * 规则会改。版本链上每一版都记着自己是在哪一版判据下产出的，
   * 内审调阅「当时按哪版规则判的」才有答案。
   */
  rule_set_version: string;
}

/**
 * 幂等键：`plan/{case_id}/{plan_version}`。
 *
 * 键口径的真源在 `domain/idempotency.ts`（那里还有格式校验与解析），
 * 版本链与状态机都从那里取，避免三处各拼一次字符串拼出三种形态。
 */
export function buildVersionIdempotencyKey(caseId: string, planVersion: number): string {
  return buildPlanIdempotencyKey(caseId, planVersion);
}

/**
 * 方案条目的内容指纹。
 *
 * 用**规范化 JSON**（键排序后序列化）而不是对象引用比较：
 * 同一份内容从库里读出来再提交一次，指纹必须一样，
 * 否则「重复提交不产生第二份」这条就形同虚设。
 *
 * 算法真源在 `domain/idempotency.ts`（幂等台账与版本链共用同一套指纹，
 * 两边对同一份内容算出来的值必须一模一样）。
 */
export function digestPlanEntries(entries: PlanEntry[]): string {
  return digestPlanSubmission(entries);
}

/** 版本链完整性校验结果。 */
export interface VersionChainIntegrity {
  /** 链上的版本数。 */
  total: number;
  /** 版本号是否从 1 起连续递增。 */
  contiguous: boolean;
  /** 版本号是否唯一（不重复）。 */
  unique: boolean;
  /** 当前版本指针（链上最大版本号）。 */
  current_version: number | null;
  /** 问题清单（逐条写清哪一版出了什么问题）。 */
  problems: string[];
}

/**
 * 版本链完整性校验：连续 + 唯一 + 撤销指向合法。
 *
 * 三件事一起查，因为它们是同一件事的三个面：
 * 链断了（「这一版是从哪一版改出来的」答不上来）、版本号重复（两份「第 2 版」）、
 * 撤销指向不存在的版本（撤销了空气）。
 */
export function assertVersionChainIntegrity(
  versions: readonly PlanVersionSummary[],
): VersionChainIntegrity {
  const problems: string[] = [];
  const sorted = [...versions].sort((a, b) => a.plan_version - b.plan_version);

  const seen = new Set<number>();
  for (const item of sorted) {
    if (seen.has(item.plan_version)) {
      problems.push(`版本号 ${item.plan_version} 重复出现：同一台次下版本号必须唯一`);
    }
    seen.add(item.plan_version);
  }

  let expected = 1;
  for (const item of sorted) {
    if (item.plan_version !== expected) {
      problems.push(
        `版本号不连续：第 ${expected} 版缺失，实际下一个是第 ${item.plan_version} 版（版本号必须从 1 起连续递增）`,
      );
      expected = item.plan_version + 1;
    } else {
      expected += 1;
    }
  }

  for (const item of sorted) {
    if (item.kind !== 'cancel') continue;
    const target = item.cancel_target_version;
    if (target === null) {
      problems.push(`第 ${item.plan_version} 版是撤销版，但未写明撤销的是哪一版`);
      continue;
    }
    if (!seen.has(target)) {
      problems.push(`第 ${item.plan_version} 版撤销的是第 ${target} 版，该版本不在版本链上`);
    }
    if (target >= item.plan_version) {
      problems.push(
        `第 ${item.plan_version} 版撤销第 ${target} 版：撤销必须以**更高版本**表达（撤销版号要大于被撤销版号）`,
      );
    }
  }

  return {
    total: sorted.length,
    contiguous: !problems.some((item) => item.includes('不连续')),
    unique: !problems.some((item) => item.includes('重复出现')),
    current_version: sorted.length > 0 ? (sorted[sorted.length - 1]?.plan_version ?? null) : null,
    problems,
  };
}

/** 链上的下一个版本号（空链从 1 起）。 */
export function nextPlanVersion(versions: readonly PlanVersionSummary[]): number {
  if (versions.length === 0) return 1;
  return Math.max(...versions.map((item) => item.plan_version)) + 1;
}

/** 撤销意图：提交更高版本、该版作废、被撤销的那一版。 */
export interface CancelIntent {
  case_id: string;
  /** 撤销版自身的版本号（必须更高）。 */
  plan_version: number;
  /** 被撤销的版本号。 */
  cancel_target_version: number;
  actor: string;
  note?: string;
}

/**
 * 撤销语义校验：撤销 = **提交更高版本**，不是删除旧版。
 *
 * 四条硬约束：
 * 1. 撤销版号必须**大于**被撤销版号（否则「撤销」本身成了历史回退）；
 * 2. 被撤销的版本必须在链上（撤销不存在的版本是空转）；
 * 3. 被撤销的版本必须是**当前版**（撤销一张老版本没有意义——
 *    真要撤的是「现在挂着的这一版」）；
 * 4. 撤销版**不带条目**（它是撤销标记，不是又一份方案）。
 */
export function assertCancelIntent(
  intent: CancelIntent,
  versions: readonly PlanVersionSummary[],
): { target: PlanVersionSummary; current: number } {
  const caseId = (intent.case_id ?? '').trim();
  if (caseId === '') {
    throw new PlanVersionError('PLAN_VERSION_CASE_ID_MISSING', '撤销方案必须带台次标识（case_id）');
  }
  if (!Number.isInteger(intent.plan_version) || intent.plan_version <= 0) {
    throw new PlanVersionError(
      'PLAN_VERSION_INVALID',
      `撤销版版本号必须是正整数，收到的是「${String(intent.plan_version)}」`,
      intent.plan_version,
    );
  }
  if (!Number.isInteger(intent.cancel_target_version) || intent.cancel_target_version <= 0) {
    throw new PlanVersionError(
      'PLAN_VERSION_INVALID',
      `被撤销的版本号必须是正整数，收到的是「${String(intent.cancel_target_version)}」`,
      intent.plan_version,
      intent.cancel_target_version,
    );
  }

  const target = versions.find((item) => item.plan_version === intent.cancel_target_version);
  if (!target) {
    throw new PlanVersionError(
      'PLAN_VERSION_CANCEL_TARGET_MISSING',
      `要撤销的第 ${intent.cancel_target_version} 版不在版本链上：撤销不存在的版本是空转`,
      intent.plan_version,
      intent.cancel_target_version,
    );
  }

  const current = nextPlanVersion(versions) - 1;
  if (target.plan_version !== current) {
    throw new PlanVersionError(
      'PLAN_VERSION_CANCEL_TARGET_NOT_CURRENT',
      `第 ${target.plan_version} 版不是当前版（当前是第 ${current} 版）：撤销只撤当前挂着的那一版；` +
        '撤销老版本请先把那一版重新提交为当前版',
      intent.plan_version,
      target.plan_version,
    );
  }

  if (intent.plan_version <= target.plan_version) {
    throw new PlanVersionError(
      'PLAN_VERSION_CANCEL_NOT_HIGHER',
      `撤销必须以更高版本表达：撤销版号 ${intent.plan_version} 必须大于被撤销的 ${target.plan_version}`,
      intent.plan_version,
      target.plan_version,
    );
  }

  return { target, current };
}

/** 一处字段变化。 */
export interface EntryFieldChange {
  /** 字段名（机器可判定）。 */
  field: string;
  /** 字段中文名（面向用户）。 */
  label: string;
  from: string;
  to: string;
}

/** 一条条目的差异。 */
export interface EntryDiffItem {
  /** 匹配键：`measurement_id::param_name`。 */
  key: string;
  measurement_id: string;
  param_name: string;
  tool_name: string;
  /** 变化字段逐项（新增 / 删除时为空数组）。 */
  fields: EntryFieldChange[];
  /** 一句话中文说明。 */
  summary: string;
}

/** 两版之间的差异结果。 */
export interface PlanEntryDiff {
  from_version: number;
  to_version: number;
  /** 新增条目（新版本才有）。 */
  added: EntryDiffItem[];
  /** 删除条目（旧版本才有、新版本已移除）。 */
  removed: EntryDiffItem[];
  /** 修改条目（同一测量同一参数，值或引用变了）。 */
  changed: EntryDiffItem[];
  /** 未变条目数。 */
  unchanged_count: number;
  /** 一句话中文小结。 */
  summary: string;
}

/**
 * 参与差异对比的字段。
 *
 * 数值字段走**浮点容差**（0.01，与几何算子 `geometry.ts` 的归一口径一致）：
 * 88 与 88.0000001 不算「改过了」——否则术者看到的差异列表全是噪声，
 * 真正该看的改动反而被淹掉。
 */
const DIFF_FIELDS: ReadonlyArray<{
  field: string;
  label: string;
  numeric?: boolean;
  read: (entry: PlanEntry) => string | number | null;
}> = [
  { field: 'value', label: '测值', numeric: true, read: (entry) => entry.value },
  { field: 'unit', label: '单位', read: (entry) => entry.unit },
  { field: 'tool_name', label: '测量工具', read: (entry) => entry.tool_name },
  {
    field: 'granularity',
    label: '证据粒度',
    read: (entry) => granularityLabel(entry.granularity),
  },
  { field: 'study_instance_uid', label: '检查 UID', read: (entry) => entry.study_instance_uid },
  { field: 'series_instance_uid', label: '序列 UID', read: (entry) => entry.series_instance_uid },
  { field: 'sop_instance_uid', label: '实例 UID', read: (entry) => entry.sop_instance_uid },
  { field: 'frame_number', label: '层号', numeric: true, read: (entry) => entry.frame_number },
  { field: 'revision', label: '测量版本', numeric: true, read: (entry) => entry.revision },
  { field: 'note', label: '备注', read: (entry) => entry.note },
  {
    field: 'geometry.length',
    label: '长度',
    numeric: true,
    read: (entry) => entry.geometry?.length ?? null,
  },
  {
    field: 'geometry.shortest_diameter',
    label: '短径',
    numeric: true,
    read: (entry) => entry.geometry?.shortest_diameter ?? null,
  },
  {
    field: 'geometry.longest_diameter',
    label: '长径',
    numeric: true,
    read: (entry) => entry.geometry?.longest_diameter ?? null,
  },
  {
    field: 'geometry.angle_deg',
    label: '夹角',
    numeric: true,
    read: (entry) => entry.geometry?.angle_deg ?? null,
  },
  {
    field: 'geometry.direction_deg',
    label: '方向角',
    numeric: true,
    read: (entry) => entry.geometry?.direction_deg ?? null,
  },
];

/** 数值比较容差（与几何算子的 0.01mm 归一口径一致）。 */
export const DIFF_NUMERIC_TOLERANCE = 0.01;

function displayValue(field: { numeric?: boolean }, value: string | number | null): string {
  if (value === null || value === undefined) return '（无）';
  if (typeof value === 'number') {
    return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(4)));
  }
  return value === '' ? '（无）' : value;
}

/** 条目匹配键：同一条测量（ROI 会长短径两条）按「测量 + 参数名」配对。 */
export function entryDiffKey(entry: PlanEntry): string {
  return `${entry.measurement_id}::${entry.param_name}`;
}

/**
 * 两版方案条目的差异对比。
 *
 * 匹配键是「测量标识 + 参数名」：同一次 ROI 测量拆出的长径 / 短径两条
 * 各自独立配对，不会因为同属一次测量就被并成一条。
 */
export function diffPlanEntries(
  fromVersion: number,
  toVersion: number,
  fromEntries: readonly PlanEntry[],
  toEntries: readonly PlanEntry[],
): PlanEntryDiff {
  const fromMap = new Map<string, PlanEntry>();
  for (const entry of fromEntries) fromMap.set(entryDiffKey(entry), entry);
  const toMap = new Map<string, PlanEntry>();
  for (const entry of toEntries) toMap.set(entryDiffKey(entry), entry);

  const added: EntryDiffItem[] = [];
  const removed: EntryDiffItem[] = [];
  const changed: EntryDiffItem[] = [];
  let unchangedCount = 0;

  for (const [key, entry] of toMap) {
    const previous = fromMap.get(key);
    if (!previous) {
      added.push({
        key,
        measurement_id: entry.measurement_id,
        param_name: entry.param_name,
        tool_name: entry.tool_name,
        fields: [],
        summary: `新增「${entry.param_name}」${displayValue({ numeric: true }, entry.value)}${entry.unit}`,
      });
      continue;
    }
    const fields: EntryFieldChange[] = [];
    for (const spec of DIFF_FIELDS) {
      const before = spec.read(previous);
      const after = spec.read(entry);
      const same = spec.numeric
        ? numericEqual(before, after)
        : String(before ?? '') === String(after ?? '');
      if (same) continue;
      fields.push({
        field: spec.field,
        label: spec.label,
        from: displayValue(spec, before),
        to: displayValue(spec, after),
      });
    }
    if (fields.length === 0) {
      unchangedCount += 1;
      continue;
    }
    changed.push({
      key,
      measurement_id: entry.measurement_id,
      param_name: entry.param_name,
      tool_name: entry.tool_name,
      fields,
      summary: `「${entry.param_name}」：${fields.map((item) => `${item.label} ${item.from} → ${item.to}`).join('；')}`,
    });
  }

  for (const [key, entry] of fromMap) {
    if (toMap.has(key)) continue;
    removed.push({
      key,
      measurement_id: entry.measurement_id,
      param_name: entry.param_name,
      tool_name: entry.tool_name,
      fields: [],
      summary: `删除「${entry.param_name}」${displayValue({ numeric: true }, entry.value)}${entry.unit}`,
    });
  }

  const summary = `第 ${fromVersion} 版 → 第 ${toVersion} 版：新增 ${added.length} 条、删除 ${removed.length} 条、修改 ${changed.length} 条、未变 ${unchangedCount} 条`;

  return {
    from_version: fromVersion,
    to_version: toVersion,
    added,
    removed,
    changed,
    unchanged_count: unchangedCount,
    summary,
  };
}

function numericEqual(a: string | number | null, b: string | number | null): boolean {
  const left = typeof a === 'number' ? a : Number(a);
  const right = typeof b === 'number' ? b : Number(b);
  if (Number.isNaN(left) && Number.isNaN(right)) return true;
  if (Number.isNaN(left) || Number.isNaN(right)) return false;
  if (!Number.isFinite(left) || !Number.isFinite(right)) return left === right;
  return Math.abs(left - right) <= DIFF_NUMERIC_TOLERANCE;
}
