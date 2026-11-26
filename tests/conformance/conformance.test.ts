/**
 * 三路取数 conformance 的单测（M7-e）。
 *
 * 这一组断言守的是一条纪律：**三种取数形态必须归一成同一个 `CaseRecord`**。
 * 只做「三路相等」是不够的——三路一起错也能相等——所以这里同时比一份手写的标准答案。
 *
 * 覆盖：
 * - 正例：三路逐字段相等 + 与手写标准答案一致；
 * - 载体层：三份载体在**源层**确实写法不同（时间格式 / 时区 / 空串与 null / 大小写与空格），
 *   否则「相等」就是空转；
 * - 失败路径：三条适配器各跑一遍失败用例，错误码两两可区分；
 * - 反向验证：改坏一份载体，conformance 立刻报出差异并判不通过（检查器非空转）；
 * - 交付件：仓库里的 xlsx 与生成器现算的字节逐字节一致（夹具不会走散）。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CONFORMANCE_SOURCES,
  compareThreeWays,
  loadConformanceFixtures,
  runConformance,
} from '../../server/src/adapters/__tests__/conformanceHarness.ts';
import type { ConformanceReport } from '../../server/src/adapters/__tests__/conformanceHarness.ts';
import { readXlsx } from '../../server/src/adapters/xlsxReader.ts';
import { buildDeliveryCarrier } from '../../scripts/gen-conformance-fixtures.ts';
import type { CaseRecord } from '../../server/src/domain/types.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 跑一次完整合验（三路读入 + 失败路径）。 */
let cached: ConformanceReport | null = null;
async function conformance(): Promise<ConformanceReport> {
  if (cached === null) cached = await runConformance(PROJECT_ROOT);
  return cached;
}

/* ------------------------------------------------------------------ *
 * 正例
 * ------------------------------------------------------------------ */

test('三路逐字段相等：只读视图 / xlsx 投递 / 排台接口归一到同一份 CaseRecord', async () => {
  const report = await conformance();

  assert.equal(report.passed, true, `conformance 未通过：${JSON.stringify(report.comparison.diffs)}`);
  assert.equal(report.comparison.diffs.length, 0);
  assert.equal(report.comparison.case_count, 3);
  assert.equal(report.comparison.equal_case_count, 3);

  // 三路都真读到了台次（不是「三路都没读到所以相等」）。
  for (const carrier of report.carriers) {
    assert.equal(carrier.case_count, 3, `${carrier.source} 读到的台次数不对`);
    assert.equal(carrier.degraded_count, 0, `${carrier.source} 有降级行`);
    assert.equal(carrier.source_restricted, false, `${carrier.source} 整路受限`);
  }
});

test('与手写标准答案一致：三路读出来的每一台都等于 case-facts.json', async () => {
  const report = await conformance();
  assert.equal(report.expected_match.matched, true);
  assert.equal(report.expected_match.diffs.length, 0);
});

test('归一后的关键字段逐条核对：时间 / 编码 / 状态 / 空值', async () => {
  const { facts } = loadConformanceFixtures(PROJECT_ROOT);
  const report = await conformance();

  // 报告里没有逐台明细，这里按标准答案逐条核对三路是否都读到同样的值。
  const bySource = new Map(report.carriers.map((carrier) => [carrier.source, carrier.case_count]));
  assert.deepEqual([...bySource.values()], [3, 3, 3]);

  assert.equal(facts.cases[0]!.scheduled_at, '2026-11-25T08:30:00+08:00');
  assert.equal(facts.cases[1]!.scheduled_at, '2026-11-25T10:00:00+08:00');
  assert.equal(facts.cases[2]!.scheduled_at, '2026-11-25T13:45:00+08:00');
  assert.deepEqual(
    facts.cases.map((record) => record.status),
    ['scheduled', 'cancelled', 'in_progress'],
  );
  // 编码类字段归一后是大写去空格的；部位编码同样。
  assert.deepEqual(
    facts.cases.map((record) => record.dept_code),
    ['ORTHO', 'SPINE', 'ORTHO'],
  );
  assert.deepEqual(
    facts.cases.map((record) => record.body_part),
    ['FEMUR_NECK', 'L_TIBIA_PLATE', 'R_HUMERUS_SHAFT'],
  );
  // 患者姓名默认不导出：三路都没有这个字段。
  for (const record of facts.cases) {
    assert.equal(Object.prototype.hasOwnProperty.call(record, 'patient_name'), false);
  }
});

/* ------------------------------------------------------------------ *
 * 载体层：三份载体写法确实不同
 * ------------------------------------------------------------------ */

test('载体层差异：三份载体在时间格式 / 时区 / 空串与 null / 大小写与空格上写法不同', () => {
  const { sql, api, deliveryPath } = loadConformanceFixtures(PROJECT_ROOT);
  const apiPayload = api as { items: Array<Record<string, unknown>> };

  /* 时间格式：视图写斜杠日期，接口写带时区 ISO，投递件写 Excel 序列号。 */
  assert.equal(sql.rows[0]!['排台时间'], '2026/11/25 08:30');
  assert.equal(sql.rows[2]!['排台时间'], '2026年11月25日 13:45');
  assert.equal(apiPayload.items[0]!['scheduledAt'], '2026-11-25T08:30:00+08:00');

  const workbook = readXlsx(new Uint8Array(readFileSync(deliveryPath)));
  const sheet = workbook.sheets[0]!;
  const headerRow = sheet.rows[0]!;
  const timeColumn = headerRow.cells.get(6)!;
  const firstDataRow = sheet.rows[1]!;
  const timeCell = firstDataRow.cells.get(6)!;
  // 投递件的排台时间是 Excel 序列号（数字格 + 日期样式），读出来是墙上时间字面量，
  // 不带时区偏移——与接口那份的带 +08:00 ISO 写法不同。
  assert.equal(timeCell.type, 'n');
  assert.equal(timeCell.value, '2026-11-25 08:30:00');
  assert.equal(timeColumn.value, '排台时间');

  /* 时区：只有接口那份带 +08:00，视图与投递件是墙上时间。 */
  assert.match(String(apiPayload.items[0]!['scheduledAt']), /\+08:00$/);
  assert.doesNotMatch(String(sql.rows[0]!['排台时间']), /\+08:00/);

  /* 空串与 null：视图写空串，投递件留空单元格，接口干脆不给这个字段。 */
  assert.equal(sql.rows[0]!['患者姓名'], '');
  assert.equal(Object.prototype.hasOwnProperty.call(apiPayload.items[0]!, 'patientName'), false);
  assert.equal(firstDataRow.cells.has(9), false);

  /* 大小写与空格：视图那一路最乱，接口与投递件各不相同。 */
  assert.equal(sql.rows[0]!['手术科室'], ' ortho ');
  assert.equal(sql.rows[0]!['手术部位'], ' femur_neck ');
  assert.equal(sql.rows[1]!['手术级别'], ' II ');
  assert.equal(apiPayload.items[0]!['bodyPart'], 'femur_neck');
  assert.equal(apiPayload.items[1]!['deptCode'], ' spine ');
  assert.equal(firstDataRow.cells.get(3)!.value, 'ORTHO');
});

test('载体层差异：三路源列名不同（中文 / 中文 / 英文驼峰），但归一后字段一样', async () => {
  const report = await conformance();
  const sqlCarrier = report.carriers.find((carrier) => carrier.source === 'his_sql_view')!;
  const apiCarrier = report.carriers.find((carrier) => carrier.source === 'scheduling_api')!;

  assert.ok(sqlCarrier.source_columns.includes('台次号'));
  assert.ok(sqlCarrier.source_columns.includes('排台时间'));
  assert.ok(apiCarrier.source_columns.includes('caseId'));
  assert.ok(apiCarrier.source_columns.includes('scheduledAt'));
  assert.notDeepEqual(sqlCarrier.source_columns, apiCarrier.source_columns);

  // 接口那份少了「患者姓名」这一列（可选项，缺了不算维度缺口）。
  assert.deepEqual(apiCarrier.missing_columns, ['patient_name']);
  assert.deepEqual(sqlCarrier.missing_columns, []);
});

/* ------------------------------------------------------------------ *
 * 失败路径
 * ------------------------------------------------------------------ */

test('失败路径：三条适配器各跑一遍，错误码两两可区分且徽标与建议动作齐全', async () => {
  const report = await conformance();
  assert.equal(report.failures.length, 6);

  for (const failure of report.failures) {
    assert.equal(failure.matched, true, `${failure.label} 没匹配上：${failure.actual_code}`);
    assert.equal(failure.actual_code, failure.expected_code);
    assert.ok((failure.badge ?? '').length > 0, `${failure.label} 缺徽标`);
    assert.ok((failure.action ?? '').length > 0, `${failure.label} 缺建议动作`);
  }

  // 三条适配器都各有失败用例。
  const covered = new Set(report.failures.map((failure) => failure.source));
  assert.deepEqual([...covered].sort(), [...CONFORMANCE_SOURCES].sort());

  // 五个现场场景（连不上 / 缺列 / 编码错 / 超时 / 未授权）各有各的错误码。
  const codes = report.failures.map((failure) => failure.actual_code);
  assert.equal(new Set(codes).size, codes.length, '错误码有重复');
  assert.ok(codes.includes('HIS_SQL_UNAVAILABLE'));
  assert.ok(codes.includes('HIS_SQL_COLUMN_MISSING'));
  assert.ok(codes.includes('FILE_SOURCE_COLUMN_MISSING'));
  assert.ok(codes.includes('FILE_SOURCE_BAD_CHARSET'));
  assert.ok(codes.includes('SCHEDULING_API_TIMEOUT'));
  assert.ok(codes.includes('SCHEDULING_API_UNAUTHORIZED'));

  // 可重试与否也要分开：超时与连得上值得重试，权限 / 编码 / 缺列重试没用。
  const retryable = new Map(report.failures.map((failure) => [failure.actual_code, failure.retryable]));
  assert.equal(retryable.get('HIS_SQL_UNAVAILABLE'), true);
  assert.equal(retryable.get('SCHEDULING_API_TIMEOUT'), true);
  assert.equal(retryable.get('HIS_SQL_COLUMN_MISSING'), false);
  assert.equal(retryable.get('FILE_SOURCE_BAD_CHARSET'), false);
  assert.equal(retryable.get('SCHEDULING_API_UNAUTHORIZED'), false);
});

/* ------------------------------------------------------------------ *
 * 反向验证：检查器非空转
 * ------------------------------------------------------------------ */

test('反向验证：改坏一份载体，conformance 立刻报出差异并判不通过', async () => {
  // 复制一份夹具到临时目录，改坏接口那份的一个字段。
  const tmpRoot = mkdtempSync(join(tmpdir(), 'preop-conformance-broken-'));
  try {
    cpSync(join(PROJECT_ROOT, 'tests', 'conformance'), join(tmpRoot, 'tests', 'conformance'), {
      recursive: true,
    });
    const apiPath = join(tmpRoot, 'tests', 'conformance', 'case-sample.api.json');
    const payload = JSON.parse(readFileSync(apiPath, 'utf8')) as {
      items: Array<Record<string, unknown>>;
      total: number;
    };
    payload.items[0]!['deptCode'] = '  wrong_dept ';
    writeFileSync(apiPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

    const broken = await runConformance(tmpRoot);

    assert.equal(broken.passed, false, '改坏了载体还判通过，检查器空转');
    assert.ok(broken.comparison.diffs.length > 0);
    const diff = broken.comparison.diffs.find((item) => item.field === 'dept_code');
    assert.ok(diff, '没报出 dept_code 的差异');
    assert.deepEqual(diff!.differing_sources, ['scheduling_api']);
    assert.equal(diff!.values.scheduling_api, 'WRONG_DEPT');
    assert.equal(diff!.values.his_sql_view, 'ORTHO');
    assert.equal(diff!.values.scheduling_xlsx, 'ORTHO');
    // 与标准答案的比对也要报出来。
    assert.equal(broken.expected_match.matched, false);
    assert.ok(broken.expected_match.diffs.some((item) => item.field === 'dept_code'));
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('反向验证：比对器本身能指出是哪一路不同', () => {
  const base: CaseRecord = {
    case_id: 'TK-X',
    encounter_no: 'ZY-X',
    patient_id: 'P-X',
    dept_code: 'ORTHO',
    operation_level: 'III',
    body_part: 'FEMUR_NECK',
    scheduled_at: '2026-11-25T08:30:00+08:00',
    surgeon_code: 'D-X',
    surgeon_name: '示例术者甲',
    status: 'scheduled',
  };
  const broken = { ...base, dept_code: 'SPINE' };
  const comparison = compareThreeWays({
    his_sql_view: [base],
    scheduling_xlsx: [base],
    scheduling_api: [broken],
  });

  assert.equal(comparison.equal_case_count, 0);
  assert.equal(comparison.diffs.length, 1);
  assert.equal(comparison.diffs[0]!.field, 'dept_code');
  assert.deepEqual(comparison.diffs[0]!.differing_sources, ['scheduling_api']);
  assert.equal(comparison.field_diff_counts.dept_code, 1);
});

/* ------------------------------------------------------------------ *
 * 交付件不漂移
 * ------------------------------------------------------------------ */

test('交付件不漂移：仓库里的 xlsx 与生成器现算的字节逐字节一致', () => {
  const { deliveryPath } = loadConformanceFixtures(PROJECT_ROOT);
  const committed = new Uint8Array(readFileSync(deliveryPath));
  const generated = buildDeliveryCarrier();

  assert.equal(committed.byteLength, generated.byteLength);
  assert.equal(Buffer.compare(Buffer.from(committed), Buffer.from(generated)), 0);

  // 生成器本身是确定性的：连算两次字节一致。
  assert.equal(
    Buffer.compare(Buffer.from(buildDeliveryCarrier()), Buffer.from(buildDeliveryCarrier())),
    0,
  );
});
