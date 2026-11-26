/**
 * 实时事件存储：**事件流**（`events` 表）+ **入站去重台账**（`inbound_events` 表）。
 *
 * 两张表各管一段：
 * - `events`（T42 建）：只追加的事件流。`event_id` 单调递增，
 *   浏览器断线重连时按 `event_id > 上次` 增量补拉——「不丢状态」靠它。
 * - `inbound_events`（T44 建）：入站去重台账。指纹落主键，
 *   同一指纹第二次到达插不进去 → 判重复 → **不重复触发刷新与写回**。
 *
 * 为什么去重要落库而不是只在内存里判：排台侧的回调会重投，
 * 服务进程也会重启。只在内存里判，重启后那一次重投就会被当成新变更
 * 再处理一遍（台次板刷新两次、写回队列多投一次）。落库才有跨重启的口径。
 *
 * 「占住指纹」与「落事件」在**同一个事务**里：
 * 事件落库失败就把占住的指纹一起回滚，下次重投还能被正常处理；
 * 反过来不会出现「指纹占住了但事件没落」这种台次板永远收不到变更的死角。
 */

import type { DatabaseSync } from 'node:sqlite';

import { openDatabase } from '../store/db.ts';
import { ensureSchema } from '../store/migrate.ts';
import { appendEvent } from '../store/repository.ts';
import type { EventRow } from '../store/repository.ts';
import type { RealtimeEvent, RealtimeEventDraft, RealtimeEventType } from './types.ts';
import { computeEventFingerprint } from './types.ts';

/** 入站通道（回调 / 轮询）。 */
export type InboundChannel = 'callback' | 'poll';

/** 入站事件去重台账的一行。 */
export interface InboundEventRow {
  fingerprint: string;
  case_id: string;
  event_type: string;
  upstream_event_id: string | null;
  channel: InboundChannel;
  payload_json: string;
  event_id: number | null;
  received_at: string;
}

/** 入站处理结果。 */
export interface InboundIngestResult {
  /** 是否**首次**受理（false = 重复投递，已忽略）。 */
  accepted: boolean;
  /** 是否为重复投递。 */
  duplicate: boolean;
  /** 事件指纹。 */
  fingerprint: string;
  /** 受理时落的事件（重复时为 null）。 */
  event: RealtimeEvent | null;
  /** 面向人的说明（中文）。 */
  message: string;
}

export interface RealtimeEventStoreOptions {
  /** 数据库文件路径；缺省取环境变量 `PREOP_DB_PATH`，再缺省为内存库。 */
  path?: string;
  /** 时钟注入（测试用，保证事件时间可复现）。 */
  now?: () => string;
}

function toRealtimeEvent(row: EventRow): RealtimeEvent {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payload_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    // 载荷坏掉不挡事件本身：事件类型与序号仍然可用。
    payload = {};
  }
  return {
    event_id: row.event_id,
    event_type: row.event_type as RealtimeEventType,
    case_id: row.case_id,
    plan_version: row.plan_version,
    payload,
    occurred_at: row.occurred_at,
  };
}

export class RealtimeEventStore {
  private readonly db: DatabaseSync;
  private readonly now: () => string;

  constructor(options: RealtimeEventStoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.db = openDatabase(options.path);
    ensureSchema(this.db);
  }

  /** 关闭底层连接（测试收尾与进程退出用）。 */
  close(): void {
    this.db.close();
  }

  /**
   * 入站受理：**占指纹 + 落事件**（同事务）。
   *
   * 重复投递（同指纹再来一次）时：占位失败 → 不落事件、不触发任何下游动作，
   * 直接回报「重复投递，已忽略」。
   */
  ingest(input: {
    case_id: string;
    event_type: RealtimeEventType;
    upstream_event_id?: string | null;
    channel: InboundChannel;
    payload?: Record<string, unknown>;
    plan_version?: number | null;
    created_by?: string | null;
  }): InboundIngestResult {
    const fingerprint = computeEventFingerprint({
      case_id: input.case_id,
      event_type: input.event_type,
      upstream_event_id: input.upstream_event_id ?? null,
      payload: input.payload ?? {},
    });
    const receivedAt = this.now();
    const payload = input.payload ?? {};

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const claim = this.db
        .prepare(
          `INSERT INTO inbound_events
             (fingerprint, case_id, event_type, upstream_event_id, channel, payload_json, event_id, received_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
           ON CONFLICT(fingerprint) DO NOTHING`,
        )
        .run(
          fingerprint,
          input.case_id,
          input.event_type,
          input.upstream_event_id ?? null,
          input.channel,
          JSON.stringify(payload),
          receivedAt,
        );

        if (Number(claim.changes) === 0) {
          this.db.exec('COMMIT');
          return {
            accepted: false,
            duplicate: true,
            fingerprint,
            event: null,
            message: '重复投递（事件指纹相同），已忽略：不重复刷新界面，也不重复触发写回。',
          };
        }

        const row = appendEvent(
          this.db,
          {
            event_type: input.event_type,
            case_id: input.case_id,
            plan_version: input.plan_version ?? null,
            payload,
            created_by: input.created_by ?? null,
            occurred_at: receivedAt,
          },
          { now: this.now },
        );
        this.db
          .prepare('UPDATE inbound_events SET event_id = ? WHERE fingerprint = ?')
          .run(row.event_id, fingerprint);
        this.db.exec('COMMIT');
        return {
          accepted: true,
          duplicate: false,
          fingerprint,
          event: toRealtimeEvent(row),
          message: '已受理并推送到台次板。',
        };
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // 回滚本身失败时保留原始错误，不覆盖根因。
        }
        throw error;
      }
  }

  /** 查某个指纹是否已受理过。 */
  findByFingerprint(fingerprint: string): InboundEventRow | null {
    const row = this.db
      .prepare('SELECT * FROM inbound_events WHERE fingerprint = ?')
      .get(fingerprint) as InboundEventRow | undefined;
    return row ?? null;
  }

  /** 落一条事件（不经入站去重；供服务内部的生产者用，如写回回执与队列状态）。 */
  appendEvent(draft: RealtimeEventDraft): RealtimeEvent {
    const row = appendEvent(this.db, draft, { now: this.now });
    return toRealtimeEvent(row);
  }

  /** 增量读事件（`event_id` 大于 `afterId` 的那些）。 */
  listAfter(afterId: number, limit = 200): RealtimeEvent[] {
    const capped = Math.max(1, Math.min(1000, Math.floor(limit)));
    const rows = this.db
      .prepare('SELECT * FROM events WHERE event_id > ? ORDER BY event_id LIMIT ?')
      .all(afterId, capped) as EventRow[];
    return rows.map(toRealtimeEvent);
  }

  /** 最新一条事件的序号（没有事件时为 0）。 */
  latestEventId(): number {
    const row = this.db.prepare('SELECT MAX(event_id) AS id FROM events').get() as {
      id: number | null;
    };
    return row?.id ?? 0;
  }

  /** 去重台账的行数（自检用）。 */
  countInboundEvents(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS total FROM inbound_events').get() as {
      total: number;
    };
    return row.total;
  }
}
