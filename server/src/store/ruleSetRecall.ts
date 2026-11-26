/**
 * 判据版本回看（spec.md §5.4）。
 *
 * 一句话职责：**给定台次与方案版本，还原「这一版当时是按哪版规则判的」。**
 *
 * 回看链路只有两步，缺一不可：
 *   1. **版本链那一行**记着本版判定时用的判据版本号（`plan_versions.rule_set_version`）；
 *   2. **判据版本登记表**记着那个版本号对应的判据集合快照（规则号 + 依据 + 算子）。
 *
 * 少第一步就不知道查哪个版本；少第二步就只剩一个光秃秃的版本号，
 * 仍然回答不了「那一版 R1 判的是什么」。
 *
 * 查不到时**如实说查不到**，不拿当前判据凑数——
 * 拿当前判据冒充当时的判据，正是这个模块存在的理由。
 */

import { PlanVersionStore } from './planVersions.ts';
import { recallRuleSetByLabel } from '../rules/version.ts';
import type { RuleSetRecall } from '../rules/version.ts';

/** 回看选项。 */
export interface RuleSetRecallOptions {
  /** 台次号。 */
  case_id: string;
  /** 方案版本号。 */
  plan_version: number;
  /** 数据库路径（缺省走 `PREOP_DB_PATH` 或内存库）。 */
  db_path?: string;
  /** 判据版本登记表路径。 */
  registry_path?: string;
  /** 注入已有的版本链 store（测试用；不给则临时开一个）。 */
  planVersionStore?: PlanVersionStore;
}

/** 回看结果（在 `RuleSetRecall` 基础上补两项本层才知道的事实）。 */
export interface RuleSetRecallResult extends RuleSetRecall {
  /** 该方案版本落库时记录的判据版本号（可能为空串 = 当时没有判据版本概念）。 */
  recorded_version: string;
  /** 该版本的条目数（顺带回答「这一版有多少条目」）。 */
  entry_count: number;
}

/**
 * 按台次 + 方案版本回看当时的判据集合。
 *
 * **不抛异常**：查不到版本、查不到判据版本，都以 `found: false` + 中文原因返回——
 * 回看是「查」，查不到是正常结果，不是故障。
 */
export function recallRuleSetForPlanVersion(
  options: RuleSetRecallOptions,
): RuleSetRecallResult {
  const caseId = (options.case_id ?? '').trim();
  const planVersion = Number(options.plan_version);
  const store = options.planVersionStore ?? new PlanVersionStore({ path: options.db_path });
  const ownsStore = options.planVersionStore === undefined;

  try {
    if (caseId === '') {
      return {
        found: false,
        case_id: caseId,
        plan_version: planVersion,
        rule_set_version: null,
        version: null,
        recorded_version: '',
        entry_count: 0,
        reason: '没给台次号：回看需要台次与方案版本两个条件',
      };
    }
    if (!Number.isInteger(planVersion) || planVersion <= 0) {
      return {
        found: false,
        case_id: caseId,
        plan_version: planVersion,
        rule_set_version: null,
        version: null,
        recorded_version: '',
        entry_count: 0,
        reason: `方案版本号必须是正整数，收到的是「${String(options.plan_version)}」`,
      };
    }

    const summary = store.getVersion(caseId, planVersion);
    if (!summary) {
      return {
        found: false,
        case_id: caseId,
        plan_version: planVersion,
        rule_set_version: null,
        version: null,
        recorded_version: '',
        entry_count: 0,
        reason: `台次 ${caseId} 的版本链上没有第 ${planVersion} 版方案`,
      };
    }

    const recall = recallRuleSetByLabel(summary.rule_set_version, {
      registry_path: options.registry_path,
      case_id: caseId,
      plan_version: planVersion,
    });
    return {
      ...recall,
      recorded_version: summary.rule_set_version,
      entry_count: summary.entry_count,
    };
  } finally {
    if (ownsStore) store.close();
  }
}
