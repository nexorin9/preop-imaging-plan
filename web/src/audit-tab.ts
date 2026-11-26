/**
 * 审计调阅页签：审计时间线 + 方案版本链（T54）。
 *
 * 质控与内审问的是四句话：
 *   「某台次的方案是什么时候、由谁确认的、依据哪条序列、哪一版？」
 * 这一页签把这四句话变成**一屏能看完的两张表**：
 *
 * 1. **审计时间线**（倒序，最近在前）：时间 / 动作 / 触发人 / 状态变化 /
 *    依据序列 / 版本 / 依据条款。序列引用带可点回的定位串。
 * 2. **方案版本链**：版本 / 状态 / 确认人 / 条目数 / 写回回执。
 *
 * 纪律：
 * - **倒序**：调阅的人问得最多的是「最近发生了什么」，正序适合讲故事、
 *   不适合查账。顺序由服务端给（`server/src/web/audit.ts` 的 `order: 'desc'`），
 *   界面不自己重排。
 * - **界面不重算**：依据指针、状态标签、粒度文案全部由服务端下发，
 *   界面原样渲染。界面另写一套措辞，审计导出与界面就对不上了。
 * - **三态齐备**：加载（骨架 + 一行可复制的请求串）/ 空（这一台还没有留痕，
 *   并给下一步动作）/ 错（错误码 + 降级说明 + 已发生的动作）。
 * - 图标一律内联 SVG，emoji 不得作图标。
 */

import { h } from './dom.ts';
import { ICON_PATHS } from './icons.ts';
import { emptyState, loadingCaption } from './ui-states.ts';
import { mountVNode, v, type VNode } from './vdom.ts';

/* -------------------------------------------------------------------------- */
/* 载荷类型（与服务端 server/src/web/audit.ts 一一对应）                          */
/* -------------------------------------------------------------------------- */

/** 审计时间线上的一条。 */
export interface AuditTimelineRow {
  audit_id: number;
  case_id: string;
  created_at: string;
  actor: string;
  actor_role: string | null;
  action: string;
  action_label: string;
  event: string;
  event_label: string;
  from_status: string | null;
  to_status: string | null;
  transition_label: string;
  plan_version: number | null;
  version_label: string;
  series_refs: Array<{ label: string; archive_ref: string; granularity_label: string }>;
  series_ref_text: string;
  basis_refs: Array<{ rule_id: string; pointer: string }>;
  basis_text: string;
  receipt_code: string | null;
  receipt_status: number | null;
  idempotency_key: string | null;
  note: string | null;
  summary: string;
}

/** 版本链上的一版。 */
export interface AuditVersionRow {
  plan_version: number;
  kind: string;
  status: string | null;
  status_label: string;
  confirmed_by: string | null;
  confirmed_at: string | null;
  entry_count: number;
  idempotency_key: string;
  created_at: string;
  created_by: string;
  writeback_label: string;
  receipts: Array<{ receipt_code: string | null; receipt_status: number | null; event_label: string }>;
}

/** 台次审计载荷。 */
export interface AuditTrailPayload {
  case_id: string;
  count: number;
  order?: string;
  timeline: AuditTimelineRow[];
  version_chain: AuditVersionRow[];
  series_refs: Array<{ label: string; archive_ref: string }>;
  basis_refs: Array<{ rule_id: string; pointer: string }>;
  actors: string[];
  actions: string[];
}

/* -------------------------------------------------------------------------- */
/* 视图模型                                                                     */
/* -------------------------------------------------------------------------- */

/** 审计页签的界面状态。 */
export type AuditTabState = 'loading' | 'ready' | 'empty' | 'error';

/** 时间线上的一行（界面直接渲染）。 */
export interface AuditTimelineView {
  audit_id: number;
  /** 时间（`YYYY-MM-DD HH:mm`，本地时间）。 */
  time_text: string;
  /** 动作类别（中文）。 */
  action_label: string;
  /** 具体事件（中文）。 */
  event_label: string;
  /** 触发人（工号）。 */
  actor: string;
  /** 状态变化（无变化则空串）。 */
  transition_label: string;
  /** 版本（中文，如「第 2 版」）。 */
  version_label: string;
  /** 依据序列（一行；无则「—」）。 */
  series_text: string;
  /** 依据条款指针（一行；无则「—」）。 */
  basis_text: string;
  /** 备注（无则空串）。 */
  note: string;
  /** 整行摘要（给屏幕阅读器与 tooltip）。 */
  summary: string;
  /** 序列引用的可点回定位串（空数组 = 没有可点回的引用）。 */
  archive_refs: string[];
}

/** 版本链上的一行。 */
export interface AuditVersionView {
  plan_version: number;
  status_label: string;
  confirmed_by: string;
  entry_count: number;
  writeback_label: string;
  idempotency_key: string;
}

/** 审计页签的视图模型。 */
export interface AuditTabModel {
  state: AuditTabState;
  case_id: string;
  /** 时间线（倒序）。 */
  timeline: AuditTimelineView[];
  /** 版本链（新版本在前）。 */
  versions: AuditVersionView[];
  /** 时间线行数。 */
  count: number;
  /** 出现过的操作人。 */
  actors: string[];
  /** 加载态要显示的请求串。 */
  request_text: string;
  /** 错态：错误码。 */
  error_code: string;
  /** 错态：降级说明。 */
  error_hint: string;
  /** 错态：已发生的动作。 */
  error_done: string;
}

/**
 * 时间显示：`2026-11-24T09:00:00+08:00` → `2026-11-24 09:00`。
 *
 * 纸面上看到的都是本地时间；直接把 ISO 串贴到表里，术者会以为日期错了。
 * 带 `Z` 的按 UTC 原样截断（那已经是库里存的口径，不替它换算）。
 */
export function formatAuditTime(value: string): string {
  const text = (value ?? '').trim();
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(text);
  if (!match) return text === '' ? '—' : text;
  return `${match[1]} ${match[2]}`;
}

/**
 * 算视图模型。
 *
 * 纯函数：不碰 DOM、不发请求，所以测试里能逐字断言。
 */
export function buildAuditTabModel(
  payload: AuditTrailPayload | null,
  options: { loading?: boolean; error?: string | null; caseId?: string } = {},
): AuditTabModel {
  const caseId = options.caseId ?? payload?.case_id ?? '';
  const requestText = caseId === '' ? '（未选台次）' : `GET /api/v1/cases/${caseId}/audit`;

  if (options.error) {
    return {
      state: 'error',
      case_id: caseId,
      timeline: [],
      versions: [],
      count: 0,
      actors: [],
      request_text: requestText,
      error_code: 'AUDIT_TRAIL_UNAVAILABLE',
      error_hint: '审计链暂时取不出来：请确认本服务在运行与库文件可读，再重试。',
      error_done: '已发出的请求没有改写任何审计行——审计表只追加，重试不会留下重复记录。',
    };
  }

  if (!payload || options.loading) {
    return {
      state: 'loading',
      case_id: caseId,
      timeline: [],
      versions: [],
      count: 0,
      actors: [],
      request_text: requestText,
      error_code: '',
      error_hint: '',
      error_done: '',
    };
  }

  const timeline = (payload.timeline ?? []).map((row) => ({
    audit_id: row.audit_id,
    time_text: formatAuditTime(row.created_at),
    action_label: row.action_label,
    event_label: row.event_label,
    actor: row.actor,
    transition_label: row.transition_label ?? '',
    version_label: row.version_label ?? '（台次级）',
    series_text: row.series_ref_text === '' ? '—' : row.series_ref_text,
    basis_text: row.basis_text === '' ? '—' : row.basis_text,
    note: row.note ?? '',
    summary: row.summary,
    archive_refs: (row.series_refs ?? []).map((ref) => ref.archive_ref).filter((ref) => ref !== ''),
  }));

  const versions = (payload.version_chain ?? []).map((row) => ({
    plan_version: row.plan_version,
    status_label: row.status_label,
    confirmed_by: row.confirmed_by ?? '（未确认）',
    entry_count: row.entry_count,
    writeback_label: row.writeback_label,
    idempotency_key: row.idempotency_key,
  }));

  const empty = timeline.length === 0 && versions.length === 0;

  return {
    state: empty ? 'empty' : 'ready',
    case_id: caseId,
    timeline,
    versions,
    count: timeline.length,
    actors: payload.actors ?? [],
    request_text: requestText,
    error_code: '',
    error_hint: '',
    error_done: '',
  };
}

/* -------------------------------------------------------------------------- */
/* 渲染                                                                         */
/* -------------------------------------------------------------------------- */

/**
 * 图标节点。
 *
 * 走虚拟节点层的 `raw` 通道（与台次板同一套图标路径表）——
 * 图标集是代码里写死的常量，绝不接受来自接口或用户输入的字符串。
 */
function iconNode(name: keyof typeof ICON_PATHS, size = 16): VNode {
  const svg = v(
    'svg',
    {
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
    },
    [],
  );
  svg.raw = ICON_PATHS[name];
  return v('span', { class: 'badge__icon' }, [svg]);
}

/** 渲染审计页签。 */
export function renderAuditTab(model: AuditTabModel): VNode {
  const head = v('div', { class: 'panel__head' }, [
    v('span', { class: 'panel__title', text: '审计调阅' }),
    v('span', {
      class: 'panel__count',
      text: model.state === 'ready' ? `${model.count} 条留痕 · ${model.versions.length} 个版本` : '',
    }),
    v('span', { class: 'panel__spacer' }),
    v('span', {
      class: 'chip',
      text: model.case_id === '' ? '未选台次' : `台次 ${model.case_id}`,
    }),
  ]);

  if (model.state === 'loading') {
    return v('section', { class: 'panel app-main__audit' }, [
      head,
      v('div', { class: 'panel__body' }, [
        v('div', { class: 'state-loading' }, [
          v('div', { class: 'skeleton-line' }),
          v('div', { class: 'skeleton-line' }),
          v('div', { class: 'skeleton-line skeleton-line--short' }),
          v('p', { class: 'state-loading__caption', text: loadingCaption('audit_trail') }),
          v('p', { class: 'state-loading__request' }, [
            v('span', { class: 'state-loading__request-label', text: '正在请求' }),
            v('code', { class: 'state-loading__request-url mono', text: model.request_text }),
          ]),
        ]),
      ]),
    ]);
  }

  if (model.state === 'error') {
    return v('section', { class: 'panel app-main__audit' }, [
      head,
      v('div', { class: 'panel__body' }, [
        v('div', { class: 'state-error' }, [
          v('span', { class: 'state-error__icon' }, [iconNode('alert')]),
          v('p', { class: 'state-error__title', text: '审计链取不出来' }),
          v('p', { class: 'state-error__code mono', text: model.error_code }),
          v('p', { class: 'state-error__note', text: model.error_hint }),
          v('p', { class: 'state-error__note', text: model.error_done }),
        ]),
      ]),
    ]);
  }

  if (model.state === 'empty') {
    const copy = emptyState('no_audit_records');
    return v('section', { class: 'panel app-main__audit' }, [
      head,
      v('div', { class: 'panel__body' }, [
        v('div', { class: 'state-empty' }, [
          v('span', { class: 'state-empty__icon' }, [iconNode('clipboard')]),
          v('p', { class: 'state-empty__title', text: copy.title }),
          v('p', { class: 'state-empty__hint', text: copy.hint }),
          v('span', { class: 'btn btn--ghost', text: copy.action }),
        ]),
      ]),
    ]);
  }

  // 版本链表
  const versionRows = model.versions.map((row) =>
    v('tr', {}, [
      v('td', { class: 'num', text: `第 ${row.plan_version} 版` }),
      v('td', { text: row.status_label }),
      v('td', { class: 'mono', text: row.confirmed_by }),
      v('td', { class: 'num', text: String(row.entry_count) }),
      v('td', { text: row.writeback_label }),
      v('td', { class: 'mono table__cell--sub', text: row.idempotency_key }),
    ]),
  );

  // 时间线表（倒序）
  const timelineRows = model.timeline.map((row) =>
    v('tr', { title: row.summary }, [
      v('td', { class: 'mono', text: row.time_text }),
      v('td', {}, [
        v('span', { class: 'badge badge--info', text: row.action_label }),
        v('span', { class: 'table__cell--sub', text: row.event_label }),
      ]),
      v('td', { class: 'mono', text: row.actor }),
      v('td', { class: 'mono', text: row.transition_label === '' ? '—' : row.transition_label }),
      v('td', { text: row.version_label }),
      v('td', { class: 'mono table__cell--id', text: row.series_text }),
      v('td', { class: 'table__cell--sub', text: row.basis_text }),
    ]),
  );

  return v('section', { class: 'panel app-main__audit' }, [
    head,
    v('div', { class: 'panel__body audit__body' }, [
      v('section', { class: 'audit__block' }, [
        v('h3', { class: 'audit__block-title', text: '方案版本链' }),
        v('table', { class: 'table table--audit' }, [
          v('thead', {}, [
            v('tr', {}, [
              v('th', { text: '版本' }),
              v('th', { text: '状态' }),
              v('th', { text: '确认人' }),
              v('th', { text: '条目数' }),
              v('th', { text: '写回回执' }),
              v('th', { text: '幂等键' }),
            ]),
          ]),
          v('tbody', {}, versionRows),
        ]),
      ]),
      v('section', { class: 'audit__block' }, [
        v('h3', { class: 'audit__block-title', text: '审计时间线（最近在前）' }),
        v('table', { class: 'table table--audit' }, [
          v('thead', {}, [
            v('tr', {}, [
              v('th', { text: '时间' }),
              v('th', { text: '动作' }),
              v('th', { text: '触发人' }),
              v('th', { text: '状态变化' }),
              v('th', { text: '版本' }),
              v('th', { text: '依据序列' }),
              v('th', { text: '依据条款' }),
            ]),
          ]),
          v('tbody', {}, timelineRows),
        ]),
      ]),
    ]),
  ]);
}

/* -------------------------------------------------------------------------- */
/* 挂载                                                                         */
/* -------------------------------------------------------------------------- */

export interface AuditTabOptions {
  /** 取当前台次。 */
  getCase: () => { case_id: string } | null;
  /** 取数实现（测试用）。 */
  fetchImpl?: typeof fetch;
}

export interface AuditTabController {
  element: HTMLElement;
  /** 重取一次数据。 */
  refresh(): Promise<void>;
}

/**
 * 挂载审计页签。
 *
 * 常驻挂载：切台次时调 `refresh()` 重取数据，不整体重建
 * （重建会把滚动位置与展开状态丢掉）。
 */
export function mountAuditTab(options: AuditTabOptions): AuditTabController {
  const fetchImpl = options.fetchImpl ?? ((globalThis as unknown as { fetch: typeof fetch }).fetch);
  const panel = h('section', { class: 'panel app-main__audit', 'aria-label': '审计调阅' });

  let payload: AuditTrailPayload | null = null;
  let loading = true;
  let error: string | null = null;

  function render(): void {
    const model = buildAuditTabModel(payload, {
      loading,
      error,
      caseId: options.getCase()?.case_id ?? '',
    });
    const node = mountVNode(renderAuditTab(model)) as HTMLElement;
    panel.replaceChildren(...Array.from(node.childNodes));
  }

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
      const response = await fetchImpl(`/api/v1/cases/${encodeURIComponent(current.case_id)}/audit`, {
        headers: { accept: 'application/json' },
      });
      if (!response.ok) {
        throw new Error(`审计接口返回 HTTP ${response.status}`);
      }
      payload = (await response.json()) as AuditTrailPayload;
      loading = false;
      error = null;
    } catch (cause) {
      payload = null;
      loading = false;
      error = cause instanceof Error ? cause.message : String(cause);
    }
    render();
  }

  render();

  return {
    element: panel,
    refresh: load,
  };
}
