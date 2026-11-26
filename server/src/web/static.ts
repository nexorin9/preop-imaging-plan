/**
 * 术前影像测量方案系统 · 静态资源服务（T3 骨架期）。
 *
 * 界面是原生 DOM + ES 模块，零构建依赖：本模块把 web/ 目录直接送出去，
 * `.ts` 源码在送出前用 Node 自带的类型擦除转成浏览器能跑的 JavaScript。
 *
 * 为什么不用打包器：本产品交付到院内网（排台室或信息科内网 PC），现场通常
 * 装不上 npm 包源；零构建依赖保证「一条命令起服务、浏览器打开就能看」。
 * 若后续（T53 打包交付）需要产物目录，Vite / esbuild 可直接接管 web/ 目录，
 * 本模块的路径约定不变。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';

export interface WebAsset {
  /** 落盘绝对路径 */
  absPath: string;
  /** 回给浏览器的 Content-Type */
  contentType: string;
  /** 是否需要先擦除 TypeScript 类型 */
  needsStrip: boolean;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.ts': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

/** URL 路径 → web/ 下的文件；越界或不存在返回 null。 */
export function resolveWebAsset(webRoot: string, urlPath: string): WebAsset | null {
  const rawPath = (urlPath.split('?')[0] ?? '/').split('#')[0] ?? '/';
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }

  let rel = decoded === '/' || decoded === '' ? '/index.html' : decoded;
  if (rel.endsWith('/')) rel += 'index.html';
  if (!rel.startsWith('/')) rel = `/${rel}`;

  const absPath = join(webRoot, normalize(rel));
  if (!absPath.startsWith(webRoot + sep) && absPath !== webRoot) return null;
  if (!existsSync(absPath) || !statSync(absPath).isFile()) return null;

  const ext = extname(absPath).toLowerCase();
  return {
    absPath,
    contentType: MIME[ext] ?? 'application/octet-stream',
    needsStrip: ext === '.ts',
  };
}

/** 读出可回给浏览器的内容：`.ts` 先擦除类型，其余原样返回。 */
export function renderWebAsset(asset: WebAsset): string {
  const source = readFileSync(asset.absPath, 'utf8');
  if (!asset.needsStrip) return source;
  return stripTypeScriptTypes(source, { mode: 'strip' });
}
