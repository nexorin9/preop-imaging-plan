/**
 * 判据版本追踪（spec.md §5.4「判据版本追踪与规则矩阵」）。
 *
 * 一句话职责：**「这一版方案当时是按哪版规则判的」必须能被一条查询回答出来。**
 *
 * 为什么需要它：
 * 规则会改（依据更新、判据修正、条款换版本）。方案一旦写回排台系统，
 * 内审调阅时问的是「这份方案按哪一版判据判的」——如果答案只能靠回忆，
 * 判据就等于没有版本管理。所以本模块把三样东西算成一个指纹：
 *
 *   1. **依据文件内容哈希**（`domain/corpus/records/…` 那份原文）；
 *   2. **规则定义哈希**（`domain/ruleBasis.ts` 里每条规则的算子、可判定性、依据指针）；
 *   3. **判据代码哈希**（判据所在的源文件，见 `rules/sources.ts`）。
 *
 * 三样里任何一样变了 → 指纹变 → **判据版本递增**。
 *
 * 「递增」不是哈希自带的，是**登记表**给的：版本登记表（默认 `data/rule-versions.json`）
 * 是一条**只增不改**的账本——同一个指纹永远映射到同一个版本号，
 * 指纹变了就追加一个新版本号。账本丢了，版本号会重新从头排，
 * 但**已写回方案条目上的版本号仍在条目里**，不会跟着漂。
 *
 * 三条纪律：
 *
 * 1. **登记表只增不改**：命中已有指纹就直接返回，不重排号——重排号会让
 *    「当时按哪版判的」这件事的答案前后不一致。
 * 2. **指纹变了才递增**：文件内容哈希用 `stat` 签名做缓存，
 *    判据文件没动就不重复读盘（`finalize()` 每判一条样例都要问一次版本）。
 * 3. **版本号不是判据强度**：版本号只说明「判据变过」，不说明「变好了」——
 *    好不好看的是金标准对拍的 precision / recall / 拒判率（`npm run eval:gold`）。
 *
 * 口径真源：
 * - 规则登记表：`domain/ruleBasis.ts`（经 `rules/basis.ts` 转出）；
 * - 判据代码位置：`rules/sources.ts`；
 * - 依据原文：`domain/corpus/records/core_systems_18_…html`（国卫医发〔2018〕8号）。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { RULE_BASIS, findRepoRoot, locateCorpusRecord } from './basis.ts';
import { criterionSourceFiles, locateRuleSource, projectRoot } from './sources.ts';
import type { RuleBasis } from '../domain/types.ts';

/* ------------------------------------------------------------------ *
 * 登记表的路径与读写
 * ------------------------------------------------------------------ */

/** 登记表路径的环境变量名。 */
export const RULE_SET_REGISTRY_ENV = 'PREOP_RULE_VERSIONS_PATH';

/** 登记表默认相对路径（相对项目根）。 */
export const RULE_SET_REGISTRY_RELATIVE = 'data/rule-versions.json';

/** 登记表读写出错。 */
export class RuleSetRegistryError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'RuleSetRegistryError';
    this.code = code;
  }
}

/** 登记表路径解析：显式参数 > 环境变量 > 项目根下的默认路径。 */
export function ruleSetRegistryPath(explicit?: string): string {
  if (explicit && explicit.trim() !== '') return resolve(explicit);
  const fromEnv = process.env[RULE_SET_REGISTRY_ENV];
  if (fromEnv && fromEnv.trim() !== '') return resolve(fromEnv);
  return resolve(projectRoot(), RULE_SET_REGISTRY_RELATIVE);
}

/** 一条规则在某个判据版本里的快照行。 */
export interface RuleSetSnapshotRow {
  rule_id: string;
  title: string;
  operator: string;
  decidability: string;
  empirical: boolean;
  /** 依据文件（官方条款；工程不变量为空）。 */
  basis_file: string;
  /** 文号（官方条款；工程不变量为空）。 */
  basis_doc_number: string;
  /** 条款（官方条款；工程不变量为 spec 出处）。 */
  basis_clause: string;
  /** 依据指针（逐字可读）。 */
  basis_pointer: string;
  /** 生效状态。 */
  status: string;
}

/** 一个判据版本的判据集合快照。 */
export interface RuleSetSnapshot {
  rows: RuleSetSnapshotRow[];
}

/** 判据版本（登记表中的一行）。 */
export interface RuleSetVersion {
  /** 版本号（从 1 起递增）。 */
  version: number;
  /** 版本标签（`rv-0001`）；判定结果与方案条目上落的就是它。 */
  label: string;
  /** 三合一指纹。 */
  digest: string;
  /** 依据文件内容哈希。 */
  basis_digest: string;
  /** 规则定义哈希。 */
  rule_digest: string;
  /** 判据代码哈希。 */
  criterion_digest: string;
  /** 本版本覆盖的规则号。 */
  rule_ids: string[];
  /** 登记时刻（院内时区口径 +08:00）。 */
  created_at: string;
  /** 当时的判据集合快照。 */
  snapshot: RuleSetSnapshot;
}

/** 判据版本登记表（只增不改的账本）。 */
export interface RuleSetRegistry {
  registry: string;
  updated_at: string;
  versions: RuleSetVersion[];
}

/** 版本号 → 标签（`rv-0001`）。 */
export function ruleSetLabel(version: number): string {
  return `rv-${String(version).padStart(4, '0')}`;
}

/** 院内时区口径的时刻（+08:00）。 */
export function hospitalNow(): string {
  const shifted = new Date(Date.now() + 8 * 60 * 60 * 1000);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}T${pad(
    shifted.getUTCHours(),
  )}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}+08:00`;
}

/** 读登记表；文件不存在时返回空账本。 */
export function readRuleSetRegistry(path: string): RuleSetRegistry {
  if (!existsSync(path)) {
    return { registry: '术前影像测量方案系统 · 判据版本登记表', updated_at: '', versions: [] };
  }
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw new RuleSetRegistryError(
      'RULE_SET_REGISTRY_UNREADABLE',
      `判据版本登记表读不出来：${path}（${String(error)}）`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new RuleSetRegistryError(
      'RULE_SET_REGISTRY_CORRUPTED',
      `判据版本登记表不是合法 JSON：${path}（${String(error)}）——` +
        '这份账本是判据变更的唯一留痕，坏了不能静默重建（重排版本号会让「当时按哪版判的」前后不一致）',
    );
  }
  const registry = parsed as Partial<RuleSetRegistry>;
  if (!Array.isArray(registry.versions)) {
    throw new RuleSetRegistryError(
      'RULE_SET_REGISTRY_CORRUPTED',
      `判据版本登记表缺 versions 数组：${path}`,
    );
  }
  return {
    registry: registry.registry ?? '术前影像测量方案系统 · 判据版本登记表',
    updated_at: registry.updated_at ?? '',
    versions: registry.versions,
  };
}

/** 写登记表（覆盖写；调用方负责保证只追加不改历史行）。 */
export function writeRuleSetRegistry(path: string, registry: RuleSetRegistry): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(registry, null, 2)}\n`, 'utf8');
}

/* ------------------------------------------------------------------ *
 * 指纹计算
 * ------------------------------------------------------------------ */

/** 指纹的输入（各字段可注入，便于测试「规则改动 → 版本递增」）。 */
export interface RuleSetDigestInput {
  /** 规则登记表快照（默认 `RULE_BASIS`）。 */
  rules?: Record<string, RuleBasis>;
  /** 依据文件（仓库内相对路径；默认取规则登记表里官方条款引用的文件）。 */
  basis_files?: string[];
  /** 判据源文件（项目内相对路径；默认取 `rules/sources.ts` 推导的清单）。 */
  criterion_files?: string[];
  /** 项目根（判据源文件的基准）。 */
  project_root?: string;
  /** 仓库根（依据语料的基准；默认自动向上找）。 */
  repo_root?: string;
}

/** 指纹结果。 */
export interface RuleSetDigest {
  /** 三合一指纹（判定结果与方案条目上落的就是它的前 12 位 + 版本号）。 */
  digest: string;
  /** 依据文件内容哈希。 */
  basis_digest: string;
  /** 规则定义哈希。 */
  rule_digest: string;
  /** 判据代码哈希。 */
  criterion_digest: string;
  /** 参与本指纹的依据文件（仓库内相对路径）。 */
  basis_files: string[];
  /** 参与本指纹的判据源文件（项目内相对路径）。 */
  criterion_files: string[];
  /** 本指纹覆盖的规则号。 */
  rule_ids: string[];
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** 规则登记表的规范化 JSON（键序固定，避免无关改动引起的假变更）。 */
export function canonicalRulesJson(rules: Record<string, RuleBasis>): string {
  return JSON.stringify(
    Object.values(rules)
      .map((rule) => ({
        rule_id: rule.rule_id,
        title: rule.title,
        operator: rule.operator,
        decidability: rule.decidability,
        empirical: rule.empirical,
        basis: rule.basis.map((item) => ({
          basis_file: item.basis_file,
          basis_doc_number: item.basis_doc_number,
          basis_clause: item.basis_clause,
          basis_text: item.basis_text,
          pointer: item.pointer,
        })),
      }))
      .sort((left, right) => left.rule_id.localeCompare(right.rule_id)),
  );
}

/** 文件状态签名（存在性 + mtime + size）：文件没动就不用重算哈希。 */
function fileSignature(path: string): string {
  try {
    const stat = statSync(path);
    return `${path}|1|${stat.mtimeMs}|${stat.size}`;
  } catch {
    return `${path}|0`;
  }
}

/** 规则表里引用到的官方依据文件（仓库内相对路径，去重排序）。 */
function basisFilesOf(rules: Record<string, RuleBasis>): string[] {
  const files = new Set<string>();
  for (const rule of Object.values(rules)) {
    for (const item of rule.basis) {
      if (item.basis_file.trim() === '') continue;
      files.add(item.basis_file);
    }
  }
  return [...files].sort();
}

interface DigestCacheEntry {
  signature: string;
  digest: RuleSetDigest;
}

const digestCache = new Map<string, DigestCacheEntry>();

/**
 * 算判据指纹。
 *
 * 三段内容各算一个哈希，再合成总指纹：
 * - **依据文件内容哈希**：官方依据原文（`domain/corpus/records/…`）的字节内容；
 *   文件定位不到时按「缺失」计入哈希（缺失本身也是要被版本记住的状态）。
 * - **规则定义哈希**：规则登记表的规范化 JSON。
 * - **判据代码哈希**：判据所在源文件的字节内容。
 */
export function computeRuleSetDigest(input: RuleSetDigestInput = {}): RuleSetDigest {
  const rules = input.rules ?? RULE_BASIS;
  const root = input.project_root ?? projectRoot();
  const repoRoot = input.repo_root ?? findRepoRoot();
  const basisFiles = input.basis_files ?? basisFilesOf(rules);
  const criterionFiles = input.criterion_files ?? criterionSourceFiles(root);

  const cacheKey = `${root}|${repoRoot}|${canonicalRulesJson(rules)}|${basisFiles.join(',')}|${criterionFiles.join(',')}`;
  const basisPaths = basisFiles.map((file) => {
    const located = locateCorpusRecord(file, repoRoot);
    return located ? located.html_path : resolve(repoRoot, file);
  });
  const criterionPaths = criterionFiles.map((file) => resolve(root, file));
  const signature = [
    ...basisPaths.map(fileSignature),
    ...criterionPaths.map(fileSignature),
  ].join('||');

  const cached = digestCache.get(cacheKey);
  if (cached && cached.signature === signature) return cached.digest;

  const basisParts: string[] = [];
  for (const file of basisFiles) {
    const located = locateCorpusRecord(file, repoRoot);
    if (!located) {
      basisParts.push(`${file}::MISSING`);
      continue;
    }
    basisParts.push(`${file}::${sha256(readFileSync(located.html_path))}`);
  }
  const basisDigest = sha256(basisParts.join('\n'));

  const ruleDigest = sha256(canonicalRulesJson(rules));

  const criterionParts: string[] = [];
  for (const file of criterionFiles) {
    const path = resolve(root, file);
    criterionParts.push(`${file}::${existsSync(path) ? sha256(readFileSync(path)) : 'MISSING'}`);
  }
  const criterionDigest = sha256(criterionParts.join('\n'));

  const digest = sha256(`basis:${basisDigest}\nrule:${ruleDigest}\ncriterion:${criterionDigest}`);
  const result: RuleSetDigest = {
    digest,
    basis_digest: basisDigest,
    rule_digest: ruleDigest,
    criterion_digest: criterionDigest,
    basis_files: basisFiles,
    criterion_files: criterionFiles,
    rule_ids: Object.keys(rules).sort(),
  };
  digestCache.set(cacheKey, { signature, digest: result });
  return result;
}

/* ------------------------------------------------------------------ *
 * 生效状态
 * ------------------------------------------------------------------ */

/** 生效状态的三个取值。 */
export const RULE_STATUS_ACTIVE = '生效';
export const RULE_STATUS_ACTIVE_EMPIRICAL = '生效（工程不变量）';
export const RULE_STATUS_NOT_IMPLEMENTED = '判据未落地';

/**
 * 一条规则在当前版本下的生效状态。
 *
 * 判据代码位置找不到 → 「判据未落地」：**不假装它已生效**。
 * 这一列是给质控看的——规则表上写着、但代码里没有对应判据的规则，
 * 必须让人一眼看出来，否则「按哪条判的」就是空话。
 */
export function ruleStatus(ruleId: string, empirical = false): string {
  const source = locateRuleSource(ruleId);
  if (!source || source.line === 0) return RULE_STATUS_NOT_IMPLEMENTED;
  return empirical ? RULE_STATUS_ACTIVE_EMPIRICAL : RULE_STATUS_ACTIVE;
}

/* ------------------------------------------------------------------ *
 * 快照与解析
 * ------------------------------------------------------------------ */

/** 造一个判据集合快照（登记时落进账本，供以后回看）。 */
export function buildRuleSetSnapshot(
  rules: Record<string, RuleBasis> = RULE_BASIS,
  ruleIds?: string[],
): RuleSetSnapshot {
  const ids = ruleIds ?? Object.keys(rules).sort();
  const rows: RuleSetSnapshotRow[] = ids.map((ruleId) => {
    const rule = rules[ruleId];
    if (!rule) {
      throw new RuleSetRegistryError(
        'RULE_SET_ORPHAN_RULE',
        `规则 ${ruleId} 在登记表里没有定义：判据快照不允许出现孤儿行`,
      );
    }
    return {
      rule_id: rule.rule_id,
      title: rule.title,
      operator: rule.operator,
      decidability: rule.decidability,
      empirical: rule.empirical,
      basis_file: rule.basis.map((item) => item.basis_file).filter((item) => item !== '').join(' | '),
      basis_doc_number: rule.basis.map((item) => item.basis_doc_number).filter((item) => item !== '').join(' | '),
      basis_clause: rule.basis.map((item) => item.basis_clause).join('、'),
      basis_pointer: rule.basis.map((item) => item.pointer).join(' | '),
      status: ruleStatus(rule.rule_id, rule.empirical),
    };
  });
  return { rows };
}

/** 解析选项。 */
export interface ResolveRuleSetOptions extends RuleSetDigestInput {
  /** 登记表路径。 */
  registry_path?: string;
  /** 时钟注入（测试用）。 */
  now?: () => string;
}

/**
 * 解析当前判据版本：命中已有指纹就返回旧版本号，指纹变了就追加新版本。
 *
 * 账本**只增不改**：同一个指纹永远映射到同一个版本号。
 */
export function resolveRuleSetVersion(options: ResolveRuleSetOptions = {}): RuleSetVersion {
  const digest = computeRuleSetDigest(options);
  const path = ruleSetRegistryPath(options.registry_path);
  const registry = readRuleSetRegistry(path);
  const existing = registry.versions.find((item) => item.digest === digest.digest);
  if (existing) return existing;

  const version = registry.versions.reduce((max, item) => Math.max(max, item.version), 0) + 1;
  const at = (options.now ?? hospitalNow)();
  const entry: RuleSetVersion = {
    version,
    label: ruleSetLabel(version),
    digest: digest.digest,
    basis_digest: digest.basis_digest,
    rule_digest: digest.rule_digest,
    criterion_digest: digest.criterion_digest,
    rule_ids: digest.rule_ids,
    created_at: at,
    snapshot: buildRuleSetSnapshot(options.rules ?? RULE_BASIS, digest.rule_ids),
  };
  registry.versions.push(entry);
  registry.updated_at = at;
  writeRuleSetRegistry(path, registry);
  return entry;
}

/** 按版本号或标签查登记项；查不到返回 null。 */
export function findRuleSetVersion(
  registry: RuleSetRegistry,
  key: string | number,
): RuleSetVersion | null {
  const text = String(key).trim();
  if (text === '') return null;
  if (/^\d+$/.test(text)) {
    const version = Number(text);
    return registry.versions.find((item) => item.version === version) ?? null;
  }
  return registry.versions.find((item) => item.label === text) ?? null;
}

const currentVersionCache = new Map<string, RuleSetVersion>();

/**
 * 当前判据版本标签（判定结果与方案条目上落的就是它）。
 *
 * 判据文件没动时直接走缓存（`stat` 签名比对），不重复读盘。
 *
 * 缓存键里带**登记表路径**：版本号是账本给的，同一份判据在不同账本里
 * 可能是不同的版本号（测试用临时账本、部署用正式账本）。
 * 缓存不带路径就会把一个账本的版本号错发给另一个账本。
 */
export function currentRuleSetVersion(options: ResolveRuleSetOptions = {}): RuleSetVersion {
  const digest = computeRuleSetDigest(options);
  const key = `${ruleSetRegistryPath(options.registry_path)}|${digest.digest}`;
  const cached = currentVersionCache.get(key);
  if (cached) return cached;
  const entry = resolveRuleSetVersion(options);
  currentVersionCache.set(key, entry);
  return entry;
}

/** 当前判据版本标签（`rv-0001` 形态的短串）。 */
export function currentRuleSetVersionLabel(options: ResolveRuleSetOptions = {}): string {
  return currentRuleSetVersion(options).label;
}

/** 清空进程内的版本缓存（测试用：改完判据文件后要重新解析）。 */
export function resetRuleSetVersionCache(): void {
  currentVersionCache.clear();
  digestCache.clear();
}

/* ------------------------------------------------------------------ *
 * 按版本回看
 * ------------------------------------------------------------------ */

/** 回看结果。 */
export interface RuleSetRecall {
  /** 是否查到了。 */
  found: boolean;
  /** 查的台次。 */
  case_id: string;
  /** 查的方案版本。 */
  plan_version: number;
  /** 该方案版本上记录的判据版本标签。 */
  rule_set_version: string | null;
  /** 当时的判据版本（查不到为 null）。 */
  version: RuleSetVersion | null;
  /** 没查到时写清原因（中文）。 */
  reason: string;
}

/**
 * 按标签回看当时的判据集合（版本号 + 矩阵快照）。
 *
 * 只认**登记在案的**版本：标签在账本里查不到时如实说「查不到」，
 * 不拿当前判据凑数——拿当前判据冒充当时的判据，正是这个模块要防的事。
 */
export function recallRuleSetByLabel(
  label: string | null,
  options: { registry_path?: string; case_id?: string; plan_version?: number } = {},
): RuleSetRecall {
  const caseId = options.case_id ?? '';
  const planVersion = options.plan_version ?? 0;
  const text = (label ?? '').trim();
  if (text === '') {
    return {
      found: false,
      case_id: caseId,
      plan_version: planVersion,
      rule_set_version: null,
      version: null,
      reason: '该方案版本没有记录判据版本：无法回答「当时按哪版规则判的」（历史数据在判据版本追踪上线前落库）',
    };
  }
  const registry = readRuleSetRegistry(ruleSetRegistryPath(options.registry_path));
  const version = findRuleSetVersion(registry, text);
  if (!version) {
    return {
      found: false,
      case_id: caseId,
      plan_version: planVersion,
      rule_set_version: text,
      version: null,
      reason: `判据版本登记表里查不到「${text}」：该版本的登记行缺失（账本可能被覆盖或换机），无法还原当时的判据集合`,
    };
  }
  return {
    found: true,
    case_id: caseId,
    plan_version: planVersion,
    rule_set_version: version.label,
    version,
    reason: `按判据版本 ${version.label} 回看：登记于 ${version.created_at}，指纹 ${version.digest.slice(0, 12)}…`,
  };
}

/** 供 CLI 与 store 使用的默认登记表路径（诊断用）。 */
export function describeRegistryLocation(path?: string): string {
  return ruleSetRegistryPath(path);
}

/** 供测试清理用的默认库目录（不删业务数据，只删判据版本账本）。 */
export function defaultRegistryJoin(name: string): string {
  return join(projectRoot(), 'data', name);
}
