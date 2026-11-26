/**
 * 依据登记表与人工标注金标准的对照测试。
 *
 * 这个测试的意义在于**防自证循环**：依据登记表（RULE_BASIS）是本产品自己写的，
 * 如果只拿它跟自己的代码比，写错了也没人知道。所以这里拿它跟
 * `tests/gold/` 里**人工标注**的 `expected_basis` / `expected_basis_text` 逐字比：
 *
 * 1. 登记表里每一条依据指针，必须在金标准里逐字出现过；
 * 2. 登记表里每一条原文摘录，必须在金标准的 `expected_basis_text` 里逐字出现过；
 * 3. 金标准里出现过的每一条依据指针，必须都能在登记表里找到
 *    （反向覆盖：漏登记一条依据，同样算不合格）。
 *
 * 金标准是骨科既往台次归档快照 + 结构化样例人工双标出来的，
 * 样例不得由规则代码或序列化代码生成，所以这里的比对是有意义的。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { CORPUS_DOC_NUMBER, CORPUS_FILE, RULE_BASIS, entryBasisRef, ruleBasis } from './ruleBasis.ts';

interface GoldCase {
  case_id: string;
  expected_basis?: string;
  expected_basis_text?: string;
}

function readGold(): GoldCase[] {
  const files = ['cases-positive.jsonl', 'cases-negative.jsonl'];
  const cases: GoldCase[] = [];
  for (const file of files) {
    const raw = readFileSync(new URL(`../../../tests/gold/${file}`, import.meta.url), 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      cases.push(JSON.parse(trimmed) as GoldCase);
    }
  }
  return cases;
}

const gold = readGold();
const goldPointers = new Set(gold.map((item) => item.expected_basis ?? '').filter((item) => item !== ''));
const goldTexts = new Set(
  gold.map((item) => item.expected_basis_text ?? '').filter((item) => item !== ''),
);

test('金标准夹具本身非空且指针与原文都齐（前提不成立时本组测试无意义）', () => {
  assert.ok(gold.length >= 60, `金标准应当 ≥60 例，实际 ${gold.length}`);
  assert.ok(goldPointers.size >= 10, `金标准里的依据指针应当 ≥10 种，实际 ${goldPointers.size}`);
  assert.ok(goldTexts.size >= 10, `金标准里的原文摘录应当 ≥10 种，实际 ${goldTexts.size}`);
});

test('登记表里每一条依据指针都在人工标注金标准里逐字出现过', () => {
  for (const rule of Object.values(RULE_BASIS)) {
    for (const basis of rule.basis) {
      assert.ok(
        goldPointers.has(basis.pointer),
        `规则 ${rule.rule_id} 的依据指针在金标准里查不到：${basis.pointer}`,
      );
    }
  }
});

test('登记表里每一条原文摘录都在人工标注金标准里逐字出现过', () => {
  for (const rule of Object.values(RULE_BASIS)) {
    for (const basis of rule.basis) {
      assert.ok(
        goldTexts.has(basis.basis_text),
        `规则 ${rule.rule_id} 的原文摘录在金标准里查不到：${basis.basis_text}`,
      );
    }
  }
});

test('反向覆盖：金标准出现过的依据指针都能在登记表里找到', () => {
  const registryPointers = new Set(
    Object.values(RULE_BASIS).flatMap((rule) => rule.basis.map((basis) => basis.pointer)),
  );
  for (const pointer of goldPointers) {
    assert.ok(registryPointers.has(pointer), `金标准里的依据指针没有登记：${pointer}`);
  }
});

test('官方条款依据都带文件与文号；工程不变量如实标经验推断', () => {
  for (const rule of Object.values(RULE_BASIS)) {
    for (const basis of rule.basis) {
      if (rule.empirical) {
        assert.equal(basis.basis_file, '', `工程不变量 ${rule.rule_id} 不该挂官方文件`);
        assert.equal(basis.basis_doc_number, '', `工程不变量 ${rule.rule_id} 不该挂文号`);
        assert.match(basis.pointer, /^工程不变量 · .+（.*·?经验推断）$/);
      } else {
        assert.equal(basis.basis_file, CORPUS_FILE);
        assert.equal(basis.basis_doc_number, CORPUS_DOC_NUMBER);
        assert.match(basis.pointer, / · 国卫医发〔2018〕8号 · /);
      }
    }
  }
});

test('未知规则号当场报错，不静默跳过', () => {
  assert.throws(() => ruleBasis('R999'), /未知规则号 R999/);
});

test('entryBasisRef 带出规则元数据与依据指针，判定结论写进 detail', () => {
  const ref = entryBasisRef('R1', 'satisfied', '已绑定到实例 SOP-012（层 12），可点回归档');
  assert.equal(ref.rule_id, 'R1');
  assert.equal(ref.verdict, 'satisfied');
  assert.equal(ref.detail, '已绑定到实例 SOP-012（层 12），可点回归档');
  assert.equal(ref.empirical, false);
  assert.equal(ref.basis.length, 1);
  assert.equal(ref.basis[0]?.basis_clause, '十五、病历管理制度第 4 条');
  assert.equal(
    ref.basis[0]?.pointer,
    'domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html · 国卫医发〔2018〕8号 · 十五、病历管理制度第 4 条',
  );
});
