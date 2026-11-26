/**
 * 写回契约：把内部方案对象投影成排台侧 `POST /api/v1/surgery-plans` 的请求体。
 *
 * 契约与 spec.md §2.4 逐字段对齐：
 * ```
 * POST {OR_SCHEDULING_BASE_URL}/api/v1/surgery-plans
 * Authorization: Bearer $OR_SCHEDULING_TOKEN
 * Idempotency-Key: plan/{case_id}/{plan_version}
 * Content-Type: application/json
 * Body: { case_id, encounter_no, plan_version, status, entries[], confirmed_by, confirmed_at }
 * ```
 *
 * 幂等键口径由 `domain/idempotency.ts` 独家出（`plan/{case_id}/{plan_version}`）：
 * **版本取自方案对象**，不接受请求体自由指定；请求体带了键就必须对得上，
 * 对不上当场拒（不静默改写），这一条挡住的是「拿同一个键提交另一个台次的方案」。
 */

import { assertIdempotencyKeyMatches, PlanIdempotencyError } from '../domain/idempotency.ts';
import { WritebackError } from './errors.ts';
import type { NormalizedPlan } from './fieldAliases.ts';

/** 写回体顶层字段（固定 7 项，顺序即序列化顺序）。 */
export const WRITEBACK_BODY_FIELDS = [
  'case_id',
  'encounter_no',
  'plan_version',
  'status',
  'entries',
  'confirmed_by',
  'confirmed_at',
] as const;

/** 写回体条目字段（固定 7 项）。 */
export const WRITEBACK_ENTRY_FIELDS = [
  'param_name',
  'value',
  'unit',
  'series_instance_uid',
  'sop_instance_uid',
  'frame_number',
  'granularity',
] as const;

/** 写回体里的单条方案条目。 */
export interface WritebackEntry {
  param_name: string;
  value: number | null;
  unit: string;
  series_instance_uid: string | null;
  sop_instance_uid: string | null;
  frame_number: number | null;
  granularity: string | null;
}

/** 写回体。 */
export interface WritebackBody {
  case_id: string;
  encounter_no: string;
  plan_version: number;
  status: string;
  entries: WritebackEntry[];
  confirmed_by: string | null;
  confirmed_at: string | null;
}

/** 构造结果：请求体 + 幂等键（键单独返回，便于调用方写日志与回执）。 */
export interface WritebackRequestPlan {
  body: WritebackBody;
  idempotency_key: string;
}

/**
 * 由归一后的方案对象构造写回体与幂等键。
 *
 * 幂等键：
 * - 由台次号与方案版本派生（版本取自方案对象，不看请求体自由输入）；
 * - 方案对象若自带 `idempotency_key`，必须与派生键一致，否则当场拒
 *   （`WRITEBACK_IDEMPOTENCY_KEY`），不静默改写。
 */
export function buildWritebackRequestPlan(plan: NormalizedPlan): WritebackRequestPlan {
  let idempotencyKey: string;
  try {
    idempotencyKey = assertIdempotencyKeyMatches({
      case_id: plan.case_id,
      plan_version: plan.plan_version,
      provided_key: plan.idempotency_key,
    });
  } catch (error) {
    if (error instanceof PlanIdempotencyError) {
      throw new WritebackError('WRITEBACK_IDEMPOTENCY_KEY', {
        message: `幂等键与台次 / 版本对不上，本次没有向排台系统发出请求：${error.message}`,
        detail: error.code,
      });
    }
    throw error;
  }

  const body: WritebackBody = {
    case_id: plan.case_id,
    encounter_no: plan.encounter_no,
    plan_version: plan.plan_version,
    status: plan.status,
    entries: plan.entries.map((entry) => ({
      param_name: entry.param_name,
      value: entry.value,
      unit: entry.unit,
      series_instance_uid: entry.series_instance_uid,
      sop_instance_uid: entry.sop_instance_uid,
      frame_number: entry.frame_number,
      granularity: entry.granularity,
    })),
    confirmed_by: plan.confirmed_by,
    confirmed_at: plan.confirmed_at,
  };

  return { body, idempotency_key: idempotencyKey };
}
