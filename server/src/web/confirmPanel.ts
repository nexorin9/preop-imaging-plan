/**
 * 确认层接口（T48）：
 * - `GET  /api/v1/cases/{case_id}/plans/{plan_version}/confirm?actor=…&patient_id=…` → 确认层载荷
 * - `POST /api/v1/cases/{case_id}/plans/{plan_version}/confirm` → 术者本人确认（并触发写回）
 *
 * 这两条路由是**确认这件事的边界**：
 * - GET 只读，把确认前该看的都摆出来（台次、版本、条目数、绑定序列、修改次数、
 *   红底拒判、黄底提示、身份依据、写回当前态）；
 * - POST 是**唯一**能把方案挂回排台业务系统的入口：它先按条款判（R1/R3/R5/R7/R9），
 *   拒判就**一次请求都不发**；放行才记录一行确认审计、入写回队列并投递，
 *   写回态（写回中 / 已写回 / 写回失败）由**真实回执**决定。
 *
 * 三条纪律：
 *
 * 1. **身份先于条款**。当前登录工号不是本台次术者 → 当场拒（403 `CONFIRM_NOT_SURGEON`），
 *    并把 R3 的依据指针带回去。界面层另有一次置灰校验，两处同一口径。
 * 2. **第二种身份标识没带 → 入口不出现**。GET 的载荷里 `confirm_entry_visible=false`，
 *    POST 直接 400 `CONFIRM_SECOND_IDENTITY_MISSING`，两处说法一致。
 * 3. **不静默改数据**。拒判、身份不成立、写回失败，本产品**一条都不丢**：
 *    条目留在库里、状态停在原地、失败写进错误码与建议动作。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/services/index.ts`
 * 注册的 `MeasurementService`）**没有确认与写回这一层**——它只管测量记录本身。
 * 本模块是院内业务状态变更前的责任边界（见 spec.md §11「开源对照」）。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  buildConfirmPanel,
  resolveConfirmIdentity,
  CONFIRM_SECOND_IDENTITY_FIELD,
  CONFIRM_SECOND_IDENTITY_LABEL,
} from '../confirm/panel.ts';
import type { ConfirmPanelPayload } from '../confirm/panel.ts';
import { buildPlanIdempotencyKey } from '../domain/idempotency.ts';
import type { CaseRecord, PlanEntry, PlanStatus } from '../domain/types.ts';
import { evaluatePromptRules } from '../rules/hints.ts';
import type {
  AuthorizationCatalogView,
  ConsultNoteStateView,
  PromptEvaluationInput,
  SurgeryOrderStateView,
} from '../rules/hints.ts';
import { assertWritable } from '../rules/engine.ts';
import type { ArchiveUidIndex, IdempotencyLedgerView, RuleEvaluation } from '../rules/engine.ts';
import { normalizePlanPayload } from '../writeback/fieldAliases.ts';
import type { NormalizedPlan } from '../writeback/fieldAliases.ts';
import { readJsonBody } from './body.ts';

/** 确认层路由前缀（与方案状态 / 版本链路由同源）。 */
export const CONFIRM_PANEL_PREFIX = '/api/v1/cases/';

/** 确认层的错误码。 */
export const CONFIRM_ERROR_CODES = [
  'CONFIRM_CASE_NOT_FOUND',
  'CONFIRM_PLAN_NOT_FOUND',
  'CONFIRM_ACTOR_MISSING',
  'CONFIRM_NOT_SURGEON',
  'CONFIRM_SECOND_IDENTITY_MISSING',
  'CONFIRM_REJECTED_BY_RULES',
  'CONFIRM_PLAN_STATE_INVALID',
  'CONFIRM_SUBMIT_FAILED',
  'CONFIRM_UNAVAILABLE',
] as const;

export type ConfirmErrorCode = (typeof CONFIRM_ERROR_CODES)[number];

/** 写回投递结果（由调用方注入的实现提供）。 */
export interface ConfirmSubmitResult {
  /** 是否真的发出了出站请求。 */
  sent: boolean;
  /** 队列状态。 */
  queue_state: 'pending' | 'retrying' | 'succeeded' | 'dead';
  /** 队列状态中文标签。 */
  queue_state_label: string;
  /** 真实回执码。 */
  receipt_code: string | null;
  /** 排台系统响应码（没有响应记 0）。 */
  http_status: number;
  /** 失败错误码。 */
  error_code: string | null;
  /** 一句话结论。 */
  message: string;
  /** 建议动作。 */
  action: string;
  /** 失败时可重试。 */
  retryable: boolean;
}

export interface ConfirmPanelHandlerOptions {
  /** 取台次事实（术者工号、住院号、患者标识）。 */
  getCase: (caseId: string) => CaseRecord | undefined;
  /** 取方案条目。 */
  listEntries: (caseId: string, planVersion: number) => PlanEntry[];
  /** 取方案状态。 */
  getPlanState: (caseId: string, planVersion: number) => { status: PlanStatus } | undefined;
  /** 取写回队列行（取不到就是 null）。 */
  getQueueRow?: (
    caseId: string,
    planVersion: number,
  ) => { queue_state: 'pending' | 'retrying' | 'succeeded' | 'dead'; receipt_code?: string | null; last_error_code?: string | null } | undefined;
  /** 记录术者本人确认（审计一行）。 */
  confirmPlan?: (caseId: string, planVersion: number, options: { confirmed_by: string; actor: string; at: string }) => unknown;
  /** 提交写回（入队 + 投递）。 */
  submitForWriteback?: (
    plan: Record<string, unknown>,
    options: { actor: string },
  ) => Promise<ConfirmSubmitResult>;
  /** 幂等台账视图（R9）。 */
  getIdempotencyView?: (caseId: string, planVersion: number) => IdempotencyLedgerView | undefined;
  /** 归档索引（R1 的 UID 存在性校验）。 */
  getArchiveIndex?: () => ArchiveUidIndex | undefined;
  /** 方案卡签名字段位（R6）。方案卡在导出时生成，确认阶段一般还没有。 */
  getSignatureRoles?: (caseId: string, planVersion: number) => string[];
  /** 术前讨论结论回写状态（R2）。 */
  getConsultNoteState?: (caseId: string, planVersion: number) => ConsultNoteStateView | null;
  /** 手术医嘱状态（R4）。 */
  getSurgeryOrderState?: (caseId: string, planVersion: number) => SurgeryOrderStateView | null;
  /** 院内手术授权目录（R8）。 */
  getAuthorizationCatalog?: () => AuthorizationCatalogView | null;
  /** 时钟。 */
  now?: () => string;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload, null, 2));
}

/** 从请求 URL 取查询参数。 */
function queryParam(url: string, key: string): string {
  const questionMark = url.indexOf('?');
  if (questionMark < 0) return '';
  for (const part of url.slice(questionMark + 1).split('&')) {
    const [rawKey, rawValue = ''] = part.split('=');
    if (decodeURIComponent(rawKey) === key) {
      return decodeURIComponent(rawValue.replace(/\+/g, ' ')).trim();
    }
  }
  return '';
}

/**
 * 把版本链上的方案条目装配成**排台契约口径**的方案体。
 *
 * 只取契约内的字段：`PlanEntry` 上还挂着几何快照与依据引用（`geometry` / `basis_refs`），
 * 那些是**本产品内部**的追溯信息，不随写回送出——R7 白名单就是管这件事的。
 */
export function buildPlanPayload(input: {
  case_id: string;
  encounter_no: string;
  plan_version: number;
  status: string;
  confirmed_by: string;
  confirmed_at: string;
  entries: readonly PlanEntry[];
}): Record<string, unknown> {
  return {
    case_id: input.case_id,
    encounter_no: input.encounter_no,
    plan_version: input.plan_version,
    status: input.status,
    confirmed_by: input.confirmed_by,
    confirmed_at: input.confirmed_at,
    idempotency_key: buildPlanIdempotencyKey(input.case_id, input.plan_version),
    entries: input.entries.map((entry) => ({
      param_name: entry.param_name,
      value: entry.value,
      unit: entry.unit,
      tool_name: entry.tool_name,
      study_instance_uid: entry.study_instance_uid,
      series_instance_uid: entry.series_instance_uid,
      sop_instance_uid: entry.sop_instance_uid,
      frame_number: entry.frame_number,
      granularity: entry.granularity,
      note: entry.note,
      measurement_id: entry.measurement_id,
      revision: entry.revision,
    })),
  };
}

/** 组装提示组输入（拿不到的视图一律不传，判「不适用」而不是「不合规」）。 */
function buildPromptInput(options: ConfirmPanelHandlerOptions, caseId: string, planVersion: number): PromptEvaluationInput {
  const input: PromptEvaluationInput = {};
  const consult = options.getConsultNoteState?.(caseId, planVersion);
  if (consult) input.consult_note = consult;
  const order = options.getSurgeryOrderState?.(caseId, planVersion);
  if (order) input.surgery_order = order;
  const roles = options.getSignatureRoles?.(caseId, planVersion);
  if (roles) input.signatures = { roles };
  const catalog = options.getAuthorizationCatalog?.();
  if (catalog) input.authorization_catalog = catalog;
  return input;
}

/** 组装硬拒判组的输入（术者双路径比对 + 身份锚点 + 幂等 + 归档）。 */
function buildRuleInput(options: ConfirmPanelHandlerOptions, input: {
  caseId: string;
  planVersion: number;
  plan: NormalizedPlan;
  rawPayload: Record<string, unknown>;
  actorCode: string;
  caseRecord: CaseRecord;
  patientId: string | null;
  archivePatientId: string | null;
}) {
  return {
    raw_payload: input.rawPayload,
    plan: input.plan,
    case_context: {
      case_id: input.caseId,
      encounter_no: input.caseRecord.encounter_no,
      patient_id: input.patientId,
      surgeon_code: input.caseRecord.surgeon_code,
      // 双路径：确认瞬间的登录工号也要与台次术者一致（裁定 D-01）。
      surgeon_code_at_confirm: input.actorCode,
      archive_patient_id: input.archivePatientId,
    },
    recorded_surgeon: input.caseRecord.surgeon_code,
    ...(options.getIdempotencyView?.(input.caseId, input.planVersion)
      ? { idempotency: options.getIdempotencyView?.(input.caseId, input.planVersion) }
      : {}),
    ...(options.getArchiveIndex?.() ? { archive: options.getArchiveIndex?.() } : {}),
  };
}

/**
 * 生成确认层路由处理器。
 *
 * 返回的函数返回 true 表示「这条请求已处理」。
 */
export function createConfirmPanelHandler(
  options: ConfirmPanelHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => boolean {
  const now = options.now ?? (() => new Date().toISOString());

  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const rawUrl = req.url ?? '';
    if (!rawUrl.startsWith(CONFIRM_PANEL_PREFIX)) {
      return false;
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, 'http://localhost');
    } catch {
      return false;
    }
    const segments = parsed.pathname.split('/');
    // ['', 'api', 'v1', 'cases', '{case_id}', 'plans', '{plan_version}', 'confirm']
    if (segments.length !== 8 || segments[3] !== 'cases' || segments[5] !== 'plans') {
      return false;
    }
    if (segments[7] !== 'confirm') {
      return false;
    }

    const caseId = decodeURIComponent(segments[4] ?? '');
    if (caseId === '') {
      sendJson(res, 400, {
        ok: false,
        error: 'CONFIRM_CASE_ID_MISSING',
        message: '缺台次标识（case_id），无法打开确认层',
      });
      return true;
    }
    const planVersion = Number.parseInt(segments[6] ?? '', 10);
    if (!Number.isInteger(planVersion) || planVersion <= 0) {
      sendJson(res, 400, {
        ok: false,
        error: 'CONFIRM_PLAN_VERSION_INVALID',
        message: `方案版本号必须是正整数，收到的是「${segments[6] ?? ''}」`,
      });
      return true;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      sendJson(res, 405, {
        ok: false,
        error: 'CONFIRM_ROUTE_METHOD_NOT_ALLOWED',
        message: '确认层接口只接受 GET（查看）与 POST（确认）',
      });
      return true;
    }

    const caseRecord = options.getCase(caseId);
    if (!caseRecord) {
      sendJson(res, 404, {
        ok: false,
        error: 'CONFIRM_CASE_NOT_FOUND',
        message: `找不到台次 ${caseId}：确认层要先有台次事实才能核对术者与身份`,
      });
      return true;
    }

    const planState = options.getPlanState(caseId, planVersion);
    if (!planState) {
      sendJson(res, 404, {
        ok: false,
        error: 'CONFIRM_PLAN_NOT_FOUND',
        message: `找不到方案 ${caseId} 第 ${planVersion} 版（该版本尚未登记）`,
      });
      return true;
    }

    const entries = options.listEntries(caseId, planVersion);
    const queueRow = options.getQueueRow?.(caseId, planVersion);

    /** 装配载荷（GET 与 POST 共用同一套口径）。 */
    const buildPayload = (actorCode: string, patientId: string | null): ConfirmPanelPayload => {
      const rawPayload = buildPlanPayload({
        case_id: caseId,
        encounter_no: caseRecord.encounter_no,
        plan_version: planVersion,
        status: 'pending_confirm',
        confirmed_by: actorCode,
        confirmed_at: now(),
        entries,
      });
      let plan: NormalizedPlan;
      try {
        plan = normalizePlanPayload(rawPayload);
      } catch {
        plan = normalizePlanPayload({
          case_id: caseId,
          encounter_no: caseRecord.encounter_no || 'UNKNOWN',
          plan_version: planVersion,
          status: 'pending_confirm',
          entries: [],
        });
      }
      const hard: RuleEvaluation = assertWritable(
        buildRuleInput(options, {
          caseId,
          planVersion,
          plan,
          rawPayload,
          actorCode,
          caseRecord,
          patientId,
          archivePatientId: caseRecord.patient_id ?? null,
        }),
      );
      const prompts = evaluatePromptRules(buildPromptInput(options, caseId, planVersion));

      const payload = buildConfirmPanel({
        case_id: caseId,
        plan_version: planVersion,
        surgeon_code: caseRecord.surgeon_code,
        surgeon_name: caseRecord.surgeon_name,
        actor_code: actorCode,
        encounter_no: caseRecord.encounter_no,
        second_identity: patientId,
        entries,
        plan_status: planState.status,
        queue_state: queueRow?.queue_state ?? null,
        hard,
        prompts,
        receipt_code: queueRow?.receipt_code ?? null,
        error_code: queueRow?.last_error_code ?? null,
      });

      // 写回态：队列事实优先于状态机的默认说法。
      if (queueRow?.queue_state === 'succeeded') {
        payload.writeback.phase = 'written_back';
        payload.writeback.label = '已写回';
        payload.writeback.detail = queueRow.receipt_code
          ? `本版方案已挂回排台业务系统（回执 ${queueRow.receipt_code}）。`
          : '本版方案已挂回排台业务系统（状态由真实写回回执推进）。';
      } else if (queueRow?.queue_state === 'pending' || queueRow?.queue_state === 'retrying') {
        payload.writeback.phase = 'writing';
        payload.writeback.label = '写回中';
        payload.writeback.detail = '已确认并进入写回队列，正在等待排台系统回执；回执到达后状态自动推进。';
      }
      return payload;
    };

    if (method === 'GET') {
      const actorCode = queryParam(rawUrl, 'actor');
      const patientId = queryParam(rawUrl, CONFIRM_SECOND_IDENTITY_FIELD);
      const payload = buildPayload(actorCode, patientId === '' ? null : patientId);
      sendJson(res, 200, payload);
      return true;
    }

    // POST：术者本人确认 → 触发写回。
    return handleConfirm(req, res, {
      caseId,
      planVersion,
      caseRecord,
      entries,
      planStatus: planState.status,
      options,
      now,
    });
  };
}

/** POST 分支：读体 → 校验身份 → 条款复检 → 记录确认 → 触发写回。 */
async function handleConfirm(
  req: IncomingMessage,
  res: ServerResponse,
  context: {
    caseId: string;
    planVersion: number;
    caseRecord: CaseRecord;
    entries: readonly PlanEntry[];
    planStatus: PlanStatus;
    options: ConfirmPanelHandlerOptions;
    now: () => string;
  },
): Promise<void> {
  const { caseId, planVersion, caseRecord, entries, options } = context;
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendJson(res, body.code === 'REQUEST_BODY_TOO_LARGE' ? 413 : 400, {
      ok: false,
      error: body.code,
      message: body.message,
    });
    return;
  }
  const payload = (typeof body.value === 'object' && body.value !== null ? body.value : {}) as Record<
    string,
    unknown
  >;
  const actorCode = String(payload.actor_code ?? '').trim();
  const patientId = String(payload[CONFIRM_SECOND_IDENTITY_FIELD] ?? '').trim();

  // 1. 身份先于条款：工号不是本台次术者 → 当场拒。
  if (actorCode === '') {
    sendJson(res, 400, {
      ok: false,
      error: 'CONFIRM_ACTOR_MISSING',
      message: '确认请求缺当前登录工号（actor_code）：审计要回答「谁在何时确认了这一版」',
    });
    return;
  }
  const identity = resolveConfirmIdentity({
    actor_code: actorCode,
    surgeon_code: caseRecord.surgeon_code,
    second_identity: patientId === '' ? null : patientId,
  });
  if (!identity.can_click) {
    const isSurgeonIssue = identity.notes.some((note) => note.rule_id === 'R3');
    sendJson(res, isSurgeonIssue ? 403 : 400, {
      ok: false,
      error: isSurgeonIssue ? 'CONFIRM_NOT_SURGEON' : 'CONFIRM_SECOND_IDENTITY_MISSING',
      message: identity.disabled_reason,
      identity_notes: identity.notes,
      required_second_identity: isSurgeonIssue
        ? null
        : { field: CONFIRM_SECOND_IDENTITY_FIELD, label: CONFIRM_SECOND_IDENTITY_LABEL },
    });
    return;
  }

  // 2. 方案状态必须是「待确认」或「写回失败」（重试）。
  if (context.planStatus !== 'pending_confirm' && context.planStatus !== 'write_failed') {
    sendJson(res, 409, {
      ok: false,
      error: 'CONFIRM_PLAN_STATE_INVALID',
      message: `方案当前处于「${context.planStatus}」，只有「待确认」或「写回失败」的方案可以确认`,
    });
    return;
  }

  // 3. 条款复检：拒判就一次请求都不发。
  const rawPayload = buildPlanPayload({
    case_id: caseId,
    encounter_no: caseRecord.encounter_no,
    plan_version: planVersion,
    status: 'pending_confirm',
    confirmed_by: actorCode,
    confirmed_at: context.now(),
    entries,
  });
  let plan: NormalizedPlan;
  try {
    plan = normalizePlanPayload(rawPayload);
  } catch (error) {
    sendJson(res, 400, {
      ok: false,
      error: 'CONFIRM_PLAN_PAYLOAD_INVALID',
      message: `方案体无法归一：${error instanceof Error ? error.message : String(error)}`,
    });
    return;
  }
  const evaluation = assertWritable(
    buildRuleInput(options, {
      caseId,
      planVersion,
      plan,
      rawPayload,
      actorCode,
      caseRecord,
      patientId,
      archivePatientId: caseRecord.patient_id ?? null,
    }),
  );
  if (!evaluation.writable) {
    sendJson(res, 409, {
      ok: false,
      error: 'CONFIRM_REJECTED_BY_RULES',
      message: evaluation.message,
      action: evaluation.action,
      rule_set_version: evaluation.rule_set_version,
      rejections: evaluation.rejections.map((finding) => ({
        rule_id: finding.rule_id,
        title: finding.title,
        detail: finding.detail,
        missing_fields: finding.missing_fields,
        error_code: finding.error_code,
        basis_pointers: finding.basis.map((pointer) => pointer.pointer),
        clause_text: finding.basis.map((pointer) => pointer.basis_text).join(' '),
      })),
    });
    return;
  }

  // 4. 记录一行确认审计（术者本人）。
  try {
    options.confirmPlan?.(caseId, planVersion, {
      confirmed_by: actorCode,
      actor: actorCode,
      at: context.now(),
    });
  } catch (error) {
    sendJson(res, 409, {
      ok: false,
      error: 'CONFIRM_PLAN_STATE_INVALID',
      message: `确认未被记录：${error instanceof Error ? error.message : String(error)}`,
    });
    return;
  }

  // 5. 触发写回（入队 + 投递）。写回态由真实回执决定。
  const submit = options.submitForWriteback;
  if (!submit) {
    sendJson(res, 200, {
      ok: true,
      confirmed: true,
      writeback: {
        phase: 'writing',
        label: '写回中',
        detail: '确认已记录；本服务未接入写回队列，方案留在本地等待人工投递。',
        error_code: null,
        retry_available: false,
        receipt_code: null,
      },
    });
    return;
  }

  try {
    const result = await submit(rawPayload, { actor: actorCode });
    const phase =
      result.queue_state === 'succeeded'
        ? 'written_back'
        : result.queue_state === 'dead'
          ? 'write_failed'
          : 'writing';
    sendJson(res, 200, {
      ok: true,
      confirmed: true,
      writeback: {
        phase,
        label: phase === 'written_back' ? '已写回' : phase === 'write_failed' ? '写回失败' : '写回中',
        detail: result.message,
        error_code: result.error_code,
        retry_available: result.retryable,
        receipt_code: result.receipt_code,
      },
      http_status: result.http_status,
      queue_state: result.queue_state,
      queue_state_label: result.queue_state_label,
      action: result.action,
    });
  } catch (error) {
    sendJson(res, 200, {
      ok: true,
      confirmed: true,
      writeback: {
        phase: 'write_failed',
        label: '写回失败',
        detail: `确认已记录，但写回未成功：${error instanceof Error ? error.message : String(error)}`,
        error_code: 'CONFIRM_SUBMIT_FAILED',
        retry_available: true,
        receipt_code: null,
      },
    });
  }
}
