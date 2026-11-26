/**
 * 视口取帧接口：把归档影像的**一层**送到浏览器画布（T46）。
 *
 * 视口区是本界面唯一的主角，术者在这里看片、量尺寸。它要三样东西：
 * 1. **有哪些序列、每条序列有哪些层**（先选序列，再选层）；
 * 2. **某一层的像素**（画布贴图）；
 * 3. **这一层的几何事实**（像素间距、行列数、层号、序列 UID）——
 *    缺了像素间距就没法把像素换算成毫米，测量就没有单位。
 *
 * 为什么由服务端代取像素：归档通常只对院内网开放，且令牌只发往受信归档根
 * （见 dicomweb/auth.ts）。浏览器直连归档等于把令牌散到每个客户端，
 * 也会让「哪个客户端读哪次检查」查不清。所以浏览器只跟本服务说话，
 * 本服务代取——凭据仍只从环境变量读，且只发往受信根。
 *
 * 失败口径与归档预检一致：**归档类失败回 200 + 降级载荷**（带错误码、徽标、
 * 建议动作），只有请求本身不合法才回 400。理由见 web/archive.ts 的开篇说明：
 * 归档故障不是本服务的程序错误，回 5xx 会让界面只剩一句「出错了」。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { DicomwebClient } from '../dicomweb/client.ts';
import { describeFailure, fetchRenderedWithFallback } from '../dicomweb/degradation.ts';
import { getNumber, getNumberArray, getString, parseInstanceRecord } from '../dicomweb/metadata.ts';
import type { RawRecord } from '../dicomweb/metadata.ts';
import { StudyQuery } from '../dicomweb/query.ts';
import { silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';

/** 序列清单接口路径。 */
export const ARCHIVE_SERIES_PATH = '/api/v1/archive/series';

/** 取帧接口路径。 */
export const ARCHIVE_FRAME_PATH = '/api/v1/archive/frame';

/** 一层影像在界面上的清单项。 */
export interface FrameListItem {
  sop_instance_uid: string;
  /** 实例号（归档里的 InstanceNumber）。 */
  instance_number: number | null;
  /** 视口层号（1 起）；缺 InstanceNumber 时按序兜底。 */
  frame_number: number;
}

/** 一条可用序列在界面上的样子。 */
export interface SeriesListItem {
  series_instance_uid: string;
  study_instance_uid: string;
  modality?: string;
  series_description?: string;
  rows?: number;
  columns?: number;
  /** 像素间距（DICOM 顺序 [行, 列]）。 */
  pixel_spacing?: number[];
  /** 可用于测量（可调起且归档已就绪）。 */
  usable: boolean;
  /** 归档是否就绪（取回实例数达到归档声明数）。 */
  archive_ready: boolean;
  /** 不可用原因（中文）。 */
  reason?: string;
  /** 该序列的层清单（按层号升序）。 */
  frames: FrameListItem[];
}

/** 序列清单载荷。 */
export interface ArchiveSeriesPayload {
  ok: boolean;
  case_id: string;
  encounter_no: string;
  archive_patient_id?: string;
  series: SeriesListItem[];
  series_count: number;
  /** 归档类失败时的错误码与界面呈现。 */
  code?: string;
  message: string;
  badge: string;
  tone: 'error' | 'warning' | 'neutral';
  action: string;
  detail: string;
}

/** 取帧载荷。 */
export interface ArchiveFramePayload {
  ok: boolean;
  study_instance_uid: string;
  series_instance_uid: string;
  sop_instance_uid: string;
  /** 视口层号。 */
  frame_number: number;
  instance_number: number | null;
  rows: number | null;
  columns: number | null;
  /** 像素间距（DICOM 顺序 [行, 列]）。 */
  pixel_spacing: number[] | null;
  window_center?: number;
  window_width?: number;
  modality?: string;
  series_description?: string;
  /** 取像素走的是哪条路：rendered（整实例渲染）/ frames（逐层取）。 */
  source: 'rendered' | 'frames';
  /** 是否走了退化路径。 */
  degraded: boolean;
  note?: string;
  /** 像素的 MIME 类型。 */
  content_type: string;
  /** 像素字节数。 */
  byte_length: number;
  /** 像素的 base64（浏览器解成图片后贴到画布）。 */
  image_base64: string;
  /** 归档类失败时的错误码与界面呈现。 */
  code?: string;
  message: string;
  badge: string;
  tone: 'error' | 'warning' | 'neutral';
  action: string;
  detail: string;
}

export interface ArchiveFrameOptions {
  /** 归档检索编排（序列清单用）。 */
  query?: StudyQuery;
  /** 归档出站客户端（取像素与实例元数据用）。 */
  client?: DicomwebClient;
  logger?: StructuredLogger;
  /**
   * 序列清单装载完成后的回调。
   *
   * 用途：跳转定位与绑定判定要核的是「界面**实际调起**的那份归档」，
   * 不是样例文件里的那份。回调把真装载到的序列与层清单交出去，
   * 由调用方转成归档索引（`buildArchiveIndexFromSeries`）。
   */
  onSeriesLoaded?: (payload: {
    case_id: string;
    encounter_no: string;
    series: SeriesListItem[];
  }) => void;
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

/** 把错误翻成界面呈现（与归档预检同一口径）。 */
function degradedPayload(error: unknown): {
  code: string;
  message: string;
  badge: string;
  tone: 'error' | 'warning' | 'neutral';
  action: string;
  detail: string;
} {
  const described = describeFailure(error);
  return {
    code: described.code,
    message: described.message,
    badge: described.presentation.badge,
    tone: described.presentation.tone,
    action: described.action,
    detail: described.presentation.detail,
  };
}

/**
 * 生成视口取数路由（序列清单 + 取帧）。
 *
 * 返回的函数返回 true 表示「这条请求已处理」。
 */
export function createArchiveFrameHandlers(
  options: ArchiveFrameOptions = {},
): (req: IncomingMessage, res: ServerResponse) => boolean {
  const query = options.query ?? new StudyQuery({ logger: options.logger ?? silentLogger });
  const client = options.client ?? new DicomwebClient({ logger: options.logger ?? silentLogger });
  const logger = options.logger ?? silentLogger;

  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const url = req.url ?? '';

    if (url.startsWith(ARCHIVE_SERIES_PATH)) {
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
      void handleSeries({
        res,
        query,
        logger,
        encounterNo,
        caseId,
        onSeriesLoaded: options.onSeriesLoaded,
      });
      return true;
    }

    if (url.startsWith(ARCHIVE_FRAME_PATH)) {
      if (req.method && req.method !== 'GET') {
        res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '该接口只接受 GET' }));
        return true;
      }
      const studyUid = (queryParam(url, 'study') ?? '').trim();
      const seriesUid = (queryParam(url, 'series') ?? '').trim();
      const sopUid = (queryParam(url, 'sop') ?? '').trim();
      const frameRaw = (queryParam(url, 'frame') ?? '').trim();
      if (studyUid === '' || seriesUid === '' || sopUid === '') {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({ ok: false, error: '缺少 study / series / sop 参数（归档三元组）' }),
        );
        return true;
      }
      const frameNumber = Number.parseInt(frameRaw, 10);
      if (!Number.isFinite(frameNumber) || frameNumber < 1) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'frame 参数必须是正整数（视口层号）' }));
        return true;
      }
      void handleFrame({
        res,
        client,
        logger,
        studyUid,
        seriesUid,
        sopUid,
        frameNumber,
      });
      return true;
    }

    return false;
  };
}

/** 序列清单：走检索编排，把归档整理后的序列与层清单交给界面。 */
async function handleSeries(context: {
  res: ServerResponse;
  query: StudyQuery;
  logger: StructuredLogger;
  encounterNo: string;
  caseId: string;
  onSeriesLoaded?: (payload: {
    case_id: string;
    encounter_no: string;
    series: SeriesListItem[];
  }) => void;
}): Promise<void> {
  const { res, query, logger, encounterNo, caseId, onSeriesLoaded } = context;

  const send = (status: number, payload: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload, null, 2));
  };

  try {
    const found = await query.searchStudies(encounterNo);
    if (found.studies.length === 0) {
      send(
        200,
        {
          ok: false,
          case_id: caseId,
          encounter_no: encounterNo,
          series: [],
          series_count: 0,
          code: 'DICOMWEB_NOT_FOUND',
          message: '本次住院没有可调起的归档影像，请确认检查是否已完成归档。',
          badge: '暂无归档影像',
          tone: 'neutral',
          action: '确认检查是否已完成归档，或改用其它检查',
          detail: '归档检索返回空清单',
        } satisfies ArchiveSeriesPayload,
      );
      return;
    }

    const series: SeriesListItem[] = [];
    for (const study of found.studies) {
      let loaded;
      try {
        loaded = await query.loadStudyMetadata(study.studyInstanceUid, { caseId });
      } catch (error) {
        logger.warn('archive_series_study_failed', {
          study_instance_uid: study.studyInstanceUid,
          code: describeFailure(error).code,
        });
        continue;
      }
      for (const block of loaded.aggregate.preLoadData) {
        const summary = block.summary;
        const organized = loaded.organized.series.find(
          (item) => item.seriesInstanceUid === block.seriesInstanceUid,
        );
        const frames: FrameListItem[] = block.instances
          .filter((instance) => Boolean(instance.sopInstanceUid))
          .map((instance, index) => ({
            sop_instance_uid: instance.sopInstanceUid as string,
            instance_number: instance.instanceNumber ?? null,
            frame_number: instance.frameNumber ?? instance.instanceNumber ?? index + 1,
          }))
          .sort((a, b) => a.frame_number - b.frame_number);
        series.push({
          series_instance_uid: block.seriesInstanceUid,
          study_instance_uid: loaded.studyInstanceUid,
          modality: summary.modality,
          series_description: summary.seriesDescription,
          rows: summary.rows,
          columns: summary.columns,
          pixel_spacing: summary.pixelSpacing,
          usable: organized?.usable ?? false,
          archive_ready: organized?.archiveReady ?? false,
          reason: organized?.unusableReason,
          frames,
        });
      }
    }

    const usable = series.filter((item) => item.usable);
    // 真装载到的序列清单交出去：跳转定位与绑定判定按这份归档核，
    // 不按样例文件里那份核（样例里没有的序列，在真归档里是有的）。
    onSeriesLoaded?.({ case_id: caseId, encounter_no: encounterNo, series });
    send(
      200,
      {
        ok: usable.length > 0,
        case_id: caseId,
        encounter_no: encounterNo,
        archive_patient_id: found.archivePatientId,
        series,
        series_count: series.length,
        message:
          usable.length > 0
            ? `已取回归档影像，${usable.length} 条序列可用于术前测量`
            : '本次台次的归档序列暂不可用于测量，原因见序列清单',
        badge: usable.length > 0 ? '影像就绪' : '影像未就绪',
        tone: usable.length > 0 ? 'neutral' : 'warning',
        action: usable.length > 0 ? '选择序列与层开始量测' : '确认检查是否已完成归档',
        detail: `共 ${series.length} 条序列`,
      } satisfies ArchiveSeriesPayload,
    );
  } catch (error) {
    const degraded = degradedPayload(error);
    logger.warn('archive_series_degraded', { case_id: caseId, code: degraded.code });
    send(
      200,
      {
        ok: false,
        case_id: caseId,
        encounter_no: encounterNo,
        series: [],
        series_count: 0,
        ...degraded,
      } satisfies ArchiveSeriesPayload,
    );
  }
}

/** 取一帧：元数据 + 像素。 */
async function handleFrame(context: {
  res: ServerResponse;
  client: DicomwebClient;
  logger: StructuredLogger;
  studyUid: string;
  seriesUid: string;
  sopUid: string;
  frameNumber: number;
}): Promise<void> {
  const { res, client, logger, studyUid, seriesUid, sopUid, frameNumber } = context;

  const send = (status: number, payload: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload, null, 2));
  };

  try {
    const raw = (await client.fetchInstanceMetadata(studyUid, seriesUid, sopUid)) as RawRecord;
    const instance = parseInstanceRecord(raw);
    const rendered = await fetchRenderedWithFallback(client, {
      studyUid,
      seriesUid,
      sopUid,
      frameNumber,
    });

    const pixelSpacing = getNumberArray(raw, 'pixelSpacing');
    const windowCenter = getNumberArray(raw, 'windowCenter');
    const windowWidth = getNumberArray(raw, 'windowWidth');

    send(
      200,
      {
        ok: true,
        study_instance_uid: studyUid,
        series_instance_uid: seriesUid,
        sop_instance_uid: sopUid,
        frame_number: frameNumber,
        instance_number: instance.instanceNumber ?? null,
        rows: getNumber(raw, 'rows') ?? null,
        columns: getNumber(raw, 'columns') ?? null,
        pixel_spacing: pixelSpacing ?? null,
        window_center: windowCenter?.[0],
        window_width: windowWidth?.[0],
        modality: getString(raw, 'modality'),
        series_description: getString(raw, 'seriesDescription'),
        source: rendered.source,
        degraded: rendered.degraded,
        note: rendered.note,
        content_type: rendered.contentType,
        byte_length: rendered.byteLength,
        image_base64: Buffer.from(rendered.bytes).toString('base64'),
        message: rendered.degraded
          ? '已取回归档像素，但走的是退化路径（画面可用，窗宽窗位可能与归档预设不同）'
          : '已取回归档像素',
        badge: rendered.degraded ? '影像已就绪（退化取像素）' : '影像已就绪',
        tone: 'neutral',
        action: '继续量测',
        detail: `层号 ${frameNumber}`,
      } satisfies ArchiveFramePayload,
    );
  } catch (error) {
    const degraded = degradedPayload(error);
    logger.warn('archive_frame_degraded', {
      series_instance_uid: seriesUid,
      frame_number: frameNumber,
      code: degraded.code,
    });
    send(
      200,
      {
        ok: false,
        study_instance_uid: studyUid,
        series_instance_uid: seriesUid,
        sop_instance_uid: sopUid,
        frame_number: frameNumber,
        instance_number: null,
        rows: null,
        columns: null,
        pixel_spacing: null,
        source: 'rendered',
        degraded: true,
        content_type: 'application/octet-stream',
        byte_length: 0,
        image_base64: '',
        ...degraded,
      } satisfies ArchiveFramePayload,
    );
  }
}
