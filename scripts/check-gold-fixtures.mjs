/**
 * 金标准夹具完整性自检（T4）。
 *
 * 校验 tests/gold/ 的逐例 JSONL：可解析、字段齐全、编号唯一、判定词表合法、
 * `expected_verdict` 与 `is_negative` 一致、负样本非空、依据原文与官方语料逐字相符；
 * 并校验 tests/stress/ 与金标准物理分开且不承载真值。
 *
 * 退出码：0 = 全部通过；1 = 有问题（问题清单打印到 stdout）。
 * 与 T5 的 `npm run verify-gold`（比对 manifest.json）职责不同：本脚本管「夹具本身对不对」。
 */
import fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const CORPUS = resolve(ROOT, '../domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.txt');

const GOLD_FILES = ['tests/gold/cases-positive.jsonl', 'tests/gold/cases-negative.jsonl'];
const VERDICTS = ['pass', 'warn', 'reject', 'degrade'];
const REQUIRED = [
  'case_id', 'scenario', 'input', 'expected_verdict', 'expected_rules', 'expected_warnings',
  'expected_basis', 'expected_basis_text', 'is_negative', 'source_type', 'annotator_role', 'annotator_note',
];

const problems = [];
const ids = new Set();
const byVerdict = {};
let total = 0;
let negative = 0;
let cited = 0;
let inferred = 0;

const corpusText = fs.existsSync(CORPUS)
  ? fs.readFileSync(CORPUS, 'utf8').replace(/\s+/g, '')
  : null;

for (const file of GOLD_FILES) {
  const path = resolve(ROOT, file);
  if (!fs.existsSync(path)) {
    problems.push(`缺少金标准文件 ${file}`);
    continue;
  }
  const lines = fs.readFileSync(path, 'utf8').split('\n').filter((line) => line.trim());
  for (const [index, line] of lines.entries()) {
    let item;
    try {
      item = JSON.parse(line);
    } catch (error) {
      problems.push(`${file}:${index + 1} JSON 解析失败 ${error.message}`);
      continue;
    }
    total += 1;
    if (ids.has(item.case_id)) problems.push(`${item.case_id} 编号重复`);
    ids.add(item.case_id);
    for (const key of REQUIRED) {
      if (item[key] === undefined || item[key] === null || item[key] === '') {
        problems.push(`${item.case_id} 缺字段 ${key}`);
      }
    }
    if (!Array.isArray(item.expected_rules) || !Array.isArray(item.expected_warnings)) {
      problems.push(`${item.case_id} expected_rules / expected_warnings 不是数组`);
    }
    if (!item.input?.case || !item.input?.context || !Array.isArray(item.input?.measurements) || !item.input?.archive) {
      problems.push(`${item.case_id} input 结构不全`);
    }
    if (!VERDICTS.includes(item.expected_verdict)) {
      problems.push(`${item.case_id} 判定词表越界 ${item.expected_verdict}`);
    }
    if ((item.expected_verdict === 'pass') !== !item.is_negative) {
      problems.push(`${item.case_id} expected_verdict 与 is_negative 不一致`);
    }
    byVerdict[item.expected_verdict] = (byVerdict[item.expected_verdict] ?? 0) + 1;
    if (item.is_negative) {
      negative += 1;
      if (item.expected_rules.length === 0 && item.expected_warnings.length === 0) {
        problems.push(`${item.case_id} 空负样本（既无规则也无提示）`);
      }
    }
    if (item.expected_basis.includes('工程不变量')) {
      inferred += 1;
    } else {
      cited += 1;
      if (corpusText) {
        const quote = item.expected_basis_text.replace(/\s+/g, '');
        if (!corpusText.includes(quote)) {
          problems.push(`${item.case_id} 依据原文与官方语料不符`);
        }
      }
    }
  }
}

// 压力集：与金标准物理分开，且不承载真值
// 扫描范围是整个 tests/stress/ 目录（脏数据批次 + 规模批次），不只是 dirty/。
const stressPath = resolve(ROOT, 'tests/stress/dirty/dirty-records.jsonl');
let stressCount = 0;
let truthLeak = 0;
if (fs.existsSync(stressPath)) {
  const lines = fs.readFileSync(stressPath, 'utf8').split('\n').filter((line) => line.trim());
  stressCount = lines.length;
  truthLeak = lines.filter((line) => line.includes('expected_verdict') || line.includes('expected_basis')).length;
  if (truthLeak > 0) problems.push(`压力集出现真值字段 ${truthLeak} 条`);
} else {
  problems.push('缺少压力集 tests/stress/dirty/dirty-records.jsonl');
}

// 全目录扫描：规模批次（dicom/ 与 measurements/）同样不得承载真值
const stressRoot = resolve(ROOT, 'tests/stress');
let stressDataFiles = 0;
let stressRecords = 0;
if (fs.existsSync(stressRoot)) {
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = resolve(dir, entry.name);
      return entry.isDirectory() ? walk(full) : [full];
    });
  const dataFiles = walk(stressRoot).filter((f) => /\.(jsonl|json|csv|tsv)$/.test(f));
  stressDataFiles = dataFiles.length;
  for (const file of dataFiles) {
    const text = fs.readFileSync(file, 'utf8');
    stressRecords += text.split('\n').filter((line) => line.trim() !== '').length;
    if (text.includes('expected_verdict') || text.includes('expected_basis')) {
      truthLeak += 1;
      problems.push(`压力集数据文件出现真值字段：${file}`);
    }
    if (/GOLD-[PN]\d+/.test(text)) {
      truthLeak += 1;
      problems.push(`压力集数据文件出现金标准编号：${file}`);
    }
  }
  if (dataFiles.length === 0) problems.push('压力集目录下没有数据文件');
}

const ratio = total > 0 ? negative / total : 0;
if (total < 60) problems.push(`金标准条数 ${total} < 60`);
if (ratio < 0.5) problems.push(`负样本占比 ${(ratio * 100).toFixed(1)}% < 50%`);

console.log('金标准条数        :', total, `(正例 ${total - negative} / 负例 ${negative})`);
console.log('负样本占比        :', `${(ratio * 100).toFixed(1)}%`, ratio >= 0.5 ? '(≥50% 达标)' : '(未达标)');
console.log('判定分布          :', JSON.stringify(byVerdict));
console.log('编号唯一          :', ids.size === total ? '是' : '否');
console.log('引用官方条款样例  :', cited, '条', corpusText ? '（原文逐字核对）' : '（未找到官方语料，跳过核对）');
console.log('经验推断样例      :', inferred, '条（basis 标注为工程不变量）');
console.log('压力集条数        :', stressCount, '条（脏数据批次）；全目录', stressDataFiles, '个数据文件 /', stressRecords, '行；真值泄漏', truthLeak, '条（须为 0）');
console.log('问题清单          :', problems.length === 0 ? '无' : problems);

process.exit(problems.length === 0 ? 0 : 1);
