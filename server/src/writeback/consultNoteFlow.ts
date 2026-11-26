/**
 * 术前讨论结论回写流程：出站 → 回执契约校验 → **落台账 / 进待写队列**。
 *
 * 一句话职责：**把「结论记进病历了没有」这件事走成一条闭环，并且任何一步失败都不阻断方案确认。**
 *
 * 四个出口：
 * 1. **已记入**：回执带 `consult_note_id` 且本地台账落了这一条 → `recorded=true`；
 * 2. **待写**：回写失败 / 回执缺凭据 → 结论进待写队列 → `queued=true`，
 *    界面标「待写」，**术者照常确认方案、台次照常开**；
 * 3. **幂等命中**：院内已有同一份结论（409）→ 回放首次凭据，不新建第二份；
 * 4. **未配置**：地址或令牌没配 → 同样进待写队列（理由写清是配置问题）。
 *
 * 纪律：
 * - **不抛异常**：本函数把失败变成 `failure_reason` + 待写队列行。
 *   结论回写失败不该让术者的确认动作跟着炸掉。
 * - **不推进业务状态**：本流程只落「结论台账」与「待写队列」，
 *   **不碰方案状态、不碰台次状态**——那两件事只认真实回执（`domain/planState.ts`）。
 * - **同一把幂等键只排一条**：待写队列主键就是 `consult/{case_id}/{plan_version}`。
 */

import { ConsultNoteError } from './consultNote.ts';
import type { ConsultNoteClient, ConsultNotePayload, ConsultNoteResult } from './consultNote.ts';
import { buildConsultNoteBody, buildConsultNoteIdempotencyKey } from './consultNote.ts';
import type { ConsultNoteQueueState, ConsultNoteStore } from '../store/consultNotes.ts';
import type { ConsultNoteStateView } from '../rules/hints.ts';

/** 流程入参。 */
export interface ConsultNoteFlowInput {
  /** 结论回写体（台次、术者、结论正文、条目）。 */
  payload: ConsultNotePayload;
  /** 出站客户端。 */
  client: ConsultNoteClient;
  /** 本地台账 + 待写队列。 */
  store: ConsultNoteStore;
  /** 审计操作人（工号）。 */
  actor?: string | null;
  /** 待写队列本行的重试上限。 */
  maxRetries?: number;
}

/** 流程结果。 */
export interface ConsultNoteFlowResult {
  /** 结论是否已记入病历（拿到凭据且落本地台账）。 */
  recorded: boolean;
  /** 回执里的病历号。 */
  consult_note_id: string | null;
  /** HTTP 状态码（未发出请求时为 null）。 */
  http_status: number | null;
  /** 是否幂等冲突（409）。 */
  duplicate: boolean;
  /** 是否进了待写队列。 */
  queued: boolean;
  /** 待写队列状态。 */
  queue_state: ConsultNoteQueueState | null;
  /** 失败原因（写清是超时、网络、HTTP 还是回执缺凭据）。 */
  failure_reason: string | null;
  /** 幂等键。 */
  idempotency_key: string;
  /** R2 视图：直接喂给 `rules/hints.ts` 的 `evaluatePromptRules`。 */
  r2_view: ConsultNoteStateView;
  /** 是否阻断方案确认——**恒为 false**（本组的纪律，写在结果里让调用方看得见）。 */
  blocks_confirmation: false;
}

/**
 * 走一遍「结论记入病历」的闭环。
 *
 * **不抛异常**：所有失败都变成待写队列行 + `failure_reason`。
 */
export async function writeConsultNote(
  input: ConsultNoteFlowInput,
): Promise<ConsultNoteFlowResult> {
  const body = buildConsultNoteBody(input.payload);
  const idempotencyKey = body.idempotency_key || buildConsultNoteIdempotencyKey(body.case_id, body.plan_version);

  const enqueue = (reason: string, errorCode: string, httpStatus: number | null): ConsultNoteFlowResult => {
    const queued = input.store.enqueuePending({
      idempotency_key: idempotencyKey,
      case_id: body.case_id,
      plan_version: body.plan_version,
      payload_json: JSON.stringify(body),
      conclusion: body.conclusion,
      entry_count: body.entries.length,
      last_error_code: errorCode,
      last_http_status: httpStatus,
      ...(input.maxRetries !== undefined ? { max_retries: input.maxRetries } : {}),
      actor: input.actor ?? body.surgeon_code ?? null,
    });
    return {
      recorded: false,
      consult_note_id: null,
      http_status: httpStatus,
      duplicate: false,
      queued: true,
      queue_state: queued.record.queue_state,
      failure_reason: reason,
      idempotency_key: idempotencyKey,
      r2_view: {
        attempted: true,
        succeeded: false,
        consult_note_id: null,
        recorded: false,
        queue_state: queued.record.queue_state,
        queue_key: queued.record.queue_id,
      },
      blocks_confirmation: false,
    };
  };

  let result: ConsultNoteResult;
  try {
    result = await input.client.postConsultNote(input.payload);
  } catch (error) {
    if (error instanceof ConsultNoteError) {
      return enqueue(error.message, error.code, error.httpStatus);
    }
    return enqueue(
      `术前讨论结论回写异常：${error instanceof Error ? error.message : String(error)}`,
      'CONSULT_NOTE_NETWORK',
      null,
    );
  }

  // 回执契约不成立（2xx 但缺 consult_note_id）：不算已记入，进待写队列。
  if (!result.ok || !result.consult_note_id) {
    return enqueue(
      result.receipt_check.reason ?? '院内接口未回执 consult_note_id：结论按待写处理',
      'CONSULT_NOTE_CONTRACT',
      result.http_status,
    );
  }

  // 已送达：落本地台账。台账写不进去 = 还没记入（按 R2 口径，不许假装记了）。
  try {
    const recorded = input.store.recordConsultNote({
      consult_note_id: result.consult_note_id,
      case_id: body.case_id,
      plan_version: body.plan_version,
      conclusion: body.conclusion,
      surgeon_code: body.surgeon_code,
      recorded_at: result.recorded_at,
      source: result.duplicate ? 'replay' : 'live',
      idempotency_key: idempotencyKey,
      entry_count: body.entries.length,
      actor: input.actor ?? body.surgeon_code ?? null,
    });
    return {
      recorded: true,
      consult_note_id: result.consult_note_id,
      http_status: result.http_status,
      duplicate: result.duplicate,
      queued: false,
      queue_state: null,
      failure_reason: null,
      idempotency_key: idempotencyKey,
      r2_view: {
        attempted: true,
        succeeded: true,
        consult_note_id: result.consult_note_id,
        recorded: true,
        queue_state: null,
        queue_key: null,
      },
      blocks_confirmation: false,
    };
  } catch (error) {
    return enqueue(
      `结论已回写（consult_note_id=${result.consult_note_id}），但本地台账写入失败：${
        error instanceof Error ? error.message : String(error)
      }`,
      'CONSULT_NOTE_LEDGER',
      result.http_status,
    );
  }
}
