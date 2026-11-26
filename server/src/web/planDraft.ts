/**
 * 保存方案草稿（界面「保存草稿」动作的落点）。
 *
 * - `POST /api/v1/cases/{case_id}/plans/draft` → 把本台次当前量到的测量
 *   登记成一版**草稿**方案（版本链落一行 + 状态登记为「草稿」）。
 *
 * 为什么需要这一条：
 *
 * 术者的工作顺序是「量 → 存 → 议 → 确认」。量完不存，讨论时就没有一个
 * 可以指着说的版本；可版本链此前只有命令行能建，界面里量完只能看着屏幕干等。
 * 这一条把既有能力（`store/planVersionFlow.ts` 的 `submitPlanVersion`）
 * 接到界面上，**不新造一套保存语义**：状态仍是「草稿」，推进到「待确认」
 * 与「已写回」仍由确认层与写回队列按状态机走。
 *
 * 四条纪律：
 *
 * 1. **草稿不写回**：本路由只登记版本，不进写回队列。挂回排台业务系统只有
 *    确认层那一条路（术者本人确认 → 条款复检 → 入队）。
 * 2. **同内容重投幂等**：内容指纹一致时复用当前版本，不新建第二份（同 R9）。
 * 3. **失败不静默**：台次不存在、没量过任何尺寸、操作人工号缺失，都带错误码回。
 * 4. **条目带证据粒度**：草稿里的每条条目都带序列 UID 与层号（缺层号降为序列级），
 *    草稿与正式版本用的是同一套序列化口径。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { buildPlanEntries } from '../domain/planEntry.ts';
import { PlanVersionError } from '../domain/planVersion.ts';
import type { CaseRecord } from '../domain/types.ts';
import type { ArchiveIndex } from '../dicomweb/metadata.ts';
import type { MeasurementRecord } from '../measurements/schema.ts';
import { submitPlanVersion } from '../store/planVersionFlow.ts';
import type { PlanStateStore } from '../store/planStates.ts';
import type { PlanVersionStore } from '../store/planVersions.ts';
import { readJsonBody } from './body.ts';

/** 路由前缀（与确认层、方案状态同源）。 */
export const PLAN_DRAFT_PREFIX = '/api/v1/cases/';

export interface PlanDraftHandlerOptions {
  /** 取台次事实（台次板那份快照）。 */
  getCase: (caseId: string) => CaseRecord | undefined;
  /** 取本台次当前的测量记录（已生效的，不含已撤销的）。 */
  listMeasurements: (caseId: string) => MeasurementRecord[];
  /** 取归档索引（判序列/实例绑定用）。 */
  getArchive: () => ArchiveIndex;
  /** 版本链 store。 */
  versionStore: PlanVersionStore;
  /** 方案状态 store。 */
  stateStore: PlanStateStore;
  /** 当前时间（可注入，便于测试）。 */
  now?: () => string;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload, null, 2));
}

/**
 * 生成「保存草稿」路由处理器。
 *
 * 返回的函数返回 true 表示「这条请求已处理」。
 */
export function createPlanDraftHandler(
  options: PlanDraftHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => boolean {
  const now = options.now ?? (() => new Date().toISOString());

  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const rawUrl = req.url ?? '';
    if (!rawUrl.startsWith(PLAN_DRAFT_PREFIX)) {
      return false;
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, 'http://localhost');
    } catch {
      return false;
    }
    const segments = parsed.pathname.split('/');
    // ['', 'api', 'v1', 'cases', '{case_id}', 'plans', 'draft']
    if (segments.length !== 7 || segments[3] !== 'cases' || segments[5] !== 'plans') {
      return false;
    }
    if (segments[6] !== 'draft') {
      return false;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'POST') {
      sendJson(res, 405, {
        ok: false,
        error: 'PLAN_DRAFT_ROUTE_METHOD_NOT_ALLOWED',
        message: '保存草稿接口只接受 POST',
      });
      return true;
    }

    const caseId = decodeURIComponent(segments[4] ?? '').trim();
    if (caseId === '') {
      sendJson(res, 400, {
        ok: false,
        error: 'PLAN_DRAFT_CASE_ID_MISSING',
        message: '缺台次标识（case_id），无法保存草稿',
      });
      return true;
    }

    // 读体与落库是异步的：先回 true（本请求已受理），结果自己写回响应。
    void handleDraft(req, res, caseId, options, now);
    return true;
  };
}

/** 保存草稿的异步流程。 */
async function handleDraft(
  req: IncomingMessage,
  res: ServerResponse,
  caseId: string,
  options: PlanDraftHandlerOptions,
  now: () => string,
): Promise<void> {
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendJson(res, body.code === 'REQUEST_BODY_TOO_LARGE' ? 413 : 400, {
      ok: false,
      error: body.message,
      code: body.code,
    });
    return;
  }
  const payload = (body.value ?? {}) as { actor_code?: string };
  const actorCode = (payload.actor_code ?? '').trim();
  if (actorCode === '') {
    sendJson(res, 400, {
      ok: false,
      error: 'PLAN_DRAFT_ACTOR_MISSING',
      message: '缺操作人工号（actor_code）：保存草稿要留一行「谁在何时存了哪一版」',
    });
    return;
  }

  const caseRecord = options.getCase(caseId);
  if (!caseRecord) {
    sendJson(res, 404, {
      ok: false,
      error: 'PLAN_DRAFT_CASE_NOT_FOUND',
      message: `找不到台次 ${caseId}：保存草稿要先有台次事实`,
    });
    return;
  }

  const measurements = options.listMeasurements(caseId);
  if (measurements.length === 0) {
    sendJson(res, 400, {
      ok: false,
      error: 'PLAN_DRAFT_NO_MEASUREMENTS',
      message: '本台次还没有量过任何尺寸，没有可保存的草稿',
    });
    return;
  }

  let entries;
  let warnings: Array<{ code: string; message: string; measurement_id?: string }> = [];
  try {
    const built = buildPlanEntries(caseRecord, measurements, options.getArchive());
    entries = built.entries;
    warnings = built.warnings;
  } catch (error) {
    sendJson(res, 400, {
      ok: false,
        error: 'PLAN_DRAFT_BUILD_FAILED',
      message: `方案条目构建失败：${error instanceof Error ? error.message : String(error)}`,
    });
    return;
  }

  try {
    const outcome = submitPlanVersion(
      options.versionStore,
      options.stateStore,
      {
        case_id: caseId,
        entries,
        actor: actorCode,
        at: now(),
      },
      {},
    );
    sendJson(res, outcome.duplicate ? 200 : 201, {
      ok: true,
      case_id: caseId,
      plan_version: outcome.record.plan_version,
      status: outcome.status,
      status_label: outcome.status_label,
      entry_count: outcome.record.entry_count,
      idempotency_key: outcome.idempotency_key,
      duplicate: outcome.duplicate,
      current_version: outcome.current_version,
      saved_by: actorCode,
      saved_at: now(),
      warnings,
    });
  } catch (error) {
    if (error instanceof PlanVersionError) {
      sendJson(res, 409, {
        ok: false,
        error: error.code,
        message: error.message,
      });
      return;
    }
    sendJson(res, 500, {
      ok: false,
      error: 'PLAN_DRAFT_SAVE_FAILED',
      message: `保存草稿失败：${error instanceof Error ? error.message : String(error)}`,
    });
  }
}
