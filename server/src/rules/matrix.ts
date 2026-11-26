/**
 * 规则矩阵（spec.md §5.4「判据版本追踪与规则矩阵」）。
 *
 * 一句话职责：**把「有哪些规则、各自按哪条条款判、判了多少次、错过多少回」摊成一张表，
 * 让质控一眼核对，而不是去翻代码。**
 *
 * 矩阵的九列（与 spec.md §5.4 一一对应）：
 *
 * | 列 | 口径 |
 * |---|---|
 * | `rule_id` | 规则号 |
 * | `basis_file` | 依据文件（工程不变量写明「无官方文件」） |
 * | `basis_doc_number` | 文号 |
 * | `basis_clause` | 条款（一条规则引多条时用「、」并列） |
 * | `operator` | 判定算子 |
 * | `decidability` | 可判定性 |
 * | `hit_count` | 命中数（本轮金标准对拍里该规则被触发的次数） |
 * | `false_positive_count` | 误判数（该规则被归因的实测误判条数） |
 * | `status` | 生效状态（生效 / 生效（工程不变量）/ 判据未落地） |
 *
 * 三条纪律：
 *
 * 1. **无孤儿行**：矩阵里的每一行都必须在 `rules/basis.ts` 的登记表里找得到定义。
 *    找得到的规则才允许进矩阵；发现孤儿行直接报错，不静默跳过——
 *    静默跳过等于把「规则表上写着、代码里没有」这件事藏起来。
 * 2. **命中数与误判数只认实测**：取自本轮金标准对拍（`npm run eval:gold`），
 *    **压力集不计入**（tests/gold/README.md §7）。误判数为 0 时如实写 0，
 *    并在报告里说明「本轮实测误判 0 条」——不拿受控回归探针的翻转数冒充误判。
 * 3. **矩阵是快照不是流水**：矩阵描述的是「当前这一版判据长什么样」，
 *    某一历史版本的矩阵由 `rules/version.ts` 的快照还原。
 */

import { RULE_BASIS, ruleBasis } from './basis.ts';
import type { RuleBasis } from '../domain/types.ts';
import { RuleSetRegistryError, ruleStatus } from './version.ts';
import { locateRuleSource } from './sources.ts';

/** 规则矩阵的列序（CSV 与 JSON 共用同一口径）。 */
export const RULE_MATRIX_CSV_COLUMNS = [
  'rule_id',
  'basis_file',
  'basis_doc_number',
  'basis_clause',
  'operator',
  'decidability',
  'hit_count',
  'false_positive_count',
  'status',
] as const;

/** 规则矩阵的一行。 */
export interface RuleMatrixRow {
  rule_id: string;
  basis_file: string;
  basis_doc_number: string;
  basis_clause: string;
  operator: string;
  decidability: string;
  hit_count: number;
  false_positive_count: number;
  status: string;
}

/** 规则矩阵的构造选项。 */
export interface RuleMatrixOptions {
  /** 规则登记表（默认 `RULE_BASIS`）。 */
  rules?: Record<string, RuleBasis>;
  /** 只出这些规则号；缺省出全部。 */
  rule_ids?: string[];
  /** 各规则命中数（键为规则号）。 */
  hit_counts?: Record<string, number>;
  /** 各规则误判数（键为规则号）。 */
  false_positive_counts?: Record<string, number>;
}

/** 工程不变量的依据文件列写法。 */
const EMPIRICAL_FILE = '（工程不变量 · 无官方文件）';
/** 工程不变量的文号列写法。 */
const EMPIRICAL_DOC_NUMBER = '（无官方文号 · 经验推断）';

/**
 * 构造规则矩阵。
 *
 * 传入的规则号在登记表里找不到定义时**直接报错**（`RULE_SET_ORPHAN_RULE`），
 * 不静默跳过——孤儿行说明规则表与代码已经对不上，这种表拿给质控看是误导。
 */
export function buildRuleMatrix(options: RuleMatrixOptions = {}): RuleMatrixRow[] {
  const rules = options.rules ?? RULE_BASIS;
  const ids = options.rule_ids ?? Object.keys(rules).sort();
  const hitCounts = options.hit_counts ?? {};
  const falsePositiveCounts = options.false_positive_counts ?? {};

  return ids.map((ruleId) => {
    const rule = rules[ruleId];
    if (!rule) {
      throw new RuleSetRegistryError(
        'RULE_SET_ORPHAN_RULE',
        `规则 ${ruleId} 在依据登记表（rules/basis.ts）里没有定义：矩阵不允许出现孤儿行`,
      );
    }
    const officialFiles = [...new Set(rule.basis.map((item) => item.basis_file).filter((item) => item !== ''))];
    const officialNumbers = [
      ...new Set(rule.basis.map((item) => item.basis_doc_number).filter((item) => item !== '')),
    ];
    return {
      rule_id: rule.rule_id,
      basis_file: officialFiles.length > 0 ? officialFiles.join(' | ') : EMPIRICAL_FILE,
      basis_doc_number:
        officialNumbers.length > 0 ? officialNumbers.join(' | ') : EMPIRICAL_DOC_NUMBER,
      basis_clause: rule.basis.map((item) => item.basis_clause).join('、'),
      operator: rule.operator,
      decidability: rule.decidability,
      hit_count: hitCounts[rule.rule_id] ?? 0,
      false_positive_count: falsePositiveCounts[rule.rule_id] ?? 0,
      status: ruleStatus(rule.rule_id, rule.empirical),
    };
  });
}

/**
 * 断言矩阵里没有孤儿行：每一行都能在依据登记表（`rules/basis.ts`）里找到定义。
 *
 * 发现孤儿行直接抛错——「规则表上写着、登记表里查不到」这种行留在矩阵里，
 * 质控拿去看会以为这条规则是有依据的。
 */
export function assertNoOrphanRows(
  rows: RuleMatrixRow[],
  rules: Record<string, RuleBasis> = RULE_BASIS,
): { checked: number; orphans: string[] } {
  const orphans = rows.map((row) => row.rule_id).filter((ruleId) => !(ruleId in rules));
  if (orphans.length > 0) {
    throw new RuleSetRegistryError(
      'RULE_SET_ORPHAN_RULE',
      `规则矩阵里有孤儿行：${orphans.join('、')}——这些规则号在依据登记表里找不到定义`,
    );
  }
  // 逐行过一遍登记表出口：规则号写错要当场炸（`ruleBasis` 对未知规则号抛错）。
  for (const row of rows) ruleBasis(row.rule_id);
  return { checked: rows.length, orphans };
}

/** 某条规则的判据代码位置（矩阵报告里附一列，便于「改哪一行」）。 */
export function ruleCriterionLocation(ruleId: string): string {
  const source = locateRuleSource(ruleId);
  if (!source) return '（未登记判据位置）';
  if (source.line === 0) return `${source.file}::${source.symbol}（文件里找不到该符号）`;
  return `${source.file}:${source.symbol}（第 ${source.line} 行）`;
}

function csvField(value: unknown): string {
  const text = value === undefined || value === null ? '' : String(value);
  if (/[",\n\r]/.test(text) || text !== text.trim()) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/** 规则矩阵 → CSV 文本。 */
export function toRuleMatrixCsv(rows: RuleMatrixRow[]): string {
  const lines = [RULE_MATRIX_CSV_COLUMNS.join(',')];
  for (const row of rows) {
    lines.push(
      RULE_MATRIX_CSV_COLUMNS.map((column) => csvField(row[column])).join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}
