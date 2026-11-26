/**
 * 结构化日志：每行一条 JSON，字段名固定，便于院内日志采集与事后核对。
 *
 * 纪律（对齐 R7「合法依规正当必要」）：
 * - 凭据一律不落日志：字段名命中 token / authorization / password / secret / credential 的值替换为 [REDACTED]；
 * - 请求头不整包打印，只打「本次请求是否带凭据」这一个布尔位；
 * - 患者标识不整串落日志，只打掩码形态（首字符 + 掩码 + 末两位）。
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface StructuredLogger {
  log(level: LogLevel, event: string, fields?: Record<string, unknown>): void;
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export const REDACTED = '[REDACTED]';

const SENSITIVE_KEY = /(token|authorization|password|secret|credential|apikey|api_key|cookie)/i;

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** 递归脱敏：嵌套对象也走一遍。 */
export function redactFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (SENSITIVE_KEY.test(key)) {
      out[key] = REDACTED;
      continue;
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = redactFields(value as Record<string, unknown>);
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** 标识掩码：保留首字符与末两位，中间打码；长度不足时整体打码。 */
export function maskIdentifier(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 3) {
    return '*'.repeat(trimmed.length);
  }
  return `${trimmed[0]}${'*'.repeat(Math.max(1, trimmed.length - 3))}${trimmed.slice(-2)}`;
}

export interface JsonLoggerOptions {
  stream?: { write(chunk: string): unknown };
  level?: LogLevel;
  now?: () => string;
}

/** 落 JSON 行的日志器（默认写 stderr，避免污染 stdout 的命令输出）。 */
export function createJsonLogger(options: JsonLoggerOptions = {}): StructuredLogger {
  const stream = options.stream ?? process.stderr;
  const threshold = LEVEL_ORDER[options.level ?? 'info'];
  const now = options.now ?? (() => new Date().toISOString());

  const log = (level: LogLevel, event: string, fields: Record<string, unknown> = {}): void => {
    if (LEVEL_ORDER[level] < threshold) {
      return;
    }
    const record = { time: now(), level, event, ...redactFields(fields) };
    stream.write(`${JSON.stringify(record)}\n`);
  };

  return {
    log,
    debug: (event, fields) => log('debug', event, fields),
    info: (event, fields) => log('info', event, fields),
    warn: (event, fields) => log('warn', event, fields),
    error: (event, fields) => log('error', event, fields),
  };
}

/** 不产出任何输出的日志器（测试与静默场景用）。 */
export const silentLogger: StructuredLogger = {
  log: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};
