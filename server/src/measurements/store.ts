/**
 * 测量记录 store：增删改查 + 增删改事件生命周期（本轮核心差异化模块 M3 第三段）。
 *
 * 源产品主路径位置：`github_ref/viewers/platform/core/src/services/index.ts`
 * 第 1 行 `import MeasurementService from './MeasurementService'`、第 28 行导出——
 * 测量服务是源产品服务注册表的一等公民；其行为口径为
 * `EVENTS.MEASUREMENT_ADDED` / `MEASUREMENT_UPDATED` / `MEASUREMENT_REMOVED`
 * 与 `JUMP_TO_MEASUREMENT`（源仓库 `platform/core/src/services/MeasurementService/MeasurementService.ts`
 * 的落点；本轮 github_ref 摘录集含该服务的注册表入口，未含其实现文件本身，
 * 字段与事件口径已逐字落进 `measurements/schema.ts` 的 `MEASUREMENT_SCHEMA_KEYS`，
 * 见 spec.md §11「开源对照」与 §12「参考地基」）。
 *
 * 本模块把源产品的**事件驱动**语义搬进服务端存储层，并补上源产品没有的件事：
 *
 * 1. **条目与事件同事务**：界面已经显示新值、库里却是旧值，是这条链最容易出的事故。
 *    本模块把「写条目」与「写事件」放进同一个 SQLite 事务——任一侧失败整体回滚，
 *    不会出现「改了没留痕」或「留痕没改」半拉子状态。
 * 2. **revision 递增且旧版可回查**：改一次要能说清「改之前长么」。
 *    `measurement_revisions` 保存每一版的完整快照，`measurements` 只存当前版。
 * 3. **软删除**：REMOVED 事件把记录标为失效但**不物理删除**——
 *    质控与内审调阅时查得到「谁在什么时候撤掉了哪一条」，
 *    而不是查无实据（对应 spec.md §审计留痕）。
 * 4. **跳转查询**（对齐 `JUMP_TO_MEASUREMENT`）：给定 measurement_id 就能拿回
 *    序列 UID、实例 UID 与层号，视口据此定位到该测量所在的那一层。
 *
 * 存储实现：Node 内置 `node:sqlite`（Node ≥22.5 提供，≥24 起转正），
 * 单文件数据库，不引入外部依赖；库路径从环境变量 `PREOP_DB_PATH` 读，缺省 `:memory:`。
 *
 * 表职责（与 T42 的通用 `events` 表不冲突）：
 * - `measurements`：测量条目当前版（`measurement_id` 唯一键）。
 * - `measurement_revisions`：每一版的完整快照（可回查历史版本）。
 * - `measurement_events`：ADDED / UPDATED / REMOVED 三类事件流（只追加）。
 */

import { DatabaseSync } from 'node:sqlite';

import { resolveDatabasePath } from '../store/db.ts';
import { ensureSchema } from '../store/migrate.ts';
import type { MeasurementRecord, Point, ToolName } from '../domain/types.ts';
import { determineEvidenceGranularity } from './granularity.ts';
import { createMeasurementRecord, validateMeasurementRecord } from './schema.ts';

/**
 * 测量事件类型（对齐源产品 `EVENTS.MEASUREMENT_ADDED / UPDATED / REMOVED`）。
 * 取值用 ADDED / UPDATED / REMOVED 三个词，键名保留源产品的语义写法。
 */
export const MEASUREMENT_EVENTS = {
  MEASUREMENT_ADDED: 'ADDED',
  MEASUREMENT_UPDATED: 'UPDATED',
  MEASUREMENT_REMOVED: 'REMOVED',
} as const;

export type MeasurementEventType = (typeof MEASUREMENT_EVENTS)[keyof typeof MEASUREMENT_EVENTS];

/** 事件类型取值清单（写入前的白名单校验）。 */
export const MEASUREMENT_EVENT_TYPES: MeasurementEventType[] = [
  MEASUREMENT_EVENTS.MEASUREMENT_ADDED,
  MEASUREMENT_EVENTS.MEASUREMENT_UPDATED,
  MEASUREMENT_EVENTS.MEASUREMENT_REMOVED,
];

/** 条目状态：active = 生效中；removed = 已撤销（软删除，记录仍在库）。 */
export type MeasurementStatus = 'active' | 'removed';

/** 落库的测量条目：15 字段口径的测量记录 + 台次归属 + 生效状态。 */
export interface StoredMeasurement {
  measurement_id: string;
  case_id: string;
  record: MeasurementRecord;
  status: MeasurementStatus;
  updated_at: string;
  removed_at: string | null;
  removed_by: string | null;
  removed_reason: string | null;
}

/** 事件流条目（只追加，不可改）。 */
export interface MeasurementEvent {
  event_id: number;
  measurement_id: string;
  case_id: string;
  event_type: MeasurementEventType;
  revision: number;
  actor: string;
  occurred_at: string;
  /** 该事件发生时的测量记录快照（JSON）。 */
  payload: MeasurementRecord;
}

/** 历史版本快照。 */
export interface MeasurementRevision {
  measurement_id: string;
  revision: number;
  actor: string;
  changed_at: string;
  payload: MeasurementRecord;
}

/**
 * 跳转目标（对齐源产品 `JUMP_TO_MEASUREMENT` 语义）。
 * 界面拿这四个值把视口定位到该测量所在层；缺层号时定位精度降级到序列级。
 */
export interface MeasurementJumpTarget {
  measurement_id: string;
  study_instance_uid: string | null;
  series_instance_uid: string | null;
  sop_instance_uid: string | null;
  frame_number: number | null;
  /** 证据粒度：instance = 带层号；series = 仅到序列；unbound = 未绑定。 */
  granularity: 'instance' | 'series' | 'unbound';
  /** 该测量是否仍生效（已撤销的不可定位）。 */
  active: boolean;
  /** 面向用户的定位说明。 */
  note: string;
}

/** store 抛出的可读错误（带错误码，不给笼统的「操作失败」）。 */
export class MeasurementStoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MeasurementStoreError';
    this.code = code;
  }
}

export interface MeasurementStoreOptions {
  /** 数据库文件路径；缺省取环境变量 `PREOP_DB_PATH`，再缺省为内存库。 */
  path?: string;
  /** 时钟注入（测试用，保证事件时间可复现）。 */
  now?: () => string;
}

export interface AddMeasurementInput {
  case_id: string;
  record: MeasurementRecord;
  /** 操作人（工号）；缺省取记录人。 */
  actor?: string;
}

export interface UpdateMeasurementPatch {
  tool_name?: ToolName;
  points?: Point[];
  unit?: string;
  param_name?: string;
  study_instance_uid?: string;
  reference_series_uid?: string;
  sop_instance_uid?: string;
  frame_number?: number;
  display_set_instance_uid?: string;
}

/**
 * 库路径解析：环境变量优先，其次内存库。
 *
 * 真源在 `store/db.ts`（测量 store 与台次状态 store 共用一个库文件），
 * 这里保留导出是为了不改动既有调用方。
 */
export { resolveDatabasePath };

/**
 * 事件与条目的写库顺序由本常量固定，测试按此顺序断言「事务失败时两者都不落」。
 */
export const WRITE_ORDER = {
  entry: 'measurement',
  revision: 'measurement_revision',
  event: 'measurement_event',
} as const;

interface MeasurementRow {
  measurement_id: string;
  case_id: string;
  tool_name: string;
  points_json: string;
  unit: string;
  param_name: string | null;
  length: number | null;
  shortest_diameter: number | null;
  longest_diameter: number | null;
  study_instance_uid: string | null;
  reference_series_uid: string | null;
  sop_instance_uid: string | null;
  frame_number: number | null;
  display_set_instance_uid: string | null;
  created_by: string;
  created_at: string;
  revision: number;
  status: string;
  updated_at: string;
  removed_at: string | null;
  removed_by: string | null;
  removed_reason: string | null;
}

function nullable(value: number | undefined): number | null {
  return value === undefined || value === null || !Number.isFinite(value) ? null : value;
}

function rowToRecord(row: MeasurementRow): MeasurementRecord {
  const record: MeasurementRecord = {
    measurement_id: row.measurement_id,
    tool_name: row.tool_name as ToolName,
    points: JSON.parse(row.points_json) as Point[],
    unit: row.unit,
    created_by: row.created_by,
    created_at: row.created_at,
    revision: row.revision,
  };
  if (row.param_name !== null) record.param_name = row.param_name;
  if (row.length !== null) record.length = row.length;
  if (row.shortest_diameter !== null) record.shortest_diameter = row.shortest_diameter;
  if (row.longest_diameter !== null) record.longest_diameter = row.longest_diameter;
  if (row.study_instance_uid !== null) record.study_instance_uid = row.study_instance_uid;
  if (row.reference_series_uid !== null) record.reference_series_uid = row.reference_series_uid;
  if (row.sop_instance_uid !== null) record.sop_instance_uid = row.sop_instance_uid;
  if (row.frame_number !== null) record.frame_number = row.frame_number;
  if (row.display_set_instance_uid !== null) {
    record.display_set_instance_uid = row.display_set_instance_uid;
  }
  return record;
}

function rowToStored(row: MeasurementRow): StoredMeasurement {
  return {
    measurement_id: row.measurement_id,
    case_id: row.case_id,
    record: rowToRecord(row),
    status: row.status as MeasurementStatus,
    updated_at: row.updated_at,
    removed_at: row.removed_at,
    removed_by: row.removed_by,
    removed_reason: row.removed_reason,
  };
}

/**
 * 测量记录 store。
 *
 * 生命周期：`addMeasurement` → `updateMeasurement`（revision 递增）→ `removeMeasurement`（软删除）。
 * 三类写操作各自把「条目 + 版本快照 + 事件」放进同一个事务。
 */
export class MeasurementStore {
  private readonly db: DatabaseSync;
  private readonly now: () => string;

  constructor(options: MeasurementStoreOptions = {}) {
    const path = resolveDatabasePath(options.path);
    this.now = options.now ?? (() => new Date().toISOString());
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    // 建表交给版本化迁移（DDL 唯一真源在 store/schema.ts）。
    ensureSchema(this.db);
  }

  /** 关闭底层连接（测试收尾与进程退出用）。 */
  close(): void {
    this.db.close();
  }

  /**
   * 事务包装：任一语句抛错则整体回滚。
   * 写入顺序固定为「条目 → 版本快照 → 事件」，供测试断言原子性。
   */
  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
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
   * 把 SQLite 的约束错误翻译成带错误码的可读错误。
   * 事件表的 actor 约束（操作人不得为空）就是本模块用来证明
   * 「事务失败时条目与事件都不落」的那条真实失败路径。
   */
  private rethrow(error: unknown, context: string): never {
    if (error instanceof MeasurementStoreError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    // SQLite 约束错误码：1555 = UNIQUE 约束，275 = CHECK 约束。
    const errcode = (error as { errcode?: number; errstr?: string } | null)?.errcode;
    const isCheck = errcode === 275 || /CHECK constraint failed/i.test(message);
    const isUnique = errcode === 1555 || /UNIQUE constraint failed/i.test(message);

    if (isCheck && /actor/i.test(message)) {
      throw new MeasurementStoreError(
        'MEASUREMENT_ACTOR_MISSING',
        `操作人（工号）不得为空，本次${context}未落库（条目与事件已整体回滚）`,
      );
    }
    if (isUnique && /measurement_id/i.test(message)) {
      throw new MeasurementStoreError(
        'MEASUREMENT_DUPLICATE',
        `测量标识已存在（measurement_id 唯一），本次${context}未落库`,
      );
    }
    throw error;
  }

  private insertRow(record: MeasurementRecord, caseId: string, status: MeasurementStatus, at: string): void {
    this.db
      .prepare(
        `INSERT INTO measurements (
           measurement_id, case_id, tool_name, points_json, unit, param_name,
           length, shortest_diameter, longest_diameter,
           study_instance_uid, reference_series_uid, sop_instance_uid, frame_number,
           display_set_instance_uid, created_by, created_at, revision, status, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.measurement_id,
        caseId,
        record.tool_name,
        JSON.stringify(record.points),
        record.unit,
        record.param_name ?? null,
        nullable(record.length),
        nullable(record.shortest_diameter),
        nullable(record.longest_diameter),
        record.study_instance_uid ?? null,
        record.reference_series_uid ?? null,
        record.sop_instance_uid ?? null,
        record.frame_number ?? null,
        record.display_set_instance_uid ?? null,
        record.created_by,
        record.created_at,
        record.revision,
        status,
        at,
      );
  }

  private updateRow(record: MeasurementRecord, at: string): void {
    this.db
      .prepare(
        `UPDATE measurements SET
           tool_name = ?, points_json = ?, unit = ?, param_name = ?,
           length = ?, shortest_diameter = ?, longest_diameter = ?,
           study_instance_uid = ?, reference_series_uid = ?, sop_instance_uid = ?, frame_number = ?,
           display_set_instance_uid = ?, revision = ?, updated_at = ?
         WHERE measurement_id = ?`,
      )
      .run(
        record.tool_name,
        JSON.stringify(record.points),
        record.unit,
        record.param_name ?? null,
        nullable(record.length),
        nullable(record.shortest_diameter),
        nullable(record.longest_diameter),
        record.study_instance_uid ?? null,
        record.reference_series_uid ?? null,
        record.sop_instance_uid ?? null,
        record.frame_number ?? null,
        record.display_set_instance_uid ?? null,
        record.revision,
        at,
        record.measurement_id,
      );
  }

  private insertRevision(record: MeasurementRecord, actor: string, at: string): void {
    this.db
      .prepare(
        `INSERT INTO measurement_revisions (measurement_id, revision, payload_json, actor, changed_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(record.measurement_id, record.revision, JSON.stringify(record), actor, at);
  }

  private insertEvent(
    record: MeasurementRecord,
    caseId: string,
    eventType: MeasurementEventType,
    actor: string,
    at: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO measurement_events
           (measurement_id, case_id, event_type, revision, actor, occurred_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.measurement_id,
        caseId,
        eventType,
        record.revision,
        actor,
        at,
        JSON.stringify(record),
      );
  }

  /**
   * 新增一条测量：写条目 + 写版本快照 + 写 ADDED 事件，三者同事务。
   *
   * 失败口径：
   * - measurement_id 重复 → MEASUREMENT_DUPLICATE（数据库唯一键兜底）；
   * - 记录字段不合法 → MEASUREMENT_INVALID（附具体字段原因）；
   * - 操作人为空 → MEASUREMENT_ACTOR_MISSING，**条目与事件都不落**。
   */
  addMeasurement(input: AddMeasurementInput): StoredMeasurement {
    const validation = validateMeasurementRecord(input.record);
    if (!validation.ok) {
      throw new MeasurementStoreError(
        'MEASUREMENT_INVALID',
        `测量记录不合法：${validation.issues.map((i) => `${i.field}（${i.message}）`).join('；')}`,
      );
    }
    if (!input.case_id || String(input.case_id).trim() === '') {
      throw new MeasurementStoreError('CASE_ID_MISSING', '缺台次标识（case_id），测量条目必须挂在台次下');
    }

    const actor = (input.actor ?? input.record.created_by ?? '').trim();
    const at = this.now();
    const record: MeasurementRecord = { ...input.record, revision: input.record.revision ?? 1 };

    try {
      return this.transaction(() => {
        this.insertRow(record, input.case_id, 'active', at);
        this.insertRevision(record, actor, at);
        this.insertEvent(record, input.case_id, MEASUREMENT_EVENTS.MEASUREMENT_ADDED, actor, at);
        return {
          measurement_id: record.measurement_id,
          case_id: input.case_id,
          record,
          status: 'active' as MeasurementStatus,
          updated_at: at,
          removed_at: null,
          removed_by: null,
          removed_reason: null,
        };
      });
    } catch (error) {
      this.rethrow(error, '新增测量');
    }
  }

  /**
   * 批量新增测量：**一个台次的全量测量一次事务落库**。
   *
   * 为什么要这条路径：逐条写入每条一次事务（每条一次提交），
   * 一个台次几十条到上百条时提交次数本身就是主要开销；
   * 批量路径把「条目 + 版本快照 + 事件」整批放进同一个事务，
   * 提交次数从 N 次降到 1 次，写入耗时随条目量近似线性而不是被提交开销放大。
   *
   * 失败口径与逐条写入一致，且更严格：
   * - **先全量校验再落库**：任一条不合法 → 整批拒收（一条都不落），
   *   错误信息带「第 N 条」定位，绝不出现「前 300 条落了、第 301 条失败」的半拉子库；
   * - 事务内任一 SQL 失败 → 整批回滚，条目 / 版本快照 / 事件三者都不落；
   * - 操作人为空 → MEASUREMENT_ACTOR_MISSING（事件表 actor 约束兜底）。
   */
  addMeasurementsBulk(inputs: AddMeasurementInput[]): StoredMeasurement[] {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      return [];
    }

    // 先全量校验：整批拒收优先于「写一半再报错」。
    const prepared = inputs.map((input, index) => {
      const validation = validateMeasurementRecord(input.record);
      if (!validation.ok) {
        throw new MeasurementStoreError(
          'MEASUREMENT_INVALID',
          `第 ${index + 1} 条测量记录不合法：${validation.issues.map((i) => `${i.field}（${i.message}）`).join('；')}；本批 ${inputs.length} 条整批拒收，一条都未落库`,
        );
      }
      if (!input.case_id || String(input.case_id).trim() === '') {
        throw new MeasurementStoreError(
          'CASE_ID_MISSING',
          `第 ${index + 1} 条测量缺台次标识（case_id），本批 ${inputs.length} 条整批拒收，一条都未落库`,
        );
      }
      const actor = (input.actor ?? input.record.created_by ?? '').trim();
      if (actor === '') {
        throw new MeasurementStoreError(
          'MEASUREMENT_ACTOR_MISSING',
          `第 ${index + 1} 条测量缺操作人（工号），本批 ${inputs.length} 条整批拒收，一条都未落库`,
        );
      }
      return {
        case_id: input.case_id,
        record: { ...input.record, revision: input.record.revision ?? 1 },
        actor,
      };
    });

    const at = this.now();
    try {
      return this.transaction(() => {
        const out: StoredMeasurement[] = [];
        for (const item of prepared) {
          const record = item.record;
          this.insertRow(record, item.case_id, 'active', at);
          this.insertRevision(record, item.actor, at);
          this.insertEvent(record, item.case_id, MEASUREMENT_EVENTS.MEASUREMENT_ADDED, item.actor, at);
          out.push({
            measurement_id: record.measurement_id,
            case_id: item.case_id,
            record,
            status: 'active' as MeasurementStatus,
            updated_at: at,
            removed_at: null,
            removed_by: null,
            removed_reason: null,
          });
        }
        return out;
      });
    } catch (error) {
      this.rethrow(error, '批量新增测量');
    }
  }

  /**
   * 修改一条测量：revision 递增，旧版快照入库，写 UPDATED 事件，同事务。
   *
   * 几何测值随点位重算——存下来的 length 永远和 points 一致，
   * 不会出现「点改了、数没改」这种 Excel 里最常见的错。
   * 单位口径变化时按 mm↔cm 显式换算并把换算说明写进 revision_note。
   */
  updateMeasurement(
    measurementId: string,
    patch: UpdateMeasurementPatch,
    actor: string,
  ): StoredMeasurement {
    const current = this.getStored(measurementId);
    if (current.status === 'removed') {
      throw new MeasurementStoreError(
        'MEASUREMENT_REMOVED',
        `测量 ${measurementId} 已撤销（软删除），不能修改；请先在方案中重新添加`,
      );
    }

    const merged: UpdateMeasurementPatch = {
      tool_name: patch.tool_name ?? current.record.tool_name,
      points: patch.points ?? current.record.points,
      unit: patch.unit ?? current.record.unit,
      param_name: patch.param_name ?? current.record.param_name,
      study_instance_uid: patch.study_instance_uid ?? current.record.study_instance_uid,
      reference_series_uid: patch.reference_series_uid ?? current.record.reference_series_uid,
      sop_instance_uid: patch.sop_instance_uid ?? current.record.sop_instance_uid,
      frame_number: patch.frame_number ?? current.record.frame_number,
      display_set_instance_uid:
        patch.display_set_instance_uid ?? current.record.display_set_instance_uid,
    };

    const rebuilt = createMeasurementRecord({
      measurement_id: current.measurement_id,
      tool_name: merged.tool_name as ToolName,
      points: merged.points as Point[],
      unit: merged.unit as string,
      param_name: merged.param_name,
      study_instance_uid: merged.study_instance_uid,
      reference_series_uid: merged.reference_series_uid,
      sop_instance_uid: merged.sop_instance_uid,
      frame_number: merged.frame_number,
      display_set_instance_uid: merged.display_set_instance_uid,
      created_by: current.record.created_by,
      created_at: current.record.created_at,
      revision: current.record.revision + 1,
    });

    const validation = validateMeasurementRecord(rebuilt);
    if (!validation.ok) {
      throw new MeasurementStoreError(
        'MEASUREMENT_INVALID',
        `修改后的测量记录不合法：${validation.issues.map((i) => `${i.field}（${i.message}）`).join('；')}`,
      );
    }

    let next: MeasurementRecord = rebuilt;
    const fromUnit = current.record.unit;
    const toUnit = rebuilt.unit;
    if (fromUnit !== toUnit) {
      // 单位口径变化：显式换算并留痕（coercion_path=revision，见 schema.ts 口径）。
      const coerced = coerceForRevision(current.record, next);
      next = coerced;
    } else if (rebuilt.revision_note === undefined && current.record.revision_note !== undefined) {
      next = { ...next, revision_note: current.record.revision_note };
    }

    const at = this.now();
    const trimmedActor = (actor ?? '').trim();

    try {
      return this.transaction(() => {
        this.updateRow(next, at);
        this.insertRevision(next, trimmedActor, at);
        this.insertEvent(next, current.case_id, MEASUREMENT_EVENTS.MEASUREMENT_UPDATED, trimmedActor, at);
        return {
          ...current,
          record: next,
          updated_at: at,
        };
      });
    } catch (error) {
      this.rethrow(error, '修改测量');
    }
  }

  /**
   * 撤销一条测量（软删除）：状态标为 removed，**记录仍在库**，
   * REMOVED 事件留痕，谁在什么时候撤掉了哪一版可回查。
   */
  removeMeasurement(measurementId: string, actor: string, reason?: string): StoredMeasurement {
    const current = this.getStored(measurementId);
    if (current.status === 'removed') {
      throw new MeasurementStoreError(
        'MEASUREMENT_ALREADY_REMOVED',
        `测量 ${measurementId} 已经是撤销状态（软删除），不重复记事件`,
      );
    }

    const at = this.now();
    const trimmedActor = (actor ?? '').trim();
    const next: MeasurementRecord = { ...current.record, revision: current.record.revision + 1 };

    try {
      return this.transaction(() => {
        this.updateRow(next, at);
        this.db
          .prepare(
            `UPDATE measurements SET status = 'removed', removed_at = ?, removed_by = ?, removed_reason = ?
             WHERE measurement_id = ?`,
          )
          .run(at, trimmedActor || null, reason ?? null, measurementId);
        this.insertRevision(next, trimmedActor, at);
        this.insertEvent(next, current.case_id, MEASUREMENT_EVENTS.MEASUREMENT_REMOVED, trimmedActor, at);
        return {
          ...current,
          record: next,
          status: 'removed' as MeasurementStatus,
          updated_at: at,
          removed_at: at,
          removed_by: trimmedActor || null,
          removed_reason: reason ?? null,
        };
      });
    } catch (error) {
      this.rethrow(error, '撤销测量');
    }
  }

  /** 读一条测量（含已撤销的）。 */
  getStored(measurementId: string): StoredMeasurement {
    const row = this.db
      .prepare('SELECT * FROM measurements WHERE measurement_id = ?')
      .get(measurementId) as MeasurementRow | undefined;
    if (!row) {
      throw new MeasurementStoreError(
        'MEASUREMENT_NOT_FOUND',
        `找不到测量 ${measurementId}（可能是测量标识写错，或该测量尚未落库）`,
      );
    }
    return rowToStored(row);
  }

  /** 读一条测量是否存在（不抛错）。 */
  has(measurementId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS present FROM measurements WHERE measurement_id = ?')
      .get(measurementId) as { present: number } | undefined;
    return row !== undefined;
  }

  /**
   * 列出台次下的测量条目。
   * 默认只列生效条目；`includeRemoved` 为真时把已撤销的一并列出（审计场景用）。
   */
  listMeasurements(caseId: string, options: { includeRemoved?: boolean } = {}): StoredMeasurement[] {
    const includeRemoved = options.includeRemoved ?? false;
    const rows = (
      includeRemoved
        ? this.db
            .prepare('SELECT * FROM measurements WHERE case_id = ? ORDER BY created_at, measurement_id')
            .all(caseId)
        : this.db
            .prepare(
              `SELECT * FROM measurements WHERE case_id = ? AND status = 'active'
               ORDER BY created_at, measurement_id`,
            )
            .all(caseId)
    ) as MeasurementRow[];
    return rows.map(rowToStored);
  }

  /**
   * 按序列 UID 列出测量条目（走 `idx_measurements_series` 索引）。
   *
   * 方案面板、CSV 导出、审计调阅三处都要按序列收窄；
   * 没有索引时这条查询退化为全表扫描，条目量涨上去就线性变慢
   * （M3-g 压测把「按序列筛不是全表扫描」做成可核对的断言：
   * 查询计划里必须出现 USING INDEX，且 500 → 5000 行的耗时增长比 ≤ 4×）。
   *
   * 空白序列 UID 返回空结果——不匹配到「没绑定序列」这类残缺条目上。
   */
  listBySeries(seriesUid: string): StoredMeasurement[] {
    const uid = typeof seriesUid === 'string' ? seriesUid.trim() : '';
    if (uid === '') {
      return [];
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM measurements WHERE reference_series_uid = ?
         ORDER BY created_at, measurement_id`,
      )
      .all(uid) as MeasurementRow[];
    return rows.map(rowToStored);
  }

  /**
   * 库里测量条目的总行数（含已撤销）。
   *
   * 供「批量写入失败 → 一条都不落」的断言核对：
   * 拒收后这个数必须仍是 0，否则就是「报错了但库里有残留」。
   */
  countAll(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS total FROM measurements').get() as
      | { total: number }
      | undefined;
    return row?.total ?? 0;
  }

  /**
   * 按序列查询的执行计划（`EXPLAIN QUERY PLAN` 明细）。
   *
   * 供 M3-g 压测断言「按序列收窄走索引、不是全表扫描」：
   * 计划里出现 `USING INDEX idx_measurements_series` 才算过；
   * 出现 `SCAN measurements` 说明索引没被用上，条目量一涨就线性变慢。
   */
  explainSeriesQuery(seriesUid: string): string[] {
    const uid = typeof seriesUid === 'string' ? seriesUid.trim() : '';
    const rows = this.db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM measurements WHERE reference_series_uid = ?
         ORDER BY created_at, measurement_id`,
      )
      .all(uid) as Array<{ detail: string }>;
    return rows.map((row) => row.detail);
  }

  /** 列出台次下的全部事件（含已撤销测量的事件），按发生顺序。 */
  listEvents(filter: { case_id?: string; measurement_id?: string } = {}): MeasurementEvent[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.case_id !== undefined) {
      clauses.push('case_id = ?');
      params.push(filter.case_id);
    }
    if (filter.measurement_id !== undefined) {
      clauses.push('measurement_id = ?');
      params.push(filter.measurement_id);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM measurement_events${where} ORDER BY event_id`)
      .all(...params) as Array<{
      event_id: number;
      measurement_id: string;
      case_id: string;
      event_type: string;
      revision: number;
      actor: string;
      occurred_at: string;
      payload_json: string;
    }>;
    return rows.map((row) => ({
      event_id: row.event_id,
      measurement_id: row.measurement_id,
      case_id: row.case_id,
      event_type: row.event_type as MeasurementEventType,
      revision: row.revision,
      actor: row.actor,
      occurred_at: row.occurred_at,
      payload: JSON.parse(row.payload_json) as MeasurementRecord,
    }));
  }

  /** 历史版本快照（新版在前）。 */
  listRevisions(measurementId: string): MeasurementRevision[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM measurement_revisions WHERE measurement_id = ? ORDER BY revision DESC`,
      )
      .all(measurementId) as Array<{
      measurement_id: string;
      revision: number;
      payload_json: string;
      actor: string;
      changed_at: string;
    }>;
    return rows.map((row) => ({
      measurement_id: row.measurement_id,
      revision: row.revision,
      actor: row.actor,
      changed_at: row.changed_at,
      payload: JSON.parse(row.payload_json) as MeasurementRecord,
    }));
  }

  /** 取上一版（可回查「改之前长什么样」）。 */
  getPreviousRevision(measurementId: string): MeasurementRevision | null {
    const current = this.getStored(measurementId);
    const row = this.db
      .prepare(
        `SELECT * FROM measurement_revisions
         WHERE measurement_id = ? AND revision < ? ORDER BY revision DESC LIMIT 1`,
      )
      .get(measurementId, current.record.revision) as
      | { measurement_id: string; revision: number; payload_json: string; actor: string; changed_at: string }
      | undefined;
    if (!row) {
      return null;
    }
    return {
      measurement_id: row.measurement_id,
      revision: row.revision,
      actor: row.actor,
      changed_at: row.changed_at,
      payload: JSON.parse(row.payload_json) as MeasurementRecord,
    };
  }

  /**
   * 跳转查询（对齐源产品 `JUMP_TO_MEASUREMENT` 语义）：
   * 给定 measurement_id，返回视口定位所需的序列 UID、实例 UID 与层号。
   *
   * 定位精度按证据粒度分三档：
   * - instance：实例 UID 与层号俱全，视口可直接跳到那一层；
   * - series：只有序列 UID，定位到序列（具体哪一层取决于采集时的层号是否缺失）；
   * - unbound：未绑定序列，不可定位。
   *
   * 粒度取值来自 `measurements/granularity.ts`（唯一真源）；
   * 本方法只额外加一条「能不能定位」的约束：
   * 序列与实例都没有的记录，即使带层号也不给「可定位」的结论。
   */
  jumpToMeasurement(measurementId: string): MeasurementJumpTarget {
    const stored = this.getStored(measurementId);
    const record = stored.record;
    const series = record.reference_series_uid ?? null;
    const sop = record.sop_instance_uid ?? null;
    const frame = record.frame_number ?? null;

    const evidence = determineEvidenceGranularity({
      frame_number: frame,
      reference_series_uid: series,
      sop_instance_uid: sop,
    });
    const locatable = series !== null || evidence.granularity === 'instance';

    let granularity: MeasurementJumpTarget['granularity'] = locatable
      ? evidence.granularity
      : 'unbound';
    let note = '该测量未绑定序列，无法在影像上定位';
    if (granularity === 'instance') {
      note = `可定位到序列 ${series ?? '（未记录）'} 的第 ${frame} 层`;
    } else if (granularity === 'series') {
      note = `该测量缺层号，只能定位到序列 ${series}（定位精度降为序列级）`;
    }

    return {
      measurement_id: stored.measurement_id,
      study_instance_uid: record.study_instance_uid ?? null,
      series_instance_uid: series,
      sop_instance_uid: sop,
      frame_number: frame,
      granularity,
      active: stored.status === 'active',
      note: stored.status === 'removed' ? `该测量已撤销：${note}` : note,
    };
  }
}

/**
 * 单位口径变化时的显式换算。
 *
 * 规则与 `schema.ts` 的 `coerceUnitBetweenRevisions` 一致：换算只允许发生在
 * **同一测量的相邻版本之间**，换算来源与去向写进 `unit_coercion` 与 `revision_note`。
 * 这里不引入新的换算语义，只把该口径接到 store 的写路径上。
 */
function coerceForRevision(previous: MeasurementRecord, next: MeasurementRecord): MeasurementRecord {
  const fromUnit = previous.unit;
  const toUnit = next.unit;
  const factors: Record<string, number> = { 'mm→cm': 0.1, 'cm→mm': 10 };
  const factor = factors[`${fromUnit}→${toUnit}`];
  if (factor === undefined) {
    throw new MeasurementStoreError(
      'MEASUREMENT_UNIT_UNSUPPORTED',
      `单位口径只能 mm 与 cm 之间调整：${fromUnit} → ${toUnit}`,
    );
  }
  const converted: MeasurementRecord = { ...next };
  for (const field of ['length', 'shortest_diameter', 'longest_diameter'] as const) {
    const value = converted[field];
    if (value !== undefined && value !== null && Number.isFinite(value)) {
      converted[field] = Math.round(value * factor * 100) / 100;
    }
  }
  const note =
    `单位口径由 ${fromUnit} 改为 ${toUnit}（按 ${factor} 换算后落盘，` +
    `points 仍为毫米物理坐标，coercion_path=revision）`;
  return {
    ...converted,
    unit_coercion: {
      coercion_path: 'revision',
      from_unit: fromUnit,
      to_unit: toUnit,
      from_value: previous.length ?? null,
      to_value: converted.length ?? null,
      from_revision: previous.revision,
      to_revision: next.revision,
      note,
    },
    revision_note: note,
  };
}
