/**
 * 方案状态查询接口：
 * - `GET /api/v1/cases/{case_id}/plans/{plan_version}/state` → 当前状态 + 现在还能推进到哪
 * - `GET /api/v1/cases/{case_id}/plans/{plan_version}/state/history` → 状态历史（谁在何时把它推到哪一步）
 *
 * 这两条路由是**只读**的，与台次状态路由同一条纪律：
 * 状态推进由业务动作与写回队列驱动，不开一条 HTTP 写接口出来让人随手把方案点成「已写回」。
 * 「已写回」只认写回客户端拿到的 2xx / 409 真实回执，这条闸口不能从界面上绕过去。
 *
 * 与 `web/caseState.ts` 的一处刻意差别：非 GET / HEAD 的请求**当场回 405**
 * 并带错误码 `PLAN_STATE_ROUTE_READ_ONLY`，而不是像台次状态路由那样照常返回只读载荷。
 * 方案级的「已写回」是最不该被随手点出来的一个状态，宁可把「这条路不通」写死在路由里。
 *
 * 路由口径与 `web/caseState.ts` 一致：
 * - 命中路径 → 处理并返回 true；
 * - 不是本路由 → 返回 false，交给上层继续匹配；
 * - 版本不存在 → 404 + 可读错误码（不是 500）。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { PLAN_STATUS_LABELS, allowedPlanTargets } from '../domain/planState.ts';
import type { PlanStateStore } from '../store/planStates.ts';

/** 路由前缀（与台次状态路由同源，台次号在前、版本在后）。 */
export const PLAN_STATE_PREFIX = '/api/v1/cases/';

export interface PlanStateHandlerOptions {
  /** 取方案状态 store。 */
  getStore: () => PlanStateStore;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload, null, 2));
}

/** 生成方案状态查询接口处理器。 */
export function createPlanStateHandler(
  options: PlanStateHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => boolean {
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const rawUrl = req.url ?? '';
    if (!rawUrl.startsWith(PLAN_STATE_PREFIX)) {
      return false;
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl, 'http://localhost');
    } catch {
      return false;
    }

    const segments = parsed.pathname.split('/');
    // ['', 'api', 'v1', 'cases', '{case_id}', 'plans', '{plan_version}', 'state' | 'state', 'history']
    if (segments.length < 8 || segments[3] !== 'cases' || segments[5] !== 'plans') {
      return false;
    }
    if (segments[7] !== 'state') {
      return false;
    }

    // 只读路由：写方法当场拒绝，不给「靠 POST 改状态」留缝。
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, {
        error: 'PLAN_STATE_ROUTE_READ_ONLY',
        message:
          '方案状态路由只读：推进方案状态由业务动作与写回队列驱动，' +
          '「已写回」只认写回客户端拿到的真实回执（2xx / 409），不接受手工置位',
      });
      return true;
    }

    const caseId = decodeURIComponent(segments[4] ?? '');
    if (caseId === '') {
      sendJson(res, 400, {
        error: 'PLAN_CASE_ID_MISSING',
        message: '缺台次标识（case_id），无法查询方案状态',
      });
      return true;
    }

    const planVersion = Number.parseInt(segments[6] ?? '', 10);
    if (!Number.isInteger(planVersion) || planVersion <= 0) {
      sendJson(res, 400, {
        error: 'PLAN_VERSION_INVALID',
        message: `方案版本号必须是正整数，收到的是「${segments[6] ?? ''}」`,
      });
      return true;
    }

    const wantsHistory = segments.length === 9 && segments[8] === 'history';
    if (segments.length !== 8 && !wantsHistory) {
      return false;
    }

    const store = options.getStore();
    const state = store.getPlanState(caseId, planVersion);

    if (wantsHistory) {
      const history = store.listPlanStateHistory({
        case_id: caseId,
        plan_version: planVersion,
      });
      sendJson(res, 200, {
        case_id: caseId,
        plan_version: planVersion,
        current_status: state?.status ?? null,
        current_status_label: state ? PLAN_STATUS_LABELS[state.status] : null,
        count: history.length,
        history,
      });
      return true;
    }

    if (!state) {
      sendJson(res, 404, {
        error: 'PLAN_NOT_FOUND',
        message: `找不到方案 ${caseId} 第 ${planVersion} 版（该版本尚未登记）`,
      });
      return true;
    }

    const history = store.listPlanStateHistory({
      case_id: caseId,
      plan_version: planVersion,
    });
    sendJson(res, 200, {
      case_id: caseId,
      plan_version: planVersion,
      status: state.status,
      status_label: state.status_label,
      idempotency_key: state.idempotency_key,
      updated_at: state.updated_at,
      updated_by: state.updated_by,
      history_count: history.length,
      allowed_transitions: allowedPlanTargets(state.status).map((rule) => ({
        to: rule.to,
        to_label: PLAN_STATUS_LABELS[rule.to],
        trigger: rule.trigger,
        trigger_label: rule.description,
        roles: [...rule.roles],
        receipt_kind: rule.receipt_kind,
        requires_confirmation: rule.requires_confirmation,
        description: rule.description,
      })),
    });
    return true;
  };
}
