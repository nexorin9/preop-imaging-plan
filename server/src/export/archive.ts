/**
 * 产物归档目录（T55 · M11-b）。
 *
 * 术者量完一台手术，产出的东西要**送到该去的地方**：
 *
 * - 方案卡 → 打印出来夹进病历，器械岗照着备料；
 * - 测量明细 → 贴进术前讨论底稿；
 * - 审计包 → 内审与质控调阅时，一次性拿到「这版方案是怎么来的」的完整证据。
 *
 * 这三样东西以前是**散在各个命令的产物里**的：方案卡在 `out/`，
 * 测量 CSV 在 `out/`，审计流水在 `reports/`。找一份「某台次第 1 版的全套产物」
 * 要人工在三个目录里翻——而内审调阅恰恰最常问这一句。
 *
 * 本模块把「归档」这件事收成一条明确的口径：
 *
 * ```
 * reports/exports/<台次号>/v<版本号>/
 * ├── plan-card-<台次号>-v<版本号>.html    方案卡（自带样式，可直接打印）
 * ├── plan-entries-<台次号>-v<版本号>.csv  方案条目（与方案卡同源，行行对应）
 * ├── audit-package-<台次号>-v<版本号>.json 审计包（条目 + 回执 + 审计流水 + 元数据快照）
 * └── manifest-<台次号>-v<版本号>.json    归档清单（每个产物的字节数 / 指纹 / 脱敏状态）
 * ```
 *
 * 三条纪律：
 *
 * 1. **文件名必含台次号与版本号**。病历夹里同时躺着三版方案卡时，
 *    文件名是唯一区分它们的东西——只有 `plan-card.html` 的目录等于没归档。
 * 2. **清单记指纹**。归档产物进了病历夹之后可能被单独抽出来核对，
 *    清单里有 sha256 与字节数，才答得出「这份还是不是当初那一份」。
 * 3. **归档目录不进版本库**。里面装的是**某一台次**的业务产物，
 *    随台次走、随归档走，不随代码走（见 `.gitignore`）。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/utils/index.ts`
 * 的 `downloadCSVReport`）只提供「观察结果 → CSV → 下载」这一条出口，
 * **没有**归档目录、没有清单、没有台次/版本维度的命名。本模块把同一条
 * 「量完的东西要带走」的主路径扩成院内场景真正需要的形态（见 spec.md §11「开源对照」）。
 */

import { createHash } from 'node:crypto';

import { join } from 'node:path';

/** 归档根目录（相对项目根）。 */
export const ARCHIVE_ROOT_DIR = join('reports', 'exports');

/** 归档产物类别。 */
export const ARCHIVE_ARTIFACT_KINDS = [
  /** 方案卡导出页（HTML，可直接打印）。 */
  'plan_card',
  /** 方案条目 CSV（与方案卡同源，行行对应）。 */
  'plan_entries_csv',
  /** 审计包（JSON 证据包）。 */
  'audit_package',
  /** 归档清单（JSON 索引：字节数 / 指纹 / 脱敏状态 / 对账结论）。 */
  'manifest',
  /** 令牌层样式（CSS；归档目录里唯一带颜色值的文件）。 */
  'tokens_css',
  /** 导出页样式（CSS；打印口径在这里）。 */
  'export_css',
] as const;

export type ArchiveArtifactKind = (typeof ARCHIVE_ARTIFACT_KINDS)[number];

/** 产物类别 → 文件扩展名。 */
const ARTIFACT_EXTENSIONS: Record<ArchiveArtifactKind, string> = {
  plan_card: 'html',
  plan_entries_csv: 'csv',
  audit_package: 'json',
  manifest: 'json',
  tokens_css: 'css',
  export_css: 'css',
};

/** 产物类别 → 文件名前缀（文件名里再拼台次号与版本号）。 */
const ARTIFACT_PREFIXES: Record<ArchiveArtifactKind, string> = {
  plan_card: 'plan-card',
  plan_entries_csv: 'plan-entries',
  audit_package: 'audit-package',
  manifest: 'manifest',
  // 样式文件不按台次分副本：一份归档只带一份样式，
  // 颜色值集中在叫 `tokens.css` 的那一个文件里（令牌层还是令牌层）。
  tokens_css: 'tokens',
  export_css: 'plan-card-export',
};

/**
 * 台次号 → 文件名安全的片段。
 *
 * 台次号会长成 `TK20261124001` 这样，但**不能假定它永远这么干净**——
 * 有人从别的系统塞进一个带斜杠的台次号，文件名就跑到目录外去了。
 * 所以这里按「只留字母数字点下划线横线」清洗，清洗后为空则用 `unknown-case`
 * 占位（**不留空**：空文件名在病历夹里没法区分）。
 *
 * 连着的点也一并去掉（`..` 是路径穿越的写法，病历夹里不需要它）。
 */
export function sanitizeCaseId(caseId: string): string {
  const cleaned = (caseId ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '');
  return cleaned === '' ? 'unknown-case' : cleaned;
}

/**
 * 归档子目录名：`<台次号>/v<版本号>`。
 *
 * 按台次与版本分目录，而不是把所有产物平铺在一个目录里——
 * 内审要的是「某台次第 2 版有哪些产物」，分目录之后这个问句是一次目录列举。
 */
export function archiveDirectoryFor(caseId: string, planVersion: number): string {
  const version = Number.isFinite(planVersion) ? Math.trunc(planVersion) : 0;
  return join(sanitizeCaseId(caseId), `v${version}`);
}

/**
 * 归档文件名：`<前缀>-<台次号>-v<版本号>.<扩展名>`。
 *
 * 文件名里**必含台次号与版本号**——病历夹里同时躺着三版方案卡时，
 * 文件名是唯一区分它们的东西。
 *
 * 例外是**样式文件**（`tokens.css` / `plan-card-export.css`）：
 * 它们不按台次分副本，一份归档只带一份样式——
 * 颜色值集中在叫 `tokens.css` 的那一个文件里（令牌层还是令牌层），
 * 改一次色不用重出全部归档。
 */
export function archiveFileName(
  kind: ArchiveArtifactKind,
  caseId: string,
  planVersion: number,
): string {
  const version = Number.isFinite(planVersion) ? Math.trunc(planVersion) : 0;
  const prefix = ARTIFACT_PREFIXES[kind];
  const extension = ARTIFACT_EXTENSIONS[kind];
  if (kind === 'tokens_css' || kind === 'export_css') {
    return `${prefix}.${extension}`;
  }
  return `${prefix}-${sanitizeCaseId(caseId)}-v${version}.${extension}`;
}

/** 归档清单里的一个产物条目。 */
export interface ArchiveArtifactEntry {
  kind: ArchiveArtifactKind;
  /** 文件名（带台次号与版本号）。 */
  file_name: string;
  /** 相对归档根目录的路径。 */
  relative_path: string;
  /** 字节数。 */
  bytes: number;
  /** 内容 sha256（十六进制）。 */
  sha256: string;
  /** 生成时刻（+08:00）。 */
  generated_at: string;
}

/** 归档清单里的一行「核对面」（方案卡那一行的取值）。 */
export interface ArchiveRow {
  measurement_id: string;
  param_name: string;
  /** 测值；算不出来时为 null。 */
  value: number | null;
  unit: string;
  /** 证据粒度中文标签。 */
  granularity: string;
  series_instance_uid: string;
  frame_number: number | null;
}

/** 归档清单。 */
export interface ArchiveManifest {
  schema: 'preop-artifact-archive/v1';
  generated_at: string;
  case_id: string;
  plan_version: number;
  /** 归档目录（相对归档根）。 */
  directory: string;
  /**
   * 本次归档的产物。
   *
   * **清单文件本身不在这一列里**——它的指纹要写进自己就会成环
   * （文件内容的哈希包含哈希本身，无解）。所以这一列列的是**另外三样**，
   * 清单自己的指纹由归档命令在控制台报出来。
   */
  artifacts: ArchiveArtifactEntry[];
  /**
   * 脱敏状态：默认脱敏 / 已显式勾选含明细。
   *
   * 内审调阅时先看这一行——它决定这份归档能不能直接放进病历夹。
   */
  deidentification: {
    mode: 'default' | 'explicit';
    included_identifiable_fields: string[];
    excluded_identifiable_fields: string[];
    audit_required: boolean;
    note: string;
  };
  /**
   * 核对面：方案卡每一行的取值。
   *
   * 记在清单里，是为了让这份归档**事后还能自己核对**——
   * 质控或内审拿到这个目录，不装本系统也能把 CSV 逐行对回清单里的核对面，
   * 答得出「纸上那 88mm 和表里那 88mm 是不是同一个数」。
   */
  rows: ArchiveRow[];
  /** 核对结论摘要（条数与数值逐行对账的结果）。 */
  consistency: {
    card_rows: number;
    csv_rows: number;
    matched_rows: number;
    mismatched_rows: number;
    /** 核对方法的一句话说明（写给不熟悉系统的人看）。 */
    note: string;
  };
}

/** 清单入参。 */
export interface BuildArchiveManifestInput {
  case_id: string;
  plan_version: number;
  generated_at: string;
  directory: string;
  artifacts: ArchiveArtifactEntry[];
  deidentification: ArchiveManifest['deidentification'];
  rows?: ArchiveRow[];
  consistency: ArchiveManifest['consistency'];
}

/**
 * 组装归档清单。
 *
 * 清单是**给人看的索引 + 给机器看的指纹**：先看它知道这份归档里有什么，
 * 再看 sha256 知道东西有没有被换过。
 */
export function buildArchiveManifest(input: BuildArchiveManifestInput): ArchiveManifest {
  return {
    schema: 'preop-artifact-archive/v1',
    generated_at: input.generated_at,
    case_id: input.case_id,
    plan_version: input.plan_version,
    directory: input.directory,
    artifacts: [...input.artifacts],
    deidentification: { ...input.deidentification },
    rows: [...(input.rows ?? [])],
    consistency: { ...input.consistency },
  };
}

/**
 * 算一个产物的字节数与指纹。
 *
 * 指纹用 sha256：归档产物进了病历夹之后可能被单独抽出来核对，
 * 清单里有指纹才答得出「这份还是不是当初那一份」。
 */
export function fingerprintArtifact(
  content: string | Uint8Array,
): { bytes: number; sha256: string } {
  const buffer = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
  return {
    bytes: buffer.byteLength,
    sha256: createHash('sha256').update(buffer).digest('hex'),
  };
}
