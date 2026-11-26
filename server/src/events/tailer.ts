/**
 * 跨进程事件补拉器：把**别的进程**写进 `events` 表的事件搬到总线上。
 *
 * 为什么需要这一段：本产品是常驻服务 + 实时界面，但**写回队列跑在另一个进程**
 * （`npm run writeback-queue` 是运维/后台作业）。队列拿到排台系统的真回执时，
 * 写回客户端与队列都在那个进程里；台次板（浏览器）挂在常驻服务这个进程上。
 * 没有这一段，术者确认后「已挂回台次」这个状态就传不到器械岗的屏幕上——
 * 界面与事实就脱节了。
 *
 * 做法：事件表 `events` 是**跨进程共享的事实**（同一个 SQLite 文件）。
 * 补拉器每隔一小段时间按 `event_id` 增量读一次，把新行发到总线上，
 * SSE 端订阅着总线，一步步就把它推给了浏览器。
 *
 * 两条纪律：
 * 1. **只追加、不重发**：按 `event_id` 递增读，读过的不再读；
 * 2. **不重复**：同一条事件可能既走进程内总线（入站受理时直接推了），
 *    又被补拉捞回来。SSE 端按 `event_id` 去重（见 `sse.ts` 的 `push`），
 *    浏览器端也按 `event_id` 去重（见 `web/src/realtime.ts`）。
 */

import { silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';
import type { EventBus } from './bus.ts';
import type { RealtimeEventStore } from './store.ts';

/** 补拉默认间隔（毫秒）。 */
export const EVENT_TAIL_INTERVAL_MS = 300;

export interface EventTailerOptions {
  /** 事件存储（读 `events` 表）。 */
  store: RealtimeEventStore;
  /** 事件总线。 */
  bus: EventBus;
  /** 补拉间隔（毫秒）。 */
  intervalMs?: number;
  /** 每轮最多补拉多少条（一轮补不完下一轮接着补）。 */
  batchSize?: number;
  /** 结构化日志器。 */
  logger?: StructuredLogger;
  /** 时钟注入（测试用）。 */
  now?: () => string;
}

export class EventTailer {
  private readonly store: RealtimeEventStore;
  private readonly bus: EventBus;
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private readonly logger: StructuredLogger;
  /** 已经补拉到的最大事件序号。 */
  private cursor = 0;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(options: EventTailerOptions) {
    this.store = options.store;
    this.bus = options.bus;
    this.intervalMs = options.intervalMs ?? EVENT_TAIL_INTERVAL_MS;
    this.batchSize = options.batchSize ?? 200;
    this.logger = options.logger ?? silentLogger;
  }

  /** 当前补拉游标（已读到的最大事件序号）。 */
  get lastEventId(): number {
    return this.cursor;
  }

  /**
   * 开始补拉。
   *
   * `fromEventId` 缺省从**当前表里的最新一条**开始：
   * 服务刚起来时不该把历史事件一股脑推给浏览器（界面要的是当前状态）。
   */
  start(fromEventId?: number): void {
    if (this.timer) return;
    this.cursor = fromEventId ?? this.store.latestEventId();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    // 补拉不该拖住进程退出。
    this.timer.unref?.();
    this.logger.info('event_tailer_started', {
      interval_ms: this.intervalMs,
      from_event_id: this.cursor,
    });
  }

  /** 停掉补拉。 */
  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * 跑一轮补拉（测试与运维手动触发用）。
   *
   * @returns 本轮搬到总线上的事件条数。
   */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const events = this.store.listAfter(this.cursor, this.batchSize);
      for (const event of events) {
        this.cursor = Math.max(this.cursor, event.event_id);
        this.bus.publish(event);
      }
      return events.length;
    } catch (error) {
      this.logger.warn('event_tailer_failed', {
        reason: error instanceof Error ? error.message : String(error),
      });
      return 0;
    } finally {
      this.running = false;
    }
  }
}
