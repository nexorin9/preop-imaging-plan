/**
 * 台次板的快照测试（spec.md §2.14 徽标口径 / 界面对照要求）。
 *
 * 这一组测试盯三件事：
 *
 * 1. **渲染快照逐字可比**：台次板渲染成一棵虚拟节点树，序列化成文本后与
 *    `tests/snapshots/case-board.snapshot.txt` 逐字比对——
 *    徽标文案、来源标注、列头、归档标注，改一处就得改快照（这是有意的：
 *    界面文案是产品的一部分，改了必须有人看见）。
 * 2. **徽标六态都渲染得出来**：徽标对象由**服务端**的判定函数生成
 *    （`server/src/domain/caseBadge.ts`），界面原样渲染——
 *    这条断言同时守住「服务端与界面的徽标词表没漂移」。
 * 3. **降级态不装成正常态**：数据源不可达要显式写出不可达时间与徽标；
 *    今天没有台次要给空态与下一步动作。
 */

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  CASE_BADGE_LABELS,
  CASE_BADGE_STATES,
  deriveCaseBadge,
} from '../../server/src/domain/caseBadge.ts';
import type { CaseBadgeState } from '../../server/src/domain/caseBadge.ts';
import {
  buildCaseBoardModel,
  renderCaseBoard,
  type CaseBoardArchive,
  type CaseBoardBadge,
  type CaseBoardPayload,
  type CaseBoardRow,
} from './case-board.ts';
import { serializeVNode } from './vdom.ts';

const SNAPSHOT_PATH = new URL('../../tests/snapshots/case-board.snapshot.txt', import.meta.url);

/** 归档标注（readiness → 界面标注）。 */
const ARCHIVES: Record<string, CaseBoardArchive> = {
  ready: { readiness: 'ready', badge: '影像就绪', tone: 'info', note: '归档影像已取回，可进入测量' },
  unknown: { readiness: 'unknown', badge: '归档未检查', tone: 'muted', note: '尚未检查该台次的归档影像，点开台次即检查' },
  no_archive: {
    readiness: 'no_archive',
    badge: '无归档影像',
    tone: 'muted',
    note: '本次住院没有可调起的归档影像，请确认检查是否已完成归档。',
  },
};

/** 按服务端判定口径造一个徽标。 */
function badgeOf(state: CaseBadgeState): CaseBoardBadge {
  const input =
    state === 'not_started'
      ? { case_status: 'scheduled', plan_status: null }
      : state === 'measuring'
        ? { case_status: 'in_progress', plan_status: 'draft' }
        : state === 'pending_confirm'
          ? { case_status: 'in_progress', plan_status: 'pending_confirm' }
          : state === 'written_back'
            ? { case_status: 'in_progress', plan_status: 'written_back', receipt_code: 'RC-20261125-0011' }
            : state === 'write_failed'
              ? { case_status: 'in_progress', plan_status: 'write_failed', receipt_code: 'RC-20261125-0007' }
              : { case_status: 'cancelled', plan_status: null };
  return deriveCaseBadge(input);
}

/** 造一行台次。 */
function rowOf(
  caseId: string,
  state: CaseBadgeState,
  options: { time?: string; bodyPart?: string; archive?: CaseBoardArchive; entryCount?: number } = {},
): CaseBoardRow {
  const badge = badgeOf(state);
  return {
    case_id: caseId,
    encounter_no: `ZY-${caseId}`,
    body_part: options.bodyPart ?? 'FEMUR_NECK',
    scheduled_at: `2026-11-25T${options.time ?? '08:30'}:00+08:00`,
    scheduled_time: options.time ?? '08:30',
    surgeon_code: 'D-DEMO-01',
    surgeon_name: '示例术者甲',
    dept_code: 'ORTHO',
    operation_level: 'III',
    case_status: badge.state === 'cancelled' ? 'cancelled' : 'scheduled',
    case_status_label: badge.state === 'cancelled' ? '已取消' : '待开始',
    badge,
    plan_version: state === 'not_started' ? null : 1,
    plan_status: state === 'not_started' ? null : badge.state,
    plan_status_label: state === 'not_started' ? null : badge.label,
    entry_count: options.entryCount ?? 0,
    archive: options.archive ?? ARCHIVES.unknown!,
    note: badge.note,
  };
}

/** 造一份完整的台次板载荷。 */
function payloadOf(overrides: Partial<CaseBoardPayload> = {}): CaseBoardPayload {
  return {
    ok: true,
    source: 'scheduling_api',
    source_label: '排台正式接口',
    refreshed_at: '2026-11-25T07:40:12+08:00',
    fetched_at: '2026-11-25T07:40:12+08:00',
    range: { from: '2026-11-25T00:00:00+08:00', to: '2026-11-25T23:59:59+08:00' },
    day: '2026-11-25',
    cases: [
      rowOf('TK-DEMO-C01', 'not_started', { time: '08:30' }),
      rowOf('TK-DEMO-C02', 'measuring', { time: '10:00', entryCount: 3 }),
      rowOf('TK-DEMO-C03', 'pending_confirm', { time: '13:45', entryCount: 3 }),
      rowOf('TK-DEMO-C04', 'written_back', { time: '15:00', entryCount: 5 }),
      rowOf('TK-DEMO-C05', 'write_failed', { time: '16:30', entryCount: 4 }),
      rowOf('TK-DEMO-C06', 'cancelled', { time: '17:30' }),
      rowOf('TK-DEMO-C07', 'measuring', {
        time: '19:00',
        bodyPart: 'R_HUMERUS_SHAFT',
        archive: ARCHIVES.no_archive!,
      }),
    ],
    degraded: [],
    degraded_count: 0,
    source_restricted: false,
    restriction: null,
    unreachable: null,
    attempts: [],
    case_count: 7,
    ...overrides,
  };
}

/** 渲染成快照文本。 */
function snapshotOf(payload: CaseBoardPayload | null, selectedCaseId: string | null = null): string {
  const model = buildCaseBoardModel(payload, { selectedCaseId, loading: payload === null });
  return serializeVNode(renderCaseBoard(model));
}

test('台次板渲染快照与 golden 逐字一致', () => {
  const actual = snapshotOf(payloadOf(), 'TK-DEMO-C02');
  if (process.env.UPDATE_SNAPSHOT === '1') {
    writeFileSync(SNAPSHOT_PATH, actual, 'utf8');
    return;
  }
  let golden: string;
  try {
    golden = readFileSync(SNAPSHOT_PATH, 'utf8');
  } catch {
    assert.fail(
      `缺少快照文件 ${SNAPSHOT_PATH.pathname}；确认渲染结果无误后用 UPDATE_SNAPSHOT=1 重新生成`,
    );
  }
  assert.equal(actual, golden);
});

test('六个徽标态的标签都渲染在台次板上（服务端词表与界面一致）', () => {
  const text = snapshotOf(payloadOf());
  for (const state of CASE_BADGE_STATES) {
    const label = CASE_BADGE_LABELS[state];
    assert.ok(text.includes(label), `快照里少了徽标「${label}」（${state}）`);
  }
  assert.equal(CASE_BADGE_STATES.length, 6, '徽标应是五态 + 已取消');
});

test('顶部标注当前数据源与最后成功刷新时间', () => {
  const text = snapshotOf(payloadOf());
  assert.ok(text.includes('数据源：排台正式接口'));
  assert.ok(text.includes('最后刷新 07:40:12 刷新'));
});

test('无归档序列的行显式标注「本次住院没有可调起的归档影像」', () => {
  const text = snapshotOf(payloadOf());
  assert.ok(
    text.includes('本次住院没有可调起的归档影像'),
    '归档为空的行要有一行跨列提示，把原因说全',
  );
  assert.ok(text.includes('table__note-row'), '提示行紧跟在对应台次行下面');
});

test('数据源不可达：显式写出不可达时间与徽标，不装作「今天没有台次」', () => {
  const payload = payloadOf({
    ok: false,
    source: null,
    source_label: '（无可用来源）',
    refreshed_at: null,
    cases: [],
    case_count: 0,
    source_restricted: true,
    unreachable: {
      since: '2026-11-25T08:05:00+08:00',
      message: '排台接口令牌过期或无效',
      badge: '需重新授权',
      tone: 'danger',
    },
  });
  const text = snapshotOf(payload);
  assert.ok(text.includes('数据源不可达（自 11-25 08:05）'));
  assert.ok(text.includes('排台接口令牌过期或无效'));
  assert.ok(text.includes('需重新授权'));
  assert.ok(!text.includes('今天没有排台'), '来源不可达不等于今天没有台次');
});

test('今天没有台次：给空态与下一步动作', () => {
  const payload = payloadOf({ cases: [], case_count: 0 });
  const text = snapshotOf(payload);
  assert.ok(text.includes('今天没有排台'));
  assert.ok(text.includes('确认排台是否已发布'));
});

test('加载态有骨架与说明（不闪空白）', () => {
  const text = snapshotOf(null);
  assert.ok(text.includes('正在读取排台台次'));
  assert.ok(text.includes('skeleton-line'));
});

test('选中行带 aria-selected 与选中样式类', () => {
  const text = snapshotOf(payloadOf(), 'TK-DEMO-C02');
  assert.ok(text.includes('table__row--selected'));
  assert.ok(text.includes('aria-selected="true"'));
  assert.equal((text.match(/aria-selected="true"/g) ?? []).length, 1, '同一时刻只选中一行');
});

test('已取消的台次不可点（aria-disabled）', () => {
  const text = snapshotOf(payloadOf());
  assert.ok(text.includes('aria-disabled="true"'));
  assert.ok(text.includes('data-interactive="false"'));
});
