/**
 * 台次取数来源解析与降级接力。
 *
 * 台次事实有三种真实取数形态（只读视图 / 文件投递 / 排台接口），
 * 三路归一之后产出的是**同一个** `CaseRecord`（见 `adapters/__tests__/conformanceHarness.ts`
 * 的三路合验）。台次板因此不需要关心「这一行是从哪来的」，
 * 只关心两件事：
 *
 * 1. **现在读的是哪一路**（界面顶部必须标出来，术者要能判断数据新不新）；
 * 2. **这一路不可用时改走哪一路**（院内现场只有一路是通的，其余是配错或没开权限）。
 *
 * 因此这里做两件事：
 *
 * - **来源顺序可配置**：环境变量 `PREOP_CASE_SOURCE` 指定首选来源
 *   （`scheduling_api` 排台正式接口 / `his_sql_view` 只读视图 / `scheduling_xlsx` 文件投递 /
 *   `auto` 自动）。默认 `auto`＝接口 → 视图 → 文件投递（接口最快，文件投递最不依赖网络）。
 * - **降级接力**：一路整体受限（连不上 / 没权限 / 视图改名 / 没投递）时**自动改走下一路**，
 *   并把每一路的尝试结果都记下来（谁成功、谁受限、受限的原因与建议动作）。
 *   接力不是「静默换源」——台次板顶部会显示当前用的是哪一路，
 *   报告里也留着完整尝试链。
 *
 * 失败契约沿用 `adapters/types.ts`：行级坏行不丢，整路不可用才叫受限。
 */

import { HisSqlViewAdapter } from './sqlAdapter.ts';
import { SchedulingFileAdapter } from './fileAdapter.ts';
import { SchedulingApiAdapter } from './restAdapter.ts';
import type { CaseDateRange, CaseFetchResult, CaseSourceAdapter, CaseSourceId, CaseSourceRestriction } from './types.ts';
import { silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';

/** 来源偏好的取值（`auto` = 按默认顺序接力）。 */
export type CaseSourcePreference = CaseSourceId | 'auto';

/** 默认接力顺序：接口最快 → 视图最稳 → 文件投递最不依赖网络。 */
export const DEFAULT_CASE_SOURCE_ORDER: readonly CaseSourceId[] = [
  'scheduling_api',
  'his_sql_view',
  'scheduling_xlsx',
];

/** 来源中文名（界面顶部标注用）。 */
export const CASE_SOURCE_LABELS: Record<CaseSourceId, string> = {
  scheduling_api: '排台正式接口',
  his_sql_view: '只读视图',
  scheduling_xlsx: '文件投递',
};

/** 解析来源偏好（认不出时按 `auto`，并在说明里写明）。 */
export function resolveCaseSourcePreference(env: NodeJS.ProcessEnv = process.env): {
  preference: CaseSourcePreference;
  note: string;
} {
  const raw = (env.PREOP_CASE_SOURCE ?? '').trim().toLowerCase();
  if (raw === '') {
    return { preference: 'auto', note: '未配置 PREOP_CASE_SOURCE，按自动接力（接口 → 视图 → 文件投递）' };
  }
  if (raw === 'auto') {
    return { preference: 'auto', note: 'PREOP_CASE_SOURCE=auto，按自动接力（接口 → 视图 → 文件投递）' };
  }
  if (raw === 'scheduling_api' || raw === 'his_sql_view' || raw === 'scheduling_xlsx') {
    return { preference: raw, note: `PREOP_CASE_SOURCE=${raw}，首选该来源，受限时自动改走下一路` };
  }
  return {
    preference: 'auto',
    note: `PREOP_CASE_SOURCE=${raw} 不是已知来源（scheduling_api / his_sql_view / scheduling_xlsx / auto），已按自动接力处理`,
  };
}

/**
 * 来源顺序：首选来源排在最前，其余按默认顺序补在后面。
 *
 * 这样「指定了视图」不等于「视图挂了就不给数据」——院内现场常见的就是
 * 视图没开权限、但排台接口是通的。
 */
export function resolveCaseSourceOrder(
  preference: CaseSourcePreference = 'auto',
): CaseSourceId[] {
  if (preference === 'auto') return [...DEFAULT_CASE_SOURCE_ORDER];
  return [preference, ...DEFAULT_CASE_SOURCE_ORDER.filter((id) => id !== preference)];
}

/** 一次来源尝试的结果（谁成功、谁受限、为什么）。 */
export interface CaseFetchAttempt {
  source: CaseSourceId;
  source_label: string;
  /** 这一路是否取到了台次。 */
  ok: boolean;
  /** 这一路是否整体受限。 */
  restricted: boolean;
  /** 受限说明（不受限时为 null）。 */
  restriction: CaseSourceRestriction | null;
  /** 取到的台次数。 */
  case_count: number;
  /** 降级行数。 */
  degraded_count: number;
  /** 本次尝试耗时（毫秒）。 */
  duration_ms: number;
  /** 一行可读的结论。 */
  detail: string;
}

/** 一次台次取数的完整结果。 */
export interface CaseFetchOutcome {
  /** 是否取到了台次（false = 全部来源都不可用）。 */
  ok: boolean;
  /** 成功那一路的取数结果；全部失败时为 null。 */
  result: CaseFetchResult | null;
  /** 成功那一路的来源。 */
  source: CaseSourceId | null;
  /** 每一路的尝试结果（按尝试顺序）。 */
  attempts: CaseFetchAttempt[];
  /** 全部来源都不可用时的说明（取最后一次受限的说明）。 */
  restriction: CaseSourceRestriction | null;
}

/** 构造三个来源的适配器（凭据与地址一律走环境变量）。 */
export function createCaseAdapters(options: {
  env?: NodeJS.ProcessEnv;
  logger?: StructuredLogger;
} = {}): Map<CaseSourceId, CaseSourceAdapter> {
  const env = options.env ?? process.env;
  const logger = options.logger ?? silentLogger;
  return new Map<CaseSourceId, CaseSourceAdapter>([
    ['scheduling_api', new SchedulingApiAdapter({ env, logger })],
    ['his_sql_view', new HisSqlViewAdapter({ env })],
    ['scheduling_xlsx', new SchedulingFileAdapter({ env, logger })],
  ]);
}

/**
 * 按顺序取台次：一路受限就改走下一路。
 *
 * 判定「这一路可用」的口径：**既没有整体受限，也没有整批拒收**。
 * 整批拒收（关键列缺失）同样是不可用——那说明源改了结构，
 * 换一路拿到的台次才是对的。
 */
export async function fetchCasesFromSources(
  adapters: Map<CaseSourceId, CaseSourceAdapter>,
  order: readonly CaseSourceId[],
  range: CaseDateRange,
  options: { logger?: StructuredLogger; now?: () => number } = {},
): Promise<CaseFetchOutcome> {
  const logger = options.logger ?? silentLogger;
  const now = options.now ?? (() => Date.now());
  const attempts: CaseFetchAttempt[] = [];
  let lastRestriction: CaseSourceRestriction | null = null;

  for (const sourceId of order) {
    const adapter = adapters.get(sourceId);
    if (!adapter) continue;
    const startedAt = now();
    try {
      const result = await adapter.fetchCases(range);
      const duration = Math.max(0, now() - startedAt);
      const restricted = result.source_restricted === true;
      const rejected = result.missing_columns.length > 0 && result.cases.length === 0;
      const ok = !restricted && !rejected;
      const restriction = result.restriction ?? null;
      if (restriction) lastRestriction = restriction;

      attempts.push({
        source: sourceId,
        source_label: adapter.sourceLabel,
        ok,
        restricted: restricted || rejected,
        restriction,
        case_count: result.cases.length,
        degraded_count: result.degraded.length,
        duration_ms: duration,
        detail: ok
          ? `取到 ${result.cases.length} 条台次`
          : rejected
            ? `整批拒收：源里缺关键列 ${result.missing_columns.join('、')}`
            : (restriction?.message ?? '来源不可用'),
      });

      if (ok) {
        return {
          ok: true,
          result,
          source: sourceId,
          attempts,
          restriction: null,
        };
      }
      logger.warn('case_source_fallback', {
        source: sourceId,
        restricted: restricted || rejected,
        missing_columns: result.missing_columns,
      });
    } catch (error) {
      const duration = Math.max(0, now() - startedAt);
      const message = error instanceof Error ? error.message : String(error);
      attempts.push({
        source: sourceId,
        source_label: adapter.sourceLabel,
        ok: false,
        restricted: true,
        restriction: {
          code: 'CASE_SOURCE_THREW',
          badge: '来源不可用',
          message,
          action: '请核对该来源的连接配置与运行状态',
          scope: 'all_cases',
          fallback_source: null,
          original_error_code: null,
          detail: message,
        },
        case_count: 0,
        degraded_count: 0,
        duration_ms: duration,
        detail: `取数时抛出异常：${message}`,
      });
      logger.warn('case_source_error', { source: sourceId, reason: message });
    }
  }

  return {
    ok: false,
    result: null,
    source: null,
    attempts,
    restriction: lastRestriction,
  };
}
