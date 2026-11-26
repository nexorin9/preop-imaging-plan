/**
 * 归档影像预检接口：台次板点开一台手术时，先问一次「这台的影像现在能不能用」。
 *
 * 这个接口存在的理由是**归档故障不能长成 5xx**：
 * - 归档 401 / 403 / 超时 / 网络中断，是**业务状态**（这台手术的影像没就绪），
 *   不是本服务的程序错误。让它走 5xx 会让浏览器把它当系统挂了，
 *   界面也就只剩一句「出错了」，术者分不清「系统坏了」和「这台手术没有片子」；
 * - 因此本接口对归档类失败一律回 **200 + 结构化降级载荷**（ok=false，带错误码、
 *   徽标、建议动作、影响范围、最后一次成功检索时间），让界面按徽标渲染；
 * - 只有**请求本身不合法**（缺住院号）才回 400。
 *
 * 载荷字段与 degradation.ts 的台次影像状态一一对应，界面不另造口径。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { CaseImagingTracker, NO_ARCHIVE_MESSAGE } from '../dicomweb/degradation.ts';
import type { CaseImagingState, ImagingReadiness } from '../dicomweb/degradation.ts';
import { DicomwebError } from '../dicomweb/errors.ts';
import { StudyQuery } from '../dicomweb/query.ts';
import { silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';

/** 预检接口路径。 */
export const ARCHIVE_PREFLIGHT_PATH = '/api/v1/archive/preflight';

/** 一条序列的就绪情况（界面按序列渲染「可用 / 归档未就绪」）。 */
export interface PreflightSeries {
  series_instance_uid: string;
  modality?: string;
  series_description?: string;
  usable: boolean;
  archive_ready: boolean;
  declared_instances?: number;
  retrieved_instances: number;
  /** 不可用原因（中文）。 */
  reason?: string;
}

/** 预检响应载荷。 */
export interface ArchivePreflightPayload {
  /** 归档侧是否可用（false = 降级，界面渲染徽标而不是报错页）。 */
  ok: boolean;
  case_id: string;
  encounter_no: string;
  /** 住院号映射出的归档 PatientID。 */
  archive_patient_id?: string;
  readiness: ImagingReadiness;
  code?: string;
  message: string;
  action: string;
  retryable: boolean;
  scope: 'this_case' | 'all_cases';
  badge: string;
  tone: 'error' | 'warning' | 'neutral';
  detail: string;
  /** 最后一次成功检索到影像的时间（失败时保留）。 */
  last_successful_at?: string;
  last_failure_at?: string;
  /** 逐次检查的摘要。 */
  studies: Array<{
    study_instance_uid: string;
    series_total: number;
    series_usable: number;
    series_not_ready: number;
  }>;
  /** 归档未就绪的序列（不按它们做测量）。 */
  not_ready_series: PreflightSeries[];
  /** 取数失败的序列（单条失败不拖垮整次装载）。 */
  failed_series: Array<{ series_instance_uid: string; code: string; message: string }>;
  /** 补充说明（例如「有 N 条序列归档未就绪」）。 */
  notice?: string;
}

export interface ArchivePreflightOptions {
  /** 归档检索编排（默认新建一个）。 */
  query?: StudyQuery;
  /** 台次影像状态跟踪器（默认新建一个）。 */
  tracker?: CaseImagingTracker;
  logger?: StructuredLogger;
  /** 取当前时间（测试可注入）。 */
  now?: () => string;
}

/** 从请求 URL 里取查询参数。 */
function queryParam(url: string, key: string): string | undefined {
  const questionMark = url.indexOf('?');
  if (questionMark < 0) {
    return undefined;
  }
  for (const part of url.slice(questionMark + 1).split('&')) {
    const [rawKey, rawValue = ''] = part.split('=');
    if (decodeURIComponent(rawKey) === key) {
      return decodeURIComponent(rawValue.replace(/\+/g, ' '));
    }
  }
  return undefined;
}

/** 把台次影像状态转成响应载荷。 */
function stateToPayload(
  state: CaseImagingState,
  extra: Partial<ArchivePreflightPayload> = {},
): ArchivePreflightPayload {
  return {
    ok: state.readiness === 'ready',
    case_id: state.case_id,
    encounter_no: state.encounter_no,
    readiness: state.readiness,
    code: state.code,
    message: state.message,
    action: state.action,
    retryable: state.retryable,
    scope: state.scope,
    badge: state.badge,
    tone: state.tone,
    detail: state.detail,
    last_successful_at: state.last_successful_at,
    last_failure_at: state.last_failure_at,
    studies: [],
    not_ready_series: [],
    failed_series: [],
    ...extra,
  };
}

/**
 * 生成预检路由处理器。
 *
 * 返回的函数返回 true 表示「这条请求已处理」，调用方直接返回即可。
 */
export function createArchivePreflightHandler(
  options: ArchivePreflightOptions = {},
): (req: IncomingMessage, res: ServerResponse) => boolean {
  const query = options.query ?? new StudyQuery({ logger: options.logger ?? silentLogger });
  const tracker = options.tracker ?? new CaseImagingTracker({ logger: options.logger ?? silentLogger });
  const logger = options.logger ?? silentLogger;

  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const url = req.url ?? '';
    if (!url.startsWith(ARCHIVE_PREFLIGHT_PATH)) {
      return false;
    }
    if (req.method && req.method !== 'GET') {
      res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '该接口只接受 GET' }));
      return true;
    }

    const encounterNo = (queryParam(url, 'encounter_no') ?? '').trim();
    if (encounterNo === '') {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '缺少 encounter_no 参数（住院号）' }));
      return true;
    }
    const caseId = (queryParam(url, 'case_id') ?? '').trim() || `encounter:${encounterNo}`;

    void handlePreflight({ req, res, query, tracker, logger, encounterNo, caseId });
    return true;
  };
}

/** 预检主流程：成功给就绪状态，失败给降级载荷——两种情况都是 200。 */
async function handlePreflight(context: {
  req: IncomingMessage;
  res: ServerResponse;
  query: StudyQuery;
  tracker: CaseImagingTracker;
  logger: StructuredLogger;
  encounterNo: string;
  caseId: string;
}): Promise<void> {
  const { req, res, query, tracker, logger, encounterNo, caseId } = context;

  const send = (status: number, payload: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload, null, 2));
  };

  try {
    const found = await query.searchStudies(encounterNo);
    if (found.studies.length === 0) {
      // 归档里确实没有这次住院的影像：空态，不是故障。
      const state = tracker.recordFailure(
        caseId,
        encounterNo,
        new DicomwebError('DICOMWEB_NOT_FOUND', { message: NO_ARCHIVE_MESSAGE }),
      );
      send(200, stateToPayload(state, { archive_patient_id: found.archivePatientId }));
      return;
    }

    const studies: ArchivePreflightPayload['studies'] = [];
    const notReadySeries: PreflightSeries[] = [];
    const failedSeries: ArchivePreflightPayload['failed_series'] = [];
    let usableSeries = 0;

    for (const study of found.studies) {
      try {
        const loaded = await query.loadStudyMetadata(study.studyInstanceUid, { caseId });
        let notReady = 0;
        for (const series of loaded.organized.series) {
          if (series.usable) {
            usableSeries += 1;
            continue;
          }
          if (!series.archiveReady) {
            notReady += 1;
            notReadySeries.push({
              series_instance_uid: series.seriesInstanceUid,
              modality: series.modality,
              series_description: series.seriesDescription,
              usable: false,
              archive_ready: false,
              declared_instances: series.declaredInstances,
              retrieved_instances: series.retrievedInstances,
              reason: series.unusableReason,
            });
          }
        }
        for (const failure of loaded.aggregate.failedSeries) {
          failedSeries.push({
            series_instance_uid: failure.seriesInstanceUid,
            code: failure.code,
            message: failure.message,
          });
        }
        studies.push({
          study_instance_uid: study.studyInstanceUid,
          series_total: loaded.organized.series.length,
          series_usable: loaded.organized.usableCount,
          series_not_ready: notReady,
        });
      } catch (error) {
        // 整次检查装载失败：记成该次检查的失败，不影响其它检查。
        const described = tracker.recordFailure(caseId, encounterNo, error);
        logger.warn('archive_preflight_study_failed', {
          study_instance_uid: study.studyInstanceUid,
          code: described.code,
        });
        failedSeries.push({
          series_instance_uid: study.studyInstanceUid,
          code: described.code ?? 'DICOMWEB_NETWORK',
          message: described.message,
        });
      }
    }

    const state = tracker.recordSuccess(caseId, encounterNo);
    const notice =
      notReadySeries.length > 0
        ? `有 ${notReadySeries.length} 条序列归档未就绪，已从可选序列中排除，暂不按它们做测量`
        : undefined;
    const readiness: ImagingReadiness = usableSeries > 0 ? 'ready' : 'not_ready';
    send(
      200,
      stateToPayload(
        {
          ...state,
          readiness,
          message:
            usableSeries > 0
              ? `已取回归档影像，${usableSeries} 条序列可用于术前测量`
              : '本次台次的归档序列暂不可用于测量，原因见序列清单',
          badge: usableSeries > 0 ? '影像就绪' : '影像未就绪',
          tone: usableSeries > 0 ? 'neutral' : 'warning',
        },
        {
          archive_patient_id: found.archivePatientId,
          studies,
          not_ready_series: notReadySeries,
          failed_series: failedSeries,
          notice,
        },
      ),
    );
  } catch (error) {
    // 检索本身失败（401 / 403 / 404 / 超时 / 网络）：降级载荷，状态码仍是 200。
    const state = tracker.recordFailure(caseId, encounterNo, error);
    logger.warn('archive_preflight_degraded', {
      case_id: caseId,
      code: state.code,
      scope: state.scope,
    });
    send(200, stateToPayload(state));
  }
}
