/**
 * 方案条目列测试（T47）。
 *
 * 这一组测试盯四件事：
 *
 * 1. **渲染快照逐字可比**：条目列渲染成一棵虚拟节点树，序列化成文本后与
 *    `tests/snapshots/plan-entries.snapshot.txt` 逐字比对——
 *    列头、粒度徽标、序列引用的写法，改一处就得改快照。
 * 2. **序列级条目不与实例级混排**：序列级行显式写「序列级（无层号）」，
 *    行内不出现层号，且带降级行样式。
 * 3. **三种筛选**：台次 / 序列 / 工具。界面把筛选条件交给服务端算，
 *    断言请求串带上条件、且下拉候选项来自本台次。
 * 4. **点行能定位**：走 T16 的跳转接口，四种结论分别对应四种动作
 *    （定位到层 / 定位到序列 / 解释 / 解释），跳不动时把原因说全。
 *
 * 另有一条跨端断言：界面渲染的粒度词与服务端唯一真源 `GRANULARITY_LABELS`
 * 逐字相同——界面另写一套措辞是「三处逐字相同」纪律要防的事。
 */

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';

import { GRANULARITY_LABELS } from '../../server/src/measurements/granularity.ts';
import { emptyState } from './ui-states.ts';
import {
  buildPlanEntriesModel,
  planEntriesJumpAction,
  planEntriesQuery,
  renderPlanEntries,
  toRowView,
  type JumpResolutionPayload,
  type PlanEntriesPayload,
  type PlanEntryRow,
} from './plan-entries.ts';
import { serializeVNode } from './vdom.ts';

const SNAPSHOT_PATH = new URL('../../tests/snapshots/plan-entries.snapshot.txt', import.meta.url);

const SERIES_A = '1.2.840.113619.2.55.3.604688435.782.1750010001';
const SERIES_B = '1.2.840.113619.2.55.3.604688435.782.1750010002';

/** 造一行条目。 */
function rowOf(overrides: Partial<PlanEntryRow> = {}): PlanEntryRow {
  return {
    measurement_id: 'M001',
    param_name: '长度',
    value: 88,
    unit: 'mm',
    tool_name: 'length',
    tool_label: '长度测量',
    study_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750000001',
    series_instance_uid: SERIES_A,
    sop_instance_uid: `${SERIES_A}.12`,
    frame_number: 12,
    granularity: 'instance',
    granularity_label: GRANULARITY_LABELS.instance,
    granularity_display: '实例级',
    granularity_tone: 'ok',
    granularity_note: '',
    evidence_ref: `序列 ${SERIES_A} · 层 12`,
    revision: 1,
    edit_count: 0,
    created_by: 'D0017',
    created_at: '2026-11-24T08:40:00+08:00',
    locatable: true,
    ...overrides,
  };
}

/** 造一份载荷：实例级一条、序列级一条、ROI 拆两行。 */
function payloadOf(overrides: Partial<PlanEntriesPayload> = {}): PlanEntriesPayload {
  const rows: PlanEntryRow[] = [
    rowOf(),
    rowOf({
      measurement_id: 'M002',
      frame_number: null,
      granularity: 'series',
      granularity_label: GRANULARITY_LABELS.series,
      granularity_display: '序列级（无层号）',
      granularity_tone: 'warn',
      granularity_note: '缺层号，证据粒度降为序列级（所引实例已知，层号待补）',
      evidence_ref: `序列 ${SERIES_A}（序列级，层号待补）`,
      edit_count: 2,
      locatable: false,
      value: 65.2,
      param_name: '夹角',
      unit: '°',
      tool_name: 'bidirectional',
      tool_label: '双向夹角',
    }),
    rowOf({
      measurement_id: 'M003',
      param_name: 'ROI长径',
      value: 100,
      granularity_label: GRANULARITY_LABELS.instance,
      tool_name: 'elliptical_roi',
      tool_label: '椭圆 ROI',
      series_instance_uid: SERIES_B,
      sop_instance_uid: `${SERIES_B}.3`,
    }),
  ];
  return {
    ok: true,
    case_id: 'TK20261124001',
    entry_count: rows.length,
    case_total: 3,
    rows,
    counts: { total: rows.length, instance: 2, series: 1, unbound: 0 },
    filters: {
      series: [
        { value: SERIES_A, label: `…1750010001（2 条）`, count: 2 },
        { value: SERIES_B, label: `…1750010002（1 条）`, count: 1 },
      ],
      tools: [
        { value: 'length', label: '长度测量（1 条）', count: 1 },
        { value: 'bidirectional', label: '双向夹角（1 条）', count: 1 },
        { value: 'elliptical_roi', label: '椭圆 ROI（1 条）', count: 1 },
      ],
      applied: { series_uid: '', tool: '' },
    },
    warnings: [],
    message: '共 3 条方案条目（实例级 2 · 序列级 1 · 待补 0）',
    ...overrides,
  };
}

/** 渲染成快照文本。 */
function snapshotOf(payload: PlanEntriesPayload | null): string {
  const model = buildPlanEntriesModel(payload, {
    loading: payload === null,
    caseOptions: [{ value: 'TK20261124001', label: 'TK20261124001 · 08:30', count: 3 }],
  });
  return serializeVNode(renderPlanEntries(model));
}

test('方案条目列渲染快照与 golden 逐字一致', () => {
  const actual = snapshotOf(payloadOf());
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

test('序列级条目显式写「无层号」，且不与实例级混排', () => {
  const text = snapshotOf(payloadOf());
  assert.ok(text.includes('序列级（无层号）'), '序列级行要写出缺层号这件事');
  assert.ok(text.includes('实例级'), '实例级行照常标实例级');
  assert.ok(text.includes('table__row--degraded'), '序列级行带降级样式');
  assert.ok(text.includes('无层号'), '序列级行的层号位置写「无层号」');
  assert.ok(text.includes('层 12'), '实例级行写出层号');

  const rows = payloadOf().rows.map(toRowView);
  const seriesRow = rows.find((row) => row.granularity === 'series')!;
  assert.equal(seriesRow.frame_text, '无层号');
  assert.equal(seriesRow.locatable, false);
  assert.equal(seriesRow.degraded, true);
  const instanceRow = rows.find((row) => row.granularity === 'instance')!;
  assert.equal(instanceRow.frame_text, '层 12');
  assert.equal(instanceRow.degraded, false);
});

test('序列 UID 与层号可复制：复制内容带完整 UID 与层号', () => {
  const rows = payloadOf().rows.map(toRowView);
  assert.equal(rows[0]!.copy_text, `序列 ${SERIES_A} · 层 12`);
  assert.match(rows[1]!.copy_text, /序列级，无层号/);
});

test('修改次数显示在数值列的副行', () => {
  const rows = payloadOf().rows.map(toRowView);
  assert.equal(rows[0]!.value_note, '未改动');
  assert.equal(rows[1]!.value_note, '改过 2 次');
});

test('三种筛选：台次 / 序列 / 工具，条件交给服务端算', () => {
  // 筛选条件进请求串（界面不自己筛）。
  assert.equal(
    planEntriesQuery('TK20261124001', { series_uid: '', tool: '' }),
    'case_id=TK20261124001',
  );
  assert.equal(
    planEntriesQuery('TK20261124001', { series_uid: SERIES_A, tool: 'length' }),
    `case_id=TK20261124001&series_uid=${encodeURIComponent(SERIES_A)}&tool=length`,
  );

  // 下拉候选项来自本台次（服务端给），当前生效的筛选回显在模型里。
  const model = buildPlanEntriesModel(payloadOf(), {
    applied: { series_uid: SERIES_A, tool: 'length' },
    caseOptions: [{ value: 'TK20261124001', label: 'TK20261124001 · 08:30', count: 3 }],
  });
  assert.equal(model.applied.series_uid, SERIES_A);
  assert.equal(model.applied.tool, 'length');
  assert.equal(model.series_options.length, 2);
  assert.equal(model.tool_options.length, 3);
  assert.equal(model.case_options.length, 1);
});

test('筛完一条都没有：给空态与清空筛选的动作，不显示空白', () => {
  const payload = payloadOf({
    rows: [],
    entry_count: 0,
    counts: { total: 0, instance: 0, series: 0, unbound: 0 },
    message: '当前筛选条件下没有条目，请换一个序列或工具再试',
  });
  const model = buildPlanEntriesModel(payload, {
    applied: { series_uid: SERIES_A, tool: 'length' },
  });
  assert.equal(model.state, 'filtered_empty');
  assert.ok(model.empty);
  assert.equal(model.empty!.action, '清空筛选');
  const text = serializeVNode(renderPlanEntries(model));
  assert.ok(text.includes('当前筛选下没有条目'));
});

test('本台次一条都没有：空态给出下一步动作', () => {
  const payload = payloadOf({
    rows: [],
    entry_count: 0,
    case_total: 0,
    counts: { total: 0, instance: 0, series: 0, unbound: 0 },
  });
  const model = buildPlanEntriesModel(payload);
  assert.equal(model.state, 'empty');
  // 空态文案走统一词表（ui-states.ts），四类空态各有一套固定说法。
  assert.equal(model.empty!.title, emptyState('no_measurement_entries').title);
  assert.equal(model.empty!.action, emptyState('no_measurement_entries').action);
});

test('取数失败：给错误码与建议动作，不显示空白', () => {
  const payload = payloadOf({
    ok: false,
    message: '方案条目暂时取不出来，请稍后重试',
    code: 'PLAN_ENTRIES_UNAVAILABLE',
    action: '确认本服务在运行与库文件可读，再重试',
  });
  const model = buildPlanEntriesModel(payload);
  assert.equal(model.state, 'error');
  assert.ok(model.error);
  assert.match(model.error!.hint, /库文件可读/);
  const text = serializeVNode(renderPlanEntries(model));
  assert.ok(text.includes('方案条目暂时取不出来'));
  assert.ok(text.includes('重试读取条目'));
});

test('加载态有骨架与说明（不闪空白）', () => {
  const text = snapshotOf(null);
  assert.ok(text.includes('正在读取方案条目'));
  assert.ok(text.includes('skeleton-line'));
});

test('未选台次：给空态与下一步动作，不摆一张空表头', () => {
  const model = buildPlanEntriesModel(null, { loading: false });
  assert.equal(model.state, 'empty');
  assert.ok(model.empty);
  assert.equal(model.empty!.action, emptyState('no_case_selected').action);
  const text = serializeVNode(renderPlanEntries(model));
  assert.ok(text.includes('还没有选中台次'));
  assert.ok(!text.includes('<thead>'), '空态不渲染表头（空表头像「这台没量过」）');
});

test('粒度词与服务端唯一真源逐字相同（界面不另写一套措辞）', () => {
  const text = snapshotOf(payloadOf());
  for (const label of Object.values(GRANULARITY_LABELS)) {
    assert.ok(text.includes(label), `快照里少了粒度词「${label}」`);
  }
});

test('点行跳转：实例级 → 定位到那一层', () => {
  const action = planEntriesJumpAction({
    measurement_id: 'M001',
    granularity: 'instance',
    granularity_label: '实例级',
    series_instance_uid: SERIES_A,
    frame_number: 12,
    displayed: true,
    archive_ready: true,
    issues: [],
    note: '可定位到序列的后第 12 层',
    suggested_action: '',
  } satisfies JumpResolutionPayload);
  assert.equal(action.kind, 'goto_layer');
  assert.equal(action.series_instance_uid, SERIES_A);
  assert.equal(action.frame_number, 12);
  assert.equal(action.tone, 'info');
});

test('点行跳转：序列级 → 定位到序列并说明精度降级', () => {
  const action = planEntriesJumpAction({
    measurement_id: 'M002',
    granularity: 'series',
    granularity_label: '序列级',
    series_instance_uid: SERIES_A,
    frame_number: null,
    displayed: true,
    archive_ready: true,
    issues: [],
    note: '该测量缺层号，只能定位到序列',
    suggested_action: '',
  } satisfies JumpResolutionPayload);
  assert.equal(action.kind, 'goto_series');
  assert.equal(action.frame_number, null);
  assert.equal(action.tone, 'warning');
  assert.match(action.message, /缺层号/);
});

test('点行跳转：序列不在当前模板 → 说清原因，不跳到空白视口', () => {
  const action = planEntriesJumpAction({
    measurement_id: 'M001',
    granularity: 'instance',
    granularity_label: '实例级',
    series_instance_uid: SERIES_B,
    frame_number: 12,
    displayed: false,
    archive_ready: true,
    issues: [
      { code: 'SERIES_NOT_IN_TEMPLATE', severity: 'notice', message: '该测量所在序列未在当前模板中显示' },
    ],
    note: '该测量所在序列未在当前模板中显示',
    suggested_action: '请在台次详情中改用含该序列的排版',
  } satisfies JumpResolutionPayload);
  assert.equal(action.kind, 'explain');
  assert.equal(action.tone, 'warning');
  assert.match(action.message, /未在当前模板中显示/);
  assert.match(action.action, /排版/);
});

test('点行跳转：归档未就绪 → 先说依据不可信，不定位', () => {
  const action = planEntriesJumpAction({
    measurement_id: 'M001',
    granularity: 'instance',
    granularity_label: '实例级',
    series_instance_uid: SERIES_A,
    frame_number: 99,
    displayed: true,
    archive_ready: false,
    issues: [
      { code: 'FRAME_OUT_OF_RANGE', severity: 'error', message: '层号 99 超出该序列声明的切片范围' },
    ],
    note: '归档未就绪',
    suggested_action: '请先确认归档是否已完成',
  } satisfies JumpResolutionPayload);
  assert.equal(action.kind, 'explain');
  assert.equal(action.tone, 'danger');
  assert.match(action.message, /切片范围/);
});

test('草稿徽标：未保存 → 保存后切到「草稿 vN」，颜色与图标跟着走', () => {
  const before = buildPlanEntriesModel(payloadOf());
  assert.equal(before.draft_label, '未保存');
  assert.equal(before.draft_class, 'badge--muted');
  assert.ok(before.draft_icon);

  const after = buildPlanEntriesModel(payloadOf(), {
    draft: { label: '草稿', tone: 'draft', planVersion: 2 },
  });
  assert.equal(after.draft_label, '草稿 v2');
  assert.equal(after.draft_class, 'badge--info');

  const text = serializeVNode(renderPlanEntries(after));
  assert.ok(text.includes('data-role="draft-badge"'), '面板头上要有草稿徽标');
  assert.ok(text.includes('保存草稿'), '工具条要有「保存草稿」动作');
  assert.ok(text.includes('导出方案卡'), '工具条要有「导出方案卡」动作');
});

test('错态三段：错误码 + 降级说明 + 已发生的动作都在', () => {
  const model = buildPlanEntriesModel(null, { loading: false, error: '连接被拒' });
  assert.equal(model.state, 'error');
  assert.equal(model.error!.code, 'PLAN_ENTRIES_FETCH_FAILED');
  const text = serializeVNode(renderPlanEntries(model));
  assert.ok(text.includes('PLAN_ENTRIES_FETCH_FAILED'), '错态要带错误码');
  assert.ok(text.includes('已发生的动作'), '错态要写清已发生的动作');
  assert.ok(text.includes('没有改动任何数据'), '要写清失败没有改动数据');
});
