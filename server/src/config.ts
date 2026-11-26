/**
 * 运行期配置默认值：写回队列的退避时长与重试上限。
 *
 * 为什么单独立一个 config：退避口径是**产品承诺**的一部分，
 * 不是散落在代码里的魔数。院内运维要能回答两个问题：
 *   - 「我们最多重试几次？」——答 max_retries；
 *   - 「两次重试之间隔多久？」——答 base_delay_ms 与 factor。
 * 这两个数字写在**一处**、能被环境变量覆盖、能在命令行报告里打出来，
 * 才算说得清。
 *
 * 默认口径（第 n 次退避的等待时长 = `base_delay_ms × factor^(n-1)`）：
 *
 * | 重试次序 | 等待时长 |
 * |---|---|
 * | 第 1 次 | 1 秒（1000 ms × 4⁰） |
 * | 第 2 次 | 4 秒（1000 ms × 4¹） |
 * | 第 3 次 | 16 秒（1000 ms × 4²） |
 *
 * 「重试上限 3 次」= 首次投递之外最多再投 3 次，合计最多发出 4 次请求；
 * 三次退避都走完仍未拿到真回执，本版进死信（不再自动重投），
 * 交给人工重放通道处理（见 T30 的死信视图与 `npm run replay-writeback`）。
 *
 * 凭据纪律：这里只管**时长与次数**，不碰任何凭据；
 * 地址与令牌仍然只从 `OR_SCHEDULING_BASE_URL` / `OR_SCHEDULING_TOKEN` 读。
 */

/** 写回队列的默认退避口径（唯一真源）。 */
export const WRITEBACK_QUEUE_DEFAULTS = {
  /** 首次退避的等待时长（毫秒）。 */
  base_delay_ms: 1000,
  /** 退避倍数（每次退避在上一次基础上乘这个数）。 */
  factor: 4,
  /** 重试上限（不含首次投递）：退避重投最多 3 次。 */
  max_retries: 3,
  /**
   * 「投递中」状态的最大滞留时长（毫秒）。
   *
   * 进程在写回途中退出时，队列行会停在「投递中」——那一行没人再推，
   * 就等于这份方案永远送不出去。重启后由续跑通道把超过这个时长的
   * 「投递中」行退回「待投递」，重投仍带同一把幂等键。
   * 默认 60 秒：正常投递在几秒内就结束了，超过一分钟基本可以断定
   * 上一个进程已经不在了。
   */
  stuck_after_ms: 60000,
} as const;

/** 写回队列配置（退避时长 + 重试上限 + 中断续跑阈值）。 */
export interface WritebackQueueConfig {
  /** 首次退避的等待时长（毫秒）。 */
  base_delay_ms: number;
  /** 退避倍数。 */
  factor: number;
  /** 重试上限（不含首次投递）。 */
  max_retries: number;
  /** 「投递中」状态的最大滞留时长（毫秒）；超过即视为上一个进程已退出。 */
  stuck_after_ms: number;
}

/** 环境变量名（写进 `.env.example`，只列变量名不列值）。 */
export const WRITEBACK_QUEUE_ENV_KEYS = {
  base_delay_ms: 'WRITEBACK_RETRY_BASE_MS',
  factor: 'WRITEBACK_RETRY_FACTOR',
  max_retries: 'WRITEBACK_MAX_RETRIES',
  stuck_after_ms: 'WRITEBACK_STUCK_AFTER_MS',
} as const;

function readPositiveInt(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

function readPositiveNumber(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const parsed = Number.parseFloat(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

/**
 * 读一个**允许为 0** 的整数（毫秒）。
 *
 * 中断续跑阈值用这个：`0` 的含义是「任何卡在投递中的行都立刻续跑」，
 * 是演练与排障时要的口径，不该被当成非法值退回默认。
 */
function readNonNegativeInt(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

/**
 * 从环境变量解析写回队列配置。
 *
 * 口径：**配错不静默**——环境变量给了非法值（负数、零、非数字）时，
 * 退回默认值并在返回值里说明用了哪一份口径（`source` 字段），
 * 由调用方写进日志与报告，而不是悄悄用一个来路不明的数。
 */
export function resolveWritebackQueueConfig(
  env: Record<string, string | undefined> = process.env,
): WritebackQueueConfig & { source: 'defaults' | 'environment' } {
  const base = readPositiveInt(env[WRITEBACK_QUEUE_ENV_KEYS.base_delay_ms]);
  const factor = readPositiveNumber(env[WRITEBACK_QUEUE_ENV_KEYS.factor]);
  const maxRetries = readPositiveInt(env[WRITEBACK_QUEUE_ENV_KEYS.max_retries]);
  const stuck = readNonNegativeInt(env[WRITEBACK_QUEUE_ENV_KEYS.stuck_after_ms]);

  const config: WritebackQueueConfig = {
    base_delay_ms: base ?? WRITEBACK_QUEUE_DEFAULTS.base_delay_ms,
    factor: factor ?? WRITEBACK_QUEUE_DEFAULTS.factor,
    max_retries: maxRetries ?? WRITEBACK_QUEUE_DEFAULTS.max_retries,
    stuck_after_ms: stuck ?? WRITEBACK_QUEUE_DEFAULTS.stuck_after_ms,
  };
  const source =
    base === null && factor === null && maxRetries === null && stuck === null
      ? 'defaults'
      : 'environment';
  return { ...config, source };
}

/**
 * 第 n 次退避的等待时长（毫秒）。
 *
 * `retryIndex` 从 **1** 起算（第 1 次退避等 1 秒）；超出重试上限时返回 null
 * （「不该再退了」比「退一个算出来的巨大值」安全）。
 */
export function backoffDelayMs(
  retryIndex: number,
  config: Pick<WritebackQueueConfig, 'base_delay_ms' | 'factor' | 'max_retries'>,
): number | null {
  if (!Number.isInteger(retryIndex) || retryIndex < 1) return null;
  if (retryIndex > config.max_retries) return null;
  return Math.round(config.base_delay_ms * config.factor ** (retryIndex - 1));
}
