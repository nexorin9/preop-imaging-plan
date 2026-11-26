/**
 * 导出授权接口（R7「显式勾选含明细」的那一次勾选）：
 * - `POST /api/v1/cases/{case_id}/export-consents` → 落一次勾选（**写审计**）
 * - `GET  /api/v1/cases/{case_id}/export-consents` → 查这个台次上勾过几次
 *
 * 为什么要有这条写路由：审计表**只读**（`web/audit.ts` 明确回 405），
 * 但「勾选含明细」这个动作本身**必须留痕**——它不是改审计，
 * 是在审计表里**追加**一行「谁在何时勾了哪些字段、为什么」。
 * 所以写入口归授权台账（`store/exportConsents.ts`），不归审计路由。
 *
 * 三条纪律：
 *
 * 1. **缺「谁」不成立**：没有操作人工号 → 400。R7 要记的是「谁勾的」，
 *    记不出人的勾选等于没勾。
 * 2. **缺「勾什么」不成立**：没有勾选字段 → 400。默认导出本来就只含
 *    UID、测值与参数名，没什么可放行的。
 * 3. **不静默降级**：授权写不进去（审计写失败）→ 500 + 错误码，
 *    **不**「先放行，回头再补审计」。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import type { ExportConsent } from '../export/gate.ts';
import { identifiableFieldsFor } from '../export/whitelist.ts';
import type { ExportConsentStore } from '../store/exportConsents.ts';

export const EXPORT_CONSENT_CASE_PREFIX = '/api/v1/cases/';
export const EXPORT_CONSENT_SUFFIX = '/export-consents';

export interface ExportConsentHandlerOptions {
  /** 取授权台账。 */
  getStore: () => ExportConsentStore;
  /** 当前时间（缺省取系统时间）。 */
  now?: () => string;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload, null, 2));
}

/** 解析路径：`/api/v1/cases/{case_id}/export-consents`。 */
export function parseExportConsentPath(url: string): { caseId: string } | null {
  const path = (url.split('?')[0] ?? '').replace(/\/+$/, '');
  const match = /^\/api\/v1\/cases\/([^/]+)\/export-consents$/.exec(path);
  if (!match) return null;
  const caseId = decodeURIComponent(match[1] ?? '').trim();
  if (caseId === '') return null;
  return { caseId };
}

/** 读请求体（JSON）。上限 64KB——授权入参只有几个短字段。 */
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.byteLength;
    if (size > 64 * 1024) throw new Error('授权请求体过大');
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text === '') return {};
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('授权请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

/**
 * 生成导出授权路由处理器。
 *
 * 返回的函数返回 true 表示「这条请求已处理」。
 */
export function createExportConsentHandler(
  options: ExportConsentHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => boolean {
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const rawUrl = req.url ?? '';
    if (!rawUrl.startsWith(EXPORT_CONSENT_CASE_PREFIX)) {
      return false;
    }
    const parsed = parseExportConsentPath(rawUrl);
    if (!parsed) {
      return false;
    }

    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'GET' || method === 'HEAD') {
      const store = options.getStore();
      const consents = store.listByCase(parsed.caseId);
      sendJson(res, 200, {
        case_id: parsed.caseId,
        count: consents.length,
        consents,
        // 该台次上「可以勾什么」——界面上的勾选清单与白名单登记表同源。
        selectable_fields: identifiableFieldsFor('audit_export')
          .concat(identifiableFieldsFor('plan_card'))
          .concat(identifiableFieldsFor('measurement_csv'))
          .filter(
            (spec, index, all) =>
              all.findIndex((other) => other.key === spec.key) === index,
          )
          .map((spec) => ({ key: spec.key, label: spec.label })),
      });
      return true;
    }

    if (method !== 'POST') {
      sendJson(res, 405, {
        error: 'EXPORT_CONSENT_METHOD_NOT_ALLOWED',
        message: '导出授权只接受 POST（落一次勾选）与 GET（查勾选记录）',
      });
      return true;
    }

    void (async () => {
      try {
        const body = await readJsonBody(req);
        const actor = String(body.actor ?? '').trim();
        const reason = String(body.reason ?? '').trim();
        const rawFields = Array.isArray(body.fields) ? body.fields : [];
        const fields = rawFields.map((item) => String(item).trim()).filter((item) => item !== '');

        if (actor === '') {
          sendJson(res, 400, {
            error: 'EXPORT_CONSENT_ACTOR_MISSING',
            message: '缺操作人工号：R7 要求记「谁勾的」，记不出人的勾选不成立',
          });
          return;
        }
        if (fields.length === 0) {
          sendJson(res, 400, {
            error: 'EXPORT_CONSENT_FIELDS_EMPTY',
            message: '没有勾选任何字段：默认导出本来就只含 UID、测值与参数名',
          });
          return;
        }

        const ttlRaw = body.ttl_minutes;
        const ttlMinutes =
          typeof ttlRaw === 'number' && Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : undefined;

        const store = options.getStore();
        const consent: ExportConsent = store.grant({
          case_id: parsed.caseId,
          actor,
          fields,
          reason,
          ...(ttlMinutes === undefined ? {} : { ttl_minutes: ttlMinutes }),
          ...(options.now ? { at: options.now() } : {}),
        });

        sendJson(res, 201, {
          ok: true,
          consent,
          note: '本次勾选已留一行审计（谁、何时、勾了哪些字段、为什么）；导出时凭授权 id 放行。',
        });
      } catch (error) {
        const code =
          error instanceof Error && 'code' in error
            ? String((error as { code: unknown }).code)
            : 'EXPORT_CONSENT_FAILED';
        sendJson(res, code === 'EXPORT_CONSENT_AUDIT_FAILED' ? 500 : 400, {
          error: code,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    })();

    return true;
  };
}
