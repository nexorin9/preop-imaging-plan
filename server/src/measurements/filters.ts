/**
 * 测量筛选语义（spec.md §2.3 测量记录 → 方案面板按序列 / 检查 / 工具 / 台次收窄）。
 *
 * 源产品主路径位置：`github_ref/viewers/platform/core/src/utils/index.ts`
 * 第 53 行 `import * as MeasurementFilters from './measurementFilters';`、
 * 第 124 行 `MeasurementFilters` 进入 utils 聚合对象、第 179 行命名导出——
 * 源产品把测量筛选算子挂在 utils 聚合出口上，供测量面板把测量收窄到
 * 「当前这条序列 / 当前这次检查 / 当前这个工具」的子集。
 *
 * 本产品把同一套语义搬到服务端，作为**方案卡、CSV 导出（T20）、审计调阅（T26）
 * 三处共用的唯一筛选口径**：界面看到的条目、导出的条目、审计里的条目必须是同一批，
 * 否则「屏幕上有一条、导出里没有」这种对不上账的事会在术者核对时暴露出来。
 *
 * 边界语义（写死并逐条断言，不靠"约定俗成"）：
 * - `filterOr`（任一命中）：谓词为空 → **空结果**（没有谓词可命中）；
 * - `filterAnd`（全部命中）：谓词为空 → **全量**（空集恒真）；
 * - `filterNone`（一条都不命中）：谓词为空 → **全量**（没有任何谓词命中）；
 *   非空时 `filterNone` 恒为 `filterOr` 的补集。
 * - 空白筛选键（空串 / 纯空格）不匹配任何条目——宁可空结果，也不匹配到
 *   「没绑定序列」这类残缺条目上。
 *
 * 只读纪律：所有算子**不修改**入参数组与其中的对象，返回的都是新数组。
 */

import type { MeasurementRecord, ToolName } from '../domain/types.ts';
import { TOOL_NAMES } from './schema.ts';

/**
 * 筛选器接受的最小结构：测量记录本体 + 可选台次归属。
 *
 * `MeasurementRecord` 本身可直接传入（结构化兼容）；
 * store 的落库条目是「record 外再套一层 case_id / status」，用 `toFilterable` 拆平。
 */
export interface FilterableMeasurement {
  measurement_id: string;
  /** 台次归属；直接传测量记录时通常为空。 */
  case_id?: string | null;
  tool_name: ToolName;
  study_instance_uid?: string | null;
  reference_series_uid?: string | null;
  sop_instance_uid?: string | null;
  frame_number?: number | null;
  created_at: string;
  revision?: number | null;
}

/** 谓词：给定一条测量，返回是否命中。 */
export type MeasurementPredicate = (measurement: FilterableMeasurement) => boolean;

/** 去空格；非字符串按空串处理。 */
function trimmed(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 只接受真正的谓词，避免调用方误传 undefined 造成运行期报错。 */
function validPredicates(predicates: readonly MeasurementPredicate[]): MeasurementPredicate[] {
  return (predicates ?? []).filter((p): p is MeasurementPredicate => typeof p === 'function');
}

/**
 * 谓词工厂：按序列 UID 命中。
 *
 * 只认 `reference_series_uid`（测量记录自带的序列引用）。
 * 实例级与序列级条目都带这个字段；缺序列引用的残缺条目**不匹配**任何序列。
 */
export function bySeriesUID(seriesUid: string): MeasurementPredicate {
  const uid = trimmed(seriesUid);
  if (uid === '') {
    return () => false;
  }
  return (m) => trimmed(m.reference_series_uid) === uid;
}

/** 谓词工厂：按检查（study）UID 命中。 */
export function byStudyUID(studyUid: string): MeasurementPredicate {
  const uid = trimmed(studyUid);
  if (uid === '') {
    return () => false;
  }
  return (m) => trimmed(m.study_instance_uid) === uid;
}

/** 谓词工厂：按测量工具命中（length / bidirectional / arrow / elliptical_roi）。 */
export function byTool(tool: ToolName): MeasurementPredicate {
  if (!(TOOL_NAMES as readonly string[]).includes(tool)) {
    return () => false;
  }
  return (m) => m.tool_name === tool;
}

/** 谓词工厂：按台次命中。 */
export function byCase(caseId: string): MeasurementPredicate {
  const id = trimmed(caseId);
  if (id === '') {
    return () => false;
  }
  return (m) => trimmed(m.case_id) === id;
}

/** 谓词组合：任一命中（∃）。谓词为空 → 恒不命中。 */
export function orOf(...predicates: MeasurementPredicate[]): MeasurementPredicate {
  const list = validPredicates(predicates);
  return (m) => list.some((p) => p(m));
}

/** 谓词组合：全部命中（∀）。谓词为空 → 恒命中。 */
export function andOf(...predicates: MeasurementPredicate[]): MeasurementPredicate {
  const list = validPredicates(predicates);
  return (m) => list.every((p) => p(m));
}

/** 谓词组合：一条都不命中（¬∃）。谓词为空 → 恒命中。 */
export function noneOf(...predicates: MeasurementPredicate[]): MeasurementPredicate {
  const list = validPredicates(predicates);
  return (m) => !list.some((p) => p(m));
}

/**
 * 排序键：层号 → 创建时间 → 测量标识。
 *
 * - 缺层号的条目排在最后（序列级证据粒度比实例级粗，放后面）；
 * - 层号相同按创建时间升序；
 * - 创建时间再相同按 measurement_id 字典序，保证**同一批筛选结果顺序稳定**，
 *   与入参顺序无关（界面、导出、审计三处看到的顺序必须一致）。
 */
function frameKey(m: FilterableMeasurement): number {
  const frame = m.frame_number;
  return typeof frame === 'number' && Number.isFinite(frame) ? frame : Number.POSITIVE_INFINITY;
}

function timeKey(m: FilterableMeasurement): number {
  const parsed = Date.parse(m.created_at);
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

/** 确定性排序：返回新数组，不改动入参。 */
export function sortMeasurements<T extends FilterableMeasurement>(measurements: readonly T[]): T[] {
  return [...measurements].sort((a, b) => {
    const fa = frameKey(a);
    const fb = frameKey(b);
    if (fa !== fb) {
      return fa < fb ? -1 : 1;
    }
    const ta = timeKey(a);
    const tb = timeKey(b);
    if (ta !== tb) {
      return ta < tb ? -1 : 1;
    }
    if (a.measurement_id === b.measurement_id) {
      return 0;
    }
    return a.measurement_id < b.measurement_id ? -1 : 1;
  });
}

/** 内部统一出口：筛选 → 排序。 */
function applyFilter<T extends FilterableMeasurement>(
  measurements: readonly T[],
  predicate: MeasurementPredicate,
): T[] {
  return sortMeasurements(measurements.filter((m) => predicate(m)));
}

/** 按序列 UID 筛选（源产品 `filterMeasurementsBySeriesUID` 语义）。 */
export function filterMeasurementsBySeriesUID<T extends FilterableMeasurement>(
  measurements: readonly T[],
  seriesUid: string,
): T[] {
  return applyFilter(measurements, bySeriesUID(seriesUid));
}

/** 按检查（study）UID 筛选（源产品 `filterByStudyUID` 语义）。 */
export function filterByStudyUID<T extends FilterableMeasurement>(
  measurements: readonly T[],
  studyUid: string,
): T[] {
  return applyFilter(measurements, byStudyUID(studyUid));
}

/** 按测量工具筛选（源产品 `filterTool` 语义）。 */
export function filterTool<T extends FilterableMeasurement>(
  measurements: readonly T[],
  tool: ToolName,
): T[] {
  return applyFilter(measurements, byTool(tool));
}

/** 按台次筛选：取该台次的全部条目（方案卡、导出、审计共用）。 */
export function filterByCase<T extends FilterableMeasurement>(
  measurements: readonly T[],
  caseId: string,
): T[] {
  return applyFilter(measurements, byCase(caseId));
}

/** 组合筛选：任一谓词命中（源产品 `filterOr` 语义）。谓词为空 → 空结果。 */
export function filterOr<T extends FilterableMeasurement>(
  measurements: readonly T[],
  predicates: readonly MeasurementPredicate[],
): T[] {
  return applyFilter(measurements, orOf(...predicates));
}

/** 组合筛选：全部谓词命中。谓词为空 → 全量。 */
export function filterAnd<T extends FilterableMeasurement>(
  measurements: readonly T[],
  predicates: readonly MeasurementPredicate[],
): T[] {
  return applyFilter(measurements, andOf(...predicates));
}

/** 组合筛选：一条谓词都不命中（源产品 `filterNone` 语义）。谓词为空 → 全量。 */
export function filterNone<T extends FilterableMeasurement>(
  measurements: readonly T[],
  predicates: readonly MeasurementPredicate[],
): T[] {
  return applyFilter(measurements, noneOf(...predicates));
}

/** 把一条测量记录摊平成筛选视图；可带上台次归属。 */
export function toFilterable(record: MeasurementRecord, caseId?: string): FilterableMeasurement {
  return {
    measurement_id: record.measurement_id,
    case_id: caseId ?? null,
    tool_name: record.tool_name,
    study_instance_uid: record.study_instance_uid ?? null,
    reference_series_uid: record.reference_series_uid ?? null,
    sop_instance_uid: record.sop_instance_uid ?? null,
    frame_number: record.frame_number ?? null,
    created_at: record.created_at,
    revision: record.revision ?? null,
  };
}

/** 把 store 落库条目（record 外套 case_id / status）摊平成筛选视图。 */
export function storedToFilterable(stored: {
  case_id: string;
  record: MeasurementRecord;
}): FilterableMeasurement {
  return toFilterable(stored.record, stored.case_id);
}

/** 批量摊平。 */
export function toFilterableList(
  records: readonly MeasurementRecord[],
  caseId?: string,
): FilterableMeasurement[] {
  return records.map((r) => toFilterable(r, caseId));
}
