/**
 * 台次板：视图模型与渲染（纯函数，无 DOM 依赖）。
 *
 * 这一层只做两件事：
 *
 * 1. **把服务端载荷翻译成界面能直接渲染的模型**（`buildCaseBoardModel`）；
 * 2. **把模型渲染成一棵虚拟节点树**（`renderCaseBoard`）。
 *
 * 为什么徽标文案不在这里写：徽标的**判定**在服务端
 * （`server/src/domain/caseBadge.ts`），界面只负责把服务端给的
 * `label` / `tone` / `rule_id` 原样渲染出来。这样「界面上写着已写回」
 * 与「服务端判定为已写回」永远是同一句话——不会出现两套说法。
 *
 * 顶部的**数据源标注**与**最后成功刷新时间**也来自服务端载荷：
 * 界面不自己猜「现在读的是哪一路」。
 */

import { ICON_PATHS, type IconName } from './icons.ts';
import { v, type VNode } from './vdom.ts';

/* -------------------------------------------------------------------------- */
/* 载荷类型（与服务端 server/src/web/caseBoard.ts 一一对应）                     */
/* -------------------------------------------------------------------------- */

/** 徽标六态：五个进度态 + 已取消。 */
export type CaseBadgeState =
  | 'not_started'
  | 'measuring'
  | 'pending_confirm'
  | 'written_back'
  | 'write_failed'
  | 'cancelled';

/** 徽标语义色调。 */
export type CaseBadgeTone = 'info' | 'success' | 'warning' | 'danger' | 'muted';

/** 服务端给出的徽标（判定结果，界面原样渲染）。 */
export interface CaseBoardBadge {
  state: CaseBadgeState;
  label: string;
  tone: CaseBadgeTone;
  basis: string;
  note: string;
  receipt_driven: boolean;
  rule_id: string;
}

/** 行上的归档状态。 */
export interface CaseBoardArchive {
  readiness: 'ready' | 'not_ready' | 'no_archive' | 'unknown';
  badge: string;
  tone: 'info' | 'warning' | 'danger' | 'muted';
  note: string;
}

/** 台次板的一行。 */
export interface CaseBoardRow {
  case_id: string;
  encounter_no: string;
  body_part: string;
  scheduled_at: string;
  scheduled_time: string;
  surgeon_code: string;
  surgeon_name: string;
  dept_code: string;
  operation_level: string;
  case_status: string;
  case_status_label: string;
  badge: CaseBoardBadge;
  plan_version: number | null;
  plan_status: string | null;
  plan_status_label: string | null;
  entry_count: number;
  archive: CaseBoardArchive;
  note: string;
}

/** 台次板载荷。 */
export interface CaseBoardPayload {
  ok: boolean;
  source: string | null;
  source_label: string;
  refreshed_at: string | null;
  fetched_at: string | null;
  range: { from: string; to: string };
  day: string;
  cases: CaseBoardRow[];
  degraded: Array<{ row_number: number; code: string; reason: string }>;
  degraded_count: number;
  source_restricted: boolean;
  restriction: { code: string; badge: string; message: string; action: string } | null;
  unreachable: { since: string; message: string; badge: string; tone: 'danger' | 'warning' } | null;
  attempts: Array<{ source: string; ok: boolean; detail: string; duration_ms: number }>;
  case_count: number;
}

/* -------------------------------------------------------------------------- */
/* 视图模型                                                                    */
/* -------------------------------------------------------------------------- */

/** 台次板的界面状态。 */
export type CaseBoardState = 'loading' | 'ready' | 'empty' | 'error' | 'unreachable';

/** 一行在界面上的样子。 */
export interface CaseBoardRowView {
  case_id: string;
  body_part: string;
  scheduled_time: string;
  surgeon_label: string;
  badge: CaseBoardBadge;
  /** 徽标的 CSS 类名（`badge--<tone>`）。 */
  badge_class: string;
  archive: CaseBoardArchive;
  /** 该行是否选中。 */
  selected: boolean;
  /** 该行是否可点（已取消的台次不可点）。 */
  interactive: boolean;
}

/** 台次板视图模型。 */
export interface CaseBoardModel {
  state: CaseBoardState;
  /** 顶部数据源标注。 */
  source_label: string;
  /** 最后成功刷新时间的显示文案。 */
  refreshed_label: string;
  /** 数据源不可达时的标注（不可达时才有）。 */
  unreachable: { since_label: string; message: string; badge: string } | null;
  /** 台次行。 */
  rows: CaseBoardRowView[];
  /** 台次条数。 */
  case_count: number;
  /** 降级行条数（顶部提示用）。 */
  degraded_count: number;
  /** 空态（今天没有台次）。 */
  empty: { title: string; hint: string; action: string } | null;
  /** 错误态（接口本身调不通；三段：错误码 + 降级说明 + 已发生的动作）。 */
  error: { code: string; title: string; hint: string } | null;
  /** 加载态。 */
  loading: boolean;
  /** 加载态里可复制的请求串（信息科定位用）。 */
  request_url: string;
}

/** 徽标色调 → CSS 类名。 */
export function badgeClass(tone: string): string {
  return `badge--${tone}`;
}

/** 把 ISO 时间显示成 `HH:mm:ss`（界面上一眼能看出新鲜度）。 */
export function clockLabel(iso: string | null): string {
  if (!iso) return '—';
  const match = /T(\d{2}:\d{2}:\d{2})/.exec(iso);
  return match?.[1] ?? iso;
}

/** 把 ISO 时间显示成 `MM-DD HH:mm`（跨天时能看出来）。 */
export function stampLabel(iso: string | null): string {
  if (!iso) return '—';
  const match = /T(\d{2}:\d{2})/.exec(iso);
  const dayMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!match || !dayMatch) return iso;
  return `${dayMatch[2]}-${dayMatch[3]} ${match[1]}`;
}

/**
 * 把服务端载荷翻译成视图模型。
 *
 * 状态判定顺序：
 * 1. `loading` —— 还没取到；
 * 2. `error` —— 取数接口本身调不通（本产品的程序问题）；
 * 3. `unreachable` —— 取到了，但**所有来源都不可达**（业务状态：信息科还没开权限）；
 * 4. `empty` —— 取到了，且今天确实没有台次；
 * 5. `ready` —— 有台次可看。
 */
export function buildCaseBoardModel(
  payload: CaseBoardPayload | null,
  options: {
    loading?: boolean;
    error?: string | null;
    selectedCaseId?: string | null;
    /** 加载态里可复制的请求串。 */
    requestUrl?: string;
  } = {},
): CaseBoardModel {
  const selectedId = options.selectedCaseId ?? null;
  const base: CaseBoardModel = {
    state: 'loading',
    source_label: '（读取中）',
    refreshed_label: '—',
    unreachable: null,
    rows: [],
    case_count: 0,
    degraded_count: 0,
    empty: null,
    error: null,
    loading: options.loading === true,
    request_url: options.requestUrl ?? '/api/v1/cases',
  };

  if (options.error) {
    return {
      ...base,
      state: 'error',
      loading: false,
      error: {
        code: 'CASE_BOARD_FETCH_FAILED',
        title: '台次板取数失败',
        hint: options.error,
      },
    };
  }

  if (!payload) {
    return base;
  }

  const rows: CaseBoardRowView[] = payload.cases.map((row) => ({
    case_id: row.case_id,
    body_part: row.body_part,
    scheduled_time: row.scheduled_time,
    surgeon_label: row.surgeon_name || row.surgeon_code || '—',
    badge: row.badge,
    badge_class: badgeClass(row.badge.tone),
    archive: row.archive,
    selected: row.case_id === selectedId,
    interactive: row.case_status !== 'cancelled',
  }));

  const unreachable = payload.unreachable
    ? {
        since_label: stampLabel(payload.unreachable.since),
        message: payload.unreachable.message,
        badge: payload.unreachable.badge,
      }
    : null;

  const state: CaseBoardState = !payload.ok
    ? 'unreachable'
    : payload.cases.length === 0
      ? 'empty'
      : 'ready';

  return {
    state,
    source_label: payload.source_label,
    refreshed_label: payload.refreshed_at
      ? `${clockLabel(payload.refreshed_at)} 刷新`
      : '尚未成功刷新过',
    unreachable,
    rows,
    case_count: payload.case_count,
    degraded_count: payload.degraded_count,
    empty:
      state === 'empty'
        ? {
            title: '今天没有排台',
            hint: '排台系统当天没有这台手术的台次记录；请确认排台是否已发布，或切换到别的排台日。',
            action: '确认排台是否已发布',
          }
        : null,
    error: null,
    loading: false,
  };
}

/* -------------------------------------------------------------------------- */
/* 渲染                                                                        */
/* -------------------------------------------------------------------------- */

/** 线性图标节点（内联 SVG，非 emoji、非位图）。 */
function iconNode(name: IconName, size = 14): VNode {
  return v('svg', {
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
}

/** 图标节点的原始 SVG 片段（图标集是代码里写死的常量）。 */
function iconRaw(name: IconName): string {
  return ICON_PATHS[name];
}

/** 徽标节点：颜色 + 图标 + 文字三者同时出现（不靠颜色单独承载含义）。 */
function badgeNode(label: string, tone: string, icon: IconName, title?: string): VNode {
  const svg = iconNode(icon);
  svg.raw = iconRaw(icon);
  return v('span', { class: `badge ${badgeClass(tone)}`, title: title ?? label }, [
    v('span', { class: 'badge__icon' }, [svg]),
    label,
  ]);
}

/** 六个徽标态各自的图标（与 `web/src/icons.ts` 同一套图标，不另画一套）。 */
const BADGE_ICONS: Record<CaseBadgeState, IconName> = {
  not_started: 'dot',
  measuring: 'activity',
  pending_confirm: 'clock',
  written_back: 'check',
  write_failed: 'alert',
  cancelled: 'close',
};

/** 行里的状态格。 */
function statusCell(row: CaseBoardRowView): VNode {
  const badge = badgeNode(
    row.badge.label,
    row.badge.tone,
    BADGE_ICONS[row.badge.state] ?? 'dot',
    `${row.badge.basis}${row.badge.note ? `｜${row.badge.note}` : ''}`,
  );
  return v('td', { class: 'col-status' }, [badge]);
}

/**
 * 归档异常的提示行（跨列）。
 *
 * 为什么用提示行而不是再加一列：台次板只有 300px 宽，
 * 「状态徽标」四个字（如「写回失败」）本身就要占掉 100px；
 * 再塞一列归档徽标，台次号就被挤到截断。
 * 而归档异常**本来就是少数**——用一行跨列的提示把话说全
 * （本次住院没有可调起的归档影像，请确认检查是否已完成归档），
 * 正常的行不必占位，行高仍是 32px。
 */
function archiveNoteRow(row: CaseBoardRowView): VNode | null {
  if (row.archive.readiness !== 'no_archive' && row.archive.readiness !== 'not_ready') {
    return null;
  }
  const icon = iconNode('alert');
  icon.raw = iconRaw('alert');
  return v('tr', { class: 'table__note-row' }, [
    v('td', { colspan: '3' }, [
      v('span', { class: 'notice' }, [
        v('span', { class: 'notice__icon' }, [icon]),
        row.archive.note,
      ]),
    ]),
  ]);
}

/** 一行台次。 */
function rowNode(row: CaseBoardRowView): VNode {
  return v(
    'tr',
    {
      class: row.selected ? 'table__row table__row--selected' : 'table__row',
      'data-case-id': row.case_id,
      'data-interactive': row.interactive ? 'true' : 'false',
      tabindex: '0',
      'aria-selected': row.selected ? 'true' : 'false',
      'aria-disabled': row.interactive ? 'false' : 'true',
      title: `${row.badge.basis}｜术者 ${row.surgeon_label}｜归档 ${row.archive.badge}`,
    },
    [
      v('td', { class: 'table__cell--stack' }, [
        v('span', { class: 'table__cell--id', text: row.case_id, title: row.case_id }),
        v('span', { class: 'table__cell--sub', text: row.body_part, title: row.body_part }),
      ]),
      v('td', { class: 'num', text: row.scheduled_time }),
      statusCell(row),
    ],
  );
}

/** 来源标注条：当前数据源 + 最后成功刷新时间 + 降级行数。 */
function sourceBar(model: CaseBoardModel): VNode {
  const sourceIcon = iconNode('clipboard');
  sourceIcon.raw = iconRaw('clipboard');
  const warningIcon = iconNode('alert');
  warningIcon.raw = iconRaw('alert');

  return v('div', { class: 'panel__source' }, [
    v('span', { class: 'chip' }, [
      v('span', { class: 'badge__icon' }, [sourceIcon]),
      `数据源：${model.source_label}`,
    ]),
    v('span', { class: 'chip', text: `最后刷新 ${model.refreshed_label}` }),
    model.degraded_count > 0
      ? v('span', { class: 'chip chip--warning' }, [
          v('span', { class: 'badge__icon' }, [warningIcon]),
          `${model.degraded_count} 行降级`,
        ])
      : null,
  ].filter((item): item is VNode => item !== null));
}

/**
 * 渲染台次板面板。
 *
 * 结构（uis/UI_BASELINE「一屏一个主角」）：面板头 → 来源标注条 → 工具条 → 表格。
 * 表格是核查类产品的主界面：粘性表头、行悬停、数值右对齐 + tabular-nums。
 */
export function renderCaseBoard(model: CaseBoardModel): VNode {
  const head = v('div', { class: 'panel__head' }, [
    v('span', { class: 'panel__title', text: '今日台次' }),
    v('span', { class: 'panel__count', text: `${model.case_count} 台` }),
  ]);

  const toolbar = v('div', { class: 'panel__toolbar' }, [
    v('label', { class: 'field', for: 'case-filter' }, [
      v('span', { class: 'field__label', text: '筛选台次' }),
      v('input', {
        class: 'input',
        id: 'case-filter',
        type: 'search',
        placeholder: '台次号 / 部位 / 术者',
        autocomplete: 'off',
      }),
    ]),
  ]);

  let body: VNode;
  if (model.loading) {
    // 加载态：骨架屏 + 说明 + 一行可复制的请求串（信息科定位用）。
    body = v('div', { class: 'panel__body' }, [
      v('div', { class: 'state-loading' }, [
        v('span', { class: 'skeleton-line', 'aria-hidden': 'true' }),
        v('span', { class: 'skeleton-line', 'aria-hidden': 'true' }),
        v('span', { class: 'skeleton-line', 'aria-hidden': 'true' }),
        v('span', { class: 'state-loading__caption', text: '正在读取排台台次…' }),
        v('span', { class: 'state-loading__request' }, [
          v('span', { class: 'state-loading__request-label', text: '正在请求' }),
          v('code', { class: 'mono state-loading__request-url', text: model.request_url }),
        ]),
      ]),
    ]);
  } else if (model.error) {
    body = v('div', { class: 'panel__body' }, [
      v('div', { class: 'state-error' }, [
        v('span', { class: 'state-error__icon' }, [iconRawNode('alert')]),
        v('span', { class: 'state-error__code mono', text: model.error.code }),
        v('span', { class: 'state-error__title', text: model.error.title }),
        v('span', { class: 'state-error__part' }, [
          v('span', { class: 'state-error__part-label', text: '已发生的动作' }),
          v('span', {
            class: 'state-error__part-text',
            text: '台次板没有刷新出来；本次没有新建、也没有改动任何台次记录。',
          }),
        ]),
        v('span', { class: 'state-error__part' }, [
          v('span', { class: 'state-error__part-label', text: '下一步' }),
          v('span', { class: 'state-error__part-text', text: model.error.hint }),
        ]),
        v('button', { class: 'btn', type: 'button', text: '重试读取台次' }),
      ]),
    ]);
  } else if (model.unreachable) {
    body = v('div', { class: 'panel__body' }, [
      v('div', { class: 'state-error' }, [
        v('span', {
          class: 'state-error__code mono',
          text: `数据源不可达（自 ${model.unreachable.since_label}）`,
        }),
        v('span', { class: 'state-error__title', text: model.unreachable.message }),
        v('span', { class: 'state-error__part' }, [
          v('span', { class: 'state-error__part-label', text: '已发生的动作' }),
          v('span', {
            class: 'state-error__part-text',
            text: `台次板显示的是上一次成功取到的数据（徽标：${model.unreachable.badge}）；本次没有改动任何台次记录。`,
          }),
        ]),
        v('span', { class: 'state-error__part' }, [
          v('span', { class: 'state-error__part-label', text: '下一步' }),
          v('span', {
            class: 'state-error__part-text',
            text: '请按提示联系信息科处理，或改走其它取数来源。',
          }),
        ]),
        v('button', { class: 'btn', type: 'button', text: '重试读取台次' }),
      ]),
    ]);
  } else if (model.empty) {
    body = v('div', { class: 'panel__body' }, [
      v('div', { class: 'state-empty' }, [
        v('span', { class: 'state-empty__title', text: model.empty.title }),
        v('span', { class: 'state-empty__hint', text: model.empty.hint }),
        v('button', { class: 'btn', type: 'button', text: model.empty.action }),
      ]),
    ]);
  } else {
    const thead = v('thead', {}, [
      v('tr', {}, [
        v('th', { scope: 'col', class: 'col-id', text: '台次' }),
        v('th', { scope: 'col', class: 'col-time num', text: '时间' }),
        v('th', { scope: 'col', class: 'col-status', text: '状态' }),
      ]),
    ]);
    // 台次行 + 归档异常提示行交替：异常行紧跟在这一台下面，说清「这一台怎么了」。
    const bodyRows: VNode[] = [];
    for (const row of model.rows) {
      bodyRows.push(rowNode(row));
      const note = archiveNoteRow(row);
      if (note) bodyRows.push(note);
    }
    body = v('div', { class: 'panel__body' }, [
      v('table', { class: 'table table--cases' }, [thead, v('tbody', {}, bodyRows)]),
    ]);
  }

  return v('section', { class: 'panel panel--cases', 'aria-label': '今日台次板' }, [
    head,
    sourceBar(model),
    toolbar,
    body,
  ]);
}

/** 错误态用的大号图标节点。 */
function iconRawNode(name: IconName): VNode {
  const svg = iconNode(name, 20);
  svg.raw = iconRaw(name);
  return svg;
}
