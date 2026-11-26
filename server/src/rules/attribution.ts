/**
 * 误判归因（spec.md §5.3「误判归因与规则修正闭环」）。
 *
 * 一句话职责：**把「判错了」变成「哪条规则错、错在哪类样本、怎么改」。**
 *
 * 跑出混淆矩阵只是中间态。三个数只能告诉你「现在好不好」，
 * 真正决定下一轮改哪一行的，是**归因**：
 *
 * - 一条误判可能同时牵涉两条规则（一条该触发没触发、一条不该触发却触发了），
 *   所以归因**不是互斥划分**——一条误判可以给多条规则各记 1 分，
 *   规则贡献数之和可能大于误判总数。这一点在报告里写明，不拿它冒充「占比」。
 * - 每条误判还要归到一个**类型**（应判过却拒判 / 应拒判却放过 / 依据指针错误 /
 *   判据方向错），因为四类的修法不一样：前两类改判据，第三类改分流，第四类看是哪条规则。
 *
 * **零误判怎么写**：本轮金标准 68 例逐条一致，误判 0 条。这时报告必须写
 * 「本轮无归因对象」并给出下轮可比的基线数字，**不能**写成
 * 「没有规则贡献误判」——那是**没有结论**，不是「结论是没有问题」。
 * 归因对象为空时，报告里另有一段「受控回归探针」给出各规则一旦漂移会翻转多少条，
 * 用真实引擎输出回答「哪条规则最经不起改」。
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { HARD_REJECT_RULE_IDS } from './basis.ts';
import type { CaseEvaluation, GoldCaseFixture, GoldMatrix, GoldVerdict } from './evaluate.ts';

/* ------------------------------------------------------------------ *
 * 误判类型
 * ------------------------------------------------------------------ */

/** 误判类型（四类）。 */
export const MISMATCH_KINDS = [
  'should_pass_but_rejected',
  'should_reject_but_passed',
  'basis_pointer_wrong',
  'criterion_direction_wrong',
] as const;

export type MismatchKind = (typeof MISMATCH_KINDS)[number];

/** 误判类型的中文标签（报告与界面共用）。 */
export const MISMATCH_KIND_LABELS: Record<MismatchKind, string> = {
  should_pass_but_rejected: '应判过却拒判',
  should_reject_but_passed: '应拒判却放过',
  basis_pointer_wrong: '依据指针错误',
  criterion_direction_wrong: '判据方向错',
};

/** 每类误判的判定口径（写进报告，读者不用猜）。 */
export const MISMATCH_KIND_CRITERIA: Record<MismatchKind, string> = {
  should_pass_but_rejected:
    '人工标注期望 pass，判定内核输出 reject / degrade / warn——本该放行的方案被拦下或被提示',
  should_reject_but_passed:
    '人工标注期望 reject / degrade / warn，判定内核输出 pass——本该拦下的方案（或该给的提示）被放过',
  basis_pointer_wrong:
    '判定档与人工标注一致，但依据指针（文件 + 文号 + 条款）没落在人工标注的那一条上',
  criterion_direction_wrong:
    '判定档档位互相错配（reject 与 degrade 对调），或命中的规则号集合与人工标注不一致',
};

/* ------------------------------------------------------------------ *
 * 修正建议类别
 * ------------------------------------------------------------------ */

/** 修正建议类别。 */
export const FIX_HINTS = ['adjust_criterion', 'adjust_routing', 'add_negative_samples'] as const;

export type FixHint = (typeof FIX_HINTS)[number];

/** 修正建议类别的中文标签。 */
export const FIX_HINT_LABELS: Record<FixHint, string> = {
  adjust_criterion: '改判据',
  adjust_routing: '改分流',
  add_negative_samples: '补负样本',
};

/** 误判类型 → 首要修正方向。 */
export const KIND_TO_FIX_HINT: Record<MismatchKind, FixHint> = {
  should_pass_but_rejected: 'adjust_criterion',
  should_reject_but_passed: 'add_negative_samples',
  basis_pointer_wrong: 'adjust_routing',
  criterion_direction_wrong: 'adjust_criterion',
};

/* ------------------------------------------------------------------ *
 * 规则判据位置登记（回答「改哪一行判据」）
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * 规则判据位置登记（回答「改哪一行判据」）
 *
 * 这张表已经下沉到 `rules/sources.ts`——判据版本指纹（`rules/version.ts`）
 * 与规则矩阵（`rules/matrix.ts`）都要用它，三处共用一份，
 * 免得「归因报告说改 A 文件、判据版本说改 B 文件」。
 * 这里原样转出，历史调用方不用改。
 * ------------------------------------------------------------------ */

export {
  RULE_SOURCE_REGISTRY,
  criterionSourceFiles,
  locateRuleSource,
  projectRoot,
} from './sources.ts';
export type { RuleSourceRef } from './sources.ts';

import { RULE_SOURCE_REGISTRY, locateRuleSource, projectRoot } from './sources.ts';


/** 规则判据代码的指纹（用来证明归因脚本没改过判据代码）。 */
export function ruleCodeDigest(): Record<string, string> {
  const files = [
    'server/src/rules/engine.ts',
    'server/src/rules/hints.ts',
    'server/src/rules/basis.ts',
    'server/src/rules/evaluate.ts',
    'server/src/rules/attribution.ts',
    'server/src/rules/probes.ts',
    'server/src/domain/binding.ts',
    'server/src/domain/ruleBasis.ts',
  ];
  const digest: Record<string, string> = {};
  for (const file of files) {
    const path = join(projectRoot(), file);
    if (!existsSync(path)) continue;
    digest[file] = createHash('sha256').update(readFileSync(path)).digest('hex');
  }
  return digest;
}

/* ------------------------------------------------------------------ *
 * 单条误判的归因
 * ------------------------------------------------------------------ */

/** 一条误判（或口径分歧）的归因结果。 */
export interface MismatchAttribution {
  case_id: string;
  scenario: string;
  /** 归因来源：`nominal` = 名义基线实测；其余为受控回归探针 id。 */
  probe: string;
  /** 主类型。 */
  kind: MismatchKind;
  /** 并存的次类型。 */
  secondary_kinds: MismatchKind[];
  expected_verdict: GoldVerdict;
  verdict: GoldVerdict;
  expected_rules: string[];
  /** 实际命中的规则号（含降级 / 提示类）。 */
  fired_rules: string[];
  /** 期望命中却没命中的规则号。 */
  missing_rules: string[];
  /** 命中了但人工标注未预期的硬拒判规则号。 */
  spurious_rules: string[];
  expected_warnings: string[];
  matched_warnings: string[];
  expected_basis: string;
  produced_basis: string[];
  /** 归因到的规则号（这条误判算在谁头上）。 */
  attributed_rules: string[];
  /** 归因理由（写清凭什么算到这条规则头上）。 */
  attribution_reason: string;
  /** 首要修正方向。 */
  fix_hint: FixHint;
  detail: string;
}

/**
 * 归因一条样例。
 *
 * 判定顺序（先重后轻）：
 * 1. 判定档不同 → 应判过却拒判 / 应拒判却放过；
 * 2. 判定档相同但依据指针不同 → 依据指针错误；
 * 3. 判定档相同但规则集合不同 → 判据方向错。
 *
 * 依据比对口径与 `evaluateGoldSet` 的 `basis_compared` 保持一致：**只比负例**。
 * 正例（期望 pass）的依据指针另作「口径缺口」登记（见 `findBasisCaliberGap`），
 * 不混进误判计数——否则一条口径没定的差异会伪装成 30 条误判。
 */
export function attributeMismatch(
  evaluation: CaseEvaluation,
  fixture: GoldCaseFixture | undefined,
  probe = 'nominal',
): MismatchAttribution | null {
  const expectedVerdict = evaluation.expected_verdict;
  const verdict = evaluation.verdict;
  const expectedRules = evaluation.expected_rules ?? [];
  const firedRules = [
    ...new Set(
      evaluation.signals
        .map((item) => item.rule_id)
        .filter((item): item is string => typeof item === 'string' && item !== ''),
    ),
  ].sort();
  const missingRules = expectedRules.filter((rule) => !firedRules.includes(rule));
  const spuriousRules = firedRules.filter(
    (rule) =>
      (HARD_REJECT_RULE_IDS as readonly string[]).includes(rule) && !expectedRules.includes(rule),
  );
  const producedBasis = evaluation.basis.map((item) => item.pointer);
  const expectedBasis = fixture?.expected_basis ?? '';

  const kinds: MismatchKind[] = [];
  let reason = '';

  const hardFired = firedRules.filter((rule) =>
    (HARD_REJECT_RULE_IDS as readonly string[]).includes(rule),
  );
  const ruleSetDiffers =
    missingRules.length > 0 || spuriousRules.length > 0 || !sameSet(expectedRules, hardFired);

  if (expectedVerdict === 'pass' && verdict !== 'pass') {
    kinds.push('should_pass_but_rejected');
    reason =
      `人工标注期望 pass，判定内核判 ${verdict}：` +
      `命中规则 ${firedRules.join('、') || '（无）'}——判据把本该放行的方案拦下或提示了`;
  } else if (expectedVerdict !== 'pass' && verdict === 'pass') {
    kinds.push('should_reject_but_passed');
    reason =
      `人工标注期望 ${expectedVerdict}，判定内核判 pass：` +
      `期望命中的规则 ${expectedRules.join('、') || '（无）'} 没有触发——判据在该触发时没触发`;
  } else if (ruleSetDiffers) {
    kinds.push('criterion_direction_wrong');
    reason =
      `规则集合与人工标注不一致：期望 ${expectedRules.join('、') || '（无）'}，实判 ${hardFired.join('、') || '（无）'}` +
      (missingRules.length > 0 ? `；该触发未触发：${missingRules.join('、')}` : '') +
      (spuriousRules.length > 0 ? `；不该触发却触发：${spuriousRules.join('、')}` : '');
  } else if (
    expectedVerdict !== 'pass' &&
    expectedBasis !== '' &&
    !producedBasis.includes(expectedBasis)
  ) {
    kinds.push('basis_pointer_wrong');
    reason =
      `判定档一致（${verdict}），但依据指针没落在人工标注的那一条：` +
      `期望「${expectedBasis}」，产出「${producedBasis.join(' | ') || '（无）'}」`;
  } else if (expectedVerdict !== verdict) {
    kinds.push('criterion_direction_wrong');
    reason =
      `判定档档位错配：人工标注 ${expectedVerdict}，判定内核 ${verdict}（规则集合相同，档位分流错）`;
  }

  if (kinds.length === 0) return null;

  const kind = kinds[0];
  const attributed = attributeRules(kind, {
    firedRules,
    missingRules,
    spuriousRules,
    evaluation,
    expectedVerdict,
  });

  return {
    case_id: evaluation.case_id,
    scenario: evaluation.scenario,
    probe,
    kind,
    secondary_kinds: kinds.slice(1),
    expected_verdict: expectedVerdict,
    verdict,
    expected_rules: expectedRules,
    fired_rules: firedRules,
    missing_rules: missingRules,
    spurious_rules: spuriousRules,
    expected_warnings: evaluation.expected_warnings ?? [],
    matched_warnings: evaluation.matched_warnings ?? [],
    expected_basis: expectedBasis,
    produced_basis: producedBasis,
    attributed_rules: attributed.rules,
    attribution_reason: reason,
    fix_hint: KIND_TO_FIX_HINT[kind],
    detail: evaluation.detail,
  };
}

/** 两个字符串集合是否相等（忽略顺序）。 */
function sameSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((item, index) => item === b[index]);
}

/** 决定一条误判算在哪些规则头上。 */
function attributeRules(
  kind: MismatchKind,
  context: {
    firedRules: string[];
    missingRules: string[];
    spuriousRules: string[];
    evaluation: CaseEvaluation;
    expectedVerdict: GoldVerdict;
  },
): { rules: string[] } {
  const rules = new Set<string>();
  if (kind === 'should_pass_but_rejected') {
    // 正例被拦：责任在**触发了不该触发的规则**上；没有硬拒判规则触发时，
    // 责任落在降级 / 提示类信号上（单位口径、归档不可达、模板不匹配……）。
    for (const rule of context.firedRules) rules.add(rule);
    if (rules.size === 0) {
      for (const signal of context.evaluation.signals) {
        if (signal.rule_id) rules.add(signal.rule_id);
      }
    }
  } else if (kind === 'should_reject_but_passed') {
    // 负例被放：责任在**该触发却没触发的规则**上；标注没写规则号时，
    // 责任落在唯一那条把结论翻成 pass 的信号上。
    for (const rule of context.missingRules) rules.add(rule);
    if (rules.size === 0) {
      const codes = context.evaluation.signals.map((item) => item.code).filter((item) => item !== '');
      if (codes.length > 0) rules.add(`信号码 ${codes.join('/')}`);
    }
  } else if (kind === 'basis_pointer_wrong') {
    const primary = context.evaluation.signals[0];
    if (primary?.rule_id) rules.add(primary.rule_id);
  } else {
    for (const rule of context.missingRules) rules.add(rule);
    for (const rule of context.spuriousRules) rules.add(rule);
  }
  return { rules: [...rules].sort() };
}

/* ------------------------------------------------------------------ *
 * 规则级归因汇总
 * ------------------------------------------------------------------ */

/** 一条规则的误判贡献。 */
export interface RuleAttribution {
  rule_id: string;
  /** 这条规则被归因的误判条数。 */
  mismatch_count: number;
  /** 占全部误判的比例（注意：归因不是互斥划分，和可能 > 1）。 */
  share_of_mismatches: number;
  /** 四类误判各自的条数。 */
  kind_counts: Record<MismatchKind, number>;
  /** 主要错误类型（条数最多的那类）。 */
  main_kind: MismatchKind | null;
  /** 样例 case_id（最多 5 条）。 */
  sample_case_ids: string[];
  /** 其中来自**名义基线实测**的条数（其余来自受控回归探针）。 */
  nominal_count: number;
  /** 其中来自**受控回归探针**的条数。 */
  probe_count: number;
  /** 首要修正方向。 */
  fix_hint: FixHint;
  /** 最小修正方案（改哪一行判据 / 补哪类负样本）。 */
  minimal_fix: string;
  /** 判据代码位置（文件 + 函数 + 行号）。 */
  source: { file: string; symbol: string; line: number } | null;
  /** 规则口径说明。 */
  rule_note: string;
}

/** 归因报告（整体）。 */
export interface AttributionReport {
  /** 名义基线的三个数（当前判据的真实水平）。 */
  baseline: {
    precision: number;
    recall: number;
    rejection_rate: number;
    total: number;
    matched_count: number;
  };
  /** 实测误判条数（名义基线）。 */
  nominal_mismatch_count: number;
  /** 名义基线下是否有归因对象。 */
  has_attribution_target: boolean;
  /** 逐条误判归因（名义基线 + 受控回归探针）。 */
  mismatches: MismatchAttribution[];
  /** 四类误判计数（全部来源合并）。 */
  kind_distribution: Record<MismatchKind, number>;
  /** 规则级归因（按误判贡献降序）。 */
  per_rule: RuleAttribution[];
  /** 口径缺口（不进误判计数，单列登记）。 */
  caliber_gaps: CaliberGap[];
  /** 判据代码指纹（归因前后一致即证明脚本没改判据）。 */
  rule_code_digest: Record<string, string>;
}

/** 口径缺口：不是误判，但会让某一类误判永远测不出来。 */
export interface CaliberGap {
  gap_id: string;
  title: string;
  detail: string;
  affected_cases: number;
  /** 待裁定项编号（与 `tests/gold/review-log.md` 的裁定编号同族）。 */
  adjudication_ref: string;
}

/**
 * 找出「pass 档依据指针」的口径缺口。
 *
 * 金标准的正例也记了 `expected_basis`（例如「病历管理制度第 4 条」），
 * 但判定内核对 pass 档**不产出任何依据指针**（pass 档零信号）。
 * 现有统计口径 `basis_compared` 只比负例，这段差异因此没有被任何指标测到——
 * 「依据指针错误」这一类误判在当前口径下永远测不出来。
 *
 * 本函数只**登记**这个缺口，不改口径：改口径等于改判分，得走裁定流程。
 */
export function findBasisCaliberGap(
  evaluations: CaseEvaluation[],
  fixtures: GoldCaseFixture[],
): CaliberGap[] {
  const gaps: CaliberGap[] = [];
  const positiveWithBasis = fixtures.filter(
    (item) => item.expected_verdict === 'pass' && (item.expected_basis ?? '').trim() !== '',
  );
  const producedWithoutBasis = evaluations.filter(
    (item) => item.expected_verdict === 'pass' && item.basis.length === 0,
  );
  if (positiveWithBasis.length > 0 && producedWithoutBasis.length > 0) {
    gaps.push({
      gap_id: 'D-04',
      title: 'pass 档依据指针不参与比对',
      detail:
        `金标准里 ${positiveWithBasis.length} 条正例记了依据指针，` +
        `但判定内核对 pass 档零信号、不产出依据指针（${producedWithoutBasis.length} 条受影响）；` +
        '现有统计口径 basis_compared 只比负例，这段差异没有被任何指标测到，' +
        '「依据指针错误」这一类误判在当前口径下测不出来。' +
        '修正方案二选一：(a) 在 rules/evaluate.ts 的 finalize() 里为 pass 档补一条依据指针；' +
        '(b) 在 tests/gold/README.md §7 明确「pass 档依据不参与比对」，' +
        '并把正例的 expected_basis 降级为背景依据字段。本轮不自行改口径（改口径等于改判分，须走裁定流程）。',
      affected_cases: producedWithoutBasis.length,
      adjudication_ref: 'D-04（待裁定）',
    });
  }
  return gaps;
}

/* ------------------------------------------------------------------ *
 * 汇总
 * ------------------------------------------------------------------ */

/** 把一批归因结果汇总成规则级归因表。 */
export function summarizeByRule(
  mismatches: MismatchAttribution[],
  totalMismatches: number,
): RuleAttribution[] {
  const byRule = new Map<string, MismatchAttribution[]>();
  for (const item of mismatches) {
    for (const rule of item.attributed_rules) {
      const bucket = byRule.get(rule);
      if (bucket) bucket.push(item);
      else byRule.set(rule, [item]);
    }
  }

  const result: RuleAttribution[] = [];
  for (const [ruleId, items] of byRule) {
    const kindCounts: Record<MismatchKind, number> = {
      should_pass_but_rejected: 0,
      should_reject_but_passed: 0,
      basis_pointer_wrong: 0,
      criterion_direction_wrong: 0,
    };
    for (const item of items) {
      kindCounts[item.kind] += 1;
      for (const secondary of item.secondary_kinds) kindCounts[secondary] += 1;
    }
    let mainKind: MismatchKind | null = null;
    let mainCount = -1;
    for (const kind of MISMATCH_KINDS) {
      if (kindCounts[kind] > mainCount) {
        mainCount = kindCounts[kind];
        mainKind = kind;
      }
    }
    const source = locateRuleSource(ruleId);
    result.push({
      rule_id: ruleId,
      mismatch_count: items.length,
      share_of_mismatches: totalMismatches === 0 ? 0 : items.length / totalMismatches,
      kind_counts: kindCounts,
      main_kind: mainKind,
      sample_case_ids: [...new Set(items.map((item) => item.case_id))].slice(0, 5),
      nominal_count: items.filter((item) => item.probe === 'nominal').length,
      probe_count: items.filter((item) => item.probe !== 'nominal').length,
      fix_hint: KIND_TO_FIX_HINT[mainKind ?? 'criterion_direction_wrong'],
      minimal_fix: buildMinimalFix(ruleId, mainKind, kindCounts, items, source),
      source,
      rule_note: RULE_SOURCE_REGISTRY[ruleId]?.what ?? '（该规则号未登记判据位置）',
    });
  }

  result.sort((left, right) => {
    if (right.mismatch_count !== left.mismatch_count) return right.mismatch_count - left.mismatch_count;
    return left.rule_id.localeCompare(right.rule_id);
  });
  return result;
}

/** 给一条规则写「最小修正方案」。 */
function buildMinimalFix(
  ruleId: string,
  mainKind: MismatchKind | null,
  kindCounts: Record<MismatchKind, number>,
  items: MismatchAttribution[],
  source: { file: string; symbol: string; line: number } | null,
): string {
  const where = source
    ? `${source.file}:${source.symbol}（第 ${source.line} 行）`
    : `（${ruleId} 未登记判据位置，先在 rules/attribution.ts 的 RULE_SOURCE_REGISTRY 补上）`;
  const samples = [...new Set(items.map((item) => item.case_id))].slice(0, 5);
  const nominal = items.filter((item) => item.probe === 'nominal').length;
  const from = nominal === 0
    ? '受控回归探针暴露（名义基线实测误判 0 条）'
    : `名义基线实测 ${nominal} 条 + 受控回归探针 ${items.length - nominal} 条`;
  if (mainKind === null) return `${where}：本轮无归因对象，无需修正`;
  const count = kindCounts[mainKind];
  switch (mainKind) {
    case 'should_pass_but_rejected':
      return (
        `${where}：判据写宽了，把本该放行的方案拦下（${count} 条，${from}）。` +
        `最小修正＝收窄该判据的触发条件（如把「记录里带了某字段」与「用该字段作身份标识」分开），` +
        `并补正例样本 ${samples.join('、')} 作回归。`
      );
    case 'should_reject_but_passed':
      return (
        `${where}：判据在该触发时没触发，负例被放过（${count} 条，${from}）。` +
        `最小修正＝把触发条件补齐（或把该规则挪进硬拒判组），` +
        `并补负样本 ${samples.join('、')} 覆盖这一类现场故障。`
      );
    case 'basis_pointer_wrong':
      return (
        `${where}：判定档对了但依据指针指错条款（${count} 条，${from}）。` +
        `最小修正＝改分流（信号 → 依据指针的映射），让该规则命中时挂人工标注的那一条依据。`
      );
    case 'criterion_direction_wrong':
    default:
      return (
        `${where}：规则集合与人工标注不一致（${count} 条，${from}）。` +
        `最小修正＝改判据的触发方向（该触发 / 不该触发），并补负样本 ${samples.join('、')}。`
      );
  }
}

/** 汇总一批归因结果（不含探针）。 */
export function buildAttributionReport(options: {
  matrix: GoldMatrix;
  fixtures: GoldCaseFixture[];
  extraMismatches?: MismatchAttribution[];
  probeLabels?: Record<string, string>;
}): AttributionReport {
  const { matrix, fixtures } = options;
  const nominal = matrix.evaluations
    .map((evaluation) =>
      attributeMismatch(evaluation, fixtures.find((item) => item.case_id === evaluation.case_id)),
    )
    .filter((item): item is MismatchAttribution => item !== null);

  const mismatches = [...nominal, ...(options.extraMismatches ?? [])];
  const kindDistribution: Record<MismatchKind, number> = {
    should_pass_but_rejected: 0,
    should_reject_but_passed: 0,
    basis_pointer_wrong: 0,
    criterion_direction_wrong: 0,
  };
  for (const item of mismatches) {
    kindDistribution[item.kind] += 1;
    for (const secondary of item.secondary_kinds) kindDistribution[secondary] += 1;
  }

  return {
    baseline: {
      precision: matrix.precision,
      recall: matrix.recall,
      rejection_rate: matrix.rejection_rate,
      total: matrix.total,
      matched_count: matrix.matched_count,
    },
    nominal_mismatch_count: nominal.length,
    has_attribution_target: mismatches.length > 0,
    mismatches,
    kind_distribution: kindDistribution,
    per_rule: summarizeByRule(mismatches, mismatches.length),
    caliber_gaps: findBasisCaliberGap(matrix.evaluations, fixtures),
    rule_code_digest: ruleCodeDigest(),
  };
}
