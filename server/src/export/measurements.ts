/**
 * 测量导出 CSV（UTF-8 BOM）。
 *
 * 源产品主路径位置：`github_ref/viewers/platform/core/src/utils/index.ts`
 *   第 31 行 `import downloadCSVReport from './downloadCSVReport';`
 *   第 119 行进入 utils 聚合对象、第 174 行命名导出——
 *   源产品把「观察结果导出 CSV」挂在 utils 聚合出口上：测量结果 → CSV 文本 → 下载，
 *   CSV 报告是**给表格软件直接用**的产物，所以源产品写的是 Excel 认的 BOM 头。
 *
 * 本产品保留这条主路径（测量结果 → CSV 文本 → 落盘/下载），并补上院内场景必须有的三件事：
 *   1. **按台次筛选**：复用 `measurements/filters.ts` 的 `filterByCase`，
 *      界面看到的、导出的、审计调到的必须是同一批条目（同一套筛选口径）；
 *   2. **每行可回溯**：带 study/series/sop UID + 层号 + 证据粒度（R1），
 *      术者核对时能点回影像那一层；
 *   3. **不导患者可识别明细**（R7）：白名单只有固定 12 列，没有姓名、住院号、患者号。
 *
 * 列顺序**固定**（12 列，不随实现改动）：
 *   case_id / param_name / value / unit / tool_name /
 *   study_instance_uid / series_instance_uid / sop_instance_uid /
 *   frame_number / granularity / created_by / created_at
 *
 * `granularity` 列放中文标签（实例级 / 序列级 / 待补），与方案卡、界面徽标、
 * 竖切导出的 `plan-entries.csv` 用同一份文案（`measurements/granularity.ts` 是唯一真源）。
 *
 * 三条硬纪律：
 * - **不静默换算**：同一台次里 mm 与 cm 打架时，两条测量各自保留原单位与原测值，
 *   由人看 `unit` 列判断；导出层不做任何单位换算（换算只允许发生在同一测量的历史版本之间，
 *   见 `measurements/schema.ts` 的 `coerceUnitBetweenRevisions`）。
 * - **不静默丢行**：绑定缺键的测量照样导出，粒度列写「待补」，层号列留空。
 * - **不静默改数据**：导出是只读操作，不改源记录、不改库。
 *
 * 行数口径（写死，避免对不上账）：
 * - 一条普通测量 → 1 行；
 * - 一条 `elliptical_roi` 测量 → 2 行（长径 / 短径），因为只导长径会把短径悄悄丢掉，
 *   而短径恰恰是术者判断病灶形态要用的数；
 * - 其余情况 1 行。
 */

import type { MeasurementRecord, ToolName } from '../domain/types.ts';
import { determineEvidenceGranularity, granularityLabel } from '../measurements/granularity.ts';
import { filterByCase, storedToFilterable } from '../measurements/filters.ts';
import { GeometryError, measureAngle, measureLength, measureRoi } from '../measurements/geometry.ts';
import { gateMeasurementCsv } from './gate.ts';
import type { ExportConsent, ExportGateResult } from './gate.ts';
import { MEASUREMENT_CSV_COLUMNS } from './whitelist.ts';

/** Excel 认的 UTF-8 BOM（EF BB BF）。没有它，Excel 会按本地代码页解中文，列全歪。 */
export const UTF8_BOM = '\uFEFF';

/**
 * 导出列顺序（固定 12 列）。
 *
 * **真源在 `export/whitelist.ts` 的 `MEASUREMENT_CSV_COLUMNS`**——
 * 方案卡导出、审计导出、测量 CSV 三处共用同一张字段登记表，
 * 列序不许在这里另写一份（另写一份就会出现「白名单说没有、列序里却有」）。
 * 这里只做一次别名，导出模块读起来仍然是 `MEASUREMENT_EXPORT_COLUMNS`。
 */
export const MEASUREMENT_EXPORT_COLUMNS = MEASUREMENT_CSV_COLUMNS;

export type MeasurementExportColumn = (typeof MEASUREMENT_EXPORT_COLUMNS)[number];

/** 工具缺省参数名（与 `domain/planEntry.ts` 的 DEFAULT_PARAM_NAMES 口径一致）。 */
const DEFAULT_PARAM_NAMES: Record<ToolName, string> = {
  length: '长度',
  arrow: '方向标记',
  bidirectional: '夹角',
  elliptical_roi: 'ROI',
};

/** 导出行：一条测量 + 它归属的台次。 */
export interface MeasurementExportRow {
  case_id: string;
  record: MeasurementRecord;
}

/** 导出 CSV 里的一行（列值已算好，可为空串表示「本条没有这个值」）。 */
export interface MeasurementCsvLine {
  case_id: string;
  param_name: string;
  value: number | null;
  unit: string;
  tool_name: ToolName;
  study_instance_uid: string;
  series_instance_uid: string;
  sop_instance_uid: string;
  frame_number: number | null;
  /** 中文粒度标签（实例级 / 序列级 / 待补）。 */
  granularity: string;
  created_by: string;
  created_at: string;
  /**
   * 住院号（R7 可识别明细，默认**不导出**）。
   *
   * 只有显式勾选并留痕后才会有值；默认留空串，列本身也不在默认表头里。
   */
  encounter_no: string;
}

/**
 * 转义单个字段。
 *
 * 规则（RFC 4180 口径 + 一条院内补充）：
 * - 含 `"` / `,` / 换行 / 回车 → 整个字段加双引号；
 * - 字段内已有的 `"` → 双写成 `""`；
 * - 首尾有空白 → 同样加引号（否则 Excel 会把尾随空格吃掉，看起来像少了一列）。
 *
 * 生僻字不做任何转义：文本原样落盘，Excel 靠 BOM 按 UTF-8 解，不会乱码。
 */
export function escapeCsvField(value: unknown): string {
  const text = value === undefined || value === null ? '' : String(value);
  if (/[",\n\r]/.test(text) || text !== text.trim()) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/**
 * 一条测量的导出测值。
 *
 * 取值顺序：**已落库的测值优先**（库里那条 88mm 就是 88mm，不重算，避免与库对不上），
 * 没有落库测值时（样例、视口回放只带点位）按几何算子算一遍——
 * 算子与 `domain/planEntry.ts` 是同一套，所以导出里的数与方案卡上的数必然一致。
 *
 * 算不出来（点数不足 / 零长度线段等）就**留空**：不写 0、不写 NaN，也不猜一个数出来。
 */
interface ResolvedValues {
  /** 主测值（长度 / 角度 / ROI 长径）。 */
  primary: number | null;
  /** ROI 长径。 */
  longest: number | null;
  /** ROI 短径。 */
  shortest: number | null;
}

function resolveValues(record: MeasurementRecord): ResolvedValues {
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
    if (error instanceof GeometryError) {
      return { primary: null, longest: null, shortest: null };
    }
    throw error;
  }
}

/**
 * 一条测量 → 一到两行导出行。
 *
 * `elliptical_roi` 拆成长径 / 短径两行（短径不丢）；其余工具 1 行。
 * 粒度取 `determineEvidenceGranularity` 的判定结果，与方案条目、方案卡同一套口径。
 */
export function buildExportLines(rows: readonly MeasurementExportRow[]): MeasurementCsvLine[] {
  const lines: MeasurementCsvLine[] = [];
  for (const row of rows) {
    const record = row.record;
    const granularity = granularityLabel(determineEvidenceGranularity(record).granularity);
    const values = resolveValues(record);
    const base = {
      case_id: row.case_id,
      unit: record.unit,
      tool_name: record.tool_name,
      study_instance_uid: record.study_instance_uid ?? '',
      series_instance_uid: record.reference_series_uid ?? '',
      sop_instance_uid: record.sop_instance_uid ?? '',
      frame_number: record.frame_number ?? null,
      granularity,
      created_by: record.created_by ?? '',
      created_at: record.created_at ?? '',
      // 住院号默认空；只有显式勾选并留痕后才由导出层填上。
      encounter_no: '',
    };

    if (record.tool_name === 'elliptical_roi') {
      const raw = record.param_name ?? DEFAULT_PARAM_NAMES.elliptical_roi;
      const named = raw.includes('长径') || raw.includes('短径');
      lines.push({
        ...base,
        param_name: named ? raw : `${raw}长径`,
        value: values.longest,
      });
      lines.push({
        ...base,
        param_name: named ? raw : `${raw}短径`,
        value: values.shortest,
      });
      continue;
    }

    lines.push({
      ...base,
      param_name: record.param_name ?? DEFAULT_PARAM_NAMES[record.tool_name],
      value: values.primary,
    });
  }
  return lines;
}

/**
 * 按台次筛选导出行（复用 `measurements/filters.ts` 的 `filterByCase`）。
 *
 * 顺序沿用筛选结果的确定性排序（层号 → 创建时间 → 测量标识），
 * 不另写一套排序，避免「界面看到的顺序」与「导出的顺序」对不上。
 */
export function selectRowsForCase(
  rows: readonly MeasurementExportRow[],
  caseId: string,
): MeasurementExportRow[] {
  const key = (caseIdOfRow: string, measurementId: string) => `${caseIdOfRow} ${measurementId}`;
  const byKey = new Map<string, MeasurementExportRow>();
  for (const row of rows) {
    byKey.set(key(row.case_id, row.record.measurement_id), row);
  }
  const filterable = rows.map((row) => storedToFilterable({ case_id: row.case_id, record: row.record }));
  return filterByCase(filterable, caseId)
    .map((m) => byKey.get(key(m.case_id ?? '', m.measurement_id)))
    .filter((row): row is MeasurementExportRow => row !== undefined);
}

/**
 * 导出行 → CSV 文本（含 BOM 头）。
 *
 * 只吃 `buildExportLines` 的产物，保证列序与列值一一对应。
 *
 * `columns` 缺省为默认 12 列；**带可识别明细时由闸门给出列序**——
 * 表头写什么，取决于这次授权放行了哪些字段。
 */
export function measurementsToCsv(
  lines: readonly MeasurementCsvLine[],
  columns: readonly string[] = MEASUREMENT_EXPORT_COLUMNS,
): string {
  const rows: string[] = [columns.join(',')];
  for (const line of lines) {
    rows.push(columns.map((col) => escapeCsvField(line[col as keyof MeasurementCsvLine])).join(','));
  }
  return `${UTF8_BOM}${rows.join('\n')}\n`;
}

/** 测量导出的选项（白名单闸门的入参）。 */
export interface MeasurementExportOptions {
  /** 请求带上的字段；空 / 缺省 = 默认 12 列。 */
  requested?: readonly string[];
  /** 显式勾选的授权（缺省 = 默认脱敏）。 */
  consent?: ExportConsent | null;
  /** 本次导出能取到的可识别字段值（如 `encounter_no` → 住院号）。 */
  values?: Record<string, string>;
  /** 当前时间（校验授权是否过期）。 */
  now?: string;
}

/**
 * 一站式导出：按台次筛选 → 展开行 → 过白名单闸门 → CSV 文本。
 *
 * `caseId` 为空串时导出全部行（不过滤）；台次号写错时返回空结果而不是报错，
 * 免得一个手抖的参数把整份导出清空却看不出来。
 *
 * **列序由闸门决定**（`export/gate.ts` 的 `gateMeasurementCsv`），
 * 本模块不再自己决定「这次写哪几列」——三处导出面共用同一张登记表。
 */
export function exportMeasurementsCsv(
  rows: readonly MeasurementExportRow[],
  caseId = '',
  options: MeasurementExportOptions = {},
): {
  csv: string;
  lines: MeasurementCsvLine[];
  rows: MeasurementExportRow[];
  columns: string[];
  gate: ExportGateResult;
} {
  const selected = caseId.trim() === '' ? [...rows] : selectRowsForCase(rows, caseId.trim());
  const lines = buildExportLines(selected);
  const { columns, gate } = gateMeasurementCsv({
    requested: options.requested,
    consent: options.consent ?? null,
    values: options.values,
    now: options.now,
  });

  // 放行了可识别字段 → 把值填进去（授权只说明「可以带」，值由调用方给）。
  if (gate.identifiable_included.includes('encounter_no')) {
    const encounterNo = options.values?.encounter_no ?? '';
    for (const line of lines) {
      line.encounter_no = encounterNo;
    }
  }

  return { csv: measurementsToCsv(lines, columns), lines, rows: selected, columns, gate };
}

/**
 * 导出内容里**不允许**出现的字段名（R7：默认只含 UID + 测值 + 参数名）。
 *
 * 这是白名单的镜像检查：白名单由列序写死，这里再钉一道，
 * 防止以后有人往列序里加 `patient_name` / `encounter_no` 而没人拦。
 */
export const FORBIDDEN_EXPORT_FIELDS = [
  'patient_name',
  'patient_id',
  'encounter_no',
  '住院号',
  '姓名',
] as const;

/**
 * 检查一份导出文本是否漏出了患者可识别明细的字段名。返回命中的字段名（空数组 = 合规）。
 *
 * `allowedIdentifiable` 是**本次授权放行**的可识别字段 key：
 * 显式勾选并留痕后带的那一列是合规的，不算漏出。
 * 缺省（空数组）= 按最严口径检查表头，与旧行为一致。
 */
export function findForbiddenExportFields(
  csv: string,
  allowedIdentifiable: readonly string[] = [],
): string[] {
  const allowed = new Set(allowedIdentifiable);
  const header = csv.replace(/^\uFEFF/, '').split('\n', 1)[0] ?? '';
  return FORBIDDEN_EXPORT_FIELDS.filter(
    (field) => header.includes(field) && !allowed.has(field),
  );
}
