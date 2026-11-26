/**
 * 方案卡导出页接口（T49）：
 * - `GET /api/v1/cases/{case_id}/plans/{plan_version}/plan-card` → **导出页**（浏览器里看的那一版）
 * - `GET /api/v1/cases/{case_id}/plans/{plan_version}/plan-card/file` → **文件导出**（自带样式的 HTML 文件）
 *
 * 两条路由渲染的是**同一个模型**（`export/planCardExport.ts` 的 `PlanCardExportPage`），
 * 所以屏幕上那一行与纸上那一行必然逐字相同——两份产物各写一套模板，
 * 迟早会在「序列级」这三个字上分叉。
 *
 * 三条纪律：
 *
 * 1. **默认脱敏**（R7）。默认这一版**不带**术者姓名与住院号；
 *    带上它们要显式勾选（`include_identifiable=1`），并且**必须**留一行审计。
 * 2. **R6 缺签字位只提示、不拦导出**。手术安全核查表要随方案卡进病历，
 *    但一份已经量好的方案卡不该因为「还没签字」就导不出来。
 * 3. **不静默改数据**。导出是只读动作；它只往审计表里**追加**一行，不改方案、不改台次。
 *
 * 失败口径：
 * - 缺台次号 / 版本号 → 400（请求本身不合法）；
 * - 台次不存在 → 404 `PLAN_CARD_CASE_NOT_FOUND`；
 * - 这一版没有条目 → 404 `PLAN_CARD_PLAN_NOT_FOUND`；
 * - 非 GET → 405 `PLAN_CARD_ROUTE_READ_ONLY`；
 * - 其它一律不出现 5xx：读库失败回 200 + 降级说明（带错误码与建议动作）。
 */

import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';

import { buildPlanCard } from '../domain/planCard.ts';
import { collectBasisRefs, collectSeriesRefs } from '../domain/audit.ts';
import type { AuditBasisRef, AuditSeriesRef } from '../domain/audit.ts';
import type { CaseRecord, PlanEntry } from '../domain/types.ts';
import type { ExportConsent } from '../export/gate.ts';
import {
  buildPlanCardExportManifest,
  buildPlanCardExportPage,
  formatShanghaiTimestamp,
  planCardExportFileName,
  renderPlanCardExportHtml,
} from '../export/planCardExport.ts';
import type { PlanCardExportManifest } from '../export/planCardExport.ts';

/** 导出页路由前缀（与确认层、方案状态同源）。 */
export const PLAN_CARD_EXPORT_PREFIX = '/api/v1/cases/';

/** 导出页的错误码。 */
export const PLAN_CARD_EXPORT_ERROR_CODES = [
  'PLAN_CARD_CASE_ID_MISSING',
  'PLAN_CARD_PLAN_VERSION_MISSING',
  'PLAN_CARD_CASE_NOT_FOUND',
  'PLAN_CARD_PLAN_NOT_FOUND',
  'PLAN_CARD_ROUTE_READ_ONLY',
  'PLAN_CARD_UNAVAILABLE',
] as const;

export type PlanCardExportErrorCode = (typeof PLAN_CARD_EXPORT_ERROR_CODES)[number];

/** 导出留痕（审计）要记的字段。 */
export interface PlanCardExportRecord {
  case_id: string;
  plan_version: number;
  actor: string;
  /** 脱敏模式：`default` = 脱敏导出；`explicit` = 含姓名与住院号。 */
  mode: 'default' | 'explicit';
  /** 条目数。 */
  row_count: number;
  /** 本次是不是文件下载（页面预览不记）。 */
  as_file: boolean;
  /** 文件名（文件下载时）。 */
  file_name?: string;
  /** 依据的序列引用（可点回定位串；口径与审计表一致）。 */
  series_refs: AuditSeriesRef[];
  /** 命中的条款依据。 */
  basis_refs: AuditBasisRef[];
  note: string;
}

export interface PlanCardExportHandlerOptions {
  /** 界面根目录（web/），用于内联样式与客户端脚本。 */
  webRoot: string;
  /** 取台次事实。 */
  getCase: (caseId: string) => CaseRecord | undefined;
  /**
   * 取不到台次时的兜底（异步）。
   *
   * 台次板是**冷启动**的：没人打开过界面时，它的快照是空的。
   * 导出页常常是从别的页面直接跳过来的（术者已经在术前讨论页里），
   * 这时不能因为「板子还冷着」就回一句「台次不存在」——
   * 所以给一条异步再取一次的路子。
   */
  resolveCase?: (caseId: string) => Promise<CaseRecord | undefined>;
  /** 取方案条目。 */
  listEntries: (caseId: string, planVersion: number) => PlanEntry[];
  /** 已存在的三方签名字段位（R6 校验用）。 */
  getSignatureRoles?: (caseId: string, planVersion: number) => string[];
  /** 记录一次导出（审计一行）。 */
  recordExport?: (record: PlanCardExportRecord) => void;
  /**
   * 落一次「显式勾选含姓名与住院号」的授权（R7）。
   *
   * **勾选动作本身必须留审计**——所以授权台账（`store/exportConsents.ts`）
   * 在写授权行的同时写一行审计；写不进去就整次勾选不成立。
   */
  grantConsent?: (input: {
    case_id: string;
    actor: string;
    fields: readonly string[];
    reason: string;
  }) => ExportConsent;
  /** 凭授权 id 取回授权（导出时用）。 */
  getConsent?: (consentId: string) => ExportConsent | null;
  /** 时钟注入（测试用）。 */
  now?: () => string;
}

/** 从请求 URL 取查询参数。 */
function queryParam(url: string, key: string): string | undefined {
  const questionMark = url.indexOf('?');
  if (questionMark < 0) return undefined;
  for (const part of url.slice(questionMark + 1).split('&')) {
    const [rawKey, rawValue = ''] = part.split('=');
    if (decodeURIComponent(rawKey) === key) {
      return decodeURIComponent(rawValue.replace(/\+/g, ' '));
    }
  }
  return undefined;
}

/** 解析 `include_identifiable`（只认 1 / true / yes，其余一律按脱敏）。 */
function parseIncludeIdentifiable(value: string | undefined): boolean {
  const text = (value ?? '').trim().toLowerCase();
  return text === '1' || text === 'true' || text === 'yes';
}

/**
 * 解析导出页路径。
 *
 * 形如 `/api/v1/cases/TK20261124001/plans/2/plan-card`（可带 `/file` 尾巴）。
 */
export function parsePlanCardExportPath(
  url: string,
): { caseId: string; planVersion: number; asFile: boolean } | null {
  const path = (url.split('?')[0] ?? '').replace(/\/+$/, '');
  const match = /^\/api\/v1\/cases\/([^/]+)\/plans\/([^/]+)\/plan-card(\/file)?$/.exec(path);
  if (!match) return null;
  const caseId = decodeURIComponent(match[1] ?? '').trim();
  const versionText = decodeURIComponent(match[2] ?? '').trim();
  const version = Number.parseInt(versionText, 10);
  if (caseId === '' || !Number.isFinite(version) || version <= 0) return null;
  return { caseId, planVersion: version, asFile: (match[3] ?? '') !== '' };
}

/** 读 web/ 下的样式文件（文件导出要自带样式）。 */
function readStyle(webRoot: string, relative: string): string {
  const path = join(webRoot, relative);
  if (!existsSync(path)) return '';
  return readFileSync(path, 'utf8');
}

/**
 * 读客户端脚本并擦除类型（文件导出要自带脚本，才能打印、能复制 UID）。
 */
function readInlineScript(webRoot: string): string {
  const path = join(webRoot, 'src', 'plan-card-export.ts');
  if (!existsSync(path)) return '';
  return stripTypeScriptTypes(readFileSync(path, 'utf8'), { mode: 'strip' });
}

/**
 * 生成方案卡导出页路由处理器。
 *
 * 返回的函数返回 true 表示「这条请求已处理」。
 */
export function createPlanCardExportHandler(
  options: PlanCardExportHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => boolean {
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const url = req.url ?? '';
    if (!url.startsWith(PLAN_CARD_EXPORT_PREFIX)) {
      return false;
    }
    const parsed = parsePlanCardExportPath(url);
    if (!parsed) {
      // 路径像导出页但解析不出来（缺版本号、版本号不是正整数）→ 400，不当 404。
      if (/\/plan-card(\/file)?(\?|$)/.test(url)) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: false,
            error: '导出页路径不完整：需要 /api/v1/cases/{台次号}/plans/{版本号}/plan-card',
            code: url.includes('/plans/') ? 'PLAN_CARD_PLAN_VERSION_MISSING' : 'PLAN_CARD_CASE_ID_MISSING',
          }),
        );
        return true;
      }
      return false;
    }
    if (req.method && req.method !== 'GET') {
      res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: false,
          error: '导出页只接受 GET',
          code: 'PLAN_CARD_ROUTE_READ_ONLY',
        }),
      );
      return true;
    }

    const includeIdentifiable = parseIncludeIdentifiable(queryParam(url, 'include_identifiable'));
    const actor = (queryParam(url, 'actor') ?? '').trim();
    const consentId = (queryParam(url, 'consent_id') ?? '').trim();

    // 响应体在异步里写（台次板可能是冷的，要等一次再取）——
    // 与台次板路由同一个写法：`void promise.then(...)`。
    void (async () => {
      try {
        let caseRecord = options.getCase(parsed.caseId);
        if (!caseRecord && options.resolveCase) {
          // 板子还冷着：再取一次，别因为「没人打开过界面」就说台次不存在。
          caseRecord = await options.resolveCase(parsed.caseId);
        }
        if (!caseRecord) {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              ok: false,
              error: `台次 ${parsed.caseId} 不存在`,
              code: 'PLAN_CARD_CASE_NOT_FOUND',
            }),
          );
          return;
        }

        const entries = options.listEntries(parsed.caseId, parsed.planVersion);
        if (entries.length === 0) {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              ok: false,
              error: `台次 ${parsed.caseId} 第 ${parsed.planVersion} 版还没有方案条目，没有可导出的方案卡`,
              code: 'PLAN_CARD_PLAN_NOT_FOUND',
              action: '先在归档影像上量出尺寸并提交这一版方案，再导出方案卡。',
            }),
          );
          return;
        }

        const signatureRoles = options.getSignatureRoles?.(parsed.caseId, parsed.planVersion) ?? [];
        // 生成时间统一东八区（+08:00）——纸面上看到的必须是本地时间。
        const generatedAt = options.now
          ? formatShanghaiTimestamp(new Date(options.now()))
          : formatShanghaiTimestamp();
        const card = buildPlanCard({
          caseRecord,
          entries,
          planVersion: parsed.planVersion,
          generatedAt,
        });
        // R7：带姓名与住院号必须**有留痕的勾选授权**。
        // - `consent_id=…`：用之前勾过的授权（界面上先勾、后导出走这条）；
        // - `include_identifiable=1`：这就是那一次勾选 → 当场落授权（写审计）后导出；
        // - 两者都没有：默认脱敏。
        const exportActor = actor === '' ? caseRecord.surgeon_code : actor;
        let consent: ExportConsent | null = null;
        if (consentId !== '' && options.getConsent) {
          consent = options.getConsent(consentId);
          if (!consent) {
            res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
            res.end(
              JSON.stringify({
                ok: false,
                error: 'PLAN_CARD_CONSENT_NOT_FOUND',
                message: `导出授权 ${consentId} 不存在或已失效，请重新勾选`,
                code: 'PLAN_CARD_CONSENT_NOT_FOUND',
              }),
            );
            return;
          }
        } else if (includeIdentifiable) {
          if (actor === '') {
            res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
            res.end(
              JSON.stringify({
                ok: false,
                error: 'PLAN_CARD_EXPORT_ACTOR_MISSING',
                message: '勾选「含姓名与住院号」必须带操作人工号（?actor=工号）：R7 要求记「谁勾的」',
                code: 'PLAN_CARD_EXPORT_ACTOR_MISSING',
                action: '带上工号重新导出，或取消勾选按默认脱敏导出。',
              }),
            );
            return;
          }
          if (!options.grantConsent) {
            res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
            res.end(
              JSON.stringify({
                ok: false,
                error: 'PLAN_CARD_CONSENT_UNAVAILABLE',
                message: '本服务未接入导出授权台账，无法给「含明细」的勾选留痕，本次按默认脱敏导出',
                code: 'PLAN_CARD_CONSENT_UNAVAILABLE',
              }),
            );
            return;
          }
          try {
            consent = options.grantConsent({
              case_id: parsed.caseId,
              actor,
              fields: ['surgeon_name', 'encounter_no'],
              reason: '导出术前影像方案卡时勾选含姓名与住院号',
            });
          } catch (error) {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
            res.end(
              JSON.stringify({
                ok: false,
                error: 'PLAN_CARD_CONSENT_FAILED',
                message: `勾选动作未能留痕，本次按默认脱敏导出：${error instanceof Error ? error.message : String(error)}`,
                code: 'PLAN_CARD_CONSENT_FAILED',
              }),
            );
            return;
          }
        }

        const page = buildPlanCardExportPage({
          card,
          consent,
          includeIdentifiable,
          signatureRoles,
          actor: exportActor,
          generatedAt,
          ...(options.now ? { now: options.now() } : {}),
        });

        // 留痕：**含明细必记**；脱敏导出也记一行（导出本身就是一次业务动作）。
        // 序列引用与条款依据都取自 `domain/audit.ts` 的同一套口径——
        // 导出留痕与审计表里的行必须能对上，不另写一份。
        options.recordExport?.({
          case_id: parsed.caseId,
          plan_version: parsed.planVersion,
          actor: page.actor,
          mode: page.deidentification.mode,
          row_count: page.counts.total,
          as_file: parsed.asFile,
          file_name: parsed.asFile ? page.file_name : undefined,
          series_refs: collectSeriesRefs(entries),
          basis_refs: collectBasisRefs(entries),
          note:
            page.deidentification.mode === 'explicit'
              ? `导出术前影像方案卡（含术者姓名与住院号，按 R7 显式勾选并留痕）：${page.counts.total} 条条目`
              : `导出术前影像方案卡（默认脱敏：不含术者姓名与住院号）：${page.counts.total} 条条目`,
        });

        if (parsed.asFile) {
          const html = renderPlanCardExportHtml(page, {
            inlineStyles: {
              tokens: readStyle(options.webRoot, 'src/styles/tokens.css'),
              export: readStyle(options.webRoot, 'src/styles/plan-card-export.css'),
            },
            inlineScript: readInlineScript(options.webRoot),
            interactive: false,
          });
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'content-disposition': `attachment; filename="${planCardExportFileName(parsed.caseId, parsed.planVersion)}"`,
          });
          res.end(html);
          return;
        }

        const html = renderPlanCardExportHtml(page, {
          inlineStyles: null,
          scriptUrl: '/src/plan-card-export.ts',
          downloadUrl: `/api/v1/cases/${encodeURIComponent(parsed.caseId)}/plans/${parsed.planVersion}/plan-card/file${includeIdentifiable ? '?include_identifiable=1' : ''}`,
        });
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(html);
      } catch (error) {
        // 读库失败不是「系统坏了」，是这台台次的方案卡暂时取不出来：回 200 + 降级说明。
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: false,
            error: '方案卡导出页暂时取不出来，请稍后重试',
            code: 'PLAN_CARD_UNAVAILABLE',
            action: '确认本服务在运行与库文件可读，再重试。',
            detail: String(error),
          }),
        );
      }
    })();

    return true;
  };
}

/** 导出清单（供 CLI 与路由复用）。 */
export type { PlanCardExportManifest };
export { buildPlanCardExportManifest };
