/**
 * 台次板接口：`GET /api/v1/cases?date=YYYY-MM-DD`
 *
 * 台次板是术者每天第一眼看到的页面，所以这个接口回答三件事：
 *
 * 1. **今天有哪些台次**（来自三种取数形态之一，归一成同一个 `CaseRecord`）；
 * 2. **每一台走到哪一步了**（徽标：未开始 / 测量中 / 待确认 / 已写回 / 写回失败 / 已取消，
 *    判定口径见 `domain/caseBadge.ts`——**只来自状态机与真实写回回执**）；
 * 3. **这些数据是从哪来的、新不新**（顶部标注当前来源与最后成功刷新时间）。
 *
 * 三条纪律（与 `web/archive.ts` 的预检接口同一口径）：
 *
 * - **取不到台次不是 5xx**：来源不可达是**业务状态**（信息科还没开权限 / 排台接口挂了），
 *   本接口一律回 **200 + 结构化降级载荷**（ok=false，带错误码、徽标、建议动作、
 *   不可达起始时间），界面据此渲染「数据源不可达」而不是一句「出错了」；
 * - **保留上一份快照**：来源不可达时继续显示上一次成功取到的台次，
 *   并在顶部标注「数据源不可达，时间 hh:mm」——术者至少还能看到今天有哪些台次，
 *   不会因为一次抖动就变成空白板；
 * - **降级行不静默丢**：源里读不出来的行进 `degraded` 列表（行号 + 原因 + 错误码），
 *   台次板顶部显示降级条数。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/services/index.ts`）
 * 是单机 PACS 查看器，**没有台次列表**——它只管当前这一份检查的显示。
 * 本模块新建的是「院内排台业务 + 影像测量」的接缝：
 * 台次事实来自排台系统（三路取数），影像事实来自归档，方案事实来自本产品。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import { deriveCaseBadge, mergeCaseStatusFacts } from '../domain/caseBadge.ts';
import type { CaseBadge } from '../domain/caseBadge.ts';
import { CASE_STATUS_LABELS } from '../domain/caseState.ts';
import { PLAN_STATUS_LABELS } from '../domain/planState.ts';
import type { CaseRecord } from '../domain/types.ts';
import type { CaseDateRange, CaseFetchOutcome, CaseSourceRestriction } from '../adapters/types.ts';
import type { CaseFetchAttempt } from '../adapters/caseSources.ts';
import { CASE_SOURCE_LABELS } from '../adapters/caseSources.ts';
import { silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';
import type { CaseImagingState } from '../dicomweb/degradation.ts';

/** 台次板接口路径。 */
export const CASE_BOARD_PATH = '/api/v1/cases';

/** 台次板行上的归档状态（来自影像就绪跟踪器）。 */
export interface CaseBoardArchive {
  /** ready 可测量 / not_ready 取不到或取不全 / no_archive 归档里确实没有 / unknown 尚未检查。 */
  readiness: 'ready' | 'not_ready' | 'no_archive' | 'unknown';
  /** 徽标文案。 */
  badge: string;
  /** 呈现基调（界面徽标类名）。 */
  tone: 'info' | 'warning' | 'danger' | 'muted';
  /** 一句说明（空态与未检查时都写清下一步动作）。 */
  note: string;
}

/** 台次板的一行。 */
export interface CaseBoardRow {
  case_id: string;
  encounter_no: string;
  body_part: string;
  /** 排台时间（ISO8601）。 */
  scheduled_at: string;
  /** 当日时刻（`HH:mm`），表格显示用。 */
  scheduled_time: string;
  surgeon_code: string;
  surgeon_name: string;
  dept_code: string;
  operation_level: string;
  /** 合并后的台次状态（排台系统侧 + 本产品状态机，取更靠后的一档）。 */
  case_status: string;
  case_status_label: string;
  /** 徽标（五态 + 已取消）：只来自状态机与真实写回回执。 */
  badge: CaseBadge;
  /** 当前方案版本号（没有方案时为 null）。 */
  plan_version: number | null;
  /** 当前方案状态。 */
  plan_status: string | null;
  plan_status_label: string | null;
  /** 当前版本的方案条目数。 */
  entry_count: number;
  /** 归档可调起情况。 */
  archive: CaseBoardArchive;
  /** 本行的补充提醒（降级、缺绑定等）；没有则空串。 */
  note: string;
}

/** 台次板载荷。 */
export interface CaseBoardPayload {
  /** 是否取到了台次（false = 全部来源不可用，界面渲染降级态）。 */
  ok: boolean;
  /** 当前生效的来源（不可用时为 null）。 */
  source: string | null;
  /** 当前生效来源的中文名。 */
  source_label: string;
  /** 最后一次**成功**刷新的时间；还没成功过为 null。 */
  refreshed_at: string | null;
  /** 本次取数时间。 */
  fetched_at: string | null;
  /** 取数窗口。 */
  range: CaseDateRange;
  /** 排台日（YYYY-MM-DD）。 */
  day: string;
  /** 台次行（按排台时间升序，同一时间按台次号排，顺序稳定）。 */
  cases: CaseBoardRow[];
  /** 降级行（不静默丢）。 */
  degraded: Array<{ row_number: number; code: string; reason: string }>;
  /** 降级行条数。 */
  degraded_count: number;
  /** 这一路是否整体受限。 */
  source_restricted: boolean;
  /** 受限说明（不受限时为 null）。 */
  restriction: CaseSourceRestriction | null;
  /** 数据源不可达时的标注（不可达起始时间 + 说明 + 徽标）。 */
  unreachable: {
    since: string;
    message: string;
    badge: string;
    tone: 'danger' | 'warning';
  } | null;
  /** 每一路尝试的结果（谁成功、谁受限）。 */
  attempts: CaseFetchAttempt[];
  /** 台次条数。 */
  case_count: number;
}

/** 未检查归档时的默认标注。 */
const ARCHIVE_UNKNOWN: CaseBoardArchive = {
  readiness: 'unknown',
  badge: '归档未检查',
  tone: 'muted',
  note: '尚未检查该台次的归档影像，点开台次即检查',
};

/** 从排台时间里取当日时刻（`HH:mm`）。 */
function scheduledTimeOf(scheduledAt: string): string {
  const match = /T(\d{2}:\d{2})/.exec(scheduledAt);
  return match?.[1] ?? '';
}

/** 已知台次状态的中文标签；认不出就原样显示（不猜）。 */
function caseStatusLabel(status: string): string {
  const labels = CASE_STATUS_LABELS as Record<string, string>;
  return labels[status] ?? status;
}

/** 已知方案状态的中文标签；认不出就原样显示。 */
function planStatusLabel(status: string | null): string | null {
  if (status === null) return null;
  const labels = PLAN_STATUS_LABELS as Record<string, string>;
  return labels[status] ?? status;
}

/** 影像就绪状态 → 台次板行上的归档标注。 */
function archiveStateOf(state: CaseImagingState | undefined): CaseBoardArchive {
  if (!state) return { ...ARCHIVE_UNKNOWN };
  if (state.readiness === 'ready') {
    return {
      readiness: 'ready',
      badge: state.badge || '影像就绪',
      tone: 'info',
      note: state.detail || '归档影像已取回，可进入测量',
    };
  }
  if (state.readiness === 'no_archive') {
    return {
      readiness: 'no_archive',
      badge: '无归档影像',
      tone: 'muted',
      note: state.message,
    };
  }
  return {
    readiness: 'not_ready',
    badge: state.badge || '影像未就绪',
    tone: state.tone === 'neutral' ? 'muted' : state.tone === 'warning' ? 'warning' : 'danger',
    note: state.detail || state.message,
  };
}

/**
 * 把台次记录 + 状态事实拼成台次板的一行。
 *
 * 徽标的三个输入全部是**事实**：合并后的台次状态、当前方案状态、真实写回回执码。
 * 回执码的取法：先看方案状态历史里进入「已写回」那一条的 `receipt_code`，
 * 没有再看台次状态历史里进入「已确认」那一条的 `receipt_code`；
 * 排台系统侧直接标了 `confirmed` 的台次，源本身就是权威，不另带回执码。
 */
export function buildCaseBoardRow(input: {
  record: CaseRecord;
  productCaseStatus?: string | null;
  planVersion?: number | null;
  planStatus?: string | null;
  receiptCode?: string | null;
  entryCount?: number;
  imaging?: CaseImagingState | undefined;
}): CaseBoardRow {
  const record = input.record;
  const caseStatus = mergeCaseStatusFacts(record.status, input.productCaseStatus ?? null);
  const sourceConfirmed = (record.status ?? '').trim() === 'confirmed';
  const badge = deriveCaseBadge({
    case_status: caseStatus,
    plan_status: input.planStatus ?? null,
    receipt_code: input.receiptCode ?? null,
    confirmed_by_source: sourceConfirmed,
  });

  return {
    case_id: record.case_id,
    encounter_no: record.encounter_no,
    body_part: record.body_part,
    scheduled_at: record.scheduled_at,
    scheduled_time: scheduledTimeOf(record.scheduled_at ?? ''),
    surgeon_code: record.surgeon_code,
    surgeon_name: record.surgeon_name,
    dept_code: record.dept_code,
    operation_level: record.operation_level,
    case_status: caseStatus,
    case_status_label: caseStatusLabel(caseStatus),
    badge,
    plan_version: input.planVersion ?? null,
    plan_status: input.planStatus ?? null,
    plan_status_label: planStatusLabel(input.planStatus ?? null),
    entry_count: input.entryCount ?? 0,
    archive: archiveStateOf(input.imaging),
    note: badge.note,
  };
}

/** 排序：排台时间升序；同一时间按台次号升序（顺序稳定，便于对照与快照）。 */
function sortRows(rows: CaseBoardRow[]): CaseBoardRow[] {
  return [...rows].sort((left, right) => {
    if (left.scheduled_at !== right.scheduled_at) {
      return left.scheduled_at < right.scheduled_at ? -1 : 1;
    }
    return left.case_id < right.case_id ? -1 : left.case_id > right.case_id ? 1 : 0;
  });
}

/** 台次板服务的依赖（都可注入，便于单测与替身）。 */
export interface CaseBoardServiceOptions {
  /** 取台次（默认走三路接力，见 `adapters/caseSources.ts`）。 */
  fetchCases?: (range: CaseDateRange) => Promise<CaseFetchOutcome>;
  /** 读本产品台次状态（台次状态机）。 */
  getCaseState?: (caseId: string) => { status: string } | undefined;
  /** 读台次状态历史（取写回回执码）。 */
  listCaseStateHistory?: (caseId: string) => Array<{ to_status: string; receipt_code: string | null }>;
  /** 取当前方案版本号。 */
  getCurrentPlanVersion?: (caseId: string) => number | undefined;
  /** 读方案状态（方案状态机）。 */
  getPlanState?: (caseId: string, planVersion: number) => { status: string } | undefined;
  /** 读方案状态历史（取写回回执码）。 */
  listPlanStateHistory?: (
    caseId: string,
    planVersion: number,
  ) => Array<{ to_status: string; receipt_code: string | null }>;
  /** 读当前版本的方案条目数。 */
  countPlanEntries?: (caseId: string, planVersion: number) => number;
  /** 读影像就绪状态。 */
  getImagingState?: (caseId: string) => CaseImagingState | undefined;
  /** 取当前时间。 */
  now?: () => string;
  logger?: StructuredLogger;
}

/**
 * 台次板服务。
 *
 * 保留**最后一次成功取数**的快照：来源不可达时继续显示它，
 * 并在载荷里标注「数据源不可达，时间 hh:mm」。这是院内现场最要紧的一条——
 * 排台接口抖一下，术者今天的台次列表不该整块消失。
 */
export class CaseBoardService {
  private readonly options: CaseBoardServiceOptions;
  private readonly logger: StructuredLogger;
  private readonly now: () => string;
  /** 最后一次成功取数的结果与时间。 */
  private lastSuccess: { records: CaseRecord[]; refreshedAt: string } | null = null;
  /** 来源不可达的起始时间。 */
  private unreachableSince: string | null = null;

  constructor(options: CaseBoardServiceOptions = {}) {
    this.options = options;
    this.logger = options.logger ?? silentLogger;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** 取台次板。 */
  async load(day: string, range: CaseDateRange): Promise<CaseBoardPayload> {
    const fetchCases = this.options.fetchCases;
    if (!fetchCases) {
      throw new Error('台次板服务缺少取数实现（fetchCases）');
    }

    const outcome = await fetchCases(range);
    const fetchedAt = this.now();
    let records: CaseRecord[] = [];
    let degraded = outcome.result?.degraded ?? [];
    let ok = outcome.ok;

    if (outcome.ok && outcome.result) {
      records = outcome.result.cases;
      degraded = outcome.result.degraded;
      this.lastSuccess = { records, refreshedAt: fetchedAt };
      this.unreachableSince = null;
    } else {
      // 来源不可达：保留上一份快照，不让板子整块空白。
      this.unreachableSince = this.unreachableSince ?? fetchedAt;
      records = this.lastSuccess?.records ?? [];
      this.logger.warn('case_board_source_unreachable', {
        since: this.unreachableSince,
        attempts: outcome.attempts.length,
        kept_cases: records.length,
      });
    }

    const rows = sortRows(
      records.map((record) => {
        const productCaseStatus = this.options.getCaseState?.(record.case_id)?.status ?? null;
        const planVersion = this.options.getCurrentPlanVersion?.(record.case_id) ?? null;
        const planStatus =
          planVersion === null
            ? null
            : (this.options.getPlanState?.(record.case_id, planVersion)?.status ?? null);
        const receiptCode = this.resolveReceiptCode(record.case_id, planVersion);
        const entryCount =
          planVersion === null ? 0 : (this.options.countPlanEntries?.(record.case_id, planVersion) ?? 0);
        return buildCaseBoardRow({
          record,
          productCaseStatus,
          planVersion,
          planStatus,
          receiptCode,
          entryCount,
          imaging: this.options.getImagingState?.(record.case_id),
        });
      }),
    );

    const restriction = outcome.restriction ?? null;
    const unreachable =
      !ok && restriction
        ? {
            since: this.unreachableSince ?? fetchedAt,
            message: restriction.message,
            badge: restriction.badge,
            tone: restriction.scope === 'all_cases' ? ('danger' as const) : ('warning' as const),
          }
        : null;

    return {
      ok,
      source: outcome.source,
      source_label: outcome.source
        ? (CASE_SOURCE_LABELS[outcome.source] ?? outcome.source)
        : '（无可用来源）',
      refreshed_at: this.lastSuccess?.refreshedAt ?? null,
      fetched_at: fetchedAt,
      range,
      day,
      cases: rows,
      degraded: degraded.map((row) => ({
        row_number: row.row_number,
        code: row.code,
        reason: row.reason,
      })),
      degraded_count: degraded.length,
      source_restricted: !ok,
      restriction,
      unreachable,
      attempts: outcome.attempts,
      case_count: rows.length,
    };
  }

  /**
   * 取最近一次**成功**取数里的台次记录（按台次号）。
   *
   * 给确认层用：确认要核对「本台次术者是谁、住院号是多少」，
   * 这些是台次事实，不该由确认层自己再取一遍数（两处取数、两处口径 = 两套答案）。
   * 只认最近一次成功快照：来源不可达时台次事实仍可查，不会让确认层跟着一起瞎。
   */
  findCase(caseId: string): CaseRecord | undefined {
    return this.lastSuccess?.records.find((record) => record.case_id === caseId);
  }

  /**
   * 最近一次**成功**取数的时刻（ISO）；没成功取过数时为 null。
   *
   * 给健康检查用：运维问「台次板上的数据是什么时候的」，
   * 答案必须是「最后一次成功取数」的时刻，不能是「最后一次尝试」——
   * 来源不可达时板子还显示着上一份快照，那是旧数据，不是新数据。
   */
  lastRefreshedAt(): string | null {
    return this.lastSuccess?.refreshedAt ?? null;
  }

  /**
   * 取真实写回回执码。
   *
   * 先看方案状态历史里进入「已写回」那一条；没有再看台次状态历史里
   * 进入「已确认」那一条。都没有就是**没有回执**——徽标据此不敢显示「已写回」。
   */
  private resolveReceiptCode(caseId: string, planVersion: number | null): string | null {
    if (planVersion !== null) {
      const planHistory = this.options.listPlanStateHistory?.(caseId, planVersion) ?? [];
      for (let i = planHistory.length - 1; i >= 0; i -= 1) {
        const entry = planHistory[i];
        if (entry.to_status === 'written_back' && (entry.receipt_code ?? '').trim() !== '') {
          return entry.receipt_code;
        }
      }
    }
    const caseHistory = this.options.listCaseStateHistory?.(caseId) ?? [];
    for (let i = caseHistory.length - 1; i >= 0; i -= 1) {
      const entry = caseHistory[i];
      if (entry.to_status === 'confirmed' && (entry.receipt_code ?? '').trim() !== '') {
        return entry.receipt_code;
      }
    }
    return null;
  }
}

/** 取当前排台日（东八区）。 */
export function todayInShanghai(now: Date = new Date()): string {
  const shifted = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

/** 排台日 → 取数窗口。 */
export function rangeForDay(day: string): CaseDateRange {
  return {
    from: `${day}T00:00:00+08:00`,
    to: `${day}T23:59:59+08:00`,
  };
}

/** 排台日格式校验：既要形状对，也要是真实存在的日子（2026-02-30 不算）。 */
export function isValidCaseDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const [year, month, date] = day.split('-').map((part) => Number.parseInt(part, 10));
  const probe = new Date(Date.UTC(year, month - 1, date));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === date
  );
}

/** 从请求 URL 里取查询参数。 */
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

/**
 * 生成台次板路由处理器。
 *
 * 返回 true 表示「这条请求已处理」。
 */
export function createCaseBoardHandler(
  options: { service: CaseBoardService; now?: () => Date },
): (req: IncomingMessage, res: ServerResponse) => boolean {
  const now = options.now ?? (() => new Date());

  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const url = req.url ?? '';
    // 路径必须**恰好**是 `/api/v1/cases`：
    // `/api/v1/cases/{case_id}/state` 归台次状态路由管，两条路由不能互相吞。
    let pathname = url;
    try {
      pathname = new URL(url, 'http://localhost').pathname;
    } catch {
      return false;
    }
    if (pathname !== CASE_BOARD_PATH) return false;

    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          error: 'CASE_BOARD_ROUTE_READ_ONLY',
          message: '台次板接口只读：台次事实来自排台系统，不接受从界面写回',
        }),
      );
      return true;
    }

    const requested = (queryParam(url, 'date') ?? '').trim();
    const day = requested === '' ? todayInShanghai(now()) : requested;
    if (!isValidCaseDay(day)) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          error: 'CASE_DATE_INVALID',
          message: `排台日必须是 YYYY-MM-DD，收到的是「${day}」`,
        }),
      );
      return true;
    }

    void options.service
      .load(day, rangeForDay(day))
      .then((payload) => {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload, null, 2));
      })
      .catch((error: unknown) => {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            error: 'CASE_BOARD_FAILED',
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      });
    return true;
  };
}
