/**
 * 台次状态 store：当前状态 + 状态历史（谁在何时把它推到哪一步）。
 *
 * 与 `domain/caseState.ts` 的分工：
 * - `domain/caseState.ts` 是**纯规则**：迁移表、角色闸口、回执闸口；
 * - 本模块是**落地**：当前状态一行、状态历史只追加，判定通过才落库。
 *
 * 两条硬纪律：
 *
 * 1. **判定在落库之前**。非法跳转由状态机抛错，store 直接把错误抛回去，
 *    库里的当前状态与历史表**一行都不动**——不允许出现「报错了但状态变了」。
 * 2. **状态与历史同事务**。写了新状态却没留下「谁推的」，
 *    或者留下了历史却没写状态，都是半拉子；两者必须一起成功或一起回滚。
 *
 * 表结构（与 T14 测量 store 共用同一个库文件）：
 * - `case_states`：台次当前状态（`case_id` 主键）。
 * - `case_state_history`：状态迁移流水（只追加，不可改）。
 *
 * 审计表（`store/audit.ts`）是 T26 的事：那里记的是**全链路的动作**
 * （确认、写回、导出、重放），本表只记**台次状态迁移**这一条线，
 * 两表按 `case_id` 互相印证，不合并。
 */

import type { CaseStatus, CaseTransitionContext, CaseTransitionResult } from '../domain/caseState.ts';
import {
  CASE_STATUS_LABELS,
  CaseStateError,
  transitionCase,
} from '../domain/caseState.ts';
import { appendAuditRow, ensureAuditSchema } from './audit.ts';
import { openDatabase } from './db.ts';
import { ensureSchema } from './migrate.ts';

/** 库里的台次当前状态。 */
export interface CaseStateRecord {
  case_id: string;
  status: CaseStatus;
  status_label: string;
  updated_at: string;
  updated_by: string;
}

/** 状态历史的一行。 */
export interface CaseStateHistoryEntry {
  history_id: number;
  case_id: string;
  from_status: CaseStatus;
  to_status: CaseStatus;
  from_label: string;
  to_label: string;
  trigger: string;
  role: string;
  actor: string;
  occurred_at: string;
  /** 写回回执码（`confirmed` 那条有值）。 */
  receipt_code: string | null;
  idempotency_key: string | null;
  note: string | null;
}

export interface CaseStateStoreOptions {
  /** 数据库文件路径；缺省取环境变量 `PREOP_DB_PATH`，再缺省为内存库。 */
  path?: string;
  /** 时钟注入（测试用，保证历史时间可复现）。 */
  now?: () => string;
}

interface CaseStateRow {
  case_id: string;
  status: string;
  updated_at: string;
  updated_by: string;
}

interface HistoryRow {
  history_id: number;
  case_id: string;
  from_status: string;
  to_status: string;
  trigger: string;
  role: string;
  actor: string;
  occurred_at: string;
  receipt_code: string | null;
  idempotency_key: string | null;
  note: string | null;
}

/**
 * 台次状态 store。
 *
 * 生命周期：`ensureCase`（登记台次，初始「待开始」）→
 * `advanceCaseState`（按状态机推进，同事务写历史）→
 * `listCaseStateHistory`（查谁在何时把它推到哪一步）。
 */
export class CaseStateStore {
  private readonly db: ReturnType<typeof openDatabase>;
  private readonly now: () => string;

  constructor(options: CaseStateStoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.db = openDatabase(options.path);
    // 建表交给版本化迁移（DDL 唯一真源在 store/schema.ts）。
    ensureSchema(this.db);
    // 审计表与状态表落在**同一个连接**上：推进台次状态时审计行与状态行同事务，
    // 审计写不进去时整个推进回滚——不留「只有一半有审计的动作」。
    ensureAuditSchema(this.db);
  }

  /** 关闭底层连接（测试收尾与进程退出用）。 */
  close(): void {
    this.db.close();
  }

  /**
   * 登记台次（幂等）。
   *
   * 已登记的台次**不覆盖**状态：登记是「这个台次存在」这件事，
   * 不是「把它置回待开始」——否则重放一次登记就把别人的推进抹掉了。
   */
  ensureCase(
    caseId: string,
    options: { status?: CaseStatus; actor?: string } = {},
  ): CaseStateRecord {
    const id = (caseId ?? '').trim();
    if (id === '') {
      throw new CaseStateError('CASE_ACTOR_MISSING', '登记台次必须带台次标识（case_id）');
    }
    const existing = this.getCaseState(id);
    if (existing) return existing;

    const status = options.status ?? 'scheduled';
    const at = this.now();
    const actor = (options.actor ?? 'system').trim() || 'system';
    this.db
      .prepare(
        `INSERT INTO case_states (case_id, status, updated_at, updated_by)
         VALUES (?, ?, ?, ?)`,
      )
      .run(id, status, at, actor);
    return { case_id: id, status, status_label: CASE_STATUS_LABELS[status], updated_at: at, updated_by: actor };
  }

  /** 读台次当前状态；未登记返回 undefined。 */
  getCaseState(caseId: string): CaseStateRecord | undefined {
    const id = (caseId ?? '').trim();
    if (id === '') return undefined;
    const row = this.db.prepare('SELECT * FROM case_states WHERE case_id = ?').get(id) as
      | CaseStateRow
      | undefined;
    if (!row) return undefined;
    const status = row.status as CaseStatus;
    return {
      case_id: row.case_id,
      status,
      status_label: CASE_STATUS_LABELS[status],
      updated_at: row.updated_at,
      updated_by: row.updated_by,
    };
  }

  /**
   * 推进台次状态。
   *
   * 流程：**先判定后落库**。
   * 1. 取当前状态（没有就报 `CASE_NOT_FOUND`）；
   * 2. 交给状态机判定（非法跳转、触发条件不对、角色不够、缺回执都在这一步抛错）；
   * 3. 判定通过后，在同一个事务里更新当前状态并追加一行历史。
   *
   * 判定失败时库里的状态与历史**一行都不动**。
   *
   * 判定与写入**在同一个写锁里**（`BEGIN IMMEDIATE` 之后才取当前状态）：
   * 两个进程同时推进同一个台次时，后到的那个拿到的是前一个提交后的状态，
   * 非法跳转当场被拒——不会出现「同一次推进记了两行历史」的假流水。
   */
  advanceCaseState(
    caseId: string,
    to: CaseStatus,
    context: CaseTransitionContext,
  ): CaseTransitionResult {
    const id = (caseId ?? '').trim();
    if (id === '') {
      throw new CaseStateError('CASE_ACTOR_MISSING', '推进台次状态必须带台次标识（case_id）');
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      // 取当前状态 + 判定都在写锁里：并发推进时后到的那把看到的是最新的状态。
      const current = this.getCaseState(id);
      if (!current) {
        throw new CaseStateError(
          'CASE_STATUS_UNKNOWN',
          `台次 ${id} 尚未登记，无法推进状态（先登记台次再推进）`,
          null,
          to,
        );
      }
      const result = transitionCase(current.status, to, context);
      const at = result.at;

      this.db
        .prepare('UPDATE case_states SET status = ?, updated_at = ?, updated_by = ? WHERE case_id = ?')
        .run(result.to, at, result.actor, id);
      this.db
        .prepare(
          `INSERT INTO case_state_history
             (case_id, from_status, to_status, trigger, role, actor, occurred_at,
              receipt_code, idempotency_key, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          result.from,
          result.to,
          result.trigger,
          result.role,
          result.actor,
          at,
          result.receipt?.receipt_code ?? null,
          result.receipt?.idempotency_key ?? null,
          result.note ?? null,
        );
      // 审计行与状态行同事务落库：写不进去就整体回滚。
      appendAuditRow(
        this.db,
        {
          case_id: id,
          plan_version: null,
          action: 'state_transition',
          event: 'case_state_transition',
          actor: result.actor,
          actor_role: result.role,
          from_status: result.from,
          to_status: result.to,
          series_refs: result.series_refs,
          basis_refs: result.basis_refs,
          idempotency_key: result.receipt?.idempotency_key ?? null,
          receipt_code: result.receipt?.receipt_code ?? null,
          receipt_status: result.receipt?.http_status ?? null,
          note: result.note,
          created_at: at,
        },
        this.now,
      );
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 回滚本身失败时保留原始错误，不覆盖根因。
      }
      throw error;
    }
  }

  /**
   * 状态历史查询：谁在何时把它推到哪一步。
   *
   * 支持三个维度：按台次、按操作人、按角色。
   * 按台次查时按发生顺序返回（最旧在前），台次板与质控调阅都按这个顺序读。
   */
  listCaseStateHistory(
    filter: { case_id?: string; actor?: string; role?: string } = {},
  ): CaseStateHistoryEntry[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.case_id !== undefined) {
      clauses.push('case_id = ?');
      params.push(filter.case_id);
    }
    if (filter.actor !== undefined) {
      clauses.push('actor = ?');
      params.push(filter.actor);
    }
    if (filter.role !== undefined) {
      clauses.push('role = ?');
      params.push(filter.role);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM case_state_history${where} ORDER BY history_id`)
      .all(...params) as HistoryRow[];
    return rows.map((row) => ({
      history_id: row.history_id,
      case_id: row.case_id,
      from_status: row.from_status as CaseStatus,
      to_status: row.to_status as CaseStatus,
      from_label: CASE_STATUS_LABELS[row.from_status as CaseStatus],
      to_label: CASE_STATUS_LABELS[row.to_status as CaseStatus],
      trigger: row.trigger,
      role: row.role,
      actor: row.actor,
      occurred_at: row.occurred_at,
      receipt_code: row.receipt_code,
      idempotency_key: row.idempotency_key,
      note: row.note,
    }));
  }

  /** 历史行数（供「非法迁移后历史一行都没多」的断言核对）。 */
  countHistory(caseId?: string): number {
    const row =
      caseId === undefined
        ? (this.db.prepare('SELECT COUNT(*) AS total FROM case_state_history').get() as
            | { total: number }
            | undefined)
        : (this.db
            .prepare('SELECT COUNT(*) AS total FROM case_state_history WHERE case_id = ?')
            .get(caseId) as { total: number } | undefined);
    return row?.total ?? 0;
  }

  /** 台次总数（台次板渲染用）。 */
  countCases(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS total FROM case_states').get() as
      | { total: number }
      | undefined;
    return row?.total ?? 0;
  }
}
