/**
 * 受信根判定：归档凭据只发往配置的归档主机。
 *
 * 语义对齐源产品 DICOMWeb / DicomWebDataSource：
 * - `isTrustedWadoURL(url, wadoRoot)`（github_ref/viewers/extensions/default/src/DicomWebDataSource/retrieveRendered.ts）
 *   解析 URL 与归档根，两者都必须是 http/https，且 **origin 相同** 才算受信；
 * - 源产品在不受信时直接原样返回 URL，既不附带凭据也不代为抓取（fetchRenderedURL 的早退分支）。
 *
 * 本模块把这套判定搬到服务端 Node 出站客户端，并把「凭据挂在哪」这件事独立出来：
 * `buildAuthHeaders` 是唯一会写出 Authorization 头的地方。
 */

/** 归档根之外的相对地址解析基准（服务端用配置的归档根）。 */
export const DEFAULT_RELATIVE_BASE = 'http://localhost/';

export interface ArchiveAuthOptions {
  /** 受信归档根；只有同源（origin 相同）的 URL 才允许附带凭据。 */
  trustedRoot?: string;
  /** 归档访问令牌（Bearer）。 */
  token?: string;
  /** 解析相对 URL 时的基准。 */
  relativeBase?: string;
}

/** 取 URL 的 origin；不是 http/https 或解析失败返回 undefined。 */
export function httpOrigin(url: string, relativeBase: string = DEFAULT_RELATIVE_BASE): string | undefined {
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
 * 判定 URL 是否落在受信归档根内。
 *
 * 对齐 isTrustedWadoURL：归档根未配置一律判为不受信（fail-closed），
 * 非 http/https 协议（file:、data: 等）一律判为不受信。
 */
export function isTrustedArchiveUrl(
  url: string,
  trustedRoot?: string,
  relativeBase: string = DEFAULT_RELATIVE_BASE,
): boolean {
  if (!trustedRoot) {
    return false;
  }
  const urlOrigin = httpOrigin(url, relativeBase);
  const rootOrigin = httpOrigin(trustedRoot, relativeBase);
  if (!urlOrigin || !rootOrigin) {
    return false;
  }
  return urlOrigin === rootOrigin;
}

/**
 * 构造请求头：受信根内的 URL 才附带 Authorization。
 *
 * 这是全项目唯一写出 Authorization 的入口——其余模块一律通过它拿头，避免凭据随 URL 外泄。
 */
export function buildAuthHeaders(url: string, options: ArchiveAuthOptions = {}): Record<string, string> {
  const { trustedRoot, token, relativeBase } = options;
  if (!token) {
    return {};
  }
  if (!isTrustedArchiveUrl(url, trustedRoot, relativeBase)) {
    return {};
  }
  return { Authorization: `Bearer ${token}` };
}

/** 请求头里是否带了凭据（只用于日志与断言，不打印头本身）。 */
export function hasCredentials(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === 'authorization');
}
