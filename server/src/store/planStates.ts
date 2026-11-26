/**
 * 方案状态 store：当前状态 + 状态历史（谁在何时把它推到哪一步）。
 *
 * 与 `domain/planState.ts` 的分工：
 * - `domain/planState.ts` 是**纯规则**：迁移表、角色闸口、回执闸口、幂等键形态；
 * - 本模块是**落地**：当前状态一行、状态历史只追加，判定通过才落库。
 *
 * 三条硬纪律：
 *
 * 1. **判定在落库之前**。非法跳转由状态机抛错，store 直接把错误抛回去，
 *    库里的当前状态与历史表**一行都不动**——不允许出现「报错了但状态变了」。
 * 2. **状态与历史同事务**。写了新状态却没留下「谁推的」，
 *    或者留下了历史却没写状态，都是半拉子；两者必须一起成功或一起回滚。
 * 3. **审计行带全上下文**：迁移前后状态、触发者、时间、`plan_version` 与幂等键，
 *    外加回执码与响应码——质控与内审问「这一版方案是谁、何时、依据哪条序列写回的」，
 *    这一行就是答案（与 T26 的全链路审计表互相印证，两表按 `case_id` + `plan_version` 关联）。
 *
 * 表结构（与测量 store、台次状态 store 共用同一个库文件）：
 * - `plan_states`：方案某版本的当前状态（`(case_id, plan_version)` 复合主键）。
 * - `plan_state_history`：状态迁移流水（只追加，不可改）。
 *
 * 版本链本身（当前版本指针、版本间差异、撤销以新版本表达）是 T24 的事；
 * 本表按「台次 + 版本」分行，**不替 T24 做版本选择**。
 */

import type { PlanStatus, PlanTransitionContext, PlanTransitionResult } from '../domain/planState.ts';
import {
  PLAN_STATUS_LABELS,
  PLAN_TRIGGER_LABELS,
  PlanStateError,
  buildPlanIdempotencyKey,
  transitionPlan,
} from '../domain/planState.ts';
import type { AuditRecord, AuditSeriesRef } from '../domain/audit.ts';
import { appendAuditRow, ensureAuditSchema, queryLatestConfirmation } from './audit.ts';
import { openDatabase } from './db.ts';
import { ensureSchema } from './migrate.ts';

/** 库里的方案当前状态。 */
export interface PlanStateRecord {
  case_id: string;
  plan_version: number;
  status: PlanStatus;
  status_label: string;
  idempotency_key: string;
  updated_at: string;
  updated_by: string;
}

/** 状态历史的一行（写审计的那一行）。 */
export interface PlanStateHistoryEntry {
  history_id: number;
  case_id: string;
  plan_version: number;
  from_status: PlanStatus;
  to_status: PlanStatus;
  from_label: string;
  to_label: string;
  trigger: string;
  trigger_label: string;
  role: string;
  actor: string;
  occurred_at: string;
  receipt_code: string | null;
  receipt_status: number | null;
  receipt_error_code: string | null;
  idempotency_key: string;
  confirmed_by: string | null;
  confirmed_at: string | null;
  attempt: number | null;
  note: string | null;
}

export interface PlanStateStoreOptions {
  /** 数据库文件路径；缺省取环境变量 `PREOP_DB_PATH`，再缺省为内存库。 */
  path?: string;
  /** 时钟注入（测试用，保证历史时间可复现）。 */
  now?: () => string;
}

/**
 * 这次状态推进是不是由**写回**驱动的。
 *
 * 由写回驱动的两态（`written_back` / `write_failed`）在审计里记成「写回」类动作，
 * 其余记成「状态迁移」——内审问「写回失败那几次是什么时候」时，
 * 不必在状态迁移里再翻一遍。
 */
function isWritebackDriven(to: PlanStatus): boolean {
  return to === 'written_back' || to === 'write_failed';
}

interface PlanStateRow {
  case_id: string;
  plan_version: number;
  status: string;
  idempotency_key: string;
  updated_at: string;
  updated_by: string;
}

interface HistoryRow {
  history_id: number;
  case_id: string;
  plan_version: number;
  from_status: string;
  to_status: string;
  trigger: string;
  role: string;
  actor: string;
  occurred_at: string;
  receipt_code: string | null;
  receipt_status: number | null;
  receipt_error_code: string | null;
  idempotency_key: string;
  confirmed_by: string | null;
  confirmed_at: string | null;
  attempt: number | null;
  note: string | null;
}

/**
 * 方案状态 store。
 *
 * 生命周期：`ensurePlan`（登记某一版方案，初始「草稿」）→
 * `advancePlanState`（按状态机推进，同事务写历史）→
 * `listPlanStateHistory`（查谁在何时把它推到哪一步）。
 */
export class PlanStateStore {
  private readonly db: ReturnType<typeof openDatabase>;
  private readonly now: () => string;

  constructor(options: PlanStateStoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.db = openDatabase(options.path);
    // 建表交给版本化迁移（DDL 唯一真源在 store/schema.ts）。
    ensureSchema(this.db);
    // 审计表与状态表落在**同一个连接**上：推进状态时审计行与状态行同事务，
    // 审计写不进去时整个推进回滚——不留「只有一半有审计的动作」。
    ensureAuditSchema(this.db);
  }

  /** 关闭底层连接（测试收尾与进程退出用）。 */
  close(): void {
    this.db.close();
  }

  /**
   * 登记某一版方案（幂等）。
   *
   * 已登记的版本**不覆盖**状态：登记是「这一版存在」这件事，
   * 不是「把它置回草稿」——否则重放一次登记就把别人的推进抹掉了。
   */
  ensurePlan(
    caseId: string,
    planVersion: number,
    options: { status?: PlanStatus; actor?: string } = {},
  ): PlanStateRecord {
    const id = (caseId ?? '').trim();
    if (id === '') {
      throw new PlanStateError('PLAN_CASE_ID_MISSING', '登记方案必须带台次标识（case_id）');
    }
    if (!Number.isInteger(planVersion) || planVersion <= 0) {
      throw new PlanStateError(
        'PLAN_VERSION_INVALID',
        `方案版本号必须是正整数，收到的是「${String(planVersion)}」`,
      );
    }
    const existing = this.getPlanState(id, planVersion);
    if (existing) return existing;

    const status = options.status ?? 'draft';
    const at = this.now();
    const actor = (options.actor ?? 'system').trim() || 'system';
    const key = buildPlanIdempotencyKey(id, planVersion);
    this.db
      .prepare(
        `INSERT INTO plan_states (case_id, plan_version, status, idempotency_key, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, planVersion, status, key, at, actor);
    return {
      case_id: id,
      plan_version: planVersion,
      status,
      status_label: PLAN_STATUS_LABELS[status],
      idempotency_key: key,
      updated_at: at,
      updated_by: actor,
    };
  }

  /** 读某版方案的当前状态；未登记返回 undefined。 */
  getPlanState(caseId: string, planVersion: number): PlanStateRecord | undefined {
    const id = (caseId ?? '').trim();
    if (id === '') return undefined;
    const row = this.db
      .prepare('SELECT * FROM plan_states WHERE case_id = ? AND plan_version = ?')
      .get(id, planVersion) as PlanStateRow | undefined;
    if (!row) return undefined;
    const status = row.status as PlanStatus;
    return {
      case_id: row.case_id,
      plan_version: row.plan_version,
      status,
      status_label: PLAN_STATUS_LABELS[status],
      idempotency_key: row.idempotency_key,
      updated_at: row.updated_at,
      updated_by: row.updated_by,
    };
  }

  /** 列出某台次的全部方案版本（按版本号升序）。 */
  listPlanStates(caseId: string): PlanStateRecord[] {
    const id = (caseId ?? '').trim();
    if (id === '') return [];
    const rows = this.db
      .prepare('SELECT * FROM plan_states WHERE case_id = ? ORDER BY plan_version')
      .all(id) as PlanStateRow[];
    return rows.map((row) => {
      const status = row.status as PlanStatus;
      return {
        case_id: row.case_id,
        plan_version: row.plan_version,
        status,
        status_label: PLAN_STATUS_LABELS[status],
        idempotency_key: row.idempotency_key,
        updated_at: row.updated_at,
        updated_by: row.updated_by,
      };
    });
  }

  /**
   * 推进方案状态。
   *
   * 流程：**先判定后落库**。
   * 1. 取当前状态（没有就报 `PLAN_STATUS_UNKNOWN`）；
   * 2. 交给状态机判定（非法跳转、触发条件不对、角色不够、缺回执都在这一步抛错）；
   * 3. 判定通过后，在同一个事务里更新当前状态并追加一行历史。
   *
   * 判定失败时库里的状态与历史**一行都不动**。
   *
   * 判定与写入**在同一个写锁里**（`BEGIN IMMEDIATE` 之后才取当前状态）：
   * 两个进程同时投递同一版方案时，后到的那个拿到的是前一个提交后的状态，
   * 非法迁移当场被拒——不会出现「同一次写回记了两行「已写回」」的假历史。
   * 判定放在事务外时，两个进程会各自读到同一个「待确认」，各写一行历史。
   */
  advancePlanState(
    caseId: string,
    planVersion: number,
    to: PlanStatus,
    context: PlanTransitionContext,
  ): PlanTransitionResult {
    const id = (caseId ?? '').trim();
    if (id === '') {
      throw new PlanStateError('PLAN_CASE_ID_MISSING', '推进方案状态必须带台次标识（case_id）');
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      // 取当前状态 + 判定都在写锁里：并发推进时后到的那把看到的是最新的状态。
      const current = this.getPlanState(id, planVersion);
      if (!current) {
        throw new PlanStateError(
          'PLAN_STATUS_UNKNOWN',
          `方案 ${id} 第 ${planVersion} 版尚未登记，无法推进状态（先登记方案再推进）`,
          null,
          to,
        );
      }
      const result = transitionPlan(current.status, to, {
        ...context,
        case_id: id,
        plan_version: planVersion,
      });
      const at = result.at;

      this.db
        .prepare(
          `UPDATE plan_states
              SET status = ?, idempotency_key = ?, updated_at = ?, updated_by = ?
            WHERE case_id = ? AND plan_version = ?`,
        )
        .run(result.to, result.idempotency_key, at, result.actor, id, planVersion);
      this.db
        .prepare(
          `INSERT INTO plan_state_history
             (case_id, plan_version, from_status, to_status, trigger, role, actor, occurred_at,
              receipt_code, receipt_status, receipt_error_code, idempotency_key,
              confirmed_by, confirmed_at, attempt, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          planVersion,
          result.from,
          result.to,
          result.trigger,
          result.role,
          result.actor,
          at,
          result.receipt?.receipt_code ?? null,
          result.receipt?.http_status ?? null,
          result.receipt?.error_code ?? null,
          result.idempotency_key,
          result.confirmed_by,
          result.confirmed_at,
          result.attempt,
          result.note ?? null,
        );
      // 审计行与状态行同事务落库：写不进去就整体回滚。
      appendAuditRow(
        this.db,
        {
          case_id: id,
          plan_version: planVersion,
          action: isWritebackDriven(result.to) ? 'writeback' : 'state_transition',
          event: isWritebackDriven(result.to)
            ? result.to === 'written_back'
              ? 'writeback_succeeded'
              : 'writeback_failed'
            : 'plan_state_transition',
          actor: result.actor,
          actor_role: result.role,
          from_status: result.from,
          to_status: result.to,
          series_refs: result.series_refs,
          basis_refs: result.basis_refs,
          idempotency_key: result.idempotency_key,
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
   * 记录一次「术者本人确认」（**恰好一行**审计）。
   *
   * 确认本身**不改方案状态**：状态由写回拿到的真实回执推进，
   * 确认只是责任留痕。但「谁在何时确认了哪一版、依据哪条序列」必须当场记下来——
   * 内审问起「这份方案是不是医师本人确认的」，答不上来就等于没确认。
   *
   * 两条口径：
   * - **幂等**：同台次同版本重复确认（术者手抖点了两下）回放首次那一行，
   *   不新增第二行——一次确认就是一条审计（R9 同一口径）。
   * - **前置条件**：方案已登记、且处于「待确认」。
   *   不满足时报错，**不写审计行**（没有真实确认就不留确认痕迹）。
   */
  confirmPlan(
    caseId: string,
    planVersion: number,
    options: {
      /** 确认人（术者工号）。 */
      confirmed_by: string;
      /** 操作人；缺省与确认人相同。 */
      actor?: string;
      /** 确认人角色；缺省术者。 */
      actor_role?: string;
      /** 确认时间；缺省取当前时间。 */
      at?: string;
      /** 本次确认依据的序列引用（审计用）。 */
      series_refs?: AuditSeriesRef[];
      /** 本次确认命中的条款依据（审计用）。 */
      basis_refs?: import('../domain/audit.ts').AuditBasisRef[];
      /** 备注。 */
      note?: string;
    },
  ): AuditRecord {
    const id = (caseId ?? '').trim();
    if (id === '') {
      throw new PlanStateError('PLAN_CASE_ID_MISSING', '确认方案必须带台次标识（case_id）');
    }
    const confirmedBy = (options.confirmed_by ?? '').trim();
    if (confirmedBy === '') {
      throw new PlanStateError(
        'PLAN_ACTOR_MISSING',
        '确认方案必须带确认人（术者工号）：审计要回答「谁在何时确认了这一版」',
      );
    }
    const current = this.getPlanState(id, planVersion);
    if (!current) {
      throw new PlanStateError(
        'PLAN_STATUS_UNKNOWN',
        `方案 ${id} 第 ${planVersion} 版尚未登记，无法记录确认（先登记方案再确认）`,
        null,
        null,
      );
    }
    // 幂等：同台次同版本重复确认回放首次那一行，不新增第二行。
    const existing = queryLatestConfirmation(this.db, id, planVersion);
    if (existing) {
      return existing;
    }
    if (current.status !== 'pending_confirm') {
      throw new PlanStateError(
        'PLAN_INVALID_TRANSITION',
        `方案当前处于「${current.status_label}」，确认动作只在「待确认」状态下发生（${current.status}）`,
        current.status,
        current.status,
      );
    }

    const actor = (options.actor ?? confirmedBy).trim() || confirmedBy;
    const at = options.at ?? this.now();
    const record = appendAuditRow(
      this.db,
      {
        case_id: id,
        plan_version: planVersion,
        action: 'confirmation',
        event: 'plan_confirmed',
        actor,
        actor_role: options.actor_role ?? 'surgeon',
        from_status: current.status,
        to_status: current.status,
        series_refs: options.series_refs ?? [],
        basis_refs: options.basis_refs ?? [],
        idempotency_key: current.idempotency_key,
        note: options.note ?? '术者本人确认本版方案，确认后方可写回排台',
        created_at: at,
      },
      this.now,
    );
    return record;
  }

  /**
   * 状态历史查询：谁在何时把它推到哪一步。
   *
   * 支持按台次 / 版本 / 操作人 / 角色四个维度筛选。
   * 按台次查时按发生顺序返回（最旧在前），方案板与质控调阅都按这个顺序读。
   */
  listPlanStateHistory(
    filter: { case_id?: string; plan_version?: number; actor?: string; role?: string } = {},
  ): PlanStateHistoryEntry[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.case_id !== undefined) {
      clauses.push('case_id = ?');
      params.push(filter.case_id);
    }
    if (filter.plan_version !== undefined) {
      clauses.push('plan_version = ?');
      params.push(filter.plan_version);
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
      .prepare(`SELECT * FROM plan_state_history${where} ORDER BY history_id`)
      .all(...params) as HistoryRow[];
    return rows.map((row) => ({
      history_id: row.history_id,
      case_id: row.case_id,
      plan_version: row.plan_version,
      from_status: row.from_status as PlanStatus,
      to_status: row.to_status as PlanStatus,
      from_label: PLAN_STATUS_LABELS[row.from_status as PlanStatus],
      to_label: PLAN_STATUS_LABELS[row.to_status as PlanStatus],
      trigger: row.trigger,
      trigger_label: PLAN_TRIGGER_LABELS[row.trigger as keyof typeof PLAN_TRIGGER_LABELS] ?? row.trigger,
      role: row.role,
      actor: row.actor,
      occurred_at: row.occurred_at,
      receipt_code: row.receipt_code,
      receipt_status: row.receipt_status,
      receipt_error_code: row.receipt_error_code,
      idempotency_key: row.idempotency_key,
      confirmed_by: row.confirmed_by,
      confirmed_at: row.confirmed_at,
      attempt: row.attempt,
      note: row.note,
    }));
  }

  /** 历史行数（供「非法迁移后历史一行都没多」的断言核对）。 */
  countHistory(caseId?: string): number {
    const row =
      caseId === undefined
        ? (this.db.prepare('SELECT COUNT(*) AS total FROM plan_state_history').get() as
            | { total: number }
            | undefined)
        : (this.db
            .prepare('SELECT COUNT(*) AS total FROM plan_state_history WHERE case_id = ?')
            .get(caseId) as { total: number } | undefined);
    return row?.total ?? 0;
  }

  /** 方案版本总数（方案板渲染用）。 */
  countPlans(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS total FROM plan_states').get() as
      | { total: number }
      | undefined;
    return row?.total ?? 0;
  }
}
