/**
 * 审计 store 的断言。
 *
 * 这一组测试盯三件事：
 * 1. **一个动作一行**：术者确认一次恰好留一行审计，不多不少；
 * 2. **三个维度查得到**：按台次、按动作类别、按操作人；
 * 3. **只追加**：审计表连裸 SQL 的 UPDATE / DELETE 都改不动。
 *
 * 另外盯两条「不留只有一半有审计的动作」的硬约束：
 * - 状态机每次推进都留一行审计，非法推进一行都不留；
 * - 审计写不进去时，状态推进整体回滚（状态、状态历史、审计三者同生共死）。
 *
 * 为什么用临时文件而不是内存库：`:memory:` **每个连接一份库**，
 * 状态 store 与审计 store 各开一个连接就对不上——审计行写进了 A 库，
 * 审计 store 却去 B 库查，读出来永远是 0 行。真实的院内部署本来就是
 * 一个库文件，这里照着来。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AuditError, AuditStore } from './audit.ts';
import { CaseStateStore } from './caseStates.ts';
import { PlanStateStore } from './planStates.ts';
import { CASE_ACTOR_ROLES, CASE_TRANSITION_TRIGGERS } from '../domain/caseState.ts';
import { PLAN_ACTOR_ROLES, PLAN_TRANSITION_TRIGGERS } from '../domain/planState.ts';
import { buildSeriesRef, collectBasisRefs, collectSeriesRefs } from '../domain/audit.ts';
import type { PlanEntry } from '../domain/types.ts';

const CASE_ID = 'TK20261124001';
const AT = '2026-11-24T09:00:00+08:00';

/** 断言抛出的错误带指定错误码（错误码在 `error.code` 上，不在 message 里）。 */
function hasCode(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean =>
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === code;
}

function fixedClock(): () => string {
  let tick = 0;
  return () => {
    tick += 1;
    return `2026-11-24T09:${String(tick).padStart(2, '0')}:00+08:00`;
  };
}

/** 一组共用同一个库文件的 store（状态机写的审计行，审计 store 要读得到）。 */
interface StoreBundle {
  dir: string;
  dbPath: string;
  planState: PlanStateStore;
  caseState: CaseStateStore;
  audit: AuditStore;
  close(): void;
}

function openStores(): StoreBundle {
  const dir = mkdtempSync(join(tmpdir(), 'preop-audit-'));
  const dbPath = join(dir, 'audit.db');
  const planState = new PlanStateStore({ path: dbPath, now: fixedClock() });
  const caseState = new CaseStateStore({ path: dbPath, now: fixedClock() });
  const audit = new AuditStore({ path: dbPath, now: fixedClock() });
  return {
    dir,
    dbPath,
    planState,
    caseState,
    audit,
    close(): void {
      planState.close();
      caseState.close();
      audit.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 一条最小方案条目（带序列引用与依据指针）。 */
function sampleEntry(overrides: Partial<PlanEntry> = {}): PlanEntry {
  return {
    param_name: '病灶长径',
    value: 88,
    unit: 'mm',
    tool_name: 'length',
    study_instance_uid: '1.2.840.1',
    series_instance_uid: '1.2.840.2',
    sop_instance_uid: '1.2.840.3',
    frame_number: 12,
    granularity: 'instance',
    note: '',
    measurement_id: 'M001',
    revision: 1,
    geometry: { length: 88 },
    basis_refs: [
      {
        rule_id: 'R1',
        title: '方案条目必须绑定到具体影像序列或实例',
        operator: '引用三元组必填其一',
        decidability: '可判定',
        empirical: false,
        verdict: 'satisfied',
        detail: '已绑定到实例',
        basis: [
          {
            basis_file: 'domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html',
            basis_doc_number: '国卫医发〔2018〕8号',
            basis_clause: '十五、病历管理制度第 4 条',
            basis_text: '医疗机构应当保障病历资料安全，病历内容记录与修改信息可追溯。',
            pointer:
              'domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html · 国卫医发〔2018〕8号 · 十五、病历管理制度第 4 条',
          },
        ],
      },
    ],
    ...overrides,
  };
}

test('一次术者确认恰好产生一条审计：重复确认幂等回放，不新增行', () => {
  const stores = openStores();
  try {
    const { planState, audit } = stores;
    planState.ensurePlan(CASE_ID, 1);
    planState.advancePlanState(CASE_ID, 1, 'pending_confirm', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
      role: PLAN_ACTOR_ROLES.SURGEON,
      actor: 'D0017',
      case_id: CASE_ID,
      plan_version: 1,
      at: AT,
    });

    assert.equal(audit.count({ case_id: CASE_ID, action: 'confirmation' }), 0);

    const record = planState.confirmPlan(CASE_ID, 1, {
      confirmed_by: 'D0017',
      actor_role: 'surgeon',
      at: '2026-11-24T09:20:00+08:00',
    });
    assert.equal(record.action, 'confirmation');
    assert.equal(record.event, 'plan_confirmed');
    assert.equal(record.actor, 'D0017');
    assert.equal(record.plan_version, 1);
    assert.equal(audit.count({ case_id: CASE_ID, action: 'confirmation' }), 1);

    // 再确认一次（术者手抖点了两下）：**幂等**，回放首次那一行，不新增第二行。
    const replay = planState.confirmPlan(CASE_ID, 1, {
      confirmed_by: 'D0017',
      at: '2026-11-24T09:25:00+08:00',
    });
    assert.equal(replay.audit_id, record.audit_id);
    assert.equal(audit.count({ case_id: CASE_ID, action: 'confirmation' }), 1);
  } finally {
    stores.close();
  }
});

test('确认的前置条件：方案未登记 / 不在待确认 / 缺确认人，都不写审计行', () => {
  const stores = openStores();
  try {
    const { planState, audit } = stores;
    // 方案未登记。
    assert.throws(
      () => planState.confirmPlan(CASE_ID, 9, { confirmed_by: 'D0017' }),
      hasCode('PLAN_STATUS_UNKNOWN'),
    );
    // 缺确认人。
    planState.ensurePlan(CASE_ID, 1);
    assert.throws(
      () => planState.confirmPlan(CASE_ID, 1, { confirmed_by: '   ' }),
      hasCode('PLAN_ACTOR_MISSING'),
    );
    // 方案还在草稿：确认动作只在待确认状态下发生。
    assert.throws(
      () => planState.confirmPlan(CASE_ID, 1, { confirmed_by: 'D0017' }),
      hasCode('PLAN_INVALID_TRANSITION'),
    );
    assert.equal(audit.count({ case_id: CASE_ID, action: 'confirmation' }), 0);
  } finally {
    stores.close();
  }
});

test('审计查询三个维度：按台次、按动作类别、按操作人', () => {
  const stores = openStores();
  try {
    const { planState, caseState, audit } = stores;
    planState.ensurePlan(CASE_ID, 1);
    planState.advancePlanState(CASE_ID, 1, 'pending_confirm', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
      role: PLAN_ACTOR_ROLES.SURGEON,
      actor: 'D0017',
      case_id: CASE_ID,
      plan_version: 1,
      at: AT,
    });
    planState.confirmPlan(CASE_ID, 1, { confirmed_by: 'D0017', at: '2026-11-24T09:20:00+08:00' });
    planState.advancePlanState(CASE_ID, 1, 'written_back', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_SUCCEEDED,
      role: PLAN_ACTOR_ROLES.SYSTEM,
      actor: 'writeback-queue',
      case_id: CASE_ID,
      plan_version: 1,
      confirmed_by: 'D0017',
      receipt: {
        receipt_code: 'RC-20261124-0001',
        http_status: 200,
        received_at: '2026-11-24T09:35:00+08:00',
      },
      at: '2026-11-24T09:35:00+08:00',
    });
    caseState.ensureCase(CASE_ID);
    caseState.advanceCaseState(CASE_ID, 'in_progress', {
      trigger: CASE_TRANSITION_TRIGGERS.CASE_OPENED,
      role: CASE_ACTOR_ROLES.SURGEON,
      actor: 'D0017',
      at: AT,
    });
    audit.appendExport({
      case_id: 'TK20261124002',
      event: 'measurements_exported',
      actor: 'N0021',
      at: '2026-11-24T10:00:00+08:00',
    });

    // 维度一：按台次。
    const byCase = audit.listByCase(CASE_ID);
    assert.equal(byCase.length, 4);
    assert.equal(byCase.every((row) => row.case_id === CASE_ID), true);
    assert.equal(audit.listByCase('TK20261124002').length, 1);
    assert.equal(audit.listByCase('TK20261124999').length, 0);

    // 维度二：按动作类别。
    assert.equal(audit.listByAction('state_transition').length, 2);
    assert.equal(audit.listByAction('confirmation').length, 1);
    assert.equal(audit.listByAction('writeback').length, 1);
    assert.equal(audit.listByAction('export').length, 1);
    assert.equal(audit.listByAction('replay').length, 0);

    // 维度三：按操作人。
    assert.equal(audit.listByActor('D0017').length, 3);
    assert.equal(audit.listByActor('writeback-queue').length, 1);
    assert.equal(audit.listByActor('N0021').length, 1);
    assert.equal(audit.listByActor('不存在').length, 0);

    // 组合维度：动作 + 操作人。
    assert.equal(audit.list({ action: 'state_transition', actor: 'D0017' }).length, 2);
    assert.equal(audit.list({ action: 'writeback', actor: 'D0017' }).length, 0);
  } finally {
    stores.close();
  }
});

test('审计表不可更新也不可删除：裸 SQL 的 UPDATE / DELETE 都被触发器挡下', () => {
  const stores = openStores();
  try {
    const { audit, dbPath } = stores;
    audit.append({
      case_id: CASE_ID,
      plan_version: 1,
      action: 'confirmation',
      event: 'plan_confirmed',
      actor: 'D0017',
      created_at: AT,
    });

    const raw = new DatabaseSync(dbPath, { timeout: 5000 });
    try {
      assert.throws(
        () => raw.exec(`UPDATE audit_log SET actor = 'X' WHERE case_id = '${CASE_ID}'`),
        /AUDIT_LOG_IMMUTABLE/,
      );
      assert.throws(
        () => raw.exec(`DELETE FROM audit_log WHERE case_id = '${CASE_ID}'`),
        /AUDIT_LOG_IMMUTABLE/,
      );
      const row = raw.prepare('SELECT actor FROM audit_log WHERE case_id = ?').get(CASE_ID) as {
        actor: string;
      };
      assert.equal(row.actor, 'D0017');
    } finally {
      raw.close();
    }

    // store 本身也没有提供改写入口。
    assert.equal((audit as unknown as Record<string, unknown>).update, undefined);
    assert.equal((audit as unknown as Record<string, unknown>).delete, undefined);

    // 行数不变。
    assert.equal(audit.count({ case_id: CASE_ID }), 1);
  } finally {
    stores.close();
  }
});

test('状态机每次推进都留一行审计；非法推进一行都不留', () => {
  const stores = openStores();
  try {
    const { planState, caseState, audit } = stores;
    planState.ensurePlan(CASE_ID, 1);
    assert.equal(audit.count(), 0, '登记草稿不是业务动作，不留审计');

    planState.advancePlanState(CASE_ID, 1, 'pending_confirm', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
      role: PLAN_ACTOR_ROLES.SURGEON,
      actor: 'D0017',
      case_id: CASE_ID,
      plan_version: 1,
      at: AT,
    });
    assert.equal(audit.count({ case_id: CASE_ID, action: 'state_transition' }), 1);

    // 非法跳转：状态、状态历史、审计三者一行都不动。
    const before = audit.count();
    assert.throws(
      () =>
        planState.advancePlanState(CASE_ID, 1, 'draft', {
          trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
          role: PLAN_ACTOR_ROLES.SURGEON,
          actor: 'D0017',
          case_id: CASE_ID,
          plan_version: 1,
        }),
      hasCode('PLAN_INVALID_TRANSITION'),
    );
    assert.equal(audit.count(), before);
    assert.equal(planState.getPlanState(CASE_ID, 1)?.status, 'pending_confirm');

    // 台次状态推进同样留一行。
    caseState.ensureCase(CASE_ID);
    caseState.advanceCaseState(CASE_ID, 'in_progress', {
      trigger: CASE_TRANSITION_TRIGGERS.CASE_OPENED,
      role: CASE_ACTOR_ROLES.SURGEON,
      actor: 'D0017',
      at: AT,
    });
    const caseRows = audit.listByCase(CASE_ID).filter((row) => row.event === 'case_state_transition');
    assert.equal(caseRows.length, 1);
    assert.equal(caseRows[0].from_status, 'scheduled');
    assert.equal(caseRows[0].to_status, 'in_progress');
    assert.equal(caseRows[0].plan_version, null);
  } finally {
    stores.close();
  }
});

test('写回类迁移记成「写回」动作：带幂等键、回执码与响应码', () => {
  const stores = openStores();
  try {
    const { planState, audit } = stores;
    planState.ensurePlan(CASE_ID, 1);
    planState.advancePlanState(CASE_ID, 1, 'pending_confirm', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
      role: PLAN_ACTOR_ROLES.SURGEON,
      actor: 'D0017',
      case_id: CASE_ID,
      plan_version: 1,
      at: AT,
    });
    planState.advancePlanState(CASE_ID, 1, 'write_failed', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_FAILED,
      role: PLAN_ACTOR_ROLES.SYSTEM,
      actor: 'writeback-queue',
      case_id: CASE_ID,
      plan_version: 1,
      receipt: {
        receipt_code: 'RC-20261124-0007',
        http_status: 500,
        received_at: '2026-11-24T09:30:00+08:00',
      },
      at: '2026-11-24T09:30:00+08:00',
    });

    const failed = audit.listByAction('writeback');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].event, 'writeback_failed');
    assert.equal(failed[0].to_status, 'write_failed');
    assert.equal(failed[0].receipt_code, 'RC-20261124-0007');
    assert.equal(failed[0].receipt_status, 500);
    assert.equal(failed[0].idempotency_key, 'plan/TK20261124001/1');

    // 重试回到待确认：是状态迁移，不是写回。
    planState.advancePlanState(CASE_ID, 1, 'pending_confirm', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_RETRIED,
      role: PLAN_ACTOR_ROLES.SYSTEM,
      actor: 'writeback-queue',
      case_id: CASE_ID,
      plan_version: 1,
      at: '2026-11-24T09:32:00+08:00',
    });
    assert.equal(audit.listByAction('state_transition').length, 2);
    assert.equal(audit.listByAction('writeback').length, 1);
  } finally {
    stores.close();
  }
});

test('审计写不进去时，状态推进整体回滚（不留只有一半有审计的动作）', () => {
  const stores = openStores();
  try {
    const { planState, dbPath } = stores;
    planState.ensurePlan(CASE_ID, 1);

    // 破坏审计表：让审计写入必然失败（真实失败路径，不是 mock）。
    const saboteur = new DatabaseSync(dbPath, { timeout: 5000 });
    saboteur.exec('DROP TABLE audit_log');
    saboteur.close();

    assert.throws(() =>
      planState.advancePlanState(CASE_ID, 1, 'pending_confirm', {
        trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
        role: PLAN_ACTOR_ROLES.SURGEON,
        actor: 'D0017',
        case_id: CASE_ID,
        plan_version: 1,
        at: AT,
      }),
    );

    // 状态没有被推进：状态、状态历史、审计三者同事务。
    assert.equal(planState.getPlanState(CASE_ID, 1)?.status, 'draft');
    assert.equal(planState.countHistory(CASE_ID), 0);
  } finally {
    stores.close();
  }
});

test('审计可读视图回答「谁 / 何时 / 依据哪条序列 / 哪一版」', () => {
  const stores = openStores();
  try {
    const { planState, audit } = stores;
    const entries = [sampleEntry(), sampleEntry({ measurement_id: 'M002', frame_number: 18 })];
    const seriesRefs = collectSeriesRefs(entries);
    const basisRefs = collectBasisRefs(entries);

    planState.ensurePlan(CASE_ID, 1);
    planState.advancePlanState(CASE_ID, 1, 'pending_confirm', {
      trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
      role: PLAN_ACTOR_ROLES.SURGEON,
      actor: 'D0017',
      case_id: CASE_ID,
      plan_version: 1,
      series_refs: seriesRefs,
      basis_refs: basisRefs,
      at: AT,
    });
    planState.confirmPlan(CASE_ID, 1, {
      confirmed_by: 'D0017',
      series_refs: seriesRefs,
      basis_refs: basisRefs,
      at: '2026-11-24T09:20:00+08:00',
    });

    const trail = audit.buildCaseTrail(CASE_ID);
    assert.equal(trail.case_id, CASE_ID);
    assert.equal(trail.count, 2);
    assert.equal(trail.actors.length, 1);
    assert.equal(trail.actors[0], 'D0017');
    assert.deepEqual([...trail.actions].sort(), ['confirmation', 'state_transition']);

    // 谁 / 何时：逐行都有操作人与时间戳，且带一句可读说明。
    for (const row of trail.timeline) {
      assert.equal(row.actor.trim().length > 0, true);
      assert.equal(row.created_at.trim().length > 0, true);
      assert.equal(row.summary.includes('D0017'), true);
    }

    // 哪一版：按版本分组。
    assert.equal(trail.versions.length, 1);
    assert.equal(trail.versions[0].plan_version, 1);
    assert.equal(trail.versions[0].count, 2);

    // 依据哪条序列：展开成可点击的引用三元组。
    assert.equal(trail.series_refs.length, 2);
    const instanceRef = trail.series_refs.find((ref) => ref.granularity === 'instance');
    assert.ok(instanceRef);
    assert.equal(instanceRef.series_instance_uid, '1.2.840.2');
    assert.equal(instanceRef.sop_instance_uid, '1.2.840.3');
    assert.equal(instanceRef.frame_number, 12);
    assert.equal(
      instanceRef.archive_ref,
      '/api/v1/audit/series-ref?study=1.2.840.1&series=1.2.840.2&sop=1.2.840.3&frame=12',
    );

    // 依据哪条条款：指针带文件 + 文号 + 条款。
    assert.equal(trail.basis_refs.length, 1);
    assert.equal(trail.basis_refs[0].rule_id, 'R1');
    assert.equal(trail.basis_refs[0].basis_doc_number, '国卫医发〔2018〕8号');
    assert.equal(trail.basis_refs[0].basis_clause, '十五、病历管理制度第 4 条');
  } finally {
    stores.close();
  }
});

test('序列引用三元组：缺层号降为序列级，缺绑定键记为待补，定位串始终可点', () => {
  const instance = buildSeriesRef(sampleEntry());
  assert.equal(instance.granularity, 'instance');
  assert.equal(instance.granularity_label, '实例级');

  const seriesOnly = buildSeriesRef(
    sampleEntry({ frame_number: null, granularity: 'series', sop_instance_uid: '1.2.840.3' }),
  );
  assert.equal(seriesOnly.granularity, 'series');
  assert.equal(seriesOnly.granularity_label, '序列级');
  assert.equal(seriesOnly.archive_ref.includes('frame='), false);

  const unbound = buildSeriesRef(
    sampleEntry({
      series_instance_uid: '',
      sop_instance_uid: '',
      frame_number: null,
      granularity: 'unbound',
      note: '所引实例所属序列缺 SeriesInstanceUID',
    }),
  );
  assert.equal(unbound.granularity, 'unbound');
  assert.equal(unbound.granularity_label, '待补');
  assert.equal(unbound.label.includes('SeriesInstanceUID'), true);
  assert.equal(unbound.archive_ref.startsWith('/api/v1/audit/series-ref'), true);
});

test('审计行只留 UID 与工号：不含归档令牌与患者可识别明细', () => {
  const stores = openStores();
  try {
    const record = stores.audit.append({
      case_id: CASE_ID,
      plan_version: 1,
      action: 'export',
      event: 'measurements_exported',
      actor: 'D0017',
      note: '导出 7 行',
      created_at: AT,
    });
    const serialized = JSON.stringify(record);
    for (const forbidden of ['Bearer', 'token', '姓名', '住院号', 'patient_name', 'ZY2026']) {
      assert.equal(serialized.includes(forbidden), false, `审计行不得含「${forbidden}」`);
    }
    // 操作人只有工号。
    assert.equal(record.actor, 'D0017');
  } finally {
    stores.close();
  }
});

test('事件与动作类别打架时当场拒，不让这种行混进库里', () => {
  const stores = openStores();
  try {
    const { audit } = stores;
    assert.throws(
      () =>
        audit.append({
          case_id: CASE_ID,
          action: 'export',
          event: 'plan_confirmed',
          actor: 'D0017',
        }),
      (error: unknown) =>
        error instanceof AuditError && error.code === 'AUDIT_EVENT_ACTION_MISMATCH',
    );
    assert.throws(
      () =>
        audit.append({
          case_id: CASE_ID,
          action: 'writeback',
          event: 'not_registered' as never,
          actor: 'D0017',
        }),
      (error: unknown) => error instanceof AuditError && error.code === 'AUDIT_EVENT_INVALID',
    );
    // 缺操作人：没有人的记录等于没有记录。
    assert.throws(
      () =>
        audit.append({
          case_id: CASE_ID,
          action: 'export',
          event: 'measurements_exported',
          actor: '  ',
        }),
      (error: unknown) => error instanceof AuditError && error.code === 'AUDIT_ACTOR_MISSING',
    );
    assert.equal(audit.count(), 0);
  } finally {
    stores.close();
  }
});
