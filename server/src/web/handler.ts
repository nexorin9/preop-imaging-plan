/**
 * HTTP 请求处理：把「健康检查 / 竖切预览 / 归档预检 / 界面静态资源」收敛到一个处理器。
 *
 * 单独成模块的原因：命令行的 `serve` 子命令与测试都要走**同一套路由**，
 * 否则测试里断言的「归档挂了服务也不 500」就只是在测一份复制品。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import type { PlanEntry, PlanWarning } from '../domain/types.ts';
import { renderWebAsset, resolveWebAsset } from './static.ts';

/** 竖切预览载荷。 */
export interface SlicePreview {
  case_id: string;
  entries: PlanEntry[];
  warnings: PlanWarning[];
}

export interface RequestHandlerOptions {
  /** 界面根目录（web/）。 */
  webRoot: string;
  /** 竖切预览数据提供者。 */
  getSlice: () => SlicePreview;
  /** 归档预检路由（可选）；返回 true 表示已处理。 */
  archivePreflight?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** 台次板路由（可选）；返回 true 表示已处理。 */
  caseBoard?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** 视口取帧路由（序列清单 + 取像素，可选）；返回 true 表示已处理。 */
  archiveFrames?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** 测量写入路由（新建 / 重画 / 版本回查，可选）；返回 true 表示已处理。 */
  measurementRoutes?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** 挂片模板查询路由（可选）；返回 true 表示已处理。 */
  hangingTemplate?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** 测量跳转路由（可选）；返回 true 表示已处理。 */
  measurementJump?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** 方案条目列路由（可选）：按台次/序列/工具筛选的条目清单。 */
  planEntries?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** 确认层路由（可选）：查看确认条件（GET）与术者本人确认（POST）。 */
  confirmPanel?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** 保存草稿路由（可选）：把本台次当前测量登记成一版草稿方案（POST）。 */
  planDraft?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** 方案卡导出页路由（可选）：浏览器里看的导出页与文件导出（GET）。 */
  planCardExport?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** 台次状态查询路由（可选）；返回 true 表示已处理。 */
  caseState?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** 方案状态查询路由（可选）；返回 true 表示已处理。 */
  planState?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** 方案版本链查询路由（可选）；返回 true 表示已处理。 */
  planVersions?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** 幂等台账查询路由（可选）；返回 true 表示已处理。 */
  planIdempotency?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** 审计查询路由（可选）；返回 true 表示已处理。 */
  audit?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** 导出授权路由（可选）：落一次「含明细」的勾选（写审计）与查勾选记录。 */
  exportConsent?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** 存储用量路由（可选）；返回 true 表示已处理。 */
  storage?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** 实时事件路由（SSE 推送 + 入站回调 + 轮询自检 + 补拉快照；可选）；返回 true 表示已处理。 */
  realtime?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /**
   * 健康检查载荷提供者（可选）。
   *
   * 提供时 `/healthz` 会带上进程、库可写、队列状态与最近一次成功取数四段事实；
   * 不提供时退回最小载荷（只有服务名与 Node 版本）。**两种情况都回 200**——
   * 进程活着就是活着，下游挂了也不许让这个端点变红。
   */
  getHealth?: () => unknown;
  /** 服务名（健康检查用）。 */
  serviceName?: string;
}

/**
 * 生成 HTTP 请求处理器。
 *
 * 状态码口径：
 * - `/healthz` 一律 200（进程活着就是活着）；
 * - 归档预检对归档类失败回 200 + 降级载荷（见 web/archive.ts 的说明）；
 * - 只有本服务自己的程序错误才回 500。
 */
export function createRequestHandler(
  options: RequestHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => void {
  const {
    webRoot,
    getSlice,
    archivePreflight,
    caseBoard,
    archiveFrames,
    measurementRoutes,
    hangingTemplate,
    measurementJump,
    planEntries,
    confirmPanel,
    planDraft,
    planCardExport,
    caseState,
    planState,
    planVersions,
    planIdempotency,
    audit,
    exportConsent,
    storage,
    realtime,
    getHealth,
    serviceName = 'preop-imaging-plan',
  } = options;

  return (req: IncomingMessage, res: ServerResponse): void => {
    const url = req.url ?? '/';

    if (url === '/healthz') {
      // 健康检查恒回 200：取载荷失败也只是把事实降级，不把端点变红。
      let payload: unknown = {
        status: 'ok',
        service: serviceName,
        node_version: process.version,
        time: new Date().toISOString(),
      };
      if (getHealth) {
        try {
          payload = getHealth();
        } catch (error) {
          payload = {
            status: 'degraded',
            service: serviceName,
            node_version: process.version,
            time: new Date().toISOString(),
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
      const body = JSON.stringify(payload);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    }

    if (url.startsWith('/api/v1/slice/plan-entries')) {
      try {
        const bundle = getSlice();
        const body = JSON.stringify(
          {
            case_id: bundle.case_id,
            entries: bundle.entries,
            warnings: bundle.warnings,
          },
          null,
          2,
        );
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(body);
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: String(error) }));
      }
      return;
    }

    if (hangingTemplate?.(req, res)) {
      return;
    }

    // 台次板：台次事实 + 徽标 + 来源标注（放在挂片模板之后、静态资源之前）。
    if (caseBoard?.(req, res)) {
      return;
    }

    // 视口取帧：序列清单与像素（放在静态资源之前，避免被资源分支收走）。
    if (archiveFrames?.(req, res)) {
      return;
    }

    // 跳转定位：必须排在测量写入**之前**——
    // `/api/v1/measurements/{id}/jump` 落在测量写入的前缀里，
    // 顺序反了会被当成「不支持的测量子路径」回 405，接口等于没上线。
    if (measurementJump?.(req, res)) {
      return;
    }

    // 测量写入：新建 / 重画 / 版本回查。
    if (measurementRoutes?.(req, res)) {
      return;
    }

    // 方案条目列：按台次/序列/工具筛选的条目清单（放在跳转之后、静态资源之前）。
    if (planEntries?.(req, res)) {
      return;
    }

    // 确认层：查看确认条件（GET）与术者本人确认（POST）。
    // 放在方案状态路由之前——两者路径同源，靠末段区分，先命中先处理。
    if (confirmPanel?.(req, res)) {
      return;
    }

    // 保存草稿：把本台次当前测量登记成一版草稿方案（POST）。
    // 路径末段是 `draft`（不是版本号），与确认层末段 `confirm` 互不重叠。
    if (planDraft?.(req, res)) {
      return;
    }

    // 方案卡导出页：浏览器里看的那一版 + 文件导出（GET）。
    // 放在静态资源之前：导出页要带自己的样式与脚本，不能被资源分支收走。
    if (planCardExport?.(req, res)) {
      return;
    }

    if (caseState?.(req, res)) {
      return;
    }

    if (planState?.(req, res)) {
      return;
    }

    if (planVersions?.(req, res)) {
      return;
    }

    if (planIdempotency?.(req, res)) {
      return;
    }

    if (audit?.(req, res)) {
      return;
    }

    // 导出授权：写入口（落一次勾选 + 留审计）。
    // 放在审计路由之后——两者路径同源（`/api/v1/cases/{id}/...`），
    // 但末段不同（`audit` vs `export-consents`），不冲突。
    if (exportConsent?.(req, res)) {
      return;
    }

    if (storage?.(req, res)) {
      return;
    }

    // 实时事件（SSE 推送 / 入站回调 / 轮询自检 / 补拉快照）。
    // 放在静态资源之前：SSE 是长连接，挂上去之后不能被别的分支收走。
    if (realtime?.(req, res)) {
      return;
    }

    if (archivePreflight?.(req, res)) {
      return;
    }

    // 界面骨架（web/）：原生 DOM + ES 模块，.ts 送出前擦除类型
    const asset = resolveWebAsset(webRoot, url);
    if (asset) {
      try {
        const body = renderWebAsset(asset);
        res.writeHead(200, { 'content-type': asset.contentType });
        res.end(body);
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: String(error) }));
      }
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'not found' }));
  };
}
