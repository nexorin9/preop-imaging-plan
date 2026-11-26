/**
 * study 元数据缓存：键为 `name:StudyInstanceUID`，值为 Promise。
 *
 * 源产品对应实现：`github_ref/viewers/extensions/default/src/DicomWebDataSource/retrieveStudyMetadata.js`
 * - `StudyMetaDataPromises`（Map）：键 `${dicomWebConfig.name}:${StudyInstanceUID}`，值为 Promise；
 *   同一键二次请求直接复用同一个 Promise，不重复打归档；
 * - `deleteStudyMetadataPromise(StudyInstanceUID)`：按后缀 `:${uid}` 匹配删除（调用方只拿得到 study，
 *   所以按「数据源名:UID」整段匹配而不是查裸 UID）。
 *
 * 本产品保留上述两点，只把**检索入口**换掉：源产品按「患者 + 日期」找检查，本产品按
 * 「住院号 → 归档 PatientID」找检查（见 client.ts 的 patientId 映射）。
 *
 * 与源产品的一处**刻意修正**：源产品把失败的 Promise 也留在缓存里（源码 @TODO 写明
 * 「failed ... will be rejected once and for all」）。归档抖一下就把这次检查在进程生命周期内
 * 永久拉黑，现场不可接受。本模块在装载失败时把条目摘掉，下一次调用重新发请求。
 */

import { maskIdentifier, silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';

/** 装载上下文：让装载方把实际发出的归档请求数报回来，用于算缓存省下多少次出站请求。 */
export interface CacheLoadContext {
  /** 记录本次装载实际发出的一次归档请求。 */
  countOutboundRequest(): void;
  /** 本次装载累计发出的归档请求数。 */
  readonly outboundRequests: number;
}

export interface StudyMetadataCacheOptions {
  /** 数据源名（缓存键前缀）。默认取环境变量 DICOMWEB_SOURCE_NAME，缺省 `archive`。 */
  sourceName?: string;
  /** 结构化日志器。 */
  logger?: StructuredLogger;
}

/** 缓存统计：命中率与省下的出站请求数。 */
export interface CacheStats {
  source_name: string;
  hits: number;
  misses: number;
  invalidations: number;
  /** 因命中而省下的归档出站请求次数。 */
  saved_outbound_requests: number;
  /** 当前缓存条目数。 */
  entries: number;
  /** 命中率 = hits / (hits + misses)。 */
  hit_rate: number;
}

interface CacheEntry {
  promise: Promise<unknown>;
  /** 本次装载实际发出的归档请求数。 */
  outboundRequests: number;
}

const DEFAULT_SOURCE_NAME = 'archive';

export class StudyMetadataCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly sourceName: string;
  private readonly logger: StructuredLogger;
  private hits = 0;
  private misses = 0;
  private invalidations = 0;
  private savedOutboundRequests = 0;

  constructor(options: StudyMetadataCacheOptions = {}) {
    this.sourceName = (options.sourceName ?? process.env.DICOMWEB_SOURCE_NAME ?? DEFAULT_SOURCE_NAME).trim()
      || DEFAULT_SOURCE_NAME;
    this.logger = options.logger ?? silentLogger;
  }

  /** 数据源名（缓存键前缀）。 */
  get name(): string {
    return this.sourceName;
  }

  /** 缓存键：`name:StudyInstanceUID`（对齐源产品 promiseId 形态）。 */
  keyFor(studyInstanceUid: string): string {
    return `${this.sourceName}:${studyInstanceUid}`;
  }

  /**
   * 取（或建立）缓存条目。
   *
   * 命中时返回同一个 Promise 对象——并发调用也共享同一次出站请求，
   * 不会出现「同时点开两次就并发拉两遍归档」。
   */
  get<T>(studyInstanceUid: string, factory: (context: CacheLoadContext) => Promise<T>): Promise<T> {
    const key = this.keyFor(studyInstanceUid);
    const existing = this.entries.get(key);
    if (existing) {
      this.hits += 1;
      this.savedOutboundRequests += existing.outboundRequests;
      this.logger.info('dicomweb_cache_lookup', {
        hit: true,
        cache_key: maskIdentifier(key),
        source_name: this.sourceName,
        saved_outbound_requests: existing.outboundRequests,
      });
      return existing.promise as Promise<T>;
    }

    this.misses += 1;
    const entry: CacheEntry = {
      promise: undefined as unknown as Promise<unknown>,
      outboundRequests: 0,
    };
    const context = {
      outboundRequests: 0,
      countOutboundRequest: (): void => {
        context.outboundRequests += 1;
        entry.outboundRequests += 1;
      },
    } satisfies CacheLoadContext;

    let promise: Promise<T>;
    try {
      promise = factory(context);
    } catch (error) {
      // 同步抛错不入缓存。
      this.entries.delete(key);
      this.logger.warn('dicomweb_cache_evicted', {
        cache_key: maskIdentifier(key),
        source_name: this.sourceName,
        reason: 'load_failed',
      });
      throw error;
    }

    entry.promise = promise as Promise<unknown>;
    this.entries.set(key, entry);
    this.logger.info('dicomweb_cache_lookup', {
      hit: false,
      cache_key: maskIdentifier(key),
      source_name: this.sourceName,
    });

    // 失败不入缓存：摘掉条目，让下一次调用重新发请求（修正源产品的已知缺陷）。
    promise.catch(() => {
      if (this.entries.get(key) === entry) {
        this.entries.delete(key);
        this.logger.warn('dicomweb_cache_evicted', {
          cache_key: maskIdentifier(key),
          source_name: this.sourceName,
          reason: 'load_failed',
        });
      }
    });

    return promise;
  }

  /** 该 study 是否已在缓存中。 */
  has(studyInstanceUid: string): boolean {
    return this.entries.has(this.keyFor(studyInstanceUid));
  }

  /**
   * 按 study 失效：删除所有 `name:该 UID` 的条目。
   *
   * 对齐源产品 deleteStudyMetadataPromise：调用方只拿得到 study，所以按后缀匹配删除。
   */
  invalidate(studyInstanceUid: string, reason = 'manual'): number {
    const suffix = `:${studyInstanceUid}`;
    let removed = 0;
    for (const key of [...this.entries.keys()]) {
      if (key === studyInstanceUid || key.endsWith(suffix)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.invalidations += removed;
      this.logger.info('dicomweb_cache_invalidate', {
        reason,
        removed,
        source_name: this.sourceName,
      });
    }
    return removed;
  }

  /** 清空缓存（归档配置变更或服务重载时用）。 */
  invalidateAll(reason = 'manual'): number {
    const removed = this.entries.size;
    if (removed > 0) {
      this.entries.clear();
      this.invalidations += removed;
      this.logger.info('dicomweb_cache_invalidate', {
        reason,
        removed,
        source_name: this.sourceName,
      });
    }
    return removed;
  }

  /** 统计快照。 */
  stats(): CacheStats {
    const lookups = this.hits + this.misses;
    return {
      source_name: this.sourceName,
      hits: this.hits,
      misses: this.misses,
      invalidations: this.invalidations,
      saved_outbound_requests: this.savedOutboundRequests,
      entries: this.entries.size,
      hit_rate: lookups === 0 ? 0 : Number((this.hits / lookups).toFixed(4)),
    };
  }
}
