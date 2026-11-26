/**
 * 请求体读取helper：把 `IncomingMessage` 的请求体读成 JSON。
 *
 * 为什么要有这一层：入站回调（T44）与后面的界面写操作都要读请求体，
 * 每处各写一遍 `for await` 就会各漏一遍**上限**——院内的排台系统
 * 误发一个几百 MB 的文件时，没有上限的读法会把排台室机器的内存吃光。
 *
 * 两条纪律：
 * 1. **有上限**：默认 1 MB，超了当场回 413 并把请求掐断（不读进内存）。
 * 2. **坏 JSON 不炸服务**：解析失败回报错误码与可读说明，由路由层回 400。
 */

import type { IncomingMessage } from 'node:http';

/** 请求体上限（字节）。 */
export const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

/** 请求体读取结果。 */
export type ReadBodyResult =
  | { ok: true; value: unknown; bytes: number }
  | { ok: false; code: 'REQUEST_BODY_TOO_LARGE' | 'REQUEST_BODY_INVALID'; message: string; bytes: number };

/**
 * 读 JSON 请求体。
 *
 * 空体按 `{}` 处理（`ok: true`，`value = {}`）——像 `POST /api/v1/events/case-changed`
 * 这种「没有正文也算一次通知」的接口用得上。
 */
export async function readJsonBody(
  req: IncomingMessage,
  limit: number = MAX_REQUEST_BODY_BYTES,
): Promise<ReadBodyResult> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      bytes += buf.length;
      if (bytes > limit) {
        req.destroy();
        return {
          ok: false,
          code: 'REQUEST_BODY_TOO_LARGE',
          message: `请求体超过上限（${limit} 字节）：请只提交台次变更的必要字段。`,
          bytes,
        };
      }
      chunks.push(buf);
    }
  } catch (error) {
    return {
      ok: false,
      code: 'REQUEST_BODY_INVALID',
      message: `请求体读取失败：${error instanceof Error ? error.message : String(error)}`,
      bytes,
    };
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw === '') {
    return { ok: true, value: {}, bytes };
  }
  try {
    return { ok: true, value: JSON.parse(raw) as unknown, bytes };
  } catch (error) {
    return {
      ok: false,
      code: 'REQUEST_BODY_INVALID',
      message: `请求体不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
      bytes,
    };
  }
}
