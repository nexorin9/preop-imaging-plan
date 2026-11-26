/**
 * 审计查询接口（**只读**）：
 * - `GET /api/v1/cases/{case_id}/audit` → 该台次的审计可读视图（谁 / 何时 / 依据哪条序列 / 哪一版）
 * - `GET /api/v1/audit?action=…&actor=…&event=…` → 按动作类别或操作人查
 * - `GET /api/v1/audit/series-ref?study=…&series=…&sop=…&frame=…` → 解析一条序列引用三元组
 *
 * 为什么是只读：审计表**只追加**（`store/audit.ts` 的表上挂了不可改不可删的触发器）。
 * 开一条能改审计的 HTTP 接口，等于把「审计可被改」这件事从数据库层挪到应用层——
 * 内审最怕的就是这一条。
 *
 * 与状态路由同一条纪律：非 GET / HEAD 的请求**当场回 405**，
 * 带错误码 `AUDIT_ROUTE_READ_ONLY`，不给「靠 POST 改审计」留缝。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { AUDIT_ACTION_LABELS, AUDIT_EVENT_LABELS, isAuditAction, isAuditEvent } from '../domain/audit.ts';
import type { AuditAction, AuditEvent } from '../domain/audit.ts';
import { buildCaseVersionChain } from '../domain/auditView.ts';
import type { VersionStatusInput } from '../domain/auditView.ts';
import type { PlanVersionSummary } from '../domain/planVersion.ts';
import type { AuditStore } from '../store/audit.ts';

export const AUDIT_CASE_PREFIX = '/api/v1/cases/';
export const AUDIT_GLOBAL_PATH = '/api/v1/audit';
export const AUDIT_SERIES_REF_ROUTE = '/api/v1/audit/series-ref';

export interface AuditHandlerOptions {
  /** 取审计 store。 */
  getStore: () => AuditStore;
  /**
   * 取某台次的方案版本链（版本 / 条目数 / 幂等键 …）。
   *
   * 缺省时版本链为空数组——**不猜**。版本链的真源是版本表，
   * 审计表答不了「这一版有几条条目」。
   */
  getVersions?: (caseId: string) => PlanVersionSummary[];
  /** 取某台次各版的状态（`store/planStates.ts` 的 `listPlanStates`）。 */
  getStatuses?: (caseId: string) => VersionStatusInput[];
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload, null, 2));
}

/**
 * 生成审计查询接口处理器。
 *
 * 命中路径 → 处理并返回 true；不是本路由 → 返回 false，交给上层继续匹配。
 */
export function createAuditHandler(
  options: AuditHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => boolean {
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const rawUrl = req.url ?? '';
    if (!rawUrl.startsWith('/api/v1/')) {
      return false;
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl, 'http://localhost');
    } catch {
      return false;
    }

    const method = (req.method ?? 'GET').toUpperCase();

    // 序列引用解析路由（审计可读视图里那条「可点击」的链接）。
    if (parsed.pathname === AUDIT_SERIES_REF_ROUTE) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, {
          error: 'AUDIT_ROUTE_READ_ONLY',
          message: '审计路由只读：序列引用解析不改变任何状态',
        });
        return true;
      }
      const study = (parsed.searchParams.get('study') ?? '').trim();
      const series = (parsed.searchParams.get('series') ?? '').trim();
      const sop = (parsed.searchParams.get('sop') ?? '').trim();
      const frameRaw = parsed.searchParams.get('frame');
      const frame = frameRaw === null || frameRaw === '' ? null : Number.parseInt(frameRaw, 10);

      if (series === '') {
        sendJson(res, 400, {
          error: 'AUDIT_SERIES_REF_INCOMPLETE',
          message: '序列引用缺 series_instance_uid：无法定位到归档序列',
        });
        return true;
      }

      const missing: string[] = [];
      if (study === '') missing.push('study_instance_uid');
      if (sop === '') missing.push('sop_instance_uid');
      const frameValid = frame !== null && Number.isInteger(frame);
      if (!frameValid) missing.push('frame_number');

      const granularity =
        missing.length === 0 ? 'instance' : series === '' ? 'unbound' : 'series';
      sendJson(res, 200, {
        study_instance_uid: study === '' ? null : study,
        series_instance_uid: series,
        sop_instance_uid: sop === '' ? null : sop,
        frame_number: frameValid ? frame : null,
        granularity,
        granularity_label: granularity === 'instance' ? '实例级' : granularity === 'series' ? '序列级' : '待补',
        missing_fields: missing,
        note:
          granularity === 'instance'
            ? `可定位到序列 ${series} 的第 ${frame} 层`
            : granularity === 'series'
              ? `只能定位到序列 ${series}（缺 ${missing.join('、')}），定位精度降为序列级`
              : `引用不完整（缺 ${missing.join('、')}），该条依据尚未绑定到具体序列或实例`,
      });
      return true;
    }

    // 全局审计查询：/api/v1/audit?action=…&actor=…&event=…
    if (parsed.pathname === AUDIT_GLOBAL_PATH) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, {
          error: 'AUDIT_ROUTE_READ_ONLY',
          message: '审计路由只读：审计表只追加，不提供任何改写入口',
        });
        return true;
      }

      const actionRaw = parsed.searchParams.get('action');
      const eventRaw = parsed.searchParams.get('event');
      const actor = (parsed.searchParams.get('actor') ?? '').trim();

      if (actionRaw !== null && !isAuditAction(actionRaw)) {
        sendJson(res, 400, {
          error: 'AUDIT_ACTION_INVALID',
          message: `未登记的审计动作类别「${actionRaw}」；可选：${Object.keys(AUDIT_ACTION_LABELS).join(' / ')}`,
        });
        return true;
      }
      if (eventRaw !== null && !isAuditEvent(eventRaw)) {
        sendJson(res, 400, {
          error: 'AUDIT_EVENT_INVALID',
          message: `未登记的审计事件「${eventRaw}」；可选：${Object.keys(AUDIT_EVENT_LABELS).join(' / ')}`,
        });
        return true;
      }

      const store = options.getStore();
      const records = store.list({
        ...(actionRaw !== null ? { action: actionRaw as AuditAction } : {}),
        ...(eventRaw !== null ? { event: eventRaw as AuditEvent } : {}),
        ...(actor !== '' ? { actor } : {}),
      });
      sendJson(res, 200, {
        filter: {
          action: actionRaw,
          event: eventRaw,
          actor: actor === '' ? null : actor,
        },
        count: records.length,
        records,
      });
      return true;
    }

    // 台次审计：/api/v1/cases/{case_id}/audit
    const segments = parsed.pathname.split('/');
    // ['', 'api', 'v1', 'cases', '{case_id}', 'audit']
    if (segments.length < 6 || segments[3] !== 'cases' || segments[5] !== 'audit') {
      return false;
    }
    if (segments.length !== 6) {
      return false;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, {
        error: 'AUDIT_ROUTE_READ_ONLY',
        message: '审计路由只读：审计表只追加，不提供任何改写入口',
      });
      return true;
    }

    const caseId = decodeURIComponent(segments[4] ?? '');
    if (caseId === '') {
      sendJson(res, 400, {
        error: 'AUDIT_CASE_ID_MISSING',
        message: '缺台次标识（case_id），无法查询审计',
      });
      return true;
    }

    const store = options.getStore();
    const trail = store.buildCaseTrail(caseId);

    // 方案版本链视图：版本 / 状态 / 确认人 / 条目数 / 写回回执。
    // 「哪一版是谁确认的、挂回去没有」这一问，审计行与版本表各答一半，
    // 这里合成一张表——内审不用自己去两个地方对。
    const versions = options.getVersions?.(caseId) ?? [];
    const statuses = options.getStatuses?.(caseId) ?? [];
    const versionChain = buildCaseVersionChain({
      versions,
      auditRecords: store.listByCase(caseId),
      statuses,
    });

    sendJson(res, 200, {
      ...trail,
      // 时间线是倒序的（最近在前）；`timeline` 由 `buildCaseTrail` 给出，
      // 这里额外把「版本链」一并挂上，便于界面一个接口拿全。
      order: 'desc',
      version_chain: versionChain,
    });
    return true;
  };
}
