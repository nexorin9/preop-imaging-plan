/**
 * 事件总线（进程内发布 / 订阅）。
 *
 * 这一层是**源产品事件总线的改写**：源产品用 `PubSubService` 在浏览器进程内
 * 广播「测量记录变了 / 步骤切了 / 视口更新了」，本产品把它改写成
 * 「进程内广播 + 推到浏览器」的两段式——
 *   - 本模块是**进程内那一段**：谁发生了什么，往总线上发一条；
 *   - `events/sse.ts` 是**推到浏览器那一段**：订阅总线，写进 SSE 连接。
 *
 * 语义对齐 `PubSubService`（`github_ref/viewers/platform/core/src/services/index.ts`
 * 导出的 `pubSubServiceInterface`）的三条：
 *   1. `subscribe` 返回一个**退订函数**（调用即取消订阅）；
 *   2. `publish` 只通知**订阅了该事件类型**的订阅者；
 *   3. 订阅者之间**互不影响**：一个订阅者抛异常，不能带倒其余订阅者。
 *
 * 第 3 条是现场要求：台次板、护士长视图、审计视图三个订阅者挂在同一总线上，
 * 其中一个（比如浏览器连接刚好断了）出错时，另两个视图必须照常刷新。
 */

import { silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';
import type { RealtimeEvent, RealtimeEventType } from './types.ts';

/** 订阅回调。 */
export type RealtimeEventHandler = (event: RealtimeEvent) => void;

/** 退订函数（调用后该订阅者不再收到事件）。 */
export type Unsubscribe = () => void;

/** 通配订阅：订阅所有类型。 */
export const ALL_EVENT_TYPES = '*' as const;

export interface EventBusOptions {
  /** 结构化日志器。 */
  logger?: StructuredLogger;
}

export class EventBus {
  private readonly handlers = new Map<string, Set<RealtimeEventHandler>>();
  private readonly logger: StructuredLogger;
  /** 累计发出的事件数（运维自检用）。 */
  private published = 0;

  constructor(options: EventBusOptions = {}) {
    this.logger = options.logger ?? silentLogger;
  }

  /**
   * 订阅某类事件。
   *
   * @param eventType 事件类型；传 `'*'` 表示订阅全部类型。
   * @returns 退订函数。
   */
  subscribe(eventType: RealtimeEventType | typeof ALL_EVENT_TYPES, handler: RealtimeEventHandler): Unsubscribe {
    if (typeof handler !== 'function') {
      throw new TypeError('事件订阅回调必须是函数');
    }
    const key = String(eventType);
    let bucket = this.handlers.get(key);
    if (!bucket) {
      bucket = new Set();
      this.handlers.set(key, bucket);
    }
    bucket.add(handler);
    return () => {
      const current = this.handlers.get(key);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) this.handlers.delete(key);
    };
  }

  /**
   * 发一条事件。
   *
   * @returns 实际被通知到的订阅者数量（按订阅函数计，通配订阅者也算一次）。
   */
  publish(event: RealtimeEvent): number {
    this.published += 1;
    let notified = 0;
    const buckets = [this.handlers.get(event.event_type), this.handlers.get(ALL_EVENT_TYPES)];
    for (const bucket of buckets) {
      if (!bucket) continue;
      // 复制一份再遍历：订阅者在回调里退订自己时不会打乱遍历。
      for (const handler of [...bucket]) {
        // 通知计数按「被调用到」算：订阅者抛异常也是被通知到了
        // （异常被隔离，不影响其余订阅者）。
        notified += 1;
        try {
          handler(event);
        } catch (error) {
          // 订阅者之间互不影响——这条是本模块的核心承诺。
          this.logger.error('realtime_subscriber_failed', {
            event_type: event.event_type,
            event_id: event.event_id,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    return notified;
  }

  /** 某类事件（或全部）的订阅者数量。 */
  subscriberCount(eventType: RealtimeEventType | typeof ALL_EVENT_TYPES = ALL_EVENT_TYPES): number {
    if (eventType === ALL_EVENT_TYPES) {
      let total = 0;
      for (const bucket of this.handlers.values()) total += bucket.size;
      return total;
    }
    return this.handlers.get(String(eventType))?.size ?? 0;
  }

  /** 累计发出的事件数。 */
  get publishedCount(): number {
    return this.published;
  }

  /** 退订全部订阅者（进程退出或测试收尾用）。 */
  clear(): void {
    this.handlers.clear();
  }
}
