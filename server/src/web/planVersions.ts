/**
 * 方案版本链查询接口（只读）：
 * - `GET /api/v1/cases/{case_id}/plans/versions` → 版本链列表 + 当前版本指针 + 链完整性
 * - `GET /api/v1/cases/{case_id}/plans/versions/{plan_version}` → 某一版明细（条目 + 状态）
 * - `GET /api/v1/cases/{case_id}/plans/versions/diff?from=1&to=2` → 两版差异
 *
 * 三条路由**只读**，与台次 / 方案状态路由同一条纪律：
 * 提交新版本、改版本、撤销版本都是**业务动作**（术者提交、术者撤销），
 * 不开一条 HTTP 写接口出来让人随手把版本链改掉——
 * 版本链一旦能被绕过状态机改写，「这一版是谁提交的、撤销的是哪一版」就查不到了。
 *
 * 与 `web/planState.ts` 的差别：非 GET / HEAD 当场回 405 并带错误码
 * `PLAN_VERSION_ROUTE_READ_ONLY`。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { PLAN_STATUS_LABELS } from '../domain/planState.ts';
import { PlanVersionError } from '../domain/planVersion.ts';
import type { PlanVersionKind, PlanVersionSummary } from '../domain/planVersion.ts';
import type { PlanVersionStore } from '../store/planVersions.ts';

/** 路由前缀（与台次 / 方案状态路由同源）。 */
export const PLAN_VERSION_PREFIX = '/api/v1/cases/';

/** 版本性质中文标签。 */
export const PLAN_VERSION_KIND_LABELS: Record<PlanVersionKind, string> = {
  normal: '新方案',
  cancel: '撤销版',
};

export interface PlanVersionHandlerOptions {
  /** 取版本链 store。 */
  getStore: () => PlanVersionStore;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload, null, 2));
}

/** 版本行 → 界面载荷（状态从 `plan_states` 读，两处状态不重复存）。 */
function toVersionPayload(store: PlanVersionStore, record: PlanVersionSummary, currentVersion: number | undefined) {
  const status = store.readVersionStatus(record.case_id, record.plan_version);
  return {
    plan_version: record.plan_version,
    status: status ?? null,
    status_label: status ? PLAN_STATUS_LABELS[status] : null,
    kind: record.kind,
    kind_label: PLAN_VERSION_KIND_LABELS[record.kind],
    cancel_target_version: record.cancel_target_version,
    entry_count: record.entry_count,
    created_at: record.created_at,
    created_by: record.created_by,
    note: record.note,
    idempotency_key: record.idempotency_key,
    is_current: currentVersion === record.plan_version,
    /** 「这一版比上一版改了什么」；第 1 版没有上一版，值为 null。 */
    diff_from_previous: null as unknown,
  };
}

/** 生成方案版本链查询接口处理器。 */
export function createPlanVersionHandler(
  options: PlanVersionHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => boolean {
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const rawUrl = req.url ?? '';
    if (!rawUrl.startsWith(PLAN_VERSION_PREFIX)) {
      return false;
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl, 'http://localhost');
    } catch {
      return false;
    }

    const segments = parsed.pathname.split('/');
    // ['', 'api', 'v1', 'cases', '{case_id}', 'plans', 'versions', ...]
    if (segments.length < 7 || segments[3] !== 'cases' || segments[5] !== 'plans' || segments[6] !== 'versions') {
      return false;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, {
        error: 'PLAN_VERSION_ROUTE_READ_ONLY',
        message:
          '方案版本链路由只读：提交新版本与撤销版本是术者 / 排台岗的业务动作，' +
          '并按状态机留审计行，不接受手工改写版本链',
      });
      return true;
    }

    const caseId = decodeURIComponent(segments[4] ?? '');
    if (caseId === '') {
      sendJson(res, 400, {
        error: 'PLAN_VERSION_CASE_ID_MISSING',
        message: '缺台次标识（case_id），无法查询方案版本链',
      });
      return true;
    }

    const store = options.getStore();
    const currentVersion = store.getCurrentVersion(caseId);

    // 路由 1：版本链列表。
    if (segments.length === 7) {
      const versions = store.listVersions(caseId);
      sendJson(res, 200, {
        case_id: caseId,
        current_version: currentVersion ?? null,
        count: versions.length,
        versions: versions.map((record, index) => {
          const payload = toVersionPayload(store, record, currentVersion);
          const previous = index > 0 ? versions[index - 1] : undefined;
          if (!previous) return payload;
          // 「这一版比上一版改了什么」——术者在术前讨论里最常问的一句话。
          const diff = store.diffVersions(caseId, previous.plan_version, record.plan_version);
          return {
            ...payload,
            diff_from_previous: {
              from_version: previous.plan_version,
              added: diff.added.length,
              removed: diff.removed.length,
              changed: diff.changed.length,
              unchanged: diff.unchanged_count,
              summary: diff.summary,
              changes: [
                ...diff.changed.map((item) => item.summary),
                ...diff.added.map((item) => item.summary),
                ...diff.removed.map((item) => item.summary),
              ],
            },
          };
        }),
        chain_integrity: store.chainIntegrity(caseId),
      });
      return true;
    }

    // 路由 3：两版差异（?from=1&to=2）。
    if (segments.length === 8 && segments[7] === 'diff') {
      const fromRaw = parsed.searchParams.get('from') ?? '';
      const toRaw = parsed.searchParams.get('to') ?? '';
      const fromVersion = Number.parseInt(fromRaw, 10);
      const toVersion = Number.parseInt(toRaw, 10);
      if (!Number.isInteger(fromVersion) || fromVersion <= 0 || !Number.isInteger(toVersion) || toVersion <= 0) {
        sendJson(res, 400, {
          error: 'PLAN_VERSION_INVALID',
          message: `对比版本差异需要两个正整数版本号（?from=1&to=2），收到的是 from=${fromRaw || '空'} to=${toRaw || '空'}`,
        });
        return true;
      }
      try {
        const diff = store.diffVersions(caseId, fromVersion, toVersion);
        sendJson(res, 200, { case_id: caseId, ...diff });
      } catch (error) {
        if (error instanceof PlanVersionError) {
          sendJson(res, error.code === 'PLAN_VERSION_NOT_FOUND' ? 404 : 400, {
            error: error.code,
            message: error.message,
          });
          return true;
        }
        throw error;
      }
      return true;
    }

    // 路由 2：某一版明细。
    if (segments.length === 8) {
      const planVersion = Number.parseInt(segments[7] ?? '', 10);
      if (!Number.isInteger(planVersion) || planVersion <= 0) {
        sendJson(res, 400, {
          error: 'PLAN_VERSION_INVALID',
          message: `方案版本号必须是正整数，收到的是「${segments[7] ?? ''}」`,
        });
        return true;
      }
      const record = store.getVersion(caseId, planVersion);
      if (!record) {
        sendJson(res, 404, {
          error: 'PLAN_VERSION_NOT_FOUND',
          message: `找不到方案 ${caseId} 第 ${planVersion} 版（该版本尚未提交）`,
        });
        return true;
      }
      sendJson(res, 200, {
        case_id: caseId,
        ...toVersionPayload(store, record, currentVersion),
        entries: store.listEntries(caseId, planVersion),
      });
      return true;
    }

    return false;
  };
}
