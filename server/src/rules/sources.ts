/**
 * 判据代码位置登记（规则号 → 文件 + 函数）。
 *
 * 一句话职责：**「改哪一行判据」必须能落到具体文件与具体函数上。**
 *
 * 为什么要单独一个模块（而不是留在 `rules/attribution.ts` 里）：
 * 这张表被三处共用——
 *   1. `rules/attribution.ts`：误判归因报告的「最小修正方案」要写「改哪一行」；
 *   2. `rules/version.ts`：判据版本指纹要把**判据所在文件**的内容哈希算进去
 *      （判据改了，判据版本就必须递增）；
 *   3. `rules/matrix.ts`：规则矩阵的「生效状态」列要回答
 *      「这条规则在当前版本下到底有没有判据代码」。
 *
 * 而 `rules/attribution.ts` 本身要 import `rules/evaluate.ts`，
 * `rules/evaluate.ts` 又要 import `rules/version.ts`——
 * 如果这张表留在 attribution.ts 里，version.ts 就得反向 import attribution.ts，
 * 三个模块会绕成一个环。所以这张表下沉到本模块（叶子模块，只依赖 node 内置）。
 *
 * 纪律：**规则号写错要当场炸**。`locateRuleSource` 查不到时返回 null，
 * 由调用方决定怎么报；矩阵的「生效状态」列会把这种规则标成「判据未落地」，
 * 不假装它已生效。
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 一条规则的判据落在哪个文件的哪个函数上。 */
export interface RuleSourceRef {
  /** 仓库内相对路径。 */
  file: string;
  /** 函数 / 符号名。 */
  symbol: string;
  /** 这段判据管什么（一句话）。 */
  what: string;
}

/**
 * 规则号 → 判据代码位置。
 *
 * 人工维护的索引；行号在报告生成时现查（`locateRuleSource`），
 * 行号变了不会写错。
 */
export const RULE_SOURCE_REGISTRY: Record<string, RuleSourceRef> = {
  R1: {
    file: 'server/src/rules/engine.ts',
    symbol: 'checkR1',
    what: '方案条目必须绑定到具体影像序列或实例（含归档清单里的 UID 存在性核对）',
  },
  R2: {
    file: 'server/src/rules/hints.ts',
    symbol: 'checkR2',
    what: '术前讨论结论回写契约校验（回执缺病历号即不算已记入，转待写队列）',
  },
  R3: {
    file: 'server/src/rules/engine.ts',
    symbol: 'checkR3',
    what: '术者本人确认（双路径：确认人 + 确认瞬间登录工号任一不符即拒判）',
  },
  R4: {
    file: 'server/src/rules/hints.ts',
    symbol: 'checkR4',
    what: '手术医嘱与方案确认的次序比对（提示，不阻断）',
  },
  R5: {
    file: 'server/src/domain/binding.ts',
    symbol: 'validateIdentityKeys',
    what: '身份查对（绑定主键 + 禁以床号作标识 + 第二种身份标识）',
  },
  R6: {
    file: 'server/src/rules/hints.ts',
    symbol: 'checkR6',
    what: '方案卡三方签名字段位校验（术者 / 器械 / 巡回）',
  },
  R7: {
    file: 'server/src/rules/engine.ts',
    symbol: 'checkR7',
    what: '写回体字段白名单（禁夹带患者可识别明细）',
  },
  R8: {
    file: 'server/src/rules/hints.ts',
    symbol: 'checkR8',
    what: '手术分级授权目录比对（目录未配置时不提示不报错）',
  },
  R9: {
    file: 'server/src/rules/engine.ts',
    symbol: 'checkR9',
    what: '幂等键与版本链校验（同台次同版本不得产生第二份方案）',
  },
  U1: {
    file: 'server/src/measurements/geometry.ts',
    symbol: 'resolveLengthUnit',
    what: '同一台次内 mm / cm 混用的单位口径冲突（显式失败，不静默换算）',
  },
  E1: {
    file: 'server/src/domain/planVersion.ts',
    symbol: 'assertVersionChainIntegrity',
    what: '版本链完整性（版本号连续递增且不重复，跳号提交被拒）',
  },
  E2: {
    file: 'server/src/domain/planVersion.ts',
    symbol: 'assertCancelIntent',
    what: '撤销语义（提交更高版本取消，不物理删除旧版本）',
  },
  E3: {
    file: 'server/src/hanging/match.ts',
    symbol: 'matchTemplate',
    what: '科室入路模板适用性（不匹配只标注降级原因，不阻断测量）',
  },
  E4: {
    file: 'server/src/rules/evaluate.ts',
    symbol: 'evaluateInput',
    what: '归档不可达（除授权失效外的错误）导致的级联降级',
  },
  E5: {
    file: 'server/src/rules/evaluate.ts',
    symbol: 'evaluateInput',
    what: '归档授权失效（401 / 403）导致的级联降级',
  },
  E6: {
    file: 'server/src/domain/planEntry.ts',
    symbol: 'buildPlanEntries',
    what: '层号与序列声明切片数的交叉校验',
  },
};

/** 规则登记表本身（依据与可判定性的真源）。 */
export const RULE_REGISTRY_FILE = 'server/src/domain/ruleBasis.ts';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/** 项目根目录（本模块在 `server/src/rules/` 下，往上三级）。 */
export function projectRoot(): string {
  return resolve(MODULE_DIR, '..', '..', '..');
}

/**
 * 判据所在源文件清单（去重后按字典序）。
 *
 * 判据版本指纹要把这些文件的内容哈希算进去：**改其中任何一个，判据版本就递增**。
 * 清单由 `RULE_SOURCE_REGISTRY` 推导（谁登记了判据位置，谁的代码就算判据），
 * 另加规则登记表本身——依据改了就该换版本。
 */
export function criterionSourceFiles(root: string = projectRoot()): string[] {
  const files = new Set<string>([RULE_REGISTRY_FILE]);
  for (const ref of Object.values(RULE_SOURCE_REGISTRY)) {
    files.add(ref.file);
  }
  return [...files].sort();
}

/** 查一条规则判据函数的行号（1 起）。查不到时返回 0。 */
export function locateRuleSource(ruleId: string): { file: string; symbol: string; line: number } | null {
  const ref = RULE_SOURCE_REGISTRY[ruleId];
  if (!ref) return null;
  const path = join(projectRoot(), ref.file);
  if (!existsSync(path)) return null;
  const lines = readFileSync(path, 'utf8').split('\n');
  const needle = ref.symbol;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.includes(needle)) continue;
    // 只认「声明处」：函数声明、const 声明或类方法，不认调用处。
    if (/export\s+(async\s+)?function\s+/.test(line) || /function\s+/.test(line) || /const\s+\w+\s*=/.test(line)) {
      return { file: ref.file, symbol: needle, line: index + 1 };
    }
  }
  return { file: ref.file, symbol: needle, line: 0 };
}
