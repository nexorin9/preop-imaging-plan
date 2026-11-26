/**
 * 证据粒度判定（**唯一真源**）。
 *
 * 这是本产品与「Excel 方案表 + PPT 截图」最本质的差别：
 * 每条测量都要说清它来自**哪个序列的哪一层**；层号取不到时宁可粗一点，
 * 也不能给一个看似精确的假依据。所以粒度判定只有一份实现，
 * 方案条目、CSV 导出、方案卡、界面徽标四处都从这里取文案与色调，
 * 不各写一份（写四份必然出现「同一件事四个说法」）。
 *
 * 三档口径：
 * - `instance` 实例级：带层号，可定位到该序列的具体一层；
 * - `series`   序列级：只到序列（缺层号，或只绑定了序列）；
 * - `unbound`  待补：既无序列也无实例（R1 硬拒判，写回时挡住）。
 *
 * 源产品主路径位置：`github_ref/viewers/platform/core/src/services/index.ts`
 * 第 1 行 `import MeasurementService from './MeasurementService'`——测量服务是
 * 源产品服务注册表的一等公民；其记录字段口径（含 frame_number 这类视口层号）
 * 已逐字落进 `measurements/schema.ts` 的 `MEASUREMENT_SCHEMA_KEYS`
 * （见 spec.md §11「开源对照」与 §12「参考地基」）。
 *
 * 粒度与 revision 的关系：**粒度不缓存**，每次都由记录当时的字段重新判定。
 * 因此一条测量补上层号后（revision 递增），当前版升到实例级，
 * 而历史版本快照仍按当时的字段显示序列级——「改之前长什么样」查得到。
 */

import type { Granularity, MeasurementRecord } from '../domain/types.ts';

/** 粒度在界面上的色调：实例级正常、序列级提醒、待补警示。 */
export type GranularityTone = 'ok' | 'warn' | 'error';

/** 面向用户的中文标签（方案卡 / CSV / 界面徽标共用同一份）。 */
export const GRANULARITY_LABELS: Record<Granularity, string> = {
  instance: '实例级',
  series: '序列级',
  unbound: '待补',
};

/** 语义色调（界面徽标、方案卡行底色共用）。 */
export const GRANULARITY_TONES: Record<Granularity, GranularityTone> = {
  instance: 'ok',
  series: 'warn',
  unbound: 'error',
};

/**
 * 界面上的**完整标注**（方案条目列用）。
 *
 * 为什么还要一份「显示串」：`granularity_label` 是**词**（实例级 / 序列级 / 待补），
 * 方案卡、CSV 导出、界面徽标三处逐字相同，这是既有纪律（见 planCard.test.ts 的
 * 「三处一致」断言）。但方案条目列那一列只有几百像素宽，光写「序列级」两个字，
 * 术者看不出**到底缺什么**——是缺层号还是缺整条绑定。
 *
 * 所以这里在词的前面之外**追加一句括号说明**：
 * - 序列级 → 「序列级（无层号）」：这条数只定位到序列，没有层号；
 * - 待补 → 「待补（缺绑定键）」：连序列都没绑上，写回时会被 R1 挡下。
 *
 * 纪律：`granularity_display` **必须以 `granularity_label` 开头**——
 * 括号只是补充说明，词本身仍来自唯一真源，不许界面另写一套（见
 * planEntries.test.ts 的断言）。
 */
export const GRANULARITY_DISPLAY: Record<Granularity, string> = {
  instance: '实例级',
  series: '序列级（无层号）',
  unbound: '待补（缺绑定键）',
};

/** 界面完整标注（含括号说明）。 */
export function granularityDisplay(granularity: Granularity): string {
  return GRANULARITY_DISPLAY[granularity] ?? GRANULARITY_DISPLAY.unbound;
}

/** 粒度中文标签。 */
export function granularityLabel(granularity: Granularity): string {
  return GRANULARITY_LABELS[granularity] ?? GRANULARITY_LABELS.unbound;
}

/** 粒度语义色调。 */
export function granularityTone(granularity: Granularity): GranularityTone {
  return GRANULARITY_TONES[granularity] ?? GRANULARITY_TONES.unbound;
}

/** 判定输入：只需绑定键与层号。 */
export interface GranularityInput {
  frame_number?: number | null;
  reference_series_uid?: string | null;
  sop_instance_uid?: string | null;
}

/** 粒度判定结果。 */
export interface EvidenceGranularity {
  granularity: Granularity;
  /** 中文标签（= granularityLabel(granularity)）。 */
  label: string;
  /** 语义色调（= granularityTone(granularity)）。 */
  tone: GranularityTone;
  /** 相对「实例级」是否发生了降级（序列级与待补都是降级）。 */
  degraded: boolean;
  /** 判定理由：为什么是这一档，写进方案卡、导出与界面提示。 */
  reason: string;
  /** 降级说明：落进方案条目的 note 列；实例级为空串。 */
  degrade_note: string;
}

/**
 * 判定证据粒度。
 *
 * 判据（顺序即优先级）：
 * 1. 有实例 UID 且有层号 → `instance`（实例级）；
 * 2. 有实例 UID 但缺层号 → `series`（降级，层号待补）；
 * 3. 只绑定到序列 → `series`（降级，未绑定到具体实例）；
 * 4. 既无序列也无实例 → `unbound`（待补，R1 硬拒判）。
 */
export function determineEvidenceGranularity(input: GranularityInput): EvidenceGranularity {
  const sop = (input.sop_instance_uid ?? '').trim();
  const series = (input.reference_series_uid ?? '').trim();
  const frame = input.frame_number;
  const hasFrame = typeof frame === 'number' && Number.isFinite(frame);

  if (sop !== '' && hasFrame) {
    return {
      granularity: 'instance',
      label: GRANULARITY_LABELS.instance,
      tone: GRANULARITY_TONES.instance,
      degraded: false,
      reason: `带层号（第 ${frame} 层），证据粒度为实例级：可定位到该序列的具体一层`,
      degrade_note: '',
    };
  }

  if (sop !== '') {
    const note = '缺层号，证据粒度降为序列级（所引实例已知，层号待补）';
    return {
      granularity: 'series',
      label: GRANULARITY_LABELS.series,
      tone: GRANULARITY_TONES.series,
      degraded: true,
      reason: note,
      degrade_note: note,
    };
  }

  if (series !== '') {
    const note = '仅绑定到序列，未绑定到具体实例，证据粒度为序列级';
    return {
      granularity: 'series',
      label: GRANULARITY_LABELS.series,
      tone: GRANULARITY_TONES.series,
      degraded: true,
      reason: note,
      degrade_note: note,
    };
  }

  const note =
    '缺绑定键：既无 reference_series_uid 也无 sop_instance_uid（依据 R1：方案条目必须绑定到具体影像序列或实例）';
  return {
    granularity: 'unbound',
    label: GRANULARITY_LABELS.unbound,
    tone: GRANULARITY_TONES.unbound,
    degraded: true,
    reason: note,
    degrade_note: note,
  };
}

/** 可点回的证据引用（序列 UID + 实例 UID + 层号）。 */
export interface EvidenceRef {
  study_instance_uid: string | null;
  series_instance_uid: string | null;
  sop_instance_uid: string | null;
  frame_number: number | null;
  granularity: Granularity;
  /** 一行可读引用：实例级写「序列 … · 层 12」，序列级写「序列 …（序列级，无层号）」。 */
  text: string;
}

/** 由记录生成可点回的证据引用（方案卡与 CSV 共用同一口径）。 */
export function buildEvidenceRef(input: GranularityInput): EvidenceRef {
  const evidence = determineEvidenceGranularity(input);
  const series = (input.reference_series_uid ?? '').trim();
  const sop = (input.sop_instance_uid ?? '').trim();
  const frame = input.frame_number ?? null;

  let text: string;
  if (evidence.granularity === 'instance') {
    text = `序列 ${series} · 层 ${frame}`;
  } else if (evidence.granularity === 'series') {
    text = sop !== '' ? `序列 ${series || '（未记录）'}（序列级，层号待补）` : `序列 ${series}（序列级，无层号）`;
  } else {
    text = '未绑定序列（待补）';
  }

  return {
    study_instance_uid: (input.study_instance_uid ?? '').trim() || null,
    series_instance_uid: series || null,
    sop_instance_uid: sop || null,
    frame_number: frame,
    granularity: evidence.granularity,
    text,
  };
}

/** 某一版测量的粒度（历史版本按当时字段判定，不套用当前版）。 */
export interface GranularityRevision {
  revision: number;
  granularity: Granularity;
  label: string;
  tone: GranularityTone;
  degraded: boolean;
  reason: string;
}

/**
 * 版本链上的粒度演进。
 *
 * 输入是「版本号 + 该版快照」，输出逐版的粒度。
 * 用于回答「这条测量什么时候从序列级升到实例级」——
 * 这类问题在 Excel 里根本无从查起。
 */
export function granularityTimeline(
  revisions: Array<{ revision: number; payload: MeasurementRecord }>,
): GranularityRevision[] {
  return revisions.map((item) => {
    const evidence = determineEvidenceGranularity(item.payload);
    return {
      revision: item.revision,
      granularity: evidence.granularity,
      label: evidence.label,
      tone: evidence.tone,
      degraded: evidence.degraded,
      reason: evidence.reason,
    };
  });
}
