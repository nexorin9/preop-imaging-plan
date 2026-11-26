/**
 * 台次状态查询接口：
 * - `GET /api/v1/cases/{case_id}/state` → 当前状态 + 现在还能推进到哪
 * - `GET /api/v1/cases/{case_id}/state/history` → 状态历史（谁在何时把它推到哪一步）
 *
 * 这两条路由是**只读**的：状态推进由写回队列与业务动作驱动，
 * 不开一条 HTTP 写接口出来让人随手把台次点成「已确认」——
 * 「已确认」只认真实回执，这条闸口不能从界面上绕过去。
 *
 * 路由口径与 `web/jump.ts` 一致：
 * - 命中路径 → 处理并返回 true；
 * - 不是本路由 → 返回 false，交给上层继续匹配；
 * - 台次不存在 → 404 + 可读错误码（不是 500）。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { CASE_STATUS_LABELS, allowedTargets } from '../domain/caseState.ts';
import type { CaseStateStore } from '../store/caseStates.ts';

/** 路由前缀。 */
export const CASE_STATE_PREFIX = '/api/v1/cases/';

export interface CaseStateHandlerOptions {
  /** 取台次状态 store。 */
  getStore: () => CaseStateStore;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload, null, 2));
}

/** 生成台次状态查询接口处理器。 */
export function createCaseStateHandler(
  options: CaseStateHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => boolean {
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const rawUrl = req.url ?? '';
    if (!rawUrl.startsWith(CASE_STATE_PREFIX)) {
      return false;
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl, 'http://localhost');
    } catch {
      return false;
    }

    const segments = parsed.pathname.split('/');
    // ['', 'api', 'v1', 'cases', '{case_id}', 'state' | 'state', 'history']
    if (segments.length < 6 || segments[3] !== 'cases' || segments[5] !== 'state') {
      return false;
    }

    const caseId = decodeURIComponent(segments[4] ?? '');
    if (caseId === '') {
      sendJson(res, 400, {
        error: 'CASE_ID_MISSING',
        message: '缺台次标识（case_id），无法查询台次状态',
      });
      return true;
    }

    const wantsHistory = segments.length === 7 && segments[6] === 'history';
    if (segments.length !== 6 && !wantsHistory) {
      return false;
    }

    const store = options.getStore();
    const state = store.getCaseState(caseId);

    if (wantsHistory) {
      const history = store.listCaseStateHistory({ case_id: caseId });
      sendJson(res, 200, {
        case_id: caseId,
        current_status: state?.status ?? null,
        current_status_label: state ? CASE_STATUS_LABELS[state.status] : null,
        count: history.length,
        history,
      });
      return true;
    }

    if (!state) {
      sendJson(res, 404, {
        error: 'CASE_NOT_FOUND',
        message: `找不到台次 ${caseId}（台次尚未登记，或该台次不在本次取数范围内）`,
      });
      return true;
    }

    const history = store.listCaseStateHistory({ case_id: caseId });
    sendJson(res, 200, {
      case_id: caseId,
      status: state.status,
      status_label: state.status_label,
      updated_at: state.updated_at,
      updated_by: state.updated_by,
      history_count: history.length,
      allowed_transitions: allowedTargets(state.status).map((rule) => ({
        to: rule.to,
        to_label: CASE_STATUS_LABELS[rule.to],
        trigger: rule.trigger,
        trigger_label:
          rule.trigger === 'case_opened'
            ? '打开台次详情'
            : rule.trigger === 'plan_writeback_succeeded'
              ? '方案写回成功（真实回执）'
              : '台次取消',
        roles: [...rule.roles],
        requires_receipt: rule.requires_receipt,
        description: rule.description,
      })),
    });
    return true;
  };
}
