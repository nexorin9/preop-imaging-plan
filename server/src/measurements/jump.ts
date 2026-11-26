/**
 * 测量跳转定位（对齐源产品 `JUMP_TO_MEASUREMENT` 语义）。
 *
 * 界面点一条方案条目，视口要能跳到「该条测量所在的那一层」。
 * 跳不动的时候，必须说清**为什么跳不动**——空白视口是院内最让人抓狂的界面：
 * 术者以为系统坏了，其实只是那条序列不在当前排版里。
 *
 * 本模块给出四类可见结论：
 * 1. **实例级**：层号在序列声明的切片范围内 → 视口定位到该序列该层；
 * 2. **序列级**：缺层号 → 只能定位到序列，明说精度降级；
 * 3. **层号越界**：层号超出该序列声明的切片范围 → 该序列**归档未就绪**，
 *    不按这条序列做测量（不是「跳不过去」，是「这条依据不可信」）；
 * 4. **序列不在当前模板视口内** → 明确写「该测量所在序列未在当前模板中显示」，
 *    并给出建议动作，而不是留一个空白视口。
 *
 * 源产品主路径位置：`github_ref/viewers/platform/core/src/services/index.ts`
 * 第 1 行的 `MeasurementService` 注册；跳转语义的字段口径（series / sop / frame）
 * 来自 `measurements/schema.ts` 的 `MEASUREMENT_SCHEMA_KEYS`（见 spec.md §11「开源对照」）。
 * 模板侧对应 `github_ref/viewers/modes/preclinical-4d/src/getWorkflowSettings.ts`
 * 的 `steps[].hangingProtocol{protocolId, stageId}` 与视口角色。
 */

import type { ArchiveIndex, SeriesMetadata } from '../dicomweb/metadata.ts';
import type { Protocol, ViewportRole } from '../hanging/protocol.ts';
import type { Granularity, MeasurementRecord } from '../domain/types.ts';
import { determineEvidenceGranularity, granularityLabel, granularityTone } from './granularity.ts';
import type { GranularityTone } from './granularity.ts';

/* ------------------------------------------------------------------ *
 * 切片区间（层号交叉校验）
 * ------------------------------------------------------------------ */

/**
 * 序列声明的切片区间。
 *
 * 口径说明：视口层号与归档实例号（InstanceNumber）同口径，
 * 因此区间取该序列已声明实例号的最小值与最大值；
 * 声明切片数（`numberOfInstances`）单列，用于核对「声明几片、实取几片」。
 */
export interface SliceRange {
  /** 序列声明的切片数（未声明为 null）。 */
  declared_count: number | null;
  /** 归档清单里实取到的实例数。 */
  retrieved_count: number;
  /** 层号下界（最小实例号）。 */
  min_frame: number | null;
  /** 层号上界（最大实例号）。 */
  max_frame: number | null;
}

/** 取序列的切片区间；序列不在归档清单中返回 null。 */
export function resolveSeriesSliceRange(series: SeriesMetadata | undefined | null): SliceRange | null {
  if (!series) {
    return null;
  }
  const numbers: number[] = [];
  for (const instance of series.instances) {
    const value = instance.frameNumber ?? instance.instanceNumber;
    if (typeof value === 'number' && Number.isFinite(value)) {
      numbers.push(value);
    }
  }
  const declared =
    typeof series.numberOfInstances === 'number' && Number.isFinite(series.numberOfInstances)
      ? series.numberOfInstances
      : null;
  return {
    declared_count: declared,
    retrieved_count: series.instances.length,
    min_frame: numbers.length > 0 ? Math.min(...numbers) : null,
    max_frame: numbers.length > 0 ? Math.max(...numbers) : null,
  };
}

/** 层号越界判定结果。 */
export interface FrameRangeCheck {
  ok: boolean;
  /** 越界时的错误码。 */
  code: 'FRAME_OUT_OF_RANGE' | null;
  /** 面向用户的说明。 */
  message: string;
}

/**
 * 层号与序列声明切片范围的交叉校验。
 *
 * 越界即判**归档未就绪**：层号指向这个序列里并不存在的一层，
 * 此时的「精确依据」是假的，宁可粗一点。
 */
export function checkFrameAgainstSliceRange(frame: number, range: SliceRange | null): FrameRangeCheck {
  if (!range) {
    return { ok: false, code: null, message: '序列未在归档清单中匹配到，无法核对层号' };
  }
  const min = range.min_frame;
  const max = range.max_frame;
  if (min === null || max === null) {
    return { ok: true, code: null, message: '该序列未声明实例号，层号无法交叉校验（按记录值落盘）' };
  }
  if (frame > max || frame < min) {
    return {
      ok: false,
      code: 'FRAME_OUT_OF_RANGE',
      message: `层号 ${frame} 超出该序列声明的切片范围（${min}–${max}），归档未就绪，暂不按该序列做测量`,
    };
  }
  return {
    ok: true,
    code: null,
    message: `层号 ${frame} 在该序列声明的切片范围（${min}–${max}）内`,
  };
}

/** 声明切片数与实取切片数的一致性判定。 */
export interface SliceCountCheck {
  ok: boolean;
  code: 'SERIES_SLICE_COUNT_MISMATCH' | null;
  message: string;
}

/** 核对「序列声明几片、归档清单里实取几片」。 */
export function checkSeriesSliceCount(range: SliceRange | null): SliceCountCheck {
  if (!range || range.declared_count === null) {
    return { ok: true, code: null, message: '该序列未声明切片数，按实取实例处理' };
  }
  if (range.declared_count !== range.retrieved_count) {
    return {
      ok: false,
      code: 'SERIES_SLICE_COUNT_MISMATCH',
      message: `该序列声明 ${range.declared_count} 片，归档清单实取 ${range.retrieved_count} 片，归档未就绪`,
    };
  }
  return {
    ok: true,
    code: null,
    message: `该序列声明 ${range.declared_count} 片，实取 ${range.retrieved_count} 片，一致`,
  };
}

/* ------------------------------------------------------------------ *
 * 模板视口匹配
 * ------------------------------------------------------------------ */

/** 命中的视口（界面据此把视口定位过去）。 */
export interface JumpViewport {
  role: string;
  label: string;
  stage_id: string;
  stage_label: string;
  layout: string;
  /** 该视口承载的引导步骤 id（术者在这些步骤下都能定位过去）。 */
  step_ids: string[];
}

/** 视口匹配结果（未命中时给出明确说明，不返回空白视口）。 */
export interface ViewportMatch {
  viewport: JumpViewport | null;
  /** 未命中时的明确说明。 */
  reason: string;
  /** 建议动作（写给术者与器械岗的下一步）。 */
  suggested_action: string;
}

/**
 * 序列与视口角色的匹配规则：
 * 1. 角色声明了 modality 时，序列 modality 必须一致（都不为空才比）；
 * 2. 角色声明了描述关键词时，序列描述里必须命中其一；
 * 3. 角色两者都没声明（默认单视口）→ 命中。
 */
function seriesMatchesRole(series: SeriesMetadata, role: ViewportRole): boolean {
  const roleModality = (role.modality ?? '').trim().toUpperCase();
  const seriesModality = (series.modality ?? '').trim().toUpperCase();
  if (roleModality !== '' && seriesModality !== '' && roleModality !== seriesModality) {
    return false;
  }
  const keywords = role.descriptionKeywords ?? [];
  if (keywords.length === 0) {
    return true;
  }
  const description = (series.seriesDescription ?? '').trim().toUpperCase();
  if (description === '') {
    return false;
  }
  return keywords.some((keyword) => description.includes(keyword.trim().toUpperCase()));
}

/**
 * 在当前入路模板里找承载该序列的视口。
 *
 * 命中规则同 `seriesMatchesRole`。指定 `stepId` 时只看该步骤可见的视口
 * （量测步与确认步的可见视口不同，术者此刻能定位到的范围也不同）。
 */
export function resolveViewportForSeries(
  protocol: Protocol,
  series: SeriesMetadata | undefined | null,
  options: { stepId?: string } = {},
): ViewportMatch {
  const stepId = options.stepId;
  const seriesLabel = series
    ? `${series.seriesDescription ?? '（描述不可读）'}（${series.modality ?? '未知模态'}）`
    : '（序列未在归档清单中匹配到）';

  if (!series) {
    return {
      viewport: null,
      reason: '该测量所在序列未在归档清单中找到，无法定位到具体视口',
      suggested_action: '请确认该次检查是否已完成归档；归档完成后重新调起台次',
    };
  }

  for (const stage of protocol.stages) {
    for (const role of stage.viewports) {
      if (stepId !== undefined) {
        const step = stage.steps.find((item) => item.id === stepId);
        if (!step || !step.visibleViewports.includes(role.role)) {
          continue;
        }
      }
      if (!seriesMatchesRole(series, role)) {
        continue;
      }
      const stepIds = stage.steps
        .filter((step) => step.visibleViewports.includes(role.role))
        .map((step) => step.id);
      return {
        viewport: {
          role: role.role,
          label: role.label,
          stage_id: stage.stageId,
          stage_label: stage.label,
          layout: stage.layout.label,
          step_ids: stepIds,
        },
        reason: `该序列已排在当前模板的「${role.label}」视口（${stage.label}）`,
        suggested_action: '',
      };
    }
  }

  return {
    viewport: null,
    reason: `该测量所在序列未在当前模板中显示：${seriesLabel} 不在模板「${protocol.name}」的任何视口里`,
    suggested_action: '请在台次详情中改用含该序列的排版，或联系信息科把该序列并入科室入路模板',
  };
}

/* ------------------------------------------------------------------ *
 * 跳转解析
 * ------------------------------------------------------------------ */

/** 跳转过程中发现的问题（界面按 severity 呈现）。 */
export interface JumpIssue {
  code: string;
  severity: 'error' | 'warning' | 'notice';
  message: string;
}

/** 跳转解析结果。 */
export interface JumpResolution {
  measurement_id: string;
  revision: number;
  /** 证据粒度（机器值）。 */
  granularity: Granularity;
  /** 证据粒度中文标签（与方案卡、CSV、界面同源）。 */
  granularity_label: string;
  /** 证据粒度语义色调。 */
  granularity_tone: GranularityTone;
  study_instance_uid: string | null;
  series_instance_uid: string | null;
  sop_instance_uid: string | null;
  frame_number: number | null;
  series_modality: string | null;
  series_description: string | null;
  slice_range: SliceRange | null;
  /** 命中的视口；未命中为 null（并给出明确说明）。 */
  viewport: JumpViewport | null;
  /** 该序列是否在当前模板中显示。 */
  displayed: boolean;
  /** 归档是否就绪（层号越界、切片数不符、未绑定都判未就绪）。 */
  archive_ready: boolean;
  issues: JumpIssue[];
  /** 面向用户的一句话结论。 */
  note: string;
  /** 建议动作（下一步做什么）。 */
  suggested_action: string;
}

export interface ResolveJumpInput {
  measurement: MeasurementRecord;
  archive: ArchiveIndex;
  protocol: Protocol;
  /** 当前引导步骤 id（可选）。 */
  stepId?: string;
}

/**
 * 解析一条测量的跳转目标。
 *
 * 判定顺序：粒度 → 归档就绪 → 视口匹配。
 * 归档未就绪时**不再**给出可定位的视口（宁可粗一点，也不要给假依据）。
 */
export function resolveJumpTarget(input: ResolveJumpInput): JumpResolution {
  const { measurement, archive, protocol } = input;
  const evidence = determineEvidenceGranularity(measurement);
  const issues: JumpIssue[] = [];

  const seriesUid = (measurement.reference_series_uid ?? '').trim();
  const sopUid = (measurement.sop_instance_uid ?? '').trim();
  const studyUid = (measurement.study_instance_uid ?? '').trim();
  const frame = measurement.frame_number ?? null;

  const series = seriesUid !== '' ? archive.seriesByUid.get(seriesUid) : undefined;
  const sliceRange = resolveSeriesSliceRange(series);
  let archiveReady = true;

  if (evidence.granularity === 'unbound') {
    archiveReady = false;
    issues.push({ code: 'MEASUREMENT_NOT_BOUND', severity: 'error', message: evidence.reason });
  } else if (seriesUid !== '' && !series) {
    archiveReady = false;
    issues.push({
      code: 'SERIES_NOT_IN_ARCHIVE',
      severity: 'error',
      message: `所引序列 ${seriesUid} 未在归档清单中匹配到，无法核对层号`,
    });
  }

  if (evidence.granularity === 'instance' && frame !== null && series) {
    const frameCheck = checkFrameAgainstSliceRange(frame, sliceRange);
    if (!frameCheck.ok) {
      archiveReady = false;
      issues.push({ code: frameCheck.code ?? 'FRAME_OUT_OF_RANGE', severity: 'error', message: frameCheck.message });
    }
    const countCheck = checkSeriesSliceCount(sliceRange);
    if (!countCheck.ok) {
      archiveReady = false;
      issues.push({
        code: countCheck.code ?? 'SERIES_SLICE_COUNT_MISMATCH',
        severity: 'warning',
        message: countCheck.message,
      });
    }
  }

  const match = resolveViewportForSeries(protocol, series, { stepId: input.stepId });
  if (!match.viewport) {
    issues.push({ code: 'SERIES_NOT_IN_TEMPLATE', severity: 'notice', message: match.reason });
  }

  let note: string;
  if (!archiveReady) {
    note = `归档未就绪：${issues
      .filter((issue) => issue.severity === 'error')
      .map((issue) => issue.message)
      .join('；')}`;
  } else if (evidence.granularity === 'instance') {
    note = `可定位到序列 ${seriesUid} 的第 ${frame} 层${match.viewport ? `（视口：${match.viewport.label}）` : ''}`;
  } else if (evidence.granularity === 'series') {
    note = `该测量缺层号，只能定位到序列 ${seriesUid || '（未记录）'}（定位精度降为序列级）${
      match.viewport ? `（视口：${match.viewport.label}）` : ''
    }`;
  } else {
    note = evidence.reason;
  }

  const suggestedAction = !archiveReady
    ? '请先确认归档是否已完成（可联系影像科核对归档状态），暂不按该序列做测量'
    : match.suggested_action;

  return {
    measurement_id: measurement.measurement_id,
    revision: measurement.revision,
    granularity: evidence.granularity,
    granularity_label: granularityLabel(evidence.granularity),
    granularity_tone: granularityTone(evidence.granularity),
    study_instance_uid: studyUid || null,
    series_instance_uid: seriesUid || null,
    sop_instance_uid: sopUid || null,
    frame_number: frame,
    series_modality: series?.modality ?? null,
    series_description: series?.seriesDescription ?? null,
    slice_range: sliceRange,
    viewport: match.viewport,
    displayed: match.viewport !== null,
    archive_ready: archiveReady,
    issues,
    note,
    suggested_action: suggestedAction,
  };
}
