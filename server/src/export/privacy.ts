/**
 * 导出产物的**可识别明细扫描**（R7 兜底）。
 *
 * 白名单（`export/whitelist.ts`）管的是「**列**里写哪些字段」，
 * 本模块管的是另一件事：「**内容**里有没有漏出患者的可识别明细」。
 *
 * 为什么两道闸都要有：
 *
 * 1. 白名单按**列名**管。CSV 表头里没有 `encounter_no`，但**单元格里**
 *    写了住院号，白名单看不出来——列名是对的，内容是错的。
 * 2. 值级扫描按**取值**管。方案卡抬头写「住院号：ZY20261124001」，
 *    抬头字段不在 CSV 白名单的管辖范围内，白名单也看不出来。
 *
 * 所以本模块做两件事：
 *
 * - **值级扫描**：拿本台次**已知的敏感取值**（住院号、患者姓名、患者标识、
 *   术者姓名）去产物全文里找；找到 = 漏出。
 * - **列级扫描**：复用 `export/measurements.ts` 的 `findForbiddenExportFields`
 *   （白名单的镜像检查），管 CSV 表头里多出来的敏感列名——**不另写一份敏感词表**，
 *   否则白名单改了这里不改，两处就漂了。
 *
 * 两条纪律：
 *
 * 1. **默认脱敏是缺省行为**：调用方不显式给出「已授权放行的字段」，
 *    一律按最严口径扫——发现任何敏感取值即判漏出。
 * 2. **漏出不静默**：命中项结构化返回（哪个字段、出现在哪个产物、哪一段上下文），
 *    由调用方决定拒绝导出还是提示继续；**不装作没看见**。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/utils/index.ts`
 * 的 `downloadCSVReport`）导出观察结果时是**固定列、无白名单、无脱敏开关**——
 * 它没把产物交给院内质控，所以不需要这两道闸。本模块在同一套 CSV 产出方式上
 * 补上兜底（见 spec.md §11「开源对照」）。
 */

import { findForbiddenExportFields } from './measurements.ts';

/** 一个敏感取值（字段中文名 + 取值）。 */
export interface IdentifiableValue {
  /** 字段中文名（写进命中项，让人一眼知道漏了什么）。 */
  label: string;
  /** 字段取值（空串 = 本台次没有这个取值，不扫）。 */
  value: string;
}

/** 一次漏出。 */
export interface IdentifiableLeak {
  /** 漏出的字段中文名。 */
  label: string;
  /** 漏出的判定口径：`value` = 内容里出现了取值；`column` = 表头里出现了列名。 */
  kind: 'value' | 'column';
  /** 命中的字段 key（列级扫描用白名单登记表里的 key）。 */
  field: string;
  /** 取值周围的上下文片段（便于定位，未命中时为空串）。 */
  context: string;
}

/** 上下文片段长度（前后各留这么多字，够定位又不至于把整份产物抄进报告）。 */
const CONTEXT_RADIUS = 24;

/**
 * 取一段上下文。
 *
 * 只给前后各 24 字——再多就把患者信息抄进报告了，那等于又漏一次。
 */
function contextAround(text: string, index: number): string {
  const start = Math.max(0, index - CONTEXT_RADIUS);
  const end = Math.min(text.length, index + CONTEXT_RADIUS);
  return text.slice(start, end);
}

/**
 * 值级扫描：产物全文里有没有出现敏感取值。
 *
 * 判定用**逐字包含**，不做模糊匹配——若另有 `ZY202611240010` 这种更长的串，
 * 那也该算漏出（它是同一串的前缀，内审看到的仍然是住院号）。
 *
 * `allowed` 是**本次已授权放行**的字段中文名：显式勾选并留审计之后，
 * 那一项出现在产物里是合规的，不算漏出。
 */
export function scanForIdentifiableLeak(
  text: string,
  values: readonly IdentifiableValue[],
  allowed: readonly string[] = [],
): IdentifiableLeak[] {
  const allowedSet = new Set(allowed);
  const leaks: IdentifiableLeak[] = [];
  for (const item of values) {
    const value = item.value ?? '';
    if (value.trim() === '') continue;
    if (allowedSet.has(item.label)) continue;
    const index = text.indexOf(value);
    if (index < 0) continue;
    leaks.push({
      label: item.label,
      kind: 'value',
      field: item.label,
      context: contextAround(text, index),
    });
  }
  return leaks;
}

/**
 * 列级扫描：CSV 表头里有没有多出来的敏感列名。
 *
 * 复用白名单的镜像检查（`findForbiddenExportFields`）。
 */
export function scanCsvForForbiddenColumns(
  csv: string,
  allowedIdentifiable: readonly string[] = [],
): IdentifiableLeak[] {
  const hits = findForbiddenExportFields(csv, allowedIdentifiable);
  return hits.map((field) => ({
    label: field,
    kind: 'column' as const,
    field,
    context: '',
  }));
}

/**
 * 一次扫完一份产物（文本）。
 *
 * 产物类型不同，敏感值出现的形态也不同（HTML 里是文本、CSV 里是单元格），
 * 但**判据是同一套**：取值出现即漏出。所以这里只提供统一入口，
 * 让调用方不必自己拼「值级 + 列级」两段。
 */
export function scanArtifactForLeaks(
  text: string,
  values: readonly IdentifiableValue[],
  options: { allowed?: readonly string[]; isCsv?: boolean } = {},
): IdentifiableLeak[] {
  const allowed = options.allowed ?? [];
  const leaks = scanForIdentifiableLeak(text, values, allowed);
  if (options.isCsv) {
    leaks.push(...scanCsvForForbiddenColumns(text, allowed));
  }
  return leaks;
}
