/**
 * 规则矩阵的测试（spec.md §5.4）。
 *
 * 这一组测试盯的是三件事：
 *
 * 1. **矩阵里的每一行都能在依据登记表里找到定义**（无孤儿行）——
 *    规则表上写着、登记表里查不到的规则，留在矩阵里会误导质控；
 * 2. **列序与口径固定**：九列不多不少，命中数 / 误判数按给定的口径落；
 * 3. **生效状态诚实**：登记在册却找不到判据代码的规则，标「判据未落地」，
 *    不假装它已生效。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RULE_BASIS, ruleBasis } from './basis.ts';
import {
  RULE_MATRIX_CSV_COLUMNS,
  assertNoOrphanRows,
  buildRuleMatrix,
  ruleCriterionLocation,
  toRuleMatrixCsv,
} from './matrix.ts';
import {
  RULE_STATUS_ACTIVE,
  RULE_STATUS_ACTIVE_EMPIRICAL,
  RULE_STATUS_NOT_IMPLEMENTED,
} from './version.ts';

test('矩阵的每一行都能在依据登记表（basis.ts）里找到定义，无孤儿行', () => {
  const rows = buildRuleMatrix();
  assert.equal(rows.length, Object.keys(RULE_BASIS).length, '矩阵应当覆盖登记表的每一条规则');

  const check = assertNoOrphanRows(rows);
  assert.equal(check.orphans.length, 0, `矩阵里不该有孤儿行，实际有：${check.orphans.join('、')}`);
  assert.equal(check.checked, rows.length);

  // 反向验证：塞一条登记表里没有的规则号，必须当场报错而不是静默跳过。
  assert.throws(
    () => buildRuleMatrix({ rule_ids: ['R99'] }),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      (error as { code?: string }).code === 'RULE_SET_ORPHAN_RULE',
    '孤儿规则号必须报错：静默跳过等于把「规则表与代码对不上」藏起来',
  );

  // 每一行都能在登记表出口里查到定义。
  for (const row of rows) {
    const rule = ruleBasis(row.rule_id);
    assert.equal(rule.rule_id, row.rule_id);
    assert.equal(rule.operator, row.operator, `规则 ${row.rule_id} 的算子必须与登记表一致`);
    assert.equal(rule.decidability, row.decidability, `规则 ${row.rule_id} 的可判定性必须与登记表一致`);
  }
});

test('矩阵九列固定：规则号 / 依据文件 / 文号 / 条款 / 算子 / 可判定性 / 命中数 / 误判数 / 生效状态', () => {
  assert.deepEqual(
    [...RULE_MATRIX_CSV_COLUMNS],
    [
      'rule_id',
      'basis_file',
      'basis_doc_number',
      'basis_clause',
      'operator',
      'decidability',
      'hit_count',
      'false_positive_count',
      'status',
    ],
  );

  const rows = buildRuleMatrix({ hit_counts: { R1: 5 }, false_positive_counts: { R3: 2 } });
  const r1 = rows.find((row) => row.rule_id === 'R1');
  const r3 = rows.find((row) => row.rule_id === 'R3');
  const r9 = rows.find((row) => row.rule_id === 'R9');

  assert.equal(r1?.hit_count, 5, '命中数按传入口径落');
  assert.equal(r3?.false_positive_count, 2, '误判数按传入口径落');
  assert.equal(r9?.hit_count, 0, '没给命中数的规则默认为 0');
  assert.equal(r9?.false_positive_count, 0);

  // 官方条款行：依据文件 / 文号 / 条款都要落到位。
  assert.match(r1?.basis_file ?? '', /domain\/corpus\/records\/core_systems_18_/);
  assert.equal(r1?.basis_doc_number, '国卫医发〔2018〕8号');
  assert.match(r1?.basis_clause ?? '', /病历管理制度第 4 条/);

  // 工程不变量行：如实写明「无官方文件」，不挂官方文号。
  assert.match(r9?.basis_file ?? '', /工程不变量/);
  assert.match(r9?.basis_doc_number ?? '', /无官方文号/);
  assert.match(r9?.basis_clause ?? '', /spec\.md/);

  // 一条规则引多条条款时用「、」并列（R8 引两条）。
  const r8 = rows.find((row) => row.rule_id === 'R8');
  assert.match(r8?.basis_clause ?? '', /、/);

  // CSV：表头九列，每行九格。
  const csv = toRuleMatrixCsv(rows);
  const lines = csv.trim().split('\n');
  assert.equal(lines[0], RULE_MATRIX_CSV_COLUMNS.join(','));
  assert.equal(lines.length, rows.length + 1);
  for (const line of lines.slice(1)) {
    assert.equal(line.split(',').length, RULE_MATRIX_CSV_COLUMNS.length, '每行九格');
  }
});

test('生效状态：找得到判据代码的规则标「生效」，判据未落地的标「判据未落地」', () => {
  const rows = buildRuleMatrix();
  for (const row of rows) {
    assert.ok(
      [RULE_STATUS_ACTIVE, RULE_STATUS_ACTIVE_EMPIRICAL, RULE_STATUS_NOT_IMPLEMENTED].includes(row.status),
      `规则 ${row.rule_id} 的生效状态取值不合法：${row.status}`,
    );
  }

  // 官方条款规则：判据代码在位 → 生效。
  const r1 = rows.find((row) => row.rule_id === 'R1');
  assert.equal(r1?.status, RULE_STATUS_ACTIVE);
  assert.match(ruleCriterionLocation('R1'), /server\/src\/rules\/engine\.ts:checkR1/);

  // 工程不变量：生效，但如实标「工程不变量」。
  const r9 = rows.find((row) => row.rule_id === 'R9');
  assert.equal(r9?.status, RULE_STATUS_ACTIVE_EMPIRICAL);

  // 未在判据位置登记表里出现的规则 → 判据未落地，不假装已生效。
  const orphanStatus = buildRuleMatrix({
    rules: {
      X1: {
        rule_id: 'X1',
        title: '示例规则',
        operator: '示例算子',
        decidability: '可判定',
        empirical: false,
        basis: [
          {
            basis_file: '',
            basis_doc_number: '',
            basis_clause: 'spec.md §5',
            basis_text: '示例',
            pointer: '工程不变量 · spec.md §5（经验推断）',
          },
        ],
      },
    },
  });
  assert.equal(orphanStatus[0]?.status, RULE_STATUS_NOT_IMPLEMENTED);
});
