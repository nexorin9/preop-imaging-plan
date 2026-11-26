/**
 * 台次取数适配层的单测：别名表、归一化管线与失败契约。
 *
 * 覆盖任务要求：
 * - 别名表对同一批原始行归一后产出**逐字段相等**的 CaseRecord（中文列名 / 英文列名各一条）；
 * - 单条坏行 → 该行降级并回报行号与原因（不静默丢，也不拖垮整批）；
 * - 关键列缺失 → 整批拒收并回报文件名与缺失列名。
 *
 * 另加四组口径断言：时间归一（多写法 / 时区 / Excel 序列号）、
 * 编码归一（大写 + 去空格）、空串归一为 null、别名表自身无冲突。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  CASE_CRITICAL_FIELDS,
  CASE_FIELD_ALIASES,
  CASE_REQUIRED_FIELDS,
  buildCaseAliasIndex,
  describeCaseAliasTable,
  normalizeCaseCode,
  normalizeCaseRows,
  normalizeCaseStatus,
  normalizeCaseText,
  normalizeCaseTime,
  resolveCaseColumn,
} from './caseAdapter.ts';
import { CaseBatchRejectedError } from './types.ts';
import type { CaseField } from './types.ts';

interface RowsSample {
  columns_style: string;
  rows: Array<Record<string, unknown>>;
}

function loadSample(file: string): RowsSample {
  const raw = readFileSync(new URL(`../../../tests/samples/${file}`, import.meta.url), 'utf8');
  return JSON.parse(raw) as RowsSample;
}

const CN = loadSample('case-rows-cn.json');
const EN = loadSample('case-rows-en.json');
const MISSING_CRITICAL = loadSample('case-rows-missing-critical.json');

test('两种列名写法归一后产出逐字段相等的 CaseRecord', () => {
  const cn = normalizeCaseRows(CN.rows, { sourceName: 'case-rows-cn.json' });
  const en = normalizeCaseRows(EN.rows, { sourceName: 'case-rows-en.json' });

  assert.equal(cn.cases.length, 3);
  assert.equal(en.cases.length, 3);
  assert.deepEqual(cn.cases, en.cases);

  // 逐字段再钉一遍，避免 deepEqual 之外的字段被漏改。
  const fields: CaseField[] = [
    'case_id',
    'encounter_no',
    'patient_id',
    'dept_code',
    'operation_level',
    'body_part',
    'scheduled_at',
    'surgeon_code',
    'surgeon_name',
    'status',
  ];
  cn.cases.forEach((record, index) => {
    for (const field of fields) {
      assert.equal(
        record[field],
        en.cases[index][field],
        `第 ${index + 1} 条台次的字段 ${field} 在两种列名写法下不一致`,
      );
    }
  });

  // 降级行也必须一致（行号、错误码、原因）。
  assert.deepEqual(
    cn.degraded.map((row) => [row.row_number, row.code, row.reason]),
    en.degraded.map((row) => [row.row_number, row.code, row.reason]),
  );
});

test('归一后的台次记录字段值符合规范口径', () => {
  const { cases } = normalizeCaseRows(CN.rows, { sourceName: 'case-rows-cn.json' });

  assert.equal(cases[0].case_id, 'TK-DEMO-001');
  assert.equal(cases[0].encounter_no, 'ZY-DEMO-001');
  assert.equal(cases[0].patient_id, 'P-DEMO-001');
  // 科室编码：去空格 + 大写。
  assert.equal(cases[0].dept_code, 'ORTHO');
  // 部位编码：去空格 + 大写。
  assert.equal(cases[0].body_part, 'L_FEMUR_NECK');
  // 排台时间：归一成带 +08:00 的 ISO8601。
  assert.equal(cases[0].scheduled_at, '2026-11-25T08:30:00+08:00');
  assert.equal(cases[1].scheduled_at, '2026-11-25T10:00:00+08:00');
  assert.equal(cases[2].scheduled_at, '2026-11-25T13:45:00+08:00');
  // 状态：中文写法归一到四态。
  assert.equal(cases[0].status, 'scheduled');
  assert.equal(cases[2].status, 'in_progress');
  // 空串 → 没有（不落空字符串）。
  assert.equal(cases[1].patient_name, undefined);
  assert.equal(cases[0].patient_name, '示例患者甲');
});

test('单条坏行降级并回报行号与原因，其余行照常产出', () => {
  const { cases, degraded } = normalizeCaseRows(CN.rows, { sourceName: 'case-rows-cn.json' });

  assert.equal(cases.length, 3);
  assert.equal(degraded.length, 2);

  // 第 4 行缺手术部位。
  const missingPart = degraded[0];
  assert.equal(missingPart.row_number, 4);
  assert.equal(missingPart.code, 'CASE_ROW_MISSING_FIELD');
  assert.match(missingPart.reason, /第 4 行/);
  assert.match(missingPart.reason, /body_part/);
  assert.equal(missingPart.values.case_id, 'TK-DEMO-004');

  // 第 5 行排台时间解析不出。
  const badTime = degraded[1];
  assert.equal(badTime.row_number, 5);
  assert.equal(badTime.code, 'CASE_ROW_BAD_TIME');
  assert.match(badTime.reason, /第 5 行/);
  assert.match(badTime.reason, /下周二上午/);
});

test('关键列缺失整批拒收，回报文件名与缺失列名', () => {
  assert.throws(
    () => normalizeCaseRows(MISSING_CRITICAL.rows, { sourceName: 'case-rows-missing-critical.json' }),
    (error: unknown) => {
      assert.ok(error instanceof CaseBatchRejectedError);
      assert.equal(error.code, 'CASE_BATCH_REJECTED');
      assert.equal(error.sourceName, 'case-rows-missing-critical.json');
      assert.deepEqual(error.missing_columns, ['case_id', 'scheduled_at']);
      assert.match(error.message, /case-rows-missing-critical\.json/);
      assert.match(error.message, /整批拒收/);
      return true;
    },
  );

  // 关键字段集合本身也要对得上「没有它就认不出是哪台手术」。
  assert.deepEqual([...CASE_CRITICAL_FIELDS], ['case_id', 'encounter_no', 'scheduled_at', 'status']);
});

test('必填字段缺失的行不进台次列表（不静默丢，也不进列表）', () => {
  const { cases, degraded } = normalizeCaseRows(CN.rows, { sourceName: 'case-rows-cn.json' });
  assert.equal(cases.length + degraded.length, CN.rows.length);
  assert.ok(cases.every((record) => record.case_id !== 'TK-DEMO-004'));
  assert.ok(cases.every((record) => record.case_id !== 'TK-DEMO-005'));
  // 必填字段一个都不能少。
  assert.deepEqual(
    [...CASE_REQUIRED_FIELDS].sort(),
    [
      'body_part',
      'case_id',
      'dept_code',
      'encounter_no',
      'operation_level',
      'patient_id',
      'scheduled_at',
      'status',
      'surgeon_code',
      'surgeon_name',
    ].sort(),
  );
});

test('台次状态认不出来时降级，不猜值', () => {
  const rows = [
    {
      台次号: 'TK-DEMO-009',
      住院号: 'ZY-DEMO-009',
      患者标识: 'P-DEMO-009',
      手术科室: 'ORTHO',
      手术级别: 'III',
      手术部位: 'L_FEMUR_NECK',
      排台时间: '2026/11/25 08:30',
      术者代码: 'D-DEMO-01',
      术者姓名: '示例术者甲',
      台次状态: '已完成',
    },
  ];
  const { cases, degraded } = normalizeCaseRows(rows, { sourceName: '状态未知' });
  assert.equal(cases.length, 0);
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0].code, 'CASE_ROW_BAD_STATUS');
  assert.match(degraded[0].reason, /scheduled/);
});

test('时间归一：多写法、时区换算与 Excel 序列号', () => {
  assert.equal(normalizeCaseTime('2026-11-25 08:30'), '2026-11-25T08:30:00+08:00');
  assert.equal(normalizeCaseTime('2026/11/25 08:30:15'), '2026-11-25T08:30:15+08:00');
  assert.equal(normalizeCaseTime('2026年11月25日 13:45'), '2026-11-25T13:45:00+08:00');
  assert.equal(normalizeCaseTime('2026-11-25'), '2026-11-25T00:00:00+08:00');
  // 带偏移的输入换算到院内本地时区（+08:00）。
  assert.equal(normalizeCaseTime('2026-11-25T08:30:00+08:00'), '2026-11-25T08:30:00+08:00');
  assert.equal(normalizeCaseTime('2026-11-25T00:30:00Z'), '2026-11-25T08:30:00+08:00');
  // Excel 序列号（xlsx 导出常见）：45658 → 2025-01-01，45658.5 → 当天 12:00。
  assert.equal(normalizeCaseTime(45658), '2025-01-01T00:00:00+08:00');
  assert.equal(normalizeCaseTime(45658.5), '2025-01-01T12:00:00+08:00');
  // 解析不出来就是 null，不猜。
  assert.equal(normalizeCaseTime('下周二上午'), null);
  assert.equal(normalizeCaseTime(''), null);
  assert.equal(normalizeCaseTime(null), null);
});

test('编码归一：去空格并大写；普通文本去首尾空白；空串归一为 null', () => {
  assert.equal(normalizeCaseCode(' ortho '), 'ORTHO');
  assert.equal(normalizeCaseCode('OR THO'), 'ORTHO');
  assert.equal(normalizeCaseCode(' l_femur_neck '), 'L_FEMUR_NECK');
  assert.equal(normalizeCaseCode(''), null);
  assert.equal(normalizeCaseText('  示例术者甲  '), '示例术者甲');
  assert.equal(normalizeCaseText('   '), null);
  assert.equal(normalizeCaseStatus('已排台'), 'scheduled');
  assert.equal(normalizeCaseStatus('SCHEDULED'), 'scheduled');
  assert.equal(normalizeCaseStatus('进行中'), 'in_progress');
  assert.equal(normalizeCaseStatus('已确认'), 'confirmed');
  assert.equal(normalizeCaseStatus('已取消'), 'cancelled');
  assert.equal(normalizeCaseStatus('已完成'), null);
});

test('别名表自身无冲突，且每个规范字段都认得出来', () => {
  const index = buildCaseAliasIndex();
  assert.ok(index.size > Object.keys(CASE_FIELD_ALIASES).length);

  // 任务点名的中英两套写法都要认得出来。
  assert.equal(resolveCaseColumn('台次号'), 'case_id');
  assert.equal(resolveCaseColumn('case_id'), 'case_id');
  assert.equal(resolveCaseColumn('病例号'), 'encounter_no');
  assert.equal(resolveCaseColumn('住院号'), 'encounter_no');
  assert.equal(resolveCaseColumn('encounter_no'), 'encounter_no');
  assert.equal(resolveCaseColumn('术者代码'), 'surgeon_code');
  assert.equal(resolveCaseColumn('surgeon_code'), 'surgeon_code');
  assert.equal(resolveCaseColumn('手术部位'), 'body_part');
  assert.equal(resolveCaseColumn('body_part'), 'body_part');
  assert.equal(resolveCaseColumn('手术级别'), 'operation_level');
  assert.equal(resolveCaseColumn('operation_level'), 'operation_level');
  assert.equal(resolveCaseColumn('排台时间'), 'scheduled_at');
  assert.equal(resolveCaseColumn('scheduled_at'), 'scheduled_at');

  // 别名清单覆盖任务点名的六个字段。
  assert.ok(CASE_FIELD_ALIASES.case_id.includes('台次号'));
  assert.ok(CASE_FIELD_ALIASES.encounter_no.includes('病例号'));
  assert.ok(CASE_FIELD_ALIASES.encounter_no.includes('住院号'));
  assert.ok(CASE_FIELD_ALIASES.surgeon_code.includes('术者代码'));
  assert.ok(CASE_FIELD_ALIASES.body_part.includes('手术部位'));
  assert.ok(CASE_FIELD_ALIASES.operation_level.includes('手术级别'));
  assert.ok(CASE_FIELD_ALIASES.scheduled_at.includes('排台时间'));

  // 认不出的列名不硬塞。
  assert.equal(resolveCaseColumn('床号'), null);
  assert.equal(resolveCaseColumn('备注'), null);
});

test('同一台次号与同一排台时间重复出现时按重复投递降级', () => {
  const row = {
    台次号: 'TK-DEMO-007',
    住院号: 'ZY-DEMO-007',
    患者标识: 'P-DEMO-007',
    手术科室: 'ORTHO',
    手术级别: 'III',
    手术部位: 'L_FEMUR_NECK',
    排台时间: '2026/11/25 08:30',
    术者代码: 'D-DEMO-01',
    术者姓名: '示例术者甲',
    台次状态: '已排台',
  };
  const { cases, degraded } = normalizeCaseRows([row, { ...row }], { sourceName: '重复投递' });
  assert.equal(cases.length, 1);
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0].code, 'CASE_ROW_DUPLICATE');
  assert.equal(degraded[0].row_number, 2);
  assert.match(degraded[0].reason, /第 1 行/);
});

test('归一是确定性的：同一批输入两次结果完全一致', () => {
  const first = normalizeCaseRows(CN.rows, { sourceName: 'case-rows-cn.json' });
  const second = normalizeCaseRows(CN.rows, { sourceName: 'case-rows-cn.json' });
  assert.equal(JSON.stringify(first), JSON.stringify(second));
});

test('别名表可读清单覆盖全部规范字段', () => {
  const described = describeCaseAliasTable();
  assert.equal(described.length, Object.keys(CASE_FIELD_ALIASES).length);
  for (const entry of described) {
    assert.ok(entry.aliases.length > 0, `${entry.field} 没有登记别名`);
  }
});
