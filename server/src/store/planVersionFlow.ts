/**
 * 提交一版方案的业务流：版本链（`store/planVersions.ts`）+ 方案状态机（`store/planStates.ts`）
 * + 幂等台账（`store/planIdempotency.ts`）。
 *
 * 为什么要有这一层：版本链与状态机各管一件事，但「提交一版」是一次动作——
 * 落版本行、落条目、指当前版本、登记状态行，必要时把撤销版推进到「已作废」。
 * 拆到两个 store 里各写一半，中间那步（撤销版要把状态推到 cancelled）
 * 就没人管了：版本链里写着「这是撤销第 N 版」，状态行却还是「草稿」，
 * 界面读出来自相矛盾。
 *
 * 五条纪律：
 *
 * 1. **版本链先落、状态后跟**：链校验不过时状态机根本不被调用，
 *    两边都不会留下半截记录。
 * 2. **撤销走状态机**：撤销版不是直接写个 cancelled 状态了事，
 *    而是按 `draft → cancelled` 这条**合法迁移**推进（`domain/planState.ts` 的规则），
 *    这样 `plan_state_history` 里会留下「谁在何时撤销了第 N 版」这一行审计。
 * 3. **重复提交幂等**：同版本号同内容重投，返回首次那一版，
 *    不新建第二份、不重复推进状态。
 * 4. **幂等键在状态机层去重，不只在队列层**（R9）：同键重复投递在**进队列之前**
 *    就被挡住——排队层的去重只挡得住「同一个队列里重投」，
 *    挡不住「术者在两个窗口各点一次提交」。所以幂等台账挂在提交流里，
 *    键 `plan/{case_id}/{plan_version}` 由台次与版本共同决定，**不接受请求体自由指定**。
 * 5. **失败要释放占用**：业务写失败时把幂等键的占用释放掉，
 *    否则一次失败就把这个键永久烧掉，重试再也提交不上去。
 */

import { PLAN_ACTOR_ROLES, PLAN_TRANSITION_TRIGGERS } from '../domain/planState.ts';
import type { PlanActorRole, PlanStatus } from '../domain/planState.ts';
import { PlanVersionError } from '../domain/planVersion.ts';
import { nextPlanVersion, digestPlanEntries } from '../domain/planVersion.ts';
import type { PlanVersionKind, PlanVersionSummary } from '../domain/planVersion.ts';
import { PLAN_STATUS_LABELS } from '../domain/planState.ts';
import { assertIdempotencyKeyMatches, buildPlanIdempotencyKey } from '../domain/idempotency.ts';
import type { PlanEntry } from '../domain/types.ts';
import type { PlanIdempotencyStore, PlanSubmissionResult } from './planIdempotency.ts';
import type { PlanStateStore } from './planStates.ts';
import type { PlanVersionStore } from './planVersions.ts';

export interface SubmitPlanVersionInput {
  /** 台次标识。 */
  case_id: string;
  /** 版本号；缺省取链上的下一个版本号。 */
  plan_version?: number | null;
  /** 本版条目；撤销版必须为空。 */
  entries: PlanEntry[];
  /** 本版性质；缺省 normal。 */
  kind?: PlanVersionKind;
  /** 撤销版指向被撤销的版本号；缺省取当前版。 */
  cancel_target_version?: number | null;
  /** 提交人（工号）。 */
  actor: string;
  /** 请求体带来的幂等键；带了就必须与台次版本对得上（不接受自由指定）。 */
  idempotency_key?: string | null;
  /** 推进状态用的角色；缺省按目标状态取默认（撤销 → 术者）。 */
  role?: PlanActorRole;
  /** 备注。 */
  note?: string;
  /** 发生时间。 */
  at?: string;
}

export interface SubmitPlanVersionOptions {
  /**
   * 幂等台账（可选）。
   *
   * 传了就启用「同键只算一次」：同键重复投递回放首次结果（含首次的回执码与确认时间），
   * 不新建第二份方案；不带键的请求自由指定键一律拒。
   * 不传则退回到版本链自带的重复提交判定（键校验仍然生效）。
   */
  idempotency?: PlanIdempotencyStore;
}

export interface SubmitPlanVersionOutcome {
  record: PlanVersionSummary;
  /** true = 此前已存在且内容一致，本次未新建。 */
  duplicate: boolean;
  /** 本版当前状态。 */
  status: PlanStatus;
  status_label: string;
  /** 当前版本指针（提交后）。 */
  current_version: number | null;
  /** 撤销版：被撤销的版本号。 */
  cancel_target_version: number | null;
  /** 状态是否被本次动作推进过（撤销版为 true）。 */
  state_advanced: boolean;
  /** 本次使用的幂等键（`plan/{case_id}/{plan_version}`）。 */
  idempotency_key: string;
  /** 首次提交的结果快照；重复提交时来自幂等台账（含首次的回执码与确认时间）。 */
  first_result: PlanSubmissionResult | null;
}

/**
 * 重复提交的返回口径：返回首次那一版，不新建、不重复推进状态。
 */
function duplicateOutcome(
  versionStore: PlanVersionStore,
  record: PlanVersionSummary,
  idempotencyKey: string,
  firstResult: PlanSubmissionResult | null,
): SubmitPlanVersionOutcome {
  const status = versionStore.readVersionStatus(record.case_id, record.plan_version) ?? 'draft';
  return {
    record,
    duplicate: true,
    status,
    status_label: PLAN_STATUS_LABELS[status],
    current_version: versionStore.getCurrentVersion(record.case_id) ?? null,
    cancel_target_version: record.cancel_target_version,
    state_advanced: false,
    idempotency_key: idempotencyKey,
    first_result: firstResult,
  };
}

/**
 * 提交一版方案（普通版 / 撤销版）。
 *
 * 普通版：登记版本行 + 条目 + 指针，状态行落在「草稿」，
 * 后续「待确认 → 已写回」由写回流驱动（T27–T31），本流程不越权推进。
 *
 * 撤销版：版本号必须更高、被撤销的必须是当前版（校验在 `domain/planVersion.ts`），
 * 落库后按 `draft → cancelled` 推进状态，留下审计行。
 *
 * 幂等：键 `plan/{case_id}/{plan_version}` 由台次与版本共同决定；
 * 同一个键重复投递 → 回放首次结果（含首次的回执码与确认时间），不新建第二份方案。
 */
export function submitPlanVersion(
  versionStore: PlanVersionStore,
  stateStore: PlanStateStore,
  input: SubmitPlanVersionInput,
  options: SubmitPlanVersionOptions = {},
): SubmitPlanVersionOutcome {
  const caseId = (input.case_id ?? '').trim();
  const kind: PlanVersionKind = input.kind ?? 'normal';
  const chain = versionStore.listVersions(caseId);
  const entries = input.entries ?? [];
  const currentVersion = versionStore.getCurrentVersion(caseId);
  const digest = digestPlanEntries(entries);

  // 版本号：显式指定就用它；没指定时——
  //   当前版内容就是这一份 → 复用当前版（重复提交，不新建第二份）；
  //   否则取链上的下一个版本号。
  const current = chain.length > 0 ? chain[chain.length - 1] : undefined;
  let planVersion: number;
  if (input.plan_version !== undefined && input.plan_version !== null) {
    planVersion = input.plan_version;
  } else if (current && current.kind === kind && current.content_digest === digest) {
    planVersion = current.plan_version;
  } else {
    planVersion = nextPlanVersion(chain);
  }

  // 幂等键：请求体带了键就必须与台次版本对得上（不接受自由指定）。
  const idempotencyKey = assertIdempotencyKeyMatches({
    case_id: caseId,
    plan_version: planVersion,
    provided_key: input.idempotency_key,
  });

  const idempotency = options.idempotency;
  let claimFirstResult: PlanSubmissionResult | null = null;

  if (idempotency) {
    const claim = idempotency.claimPlanSubmission({
      case_id: caseId,
      plan_version: planVersion,
      idempotency_key: input.idempotency_key ?? null,
      content_digest: digest,
      actor: input.actor,
      ...(input.at ? { at: input.at } : {}),
    });
    claimFirstResult = claim.first_result;

    if (claim.duplicate) {
      // 同键重投：内容一致 → 回放首次结果；内容不一致 → 冲突（不静默覆盖首次那份）。
      if (claim.record.content_digest !== digest) {
        throw new PlanVersionError(
          'PLAN_VERSION_CONFLICT',
          `幂等键「${idempotencyKey}」此前已提交过另一份内容：` +
            `历史内容指纹 ${claim.record.content_digest.slice(0, 12)}…，本次 ${digest.slice(0, 12)}…；` +
            '同一幂等键不允许提交两份不同的方案',
          planVersion,
        );
      }
      const existing = versionStore.getVersion(caseId, planVersion);
      if (existing) {
        return duplicateOutcome(versionStore, existing, idempotencyKey, claim.first_result);
      }
      // 台账有、版本链没有（版本行被外部清掉）：按台账里的首次结果回放，不重建第二份。
      const first = claim.first_result;
      const record: PlanVersionSummary = {
        case_id: caseId,
        plan_version: planVersion,
        idempotency_key: idempotencyKey,
        kind,
        cancel_target_version: null,
        entry_count: first?.entry_count ?? 0,
        created_at: first?.created_at ?? claim.record.first_seen_at,
        created_by: first?.created_by ?? claim.record.submitted_by,
        note: '',
        content_digest: claim.record.content_digest,
      };
      return duplicateOutcome(versionStore, record, idempotencyKey, first);
    }
  }

  const cancelTarget =
    kind === 'cancel'
      ? (input.cancel_target_version ?? currentVersion ?? null)
      : null;

  try {
    const submitted = versionStore.submitVersion({
      case_id: caseId,
      plan_version: planVersion,
      entries,
      kind,
      cancel_target_version: cancelTarget,
      actor: input.actor,
      ...(input.note ? { note: input.note } : {}),
      ...(input.at ? { at: input.at } : {}),
    });

    if (submitted.duplicate) {
      // 版本链那边已经有一份同内容的（幂等台账未启用或键此前未占过）。
      const outcome = duplicateOutcome(versionStore, submitted.record, idempotencyKey, claimFirstResult);
      if (idempotency) {
        idempotency.completePlanSubmission(idempotencyKey, toFirstResult(submitted.record, outcome));
      }
      return outcome;
    }

    // 登记状态行（幂等）：每一版都有自己独立的状态。
    stateStore.ensurePlan(caseId, submitted.record.plan_version);

    let stateAdvanced = false;
    if (kind === 'cancel') {
      const currentState = stateStore.getPlanState(caseId, submitted.record.plan_version);
      if (currentState?.status !== 'cancelled') {
        stateStore.advancePlanState(caseId, submitted.record.plan_version, 'cancelled', {
          trigger: PLAN_TRANSITION_TRIGGERS.PLAN_CANCELLED,
          role: input.role ?? PLAN_ACTOR_ROLES.SURGEON,
          actor: input.actor,
          case_id: caseId,
          plan_version: submitted.record.plan_version,
          ...(input.at ? { at: input.at } : {}),
          note:
            input.note ??
            `撤销第 ${submitted.record.cancel_target_version ?? '?'} 版：旧版本保留可回查，不物理删除`,
        });
        stateAdvanced = true;
      }
    }

    const status = versionStore.readVersionStatus(caseId, submitted.record.plan_version) ?? 'draft';
    const outcome: SubmitPlanVersionOutcome = {
      record: submitted.record,
      duplicate: false,
      status,
      status_label: PLAN_STATUS_LABELS[status],
      current_version: versionStore.getCurrentVersion(caseId) ?? null,
      cancel_target_version: submitted.record.cancel_target_version,
      state_advanced: stateAdvanced,
      idempotency_key: idempotencyKey,
      first_result: null,
    };
    if (idempotency) {
      const firstResult = toFirstResult(submitted.record, outcome);
      idempotency.completePlanSubmission(idempotencyKey, firstResult);
      outcome.first_result = firstResult;
    }
    return outcome;
  } catch (error) {
    // 业务写失败 → 释放幂等键的占用，别把这次失败变成永久拒绝。
    if (idempotency) {
      idempotency.releasePlanSubmission(idempotencyKey);
    }
    throw error;
  }
}

/** 把版本行 + 提交结果转成幂等台账里的「首次结果快照」。 */
function toFirstResult(record: PlanVersionSummary, outcome: SubmitPlanVersionOutcome): PlanSubmissionResult {
  return {
    case_id: record.case_id,
    plan_version: record.plan_version,
    idempotency_key: record.idempotency_key || buildPlanIdempotencyKey(record.case_id, record.plan_version),
    status: outcome.status,
    status_label: outcome.status_label,
    receipt_code: null,
    confirmed_by: null,
    confirmed_at: null,
    created_by: record.created_by,
    created_at: record.created_at,
    entry_count: record.entry_count,
  };
}
