/**
 * 幂等台账查询接口（只读）：
 * - `GET /api/v1/cases/{case_id}/plans/idempotency` → 这一台次的幂等台账
 *   （每个幂等键的首次提交结果、投递次数、首次回执码与确认时间）
 *
 * 界面用它回答术者最常问的一句话：
 * **「刚才那次提交到底成没成？我再点一次会不会多出一份方案？」**
 *
 * 路由**只读**，与台次 / 方案状态 / 版本链路由同一条纪律：
 * 占键、补回执、释放占用都是业务动作，不开一条 HTTP 写接口让人随手改台账。
 * 非 GET / HEAD 当场回 405 并带错误码 `PLAN_IDEMPOTENCY_ROUTE_READ_ONLY`。
 *
 * 与 `web/planVersions.ts` 的路径分工：
 * 版本链路由管 `/plans/versions…`，本路由管 `/plans/idempotency`，
 * 两者的第 7 段不同，不会互相吞掉。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { describeIdempotencyKey } from '../domain/idempotency.ts';
import type { PlanIdempotencyStore } from '../store/planIdempotency.ts';

/** 路由前缀（与台次 / 方案状态 / 版本链路由同源）。 */
export const PLAN_IDEMPOTENCY_PREFIX = '/api/v1/cases/';

export interface PlanIdempotencyHandlerOptions {
  /** 取幂等台账 store。 */
  getStore: () => PlanIdempotencyStore;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload, null, 2));
}

/** 生成幂等台账查询接口处理器。 */
export function createPlanIdempotencyHandler(
  options: PlanIdempotencyHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => boolean {
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const rawUrl = req.url ?? '';
    if (!rawUrl.startsWith(PLAN_IDEMPOTENCY_PREFIX)) {
      return false;
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl, 'http://localhost');
    } catch {
      return false;
    }

    const segments = parsed.pathname.split('/');
    // ['', 'api', 'v1', 'cases', '{case_id}', 'plans', 'idempotency']
    if (segments.length !== 7 || segments[3] !== 'cases' || segments[5] !== 'plans') {
      return false;
    }
    if (segments[6] !== 'idempotency') {
      return false;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, {
        error: 'PLAN_IDEMPOTENCY_ROUTE_READ_ONLY',
        message:
          '幂等台账路由只读：占用幂等键、补写回执与释放占用都是业务动作，' +
          '不接受手工改写台账',
      });
      return true;
    }

    const caseId = decodeURIComponent(segments[4] ?? '');
    if (caseId === '') {
      sendJson(res, 400, {
        error: 'PLAN_IDEMPOTENCY_CASE_ID_MISSING',
        message: '缺台次标识（case_id），无法查询幂等台账',
      });
      return true;
    }

    const store = options.getStore();
    const rows = store.listPlansByCase(caseId);
    sendJson(res, 200, {
      case_id: caseId,
      count: rows.length,
      /** 这一台次上有几份方案（幂等键维度）——同键重投后应当仍然是 1。 */
      plan_count: rows.length,
      ledger: rows.map((row) => {
        let firstResult: unknown = null;
        if (row.result_json) {
          try {
            firstResult = JSON.parse(row.result_json);
          } catch {
            firstResult = null;
          }
        }
        return {
          idempotency_key: row.idempotency_key,
          idempotency_key_label: describeIdempotencyKey(row.idempotency_key),
          plan_version: row.plan_version,
          claim_state: row.claim_state,
          /** 这个键被投递了几次（首次 + 重复）。 */
          submission_count: row.submission_count,
          first_seen_at: row.first_seen_at,
          last_seen_at: row.last_seen_at,
          completed_at: row.completed_at,
          submitted_by: row.submitted_by,
          receipt_code: row.receipt_code,
          confirmed_by: row.confirmed_by,
          confirmed_at: row.confirmed_at,
          first_result: firstResult,
        };
      }),
    });
    return true;
  };
}
