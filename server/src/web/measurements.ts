/**
 * 视口测量写接口（T46）：术者在影像上量出来的数，落到**带版本链**的测量记录里。
 *
 * 三件事，一个接口群：
 *
 * - `POST /api/v1/measurements`：**新画一条**测量。坐标是**毫米**（像素→毫米的换算
 *   发生在视口内，见 domain/types.ts 的口径说明），服务端只做纯几何与校验。
 * - `PUT /api/v1/measurements/{id}`：**重画**一条已完成的测量。同一个 measurement_id，
 *   revision 递增，**旧版快照保留可回查**（`GET .../revisions`）——
 *   「刚才那版量的是哪里」在术前讨论里经常要翻出来对。
 * - `GET /api/v1/measurements?case_id=…`：列出台次的测量，供视口把已画的测量画回画面。
 *
 * 为什么重画不覆盖：术前讨论经常要回看「术者一开始量的是哪一段」。
 * 覆盖式改写会让这件事查无对证；版本链把它留在库里，代价只是一行快照。
 *
 * 失败口径：
 * - 请求不合法（缺字段、点数不足、单位非法）→ 400 + 错误码 + 可读原因；
 * - 几何不可判定（点重合、零长度线段）→ 400 + `GEOMETRY_*` 错误码，**不产生 NaN 测值**；
 * - 重复标识 → 409（同一 measurement_id 不覆盖，走重画接口）。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import type { MeasurementRecord, Point, ToolName } from '../domain/types.ts';
import { GeometryError } from '../measurements/geometry.ts';
import { createMeasurementRecord, validateMeasurementRecord } from '../measurements/schema.ts';
import { MeasurementStore, MeasurementStoreError } from '../measurements/store.ts';
import type { StoredMeasurement } from '../measurements/store.ts';
import { readJsonBody } from './body.ts';

/** 测量接口前缀。 */
export const MEASUREMENTS_PATH = '/api/v1/measurements';

export interface MeasurementRoutesOptions {
  /** 测量存储（默认新建一个，落在 `PREOP_DB_PATH` 指向的库文件）。 */
  store?: MeasurementStore;
  /** 生成测量标识（测试可注入固定值）。 */
  nextMeasurementId?: () => string;
}

/** 请求体里的测量字段。 */
interface MeasurementBody {
  case_id?: string;
  measurement_id?: string;
  tool_name?: string;
  points?: Point[];
  unit?: string;
  param_name?: string;
  study_instance_uid?: string;
  reference_series_uid?: string;
  sop_instance_uid?: string;
  frame_number?: number;
  created_by?: string;
}

/** 默认测量标识：M + 时间戳 + 随机后缀（同一毫秒内不会撞）。 */
function defaultMeasurementId(): string {
  return `M${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

/** 把存储里的测量转成回给界面的载荷。 */
function toPayload(stored: StoredMeasurement): Record<string, unknown> {
  const record = stored.record;
  return {
    ok: true,
    measurement_id: record.measurement_id,
    case_id: stored.case_id,
    tool_name: record.tool_name,
    param_name: record.param_name,
    unit: record.unit,
    points: record.points,
    length: record.length ?? null,
    shortest_diameter: record.shortest_diameter ?? null,
    longest_diameter: record.longest_diameter ?? null,
    study_instance_uid: record.study_instance_uid ?? null,
    reference_series_uid: record.reference_series_uid ?? null,
    sop_instance_uid: record.sop_instance_uid ?? null,
    frame_number: record.frame_number ?? null,
    revision: record.revision,
    created_by: record.created_by,
    created_at: record.created_at,
    updated_at: stored.updated_at,
    status: stored.status,
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload, null, 2));
}

/**
 * 生成测量路由。
 *
 * 返回的函数返回 true 表示「这条请求已处理」。
 */
export function createMeasurementRoutes(
  options: MeasurementRoutesOptions = {},
): (req: IncomingMessage, res: ServerResponse) => boolean {
  const store = options.store ?? new MeasurementStore();
  const nextId = options.nextMeasurementId ?? defaultMeasurementId;

  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const url = (req.url ?? '').split('?')[0] ?? '';
    if (!url.startsWith(MEASUREMENTS_PATH)) {
      return false;
    }
    const rest = url.slice(MEASUREMENTS_PATH.length);
    const method = req.method ?? 'GET';

    // GET /api/v1/measurements?case_id=…
    if (rest === '' && method === 'GET') {
      const caseId = (queryParam(req.url ?? '', 'case_id') ?? '').trim();
      const includeRemoved = (queryParam(req.url ?? '', 'include_removed') ?? '').trim() === 'true';
      if (caseId === '') {
        sendJson(res, 400, { ok: false, error: '缺少 case_id 参数（台次号）' });
        return true;
      }
      const items = store
        .listMeasurements(caseId, { includeRemoved })
        .map((stored) => toPayload(stored));
      sendJson(res, 200, { ok: true, case_id: caseId, measurement_count: items.length, measurements: items });
      return true;
    }

    // GET /api/v1/measurements/{id}/revisions
    const revisionsMatch = /^\/([^/]+)\/revisions$/.exec(rest);
    if (revisionsMatch && method === 'GET') {
      const measurementId = decodeURIComponent(revisionsMatch[1] as string);
      if (!store.has(measurementId)) {
        sendJson(res, 404, { ok: false, error: `测量 ${measurementId} 不存在`, code: 'MEASUREMENT_NOT_FOUND' });
        return true;
      }
      const revisions = store.listRevisions(measurementId);
      sendJson(res, 200, {
        ok: true,
        measurement_id: measurementId,
        revision_count: revisions.length,
        current_revision: store.getStored(measurementId).record.revision,
        revisions: revisions.map((revision) => ({
          revision: revision.revision,
          actor: revision.actor,
          changed_at: revision.changed_at,
          tool_name: revision.payload.tool_name,
          unit: revision.payload.unit,
          points: revision.payload.points,
          length: revision.payload.length ?? null,
          shortest_diameter: revision.payload.shortest_diameter ?? null,
          longest_diameter: revision.payload.longest_diameter ?? null,
        })),
      });
      return true;
    }

    // POST /api/v1/measurements（新画一条）
    if (rest === '' && method === 'POST') {
      void handleCreate({ req, res, store, nextId });
      return true;
    }

    // PUT /api/v1/measurements/{id}（重画）
    const putMatch = /^\/([^/]+)$/.exec(rest);
    if (putMatch && method === 'PUT') {
      const measurementId = decodeURIComponent(putMatch[1] as string);
      void handleUpdate({ req, res, store, measurementId });
      return true;
    }

    sendJson(res, 405, {
      ok: false,
      error: `该路径不支持 ${method}`,
      code: 'MEASUREMENT_ROUTE_NOT_SUPPORTED',
    });
    return true;
  };
}

/** 取查询参数。 */
function queryParam(url: string, key: string): string | undefined {
  const questionMark = url.indexOf('?');
  if (questionMark < 0) return undefined;
  for (const part of url.slice(questionMark + 1).split('&')) {
    const [rawKey, rawValue = ''] = part.split('=');
    if (decodeURIComponent(rawKey) === key) {
      return decodeURIComponent(rawValue.replace(/\+/g, ' '));
    }
  }
  return undefined;
}

/** 新画一条测量。 */
async function handleCreate(context: {
  req: IncomingMessage;
  res: ServerResponse;
  store: MeasurementStore;
  nextId: () => string;
}): Promise<void> {
  const { req, res, store, nextId } = context;
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendJson(res, body.code === 'REQUEST_BODY_TOO_LARGE' ? 413 : 400, {
      ok: false,
      error: body.message,
      code: body.code,
    });
    return;
  }
  const input = body.value as MeasurementBody;

  const caseId = (input.case_id ?? '').trim();
  if (caseId === '') {
    sendJson(res, 400, { ok: false, error: '缺台次号（case_id）', code: 'CASE_ID_MISSING' });
    return;
  }
  const tool = (input.tool_name ?? '').trim() as ToolName;
  const createdBy = (input.created_by ?? '').trim();
  if (createdBy === '') {
    sendJson(res, 400, { ok: false, error: '缺操作人工号（created_by）', code: 'ACTOR_MISSING' });
    return;
  }
  const measurementId = (input.measurement_id ?? '').trim() || nextId();

  try {
    const record = createMeasurementRecord({
      measurement_id: measurementId,
      tool_name: tool,
      points: (input.points ?? []) as Point[],
      unit: input.unit ?? 'mm',
      param_name: input.param_name,
      study_instance_uid: input.study_instance_uid,
      reference_series_uid: input.reference_series_uid,
      sop_instance_uid: input.sop_instance_uid,
      frame_number: input.frame_number,
      created_by: createdBy,
    });
    const validation = validateMeasurementRecord(record);
    if (!validation.ok) {
      sendJson(res, 400, {
        ok: false,
        error: `测量记录不合法：${validation.issues.map((i) => `${i.field}（${i.message}）`).join('；')}`,
        code: 'MEASUREMENT_INVALID',
        issues: validation.issues,
      });
      return;
    }
    const stored = store.addMeasurement({ case_id: caseId, record, actor: createdBy });
    sendJson(res, 201, toPayload(stored));
  } catch (error) {
    if (error instanceof GeometryError) {
      sendJson(res, 400, { ok: false, error: error.message, code: error.code });
      return;
    }
    if (error instanceof MeasurementStoreError) {
      sendJson(res, error.code === 'MEASUREMENT_DUPLICATE' ? 409 : 400, {
        ok: false,
        error: error.message,
        code: error.code,
      });
      return;
    }
    sendJson(res, 500, { ok: false, error: String(error) });
  }
}

/** 重画一条测量：revision 递增，旧版保留。 */
async function handleUpdate(context: {
  req: IncomingMessage;
  res: ServerResponse;
  store: MeasurementStore;
  measurementId: string;
}): Promise<void> {
  const { req, res, store, measurementId } = context;
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendJson(res, body.code === 'REQUEST_BODY_TOO_LARGE' ? 413 : 400, {
      ok: false,
      error: body.message,
      code: body.code,
    });
    return;
  }
  const input = body.value as MeasurementBody;
  const actor = (input.created_by ?? '').trim();

  try {
    const stored = store.updateMeasurement(
      measurementId,
      {
        tool_name: input.tool_name ? (input.tool_name as ToolName) : undefined,
        points: input.points as Point[] | undefined,
        unit: input.unit,
        param_name: input.param_name,
        study_instance_uid: input.study_instance_uid,
        reference_series_uid: input.reference_series_uid,
        sop_instance_uid: input.sop_instance_uid,
        frame_number: input.frame_number,
      },
      actor,
    );
    const previous = store.getPreviousRevision(measurementId);
    sendJson(res, 200, {
      ...toPayload(stored),
      // 旧版可回查：重画之后仍然查得到上一版量的是哪里。
      previous_revision: previous
        ? {
            revision: previous.revision,
            points: previous.payload.points,
            length: previous.payload.length ?? null,
          }
        : null,
    });
  } catch (error) {
    if (error instanceof GeometryError) {
      sendJson(res, 400, { ok: false, error: error.message, code: error.code });
      return;
    }
    if (error instanceof MeasurementStoreError) {
      const status = error.code === 'MEASUREMENT_NOT_FOUND' ? 404 : 400;
      sendJson(res, status, { ok: false, error: error.message, code: error.code });
      return;
    }
    sendJson(res, 500, { ok: false, error: String(error) });
  }
}

/** 供测试与 CLI 复用：把一条记录直接写进 store（不做 HTTP）。 */
export function addMeasurementRecord(
  store: MeasurementStore,
  caseId: string,
  record: MeasurementRecord,
  actor: string,
): StoredMeasurement {
  return store.addMeasurement({ case_id: caseId, record, actor });
}
