/**
 * 三路取数 conformance 合验台（M7-e）。
 *
 * 为什么要有这一层：台次事实有三种真实取数形态（只读视图 / xlsx 投递 / 排台接口），
 * 各自的列名写法、时间格式、编码习惯、空值表达都不一样。
 * **如果三路归一之后不是同一个 `CaseRecord`，后面所有条款校验、身份查对、模板匹配
 * 都建在流沙上**——今天视图说「已排台」、接口说「进行中」，界面按哪边显示都不对。
 *
 * 本模块是这条纪律的**唯一执行点**：
 *
 * 1. 同一份脱敏台次事实，三个载体（视图导出结果 / xlsx 投递件 / 接口 JSON）分别读入；
 * 2. 逐字段比对，差异字段逐个列出并标出**是哪一路不同**；
 * 3. 与手写的标准答案（`tests/conformance/case-facts.json`）再比一次——
 *    只做「三路相等」是不够的：三路一起错也能相等；
 * 4. 三条适配器的失败路径各跑一遍，断言错误码**两两可区分**（连不上 / 缺列 / 编码错 /
 *    超时 / 未授权），否则现场只看到一句「读不到台次」，没人能派工。
 *
 * 取数都走**真协议**：只读视图那路起真的 MySQL 协议替身，排台接口那路起真的 HTTP 服务。
 * 替身只出现在测试数据层，不冒充最终对接方式。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { HisSqlViewAdapter } from '../sqlAdapter.ts';
import { SchedulingFileAdapter } from '../fileAdapter.ts';
import { SchedulingApiAdapter } from '../restAdapter.ts';
import { CASE_FIELDS, type CaseDateRange, type CaseSourceId } from '../types.ts';
import type { CaseFetchResult } from '../types.ts';
import type { CaseRecord } from '../../domain/types.ts';
import { startMysqlStub } from './mysqlServerStub.ts';
import { buildXlsx } from './xlsxWriter.ts';
import type { FixtureCell } from './xlsxWriter.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** 三条取数路径（顺序即报告里的顺序）。 */
export const CONFORMANCE_SOURCES: readonly CaseSourceId[] = [
  'his_sql_view',
  'scheduling_xlsx',
  'scheduling_api',
];

/** 投递载体的文件名（必须带排台日，适配器按文件名挑当天的文件）。 */
export const CONFORMANCE_DELIVERY_FILE = '排台_2026-11-25_东院区.xlsx';

/* ------------------------------------------------------------------ *
 * 报告结构
 * ------------------------------------------------------------------ */

/** 一个字段上的差异。 */
export interface ConformanceFieldDiff {
  /** 哪一台台次。 */
  case_id: string;
  /** 哪个字段。 */
  field: string;
  /** 三路各自的取值（缺字段记 null）。 */
  values: Record<CaseSourceId, string | null>;
  /** 哪几路与多数值不同。 */
  differing_sources: CaseSourceId[];
}

/** 一路载体的源层信息（归一之前长什么样）。 */
export interface ConformanceCarrierInfo {
  source: CaseSourceId;
  source_label: string;
  /** 源里实际出现的列名。 */
  source_columns: string[];
  /** 源里没有的规范字段。 */
  missing_columns: string[];
  /** 降级行数。 */
  degraded_count: number;
  /** 这一路整体是否受限。 */
  source_restricted: boolean;
  /** 归一后读到的台次数。 */
  case_count: number;
}

/** 字段级比对结果。 */
export interface ConformanceComparison {
  /** 参与比对的台次数。 */
  case_count: number;
  /** 三路逐字段相等的台次数。 */
  equal_case_count: number;
  /** 差异明细。 */
  diffs: ConformanceFieldDiff[];
  /** 每个字段上的差异条数。 */
  field_diff_counts: Record<string, number>;
}

/** 一路与手写标准答案之间的差异。 */
export interface ExpectedFieldDiff {
  /** 哪一台台次。 */
  case_id: string;
  /** 哪个字段。 */
  field: string;
  /** 标准答案里的取值。 */
  expected: string | null;
  /** 这一路读出来的取值。 */
  actual: string | null;
  /** 是哪一路不一致。 */
  source: CaseSourceId;
}

/** 一个失败路径用例。 */
export interface ConformanceFailureCase {
  /** 场景键。 */
  key: string;
  /** 走的是哪一路。 */
  source: CaseSourceId;
  /** 中文场景名。 */
  label: string;
  /** 期望的错误码。 */
  expected_code: string;
  /** 实际拿到的错误码。 */
  actual_code: string | null;
  /** 界面徽标文案。 */
  badge: string | null;
  /** 建议动作。 */
  action: string | null;
  /** 是否值得重试。 */
  retryable: boolean | null;
  /** 错误码与期望一致且降级说明齐全。 */
  matched: boolean;
}

/** 整份 conformance 报告。 */
export interface ConformanceReport {
  generated_at: string;
  day: string;
  range: CaseDateRange;
  /** 三路载体的源层信息。 */
  carriers: ConformanceCarrierInfo[];
  /** 三路之间的字段级比对。 */
  comparison: ConformanceComparison;
  /** 与手写标准答案的比对。 */
  expected_match: { matched: boolean; diffs: ExpectedFieldDiff[] };
  /** 失败路径用例。 */
  failures: ConformanceFailureCase[];
  /** 失败路径的错误码两两不同。 */
  failure_codes_distinct: boolean;
  /** 总判定。 */
  passed: boolean;
}

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

/** 只读视图导出结果夹具。 */
export interface SqlCarrierFixture {
  view: string;
  columns: string[];
  rows: Array<Record<string, string>>;
}

/** 标准答案夹具。 */
export interface CaseFactsFixture {
  day: string;
  range: CaseDateRange;
  cases: CaseRecord[];
}

/** 读夹具。 */
export function loadConformanceFixtures(
  projectRoot: string = PROJECT_ROOT,
): {
  facts: CaseFactsFixture;
  sql: SqlCarrierFixture;
  api: unknown;
  deliveryPath: string;
} {
  const dir = join(projectRoot, 'tests', 'conformance');
  const facts = JSON.parse(readFileSync(join(dir, 'case-facts.json'), 'utf8')) as {
    day: string;
    range: CaseDateRange;
    cases: CaseRecord[];
  };
  const sql = JSON.parse(readFileSync(join(dir, 'case-sample.sql.json'), 'utf8')) as SqlCarrierFixture;
  const api = JSON.parse(readFileSync(join(dir, 'case-sample.api.json'), 'utf8')) as unknown;
  const deliveryPath = join(dir, CONFORMANCE_DELIVERY_FILE);
  return { facts, sql, api, deliveryPath };
}

/* ------------------------------------------------------------------ *
 * 三路读入
 * ------------------------------------------------------------------ */

/** 只读视图那路：起真的 MySQL 协议替身，把视图导出结果喂进去。 */
export async function readViaSqlView(
  sql: SqlCarrierFixture,
  range: CaseDateRange,
): Promise<{ result: CaseFetchResult; close: () => Promise<void> }> {
  const stub = await startMysqlStub({
    columns: sql.columns,
    rows: sql.rows as Array<Record<string, string | Buffer | null>>,
  });
  const adapter = new HisSqlViewAdapter({
    env: {
      HIS_DB_HOST: '127.0.0.1',
      HIS_DB_PORT: String(stub.port),
      HIS_DB_NAME: 'his_db',
      HIS_DB_USER: 'or_reader',
      HIS_DB_PASSWORD: 'stub-password',
      HIS_DB_VIEW: sql.view,
    },
  });
  const result = await adapter.fetchCases(range);
  return { result, close: () => stub.close() };
}

/** 文件投递那路：把投递件放进临时目录（按投递文件名约定）。 */
export async function readViaDeliveryFile(
  deliveryPath: string,
  range: CaseDateRange,
): Promise<{ result: CaseFetchResult; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'preop-conformance-'));
  writeFileSync(join(dir, CONFORMANCE_DELIVERY_FILE), readFileSync(deliveryPath));
  const adapter = new SchedulingFileAdapter({ env: { SCHEDULING_FILE_DIR: dir } });
  const result = await adapter.fetchCases(range);
  return { result, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 一个假的排台接口服务。 */
export interface SchedulingApiServer {
  baseUrl: string;
  /** 收到的请求（地址与是否带凭据）。 */
  requests: Array<{ url: string; authorized: boolean }>;
  close: () => Promise<void>;
}

/**
 * 起一个真的排台接口 HTTP 服务。
 *
 * `mode` 决定它怎么回：`ok` 回夹具 JSON、`unauthorized` 回 401、`hang` 收下请求不回。
 */
export async function startSchedulingApiServer(
  mode: 'ok' | 'unauthorized' | 'hang',
  payload: unknown,
): Promise<SchedulingApiServer> {
  const requests: Array<{ url: string; authorized: boolean }> = [];
  const sockets = new Set<import('node:net').Socket>();

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    requests.push({
      url: req.url ?? '',
      authorized: req.headers.authorization !== undefined,
    });
    if (mode === 'hang') return; // 收下不回应 → 触发客户端超时
    if (mode === 'unauthorized') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'token_invalid' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

/** 排台接口那路：起真的 HTTP 服务，用真的 fetch 打过去。 */
export async function readViaSchedulingApi(
  apiPayload: unknown,
  range: CaseDateRange,
): Promise<{ result: CaseFetchResult; server: SchedulingApiServer }> {
  const server = await startSchedulingApiServer('ok', apiPayload);
  const adapter = new SchedulingApiAdapter({
    env: {
      OR_SCHEDULING_BASE_URL: server.baseUrl,
      OR_SCHEDULING_TOKEN: 'tok-conformance-local',
    },
  });
  const result = await adapter.fetchCases(range);
  return { result, server };
}

/* ------------------------------------------------------------------ *
 * 字段级比对
 * ------------------------------------------------------------------ */

/** 取字段值（缺字段记 null；`undefined` 与 `null` 视作同一件事）。 */
function fieldValue(record: CaseRecord | undefined, field: string): string | null {
  if (!record) return null;
  const value = (record as unknown as Record<string, unknown>)[field];
  if (value === undefined || value === null) return null;
  return String(value);
}

/** 逐字段比对两组台次（按台次号对齐）。 */
export function compareRecordSets(
  expected: ReadonlyArray<CaseRecord>,
  actual: ReadonlyArray<CaseRecord>,
  fields: readonly string[] = CASE_FIELDS,
): ExpectedFieldDiff[] {
  const diffs: ExpectedFieldDiff[] = [];
  const actualById = new Map(actual.map((record) => [record.case_id, record]));
  const expectedById = new Map(expected.map((record) => [record.case_id, record]));

  const ids = new Set<string>([...expectedById.keys(), ...actualById.keys()]);
  for (const id of [...ids].sort()) {
    const left = expectedById.get(id);
    const right = actualById.get(id);
    if (!left || !right) {
      diffs.push({
        case_id: id,
        field: '(整条台次)',
        expected: left ? 'present' : 'missing',
        actual: right ? 'present' : 'missing',
        source: 'his_sql_view',
      });
      continue;
    }
    for (const field of fields) {
      const a = fieldValue(left, field);
      const b = fieldValue(right, field);
      if (a !== b) {
        diffs.push({ case_id: id, field, expected: a, actual: b, source: 'his_sql_view' });
      }
    }
  }
  return diffs;
}

/** 三路互比：逐台次、逐字段看三路是否一致，标出哪一路不同。 */
export function compareThreeWays(
  recordsBySource: Record<CaseSourceId, readonly CaseRecord[]>,
  fields: readonly string[] = CASE_FIELDS,
): ConformanceComparison {
  const diffs: ConformanceFieldDiff[] = [];
  const allIds = new Set<string>();
  for (const source of CONFORMANCE_SOURCES) {
    for (const record of recordsBySource[source] ?? []) allIds.add(record.case_id);
  }

  const fieldDiffCounts: Record<string, number> = {};
  let equalCaseCount = 0;

  for (const id of [...allIds].sort()) {
    const values: Record<CaseSourceId, string | null> = {
      his_sql_view: null,
      scheduling_xlsx: null,
      scheduling_api: null,
    };
    const present: Record<CaseSourceId, boolean> = {
      his_sql_view: false,
      scheduling_xlsx: false,
      scheduling_api: false,
    };
    for (const source of CONFORMANCE_SOURCES) {
      const record = (recordsBySource[source] ?? []).find((item) => item.case_id === id);
      if (record) present[source] = true;
    }

    // 某一路整条台次都缺 —— 先记这一条，字段级比对随后照做（缺的那路字段全为 null）。
    const missing = CONFORMANCE_SOURCES.filter((source) => !present[source]);
    if (missing.length > 0) {
      diffs.push({
        case_id: id,
        field: '(整条台次)',
        values: {
          his_sql_view: present.his_sql_view ? 'present' : 'missing',
          scheduling_xlsx: present.scheduling_xlsx ? 'present' : 'missing',
          scheduling_api: present.scheduling_api ? 'present' : 'missing',
        },
        differing_sources: [...missing],
      });
    }

    let caseEqual = missing.length === 0;
    for (const field of fields) {
      for (const source of CONFORMANCE_SOURCES) {
        const record = (recordsBySource[source] ?? []).find((item) => item.case_id === id);
        values[source] = fieldValue(record, field);
      }
      // 取多数值作为基准，标出与它不同的那一路。
      const tally = new Map<string, CaseSourceId[]>();
      for (const source of CONFORMANCE_SOURCES) {
        const key = values[source] ?? ' ';
        const list = tally.get(key) ?? [];
        list.push(source);
        tally.set(key, list);
      }
      let majority: string | null = null;
      let majorityCount = 0;
      for (const [key, list] of tally) {
        if (list.length > majorityCount) {
          majority = key;
          majorityCount = list.length;
        }
      }
      if (tally.size > 1) {
        caseEqual = false;
        // values 会在下一个字段被复用，直接挂引用会让所有差异条目的取值
        // 都变成最后一个字段的取值（这种 bug 很难一眼看出来），所以拷贝一份再落盘。
        const differing = CONFORMANCE_SOURCES.filter((source) => (values[source] ?? ' ') !== majority);
        diffs.push({ case_id: id, field, values: { ...values }, differing_sources: [...differing] });
        fieldDiffCounts[field] = (fieldDiffCounts[field] ?? 0) + 1;
      }
    }
    if (caseEqual) equalCaseCount += 1;
  }

  return {
    case_count: allIds.size,
    equal_case_count: equalCaseCount,
    diffs,
    field_diff_counts: fieldDiffCounts,
  };
}

/* ------------------------------------------------------------------ *
 * 失败路径
 * ------------------------------------------------------------------ */

/** 找一个没人监听的端口（用来模拟「连不上」）。 */
async function findClosedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolveListen) => probe.listen(0, '127.0.0.1', resolveListen));
  const address = probe.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise<void>((resolveClose) => probe.close(() => resolveClose()));
  return port;
}

/** 写一份「缺台次号列」的投递件。 */
function buildMissingCaseIdDelivery(): Uint8Array {
  const header: FixtureCell[] = [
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
  const row: FixtureCell[] = [
    'ZY-DEMO-C01',
    'P-DEMO-C01',
    'ORTHO',
    'III',
    'FEMUR_NECK',
    '2026-11-25 08:30',
    'D-DEMO-01',
    '示例术者甲',
    '已排台',
  ];
  return buildXlsx([{ name: '排台', rows: [header, row] }]);
}

/** 把适配器结果收敛成失败用例。 */
function toFailureCase(
  key: string,
  source: CaseSourceId,
  label: string,
  expectedCode: string,
  result: CaseFetchResult,
  retryableByCode: (code: string) => boolean | null,
): ConformanceFailureCase {
  const restriction = result.restriction ?? null;
  const actualCode = result.source_restricted ? (restriction?.code ?? null) : null;
  return {
    key,
    source,
    label,
    expected_code: expectedCode,
    actual_code: actualCode,
    badge: restriction?.badge ?? null,
    action: restriction?.action ?? null,
    retryable: actualCode ? retryableByCode(actualCode) : null,
    matched:
      actualCode === expectedCode &&
      restriction !== null &&
      (restriction.action ?? '').length > 0 &&
      (restriction.badge ?? '').length > 0,
  };
}

/** 跑三路适配器的失败路径，断言错误码可区分。 */
export async function runFailureScenarios(
  sql: SqlCarrierFixture,
  range: CaseDateRange,
): Promise<ConformanceFailureCase[]> {
  const cases: ConformanceFailureCase[] = [];

  /* 场景一：只读视图连不上（端口没人监听）。 */
  {
    const closedPort = await findClosedPort();
    const adapter = new HisSqlViewAdapter({
      env: {
        HIS_DB_HOST: '127.0.0.1',
        HIS_DB_PORT: String(closedPort),
        HIS_DB_NAME: 'his_db',
        HIS_DB_USER: 'or_reader',
        HIS_DB_PASSWORD: 'stub-password',
      },
    });
    const result = await adapter.fetchCases(range);
    cases.push(
      toFailureCase(
        'unreachable',
        'his_sql_view',
        '只读视图连不上（服务不可达）',
        'HIS_SQL_UNAVAILABLE',
        result,
        () => true,
      ),
    );
  }

  /* 场景二：只读视图关键列改名（表头少了台次号）。 */
  {
    const columns = sql.columns.filter((column) => column !== '台次号');
    const rows = sql.rows.map((row) => {
      const copy: Record<string, string | Buffer | null> = { ...row };
      delete copy['台次号'];
      return copy;
    });
    const stub = await startMysqlStub({ columns, rows });
    try {
      const adapter = new HisSqlViewAdapter({
        env: {
          HIS_DB_HOST: '127.0.0.1',
          HIS_DB_PORT: String(stub.port),
          HIS_DB_NAME: 'his_db',
          HIS_DB_USER: 'or_reader',
          HIS_DB_PASSWORD: 'stub-password',
          HIS_DB_VIEW: sql.view,
        },
      });
      const result = await adapter.fetchCases(range);
      cases.push(
        toFailureCase(
          'sql_column_missing',
          'his_sql_view',
          '只读视图关键列改名（表头少了台次号）',
          'HIS_SQL_COLUMN_MISSING',
          result,
          () => false,
        ),
      );
    } finally {
      await stub.close();
    }
  }

  /* 场景三：投递件缺关键列。 */
  {
    const dir = mkdtempSync(join(tmpdir(), 'preop-conformance-missing-'));
    try {
      writeFileSync(join(dir, CONFORMANCE_DELIVERY_FILE), buildMissingCaseIdDelivery());
      const adapter = new SchedulingFileAdapter({ env: { SCHEDULING_FILE_DIR: dir } });
      const result = await adapter.fetchCases(range);
      cases.push(
        toFailureCase(
          'file_column_missing',
          'scheduling_xlsx',
          '投递件缺关键列（表头少了台次号）',
          'FILE_SOURCE_COLUMN_MISSING',
          result,
          () => false,
        ),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /* 场景四：投递件编码认不出。 */
  {
    const dir = mkdtempSync(join(tmpdir(), 'preop-conformance-charset-'));
    try {
      // 既不是 UTF-8 也不是 GB18030：0xFF 后面跟的不是合法双字节组合。
      const broken = new Uint8Array([0x3c, 0x3f, 0x78, 0x6d, 0x6c, 0x20, 0xff, 0xfe, 0xfd, 0xfc, 0x00]);
      writeFileSync(join(dir, CONFORMANCE_DELIVERY_FILE), broken);
      const adapter = new SchedulingFileAdapter({ env: { SCHEDULING_FILE_DIR: dir } });
      const result = await adapter.fetchCases(range);
      cases.push(
        toFailureCase(
          'file_bad_charset',
          'scheduling_xlsx',
          '投递件字符集认不出（既不是 UTF-8 也不是 GB18030）',
          'FILE_SOURCE_BAD_CHARSET',
          result,
          () => false,
        ),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /* 场景五：排台接口超时（服务收下请求不回）。 */
  {
    const server = await startSchedulingApiServer('hang', null);
    try {
      const adapter = new SchedulingApiAdapter({
        env: {
          OR_SCHEDULING_BASE_URL: server.baseUrl,
          OR_SCHEDULING_TOKEN: 'tok-conformance-local',
          OR_SCHEDULING_TIMEOUT_MS: '300',
        },
      });
      const result = await adapter.fetchCases(range);
      cases.push(
        toFailureCase(
          'api_timeout',
          'scheduling_api',
          '排台接口超时（服务收下请求不回）',
          'SCHEDULING_API_TIMEOUT',
          result,
          () => true,
        ),
      );
    } finally {
      await server.close();
    }
  }

  /* 场景六：排台接口令牌未通过校验（401）。 */
  {
    const server = await startSchedulingApiServer('unauthorized', null);
    try {
      const adapter = new SchedulingApiAdapter({
        env: {
          OR_SCHEDULING_BASE_URL: server.baseUrl,
          OR_SCHEDULING_TOKEN: 'tok-conformance-local',
        },
      });
      const result = await adapter.fetchCases(range);
      cases.push(
        toFailureCase(
          'api_unauthorized',
          'scheduling_api',
          '排台接口令牌未通过校验（401）',
          'SCHEDULING_API_UNAUTHORIZED',
          result,
          () => false,
        ),
      );
    } finally {
      await server.close();
    }
  }

  return cases;
}

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */

/** 跑一次完整的 conformance 合验。 */
export async function runConformance(
  projectRoot: string = PROJECT_ROOT,
): Promise<ConformanceReport> {
  const { facts, sql, api, deliveryPath } = loadConformanceFixtures(projectRoot);
  const range = facts.range;

  const sqlRun = await readViaSqlView(sql, range);
  const fileRun = await readViaDeliveryFile(deliveryPath, range);
  const apiRun = await readViaSchedulingApi(api, range);

  const recordsBySource: Record<CaseSourceId, readonly CaseRecord[]> = {
    his_sql_view: sqlRun.result.cases,
    scheduling_xlsx: fileRun.result.cases,
    scheduling_api: apiRun.result.cases,
  };

  const comparison = compareThreeWays(recordsBySource);

  const carriers: ConformanceCarrierInfo[] = CONFORMANCE_SOURCES.map((source) => {
    const result: CaseFetchResult =
      source === 'his_sql_view'
        ? sqlRun.result
        : source === 'scheduling_xlsx'
          ? fileRun.result
          : apiRun.result;
    return {
      source,
      source_label: result.source_label,
      source_columns: result.source_columns,
      missing_columns: result.missing_columns,
      degraded_count: result.degraded.length,
      source_restricted: result.source_restricted === true,
      case_count: result.cases.length,
    };
  });

  // 与手写标准答案再比一次（三路一起错也能「相等」，必须有独立基准）。
  const expectedDiffs: ExpectedFieldDiff[] = [];
  for (const source of CONFORMANCE_SOURCES) {
    for (const diff of compareRecordSets(facts.cases, recordsBySource[source] as CaseRecord[])) {
      expectedDiffs.push({ ...diff, source });
    }
  }

  const failures = await runFailureScenarios(sql, range);
  const failureCodes = failures.map((failure) => failure.actual_code ?? '');
  const failureCodesDistinct =
    failureCodes.every((code) => code !== '') && new Set(failureCodes).size === failureCodes.length;

  const passed =
    comparison.diffs.length === 0 &&
    comparison.case_count === facts.cases.length &&
    comparison.equal_case_count === facts.cases.length &&
    expectedDiffs.length === 0 &&
    failures.length > 0 &&
    failures.every((failure) => failure.matched) &&
    failureCodesDistinct;

  const report: ConformanceReport = {
    generated_at: new Date().toISOString(),
    day: facts.day,
    range,
    carriers,
    comparison,
    expected_match: { matched: expectedDiffs.length === 0, diffs: expectedDiffs },
    failures,
    failure_codes_distinct: failureCodesDistinct,
    passed,
  };

  await sqlRun.close();
  fileRun.cleanup();
  await apiRun.server.close();

  return report;
}

/** 把报告渲染成人能读的文本（CLI 与报告文件都用它）。 */
export function renderConformanceReport(report: ConformanceReport): string {
  const lines: string[] = [];
  lines.push('=== 三路取数 conformance 合验 ===');
  lines.push(`排台日：${report.day}　时间窗：${report.range.from} ~ ${report.range.to}`);
  lines.push('');
  lines.push('--- 各路读到的东西（源层） ---');
  for (const carrier of report.carriers) {
    lines.push(
      `  ${carrier.source.padEnd(18)} 台次 ${carrier.case_count} 条 · 降级 ${carrier.degraded_count} 行 · ` +
        `受限 ${carrier.source_restricted ? '是' : '否'} · 源列 ${carrier.source_columns.length} 个 · ` +
        `源里缺的规范字段 ${carrier.missing_columns.length ? carrier.missing_columns.join('、') : '无'}`,
    );
  }
  lines.push('');
  lines.push('--- 三路逐字段比对 ---');
  lines.push(`  参与比对的台次：${report.comparison.case_count} 条；逐字段相等：${report.comparison.equal_case_count} 条`);
  if (report.comparison.diffs.length === 0) {
    lines.push('  差异：无');
  } else {
    for (const diff of report.comparison.diffs) {
      lines.push(
        `  ✗ ${diff.case_id} · ${diff.field}：` +
          Object.entries(diff.values)
            .map(([source, value]) => `${source}=${value === null ? '(null)' : value}`)
            .join('　') +
          (diff.differing_sources.length ? `　← 不同的一路：${diff.differing_sources.join('、')}` : ''),
      );
    }
  }
  lines.push('');
  lines.push('--- 与手写标准答案比对 ---');
  lines.push(`  ${report.expected_match.matched ? '一致' : '不一致'}（差异 ${report.expected_match.diffs.length} 处）`);
  for (const diff of report.expected_match.diffs) {
    lines.push(
      `  ✗ ${diff.source} · ${diff.case_id} · ${diff.field}：` +
        `标准答案 ${diff.expected ?? '(null)'}，实际 ${diff.actual ?? '(null)'}`,
    );
  }
  lines.push('');
  lines.push('--- 失败路径错误码可区分性 ---');
  for (const failure of report.failures) {
    lines.push(
      `  ${failure.matched ? '✓' : '✗'} ${failure.label}：${failure.actual_code ?? '(未受限)'} ` +
        `（期望 ${failure.expected_code}）· 徽标「${failure.badge ?? '-'}」· 可重试 ${failure.retryable ? '是' : '否'}`,
    );
  }
  lines.push(`  错误码两两不同：${report.failure_codes_distinct ? '是' : '否'}`);
  lines.push('');
  lines.push(`结论：${report.passed ? '通过（三路归一后逐字段相等）' : '未通过'}`);
  return lines.join('\n');
}
