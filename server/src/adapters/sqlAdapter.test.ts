/**
 * 只读 SQL 视图适配器的单测。
 *
 * 四条现场失败路径 + 一条正常路径，全部对着**本地协议替身**跑真实协议：
 * 连不上 / 关键列改名 / 权限不足 / 客户端编码非 UTF-8 / 正常读入。
 *
 * 断言重点不是「返回了没有」，而是：
 * - 每条失败路径都产出**可读的中文错误**与**明确的错误码**，不是空结果；
 * - 受限路径的台次列表为空但**来源受限说明**齐全（错误码 / 徽标 / 建议动作 / 原始驱动错误码）；
 * - 编码失败的行**逐行**回报原值，其余行照常读入。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HisSqlViewAdapter, buildSelectStatement, mapViewColumns, quoteIdentifier } from './sqlAdapter.ts';
import { startMysqlStub } from './__tests__/mysqlServerStub.ts';
import type { StubRow } from './__tests__/mysqlServerStub.ts';

/** 视图列名（院内常见中文写法）。 */
const VIEW_COLUMNS = [
  '台次号',
  '住院号',
  '患者标识',
  '手术科室',
  '手术级别',
  '手术部位',
  '排台时间',
  '术者代码',
  '术者姓名',
  '台次状态',
];

/** 一条正常台次。 */
const ROW: StubRow = {
  台次号: 'TK20261125001',
  住院号: 'ZY20261125001',
  患者标识: 'P000123',
  手术科室: 'ORTHO',
  手术级别: '3',
  手术部位: 'FEMUR_NECK',
  排台时间: '2026-11-25 08:30:00',
  术者代码: 'D0017',
  术者姓名: '张一鸣',
  台次状态: '已排台',
};

const RANGE = { from: '2026-11-25T00:00:00+08:00', to: '2026-11-26T00:00:00+08:00' };

function envFor(port: number, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    HIS_DB_HOST: '127.0.0.1',
    HIS_DB_PORT: String(port),
    HIS_DB_NAME: 'his_db',
    HIS_DB_USER: 'or_reader',
    HIS_DB_PASSWORD: 'stub-password',
    ...extra,
  };
}

test('正常读入：只读视图的台次归一成 CaseRecord，列名走别名表', async () => {
  const stub = await startMysqlStub({ columns: VIEW_COLUMNS, rows: [ROW] });
  try {
    const adapter = new HisSqlViewAdapter({ env: envFor(stub.port) });
    const result = await adapter.fetchCases(RANGE);

    assert.equal(result.source, 'his_sql_view');
    assert.equal(result.source_restricted, false);
    assert.equal(result.cases.length, 1);
    assert.equal(result.degraded.length, 0);

    const record = result.cases[0]!;
    assert.equal(record.case_id, 'TK20261125001');
    assert.equal(record.encounter_no, 'ZY20261125001');
    assert.equal(record.dept_code, 'ORTHO');
    assert.equal(record.body_part, 'FEMUR_NECK');
    assert.equal(record.scheduled_at, '2026-11-25T08:30:00+08:00');
    assert.equal(record.status, 'scheduled');
    assert.equal(record.surgeon_name, '张一鸣');

    // 只查了映射上的列，且走的是真协议（替身收到了 SET NAMES 与 SELECT）。
    assert.ok(stub.statements.some((sql) => /^SET NAMES/i.test(sql)));
    assert.ok(stub.statements.some((sql) => /SELECT .* FROM `v_or_case`/.test(sql)));
    assert.ok(stub.statements.some((sql) => /WHERE `排台时间` >= '2026-11-25 00:00:00'/.test(sql)));
  } finally {
    await stub.close();
  }
});

test('失败路径一：连不上 → 来源受限并改走排台接口，回报可读中文说明', async () => {
  // 找一个确定没人监听的端口：先起再关。
  const stub = await startMysqlStub({ columns: VIEW_COLUMNS, rows: [] });
  const port = stub.port;
  await stub.close();

  const adapter = new HisSqlViewAdapter({ env: envFor(port) });
  const result = await adapter.fetchCases(RANGE);

  assert.equal(result.source_restricted, true);
  assert.equal(result.cases.length, 0);
  const restriction = result.restriction;
  assert.ok(restriction);
  assert.equal(restriction.code, 'HIS_SQL_UNAVAILABLE');
  assert.equal(restriction.badge, '来源受限');
  assert.equal(restriction.fallback_source, 'scheduling_api');
  assert.ok(restriction.message.length > 0);
  assert.ok(restriction.action.includes('信息科'));
});

test('失败路径二：关键列改名 → 明确错误码 + 回报缺失列名 + 提示核对视图定义', async () => {
  const renamed = VIEW_COLUMNS.filter((column) => column !== '台次号');
  const stub = await startMysqlStub({ columns: renamed, rows: [] });
  try {
    const adapter = new HisSqlViewAdapter({ env: envFor(stub.port) });
    const result = await adapter.fetchCases(RANGE);

    assert.equal(result.source_restricted, true);
    assert.equal(result.cases.length, 0);
    const restriction = result.restriction;
    assert.ok(restriction);
    assert.equal(restriction.code, 'HIS_SQL_COLUMN_MISSING');
    assert.ok(restriction.message.includes('台次号'));
    assert.ok(restriction.action.includes('视图定义'));
    assert.ok(restriction.fallback_source === 'scheduling_api');
    assert.ok((restriction.detail ?? '').includes('case_id'));
  } finally {
    await stub.close();
  }
});

test('失败路径三：只读账号权限不足 → 明确错误码 + 提示找信息科开通 SELECT 权限', async () => {
  const stub = await startMysqlStub({
    columns: VIEW_COLUMNS,
    rows: [],
    errors: [
      {
        match: /SELECT .* FROM `v_or_case`/i,
        errno: 1142,
        sqlState: '42000',
        message: "SELECT command denied to user 'or_reader'@'10.0.0.8' for table 'v_or_case'",
      },
    ],
  });
  try {
    const adapter = new HisSqlViewAdapter({ env: envFor(stub.port) });
    const result = await adapter.fetchCases(RANGE);

    assert.equal(result.source_restricted, true);
    assert.equal(result.cases.length, 0);
    const restriction = result.restriction;
    assert.ok(restriction);
    assert.equal(restriction.code, 'HIS_SQL_PERMISSION_DENIED');
    assert.equal(restriction.original_error_code, 1142);
    assert.ok(restriction.action.includes('SELECT'));
    assert.ok(restriction.action.includes('信息科'));
    assert.equal(restriction.fallback_source, 'scheduling_api');
  } finally {
    await stub.close();
  }
});

test('失败路径四：客户端编码非 UTF-8 → 按库字符集显式转换，转换失败的行逐行回报原值', async () => {
  // 第二行的术者姓名给一段非法 GBK 字节（0xFF 0xFE 不是合法的 GBK 双字节）。
  const badRow: StubRow = { ...ROW, 台次号: 'TK20261125002', 术者姓名: Buffer.from([0xff, 0xfe, 0x41]) };
  const stub = await startMysqlStub({ columns: VIEW_COLUMNS, rows: [ROW, badRow] });
  try {
    const adapter = new HisSqlViewAdapter({
      env: envFor(stub.port, { HIS_DB_CHARSET: 'gbk' }),
    });
    const result = await adapter.fetchCases(RANGE);

    // 第一行按 GBK 解码正常（中文姓名不乱码）。
    assert.equal(result.cases.length, 1);
    assert.equal(result.cases[0]!.surgeon_name, '张一鸣');
    assert.ok(stub.statements.some((sql) => /^SET NAMES gbk$/i.test(sql)));

    // 第二行解码失败 → 该行降级并回报原值（十六进制），其余行照常。
    assert.equal(result.degraded.length, 1);
    const degraded = result.degraded[0]!;
    assert.equal(degraded.code, 'CASE_ROW_BAD_ENCODING');
    assert.equal(degraded.row_number, 2);
    assert.ok(degraded.reason.includes('GBK'));
    assert.ok(degraded.reason.includes('fffe41'));
    assert.ok(degraded.issues.some((issue) => issue.code === 'CASE_ROW_BAD_ENCODING'));
  } finally {
    await stub.close();
  }
});

test('视图缺非关键列 → 该维度记为未知而不是猜值，其余台次照常读入', async () => {
  const withoutPart = VIEW_COLUMNS.filter((column) => column !== '手术部位');
  const stub = await startMysqlStub({ columns: withoutPart, rows: [ROW] });
  try {
    const adapter = new HisSqlViewAdapter({ env: envFor(stub.port) });
    const result = await adapter.fetchCases(RANGE);

    assert.equal(result.source_restricted, false);
    assert.equal(result.cases.length, 1);
    assert.equal(result.cases[0]!.body_part, '');
    assert.ok(result.missing_columns.includes('body_part'));
  } finally {
    await stub.close();
  }
});

test('口令不对 → 账号未通过，而不是连不上', async () => {
  const stub = await startMysqlStub({ columns: VIEW_COLUMNS, rows: [] });
  try {
    const adapter = new HisSqlViewAdapter({
      env: envFor(stub.port, { HIS_DB_PASSWORD: 'wrong-password' }),
    });
    const result = await adapter.fetchCases(RANGE);
    assert.equal(result.source_restricted, true);
    assert.equal(result.restriction?.code, 'HIS_SQL_AUTH_FAILED');
  } finally {
    await stub.close();
  }
});

test('未配置环境变量 → 配置错误码，缺哪些变量一目了然', async () => {
  const adapter = new HisSqlViewAdapter({
    env: { HIS_DB_HOST: '127.0.0.1', HIS_DB_PORT: '3306' },
  });
  const result = await adapter.fetchCases(RANGE);
  assert.equal(result.source_restricted, true);
  assert.equal(result.restriction?.code, 'HIS_SQL_CONFIG');
  assert.ok((result.restriction?.detail ?? '').includes('HIS_DB_USER'));
});

test('同一份台次经视图读入，与文件投递的归一结果逐字段相等（取数口径一致）', async () => {
  const stub = await startMysqlStub({ columns: VIEW_COLUMNS, rows: [ROW] });
  try {
    const adapter = new HisSqlViewAdapter({ env: envFor(stub.port) });
    const result = await adapter.fetchCases(RANGE);
    const fromView = result.cases[0]!;

    // 同一批事实的英文列名写法（走同一条归一管线）。
    const english = {
      case_id: 'TK20261125001',
      encounter_no: 'ZY20261125001',
      patient_id: 'P000123',
      dept_code: 'ORTHO',
      operation_level: '3',
      body_part: 'FEMUR_NECK',
      scheduled_at: '2026-11-25T08:30:00+08:00',
      surgeon_code: 'D0017',
      surgeon_name: '张一鸣',
      status: 'scheduled',
    };
    const { normalizeCaseRows } = await import('./caseAdapter.ts');
    const batch = normalizeCaseRows([english], { sourceName: 'case-rows-en.json' });
    const fromFile = batch.cases[0]!;

    assert.deepEqual(fromView, fromFile);
  } finally {
    await stub.close();
  }
});

test('视图列名映射：认得的归一、认不出的忽略、缺列如实回报', () => {
  const mapping = mapViewColumns(['台次号', 'case_id', '手术部位', '备注说明']);
  assert.equal(mapping.byField.case_id, '台次号');
  assert.equal(mapping.byField.body_part, '手术部位');
  assert.deepEqual(mapping.unmapped, ['备注说明']);
  assert.equal(mapping.pairs.length, 4);
});

test('SQL 拼装：标识符加反引号，时间字面量按院内墙上时间', () => {
  const statement = buildSelectStatement(
    'v_or_case',
    ['台次号', '排台时间'],
    '排台时间',
    '2026-11-25 00:00:00',
    '2026-11-26 00:00:00',
  );
  assert.equal(
    statement,
    "SELECT `台次号`, `排台时间` FROM `v_or_case` WHERE `排台时间` >= '2026-11-25 00:00:00' AND `排台时间` < '2026-11-26 00:00:00'",
  );
  assert.equal(quoteIdentifier('a`b'), '`a``b`');
});
