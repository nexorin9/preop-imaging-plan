/**
 * 受控回归探针（spec.md §5.3）。
 *
 * 一句话职责：**在不改判据代码的前提下，量出「哪条规则一旦漂移会贡献多少条误判」。**
 *
 * 为什么需要它：本轮金标准 68 例逐条一致，实测误判 0 条。误判 0 条时，
 * 「哪条规则贡献了最多误判」这个问题**答不了**——没有误判就没有贡献。
 * 直接写「没有规则贡献误判」是**没有结论**，不是「结论是没有问题」。
 *
 * 所以这里做的是**受控回归**：人为制造一处判据回归，再看它把哪些样例判坏。
 * 探针只动**输入**与**判定结果的组装**，**一行判据代码都不改**：
 *
 * - **判据失效探针**（`criterion_lost`）：把某条规则的信号从判定结果里摘掉，
 *   用**同一个** `finalize()` 重新归并判定档——等价于「这条规则没实现」。
 * - **判据过宽探针**（`criterion_widened`）：改输入让该规则在不该触发的样例上触发，
 *   等价于「这条规则的判据被写宽了」。
 *
 * 两种探针给出的都是**真实引擎输出**：判定走的是产品的判定内核，
 * 归并走的是产品的归并函数，期望值用的是人工标注金标准。
 * 因此「R5 判据一旦失效，会把 N 条负例放过去」这句话里的 N 是量出来的，不是估的。
 *
 * **纪律**：探针只在探针自己的返回值里生效，绝不写回判定内核、
 * 绝不改 `tests/gold/`、绝不改判据代码。归因脚本跑完前后，
 * 判据代码的 sha256 必须逐字一致（`attribution.ts` 的 `ruleCodeDigest` 守着这一条）。
 */

import { attributeMismatch } from './attribution.ts';
import type { MismatchAttribution } from './attribution.ts';
import { ruleBasis } from './basis.ts';
import { evaluateCase, finalize, summarizeMatrix } from './evaluate.ts';
import type { CaseEvaluation, GoldCaseFixture, GoldMatrix } from './evaluate.ts';

/** 探针类型。 */
export type ProbeKind = 'criterion_lost' | 'criterion_widened' | 'routing_flattened';

/** 探针定义。 */
export interface ProbeDefinition {
  probe_id: string;
  /** 这条探针对应的规则号。 */
  rule_id: string;
  kind: ProbeKind;
  /** 探针标题（人读）。 */
  title: string;
  /** 回归情景说明：这处回归在临床上 / 现场上长什么样。 */
  scenario: string;
  /** 判据失效：摘掉该规则的信号（输入不变）。 */
  ablate?: (evaluation: CaseEvaluation) => CaseEvaluation;
  /** 判据过宽：改输入让该规则多触发。 */
  widen?: (fixture: GoldCaseFixture) => GoldCaseFixture;
  /** 依据分流回归：把该规则各子情形的依据统一挂成一条（判定档与规则集合不变）。 */
  reroute?: (evaluation: CaseEvaluation) => CaseEvaluation;
}

/** 探针跑完的结果。 */
export interface ProbeResult {
  probe_id: string;
  rule_id: string;
  kind: ProbeKind;
  title: string;
  scenario: string;
  /** 判定档被探针翻转的样例数。 */
  flipped: number;
  /** 探针态下的三个数（与名义基线对照用）。 */
  matrix: GoldMatrix;
  /** 探针造成的逐条误判。 */
  mismatches: MismatchAttribution[];
}

/** 摘掉某条规则的信号并重新归并判定档。 */
export function ablateRuleSignals(evaluation: CaseEvaluation, ruleId: string): CaseEvaluation {
  const cloned = evaluation.signals.map((item) => ({ ...item, basis: [...item.basis] }));
  const kept = cloned.filter((item) => item.rule_id !== ruleId);
  const core = finalize(evaluation.case_id, evaluation.scenario, kept);
  return {
    ...core,
    expected_verdict: evaluation.expected_verdict,
    expected_rules: evaluation.expected_rules,
    expected_warnings: evaluation.expected_warnings,
    matched: core.verdict === evaluation.expected_verdict,
  };
}

/** 判据失效探针的构造器。 */
function lost(ruleId: string, title: string, scenario: string): ProbeDefinition {
  return {
    probe_id: `lost:${ruleId}`,
    rule_id: ruleId,
    kind: 'criterion_lost',
    title,
    scenario,
    ablate: (evaluation) => ablateRuleSignals(evaluation, ruleId),
  };
}

/**
 * 判据过宽探针：给所有台次补一个床号。
 *
 * 现场长什么样：R5 的口径是「记录里带了床号 → 不把床号当身份标识」，
 * 而现场常见的写法是「查得到床号才算核验通过」——判据被写宽成
 * 「**带了床号就要求按床号查对**」，于是每个正常台次都被判「身份核验不成立」。
 */
function widenedR5(): ProbeDefinition {
  return {
    probe_id: 'widened:R5',
    rule_id: 'R5',
    kind: 'criterion_widened',
    title: 'R5 判据过宽：把「记录里带了床号」写成「须按床号查对」',
    scenario:
      '现场把 R5 写宽成「台次带床号即须按床号核验」，正常台次因带了床号被整批拦下；' +
      '这条探针给所有台次补一个床号，复现该回归。',
    widen: (fixture) => ({
      ...fixture,
      input: {
        ...fixture.input,
        case: { ...fixture.input.case, bed_no: fixture.input.case.bed_no ?? 'BED-探针补位' },
      },
    }),
  };
}

/**
 * 依据分流回归探针：把 R9 各子情形的依据统一挂成 R9 自己那一条。
 *
 * 现场长什么样：版本链的五个子情形（键缺失 / 键与版本不符 / 同键重投 / 版本跳号 /
 * 改期后过期版本）本来各挂各的依据（E1 / E2 / E4 / R9），
 * 改写后**一律挂 R9 一条**——判定档没变、命中的规则也没变，
 * 但内审调阅时看到的依据不再是那条真正说得清问题的条款。
 * 这类回归**光看判定结果发现不了**，只能靠依据比对逮住。
 */
function reroutedR9(): ProbeDefinition {
  const r9Basis = ruleBasis('R9').basis;
  return {
    probe_id: 'routing:R9',
    rule_id: 'R9',
    kind: 'routing_flattened',
    title: 'R9 依据分流回归：版本链各子情形统一挂 R9 一条依据',
    scenario:
      '版本链的五个子情形本来各挂各的依据（E1 版本链完整性 / E2 幂等键 / E4 改期后过期版本 / R9 本身），' +
      '改写后一律挂 R9——判定档与命中规则都没变，依据却指错了条款，内审调阅时说不清是哪一类问题。',
    reroute: (evaluation) => {
      const signals = evaluation.signals.map((item) => ({
        ...item,
        basis: item.rule_id === 'R9' ? [...r9Basis] : [...item.basis],
      }));
      const core = finalize(evaluation.case_id, evaluation.scenario, signals);
      return {
        ...core,
        expected_verdict: evaluation.expected_verdict,
        expected_rules: evaluation.expected_rules,
        expected_warnings: evaluation.expected_warnings,
        matched: core.verdict === evaluation.expected_verdict,
      };
    },
  };
}

/** 探针清单（按规则号固定顺序，报告可复现）。 */
export const PROBE_DEFINITIONS: ProbeDefinition[] = [
  lost('R1', 'R1 判据失效：条目绑定校验没实现', '绑到哪张片子说不清，方案照样放行——写回后无法回溯是哪条影像'),
  lost('R3', 'R3 判据失效：术者本人确认没校验', '代确认、他人确认的方案被挂回台次，责任落不到人'),
  lost('R5', 'R5 判据失效：身份查对没校验', '缺第二标识、夹带床号的方案被放行'),
  lost('R7', 'R7 判据失效：导出字段白名单没校验', '写回体夹带患者可识别明细，导出侧不拦'),
  lost('R9', 'R9 判据失效：幂等键与版本链没校验', '同一台次同一版本重复提交产生第二份方案'),
  lost('R2', 'R2 提示失效：术前讨论结论回写契约没校验', '讨论结论没记入病历，方案却显示「可写回」'),
  lost('R4', 'R4 提示失效：手术医嘱与方案确认的次序没比对', '未确认就开手术医嘱，界面不提示'),
  lost('R6', 'R6 提示失效：方案卡三方签名字段位没校验', '方案卡导出缺签字位，器械岗无从核对'),
  lost('R8', 'R8 提示失效：手术分级授权目录没比对', '超授权级别的手术不被提示'),
  lost('U1', 'U1 降级失效：单位口径冲突没判', 'mm 与 cm 混用的测值被当成同一口径写进方案'),
  lost('E4', 'E4 降级失效：归档不可达没降级', '归档挂掉时把「没有片子」当成「片子没问题」'),
  lost('E5', 'E5 降级失效：归档授权失效没降级', '归档 401 被当成「本次住院没有可调起的影像」'),
  lost('E3', 'E3 提示失效：入路模板不适用没标注', '部位不匹配的台次照样按默认排版出方案'),
  lost('E6', 'E6 提示失效：层号与切片数没交叉校验', '层号越界的条目被当成有效证据'),
  widenedR5(),
  reroutedR9(),
];

/** 跑一个探针，出结果。 */
export function runProbe(probe: ProbeDefinition, fixtures: GoldCaseFixture[]): ProbeResult {
  const baselineEvaluations = fixtures.map((fixture) => evaluateCase(fixture));
  let evaluations: CaseEvaluation[];

  if (probe.kind === 'criterion_widened' && probe.widen) {
    const widened = fixtures.map((fixture) => probe.widen!(fixture));
    evaluations = widened.map((fixture) => evaluateCase(fixture));
  } else if (probe.kind === 'routing_flattened' && probe.reroute) {
    evaluations = baselineEvaluations.map((evaluation) => {
      const rerouted = probe.reroute!(evaluation);
      return { ...rerouted, matched: rerouted.verdict === evaluation.expected_verdict };
    });
  } else {
    const ablate = probe.ablate ?? ((evaluation: CaseEvaluation) => evaluation);
    evaluations = baselineEvaluations.map((evaluation) => {
      const probed = ablate(evaluation);
      return { ...probed, matched: probed.verdict === evaluation.expected_verdict };
    });
  }

  const matrix = summarizeMatrix(evaluations, fixtures);

  const mismatches: MismatchAttribution[] = [];
  let flipped = 0;
  for (const fixture of fixtures) {
    const evaluation = evaluations.find((item) => item.case_id === fixture.case_id);
    if (!evaluation) continue;
    const baselineVerdict = baselineEvaluations.find((item) => item.case_id === fixture.case_id)?.verdict;
    if (baselineVerdict !== undefined && baselineVerdict !== evaluation.verdict) flipped += 1;
    const attribution = attributeMismatch(evaluation, fixture, probe.probe_id);
    if (attribution) mismatches.push(attribution);
  }

  return {
    probe_id: probe.probe_id,
    rule_id: probe.rule_id,
    kind: probe.kind,
    title: probe.title,
    scenario: probe.scenario,
    flipped,
    matrix,
    mismatches,
  };
}

/** 跑全部探针。 */
export function runAllProbes(fixtures: GoldCaseFixture[]): ProbeResult[] {
  return PROBE_DEFINITIONS.map((probe) => runProbe(probe, fixtures));
}
