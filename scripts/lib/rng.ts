/**
 * 确定性随机源（线性同余发生器）。
 *
 * 为什么不用 `Math.random`：压测集必须**同种子两次运行逐字节一致**，
 * 否则性能数字不可复现、问题无法定位（「昨天还慢，今天不慢了」没法查）。
 * `Math.random` 不可播种，所以自建 LCG。
 *
 * 算法与 `scripts/gen-stress.ts`、`scripts/perf-dicomweb.ts` 原先内联的版本
 * 完全一致（a = 1664525、c = 1013904223、m = 2^32），迁移到本模块后，
 * 两处脚本的产出保持逐字节不变（见 `reports/dataset-gen.json` 的对照说明）。
 */

export class Lcg {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** 下一个 [0, 1) 浮点数。 */
  next(): number {
    this.state = (this.state * 1664525 + 1013904223) >>> 0;
    return this.state / 0x100000000;
  }

  /** [0, maxExclusive) 整数；maxExclusive ≤ 0 时返回 0。 */
  int(maxExclusive: number): number {
    if (!Number.isFinite(maxExclusive) || maxExclusive <= 0) {
      return 0;
    }
    return Math.floor(this.next() * maxExclusive);
  }

  /** [minInclusive, maxInclusive] 闭区间整数。 */
  range(minInclusive: number, maxInclusive: number): number {
    if (maxInclusive <= minInclusive) {
      return minInclusive;
    }
    return minInclusive + this.int(maxInclusive - minInclusive + 1);
  }

  /** 以给定概率返回 true（probability ∈ [0, 1]）。 */
  bool(probability: number): boolean {
    if (probability <= 0) {
      return false;
    }
    if (probability >= 1) {
      return true;
    }
    return this.next() < probability;
  }

  /** 从数组里取一项；数组为空时抛错（不留静默默认值）。 */
  pick<T>(items: readonly T[]): T {
    if (items.length === 0) {
      throw new Error('Lcg.pick：候选集合为空');
    }
    return items[this.int(items.length)] as T;
  }
}
