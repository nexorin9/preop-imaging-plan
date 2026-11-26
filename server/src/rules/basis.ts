/**
 * 条款依据常量（spec.md §5 规则表的代码化）。
 *
 * 一句话职责：**「这条判定按哪条款、哪份文件判的」必须能被一条查询回答出来。**
 *
 * 为什么要单独一个模块：判定算子（`rules/engine.ts`）、写回闸口（`rules/writebackGate.ts`）、
 * 重放复检（`writeback/replay.ts`）、方案条目依据（`domain/ruleBasis.ts`）、
 * 审计引用（`domain/audit.ts`）五处都要引用同一份依据表。
 * 依据表如果各写各的，迟早出现「同一个规则号，两处说两种条款」——
 * 那种表看着齐全，其实谁也不敢拿去质控问一句。
 *
 * 所以本模块**不另立一份真相**：
 * 规则登记表的唯一真源是 `domain/ruleBasis.ts`（那里已经与 `tests/gold/` 的
 * `expected_basis` / `expected_basis_text` 逐字对过拍），本模块只做三件事：
 *   1. 把它作为**依据常量的唯一出口**再导出（外面一律从这里取）；
 *   2. 登记**硬拒判组**（R1 / R3 / R5 / R7 / R9）——这五条只挡写回，不挡排台与开台；
 *   3. 提供**依据自检**用的定位器：在仓库里找到依据文件，并把原文读出来给逐字核对用。
 *
 * 基准原文：`domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html`
 * （**国卫医发〔2018〕8号**）。检索方式：
 * `python3 cf_corpus.py --show core_systems_18 --lines 400`。
 */

import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CORPUS_DOC_NUMBER,
  CORPUS_FILE,
  RULE_BASIS,
  basisSummary,
  entryBasisRef,
  ruleBasis,
} from '../domain/ruleBasis.ts';
import type { BasisPointer, RuleBasis } from '../domain/types.ts';

/** 依据登记表的唯一出口（外面一律从这里取，不直接 import `domain/ruleBasis.ts`）。 */
export { CORPUS_DOC_NUMBER, CORPUS_FILE, RULE_BASIS, basisSummary, entryBasisRef, ruleBasis };
export type { BasisPointer, RuleBasis };

/** 依据语料目录（仓库内相对路径）。 */
export const CORPUS_RECORDS_DIR = 'domain/corpus/records';

/**
 * 硬拒判组：写回前必须过的五条。
 *
 * 「硬拒判」= **只挡写回**，不挡排台看板与开台：
 * 方案没过这五条，台次照样排在排台板上、器械岗照样按方案卡备料，
 * 只是这份方案**不挂回排台业务系统**。理由：写回是把院内业务状态改掉的动作，
 * 不合规的方案改不得；而看板上的方案卡是给术者与护士看的中间产物，
 * 拦它只会让现场以为「系统坏了」，反而掩盖了真正的问题（哪一条不合规、缺什么）。
 *
 * 判不了的东西不进这个组（见 spec.md §5「判不了清单」）：
 * 入路方案是否合理、病灶性质、术式选择——这些是临床判断，本产品不碰。
 */
export const HARD_REJECT_RULE_IDS = ['R1', 'R3', 'R5', 'R7', 'R9'] as const;

export type HardRejectRuleId = (typeof HARD_REJECT_RULE_IDS)[number];

/** 硬拒判组逐条的口径说明（README / 报告 / 界面提示共用同一份说法）。 */
export const HARD_REJECT_RULE_NOTES: Record<HardRejectRuleId, string> = {
  R1: '方案条目必须绑定到具体影像序列或实例——否则这条数出自哪张片子说不清',
  R3: '方案须由术者本人确认——代确认的方案不挂回排台',
  R5: '至少两种身份查对方式，且不得以床号作标识',
  R7: '患者诊疗信息使用遵循合法依规正当必要——写回体不夹带患者可识别明细',
  R9: '同台次同版本重复提交不得产生第二份方案（工程不变量 · 经验推断）',
};

/** 硬拒判组的错误码前缀（与 `writeback/errors.ts` 的错误码命名同族，便于排障时按前缀搜）。 */
export const RULE_ERROR_CODES = [
  /** R1：条目没有绑定到序列或实例。 */
  'RULE_R1_UNBOUND_ENTRY',
  /** R3：确认人不是本台次术者 / 缺确认人 / 查不到术者。 */
  'RULE_R3_NOT_SURGEON',
  /** R5：身份查对不成立（缺第二种标识 / 用了床号 / 串台）。 */
  'RULE_R5_IDENTITY',
  /** R7：写回体夹带白名单外的字段或患者可识别明细。 */
  'RULE_R7_FIELD_NOT_ALLOWED',
  /** R9：幂等键与台次版本对不上 / 同键内容冲突。 */
  'RULE_R9_IDEMPOTENCY',
] as const;

export type RuleErrorCode = (typeof RULE_ERROR_CODES)[number];

/** 官方条款覆盖的规则号（排除工程不变量 R9 / U1 / E*）。 */
export function officialRuleIds(): string[] {
  return Object.values(RULE_BASIS)
    .filter((rule) => !rule.empirical)
    .map((rule) => rule.rule_id);
}

/** 工程不变量覆盖的规则号（依据表里没有官方条款的那些）。 */
export function empiricalRuleIds(): string[] {
  return Object.values(RULE_BASIS)
    .filter((rule) => rule.empirical)
    .map((rule) => rule.rule_id);
}

/** 依据文件在仓库里的位置。 */
export interface CorpusRecordLocation {
  /** 仓库根（依据路径以它为基准）。 */
  repo_root: string;
  /** 依据文件（HTML）的绝对路径。 */
  html_path: string;
  /** 同名纯文本副本的绝对路径（逐字核对原文用；没有则为 null）。 */
  text_path: string | null;
  /** 依据文件在仓库里的相对路径。 */
  relative_path: string;
}

/** 本文件所在目录（用于向上找仓库根）。 */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * 向上找仓库根：找「里面有 domain/corpus/records 的那一层」。
 *
 * 产品代码在 `<round>/preop-imaging-plan/`，依据语料在 `<round>/domain/`，
 * 所以要从产品目录往上走一层。写死相对路径 `../../domain/...` 会在
 * 产品目录被搬到别处时断掉，所以这里用「找目录」而不是「拼路径」。
 */
export function findRepoRoot(startDir: string = MODULE_DIR): string {
  let dir = resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(dir, CORPUS_RECORDS_DIR))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(startDir);
}

/**
 * 定位依据文件。
 *
 * 依据表里记的是仓库内相对路径（`domain/corpus/records/xxx.html`），
 * 这里按**文件名**在 `domain/corpus/records/` 下找——
 * 相对路径写对了但仓库根换了位置时，靠文件名仍能找回来。
 */
export function locateCorpusRecord(
  basisFile: string,
  repoRoot: string = findRepoRoot(),
): CorpusRecordLocation | null {
  const name = basename(basisFile);
  if (name === '') return null;
  const htmlPath = join(repoRoot, CORPUS_RECORDS_DIR, name);
  if (!existsSync(htmlPath)) return null;
  const textPath = htmlPath.replace(/\.html$/, '.txt');
  return {
    repo_root: repoRoot,
    html_path: htmlPath,
    text_path: existsSync(textPath) ? textPath : null,
    relative_path: `${CORPUS_RECORDS_DIR}/${name}`,
  };
}

/** 把 HTML 依据文件摊平成纯文本（去掉标签、反转义实体）。 */
export function flattenHtml(raw: string): string {
  const withoutScript = raw.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
  const withoutTags = withoutScript.replace(/<[^>]+>/g, '');
  return withoutTags
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * 读出依据原文（优先读同名纯文本副本；没有就读 HTML 并摊平）。
 *
 * 自检用：**依据表里写的原文摘录，必须在这份原文里逐字找得到。**
 */
export function readCorpusText(location: CorpusRecordLocation): string {
  if (location.text_path) {
    return readFileSync(location.text_path, 'utf8');
  }
  return flattenHtml(readFileSync(location.html_path, 'utf8'));
}

/**
 * 依据自检：某条规则的依据指针能不能在仓库里定位到文件、原文摘录是否逐字命中。
 *
 * 返回逐条结论，**不抛异常**——自检是要把「哪一条没对上」说清楚，
 * 不是让整个进程挂掉。
 */
export interface BasisPointerCheck {
  rule_id: string;
  /** 依据指针。 */
  pointer: BasisPointer;
  /** 依据文件能不能定位到。 */
  file_located: boolean;
  /** 原文摘录是否在依据文件里逐字命中。 */
  text_matched: boolean;
  /** 依据文件在仓库里的相对路径。 */
  relative_path: string | null;
  /** 没对上时写清原因。 */
  problem: string | null;
}

export interface BasisSelfCheckResult {
  /** 是否全部对得上。 */
  ok: boolean;
  /** 逐条结论。 */
  checks: BasisPointerCheck[];
  /** 没对上的条数。 */
  failed: number;
}

/**
 * 对一组依据指针做自检。
 *
 * **只查官方条款**：工程不变量（R9 / U1 / E*）本来就没有官方文件，
 * 它们的依据指针形态是「工程不变量 · spec 出处（…·经验推断）」，
 * 拿文件去定位必然对不上——那不是缺陷，是标注本身说了「没官方出处」。
 */
export function selfCheckBasisPointers(
  ruleIds: readonly string[],
  repoRoot: string = findRepoRoot(),
): BasisSelfCheckResult {
  const checks: BasisPointerCheck[] = [];
  for (const ruleId of ruleIds) {
    const rule = ruleBasis(ruleId);
    for (const pointer of rule.basis) {
      if (pointer.basis_file === '') {
        checks.push({
          rule_id: ruleId,
          pointer,
          file_located: true,
          text_matched: true,
          relative_path: null,
          problem: null,
        });
        continue;
      }
      const location = locateCorpusRecord(pointer.basis_file, repoRoot);
      if (!location) {
        checks.push({
          rule_id: ruleId,
          pointer,
          file_located: false,
          text_matched: false,
          relative_path: null,
          problem: `依据文件在 ${CORPUS_RECORDS_DIR}/ 下定位不到：${pointer.basis_file}`,
        });
        continue;
      }
      const corpusText = readCorpusText(location);
      const matched = corpusText.includes(pointer.basis_text);
      checks.push({
        rule_id: ruleId,
        pointer,
        file_located: true,
        text_matched: matched,
        relative_path: location.relative_path,
        problem: matched
          ? null
          : `原文摘录在 ${location.relative_path} 里逐字找不到：${pointer.basis_text}`,
      });
    }
  }
  const failed = checks.filter((check) => !check.file_located || !check.text_matched).length;
  return { ok: failed === 0, checks, failed };
}
