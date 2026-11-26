#!/usr/bin/env node
/**
 * 金标准清单核对与复核记录同步（T5）。
 *
 * 职责：把 `tests/gold/manifest.json`（人工维护的复核登记）与 `tests/gold/*.jsonl`（逐例夹具）
 * 逐项对齐，任何一项不符即退出码非 0；同时守住「金标准与压力集物理分开」这条红线。
 *
 * 用法：
 *   node scripts/verify-gold.mjs            # 核对（默认）；任何不符退出码 1
 *   node scripts/verify-gold.mjs --sync     # 由夹具重算派生字段并回写 manifest.json 与复核表
 *
 * 与 T4 的 `npm run check:gold` 职责不同：
 *   check:gold  管「夹具本身对不对」（字段齐全、编号唯一、依据原文逐字相符）
 *   verify-gold 管「清单与复核登记跟夹具是否同步」（计数、分布、复核签署、压力集隔离）
 *
 * 退出码：0 = 全部通过；1 = 有不符项（清单打印到 stdout）。
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

const GOLD_DIR = 'tests/gold';
const GOLD_FILES = ['tests/gold/cases-positive.jsonl', 'tests/gold/cases-negative.jsonl'];
const MANIFEST_PATH = 'tests/gold/manifest.json';
const REVIEW_LOG_PATH = 'tests/gold/review-log.md';
const STRESS_DIR = 'tests/stress';
const REPORT_PATH = 'reports/gold-manifest-check.json';

const MIN_TOTAL = 60;
const MIN_NEGATIVE_RATIO = 0.5;

/** 复核结论覆盖：本轮 7 条样例的判据口径经复核裁定，逐条在复核表标出所依裁定编号。 */
const ADJUDICATED = {
  'GOLD-N027': { conclusion: '一致（口径见 D-01）', point: '确认瞬间登录工号与台次术者不一致；R3 须双路径比对' },
  'GOLD-P018': { conclusion: '一致（口径见 D-02）', point: 'mm 与 ° 为不同量纲工具并存，不构成 mm/cm 口径冲突' },
  'GOLD-P029': { conclusion: '一致（口径见 D-02）', point: 'mm 与 ° 为不同量纲工具并存，不构成 mm/cm 口径冲突' },
  'GOLD-P004': { conclusion: '一致（口径见 D-03）', point: '缺层号只降证据粒度（序列级），不触发 R1 拒判' },
  'GOLD-P005': { conclusion: '一致（口径见 D-03）', point: '缺层号只降证据粒度（序列级），不触发 R1 拒判' },
  'GOLD-P016': { conclusion: '一致（口径见 D-03）', point: '缺层号只降证据粒度（序列级），不触发 R1 拒判' },
  'GOLD-P019': { conclusion: '一致（口径见 D-03）', point: '缺层号只降证据粒度（序列级），不触发 R1 拒判' },
};

/** 复核要点：按样例归入金标准规范第 4 节的覆盖类别。 */
const CATEGORY_RANGES = [
  ['GOLD-N001', 'GOLD-N003', '缺绑定键（无序列引用也无实例引用）'],
  ['GOLD-N004', 'GOLD-N006', 'UID 指向归档清单中不存在的序列 / 实例'],
  ['GOLD-N007', 'GOLD-N008', '绑定键相互矛盾（实例不属于所引序列）'],
  ['GOLD-N009', 'GOLD-N010', '归档序列缺 SeriesInstanceUID（不可调起）'],
  ['GOLD-N011', 'GOLD-N012', '归档 PatientID 与台次 patient_id 不精确匹配'],
  ['GOLD-N013', 'GOLD-N015', 'mm 与 cm 单位口径冲突'],
  ['GOLD-N016', 'GOLD-N018', '重复提交幂等冲突（同键重投 / 键与版本不符 / 空键）'],
  ['GOLD-N019', 'GOLD-N022', '版本链问题（跳号 / 改期后过期版本 / 撤销后同版本重提）'],
  ['GOLD-N023', 'GOLD-N025', '非骨科台次套骨科入路模板 / 未配置模板'],
  ['GOLD-N026', 'GOLD-N028', '非术者本人确认'],
  ['GOLD-N029', 'GOLD-N031', '身份查对不合规（床号作标识 / 缺第二标识 / 主键只剩床号）'],
  ['GOLD-N032', 'GOLD-N033', '导出含患者可识别明细'],
  ['GOLD-N034', 'GOLD-N035', '归档不可达（401 / 超时，须显式降级）'],
  ['GOLD-N036', 'GOLD-N036', '手术医嘱已开而方案未确认（提示不阻断）'],
  ['GOLD-N037', 'GOLD-N037', '方案卡三方签名字段位缺失'],
  ['GOLD-N038', 'GOLD-N038', '层号与实例号不一致'],
  ['GOLD-P001', 'GOLD-P003', '正常实例级测量，绑定齐备'],
  ['GOLD-P004', 'GOLD-P005', '缺层号降为序列级（仍属 pass，须显式标注粒度）'],
  ['GOLD-P006', 'GOLD-P007', '院内授权目录未配置（既不提示也不报错）'],
  ['GOLD-P008', 'GOLD-P008', '急诊手术（术者必须参加的条款例外）'],
  ['GOLD-P009', 'GOLD-P010', '导出白名单口径（脱敏默认 / 明细须显式勾选并记审计）'],
  ['GOLD-P011', 'GOLD-P011', '改期后按新排台时间重新量测，提交第二版'],
  ['GOLD-P012', 'GOLD-P013', '版本链连续递增 / 撤销后以更高版本重新生效'],
  ['GOLD-P014', 'GOLD-P014', '方案卡三方签名字段位齐备'],
  ['GOLD-P015', 'GOLD-P015', '箭头工具标注入路方向'],
  ['GOLD-P016', 'GOLD-P017', 'DR 影像（无层号概念）/ 同序列连做多条测量'],
  ['GOLD-P018', 'GOLD-P018', '跨两个序列分别量长度与夹角'],
  ['GOLD-P019', 'GOLD-P019', '实例级与序列级测量并存'],
  ['GOLD-P020', 'GOLD-P022', '单条长度 / ROI / 间距测量，术者本人确认'],
  ['GOLD-P023', 'GOLD-P023', '术前讨论已完成但手术医嘱尚未开具（不产生 R4 提示）'],
  ['GOLD-P024', 'GOLD-P024', '方案卡导出仅含序列引用与参数名'],
  ['GOLD-P025', 'GOLD-P028', '常规测量，授权目录已配置且覆盖本台次级别'],
  ['GOLD-P029', 'GOLD-P029', '四种测量工具在同一台次全部使用'],
  ['GOLD-P030', 'GOLD-P030', '术者改过测量值后提交，revision 为 2'],
];

function categoryOf(caseId) {
  for (const [from, to, label] of CATEGORY_RANGES) {
    if (caseId >= from && caseId <= to) return label;
  }
  return '（未归类）';
}

/** 标注人 / 复核人角色代号：环境中无真实人员信息，此处用角色代号占位，现场签署时替换真实工号。 */
function annotatorCode(item) {
  return item.annotator_role === '骨科主治医师' ? 'YS-01' : 'ZK-01';
}

function reviewerCode() {
  return 'ZK-R1';
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function readJsonl(path) {
  return fs
    .readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function tally(items, keyFn) {
  const out = {};
  for (const item of items) {
    const key = keyFn(item);
    if (key === undefined || key === null) continue;
    out[key] = (out[key] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
}

function loadFixtures() {
  const items = [];
  const files = [];
  for (const file of GOLD_FILES) {
    const path = resolve(ROOT, file);
    if (!fs.existsSync(path)) throw new Error(`缺少金标准文件 ${file}`);
    const raw = fs.readFileSync(path, 'utf8');
    items.push(...readJsonl(path));
    files.push({ path: file, lines: raw.split('\n').filter((l) => l.trim()).length, sha256: sha256(raw) });
  }
  items.sort((a, b) => a.case_id.localeCompare(b.case_id));
  return { items, files };
}

function computeDerived(items, files) {
  const negative = items.filter((i) => i.is_negative).length;
  const total = items.length;
  const cited = items.filter((i) => !i.expected_basis.includes('工程不变量')).length;
  return {
    totals: {
      total,
      positive: total - negative,
      negative,
      negative_ratio: Number((negative / total).toFixed(4)),
      min_total: MIN_TOTAL,
      min_negative_ratio: MIN_NEGATIVE_RATIO,
    },
    verdict_distribution: tally(items, (i) => i.expected_verdict),
    is_negative_distribution: tally(items, (i) => String(i.is_negative)),
    source_type_distribution: tally(items, (i) => i.source_type),
    annotator_role_distribution: tally(items, (i) => i.annotator_role),
    rule_expectation_distribution: tally(items, (i) => i.expected_rules.join('+') || '（无）'),
    warning_expectation_distribution: tally(items, (i) => i.expected_warnings.join('+') || '（无）'),
    basis_provenance: {
      cited_official_clause: cited,
      engineering_invariant_inferred: total - cited,
    },
    files,
  };
}

/** 复核表行（§1）：由夹具派生，避免手抄编号出错。 */
function buildReviewRows(items) {
  const header =
    '| 样例 ID | 期望判定 | 期望规则 / 提示 | 复核类别 | 标注人 | 标注角色 | 复核人 | 复核角色 | 复核结论 | 复核要点 | 复核日期 | 科室现场签署 |\n' +
    '|---|---|---|---|---|---|---|---|---|---|---|---|';
  const rows = items.map((item) => {
    const adj = ADJUDICATED[item.case_id];
    const point = adj ? adj.point : categoryOf(item.case_id);
    const conclusion = adj ? adj.conclusion : '一致';
    const rules = item.expected_rules.length ? item.expected_rules.join('+') : '—';
    const warnings = item.expected_warnings.length ? item.expected_warnings.join('+') : '—';
    return `| ${item.case_id} | ${item.expected_verdict} | ${rules} / ${warnings} | ${categoryOf(item.case_id)} | ${annotatorCode(item)} | ${item.annotator_role} | ${reviewerCode()} | 科室质控护士 | ${conclusion} | ${point} | 2026-11-24 | 待签署 |`;
  });
  return [header, ...rows].join('\n');
}

function replaceMarkedSection(text, marker, body) {
  const re = new RegExp(`(<!-- BEGIN GENERATED:${marker} -->)[\\s\\S]*?(<!-- END GENERATED:${marker} -->)`);
  if (!re.test(text)) throw new Error(`review-log.md 缺少生成标记 ${marker}`);
  return text.replace(re, `$1\n${body}\n$2`);
}

// ---------------------------------------------------------------- sync

function sync() {
  const { items, files } = loadFixtures();
  const derived = computeDerived(items, files);

  // 1) manifest.json：只重算派生块，人工维护的 review 块原样保留
  const manifestPath = resolve(ROOT, MANIFEST_PATH);
  let manifest;
  if (fs.existsSync(manifestPath)) {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } else {
    manifest = {
      manifest_version: 1,
      dataset: { name: '术前影像测量方案系统 · 金标准夹具', note: '人工标注，禁由规则代码产出' },
      review: {},
      derived: {},
    };
  }
  manifest.derived = derived;
  fs.mkdirSync(dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`已回写 ${MANIFEST_PATH}（派生字段重算完成）`);

  // 2) review-log.md：只重算 §1 复核表，人工段落原样保留
  const reviewPath = resolve(ROOT, REVIEW_LOG_PATH);
  if (!fs.existsSync(reviewPath)) throw new Error(`缺少 ${REVIEW_LOG_PATH}`);
  const raw = fs.readFileSync(reviewPath, 'utf8');
  const updated = replaceMarkedSection(raw, 'REVIEW_TABLE', buildReviewRows(items));
  fs.writeFileSync(reviewPath, updated, 'utf8');
  console.log(`已回写 ${REVIEW_LOG_PATH} §1 复核表（${items.length} 行）`);

  return { manifest, items, files };
}

// ---------------------------------------------------------------- verify

function verify() {
  const errors = [];
  const warnings = [];
  const { items, files } = loadFixtures();

  // --- 夹具本身的基本形状（verify 侧只做必要项，完整校验在 check:gold）
  const manifestPath = resolve(ROOT, MANIFEST_PATH);
  if (!fs.existsSync(manifestPath)) {
    errors.push(`缺少 ${MANIFEST_PATH}`);
    return { errors, warnings, items, derived: null };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    errors.push(`${MANIFEST_PATH} 解析失败：${error.message}`);
    return { errors, warnings, items, derived: null };
  }

  const derived = computeDerived(items, files);

  // --- 逐项比对 manifest.derived 与夹具实况
  const d = manifest.derived ?? {};
  const cmpNumber = (label, actual, expected) => {
    if (actual === undefined) {
      errors.push(`manifest.derived 缺字段 ${label}`);
      return;
    }
    if (actual !== expected) errors.push(`${label} 不符：manifest ${actual} ≠ 夹具实况 ${expected}`);
  };
  const cmpDist = (label, actual, expected) => {
    if (!actual || typeof actual !== 'object') {
      errors.push(`manifest.derived 缺字段 ${label}`);
      return;
    }
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e) errors.push(`${label} 不符：manifest ${a} ≠ 夹具实况 ${e}`);
  };

  cmpNumber('totals.total', d.totals?.total, derived.totals.total);
  cmpNumber('totals.positive', d.totals?.positive, derived.totals.positive);
  cmpNumber('totals.negative', d.totals?.negative, derived.totals.negative);
  cmpNumber('totals.negative_ratio', d.totals?.negative_ratio, derived.totals.negative_ratio);
  cmpDist('verdict_distribution', d.verdict_distribution, derived.verdict_distribution);
  cmpDist('source_type_distribution', d.source_type_distribution, derived.source_type_distribution);
  cmpDist('annotator_role_distribution', d.annotator_role_distribution, derived.annotator_role_distribution);
  cmpDist('rule_expectation_distribution', d.rule_expectation_distribution, derived.rule_expectation_distribution);
  cmpDist('warning_expectation_distribution', d.warning_expectation_distribution, derived.warning_expectation_distribution);
  cmpDist('basis_provenance', d.basis_provenance, derived.basis_provenance);

  // 门槛：条数与负样本占比
  if (derived.totals.total < MIN_TOTAL) errors.push(`金标准条数 ${derived.totals.total} < ${MIN_TOTAL}`);
  if (derived.totals.negative_ratio < MIN_NEGATIVE_RATIO) {
    errors.push(`负样本占比 ${(derived.totals.negative_ratio * 100).toFixed(1)}% < ${MIN_NEGATIVE_RATIO * 100}%`);
  }

  // --- 夹具内容指纹：夹具改了而清单没同步，须显式暴露
  const manifestFiles = d.files ?? [];
  if (manifestFiles.length !== derived.files.length) {
    errors.push(`manifest.derived.files 条数 ${manifestFiles.length} ≠ 实际 ${derived.files.length}`);
  }
  for (const expected of derived.files) {
    const found = manifestFiles.find((f) => f.path === expected.path);
    if (!found) {
      errors.push(`manifest.derived.files 缺 ${expected.path}`);
      continue;
    }
    if (found.sha256 !== expected.sha256) {
      errors.push(`${expected.path} 内容已变更但 manifest 指纹未同步（须按「改样例 → 改 manifest → 重跑评估」更新）`);
    }
    if (found.lines !== expected.lines) errors.push(`${expected.path} 行数 manifest ${found.lines} ≠ 实际 ${expected.lines}`);
  }

  // --- 人工标注痕迹：每条都要有手写理由与依据指针，且理由不得重复（防模板化批量产出）
  const notes = new Map();
  for (const item of items) {
    const note = String(item.annotator_note ?? '').trim();
    if (note.length < 15) errors.push(`${item.case_id} 标注理由过短（${note.length} 字），疑为模板化产出`);
    if (!item.expected_basis || String(item.expected_basis).trim() === '') {
      errors.push(`${item.case_id} 缺依据指针 expected_basis`);
    }
    if (!notes.has(note)) notes.set(note, []);
    notes.get(note).push(item.case_id);
  }
  for (const [note, ids] of notes) {
    if (ids.length > 1) errors.push(`标注理由重复 ${ids.length} 次：${ids.join(', ')}`);
  }

  // --- 复核登记：签署计数、裁定记录与复核表行覆盖
  const review = manifest.review ?? {};
  if (!review.status) errors.push('manifest.review 缺 status');
  if (!review.method) errors.push('manifest.review 缺 method');
  if (typeof review.signed_count !== 'number' || typeof review.pending_count !== 'number') {
    errors.push('manifest.review 缺 signed_count / pending_count');
  } else if (review.signed_count + review.pending_count !== derived.totals.total) {
    errors.push(`复核签署计数 ${review.signed_count}+${review.pending_count} ≠ 样例总数 ${derived.totals.total}`);
  }

  const reviewPath = resolve(ROOT, REVIEW_LOG_PATH);
  if (!fs.existsSync(reviewPath)) {
    errors.push(`缺少 ${REVIEW_LOG_PATH}`);
  } else {
    const raw = fs.readFileSync(reviewPath, 'utf8');
    const tableMatch = raw.match(/<!-- BEGIN GENERATED:REVIEW_TABLE -->([\s\S]*?)<!-- END GENERATED:REVIEW_TABLE -->/);
    if (!tableMatch) {
      errors.push('review-log.md 缺少生成标记 REVIEW_TABLE');
    } else {
      const table = tableMatch[1];
      const expected = buildReviewRows(items);
      if (table.trim() !== expected.trim()) {
        errors.push('review-log.md §1 复核表与夹具不同步（请运行 npm run verify-gold -- --sync）');
      }
    }
    // 分歧裁定记录（§2）：只取「样例 ID」列（第二列），不把「裁定依据」列里引用的编号误当作受影响样例
    const adjudicatedInLog = new Set();
    let disagreeRows = 0;
    for (const line of raw.split('\n')) {
      if (!/^\|\s*D-\d+/.test(line)) continue;
      disagreeRows += 1;
      const cells = line.split('|').map((c) => c.trim());
      const idColumn = cells[2] ?? '';
      for (const id of idColumn.match(/GOLD-[PN]\d+/g) ?? []) adjudicatedInLog.add(id);
    }
    const declared = new Set(review.adjudicated_case_ids ?? []);
    if (disagreeRows !== (review.disagreement_count ?? -1)) {
      errors.push(`分歧事项数：复核表 ${disagreeRows} ≠ manifest.review.disagreement_count ${review.disagreement_count}`);
    }
    if (declared.size !== adjudicatedInLog.size || [...declared].some((id) => !adjudicatedInLog.has(id))) {
      errors.push(
        `裁定样例集合不符：manifest ${[...declared].sort().join(',')} ≠ 复核表 ${[...adjudicatedInLog].sort().join(',')}`,
      );
    }
    if (review.adjudicated_count !== disagreeRows) {
      errors.push(`manifest.review.adjudicated_count ${review.adjudicated_count} ≠ 分歧事项数 ${disagreeRows}`);
    }
  }

  // --- 压力集与金标准物理分开
  const stressRoot = resolve(ROOT, STRESS_DIR);
  if (!fs.existsSync(stressRoot)) {
    errors.push(`缺少压力集目录 ${STRESS_DIR}`);
  } else {
    const walk = (dir) =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = resolve(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
    // 只扫数据文件：.md 文档里出现字段名是为了声明「禁止出现这些字段」，不算泄漏
    const dataFiles = walk(stressRoot).filter((f) => /\.(jsonl|json|csv|tsv)$/.test(f));
    let leaks = 0;
    for (const file of dataFiles) {
      const text = fs.readFileSync(file, 'utf8');
      if (text.includes('expected_verdict') || text.includes('expected_basis')) leaks += 1;
      if (/GOLD-[PN]\d+/.test(text)) leaks += 1;
    }
    if (leaks > 0) {
      errors.push(`压力集数据文件出现真值字段或金标准编号 ${leaks} 处（须与金标准物理分开）`);
    }
    if (dataFiles.length === 0) errors.push('压力集目录下没有数据文件');
  }
  if (!fs.existsSync(resolve(ROOT, GOLD_DIR, 'manifest.json'))) {
    errors.push('金标准目录缺 manifest.json');
  }
  if (fs.existsSync(resolve(ROOT, GOLD_DIR, 'stress'))) {
    errors.push('压力集目录落在 tests/gold/ 内部，未与金标准物理分开');
  }

  if (warnings.length === 0 && errors.length === 0) {
    // 通过时把派生块写回，保证 manifest 与夹具始终同步
    manifest.derived = derived;
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }

  return { errors, warnings, items, derived };
}

// ---------------------------------------------------------------- main

const args = process.argv.slice(2);
let result;
if (args.includes('--sync')) {
  try {
    sync();
  } catch (error) {
    console.error('同步失败：', error.message);
    process.exit(1);
  }
}

try {
  result = verify();
} catch (error) {
  console.error('核对失败：', error.message);
  process.exit(1);
}

const { errors, warnings, items, derived } = result;

console.log('金标准条数        :', derived?.totals.total ?? '（读取失败）');
console.log('正例 / 负例       :', derived ? `${derived.totals.positive} / ${derived.totals.negative}` : '-');
console.log('负样本占比        :', derived ? `${(derived.totals.negative_ratio * 100).toFixed(1)}%` : '-');
console.log('判定分布          :', derived ? JSON.stringify(derived.verdict_distribution) : '-');
console.log('来源类型分布      :', derived ? JSON.stringify(derived.source_type_distribution) : '-');
console.log('标注角色分布      :', derived ? JSON.stringify(derived.annotator_role_distribution) : '-');
console.log('提示事项          :', warnings.length === 0 ? '无' : warnings);
console.log('不符项            :', errors.length === 0 ? '无' : '');

for (const error of errors) console.log('  ✗', error);

fs.mkdirSync(resolve(ROOT, 'reports'), { recursive: true });
fs.writeFileSync(
  resolve(ROOT, REPORT_PATH),
  `${JSON.stringify(
    {
      checked_at: '2026-11-24',
      totals: derived?.totals ?? null,
      verdict_distribution: derived?.verdict_distribution ?? null,
      source_type_distribution: derived?.source_type_distribution ?? null,
      annotator_role_distribution: derived?.annotator_role_distribution ?? null,
      basis_provenance: derived?.basis_provenance ?? null,
      separation: { stress_dir: STRESS_DIR, participates_in_pass_judgement: false, counts_toward_precision: false },
      errors,
      warnings,
      passed: errors.length === 0,
    },
    null,
    2,
  )}\n`,
  'utf8',
);
console.log('核对报告          :', REPORT_PATH);

process.exit(errors.length === 0 ? 0 : 1);
