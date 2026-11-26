/**
 * 实时事件的**公共词汇表**：五类事件、界面徽标口径、事件指纹算法。
 *
 * 为什么先定词汇表再写推送：本产品的事件只有五类（台次变更 / 方案状态变更 /
 * 写回回执 / 队列状态 / 数据源不可达），台次板、护士长视图、方案卡三处都按
 * 这五类分头呈现。词表一旦在三个地方各写一遍，就会长成三套——
 * 所以它是**唯一真源**，事件总线、SSE、入站服务、界面全从这里取。
 *
 * 事件指纹（`computeEventFingerprint`）是入站去重的口径：
 * 同一台次的同一次变更重复到达（排台回调重投、轮询与回调双通道撞车）时，
 * 指纹相同 → 只处理一次，**不重复触发刷新与写回**；
 * 台次真的改了（内容变了）→ 指纹不同 → 当作新变更处理。
 */

import { createHash } from 'node:crypto';

/** 实时事件类型（五类，词表唯一真源）。 */
export const REALTIME_EVENT_TYPES = [
  /** 台次变更（排台改了台次：改期、换术者、取消）。 */
  'case_changed',
  /** 方案状态变更（草稿 → 待确认 → 已写回 / 写回失败 / 已作废）。 */
  'plan_state_changed',
  /** 写回回执（排台系统真回执：回执码、响应码、逐字段驳回）。 */
  'writeback_receipt',
  /** 队列状态（待投递 / 退避重投中 / 已送达 / 进死信）。 */
  'queue_status',
  /** 数据源不可达告警（归档或排台接口挂了，界面据此改文案，不装作「没有片子」）。 */
  'data_source_unreachable',
] as const;

export type RealtimeEventType = (typeof REALTIME_EVENT_TYPES)[number];

/** 事件类型的中文标签（界面徽标用）。 */
export const REALTIME_EVENT_LABELS: Record<RealtimeEventType, string> = {
  case_changed: '台次变更',
  plan_state_changed: '方案状态变更',
  writeback_receipt: '写回回执',
  queue_status: '队列状态',
  data_source_unreachable: '数据源不可达',
};

/** 事件色调（界面据此选徽标颜色；口径与 `writeback/receipts.ts` 的徽标色调一致）。 */
export type RealtimeEventTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

/** 每类事件的默认色调。 */
export const REALTIME_EVENT_TONES: Record<RealtimeEventType, RealtimeEventTone> = {
  case_changed: 'info',
  plan_state_changed: 'info',
  writeback_receipt: 'success',
  queue_status: 'neutral',
  data_source_unreachable: 'danger',
};

/** 一条实时事件（已落库、带 `event_id`）。 */
export interface RealtimeEvent {
  /** 事件序号（单调递增；推送端按它增量拉，断线重连靠它补拉）。 */
  event_id: number;
  /** 事件类型。 */
  event_type: RealtimeEventType;
  /** 关联台次（数据源级事件可为空）。 */
  case_id: string | null;
  /** 关联方案版本（台次级事件可为空）。 */
  plan_version: number | null;
  /** 事件载荷（各类型自己的字段）。 */
  payload: Record<string, unknown>;
  /** 发生时刻（ISO8601）。 */
  occurred_at: string;
}

/** 待落库的事件草稿（还没有 `event_id`）。 */
export type RealtimeEventDraft = Omit<RealtimeEvent, 'event_id'>;

/**
 * 稳定序列化：对象键按字典序排好再拼。
 *
 * 指纹必须**只取决于内容**——同样的变更，排台那边字段顺序不同、
 * 多一个无关字段，都不该算成两次变更。所以这里先把键排平。
 */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
  return `{${entries.join(',')}}`;
}

/**
 * 事件指纹：入站去重的唯一口径。
 *
 * 口径 = `台次号 | 事件类型 | 上游事件号 | 载荷内容摘要`。
 * - 上游事件号有值时优先用它（排台侧给了事件号，就按事件号认）；
 * - 没有事件号时用载荷内容摘要（同一份内容重复到达 → 同一指纹）。
 *
 * 结果是 64 位十六进制（sha256 前 32 字节），够短且够散。
 */
export function computeEventFingerprint(input: {
  case_id: string;
  event_type: RealtimeEventType | string;
  upstream_event_id?: string | null;
  payload?: unknown;
}): string {
  const upstream = (input.upstream_event_id ?? '').trim();
  const digest = createHash('sha256').update(canonicalJson(input.payload ?? null)).digest('hex');
  const raw = [input.case_id, input.event_type, upstream, digest].join('|');
  return createHash('sha256').update(raw).digest('hex').slice(0, 64);
}
