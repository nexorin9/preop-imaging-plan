/**
 * 写回凭据的挂载规则：令牌只发给配置的那台排台系统。
 *
 * 语义与归档侧一致（`server/src/dicomweb/auth.ts`），语义来源对齐源产品
 * github_ref/viewers/extensions/default/src/DicomWebDataSource/retrieveRendered.ts 的
 * `isTrustedWadoURL(url, wadoRoot)`：URL 与根都必须是 http/https，且 **origin 相同** 才算受信；
 * 源产品在不受信时直接原样返回 URL，既不附带凭据也不代为抓取。
 *
 * 写回比归档更敏感：归档侧泄露的是「看片子」的权限，写回侧泄露的是「改台次」的权限。
 * 所以本模块是全项目写回路径里**唯一**写出 Authorization 的入口，
 * 且「目标地址」只能由配置项拼出来，不接受方案对象里带 URL。
 */

/** 解析相对 URL 时的基准（服务端用配置的排台根）。 */
export const DEFAULT_RELATIVE_BASE = 'http://localhost/';

export interface SchedulingAuthOptions {
  /** 受信排台根；只有同源（origin 相同）的 URL 才允许附带凭据。 */
  trustedRoot?: string;
  /** 排台接口令牌（Bearer）。 */
  token?: string;
  /** 解析相对 URL 时的基准。 */
  relativeBase?: string;
}

/** 取 URL 的 origin；不是 http/https 或解析失败返回 undefined。 */
export function schedulingOrigin(
  url: string,
  relativeBase: string = DEFAULT_RELATIVE_BASE,
): string | undefined {
  try {
    const parsed = new URL(url, relativeBase);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/**
 * 判定 URL 是否落在受信排台根内。
 *
 * 对齐 isTrustedWadoURL：排台根未配置一律判为不受信（fail-closed），
 * 非 http/https 协议（file:、data: 等）一律判为不受信。
 */
export function isTrustedSchedulingUrl(
  url: string,
  trustedRoot?: string,
  relativeBase: string = DEFAULT_RELATIVE_BASE,
): boolean {
  if (!trustedRoot) {
    return false;
  }
  const urlOrigin = schedulingOrigin(url, relativeBase);
  const rootOrigin = schedulingOrigin(trustedRoot, relativeBase);
  if (!urlOrigin || !rootOrigin) {
    return false;
  }
  return urlOrigin === rootOrigin;
}

/**
 * 构造请求头：受信排台根内的 URL 才附带 Authorization。
 *
 * 这是写回路径里唯一写出 Authorization 的入口——其余模块一律通过它拿头，
 * 避免令牌随 URL 外泄。
 */
export function buildSchedulingAuthHeaders(
  url: string,
  options: SchedulingAuthOptions = {},
): Record<string, string> {
  const { trustedRoot, token, relativeBase } = options;
  if (!token) {
    return {};
  }
  if (!isTrustedSchedulingUrl(url, trustedRoot, relativeBase)) {
    return {};
  }
  return { Authorization: `Bearer ${token}` };
}

/** 请求头里是否带了凭据（只用于日志与断言，不打印头本身）。 */
export function hasSchedulingCredentials(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === 'authorization');
}
