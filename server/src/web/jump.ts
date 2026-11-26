/**
 * 测量跳转接口：`GET /api/v1/measurements/{measurement_id}/jump`。
 *
 * 界面点一条方案条目 → 视口跳到该测量所在层；跳不动时给明确说明。
 * 载荷形状与 `measurements/jump.ts` 的 `resolveJumpTarget` 一致，
 * 界面按 `viewport` / `displayed` / `archive_ready` / `issues` 四个字段渲染。
 *
 * 路由口径：
 * - 命中路径 → 处理并返回 true；
 * - 不是本路由 → 返回 false，交给上层继续匹配（不吞掉别的路由）；
 * - 测量不存在 → 404 + 可读错误码（不是 500）。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import type { ArchiveIndex } from '../dicomweb/metadata.ts';
import type { Protocol } from '../hanging/protocol.ts';
import type { MeasurementRecord } from '../domain/types.ts';
import { resolveJumpTarget } from '../measurements/jump.ts';

/** 路由前缀。 */
export const MEASUREMENT_JUMP_PREFIX = '/api/v1/measurements/';

export interface MeasurementJumpHandlerOptions {
  /** 按 measurement_id 取测量记录；取不到返回 undefined。 */
  getMeasurement: (measurementId: string) => MeasurementRecord | undefined;
  /** 归档清单索引（判断序列是否可调起、层号是否越界）。 */
  getArchive: () => ArchiveIndex;
  /** 解析当前入路模板（决定视口是否显示该序列）。 */
  getProtocol: (query: { bodyPart?: string; level?: string; dept?: string }) => Protocol;
}

/** 生成跳转接口处理器。 */
export function createMeasurementJumpHandler(
  options: MeasurementJumpHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => boolean {
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const rawUrl = req.url ?? '';
    if (!rawUrl.startsWith(MEASUREMENT_JUMP_PREFIX)) {
      return false;
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl, 'http://localhost');
    } catch {
      return false;
    }
    const segments = parsed.pathname.split('/');
    // ['', 'api', 'v1', 'measurements', '{id}', 'jump']
    if (segments.length !== 6 || segments[5] !== 'jump') {
      return false;
    }
    const measurementId = decodeURIComponent(segments[4] ?? '');
    if (measurementId === '') {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          error: 'MEASUREMENT_ID_MISSING',
          message: '缺测量标识（measurement_id），无法定位到具体一层',
        }),
      );
      return true;
    }

    const measurement = options.getMeasurement(measurementId);
    if (!measurement) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          error: 'MEASUREMENT_NOT_FOUND',
          message: `找不到测量 ${measurementId}（可能已撤销或不属于当前台次）`,
        }),
      );
      return true;
    }

    const protocol = options.getProtocol({
      bodyPart: parsed.searchParams.get('body_part') ?? undefined,
      level: parsed.searchParams.get('level') ?? undefined,
      dept: parsed.searchParams.get('dept') ?? undefined,
    });
    const stepId = parsed.searchParams.get('step') ?? undefined;

    const resolution = resolveJumpTarget({
      measurement,
      archive: options.getArchive(),
      protocol,
      stepId,
    });

    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(resolution, null, 2));
    return true;
  };
}
