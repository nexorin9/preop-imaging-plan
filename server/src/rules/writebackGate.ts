/**
 * 写回闸口：**先按条款判，再决定发不发请求。**
 *
 * 一句话职责：**「这份方案能不能挂回排台业务系统」这道判断，必须发生在出站请求之前，
 * 而且拒判时一次请求都不发出去。**
 *
 * 为什么要有这一层而不是把判断塞进写回客户端：
 * - 写回客户端（`writeback/client.ts`）只管**怎么送**（地址、凭据、超时、错误映射），
 *   它不认识条款，也不该认识；往里塞判定会让「协议层」与「业务层」搅在一起，
 *   下次换排台接口格式时判定跟着一起动。
 * - 闸口是**业务闸口**：条款 → 结论 → 放行 / 拦下。拦下时**不发出请求**，
 *   条目原样留在本地，方案状态与台次状态一律不动。
 *
 * 三种出口：
 * 1. **拒判**（`writable=false`）：不发出请求，返回逐条拒判结论；
 * 2. **重复提交**（R9 命中，`duplicate=true`）：不发出请求，回放首次结果，不新建第二份；
 * 3. **放行**（`writable=true` 且非重复）：交给写回客户端出站。
 *
 * 纪律：**闸口不抛异常**。拒判是数据（`RuleEvaluation`），
 * 调用方读 `writable` 决定去向；把拒判做成异常会让排台看板与台次状态跟着一起挂。
 */

import type { WritebackResult } from '../writeback/client.ts';
import type { NormalizedPlan } from '../writeback/fieldAliases.ts';
import { assertWritable } from './engine.ts';
import type {
  ArchiveUidIndex,
  IdempotencyLedgerView,
  RuleCaseContext,
  RuleEvaluation,
} from './engine.ts';

/** 闸口输入。 */
export interface WritebackGateInput {
  /** 原始载荷（字段名核对用）。 */
  raw_payload: Record<string, unknown>;
  /** 归一后的方案。 */
  plan: NormalizedPlan;
  /** 台次上下文（术者、身份锚点）。 */
  case_context: RuleCaseContext;
  /** 方案状态历史里记录的提交人（术者）。 */
  recorded_surgeon?: string | null;
  /** 幂等台账视图（R9）。 */
  idempotency?: IdempotencyLedgerView;
  /** 归档清单（R1 的 UID 存在性校验）。 */
  archive?: ArchiveUidIndex;
}

/** 闸口结果。 */
export interface WritebackGateOutcome {
  /** 本次是否真的发出了出站请求。 */
  sent: boolean;
  /** 条款判定是否放行。 */
  writable: boolean;
  /** 是否命中 R9 重复提交（命中则回放首次结果，不新建）。 */
  duplicate: boolean;
  /** 逐条判定结论。 */
  evaluation: RuleEvaluation;
  /** 出站结果（只在真的发出请求时有值）。 */
  result: WritebackResult | null;
  /** R9 重复提交时回放的首次结果。 */
  replayed_result: unknown | null;
}

/** 写回客户端的最小形态（真实客户端与测试替身都满足）。 */
export interface WritebackSender {
  postSurgeryPlan(plan: unknown): Promise<WritebackResult>;
}

/**
 * 写回闸口。
 *
 * 调用方拿到的三件事：`sent`（发没发）、`writable`（过没过条款）、
 * `evaluation`（哪一条不合规、缺什么、依据哪份文件哪条条款）。
 */
export async function guardWriteback(
  sender: WritebackSender,
  input: WritebackGateInput,
): Promise<WritebackGateOutcome> {
  const evaluation = assertWritable({
    raw_payload: input.raw_payload,
    plan: input.plan,
    case_context: input.case_context,
    ...(input.recorded_surgeon !== undefined ? { recorded_surgeon: input.recorded_surgeon } : {}),
    ...(input.idempotency ? { idempotency: input.idempotency } : {}),
    ...(input.archive ? { archive: input.archive } : {}),
  });

  const r9 = evaluation.findings.find((finding) => finding.rule_id === 'R9');
  const duplicate = r9?.duplicate === true;

  // 拒判：不发出请求。条目一条不丢，方案状态与台次状态一律不动。
  if (!evaluation.writable) {
    return {
      sent: false,
      writable: false,
      duplicate: false,
      evaluation,
      result: null,
      replayed_result: null,
    };
  }

  // 重复提交（R9）：回放首次结果，不新建第二份方案，同样不发出请求。
  if (duplicate) {
    return {
      sent: false,
      writable: true,
      duplicate: true,
      evaluation,
      result: null,
      replayed_result: evaluation.duplicate_result,
    };
  }

  const result = await sender.postSurgeryPlan(input.raw_payload);
  return {
    sent: true,
    writable: true,
    duplicate: false,
    evaluation,
    result,
    replayed_result: null,
  };
}
