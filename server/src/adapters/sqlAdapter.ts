/**
 * 取数适配层第 2 段：院内 HIS / 手麻系统的**只读 SQL 视图**适配器。
 *
 * 这一路的现场事实（与 spec.md §8 一致）：
 * - 台次常常先落在 HIS 或手麻系统的只读视图 `v_or_case` 里，账号是**只读账号**；
 * - 连接信息在环境变量：`HIS_DB_HOST` / `HIS_DB_PORT` / `HIS_DB_NAME` / `HIS_DB_USER` / `HIS_DB_PASSWORD`；
 * - 视图列名**改名频繁**（业务系统改一次字段，全院几十个视图跟着改）；
 * - 客户端编码经常不是 UTF-8（老库仍是 GB18030）；
 * - 只读账号常常没被授予该视图的 SELECT 权限。
 *
 * 四条失败路径各有各的现场处理动作，不能压成一句「取不到台次」：
 *
 * | 失败 | 错误码 | 界面动作 | 院内动作 |
 * |---|---|---|---|
 * | 连不上 | `HIS_SQL_UNAVAILABLE` | 来源受限，改走排台接口 | 找信息科查内网连通性与账号状态 |
 * | 关键列改名 | `HIS_SQL_COLUMN_MISSING` | 来源受限，回报缺失列名 | 找信息科核对视图定义 |
 * | 权限不足 | `HIS_SQL_PERMISSION_DENIED` | 来源受限，提示开权限 | 找信息科为只读账号开通 `v_or_case` 的 SELECT |
 * | 编码非 UTF-8 | 逐行 `CASE_ROW_BAD_ENCODING` | 该行降级，原值回报 | 按库字符集显式转换，转换失败的行人工核对 |
 *
 * 口径纪律：
 * - 视图列名走**别名表**（`caseAdapter.ts`），不猜；视图缺列 → 该维度记为**未知**（null），不猜值；
 * - 关键列（台次号 / 住院号 / 排台时间 / 台次状态）缺 → 整路受限，因为缺了它就认不出这是哪台手术；
 * - 只读视图**只查不改**，SQL 由白名单列名与 ISO 时间字面量拼成，不接受任何外部输入拼接；
 * - 凭据全部从环境变量读，不入库、不入日志（R7）。
 */

import {
  CASE_CRITICAL_FIELDS,
  CASE_FIELD_ALIASES,
  CASE_REQUIRED_FIELDS,
  normalizeCaseRows,
  resolveCaseColumn,
} from './caseAdapter.ts';
import { CASE_FIELDS } from './types.ts';
import type { CaseField, CaseRowIssue, CaseSourceRestriction } from './types.ts';
import type { CaseDateRange, CaseFetchResult, CaseSourceAdapter } from './types.ts';
import { MySqlClient, MySqlProtocolError, decoderLabelForCharset } from './mysqlProtocol.ts';
import { maskIdentifier, silentLogger } from '../observability/logger.ts';
import type { StructuredLogger } from '../observability/logger.ts';

/* ------------------------------------------------------------------ *
 * 错误码与院内口径
 * ------------------------------------------------------------------ */

/** HIS 只读视图侧错误码。 */
export const HIS_SQL_ERROR_CODES = [
  'HIS_SQL_CONFIG',
  'HIS_SQL_UNAVAILABLE',
  'HIS_SQL_TIMEOUT',
  'HIS_SQL_AUTH_FAILED',
  'HIS_SQL_PERMISSION_DENIED',
  'HIS_SQL_VIEW_MISSING',
  'HIS_SQL_COLUMN_MISSING',
  'HIS_SQL_BAD_CHARSET',
  'HIS_SQL_QUERY_FAILED',
] as const;

export type HisSqlErrorCode = (typeof HIS_SQL_ERROR_CODES)[number];

/** 一个错误码对应的院内口径。 */
export interface HisSqlDegradation {
  code: HisSqlErrorCode;
  /** 界面徽标文案。 */
  badge: string;
  /** 面向用户的中文说明。 */
  message: string;
  /** 建议动作（找谁、改什么）。 */
  action: string;
  /** 影响范围。 */
  scope: 'this_case' | 'all_cases';
  /** 降级后改走哪个来源。 */
  fallback_source: 'scheduling_api' | null;
  /** 是否值得重试。 */
  retryable: boolean;
}

export const HIS_SQL_DEGRADATIONS: Record<HisSqlErrorCode, HisSqlDegradation> = {
  HIS_SQL_CONFIG: {
    code: 'HIS_SQL_CONFIG',
    badge: '未配置只读视图',
    message: 'HIS / 手麻只读视图的连接信息未配置，本次台次改从排台接口取。',
    action: '请信息科补齐 HIS_DB_HOST、HIS_DB_PORT、HIS_DB_NAME、HIS_DB_USER、HIS_DB_PASSWORD 后重启服务。',
    scope: 'all_cases',
    fallback_source: 'scheduling_api',
    retryable: false,
  },
  HIS_SQL_UNAVAILABLE: {
    code: 'HIS_SQL_UNAVAILABLE',
    badge: '来源受限',
    message: '连不上院内 HIS / 手麻只读视图，本次台次改从排台接口取，来源受限。',
    action: '请信息科确认只读视图的内网连通性与账号状态（账号可能已停用或口令已改）。',
    scope: 'all_cases',
    fallback_source: 'scheduling_api',
    retryable: true,
  },
  HIS_SQL_TIMEOUT: {
    code: 'HIS_SQL_TIMEOUT',
    badge: '来源超时',
    message: '访问院内只读视图超时，本次台次改从排台接口取，来源受限。',
    action: '可稍后重试；连续超时请信息科排查 HIS / 手麻系统负载与网络策略。',
    scope: 'all_cases',
    fallback_source: 'scheduling_api',
    retryable: true,
  },
  HIS_SQL_AUTH_FAILED: {
    code: 'HIS_SQL_AUTH_FAILED',
    badge: '账号未通过',
    message: '只读账号口令或授权主机不匹配，未能读取院内只读视图，本次台次改从排台接口取。',
    action: '请信息科核对只读账号的口令与授权主机范围（MySQL 账号默认只授权本机）。',
    scope: 'all_cases',
    fallback_source: 'scheduling_api',
    retryable: false,
  },
  HIS_SQL_PERMISSION_DENIED: {
    code: 'HIS_SQL_PERMISSION_DENIED',
    badge: '需开只读权限',
    message: '只读账号没有该视图的读取权限，未能读取院内只读视图，本次台次改从排台接口取。',
    action: '请信息科为只读账号开通 v_or_case 的 SELECT 权限（只授予只读，不要给写权限）。',
    scope: 'all_cases',
    fallback_source: 'scheduling_api',
    retryable: false,
  },
  HIS_SQL_VIEW_MISSING: {
    code: 'HIS_SQL_VIEW_MISSING',
    badge: '视图不存在',
    message: '院内只读视图不存在或不在配置的库里，本次台次改从排台接口取。',
    action: '请信息科确认视图名称与所在库（视图可能已改名或搬到了另一个库）。',
    scope: 'all_cases',
    fallback_source: 'scheduling_api',
    retryable: false,
  },
  HIS_SQL_COLUMN_MISSING: {
    code: 'HIS_SQL_COLUMN_MISSING',
    badge: '视图字段改动',
    message: '院内只读视图找不到关键字段，本次台次改从排台接口取，来源受限。',
    action: '请信息科核对视图定义是否改过列名，改完后在本产品里刷新字段映射即可。',
    scope: 'all_cases',
    fallback_source: 'scheduling_api',
    retryable: false,
  },
  HIS_SQL_BAD_CHARSET: {
    code: 'HIS_SQL_BAD_CHARSET',
    badge: '字符集不支持',
    message: '院内库不支持配置的客户端字符集，未能读取院内只读视图，本次台次改从排台接口取。',
    action: '请信息科确认该库的字符集（老库多为 GB18030），并修改 HIS_DB_CHARSET 后重启服务。',
    scope: 'all_cases',
    fallback_source: 'scheduling_api',
    retryable: false,
  },
  HIS_SQL_QUERY_FAILED: {
    code: 'HIS_SQL_QUERY_FAILED',
    badge: '查询未成功',
    message: '查询院内只读视图失败，本次台次改从排台接口取，来源受限。',
    action: '请信息科核对只读视图是否可查，并把错误码反馈给厂商。',
    scope: 'all_cases',
    fallback_source: 'scheduling_api',
    retryable: true,
  },
};

/* ------------------------------------------------------------------ *
 * 配置
 * ------------------------------------------------------------------ */

/** 只读视图连接配置（全部来自环境变量）。 */
export interface HisSqlConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /** 视图名，默认 v_or_case。 */
  view: string;
  /** 客户端与结果集字符集，默认 utf8mb4。 */
  charset: string;
  /** 连接与语句超时（毫秒）。 */
  timeoutMs: number;
}

/** 读配置的结果：要么拿到完整配置，要么给出缺哪几项。 */
export type HisSqlConfigResult =
  | { ok: true; config: HisSqlConfig }
  | { ok: false; code: HisSqlErrorCode; message: string; missing: string[] };

/** 视图名白名单：只允许字母、数字、下划线、$，杜绝拼接风险。 */
const VIEW_NAME_RE = /^[A-Za-z0-9_$]+$/;

/**
 * 从环境变量读只读视图配置。
 *
 * 凭据只在这里出现一次，且只从环境变量读——不入库、不进日志、不写进报告产物。
 */
export function readHisSqlConfig(env: NodeJS.ProcessEnv = process.env): HisSqlConfigResult {
  const missing: string[] = [];
  const host = (env.HIS_DB_HOST ?? '').trim();
  const database = (env.HIS_DB_NAME ?? '').trim();
  const user = (env.HIS_DB_USER ?? '').trim();
  const password = env.HIS_DB_PASSWORD ?? '';
  if (host === '') missing.push('HIS_DB_HOST');
  if (database === '') missing.push('HIS_DB_NAME');
  if (user === '') missing.push('HIS_DB_USER');
  if (password === '') missing.push('HIS_DB_PASSWORD');

  const portRaw = (env.HIS_DB_PORT ?? '').trim();
  let port = 3306;
  if (portRaw !== '') {
    const parsed = Number(portRaw);
    if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
      return {
        ok: false,
        code: 'HIS_SQL_CONFIG',
        message: `HIS_DB_PORT「${portRaw}」不是合法端口号。`,
        missing: ['HIS_DB_PORT'],
      };
    }
    port = parsed;
  }

  if (missing.length > 0) {
    return {
      ok: false,
      code: 'HIS_SQL_CONFIG',
      message: `只读视图连接信息不完整，缺少：${missing.join('、')}。`,
      missing,
    };
  }

  const view = (env.HIS_DB_VIEW ?? 'v_or_case').trim();
  if (!VIEW_NAME_RE.test(view)) {
    return {
      ok: false,
      code: 'HIS_SQL_CONFIG',
      message: `HIS_DB_VIEW「${view}」不是合法的视图名（只允许字母、数字、下划线）。`,
      missing: ['HIS_DB_VIEW'],
    };
  }

  const charset = (env.HIS_DB_CHARSET ?? 'utf8mb4').trim().toLowerCase();
  const timeoutRaw = Number((env.HIS_DB_TIMEOUT_MS ?? '').trim() || '8000');
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 8000;

  return {
    ok: true,
    config: { host, port, database, user, password, view, charset, timeoutMs },
  };
}

/* ------------------------------------------------------------------ *
 * 诊断信息
 * ------------------------------------------------------------------ */

/** 一次取数的诊断（写进报告，供信息科对着改视图）。 */
export interface HisSqlDiagnostics {
  /** 视图名。 */
  view: string;
  /** 视图实际返回的列名（原样）。 */
  view_columns: string[];
  /** 列名 → 规范字段的映射结果。 */
  column_mapping: Array<{ column: string; field: CaseField | null }>;
  /** 视图里没有映射上的列（不属于本产品关心的维度，忽略）。 */
  unmapped_columns: string[];
  /** 视图里缺的规范字段。 */
  missing_fields: CaseField[];
  /** 因视图缺列而按未知处理的维度（值为 null，不猜值）。 */
  unknown_dimensions: CaseField[];
  /** 实际执行的 SQL（不含凭据）。 */
  statement: string;
  /** 时间窗过滤方式：sql_window = 交给数据库过滤；in_process = 取回后在本产品里过滤。 */
  filter_mode: 'sql_window' | 'in_process';
  /** 客户端与结果集字符集。 */
  charset: string;
  /** 服务端版本（握手包原文）。 */
  server_version: string | null;
  /** 读到的原始行数（归一化之前）。 */
  raw_row_count: number;
  /** 产出完整台次记录的行数。 */
  case_count: number;
  /** 降级行数。 */
  degraded_count: number;
}

/* ------------------------------------------------------------------ *
 * 适配器
 * ------------------------------------------------------------------ */

export interface HisSqlViewAdapterOptions {
  /** 环境变量来源（测试可注入）。 */
  env?: NodeJS.ProcessEnv;
  /** 结构化日志器。 */
  logger?: StructuredLogger;
  /** 取时函数（测试可注入）。 */
  now?: () => string;
}

/** 院内 HIS / 手麻只读视图适配器。 */
export class HisSqlViewAdapter implements CaseSourceAdapter {
  readonly sourceId = 'his_sql_view' as const;
  readonly sourceLabel = 'HIS / 手麻只读视图';

  private readonly env: NodeJS.ProcessEnv;
  private readonly logger: StructuredLogger;
  private readonly now: () => string;

  constructor(options: HisSqlViewAdapterOptions = {}) {
    this.env = options.env ?? process.env;
    this.logger = options.logger ?? silentLogger;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** 取指定时间窗的台次。 */
  async fetchCases(range: CaseDateRange): Promise<CaseFetchResult> {
    const configResult = readHisSqlConfig(this.env);
    if (!configResult.ok) {
      this.logger.warn('his_sql.config_missing', { missing: configResult.missing });
      return this.restrictedResult(range, configResult.code, configResult.message, null, {
        detail: `缺少环境变量：${configResult.missing.join('、')}`,
      });
    }
    const config = configResult.config;

    let client: MySqlClient;
    try {
      client = await MySqlClient.connect({
        host: config.host,
        port: config.port,
        user: config.user,
        password: config.password,
        database: config.database,
        charset: config.charset,
        connectTimeoutMs: config.timeoutMs,
        timeoutMs: config.timeoutMs,
      });
    } catch (error) {
      const mapped = mapMySqlError(error, config);
      this.logger.warn('his_sql.connect_failed', {
        code: mapped.code,
        host: config.host,
        port: config.port,
        database: config.database,
        user: maskIdentifier(config.user),
      });
      return this.restrictedResult(range, mapped.code, mapped.message, mapped.originalErrorCode, {
        detail: error instanceof Error ? error.message : String(error),
      });
    }

    try {
      // 显式声明客户端与结果集字符集：老库多为 GB18030，默认 utf8 会读出乱码。
      try {
        await client.query(`SET NAMES ${config.charset}`);
      } catch (error) {
        const mapped = mapMySqlError(error, config);
        this.logger.warn('his_sql.set_names_failed', { code: mapped.code, charset: config.charset });
        return this.restrictedResult(range, mapped.code, mapped.message, mapped.originalErrorCode, {
          detail: error instanceof Error ? error.message : String(error),
        });
      }

      // 先探视图结构：列名可能改过，探出来才知道哪些字段认得出、哪些认不出。
      const viewColumns = await this.discoverColumns(client, config);
      const mapping = mapViewColumns(viewColumns);
      const missingFields = CASE_FIELDS.filter((field) => mapping.byField[field] === undefined);
      const missingCritical = CASE_CRITICAL_FIELDS.filter((field) => missingFields.includes(field));

      if (missingCritical.length > 0) {
        // 回报「规范字段 + 视图里本该叫什么」：信息科对着视图定义一眼能看出改了什么。
        const detail = missingCritical
          .map(
            (field) =>
              `${field}（视图里可能叫：${CASE_FIELD_ALIASES[field].slice(0, 4).join(' / ')}）`,
          )
          .join('、');
        this.logger.warn('his_sql.critical_columns_missing', {
          missing: missingCritical,
          view: config.view,
        });
        return this.restrictedResult(
          range,
          'HIS_SQL_COLUMN_MISSING',
          `只读视图 ${config.view} 里找不到关键字段：${detail}，本次台次改从排台接口取，来源受限。`,
          null,
          { detail: `缺失关键字段：${missingCritical.join('、')}`, viewColumns },
        );
      }

      // 视图缺列 → 该维度按未知处理（不猜值），行仍然产出，缺口回报给信息科。
      const requiredButMissing = CASE_REQUIRED_FIELDS.filter((field) =>
        missingFields.includes(field),
      );
      // 「未知维度」只报**必填但视图里没有**的那些：可选维度（如患者姓名，默认不导出）不算缺口。
      const unknownDimensions = requiredButMissing;

      const selectedColumns = (Object.entries(mapping.byField) as Array<[CaseField, string | undefined]>)
        .filter((entry): entry is [CaseField, string] => entry[1] !== undefined)
        .map((entry) => entry[1]);

      const timeColumn = mapping.byField.scheduled_at;
      if (timeColumn === undefined) {
        return this.restrictedResult(
          range,
          'HIS_SQL_COLUMN_MISSING',
          `只读视图 ${config.view} 里找不到排台时间列，本次台次改从排台接口取，来源受限。`,
          null,
          { detail: '缺少排台时间列', viewColumns },
        );
      }

      let statement = '';
      let filterMode: 'sql_window' | 'in_process' = 'sql_window';
      let rawRows: Array<Array<Buffer | null>> = [];
      let columns: string[] = [];

      const windowStatement = buildSelectStatement(
        config.view,
        selectedColumns,
        timeColumn,
        toSqlDateTime(range.from),
        toSqlDateTime(range.to),
      );
      try {
        const result = await client.query(windowStatement);
        statement = windowStatement;
        columns = result.columns;
        rawRows = result.rows;
      } catch (error) {
        // 排台时间列不是标准时间型时，数据库比较会报错；改回取数后在本产品里按归一化时刻过滤。
        this.logger.warn('his_sql.window_query_failed', {
          detail: error instanceof Error ? error.message : String(error),
        });
        const fullStatement = buildSelectStatement(config.view, selectedColumns);
        const result = await client.query(fullStatement);
        statement = fullStatement;
        columns = result.columns;
        rawRows = result.rows;
        filterMode = 'in_process';
      }

      if (rawRows.length === 0 && filterMode === 'sql_window') {
        // 时间窗查不到：可能是库里存的是别的写法（如 2026/11/25），退回全量取回后在本产品里过滤。
        const fullStatement = buildSelectStatement(config.view, selectedColumns);
        const result = await client.query(fullStatement);
        statement = fullStatement;
        columns = result.columns;
        rawRows = result.rows;
        filterMode = 'in_process';
      }

      const decoded = this.decodeRows(columns, rawRows, config.charset);
      const batch = normalizeCaseRows(decoded.rows, {
        sourceName: config.view,
        optionalFields: requiredButMissing,
        extraIssues: decoded.extraIssues,
      });

      const fromIso = range.from;
      const toIso = range.to;
      const cases = batch.cases.filter((record) => inWindow(record.scheduled_at, fromIso, toIso));
      const degraded = batch.degraded.filter((row) => {
        const at = row.values.scheduled_at;
        return at === null || at === undefined || inWindow(at, fromIso, toIso);
      });

      const diagnostics: HisSqlDiagnostics = {
        view: config.view,
        view_columns: viewColumns,
        column_mapping: mapping.pairs,
        unmapped_columns: mapping.unmapped,
        missing_fields: missingFields,
        unknown_dimensions: unknownDimensions,
        statement,
        filter_mode: filterMode,
        charset: config.charset,
        server_version: null,
        raw_row_count: rawRows.length,
        case_count: cases.length,
        degraded_count: degraded.length,
      };

      this.logger.info('his_sql.fetched', {
        view: config.view,
        raw_rows: rawRows.length,
        cases: cases.length,
        degraded: degraded.length,
        filter_mode: filterMode,
        charset: config.charset,
      });

      return {
        source: this.sourceId,
        source_label: this.sourceLabel,
        range,
        cases,
        degraded,
        missing_columns: batch.missing_columns,
        source_columns: batch.source_columns,
        fetched_at: this.now(),
        source_restricted: false,
        restriction: null,
        diagnostics,
      } as CaseFetchResult & { diagnostics: HisSqlDiagnostics };
    } catch (error) {
      const mapped = mapMySqlError(error, config);
      this.logger.warn('his_sql.query_failed', { code: mapped.code });
      return this.restrictedResult(range, mapped.code, mapped.message, mapped.originalErrorCode, {
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      await client.close();
    }
  }

  /** 探视图结构：只取列名不取数据。 */
  private async discoverColumns(client: MySqlClient, config: HisSqlConfig): Promise<string[]> {
    const statement = `SELECT * FROM ${quoteIdentifier(config.view)} LIMIT 0`;
    const result = await client.query(statement);
    return result.columns;
  }

  /**
   * 逐格解码：按库字符集显式转换，转换失败的格回报原值（不做猜测、不静默改数据）。
   */
  private decodeRows(
    columns: string[],
    rows: Array<Array<Buffer | null>>,
    charset: string,
  ): {
    rows: Array<Record<string, string | null>>;
    extraIssues: Map<number, CaseRowIssue[]>;
  } {
    const label = decoderLabelForCharset(charset);
    const strict = new TextDecoder(label, { fatal: true });
    const lossy = new TextDecoder(label, { fatal: false });
    const extraIssues = new Map<number, CaseRowIssue[]>();
    const out: Array<Record<string, string | null>> = [];

    rows.forEach((row, index) => {
      const record: Record<string, string | null> = {};
      const issues: CaseRowIssue[] = [];
      row.forEach((value, columnIndex) => {
        const column = columns[columnIndex] ?? `第 ${columnIndex + 1} 列`;
        if (value === null) {
          record[column] = null;
          return;
        }
        try {
          record[column] = strict.decode(value);
        } catch {
          const hex = value.toString('hex');
          issues.push({
            code: 'CASE_ROW_BAD_ENCODING',
            field: resolveCaseColumn(column),
            message:
              `第 ${index + 1} 行的「${column}」按 ${charset.toUpperCase()} 解码失败` +
              `（原值 ${value.length} 字节：${hex}），该行已降级；原值原样回报，未做猜测。`,
          });
          record[column] = lossy.decode(value);
        }
      });
      if (issues.length > 0) extraIssues.set(index + 1, issues);
      out.push(record);
    });

    return { rows: out, extraIssues };
  }

  /** 构造「整路受限」的结果：台次列表为空，但受限原因与原始错误码都在。 */
  private restrictedResult(
    range: CaseDateRange,
    code: HisSqlErrorCode,
    message: string,
    originalErrorCode: number | null,
    extra: { detail?: string; viewColumns?: string[] } = {},
  ): CaseFetchResult {
    const degradation = HIS_SQL_DEGRADATIONS[code];
    const restriction: CaseSourceRestriction = {
      code,
      badge: degradation.badge,
      message,
      action: degradation.action,
      scope: degradation.scope,
      fallback_source: degradation.fallback_source,
      original_error_code: originalErrorCode,
      detail: extra.detail ?? null,
    };
    return {
      source: this.sourceId,
      source_label: this.sourceLabel,
      range,
      cases: [],
      degraded: [],
      missing_columns: [],
      source_columns: extra.viewColumns ?? [],
      fetched_at: this.now(),
      source_restricted: true,
      restriction,
    };
  }
}

/* ------------------------------------------------------------------ *
 * 列名映射
 * ------------------------------------------------------------------ */

interface ViewColumnMapping {
  /** 规范字段 → 视图里的实际列名。 */
  byField: Partial<Record<CaseField, string>>;
  /** 逐列的映射结果（视图列名 → 规范字段）。 */
  pairs: Array<{ column: string; field: CaseField | null }>;
  /** 认不出的列。 */
  unmapped: string[];
}

/** 视图列名 → 规范字段（走别名表，不猜）。 */
export function mapViewColumns(columns: readonly string[]): ViewColumnMapping {
  const byField: Partial<Record<CaseField, string>> = {};
  const pairs: Array<{ column: string; field: CaseField | null }> = [];
  const unmapped: string[] = [];

  for (const column of columns) {
    const field = resolveCaseColumn(column);
    pairs.push({ column, field });
    if (field === null) {
      unmapped.push(column);
      continue;
    }
    // 同名字段取先出现的那个（视图列序即优先级），后出现的记为重复映射。
    if (byField[field] === undefined) byField[field] = column;
  }
  return { byField, pairs, unmapped };
}

/* ------------------------------------------------------------------ *
 * SQL 拼装（白名单列名 + 时间字面量，不接受外部输入）
 * ------------------------------------------------------------------ */

/** 标识符加反引号（列名来自视图元数据或白名单校验过的视图名）。 */
export function quoteIdentifier(name: string): string {
  return `\`${name.replace(/`/g, '``')}\``;
}

/** 字符串字面量转义。 */
export function quoteLiteral(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

/**
 * ISO8601（带 +08:00）→ 库里能直接比较的本地时刻字面量。
 *
 * 院内库里存的是**墙上时间**（这台手术排在 25 号早上八点半），所以去掉时区后缀，
 * 按字面量比较；不能拿 UTC 去比。
 */
export function toSqlDateTime(iso: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(iso);
  if (match) return `${match[1]} ${match[2]}`;
  return iso.slice(0, 19).replace('T', ' ');
}

/** 拼 SELECT 语句。 */
export function buildSelectStatement(
  view: string,
  columns: readonly string[],
  timeColumn?: string,
  from?: string,
  to?: string,
): string {
  const list = columns.map((column) => quoteIdentifier(column)).join(', ');
  const base = `SELECT ${list} FROM ${quoteIdentifier(view)}`;
  if (!timeColumn || from === undefined || to === undefined) return base;
  return `${base} WHERE ${quoteIdentifier(timeColumn)} >= ${quoteLiteral(from)} AND ${quoteIdentifier(timeColumn)} < ${quoteLiteral(to)}`;
}

/** 归一化后的排台时刻是否落在时间窗内（同一时区同一格式，可按字面比较）。 */
export function inWindow(scheduledAt: string, from: string, to: string): boolean {
  return scheduledAt >= from && scheduledAt < to;
}

/* ------------------------------------------------------------------ *
 * 错误映射
 * ------------------------------------------------------------------ */

/** MySQL 协议错误 → 院内口径。 */
export function mapMySqlError(
  error: unknown,
  config?: HisSqlConfig,
): { code: HisSqlErrorCode; message: string; originalErrorCode: number | null } {
  const degradationOf = (code: HisSqlErrorCode): string => HIS_SQL_DEGRADATIONS[code].message;

  if (error instanceof MySqlProtocolError) {
    if (error.kind === 'timeout') {
      return { code: 'HIS_SQL_TIMEOUT', message: degradationOf('HIS_SQL_TIMEOUT'), originalErrorCode: null };
    }
    if (error.kind === 'network') {
      return { code: 'HIS_SQL_UNAVAILABLE', message: degradationOf('HIS_SQL_UNAVAILABLE'), originalErrorCode: null };
    }
    if (error.kind === 'auth') {
      return {
        code: 'HIS_SQL_AUTH_FAILED',
        message: degradationOf('HIS_SQL_AUTH_FAILED'),
        originalErrorCode: error.errno,
      };
    }
    const errno = error.errno ?? 0;
    if (errno === 1045 || errno === 1044 || errno === 1130) {
      return {
        code: 'HIS_SQL_AUTH_FAILED',
        message: degradationOf('HIS_SQL_AUTH_FAILED'),
        originalErrorCode: errno,
      };
    }
    if (errno === 1142 || errno === 1143) {
      return {
        code: 'HIS_SQL_PERMISSION_DENIED',
        message: degradationOf('HIS_SQL_PERMISSION_DENIED'),
        originalErrorCode: errno,
      };
    }
    if (errno === 1146 || errno === 1049) {
      return {
        code: 'HIS_SQL_VIEW_MISSING',
        message: degradationOf('HIS_SQL_VIEW_MISSING'),
        originalErrorCode: errno,
      };
    }
    if (errno === 1054) {
      return {
        code: 'HIS_SQL_COLUMN_MISSING',
        message: degradationOf('HIS_SQL_COLUMN_MISSING'),
        originalErrorCode: errno,
      };
    }
    if (errno === 1115 || errno === 1273) {
      return {
        code: 'HIS_SQL_BAD_CHARSET',
        message: degradationOf('HIS_SQL_BAD_CHARSET'),
        originalErrorCode: errno,
      };
    }
    return {
      code: 'HIS_SQL_QUERY_FAILED',
      message: degradationOf('HIS_SQL_QUERY_FAILED'),
      originalErrorCode: errno === 0 ? null : errno,
    };
  }

  if (error instanceof Error && /ENOTFOUND|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|EPIPE/.test(error.message)) {
    return {
      code: 'HIS_SQL_UNAVAILABLE',
      message: degradationOf('HIS_SQL_UNAVAILABLE'),
      originalErrorCode: null,
    };
  }

  return {
    code: 'HIS_SQL_QUERY_FAILED',
    message: degradationOf('HIS_SQL_QUERY_FAILED'),
    originalErrorCode: null,
  };
}
