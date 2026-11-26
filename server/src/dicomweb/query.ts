/**
 * 归档检索编排：住院号 → 归档 PatientID → study 清单 → 序列清单 → 序列元数据并发聚合 → 序列整理。
 *
 * 源产品对应实现：
 * - `github_ref/viewers/extensions/default/src/DicomWebDataSource/retrieveStudyMetadata.js`
 *   （study 元数据按 `name:StudyInstanceUID` 缓存 Promise；命中即复用，不重复打归档）；
 * - `github_ref/viewers/extensions/default/src/DicomWebDataSource/utils/retrieveMetadataFiltered.js`
 *   （按 seriesInstanceUID 并发拉取后聚合 `preLoadData` 与 `promises`）。
 *
 * 本产品保留「缓存 Promise + 并发聚合 + 聚合口径」三件事，改写两件事：
 * 1. **检索键**：源产品按「患者 + 日期」找检查，本产品按「住院号 → 归档 PatientID」找检查
 *    （院内的主键是住院号，不是患者号加日期）；
 * 2. **入口形态**：源产品在浏览器里拉，本产品在服务端拉，浏览器只拿整理好的结果。
 *
 * 序列整理的纪律：**只用可核对的字段排序**，且排序依据写进结果对象。
 * 不用检查日期猜优先级——同一台次可能有多次复查，日期新不等于该量。
 */

import { StudyMetadataCache } from './cache.ts';
import type { CacheStats } from './cache.ts';
import { DicomwebClient } from './client.ts';
import { assessArchiveReadiness } from './degradation.ts';
import { describeDicomwebError } from './errors.ts';
import { getNumber, getNumberArray, getString, parseInstanceRecords } from './metadata.ts';
import type { RawRecord } from './metadata.ts';
import type { InstanceMetadata } from '../domain/types.ts';
import { maskIdentifier, silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';

/* ------------------------------------------------------------------ *
 * 类型
 * ------------------------------------------------------------------ */

/** 检查（study）摘要。 */
export interface StudySummary {
  studyInstanceUid: string;
  studyDate?: string;
  studyDescription?: string;
  modality?: string;
  patientId?: string;
  numberOfSeries?: number;
}

/** 序列摘要：QIDO-RS 序列清单的一行。 */
export interface SeriesSummary {
  seriesInstanceUid: string;
  studyInstanceUid?: string;
  modality?: string;
  seriesDescription?: string;
  /** 归档声明的实例数（QIDO-RS 序列清单里的 NumberOfInstances）。 */
  numberOfInstances?: number;
  rows?: number;
  columns?: number;
  /** 像素间距（毫米）；缺它就没法把像素换算成毫米。 */
  pixelSpacing?: number[];
  sliceThickness?: number;
  bitsAllocated?: number;
  /** 序列级缺失字段（当前只含序列 UID 一项）。 */
  missingFields: string[];
}

/** 序列块：序列级字段 + 该序列的实例元数据（WADO-RS 拉回）。 */
export interface SeriesBlock {
  seriesInstanceUid: string;
  summary: SeriesSummary;
  instances: InstanceMetadata[];
  /** 实例级缺失字段名（去重）。 */
  missingFields: string[];
}

/** 某条序列取数失败的记录。 */
export interface SeriesFailure {
  seriesInstanceUid: string;
  code: string;
  message: string;
}

/**
 * 聚合结果。
 *
 * 字段名沿用源产品 retrieveMetadataFiltered 的聚合口径：
 * - `preLoadData`：可立即使用的序列块；
 * - `promises`：逐序列的实例元数据 Promise（与源产品逐图像的 promises 同一意图）。
 */
export interface StudyMetadataAggregate {
  preLoadData: SeriesBlock[];
  promises: Promise<InstanceMetadata[]>[];
  /** 取数失败的序列（单条失败不拖垮整次装载，但失败必须显式可见）。 */
  failedSeries: SeriesFailure[];
}

/** 整理后的序列条目。 */
export interface OrganizedSeries {
  seriesInstanceUid: string;
  modality?: string;
  seriesDescription?: string;
  /** 实际实例数（取回实例数优先，其次归档声明数）。 */
  instanceCount: number;
  /** 序列内最小实例号（排序用）。 */
  firstInstanceNumber?: number;
  /** 是否可用于术前测量。 */
  usable: boolean;
  /** 不可用原因（中文，写清缺什么或为什么不承载可测影像）。 */
  unusableReason?: string;
  /** 归档是否就绪（实际取回实例数是否达到归档声明数）。 */
  archiveReady: boolean;
  /** 归档声明的实例数。 */
  declaredInstances?: number;
  /** 实际取回的实例数。 */
  retrievedInstances: number;
  /** 整理后的次序（0 起）。 */
  sortIndex: number;
}

/** 排序依据：写进结果对象，界面与事后核对都能看到「为什么这么排」。 */
export interface SortBasis {
  /** 排序字段顺序（自上而下）。 */
  fields: string[];
  /** 影像类型优先级表。 */
  modality_priority: Record<string, number>;
  /** 派生对象 / 报告类：不承载可测量的断层影像。 */
  derived_modalities: string[];
  /** 本产品支持的影像类型（能给出像素与层厚）。 */
  measurable_modalities: string[];
  /** 中文说明：为什么这么排。 */
  rationale: string;
  /** 明确声明不按什么排。 */
  excludes: string;
}

/** 序列整理结果。 */
export interface OrganizedSeriesResult {
  series: OrganizedSeries[];
  usableCount: number;
  unusableCount: number;
  sortBasis: SortBasis;
}

/** 一次 study 装载的完整结果。 */
export interface StudyMetadataResult {
  studyInstanceUid: string;
  summaries: SeriesSummary[];
  aggregate: StudyMetadataAggregate;
  organized: OrganizedSeriesResult;
  /** 本次是否命中缓存（命中则没发归档请求）。 */
  fromCache: boolean;
  /** 本次装载实际发出的归档请求数。 */
  outboundRequests: number;
  /** 台次号（若调用方给了），用于台次改期时按台次失效。 */
  caseId?: string;
}

/* ------------------------------------------------------------------ *
 * 常量：影像类型与排序口径
 * ------------------------------------------------------------------ */

/** 本产品支持的影像类型：能给出像素与层厚，可用于术前测量。 */
export const MEASURABLE_MODALITIES = ['CT', 'MR', 'CR', 'DX', 'US', 'MG'] as const;

/** 派生对象 / 报告类：不承载可测量的断层影像。 */
export const DERIVED_MODALITIES = ['SR', 'SEG', 'RTSTRUCT', 'RTDOSE', 'RTPLAN', 'PR', 'REG', 'KO', 'DOC', 'SC'] as const;

/**
 * 影像类型优先级表。
 *
 * CT 排第一：骨科术前测量的主序列是骨性结构的长短径与入钉角，CT 重建层厚与像素间距
 * 齐全；MR 排第二：骨髓与软组织范围。
 */
export const MODALITY_PRIORITY: Record<string, number> = {
  CT: 0,
  MR: 1,
  CR: 2,
  DX: 3,
  US: 4,
  MG: 5,
};

const OTHER_MODALITY_PRIORITY = 90;

/** 排序依据（写进每个结果对象）。 */
export const SORT_BASIS: SortBasis = {
  fields: [
    'usable（可用于术前测量的排前面）',
    'modality_priority（影像类型优先级）',
    'seriesDescription（序列描述）',
    'firstInstanceNumber（首个实例号）',
    'seriesInstanceUid（同键稳定排序）',
  ],
  modality_priority: { ...MODALITY_PRIORITY },
  derived_modalities: [...DERIVED_MODALITIES],
  measurable_modalities: [...MEASURABLE_MODALITIES],
  rationale:
    '排序只用可核对的字段：序列能否用于术前测量（UID 齐全 + 有像素间距 + 层厚或实例数足够）→ 影像类型优先级（CT 用于骨性结构长短径与入钉角，MR 用于骨髓与软组织范围）→ 序列描述 → 首个实例号。',
  excludes: '不按检查日期猜优先级：同一台次可能有多次复查，日期新不等于该量。',
};

/* ------------------------------------------------------------------ *
 * 纯函数：摘要解析与序列整理
 * ------------------------------------------------------------------ */

/** 解析一条检查记录。 */
export function summarizeStudy(raw: RawRecord): StudySummary {
  return {
    studyInstanceUid: getString(raw, 'studyInstanceUid') ?? '',
    studyDate: getString(raw, 'studyDate'),
    studyDescription: getString(raw, 'studyDescription'),
    modality: getString(raw, 'modality'),
    patientId: getString(raw, 'patientId'),
    numberOfInstances: getNumber(raw, 'numberOfInstances'),
  };
}

/**
 * 解析一条序列清单记录。
 *
 * 注意：序列清单里没有实例，缺 SOPInstanceUID **不代表**该序列不可用——
 * 实例是 WADO-RS 那一层的字段。所以这里只把序列 UID 记进 missingFields。
 */
export function summarizeSeries(raw: RawRecord): SeriesSummary {
  const missingFields: string[] = [];
  const seriesInstanceUid = getString(raw, 'seriesInstanceUid');
  if (!seriesInstanceUid) {
    missingFields.push('seriesInstanceUid');
  }
  return {
    seriesInstanceUid: seriesInstanceUid ?? '',
    studyInstanceUid: getString(raw, 'studyInstanceUid'),
    modality: getString(raw, 'modality'),
    seriesDescription: getString(raw, 'seriesDescription'),
    numberOfInstances: getNumber(raw, 'numberOfInstances'),
    rows: getNumber(raw, 'rows'),
    columns: getNumber(raw, 'columns'),
    pixelSpacing: getNumberArray(raw, 'pixelSpacing'),
    sliceThickness: getNumber(raw, 'sliceThickness'),
    bitsAllocated: getNumber(raw, 'bitsAllocated'),
    missingFields,
  };
}

/**
 * 判定一条序列能否用于术前测量，并给出不能用的原因。
 *
 * 判定顺序即优先级：先看能不能绑定（UID），再看有没有可测影像（类型），
 * 再看能不能换算毫米（像素间距）与能不能量长度（层厚 / 实例数），
 * 最后看归档是否就绪（实际取回的实例数是否达到归档声明数）。
 *
 * 归档未就绪排在最后：一条序列先得满足「能绑定、有像素、有层厚」才谈得上测不测得，
 * 否则「归档还在写」这句话会盖住「压根缺像素间距」这种更根本的问题。
 */
export function assessSeriesUsability(
  summary: SeriesSummary,
  instanceCount: number,
  options: { retrievedInstances?: number } = {},
): { usable: boolean; reason?: string } {
  if (summary.missingFields.includes('seriesInstanceUid')) {
    return { usable: false, reason: '缺 SeriesInstanceUID，该序列无法绑定到方案条目' };
  }
  const modality = (summary.modality ?? '').trim().toUpperCase();
  if (!modality) {
    return { usable: false, reason: '缺 Modality，无法判断该序列是不是可测量的影像' };
  }
  if ((DERIVED_MODALITIES as readonly string[]).includes(modality)) {
    return { usable: false, reason: `${modality} 是派生或报告对象，不承载可测量的断层影像` };
  }
  if (!(MEASURABLE_MODALITIES as readonly string[]).includes(modality)) {
    return {
      usable: false,
      reason: `${modality} 不是本产品支持的影像类型（${MEASURABLE_MODALITIES.join(' / ')}）`,
    };
  }
  if (!summary.pixelSpacing || summary.pixelSpacing.length === 0) {
    return { usable: false, reason: '缺像素间距（PixelSpacing），无法把像素换算成毫米' };
  }
  if (!summary.sliceThickness && instanceCount < 2) {
    return { usable: false, reason: '缺层厚（SliceThickness）且实例数不足 2，无法做长度与角度测量' };
  }
  const readiness = assessArchiveReadiness(
    summary.numberOfInstances,
    options.retrievedInstances ?? instanceCount,
  );
  if (!readiness.ready) {
    return { usable: false, reason: readiness.message };
  }
  return { usable: true };
}

/** 整理序列：判定可用性 → 按可核对字段排序 → 写进排序依据。 */
export function organizeSeries(blocks: SeriesBlock[]): OrganizedSeriesResult {
  const prepared = blocks.map((block) => {
    const retrievedInstances = block.instances.length;
    const instanceCount = retrievedInstances || block.summary.numberOfInstances || 0;
    const numbers = block.instances
      .map((instance) => instance.instanceNumber ?? instance.frameNumber)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    const firstInstanceNumber = numbers.length > 0 ? Math.min(...numbers) : undefined;
    const usability = assessSeriesUsability(block.summary, instanceCount, { retrievedInstances });
    const readiness = assessArchiveReadiness(block.summary.numberOfInstances, retrievedInstances);
    return {
      seriesInstanceUid: block.seriesInstanceUid,
      modality: block.summary.modality,
      seriesDescription: block.summary.seriesDescription,
      instanceCount,
      firstInstanceNumber,
      usable: usability.usable,
      unusableReason: usability.reason,
      archiveReady: readiness.ready,
      declaredInstances: readiness.declaredInstances,
      retrievedInstances: readiness.retrievedInstances,
      sortIndex: 0,
    } satisfies OrganizedSeries;
  });

  const compareText = (left: string | undefined, right: string | undefined): number => {
    const a = (left ?? '').trim();
    const b = (right ?? '').trim();
    if (a === b) {
      return 0;
    }
    return a.localeCompare(b, 'zh-Hans-CN');
  };

  prepared.sort((left, right) => {
    if (left.usable !== right.usable) {
      return left.usable ? -1 : 1;
    }
    const leftPriority = MODALITY_PRIORITY[(left.modality ?? '').trim().toUpperCase()] ?? OTHER_MODALITY_PRIORITY;
    const rightPriority = MODALITY_PRIORITY[(right.modality ?? '').trim().toUpperCase()] ?? OTHER_MODALITY_PRIORITY;
    if (leftPriority !== rightPriority) {
      return leftPriority - rightPriority;
    }
    const byDescription = compareText(left.seriesDescription, right.seriesDescription);
    if (byDescription !== 0) {
      return byDescription;
    }
    const leftNumber = left.firstInstanceNumber ?? Number.MAX_SAFE_INTEGER;
    const rightNumber = right.firstInstanceNumber ?? Number.MAX_SAFE_INTEGER;
    if (leftNumber !== rightNumber) {
      return leftNumber - rightNumber;
    }
    return left.seriesInstanceUid.localeCompare(right.seriesInstanceUid);
  });

  prepared.forEach((item, index) => {
    item.sortIndex = index;
  });

  const usableCount = prepared.filter((item) => item.usable).length;
  return {
    series: prepared,
    usableCount,
    unusableCount: prepared.length - usableCount,
    sortBasis: SORT_BASIS,
  };
}

/* ------------------------------------------------------------------ *
 * 检索编排
 * ------------------------------------------------------------------ */

export interface StudyQueryOptions {
  /** 归档出站客户端。 */
  client?: DicomwebClient;
  /** study 元数据缓存（默认新建一个）。 */
  cache?: StudyMetadataCache;
  /** 结构化日志器。 */
  logger?: StructuredLogger;
}

export class StudyQuery {
  private readonly client: DicomwebClient;
  private readonly cache: StudyMetadataCache;
  private readonly logger: StructuredLogger;
  /** 台次 → 已装载的 study 集合（台次改期时按台次失效）。 */
  private readonly caseStudies = new Map<string, Set<string>>();

  constructor(options: StudyQueryOptions = {}) {
    this.client = options.client ?? new DicomwebClient();
    this.logger = options.logger ?? silentLogger;
    this.cache = options.cache ?? new StudyMetadataCache({ logger: this.logger });
  }

  /** 缓存（暴露给运维与统计）。 */
  get studyCache(): StudyMetadataCache {
    return this.cache;
  }

  /**
   * 检索该住院号在归档里的检查清单。
   *
   * 检索键是**住院号**（内部映射为归档 PatientID），不是「患者号 + 日期」。
   */
  async searchStudies(
    encounterNo: string,
  ): Promise<{ studies: StudySummary[]; archivePatientId: string; strategy: string }> {
    const { studies, resolution } = await this.client.searchStudies(encounterNo);
    return {
      studies: studies.map(summarizeStudy).filter((study) => study.studyInstanceUid !== ''),
      archivePatientId: resolution.archive_patient_id,
      strategy: resolution.strategy,
    };
  }

  /** 取某次检查下的序列清单。 */
  async findSeries(studyInstanceUid: string): Promise<SeriesSummary[]> {
    const raws = await this.client.searchSeries(studyInstanceUid);
    return raws.map(summarizeSeries);
  }

  /**
   * 按 seriesInstanceUID 并发拉取序列元数据，并聚合出 preLoadData 与 promises。
   *
   * 对齐源产品 retrieveMetadataFiltered：逐序列并发取回，再把结果聚合到同一份结构里。
   */
  async loadSeriesMetadata(
    studyInstanceUid: string,
    seriesUids: string[],
    options: { countOutboundRequest?: () => void; summaries?: SeriesSummary[] } = {},
  ): Promise<StudyMetadataAggregate> {
    const promises = seriesUids.map(async (seriesUid) => {
      options.countOutboundRequest?.();
      const raws = await this.client.fetchSeriesInstances(studyInstanceUid, seriesUid);
      return parseInstanceRecords(raws);
    });

    const settled = await Promise.allSettled(promises);
    const preLoadData: SeriesBlock[] = [];
    const failedSeries: SeriesFailure[] = [];

    settled.forEach((outcome, index) => {
      const seriesUid = seriesUids[index] ?? '';
      if (outcome.status === 'fulfilled') {
        const missingFields = [...new Set(outcome.value.flatMap((item) => item.missingFields))].sort();
        const summary =
          options.summaries?.find((item) => item.seriesInstanceUid === seriesUid) ??
          ({ seriesInstanceUid: seriesUid, missingFields: [] } satisfies SeriesSummary);
        preLoadData.push({
          seriesInstanceUid: seriesUid,
          summary,
          instances: outcome.value.map((i) => i.metadata),
          missingFields,
        });
      } else {
        const described = describeDicomwebError(outcome.reason);
        failedSeries.push({
          seriesInstanceUid: seriesUid,
          code: described.code,
          message: described.message,
        });
      }
    });

    return { preLoadData, promises, failedSeries };
  }

  /**
   * 装载一次检查的完整元数据（带缓存）。
   *
   * 同一 study 的二次调用复用同一个 Promise，不重复打归档；
   * 装载失败不入缓存（修正源产品「失败一次永远失败」的缺陷）。
   */
  async loadStudyMetadata(
    studyInstanceUid: string,
    options: { caseId?: string } = {},
  ): Promise<StudyMetadataResult> {
    const fromCache = this.cache.has(studyInstanceUid);
    let outboundRequests = 0;

    const loaded = await this.cache.get(
      studyInstanceUid,
      async (context) => {
        context.countOutboundRequest();
        const summaries = await this.findSeries(studyInstanceUid);
        const aggregate = await this.loadSeriesMetadata(
          studyInstanceUid,
          summaries.map((summary) => summary.seriesInstanceUid).filter((uid) => uid !== ''),
          {
            countOutboundRequest: () => context.countOutboundRequest(),
            summaries,
          },
        );
        outboundRequests = context.outboundRequests;
        return { summaries, aggregate };
      },
    );

    // 合并序列清单的字段与实例清单：整理要用的像素间距、层厚、描述都在序列层。
    const blocks = loaded.aggregate.preLoadData.map((block) => {
      const summary = loaded.summaries.find((item) => item.seriesInstanceUid === block.seriesInstanceUid);
      return { ...block, summary: summary ?? block.summary };
    });

    const organized = organizeSeries(blocks);
    if (options.caseId) {
      const known = this.caseStudies.get(options.caseId) ?? new Set<string>();
      known.add(studyInstanceUid);
      this.caseStudies.set(options.caseId, known);
    }

    this.logger.info('dicomweb_study_loaded', {
      study_instance_uid: maskIdentifier(studyInstanceUid),
      from_cache: fromCache,
      series_count: organized.series.length,
      usable_series: organized.usableCount,
      unusable_series: organized.unusableCount,
      failed_series: loaded.aggregate.failedSeries.length,
    });

    return {
      studyInstanceUid,
      summaries: loaded.summaries,
      aggregate: loaded.aggregate,
      organized,
      fromCache,
      outboundRequests,
      caseId: options.caseId,
    };
  }

  /** 按 study 失效（台次改期或归档更新后调用）。 */
  invalidateStudy(studyInstanceUid: string, reason = 'study_changed'): number {
    return this.cache.invalidate(studyInstanceUid, reason);
  }

  /** 按台次失效：台次改期后，该台次此前装载过的检查全部失效。 */
  invalidateCase(caseId: string, reason = 'case_rescheduled'): number {
    const studies = [...(this.caseStudies.get(caseId) ?? [])];
    let removed = 0;
    for (const studyUid of studies) {
      removed += this.cache.invalidate(studyUid, reason);
    }
    this.caseStudies.delete(caseId);
    this.logger.info('dicomweb_case_cache_invalidated', {
      case_id: maskIdentifier(caseId),
      studies: studies.length,
      removed,
      reason,
    });
    return removed;
  }

  /** 缓存统计。 */
  stats(): CacheStats {
    return this.cache.stats();
  }
}
