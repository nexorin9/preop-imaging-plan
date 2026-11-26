/**
 * 方案条目列接口（T47）：`GET /api/v1/plan-entries`。
 *
 * 方案条目列是术者今天到底量了什么的**清单**——它同时是导出与确认的输入源，
 * 所以屏幕上的行、CSV 里的行、审计里调到的行必须是**同一批**。
 * 本模块把这条纪律落到代码上：筛选、粒度、测值三样都复用既有模块，
 * 不另写一份口径。
 *
 * 复用关系（这是本任务的核心，不是可选项）：
 *
 * | 屏幕上的东西 | 唯一真源 | 说明 |
 * |---|---|---|
 * | 按台次 / 按序列 / 按工具筛选 | `measurements/filters.ts` | `filterByCase` / `filterMeasurementsBySeriesUID` / `filterTool` 三个算子，排序也走 `sortMeasurements` |
 * | 证据粒度与措辞 | `measurements/granularity.ts` | 词（实例级/序列级/待补）、色调、显示串、可点回引用 |
 * | 测值 | `measurements/geometry.ts` | 长度 / 夹角 / ROI 长短径，与落库测值同源 |
 * | 行展开（ROI 拆两行） | `export/measurements.ts` | 与 CSV 导出行数一致：一条 ROI 测量 → 长径 + 短径两行 |
 *
 * 为什么条目列**不自己判归档**：条目列是**读**界面，它回答「这条数引用了哪个序列的
 * 哪一层」；「这个 UID 在归档里到底存不存在」由归档侧判定（跳转接口 T16 与写回闸口
 * 各管一段）。若条目列在这里再判一次，同一条测量会出现两个粒度标签——
 * 那正是「三处逐字相同」纪律要防的事。
 *
 * 失败口径：
 * - 缺台次号 → 400 + `CASE_ID_MISSING`（请求本身不合法）；
 * - 本台次一条测量都没有 → 200 + 空清单（这是业务状态，不是故障）；
 * - 其它一律不出现 5xx：读库失败回 200 + 降级载荷（带错误码与建议动作）。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import type { MeasurementRecord, ToolName } from '../domain/types.ts';
import {
  buildEvidenceRef,
  determineEvidenceGranularity,
  granularityDisplay,
  granularityLabel,
  granularityTone,
} from '../measurements/granularity.ts';
import type { GranularityTone } from '../measurements/granularity.ts';
import {
  filterByCase,
  filterMeasurementsBySeriesUID,
  filterTool,
  sortMeasurements,
  storedToFilterable,
} from '../measurements/filters.ts';
import type { FilterableMeasurement } from '../measurements/filters.ts';
import { GeometryError, measureAngle, measureLength, measureRoi } from '../measurements/geometry.ts';

/** 方案条目列接口路径。 */
export const PLAN_ENTRIES_PATH = '/api/v1/plan-entries';

/** 测量工具的中文名（与 `export/measurements.ts`、`domain/planEntry.ts` 同一口径）。 */
const TOOL_LABELS: Record<ToolName, string> = {
  length: '长度测量',
  bidirectional: '双向夹角',
  arrow: '方向标记',
  elliptical_roi: '椭圆 ROI',
};

/** 工具缺省参数名（与 `domain/planEntry.ts` 的 DEFAULT_PARAM_NAMES 一致）。 */
const DEFAULT_PARAM_NAMES: Record<ToolName, string> = {
  length: '长度',
  arrow: '方向标记',
  bidirectional: '夹角',
  elliptical_roi: 'ROI',
};

/** 一条方案条目（界面一行）。 */
export interface PlanEntryRow {
  /** 测量标识（点行定位用）。 */
  measurement_id: string;
  /** 参数名（如「长度」「ROI长径」）。 */
  param_name: string;
  /** 测值；算不出来时为 null（不写 0、不写 NaN）。 */
  value: number | null;
  /** 单位（mm / cm / °）。 */
  unit: string;
  /** 测量工具（机器值）。 */
  tool_name: ToolName;
  /** 测量工具（中文）。 */
  tool_label: string;
  study_instance_uid: string;
  series_instance_uid: string;
  sop_instance_uid: string;
  /** 视口层号；序列级条目为 null。 */
  frame_number: number | null;
  /** 证据粒度（机器值）。 */
  granularity: 'instance' | 'series' | 'unbound';
  /** 证据粒度词（与方案卡、CSV 逐字相同）。 */
  granularity_label: string;
  /** 证据粒度完整标注（词 + 括号说明）。 */
  granularity_display: string;
  /** 证据粒度语义色调。 */
  granularity_tone: GranularityTone;
  /** 降级/待补原因（中文）。 */
  granularity_note: string;
  /** 可点回的引用（序列 UID · 层号）。 */
  evidence_ref: string;
  /** 当前版本号。 */
  revision: number;
  /** 修改次数（版本数 - 1；从未改过为 0）。 */
  edit_count: number;
  created_by: string;
  created_at: string;
  /** 该行能否定位到具体一层（实例级且带层号）。 */
  locatable: boolean;
}

/** 筛选下拉的候选项。 */
export interface PlanEntriesFilterOption {
  /** 筛选值（序列 UID 或工具名）。 */
  value: string;
  /** 显示名。 */
  label: string;
  /** 该项在本台次里的条目数。 */
  count: number;
}

/** 筛选器载荷。 */
export interface PlanEntriesFilters {
  /** 本台次出现过的序列（按条目数降序、UID 升序）。 */
  series: PlanEntriesFilterOption[];
  /** 本台次出现过的工具（按固定工具序）。 */
  tools: PlanEntriesFilterOption[];
  /** 当前生效的筛选。 */
  applied: { series_uid: string; tool: string };
}

/** 方案条目列载荷。 */
export interface PlanEntriesPayload {
  ok: boolean;
  case_id: string;
  /** 当前筛选下的条目数。 */
  entry_count: number;
  /** 本台次全部条目数（未经筛选）。 */
  case_total: number;
  rows: PlanEntryRow[];
  /** 按证据粒度的条目数统计（当前筛选下）。 */
  counts: { total: number; instance: number; series: number; unbound: number };
  filters: PlanEntriesFilters;
  /** 降级提示（如归档不可达）。 */
  warnings: Array<{ code: string; message: string; measurement_id?: string }>;
  /** 面向用户的一句话说明。 */
  message: string;
  /** 错误码（降级时给出）。 */
  code?: string;
  /** 建议动作（降级时给出）。 */
  action?: string;
}

export interface PlanEntriesOptions {
  /** 列出台次的测量记录（已生效的；撤销的不进清单）。 */
  listMeasurements: (caseId: string) => MeasurementRecord[];
  /** 取某条测量的版本数（用来算修改次数）。取不到时按记录上的 revision 估算。 */
  countRevisions?: (measurementId: string) => number;
}

/** 从请求 URL 取查询参数。 */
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

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload, null, 2));
}

/**
 * 序列 UID 的短标签（UID 太长，界面上只显示末段，完整 UID 仍在复制内容里）。
 *
 * 末段太短时多带一段：只显示「…1」等于没显示，术者认不出是哪条序列。
 */
function shortSeriesLabel(seriesUid: string): string {
  const segments = seriesUid.split('.');
  const last = segments[segments.length - 1] ?? '';
  if (last.length === 0) return seriesUid;
  if (last.length >= 4) return `…${last}`;
  const tail = segments.slice(-2).join('.');
  return tail.length > 0 ? `…${tail}` : seriesUid;
}

/**
 * 一条测量的测值。
 *
 * 取值顺序：**已落库的测值优先**（库里那条 88mm 就是 88mm，不重算），
 * 没有落库测值时按几何算子算一遍——算子与落库时是同一套（`measurements/geometry.ts`），
 * 所以界面显示的数与库里存的数不会两套口径。
 */
function resolveValues(record: MeasurementRecord): {
  primary: number | null;
  longest: number | null;
  shortest: number | null;
} {
  if (typeof record.length === 'number' && Number.isFinite(record.length)) {
    return {
      primary: record.length,
      longest:
        record.longest_diameter ?? (record.tool_name === 'elliptical_roi' ? record.length : null),
      shortest: record.shortest_diameter ?? null,
    };
  }
  try {
    switch (record.tool_name) {
      case 'length':
      case 'arrow':
        return { primary: measureLength(record.points), longest: null, shortest: null };
      case 'bidirectional':
        return { primary: measureAngle(record.points), longest: null, shortest: null };
      case 'elliptical_roi': {
        const roi = measureRoi(record.points);
        return { primary: roi.longest, longest: roi.longest, shortest: roi.shortest };
      }
      default:
        return { primary: null, longest: null, shortest: null };
    }
  } catch (error) {
    // 几何不可判定（点数不足 / 端点重合等）：留空，不猜一个数出来。
    if (error instanceof GeometryError) {
      return { primary: null, longest: null, shortest: null };
    }
    throw error;
  }
}

/**
 * 一条测量 → 一到两行条目行。
 *
 * `elliptical_roi` 拆成长径 / 短径两行（与 CSV 导出的行展开一致），
 * 其余工具 1 行。
 */
function buildRows(
  record: MeasurementRecord,
  editCount: number,
): PlanEntryRow[] {
  const evidence = determineEvidenceGranularity(record);
  const label = granularityLabel(evidence.granularity);
  const display = granularityDisplay(evidence.granularity);
  const tone = granularityTone(evidence.granularity);
  const ref = buildEvidenceRef(record);
  const values = resolveValues(record);

  const base = {
    measurement_id: record.measurement_id,
    unit: record.unit,
    tool_name: record.tool_name,
    tool_label: TOOL_LABELS[record.tool_name] ?? String(record.tool_name),
    study_instance_uid: record.study_instance_uid ?? '',
    series_instance_uid: record.reference_series_uid ?? '',
    sop_instance_uid: record.sop_instance_uid ?? '',
    frame_number: record.frame_number ?? null,
    granularity: evidence.granularity,
    granularity_label: label,
    granularity_display: display,
    granularity_tone: tone,
    granularity_note: evidence.degrade_note,
    evidence_ref: ref.text,
    revision: record.revision,
    edit_count: editCount,
    created_by: record.created_by ?? '',
    created_at: record.created_at ?? '',
    locatable: evidence.granularity === 'instance' && typeof record.frame_number === 'number',
  };

  if (record.tool_name === 'elliptical_roi') {
    const raw = record.param_name ?? DEFAULT_PARAM_NAMES.elliptical_roi;
    const named = raw.includes('长径') || raw.includes('短径');
    return [
      { ...base, param_name: named ? raw : `${raw}长径`, value: values.longest },
      { ...base, param_name: named ? raw : `${raw}短径`, value: values.shortest },
    ];
  }

  return [
    {
      ...base,
      param_name: record.param_name ?? DEFAULT_PARAM_NAMES[record.tool_name],
      value: values.primary,
    },
  ];
}

/** 筛选后的测量（保留记录本体，供条目行组装用）。 */
interface SelectedMeasurement {
  record: MeasurementRecord;
  edit_count: number;
}

/**
 * 按三个口径筛选：台次（`filterByCase`）、序列（`filterMeasurementsBySeriesUID`）、
 * 工具（`filterTool`）。
 *
 * 三个算子都来自 `measurements/filters.ts`——**不另写一份**。
 * 筛选顺序固定为「台次 → 序列 → 工具」，与界面下拉的顺序一致。
 */
export function selectMeasurements(
  rows: readonly { case_id: string; record: MeasurementRecord }[],
  options: { caseId: string; seriesUid?: string; tool?: string },
): SelectedMeasurement[] {
  const byKey = new Map<string, MeasurementRecord>();
  const filterable: FilterableMeasurement[] = [];
  for (const row of rows) {
    byKey.set(`${row.case_id} ${row.record.measurement_id}`, row.record);
    filterable.push(storedToFilterable({ case_id: row.case_id, record: row.record }));
  }

  let selected = filterByCase(filterable, options.caseId);
  const seriesUid = (options.seriesUid ?? '').trim();
  if (seriesUid !== '') {
    selected = filterMeasurementsBySeriesUID(selected, seriesUid);
  }
  const tool = (options.tool ?? '').trim();
  if (tool !== '') {
    selected = filterTool(selected, tool as ToolName);
  }

  const kept = new Set(selected.map((item) => `${item.case_id ?? ''} ${item.measurement_id}`));
  return sortMeasurements(filterable)
    .filter((item) => kept.has(`${item.case_id ?? ''} ${item.measurement_id}`))
    .map((item) => {
      const record = byKey.get(`${item.case_id ?? ''} ${item.measurement_id}`);
      if (!record) {
        throw new Error(`筛选结果与源记录对不上：${item.measurement_id}`);
      }
      return { record, edit_count: Math.max(0, (record.revision ?? 1) - 1) };
    });
}

/** 候选项统计：本台次出现过哪些序列 / 哪些工具。 */
function buildFilterOptions(
  rows: readonly { case_id: string; record: MeasurementRecord }[],
  caseId: string,
): { series: PlanEntriesFilterOption[]; tools: PlanEntriesFilterOption[] } {
  const filterable = filterByCase(
    rows.map((row) => storedToFilterable({ case_id: row.case_id, record: row.record })),
    caseId,
  );

  const seriesCounts = new Map<string, number>();
  const toolCounts = new Map<string, number>();
  for (const item of filterable) {
    const series = (item.reference_series_uid ?? '').trim();
    if (series !== '') {
      seriesCounts.set(series, (seriesCounts.get(series) ?? 0) + 1);
    }
    const tool = item.tool_name;
    toolCounts.set(tool, (toolCounts.get(tool) ?? 0) + 1);
  }

  const series = [...seriesCounts.entries()]
    .map(([value, count]) => ({
      value,
      label: `${shortSeriesLabel(value)}（${count} 条）`,
      count,
    }))
    .sort((a, b) => (b.count - a.count) || (a.value < b.value ? -1 : 1));

  const toolOrder: ToolName[] = ['length', 'bidirectional', 'elliptical_roi', 'arrow'];
  const tools = toolOrder
    .filter((tool) => toolCounts.has(tool))
    .map((tool) => ({
      value: tool,
      label: `${TOOL_LABELS[tool]}（${toolCounts.get(tool) ?? 0} 条）`,
      count: toolCounts.get(tool) ?? 0,
    }));

  return { series, tools };
}

/**
 * 生成方案条目列路由处理器。
 *
 * 返回的函数返回 true 表示「这条请求已处理」。
 */
export function createPlanEntriesHandler(
  options: PlanEntriesOptions,
): (req: IncomingMessage, res: ServerResponse) => boolean {
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const url = req.url ?? '';
    if (!url.startsWith(PLAN_ENTRIES_PATH)) {
      return false;
    }
    if (req.method && req.method !== 'GET') {
      sendJson(res, 405, {
        ok: false,
        error: '该接口只接受 GET',
        code: 'PLAN_ENTRIES_ROUTE_READ_ONLY',
      });
      return true;
    }

    const caseId = (queryParam(url, 'case_id') ?? '').trim();
    if (caseId === '') {
      sendJson(res, 400, {
        ok: false,
        error: '缺少 case_id 参数（台次号）',
        code: 'CASE_ID_MISSING',
      });
      return true;
    }
    const seriesUid = (queryParam(url, 'series_uid') ?? '').trim();
    const tool = (queryParam(url, 'tool') ?? '').trim();

    try {
      const rows = options.listMeasurements(caseId).map((record) => ({
        case_id: caseId,
        record,
      }));
      const filterOptions = buildFilterOptions(rows, caseId);

      // 全量条目行先建出来（口径与 CSV 导出一致：ROI 拆两行、顺序按筛选的确定性排序），
      // 再按筛选结果挑行——这样「本台次一共多少条」与「筛完剩多少条」是同一套行口径，
      // 不会出现「按条数算、按行数说」的两套数字。
      const all = selectMeasurements(rows, { caseId });
      const allRows: PlanEntryRow[] = [];
      for (const item of all) {
        const versionCount = options.countRevisions?.(item.record.measurement_id);
        const editCount =
          typeof versionCount === 'number' && versionCount > 0
            ? Math.max(0, versionCount - 1)
            : item.edit_count;
        allRows.push(...buildRows(item.record, editCount));
      }
      const kept = new Set(
        selectMeasurements(rows, { caseId, seriesUid, tool }).map((item) => item.record.measurement_id),
      );
      const entryRows = allRows.filter((row) => kept.has(row.measurement_id));

      const counts = {
        total: entryRows.length,
        instance: entryRows.filter((row) => row.granularity === 'instance').length,
        series: entryRows.filter((row) => row.granularity === 'series').length,
        unbound: entryRows.filter((row) => row.granularity === 'unbound').length,
      };

      const filtered = seriesUid !== '' || tool !== '';
      const payload: PlanEntriesPayload = {
        ok: true,
        case_id: caseId,
        entry_count: entryRows.length,
        case_total: allRows.length,
        rows: entryRows,
        counts,
        filters: {
          series: filterOptions.series,
          tools: filterOptions.tools,
          applied: { series_uid: seriesUid, tool },
        },
        warnings: [],
        message:
          entryRows.length === 0
            ? filtered
              ? '当前筛选条件下没有条目，请换一个序列或工具再试'
              : '本台次还没有方案条目，在影像上量出的每一处尺寸都会出现在这里'
            : `共 ${entryRows.length} 条方案条目（实例级 ${counts.instance} · 序列级 ${counts.series} · 待补 ${counts.unbound}）`,
      };
      sendJson(res, 200, payload);
    } catch (error) {
      // 读库失败不是「系统坏了」，是这台台次的条目暂时取不出来：回 200 + 降级载荷。
      sendJson(res, 200, {
        ok: false,
        case_id: caseId,
        entry_count: 0,
        case_total: 0,
        rows: [],
        counts: { total: 0, instance: 0, series: 0, unbound: 0 },
        filters: { series: [], tools: [], applied: { series_uid: seriesUid, tool } },
        warnings: [{ code: 'PLAN_ENTRIES_UNAVAILABLE', message: String(error) }],
        message: '方案条目暂时取不出来，请稍后重试',
        code: 'PLAN_ENTRIES_UNAVAILABLE',
        action: '确认本服务在运行与库文件可读，再重试',
      });
    }
    return true;
  };
}
