/**
 * 条款依据自检：每条规则的依据指针能不能在 `domain/corpus/records/` 下定位到文件，
 * 原文摘录是不是逐字命中。
 *
 * 为什么要有这一层（而且单独成文件）：判定内核说「这条按 R5 判」，
 * 依据表说「R5 的出处是国卫医发〔2018〕8号 十、查对制度第 2 条」，
 * 原文摘录说「应当至少使用两种身份查对方式，严禁将床号作为身份查对的标识」——
 * 这三处如果对不上，质控、内审或者飞检的人只要把原文翻出来，就会发现
 * 「依据是编的」。而这类问题在演示里看不出来，只有机器能查。
 *
 * 本测试只查**官方条款覆盖**的规则（R1 / R3 / R5 / R7）：
 * R9 是工程不变量，本来就没有官方出处，它的指针形态是
 * 「工程不变量 · spec 出处（…·经验推断）」，拿文件去定位必然对不上——
 * 那不是缺陷，是标注本身说了「没官方出处」。R9 的标注形态另有断言。
 *
 * 原文定位方式：读 `domain/corpus/records/` 下的同名纯文本副本；
 * 没有纯文本副本时把 HTML 摊平再找。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CORPUS_DOC_NUMBER,
  CORPUS_RECORDS_DIR,
  HARD_REJECT_RULE_IDS,
  RULE_BASIS,
  empiricalRuleIds,
  findRepoRoot,
  locateCorpusRecord,
  officialRuleIds,
  readCorpusText,
  selfCheckBasisPointers,
} from '../server/src/rules/basis.ts';

const REPO_ROOT = findRepoRoot();

test('依据语料目录在仓库里找得到（找不到则本组测试无意义）', () => {
  assert.ok(
    locateCorpusRecord(
      'domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html',
      REPO_ROOT,
    ),
    `应当在 ${CORPUS_RECORDS_DIR}/ 下定位到依据文件`,
  );
});

test('硬拒判组五条的依据指针都能定位到依据文件，且原文逐字命中', () => {
  const result = selfCheckBasisPointers(HARD_REJECT_RULE_IDS, REPO_ROOT);
  const failed = result.checks.filter((check) => !check.file_located || !check.text_matched);
  assert.equal(
    failed.length,
    0,
    `以下依据没对上：\n${failed
      .map((check) => `  - ${check.rule_id}：${check.problem ?? '未知原因'}`)
      .join('\n')}`,
  );
  assert.ok(result.checks.length >= 5, `硬拒判组应当至少 5 条依据指针，实际 ${result.checks.length}`);
  assert.equal(result.ok, true);
});

test('官方条款覆盖的规则全组自检通过（不只硬拒判组）', () => {
  const officialIds = officialRuleIds();
  assert.ok(officialIds.length >= 8, `官方条款规则应当 ≥8 条，实际 ${officialIds.length}`);
  const result = selfCheckBasisPointers(officialIds, REPO_ROOT);
  assert.equal(
    result.failed,
    0,
    `官方条款依据没对上：\n${result.checks
      .filter((check) => !check.file_located || !check.text_matched)
      .map((check) => `  - ${check.rule_id}：${check.problem ?? '未知原因'}`)
      .join('\n')}`,
  );
});

test('R9 是工程不变量：如实标经验推断，不挂官方文件', () => {
  const r9 = RULE_BASIS.R9;
  assert.equal(r9.empirical, true);
  assert.ok(r9.basis.length > 0);
  for (const basis of r9.basis) {
    assert.equal(basis.basis_file, '', '工程不变量不该挂官方文件');
    assert.equal(basis.basis_doc_number, '', '工程不变量不该挂文号');
    assert.match(basis.pointer, /^工程不变量 · .+（.*经验推断）$/);
  }
  assert.ok(empiricalRuleIds().includes('R9'));
  assert.ok(!officialRuleIds().includes('R9'));
});

test('官方条款的依据都带文件与文号，指针形态是「文件 · 文号 · 条款」', () => {
  for (const ruleId of officialRuleIds()) {
    for (const basis of RULE_BASIS[ruleId]?.basis ?? []) {
      assert.match(basis.basis_file, /^domain\/corpus\/records\//, `${ruleId} 的依据文件路径不对`);
      assert.equal(basis.basis_doc_number, CORPUS_DOC_NUMBER, `${ruleId} 的文号不对`);
      assert.match(basis.pointer, / · 国卫医发〔2018〕8号 · /, `${ruleId} 的指针形态不对`);
      assert.ok(basis.basis_text.length > 0, `${ruleId} 缺原文摘录`);
    }
  }
});

test('依据原文摘录在语料文件里逐字命中（硬拒判组逐条点名）', () => {
  const location = locateCorpusRecord(
    'domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html',
    REPO_ROOT,
  );
  assert.ok(location);
  const corpusText = readCorpusText(location);
  const expected: Record<string, string> = {
    R1: '医疗机构应当保障病历资料安全，病历内容记录与修改信息可追溯。',
    R3: '除以紧急抢救生命为目的的急诊手术外，所有住院患者手术必须实施术前讨论，术者必须参加。',
    R5: '每项医疗行为都必须查对患者身份。应当至少使用两种身份查对方式，严禁将床号作为身份查对的标识。',
    R7: '使用患者诊疗信息应当遵循合法、依规、正当、必要的原则，不得出售或擅自向他人或其他机构提供患者诊疗信息。',
  };
  for (const [ruleId, text] of Object.entries(expected)) {
    assert.ok(
      corpusText.includes(text),
      `${ruleId} 的原文摘录在语料文件里逐字找不到：${text}`,
    );
  }
});
