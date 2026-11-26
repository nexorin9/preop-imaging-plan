/**
 * 导出授权台账（R7「显式勾选含明细」的那一次勾选）。
 *
 * R7 的原文口径：**导出字段白名单：默认只含 UID + 测值 + 参数名；
 * 含姓名/住院号须显式勾选并记审计。**
 *
 * 这条口径拆成两半，各由一个地方负责：
 * - **「须显式勾选」** → 本模块的授权台账（`export_consents` 表）：
 *   勾一次 = 落一行授权（放行哪些字段、谁点的、到什么时候失效）；
 * - **「并记审计」** → `store/audit.ts` 的审计表（只追加）：
 *   勾选这个动作本身要留一行痕。
 *
 * 两条纪律：
 *
 * 1. **没有审计行的授权不存在**。
 *    `grant()` 先写授权行、再写审计行；审计写失败就把授权行撤掉并抛错。
 *    宁可这次勾选没生效（术者重新勾一次），也不要留下一张「授权了但没人知道谁点的」的纸。
 * 2. **授权只追加，不改期**。
 *    授权过期就过期，重新勾一次。没有 UPDATE 路径——「昨天勾过今天还用」
 *    这件事在内审那边说不清。
 *
 * 与域口径的关系：字段白名单本身在 `export/whitelist.ts`（唯一真源），
 * 本模块只管「授权存不存得住、查不查得到」，**不复制**白名单口径。
 */

import type { DatabaseSync } from 'node:sqlite';

import type { ExportConsent } from '../export/whitelist.ts';
import { EXPORT_CONSENT_TTL_MINUTES, isValidConsentShape } from '../export/whitelist.ts';
import type { AuditStore } from './audit.ts';
import { openDatabase } from './db.ts';
import { ensureSchema } from './migrate.ts';
import { EXPORT_CONSENTS_TABLE_SQL } from './schema.ts';

/** 授权台账的错误码。 */
export const EXPORT_CONSENT_ERROR_CODES = [
  'EXPORT_CONSENT_FIELDS_EMPTY',
  'EXPORT_CONSENT_FIELD_NOT_IDENTIFIABLE',
  'EXPORT_CONSENT_ACTOR_MISSING',
  'EXPORT_CONSENT_CASE_MISSING',
  'EXPORT_CONSENT_AUDIT_FAILED',
] as const;

export type ExportConsentErrorCode = (typeof EXPORT_CONSENT_ERROR_CODES)[number];

/** 授权台账错误（结构化，界面直接显示 message）。 */
export class ExportConsentError extends Error {
  readonly code: ExportConsentErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: ExportConsentErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ExportConsentError';
    this.code = code;
    this.details = details;
  }
}

export interface ExportConsentStoreOptions {
  /** 数据库文件路径；缺省取环境变量 `PREOP_DB_PATH`，再缺省为内存库。 */
  path?: string;
  /** 时钟注入（测试用，保证授权时间可复现）。 */
  now?: () => string;
  /**
   * 审计 store（写「勾选动作」的审计行）。
   *
   * 注入而不是内部新建，是为了保证**审计表与授权表在同一个库文件里**——
   * 两个 store 各自开连接指向同一个文件是可以的，但注入同一个审计实例
   * 能让「授权写了没有审计行」这件事在一个事务视角里看得清楚。
   *
   * **缺省即拒绝授权**：不传审计 store 时 `grant()` 直接抛
   * `EXPORT_CONSENT_AUDIT_FAILED`——留不下痕的勾选不算勾选。
   */
  auditStore?: AuditStore;
}

/** 授权写入的入参。 */
export interface GrantExportConsentInput {
  /** 授权针对的台次。 */
  case_id: string;
  /** 点勾选的人（工号）。 */
  actor: string;
  /** 本次放行的可识别字段 key。 */
  fields: readonly string[];
  /** 勾选理由（内审要问「为什么这次要带明细」）。 */
  reason: string;
  /** 授权有效期（分钟）；缺省 30 分钟。 */
  ttl_minutes?: number;
  /** 授权时间（注入以便复现）。 */
  at?: string;
}

interface ConsentRow {
  consent_id: string;
  case_id: string;
  actor: string;
  granted_fields: string;
  reason: string;
  granted_at: string;
  expires_at: string;
  audit_id: number | null;
}

/**
 * 导出授权台账。
 *
 * 生命周期：`grant()`（勾选一次）→ `get()`（导出时凭 id 取回授权）→
 * `listByCase()`（质控调阅：这个台次上勾过几次）。
 */
export class ExportConsentStore {
  private readonly db: DatabaseSync;
  private readonly now: () => string;
  private readonly auditStore: AuditStore | undefined;

  constructor(options: ExportConsentStoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.auditStore = options.auditStore;
    this.db = openDatabase(options.path);
    ensureSchema(this.db);
    this.db.exec(EXPORT_CONSENTS_TABLE_SQL);
  }

  /** 关闭底层连接（测试收尾与进程退出用）。 */
  close(): void {
    this.db.close();
  }

  /**
   * 落一次显式勾选。
   *
   * 顺序：**先写授权行，再写审计行**；审计写失败 → 撤销授权行并抛
   * `EXPORT_CONSENT_AUDIT_FAILED`（宁可没生效，也不要没人知道谁点的）。
   */
  grant(input: GrantExportConsentInput): ExportConsent {
    const caseId = (input.case_id ?? '').trim();
    const actor = (input.actor ?? '').trim();
    const fields = [...new Set((input.fields ?? []).map((f) => f.trim()).filter((f) => f !== ''))];
    const reason = (input.reason ?? '').trim();

    if (caseId === '') {
      throw new ExportConsentError('EXPORT_CONSENT_CASE_MISSING', '缺台次标识，无法落导出授权');
    }
    if (actor === '') {
      throw new ExportConsentError('EXPORT_CONSENT_ACTOR_MISSING', '缺操作人工号，无法落导出授权');
    }
    if (fields.length === 0) {
      throw new ExportConsentError(
        'EXPORT_CONSENT_FIELDS_EMPTY',
        '没有勾选任何字段，无须授权：默认导出本来就只含 UID、测值与参数名',
      );
    }

    const grantedAt = input.at ?? this.now();
    const ttlMinutes = input.ttl_minutes ?? EXPORT_CONSENT_TTL_MINUTES;
    const expiresAt = new Date(
      new Date(grantedAt).getTime() + ttlMinutes * 60 * 1000,
    ).toISOString();

    // 没有审计 store 就不给授权：R7 说「含姓名/住院号须显式勾选**并记审计**」，
    // 记不了审计的勾选不算勾选。所以这里直接拒，而不是「先放行，回头再补审计」。
    if (!this.auditStore) {
      throw new ExportConsentError(
        'EXPORT_CONSENT_AUDIT_FAILED',
        '未接入审计台账，无法给「含可识别明细」的勾选留痕：本次勾选未生效（谁点的、什么时候、为什么都没记录）',
        { case_id: caseId, actor, fields },
      );
    }

    const consentId = `consent/${caseId}/${grantedAt}/${actor}`;
    const insert = this.db.prepare(
      `INSERT INTO export_consents
         (consent_id, case_id, actor, granted_fields, reason, granted_at, expires_at, audit_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    );
    insert.run(consentId, caseId, actor, JSON.stringify(fields), reason, grantedAt, expiresAt);

    // 审计行：勾选这个动作本身要留痕（谁 / 何时 / 点了哪些字段 / 为什么）。
    try {
      const record = this.auditStore.append({
        case_id: caseId,
        plan_version: null,
        action: 'export',
        event: 'export_identifiable_optin',
        actor,
        actor_role: 'surgeon',
        note: `显式勾选导出含可识别明细：${fields.join('、')}（理由：${reason || '未填写'}）`,
        created_at: grantedAt,
      });
      this.db
        .prepare('UPDATE export_consents SET audit_id = ? WHERE consent_id = ?')
        .run(record.audit_id, consentId);
    } catch (error) {
      // 审计写失败 → 撤销授权：没有审计行的授权不存在。
      this.db.prepare('DELETE FROM export_consents WHERE consent_id = ?').run(consentId);
      throw new ExportConsentError(
        'EXPORT_CONSENT_AUDIT_FAILED',
        `勾选动作的审计行写入失败，本次授权未生效：${error instanceof Error ? error.message : String(error)}`,
        { consent_id: consentId },
      );
    }

    return {
      consent_id: consentId,
      case_id: caseId,
      actor,
      granted_fields: fields,
      reason,
      granted_at: grantedAt,
      expires_at: expiresAt,
    };
  }

  /** 凭授权 id 取回授权（导出时用）。取不到返回 null。 */
  get(consentId: string): ExportConsent | null {
    const id = (consentId ?? '').trim();
    if (id === '') return null;
    const row = this.db
      .prepare('SELECT * FROM export_consents WHERE consent_id = ?')
      .get(id) as ConsentRow | undefined;
    if (!row) return null;
    return toConsent(row);
  }

  /** 某台次上的全部授权（按时间倒序，最新的在前）。 */
  listByCase(caseId: string): ExportConsent[] {
    const id = (caseId ?? '').trim();
    const rows = this.db
      .prepare(
        'SELECT * FROM export_consents WHERE case_id = ? ORDER BY granted_at DESC, rowid DESC',
      )
      .all(id) as ConsentRow[];
    return rows.map(toConsent).filter((item): item is ExportConsent => item !== null);
  }

  /** 授权总行数（断言用）。 */
  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS total FROM export_consents').get() as
      | { total: number }
      | undefined;
    return row?.total ?? 0;
  }
}

/** 行 → 授权对象；字段形状不合法返回 null（脏数据不进内存）。 */
function toConsent(row: ConsentRow): ExportConsent | null {
  let fields: string[] = [];
  try {
    const parsed = JSON.parse(row.granted_fields) as unknown;
    if (Array.isArray(parsed)) {
      fields = parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    fields = [];
  }
  const consent: ExportConsent = {
    consent_id: row.consent_id,
    case_id: row.case_id,
    actor: row.actor,
    granted_fields: fields,
    reason: row.reason,
    granted_at: row.granted_at,
    expires_at: row.expires_at,
  };
  return isValidConsentShape(consent) ? consent : null;
}
