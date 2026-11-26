/**
 * 方案条目列：视图模型、渲染与交互（T47）。
 *
 * 方案条目列是术者「今天到底量了什么」的清单，也是导出与确认的输入源。
 * 它这一段要回答三件事：
 *
 * 1. **每一条数来自哪个序列的哪一层**：行内带序列 UID 与层号，可一键复制，
 *    贴进术前讨论底稿；序列级条目显式写「无层号」，不与实例级混成一种视觉。
 * 2. **筛选**：按台次、按序列、按工具三个下拉。筛选口径在**服务端**
 *    （`server/src/web/planEntries.ts` 复用 `measurements/filters.ts`），
 *    界面不自己另算一套。
 * 3. **点行能定位**：点一条 → 走 T16 的跳转接口 → 视口跳到那一层；
 *    跳不动时把原因说全（序列不在当前模板 / 归档未就绪 / 缺层号）。
 *
 * 纪律：
 * - 粒度文案**由服务端下发**，界面原样渲染（与方案卡、CSV 同一份词）。
 *   界面另写一套「序列级」的措辞，是「三处逐字相同」纪律要防的事。
 * - 图标一律内联 SVG（`icons.ts`），emoji 不得作图标。
 * - 渲染走虚拟节点层（`vdom.ts`）：测试里断言的那棵树，就是浏览器里渲染的那棵。
 */

import { h } from './dom.ts';
import { ICON_PATHS, type IconName } from './icons.ts';
import { emptyState } from './ui-states.ts';
import { mountVNode, v, type VNode } from './vdom.ts';

/* -------------------------------------------------------------------------- */
/* 载荷类型（与服务端 server/src/web/planEntries.ts 一一对应）                     */
/* -------------------------------------------------------------------------- */

/** 证据粒度（机器值）。 */
export type PlanEntryGranularity = 'instance' | 'series' | 'unbound';

/** 证据粒度语义色调。 */
export type PlanEntryTone = 'ok' | 'warn' | 'error';

/** 一条方案条目（服务端下发）。 */
export interface PlanEntryRow {
  measurement_id: string;
  param_name: string;
  value: number | null;
  unit: string;
  tool_name: string;
  tool_label: string;
  study_instance_uid: string;
  series_instance_uid: string;
  sop_instance_uid: string;
  frame_number: number | null;
  granularity: PlanEntryGranularity;
  granularity_label: string;
  granularity_display: string;
  granularity_tone: PlanEntryTone;
  granularity_note: string;
  evidence_ref: string;
  revision: number;
  edit_count: number;
  created_by: string;
  created_at: string;
  locatable: boolean;
}

/** 筛选候选项。 */
export interface PlanEntriesFilterOption {
  value: string;
  label: string;
  count: number;
}

/** 方案条目列载荷。 */
export interface PlanEntriesPayload {
  ok: boolean;
  case_id: string;
  entry_count: number;
  case_total: number;
  rows: PlanEntryRow[];
  counts: { total: number; instance: number; series: number; unbound: number };
  filters: {
    series: PlanEntriesFilterOption[];
    tools: PlanEntriesFilterOption[];
    applied: { series_uid: string; tool: string };
  };
  warnings: Array<{ code: string; message: string; measurement_id?: string }>;
  message: string;
  code?: string;
  action?: string;
}

/* -------------------------------------------------------------------------- */
/* 视图模型                                                                     */
/* -------------------------------------------------------------------------- */

/** 方案条目列的界面状态。 */
export type PlanEntriesState = 'loading' | 'ready' | 'empty' | 'filtered_empty' | 'error';

/** 一行在界面上的样子。 */
export interface PlanEntryRowView {
  measurement_id: string;
  param_name: string;
  /** 数值显示（带单位，如 `88.00 mm`）；无测值时为空串。 */
  value_text: string;
  /** 数值单元格里的副行（如「改过 2 次」）。 */
  value_note: string;
  /** 修改次数（版本数 - 1；从未改过为 0）。 */
  edit_count: number;
  tool_label: string;
  /** 测量工具（机器值，决定工具图标）。 */
  tool_name: string;
  /** 序列 UID 的短显示（等宽）。 */
  series_short: string;
  /** 层号显示（无层号时写「无层号」）。 */
  frame_text: string;
  /** 复制到剪贴板的内容（完整 UID + 层号）。 */
  copy_text: string;
  /** 粒度徽标文案（服务端下发）。 */
  granularity_display: string;
  /** 证据粒度（机器值，决定徽标图标）。 */
  granularity: PlanEntryGranularity;
  /** 粒度徽标色调。 */
  granularity_tone: PlanEntryTone;
  /** 粒度徽标的 CSS 类名。 */
  granularity_class: string;
  /** 粒度降级原因（tooltip 与副行说明）。 */
  granularity_note: string;
  /** 该行能否定位到具体一层。 */
  locatable: boolean;
  /** 是否为序列级（行底色与实例级区分）。 */
  degraded: boolean;
}

/** 方案条目列视图模型。 */
export interface PlanEntriesModel {
  state: PlanEntriesState;
  /** 当前台次。 */
  case_id: string;
  /** 台次筛选项。 */
  case_options: PlanEntriesFilterOption[];
  /** 序列筛选项。 */
  series_options: PlanEntriesFilterOption[];
  /** 工具筛选项。 */
  tool_options: PlanEntriesFilterOption[];
  /** 当前生效的筛选。 */
  applied: { series_uid: string; tool: string };
  /** 条目行。 */
  rows: PlanEntryRowView[];
  /** 当前筛选下的条目数。 */
  entry_count: number;
  /** 本台次全部条目数。 */
  case_total: number;
  /** 按证据粒度的条目数统计。 */
  counts: { total: number; instance: number; series: number; unbound: number };
  /** 一行说明（服务端下发）。 */
  message: string;
  /** 空态。 */
  empty: { title: string; hint: string; action: string } | null;
  /** 错误态（三段：错误码 + 降级说明 + 已发生的动作）。 */
  error: { code: string; title: string; hint: string } | null;
  loading: boolean;
  /** 草稿徽标文案（如「草稿 v2」「未保存」）。 */
  draft_label: string;
  /** 草稿徽标的 CSS 类名。 */
  draft_class: string;
  /** 草稿徽标图标。 */
  draft_icon: IconName;
}

/** 粒度色调 → 徽标 CSS 类名。 */
export function granularityBadgeClass(tone: string): string {
  switch (tone) {
    case 'ok':
      return 'badge--success';
    case 'warn':
      return 'badge--warning';
    default:
      return 'badge--danger';
  }
}

/** 草稿徽标的三种色调。 */
export type DraftBadgeTone = 'muted' | 'draft' | 'written';

/** 草稿徽标状态（保存草稿后当场切换）。 */
export interface DraftBadgeState {
  /** 徽标文案。 */
  label: string;
  /** 色调。 */
  tone: DraftBadgeTone;
  /** 已保存的版本号（未保存时为 null）。 */
  planVersion: number | null;
}

/** 草稿徽标色调 → CSS 类名。 */
export const DRAFT_BADGE_CLASS: Record<DraftBadgeTone, string> = {
  muted: 'badge--muted',
  draft: 'badge--info',
  written: 'badge--success',
};

/** 草稿徽标色调 → 图标（颜色 + 图标 + 文字三者同时出现，不靠颜色单独承载含义）。 */
export const DRAFT_BADGE_ICON: Record<DraftBadgeTone, IconName> = {
  muted: 'clipboard',
  draft: 'clock',
  written: 'check',
};

/**
 * 草稿徽标文案。
 *
 * 「未保存」是一个**中性**事实，不是错误：量完不存是术者的自由。
 * 所以它用灰色，不用红色——红色会让人以为漏了一步。
 */
export function draftBadgeLabel(state: DraftBadgeState): string {
  if (state.planVersion === null) return state.label;
  return `${state.label} v${state.planVersion}`;
}

/** 粒度徽标图标（颜色 + 图标 + 文字三者同时出现，不靠颜色单独承载含义）。 */
export const GRANULARITY_ICONS: Record<PlanEntryGranularity, IconName> = {
  instance: 'check',
  series: 'slash',
  unbound: 'alert',
};

/**
 * 序列 UID 的短显示（界面上只显示末段，完整 UID 仍在复制内容与 tooltip 里）。
 *
 * 末段太短（比如归档给的 UID 末段只有一位）时，多带一段——
 * 只显示「…1」这种等于没显示，术者认不出是哪条序列。
 */
export function shortSeriesLabel(seriesUid: string): string {
  const trimmed = seriesUid.trim();
  if (trimmed === '') return '—';
  const segments = trimmed.split('.');
  const last = segments[segments.length - 1] ?? '';
  if (last.length === 0) return trimmed;
  if (last.length >= 4) return `…${last}`;
  const tail = segments.slice(-2).join('.');
  return tail.length > 0 ? `…${tail}` : trimmed;
}

/** 测值显示：固定两位小数 + 单位；没有测值时留空（不写 0、不写 NaN）。 */
export function formatEntryValue(value: number | null, unit: string): string {
  if (value === null || !Number.isFinite(value)) return '';
  const text = Number.isInteger(value) ? value.toFixed(2) : value.toFixed(2);
  return unit === '' ? text : `${text} ${unit}`;
}

/** 把一行载荷变成视图行。 */
export function toRowView(row: PlanEntryRow): PlanEntryRowView {
  const frameText =
    row.frame_number !== null && row.frame_number !== undefined
      ? `层 ${row.frame_number}`
      : '无层号';
  const copyText =
    row.series_instance_uid !== ''
      ? `序列 ${row.series_instance_uid}${row.frame_number !== null && row.frame_number !== undefined ? ` · 层 ${row.frame_number}` : '（序列级，无层号）'}`
      : '未绑定序列（待补）';
  return {
    measurement_id: row.measurement_id,
    param_name: row.param_name,
    value_text: formatEntryValue(row.value, row.unit),
    value_note: row.edit_count > 0 ? `改过 ${row.edit_count} 次` : '未改动',
    edit_count: row.edit_count,
    tool_label: row.tool_label,
    tool_name: row.tool_name,
    series_short: shortSeriesLabel(row.series_instance_uid),
    frame_text: frameText,
    copy_text: copyText,
    granularity_display: row.granularity_display || row.granularity_label,
    granularity: row.granularity,
    granularity_tone: row.granularity_tone,
    granularity_class: granularityBadgeClass(row.granularity_tone),
    granularity_note: row.granularity_note,
    locatable: row.locatable,
    degraded: row.granularity !== 'instance',
  };
}

/**
 * 构造方案条目列的请求查询串。
 *
 * 筛选条件进 URL，**筛选口径在服务端**（`server/src/web/planEntries.ts` 复用
 * `measurements/filters.ts`）。界面不自己筛一遍——两处筛必然会出现
 * 「屏幕上有一条、导出里没有」这种对不上账的事。
 */
export function planEntriesQuery(
  caseId: string,
  applied: { series_uid: string; tool: string },
): string {
  const search = new URLSearchParams({ case_id: caseId });
  if (applied.series_uid !== '') search.set('series_uid', applied.series_uid);
  if (applied.tool !== '') search.set('tool', applied.tool);
  return search.toString();
}

/**
 * 把服务端载荷翻译成视图模型。
 *
 * 状态判定顺序：加载中 → 取数失败（降级）→ 本台次一条都没有 → 筛完一条都没有 → 有条目。
 */
export function buildPlanEntriesModel(
  payload: PlanEntriesPayload | null,
  options: {
    loading?: boolean;
    error?: string | null;
    caseOptions?: PlanEntriesFilterOption[];
    applied?: { series_uid: string; tool: string };
    draft?: DraftBadgeState;
  } = {},
): PlanEntriesModel {
  const applied = options.applied ?? payload?.filters.applied ?? { series_uid: '', tool: '' };
  const draft = options.draft ?? { label: '未保存', tone: 'muted', planVersion: null };
  const base: PlanEntriesModel = {
    state: 'loading',
    case_id: payload?.case_id ?? '',
    case_options: options.caseOptions ?? [],
    series_options: [],
    tool_options: [],
    applied,
    rows: [],
    entry_count: 0,
    case_total: 0,
    counts: { total: 0, instance: 0, series: 0, unbound: 0 },
    message: '',
    empty: null,
    error: null,
    loading: options.loading === true,
    draft_label: draftBadgeLabel(draft),
    draft_class: DRAFT_BADGE_CLASS[draft.tone],
    draft_icon: DRAFT_BADGE_ICON[draft.tone],
  };

  if (options.error) {
    return {
      ...base,
      state: 'error',
      loading: false,
      error: {
        code: 'PLAN_ENTRIES_FETCH_FAILED',
        title: '方案条目取数失败',
        hint: options.error,
      },
    };
  }
  if (!payload) {
    // 没取到载荷、也不在加载中、没有报错 —— 说明**还没选台次**。
    // 这时给空态与下一步动作，不摆一张空表头（空表头看着像「这台没有量过」）。
    if (options.loading) {
      return base;
    }
    const copy = emptyState('no_case_selected');
    return {
      ...base,
      state: 'empty',
      loading: false,
      empty: {
        title: copy.title,
        hint: copy.hint,
        action: copy.action,
      },
    };
  }
  if (payload.ok === false) {
    return {
      ...base,
      state: 'error',
      loading: false,
      case_id: payload.case_id,
      error: {
        code: payload.code ?? 'PLAN_ENTRIES_UNAVAILABLE',
        title: payload.message || '方案条目暂时取不出来',
        hint: payload.action ?? '请稍后重试，或联系信息科查看服务日志',
      },
    };
  }

  const rows = payload.rows.map(toRowView);
  const filtered = applied.series_uid !== '' || applied.tool !== '';
  const state: PlanEntriesState =
    payload.case_total === 0
      ? 'empty'
      : rows.length === 0
        ? 'filtered_empty'
        : 'ready';

  return {
    ...base,
    state,
    loading: false,
    case_id: payload.case_id,
    case_options: options.caseOptions ?? base.case_options,
    series_options: payload.filters.series,
    tool_options: payload.filters.tools,
    applied,
    rows,
    entry_count: payload.entry_count,
    case_total: payload.case_total,
    counts: payload.counts,
    message: payload.message,
    empty:
      state === 'empty'
        ? {
            title: emptyState('no_measurement_entries').title,
            hint: emptyState('no_measurement_entries').hint,
            action: emptyState('no_measurement_entries').action,
          }
        : state === 'filtered_empty'
          ? {
              title: '当前筛选下没有条目',
              hint: payload.message || '换一个序列或工具再试，或清空筛选看全部条目。',
              action: '清空筛选',
            }
          : null,
    error: null,
  };
}

/* -------------------------------------------------------------------------- */
/* 渲染                                                                         */
/* -------------------------------------------------------------------------- */

/** 线性图标节点（内联 SVG，非 emoji、非位图）。 */
function iconNode(name: IconName, size = 14): VNode {
  const svg = v('svg', {
    viewBox: '0 0 24 24',
    width: String(size),
    height: String(size),
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.8',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  }, []);
  svg.raw = ICON_PATHS[name];
  return svg;
}

/** 测量工具的图标（图标即工具，文字标签在 title 与 aria-label 里）。 */
const TOOL_ICONS: Record<string, IconName> = {
  length: 'ruler',
  bidirectional: 'angle',
  elliptical_roi: 'ellipse',
  arrow: 'activity',
};

/**
 * 一条条目行。
 *
 * 行高 32px（`--table-row-height`）——单行密排，八个字段分四列：
 * 参数（含工具图标与修改次数）/ 数值 / 序列·层 / 证据粒度。
 */
function rowNode(row: PlanEntryRowView, granularity: PlanEntryGranularity): VNode {
  const badgeIcon = iconNode(GRANULARITY_ICONS[granularity]);
  const copyIcon = iconNode('copy', 14);
  const toolIcon = iconNode(TOOL_ICONS[row.tool_name] ?? 'ruler', 14);
  const title = [
    `${row.param_name}（${row.tool_label}）`,
    row.granularity_note,
    row.copy_text,
    row.locatable ? '点这一行可让视口跳到该测量所在层' : '这条测量定位不到具体一层',
  ]
    .filter((item) => item !== '')
    .join('｜');

  return v(
    'tr',
    {
      class: row.degraded ? 'table__row table__row--degraded' : 'table__row',
      'data-measurement-id': row.measurement_id,
      'data-interactive': 'true',
      tabindex: '0',
      title,
    },
    [
      v('td', { class: 'col-param' }, [
        v('span', { class: 'entries__cell' }, [
          v('span', { class: 'entries__tool', title: row.tool_label, 'aria-label': row.tool_label }, [
            toolIcon,
          ]),
          v('span', { class: 'entries__param', text: row.param_name, title: row.param_name }),
          row.edit_count > 0
            ? v('span', { class: 'entries__edit', text: `改${row.edit_count}次`, title: row.value_note })
            : null,
        ].filter((item): item is VNode => item !== null)),
      ]),
      v('td', { class: 'col-value num' }, [
        v('span', {
          class: 'entries__value',
          text: row.value_text === '' ? '—' : row.value_text,
          title: row.value_text === '' ? '这条没有可计算的测值' : row.value_text,
        }),
      ]),
      v('td', { class: 'col-ref' }, [
        v('span', { class: 'entries__cell' }, [
          v('span', { class: 'mono entries__uid', text: row.series_short, title: row.copy_text }),
          v('span', { class: 'entries__frame', text: row.frame_text }),
          v(
            'button',
            {
              class: 'btn btn--icon entries__copy',
              type: 'button',
              'data-copy-ref': row.measurement_id,
              'aria-label': '复制序列 UID 与层号',
              title: '复制序列 UID 与层号',
            },
            [v('span', { class: 'btn__icon' }, [copyIcon])],
          ),
        ]),
      ]),
      v('td', { class: 'col-gran' }, [
        v('span', { class: `badge ${row.granularity_class}`, title: row.granularity_note }, [
          v('span', { class: 'badge__icon' }, [badgeIcon]),
          row.granularity_display,
        ]),
      ]),
    ],
  );
}

/** 筛选下拉。 */
function selectNode(options: {
  id: string;
  label: string;
  value: string;
  items: PlanEntriesFilterOption[];
  emptyText: string;
}): VNode {
  const children: VNode[] = [
    v('option', {
      value: '',
      text: options.emptyText,
      ...(options.value === '' ? { selected: 'true' } : {}),
    }),
  ];
  for (const item of options.items) {
    children.push(
      v('option', {
        value: item.value,
        text: item.label,
        ...(options.value === item.value ? { selected: 'true' } : {}),
      }),
    );
  }
  return v('label', { class: 'field field--inline', for: options.id }, [
    v('span', { class: 'field__label', text: options.label }),
    v('select', { class: 'input input--select', id: options.id, 'data-filter': options.id }, children),
  ]);
}

/**
 * 渲染方案条目列面板。
 *
 * 表格是核查类产品的主界面：粘性表头、行悬停、数值右对齐 + tabular-nums。
 */
export function renderPlanEntries(model: PlanEntriesModel): VNode {
  const head = v('div', { class: 'panel__head' }, [
    v('span', { class: 'panel__title', text: '方案条目' }),
    v('span', { class: 'panel__count', text: `${model.entry_count} 条` }),
    v('span', { class: 'panel__spacer' }),
    // 草稿状态徽标：保存草稿后当场切（不保存时是「未保存」）。
    v('span', { class: `badge ${model.draft_class}`, 'data-role': 'draft-badge' }, [
      v('span', { class: 'badge__icon' }, [iconNode(model.draft_icon, 14)]),
      model.draft_label,
    ]),
  ]);

  const toolbar = v('div', { class: 'panel__toolbar panel__toolbar--entries' }, [
    selectNode({
      id: 'entries-case-filter',
      label: '台次',
      value: model.case_id,
      items: model.case_options,
      emptyText: model.case_id === '' ? '未选台次' : '全部台次',
    }),
    selectNode({
      id: 'entries-series-filter',
      label: '序列',
      value: model.applied.series_uid,
      items: model.series_options,
      emptyText: '全部序列',
    }),
    selectNode({
      id: 'entries-tool-filter',
      label: '工具',
      value: model.applied.tool,
      items: model.tool_options,
      emptyText: '全部工具',
    }),
    v('span', { class: 'panel__spacer' }),
    // 保存草稿：把当前量到的测量登记成一版草稿方案（状态仍为「草稿」，不写回排台）。
    v(
      'button',
      {
        class: 'btn',
        type: 'button',
        'data-role': 'save-draft',
        title: '把当前量到的尺寸存成一版草稿方案（草稿不会挂回排台系统）',
      },
      [v('span', { class: 'btn__icon' }, [iconNode('clipboard', 14)]), '保存草稿'],
    ),
    // 导出方案卡：跳到服务端渲染的导出页（带签名位与脱敏开关）。
    v(
      'button',
      {
        class: 'btn',
        type: 'button',
        'data-role': 'export-plan-card',
        title: '导出方案卡：给器械护士备料与术前讨论做底稿',
      },
      [v('span', { class: 'btn__icon' }, [iconNode('clipboard', 14)]), '导出方案卡'],
    ),
  ]);

  let body: VNode;
  if (model.loading) {
    body = v('div', { class: 'panel__body' }, [
      v('div', { class: 'state-loading' }, [
        v('span', { class: 'skeleton-line', 'aria-hidden': 'true' }),
        v('span', { class: 'skeleton-line', 'aria-hidden': 'true' }),
        v('span', { class: 'skeleton-line', 'aria-hidden': 'true' }),
        v('span', { class: 'state-loading__caption', text: '正在读取方案条目…' }),
      ]),
    ]);
  } else if (model.error) {
    // 错态三段：错误码 + 降级说明 + 已发生的动作（少一段就会误判成整机坏了）。
    body = v('div', { class: 'panel__body' }, [
      v('div', { class: 'state-error' }, [
        v('span', { class: 'state-error__icon' }, [iconNode('alert', 20)]),
        v('span', { class: 'state-error__code mono', text: model.error.code }),
        v('span', { class: 'state-error__title', text: model.error.title }),
        v('span', { class: 'state-error__part' }, [
          v('span', { class: 'state-error__part-label', text: '已发生的动作' }),
          v('span', {
            class: 'state-error__part-text',
            text: '条目列表没有刷新出来；已量过的测量原样保留在库里，本次没有改动任何数据。',
          }),
        ]),
        v('span', { class: 'state-error__part' }, [
          v('span', { class: 'state-error__part-label', text: '下一步' }),
          v('span', { class: 'state-error__part-text', text: model.error.hint }),
        ]),
        v('button', { class: 'btn', type: 'button', text: '重试读取条目' }),
      ]),
    ]);
  } else if (model.empty) {
    body = v('div', { class: 'panel__body' }, [
      v('div', { class: 'state-empty', 'data-state': model.state }, [
        v('span', { class: 'state-empty__icon' }, [iconNode('info', 24)]),
        v('span', { class: 'state-empty__title', text: model.empty.title }),
        v('span', { class: 'state-empty__hint', text: model.empty.hint }),
        v('button', { class: 'btn', type: 'button', text: model.empty.action }),
      ]),
    ]);
  } else {
    const thead = v('thead', {}, [
      v('tr', {}, [
        v('th', { scope: 'col', class: 'col-param', text: '参数' }),
        v('th', { scope: 'col', class: 'col-value num', text: '数值' }),
        v('th', { scope: 'col', class: 'col-ref', text: '序列 · 层' }),
        v('th', { scope: 'col', class: 'col-gran', text: '证据粒度' }),
      ]),
    ]);
    const bodyRows = model.rows.map((row) => rowNode(row, row.granularity));
    body = v('div', { class: 'panel__body' }, [
      v('table', { class: 'table table--entries' }, [thead, v('tbody', {}, bodyRows)]),
      v('div', { class: 'entries__summary', text: model.message }),
    ]);
  }

  return v('section', { class: 'panel app-main__entries', 'aria-label': '方案条目列' }, [
    head,
    toolbar,
    body,
  ]);
}

/* -------------------------------------------------------------------------- */
/* 跳转决策（点行 → 视口定位）                                                   */
/* -------------------------------------------------------------------------- */

/** 跳转接口的载荷（与服务端 `measurements/jump.ts` 的解析结果一致）。 */
export interface JumpResolutionPayload {
  measurement_id: string;
  granularity: PlanEntryGranularity;
  granularity_label: string;
  series_instance_uid: string | null;
  frame_number: number | null;
  displayed: boolean;
  archive_ready: boolean;
  issues: Array<{ code: string; severity: 'error' | 'warning' | 'notice'; message: string }>;
  note: string;
  suggested_action: string;
}

/** 跳转动作类型。 */
export type PlanEntriesJumpKind = 'goto_layer' | 'goto_series' | 'explain';

/** 跳转动作（纯判定，可单测）。 */
export interface PlanEntriesJumpAction {
  kind: PlanEntriesJumpKind;
  /** 要定位的序列 UID。 */
  series_instance_uid: string | null;
  /** 要定位的层号；序列级为 null。 */
  frame_number: number | null;
  /** 面向用户的一句话。 */
  message: string;
  /** 下一步动作。 */
  action: string;
  /** 语义色调。 */
  tone: 'info' | 'warning' | 'danger';
}

/**
 * 把跳转接口的结论翻成界面动作。
 *
 * 判定顺序（先说不行的理由，再谈定位）：
 * 1. 归档未就绪 → 解释（危险色）：这条依据本身不可信，先处理归档；
 * 2. 待补（没绑上序列/实例） → 解释（危险色）；
 * 3. 序列级（缺层号） → 定位到**序列**，并说明精度降级；
 * 4. 序列不在当前模板视口里 → 解释（提醒色），不跳到空白视口；
 * 5. 其余 → 定位到具体层。
 */
export function planEntriesJumpAction(resolution: JumpResolutionPayload): PlanEntriesJumpAction {
  const seriesUid = resolution.series_instance_uid;
  const frameNumber = resolution.frame_number ?? null;

  if (!resolution.archive_ready) {
    const errorIssue = resolution.issues.find((issue) => issue.severity === 'error');
    return {
      kind: 'explain',
      series_instance_uid: seriesUid,
      frame_number: frameNumber,
      message: errorIssue?.message ?? resolution.note,
      action: resolution.suggested_action || '请先确认归档是否已完成，暂不按该序列做测量',
      tone: 'danger',
    };
  }

  if (resolution.granularity === 'unbound') {
    return {
      kind: 'explain',
      series_instance_uid: seriesUid,
      frame_number: frameNumber,
      message: resolution.note || '这条测量没有绑定到任何影像序列，无法定位',
      action: resolution.suggested_action || '请重新在影像上量一次，或让信息科补齐序列引用',
      tone: 'danger',
    };
  }

  if (resolution.granularity === 'series') {
    return {
      kind: 'goto_series',
      series_instance_uid: seriesUid,
      frame_number: null,
      message: resolution.note || '该测量缺层号，只能定位到序列',
      action: resolution.suggested_action || '补上层号后，定位精度才能回到实例级',
      tone: 'warning',
    };
  }

  if (!resolution.displayed) {
    const issue = resolution.issues.find((item) => item.code === 'SERIES_NOT_IN_TEMPLATE');
    return {
      kind: 'explain',
      series_instance_uid: seriesUid,
      frame_number: frameNumber,
      message: issue?.message ?? resolution.note,
      action: resolution.suggested_action || '请在台次详情中改用含该序列的排版',
      tone: 'warning',
    };
  }

  return {
    kind: 'goto_layer',
    series_instance_uid: seriesUid,
    frame_number: frameNumber,
    message: resolution.note || `可定位到序列 ${seriesUid ?? ''} 的第 ${frameNumber ?? '-'} 层`,
    action: resolution.suggested_action || '',
    tone: 'info',
  };
}

/* -------------------------------------------------------------------------- */
/* 装配（DOM 层）                                                               */
/* -------------------------------------------------------------------------- */

/** 装配选项。 */
export interface PlanEntriesOptions {
  /** 取当前选中的台次。 */
  getCase: () => { case_id: string; encounter_no: string; body_part?: string; operation_level?: string; dept_code?: string } | null;
  /** 取台次筛选项（供「按台次」下拉用）。 */
  getCaseOptions: () => PlanEntriesFilterOption[];
  /** 切换台次（点台次下拉时回调）。 */
  onSelectCase?: (caseId: string) => void;
  /** 视口定位（点条目行时回调）。 */
  gotoLayer?: (target: { seriesUid: string; frameNumber: number | null; measurementId: string }) => Promise<boolean> | boolean;
  /** 当前登录工号（保存草稿要留一行「谁存的」）。 */
  getActor?: () => string;
  /** 当前台次的方案版本号（导出方案卡用；没有版本时导出按钮不可用）。 */
  getPlanVersion?: () => number | null;
  /** 保存草稿成功后回调（主屏据此刷新台次板上的版本号与徽标）。 */
  onDraftSaved?: (result: { plan_version: number; entry_count: number }) => void;
  /** fetch 实现（默认用全局 fetch）。 */
  fetchImpl?: typeof fetch;
}

/** 方案条目列控制器。 */
export interface PlanEntriesController {
  /** 面板元素。 */
  element: HTMLElement;
  /** 重新取数（台次切换或筛选变化后调用）。 */
  refresh: () => void;
}

/**
 * 挂载方案条目列。
 *
 * 控制器负责：取数 → 建模 → 渲染 → 挂事件。
 * 渲染与事件分离：事件用**事件委托**挂在面板上，重绘后不必重新挂一遍。
 */
export function mountPlanEntries(options: PlanEntriesOptions): PlanEntriesController {
  const fetchImpl = options.fetchImpl ?? ((globalThis as unknown as { fetch: typeof fetch }).fetch);
  const panel = h('section', { class: 'panel app-main__entries', 'aria-label': '方案条目列' });
  const notice = h('div', { class: 'entries__notice', hidden: true });
  const toast = h('div', { class: 'toast', hidden: true, role: 'status', 'aria-live': 'polite' });

  let payload: PlanEntriesPayload | null = null;
  let loading = true;
  let error: string | null = null;
  let applied = { series_uid: '', tool: '' };
  /** 草稿徽标状态（保存草稿后当场切换）。 */
  let draft: DraftBadgeState = { label: '未保存', tone: 'muted', planVersion: null };
  /** 保存草稿进行中（按钮转忙，禁重复点）。 */
  let savingDraft = false;

  /** 渲染一帧。 */
  function render(): void {
    const model = buildPlanEntriesModel(payload, {
      loading,
      error,
      caseOptions: options.getCaseOptions(),
      applied,
      draft,
    });
    const node = mountVNode(renderPlanEntries(model)) as HTMLElement;
    // 渲染结果是一整块面板；控制器持有的是外层面板，
    // 所以取渲染结果的子节点填进外层——不出现「面板套面板」。
    panel.replaceChildren(...Array.from(node.childNodes), notice, toast);
  }

  /** 取一次载荷。 */
  async function load(): Promise<void> {
    const current = options.getCase();
    if (!current) {
      payload = null;
      loading = false;
      error = null;
      render();
      return;
    }
    loading = true;
    error = null;
    render();
    try {
      const response = await fetchImpl(`/api/v1/plan-entries?${planEntriesQuery(current.case_id, applied)}`, {
        headers: { accept: 'application/json' },
      });
      if (!response.ok) {
        throw new Error(`方案条目接口返回 HTTP ${response.status}`);
      }
      const body = (await response.json()) as PlanEntriesPayload;
      payload = body;
      loading = false;
      error = null;
    } catch (cause) {
      payload = null;
      loading = false;
      error = cause instanceof Error ? cause.message : String(cause);
    }
    render();
  }

  /** 弹一条提示（写操作反馈）。 */
  function showToast(text: string): void {
    toast.textContent = text;
    toast.hidden = false;
    window.setTimeout(() => {
      toast.hidden = true;
    }, 2400);
  }

  /** 在面板里显示一条说明（定位失败时的原因）。 */
  function showNotice(text: string, tone: 'info' | 'warning' | 'danger'): void {
    notice.textContent = text;
    notice.className = `entries__notice entries__notice--${tone}`;
    notice.hidden = false;
  }

  /** 复制一段文本到剪贴板。 */
  async function copyText(text: string): Promise<void> {
    try {
      await navigator.clipboard?.writeText(text);
      showToast('已复制序列 UID 与层号');
    } catch {
      showToast('复制失败：请手动选中序列 UID 复制');
    }
  }

  /**
   * 保存草稿：把本台次当前量到的测量登记成一版**草稿**方案。
   *
   * 草稿不写回排台业务系统（挂回只有「术者本人确认」那一条路），
   * 但它让「量完能存下来、讨论时有东西可指」这两件事成立。
   * 保存成功 → 徽标切到「草稿 vN」；失败 → 徽标不动，提示说清原因。
   */
  async function saveDraft(): Promise<void> {
    const current = options.getCase();
    if (!current) {
      showToast('保存草稿未成功：还没选中台次');
      return;
    }
    if (savingDraft) return;
    savingDraft = true;
    const button = panel.querySelector('[data-role="save-draft"]') as HTMLButtonElement | null;
    if (button) {
      button.setAttribute('aria-busy', 'true');
      button.disabled = true;
    }
    try {
      const response = await fetchImpl(
        `/api/v1/cases/${encodeURIComponent(current.case_id)}/plans/draft`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ actor_code: options.getActor?.() ?? '' }),
        },
      );
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        message?: string;
        plan_version?: number;
        status_label?: string;
        entry_count?: number;
        duplicate?: boolean;
      };
      if (!response.ok || body.ok !== true) {
        showToast(`保存草稿未成功：${body.message ?? body.error ?? `HTTP ${response.status}`}`);
        return;
      }
      draft = {
        label: body.duplicate ? `${body.status_label ?? '草稿'}（未改动）` : (body.status_label ?? '草稿'),
        tone: 'draft',
        planVersion: body.plan_version ?? null,
      };
      showToast(
        body.duplicate
          ? `草稿未改动：第 ${body.plan_version} 版仍是同一份内容`
          : `草稿已保存：第 ${body.plan_version} 版（${body.entry_count ?? 0} 条条目）`,
      );
      if (typeof body.plan_version === 'number') {
        options.onDraftSaved?.({
          plan_version: body.plan_version,
          entry_count: body.entry_count ?? 0,
        });
      }
    } catch (cause) {
      showToast(`保存草稿失败：${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      savingDraft = false;
      render();
    }
  }

  /**
   * 导出方案卡：跳到服务端渲染的导出页。
   *
   * 导出页在**服务端**渲染（含三方签字位与脱敏开关），前端不自己拼一份——
   * 含明细的那一版必须由服务端判定并留审计。
   */
  function exportPlanCard(): void {
    const current = options.getCase();
    if (!current) {
      showToast('导出方案卡前先选中台次');
      return;
    }
    const version = options.getPlanVersion?.() ?? null;
    if (version === null) {
      showToast('还没有可导出的版本：先保存草稿，再导出方案卡');
      return;
    }
    showToast('正在打开方案卡导出页…');
    const url = `/api/v1/cases/${encodeURIComponent(current.case_id)}/plans/${version}/plan-card`;
    if (typeof window !== 'undefined' && typeof window.location?.assign === 'function') {
      window.location.assign(url);
    }
  }

  /** 点一行 → 走跳转接口 → 视口定位。 */
  async function jumpTo(row: PlanEntryRowView): Promise<void> {
    const current = options.getCase();
    if (!current) return;
    const search = new URLSearchParams();
    if (current.body_part) search.set('body_part', current.body_part);
    if (current.operation_level) search.set('level', current.operation_level);
    if (current.dept_code) search.set('dept', current.dept_code);
    const suffix = search.toString();
    try {
      const response = await fetchImpl(
        `/api/v1/measurements/${encodeURIComponent(row.measurement_id)}/jump${suffix ? `?${suffix}` : ''}`,
        { headers: { accept: 'application/json' } },
      );
      if (!response.ok) {
        showNotice(`跳不动：跳转接口返回 HTTP ${response.status}`, 'danger');
        return;
      }
      const resolution = (await response.json()) as JumpResolutionPayload;
      const action = planEntriesJumpAction(resolution);
      if (action.kind === 'explain') {
        showNotice(`${action.message}${action.action ? `。${action.action}` : ''}`, action.tone);
        return;
      }
      if (!action.series_instance_uid) {
        showNotice('跳不动：这条测量没有绑定序列', 'danger');
        return;
      }
      const moved = await options.gotoLayer?.({
        seriesUid: action.series_instance_uid,
        frameNumber: action.frame_number,
        measurementId: row.measurement_id,
      });
      if (moved === false) {
        showNotice('跳不动：当前视口里没有这条测量所在的序列', 'warning');
        return;
      }
      showNotice(action.message, action.tone);
    } catch (cause) {
      showNotice(`跳不动：${cause instanceof Error ? cause.message : String(cause)}`, 'danger');
    }
  }

  // 事件委托：重绘后不必重新挂监听。
  panel.addEventListener('change', (event) => {
    const target = event.target as HTMLSelectElement | null;
    if (!target || !target.id) return;
    if (target.id === 'entries-case-filter') {
      const caseId = target.value;
      if (caseId !== '' && caseId !== options.getCase()?.case_id) {
        options.onSelectCase?.(caseId);
      }
      return;
    }
    if (target.id === 'entries-series-filter') {
      applied = { ...applied, series_uid: target.value };
      void load();
      return;
    }
    if (target.id === 'entries-tool-filter') {
      applied = { ...applied, tool: target.value };
      void load();
    }
  });

  panel.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    const saveButton = target?.closest('[data-role="save-draft"]') as HTMLElement | null;
    if (saveButton) {
      event.stopPropagation();
      void saveDraft();
      return;
    }
    const exportButton = target?.closest('[data-role="export-plan-card"]') as HTMLElement | null;
    if (exportButton) {
      event.stopPropagation();
      exportPlanCard();
      return;
    }
    const copyButton = target?.closest('[data-copy-ref]') as HTMLElement | null;
    if (copyButton) {
      event.stopPropagation();
      const measurementId = copyButton.getAttribute('data-copy-ref');
      const row = payload?.rows.find((item) => item.measurement_id === measurementId);
      if (row) {
        const view = toRowView(row);
        void copyText(view.copy_text);
      }
      return;
    }
    const rowEl = target?.closest('tr[data-measurement-id]') as HTMLElement | null;
    if (!rowEl) return;
    const measurementId = rowEl.getAttribute('data-measurement-id');
    if (!measurementId) return;
    const view = payload?.rows
      .filter((item) => item.measurement_id === measurementId)
      .map(toRowView)[0];
    if (view) void jumpTo(view);
  });

  panel.addEventListener('keydown', (event) => {
    const keyboard = event as KeyboardEvent;
    if (keyboard.key !== 'Enter' && keyboard.key !== ' ') return;
    const target = keyboard.target as HTMLElement | null;
    const rowEl = target?.closest('tr[data-measurement-id]') as HTMLElement | null;
    if (!rowEl) return;
    keyboard.preventDefault();
    const measurementId = rowEl.getAttribute('data-measurement-id');
    const view = payload?.rows
      .filter((item) => item.measurement_id === measurementId)
      .map(toRowView)[0];
    if (view) void jumpTo(view);
  });

  void load();

  return {
    element: panel,
    refresh: () => void load(),
  };
}
