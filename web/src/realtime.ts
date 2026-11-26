/**
 * 浏览器端实时客户端：接 SSE、断线自动重连、重连后补拉快照。
 *
 * 浏览器自带的 `EventSource` 已经会**自动重连**（连上后断了会自己再连，
 * 并带上 `Last-Event-ID` 头）。但自动重连只保证「连接回来」，
 * 不保证「状态不丢」——断线期间台次可能被改期、方案可能被写回，
 * 光靠重连后继续收新事件，台次板会停在上一次看到的那一版。
 *
 * 所以这里补一段：**重连成功后先补拉快照**（`/api/v1/events/snapshot?after_id=…`），
 * 把断线期间错过的事件按序补上，再继续收实时事件。
 * 「不丢状态」这件事因此由客户端显式保证，而不是靠浏览器自动重连碰运气。
 *
 * 传输层（EventSource / fetch）都是**注入**的：这样这段逻辑能在 Node 里
 * 用替身跑单测，不必开浏览器，也不必依赖真实服务。
 */

/** 与服务端 `server/src/events/types.ts` 的事件类型词表一致（单测会比对两边）。 */
export const REALTIME_EVENT_TYPES = [
  'case_changed',
  'plan_state_changed',
  'writeback_receipt',
  'queue_status',
  'data_source_unreachable',
] as const;

export type RealtimeEventType = (typeof REALTIME_EVENT_TYPES)[number];

/** 一条事件（与服务端 `RealtimeEvent` 同形）。 */
export interface RealtimeEventFrame {
  event_id: number;
  event_type: RealtimeEventType | string;
  case_id: string | null;
  plan_version: number | null;
  payload: Record<string, unknown>;
  occurred_at: string;
}

/** 补拉快照的返回体。 */
export interface RealtimeSnapshot {
  after_id: number;
  count: number;
  latest_event_id: number;
  events: RealtimeEventFrame[];
}

/** 连接状态（界面据此显示「实时 / 重连中 / 已断开」）。 */
export type RealtimeStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

/** 浏览器 EventSource 的最小形状（替身只需实现这些）。 */
export interface EventSourceLike {
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
  close(): void;
}

/** 取快照的函数（替身用）。 */
export type SnapshotFetcher = (url: string) => Promise<RealtimeSnapshot>;

export interface RealtimeClientOptions {
  /** SSE 地址。 */
  streamUrl: string;
  /** 快照补拉地址。 */
  snapshotUrl: string;
  /** 收到一条事件。 */
  onEvent?: (event: RealtimeEventFrame) => void;
  /** 补拉到一批事件（界面可据此提示「已补齐断线期间的变化」）。 */
  onSnapshot?: (snapshot: RealtimeSnapshot) => void;
  /** 连接状态变化。 */
  onStatus?: (status: RealtimeStatus, detail?: string) => void;
  /** 造 EventSource（测试注入替身）。 */
  createEventSource?: (url: string) => EventSourceLike;
  /** 取快照（测试注入替身）。 */
  fetchSnapshot?: SnapshotFetcher;
}

export class RealtimeClient {
  private readonly options: RealtimeClientOptions;
  private source: EventSourceLike | null = null;
  private currentStatus: RealtimeStatus = 'idle';
  /** 已经收到的最大事件序号（补拉时当 `after_id` 用）。 */
  private eventId = 0;
  /** 是否曾经连上过（用来区分「首次连接」与「重连」）。 */
  private everOpened = false;

  constructor(options: RealtimeClientOptions) {
    this.options = options;
  }

  /** 当前连接状态。 */
  get status(): RealtimeStatus {
    return this.currentStatus;
  }

  /** 已经收到的最大事件序号。 */
  get lastEventId(): number {
    return this.eventId;
  }

  /** 建立连接（幂等：已连接时先关掉旧的）。 */
  connect(): void {
    if (this.source) {
      this.source.close();
      this.source = null;
    }
    this.setStatus(this.everOpened ? 'reconnecting' : 'connecting');
    const factory =
      this.options.createEventSource ??
      ((url: string) => new EventSource(url) as unknown as EventSourceLike);
    const source = factory(this.options.streamUrl);
    this.source = source;

    source.addEventListener('open', () => {
      const isReconnect = this.everOpened;
      this.everOpened = true;
      this.setStatus('open');
      if (isReconnect) {
        // 重连成功 → 先补拉断线期间错过的事件，再继续收实时事件。
        void this.refillSnapshot();
      }
    });

    source.addEventListener('error', () => {
      // 浏览器会自动重连；这里只把状态报出来，不自己造轮询。
      this.setStatus('reconnecting', '实时连接中断，浏览器正在自动重连');
    });

    for (const eventType of REALTIME_EVENT_TYPES) {
      source.addEventListener(eventType, (event) => {
        this.applyEvent(event?.data);
      });
    }
    // 兜底：服务端若发了无名事件（`event:` 为空），也能收下。
    source.addEventListener('message', (event) => {
      this.applyEvent(event?.data);
    });
  }

  /**
   * 补拉快照：把 `last_event_id` 之后的事件按序补上。
   *
   * 补拉失败不抛——界面继续用手上已有的状态跑着，
   * 下一次重连还会再补一次（宁可晚一点齐，不要整个板子瘫掉）。
   */
  async refillSnapshot(): Promise<RealtimeSnapshot | null> {
    const url = this.buildSnapshotUrl();
    const fetcher = this.options.fetchSnapshot ?? defaultSnapshotFetcher;
    try {
      const snapshot = await fetcher(url);
      for (const event of snapshot.events ?? []) {
        this.applyEventPayload(event);
      }
      this.options.onSnapshot?.(snapshot);
      return snapshot;
    } catch (error) {
      this.setStatus(
        'reconnecting',
        `补拉断线期间的状态失败：${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /** 关闭连接。 */
  close(): void {
    this.source?.close();
    this.source = null;
    this.setStatus('closed');
  }

  /** 补拉地址（带 `after_id`，服务端据此只给更新的事件）。 */
  buildSnapshotUrl(): string {
    const separator = this.options.snapshotUrl.includes('?') ? '&' : '?';
    return `${this.options.snapshotUrl}${separator}after_id=${this.eventId}`;
  }

  private applyEvent(data: unknown): void {
    if (typeof data !== 'string') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    this.applyEventPayload(parsed as RealtimeEventFrame);
  }

  private applyEventPayload(event: RealtimeEventFrame): void {
    if (!event || typeof event.event_id !== 'number') return;
    // 补拉与实时可能重叠：序号不大于已收到的就跳过（不重复应用）。
    if (event.event_id <= this.eventId) return;
    this.eventId = event.event_id;
    this.options.onEvent?.(event);
  }

  private setStatus(status: RealtimeStatus, detail?: string): void {
    if (this.currentStatus === status) return;
    this.currentStatus = status;
    this.options.onStatus?.(status, detail);
  }
}

/** 默认取快照的实现（浏览器 `fetch`）。 */
async function defaultSnapshotFetcher(url: string): Promise<RealtimeSnapshot> {
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  if (!response.ok) {
    throw new Error(`补拉快照失败：HTTP ${response.status}`);
  }
  return (await response.json()) as RealtimeSnapshot;
}
