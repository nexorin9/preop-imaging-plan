/**
 * 术前影像测量方案系统 · 主屏（台次板接真实数据，T45）。
 *
 * 四区结构（uis/UI_BASELINE「一屏一个主角」）：
 *   顶栏 → 主区三栏（左侧台次板 / 中间视口区 / 右侧方案条目列）→ 底部确认层
 *
 * 本轮的纪律：
 * 1. **台次板接真实数据**：台次来自 `GET /api/v1/cases`（三种取数形态归一后的
 *    `CaseRecord`），徽标来自服务端状态机与真实写回回执，界面不自己判定。
 * 2. **视口区是画面唯一主角**：点开一台手术，视口区与方案条目列跟着切换；
 *    没选台次时，视口区给「选一台手术开始量测」的空态与下一步动作。
 * 3. **不造数**：真实台次接进来之后，骨架期那套 DEMO 量值（88.0 mm 等）
 *    一律不显示——在真实台次上显示假的读数，比什么都不显示更危险。
 * 4. 每屏只保留一个 primary 按钮（确认这一版）；其余一律次级样式。
 */

import { h } from './dom.ts';
import { iconEl } from './icons.ts';
import {
  buildCaseBoardModel,
  renderCaseBoard,
  type CaseBoardPayload,
  type CaseBoardRow,
} from './case-board.ts';
import { mountVNode } from './vdom.ts';
import { mountViewport, type ViewportController } from './viewport.ts';
import { mountPlanEntries, type PlanEntriesController, type PlanEntriesFilterOption } from './plan-entries.ts';
import { mountConfirmPanel, type ConfirmPanelController } from './confirm-panel.ts';
import { mountAuditTab, type AuditTabController } from './audit-tab.ts';
import { RealtimeClient } from './realtime.ts';

/** 主视图：量测台次 / 审计调阅。 */
type ViewKey = 'measure' | 'audit';

/** 界面状态：台次板载荷 + 当前选中台次 + 当前主视图。 */
interface AppState {
  payload: CaseBoardPayload | null;
  loading: boolean;
  error: string | null;
  selectedCaseId: string | null;
  /** 当前主视图（T54：审计调阅是台次详情内的第二个页签）。 */
  view: ViewKey;
}

const state: AppState = {
  payload: null,
  loading: true,
  error: null,
  selectedCaseId: null,
  view: 'measure',
};

/** 三栏容器与三个可替换的面板。 */
let caseBoardEl: HTMLElement | null = null;
let viewportEl: HTMLElement | null = null;
let headerMetaEl: HTMLElement | null = null;
/** 视口控制器（T46）：常驻挂载，只在台次切换时刷新内容，不整体重建。 */
let viewportController: ViewportController | null = null;
/** 方案条目列控制器（T47）：常驻挂载，台次切换时重取数据。 */
let entriesController: PlanEntriesController | null = null;
/** 确认层控制器（T48）：常驻挂载，台次切换或身份标识变化时重取数据。 */
let confirmController: ConfirmPanelController | null = null;
/** 审计调阅页签控制器（T54）：常驻挂载，切到该页签或切台次时重取数据。 */
let auditController: AuditTabController | null = null;
/** 方案条目列与确认层的元素（切视图时要收起）。 */
let entriesEl: HTMLElement | null = null;
let confirmEl: HTMLElement | null = null;
/** 页签条（重绘选中态用）。 */
let tabsEl: HTMLElement | null = null;

/** 当前选中的台次。 */
function selectedRow(): CaseBoardRow | null {
  const rows = state.payload?.cases ?? [];
  return rows.find((row) => row.case_id === state.selectedCaseId) ?? null;
}

/* -------------------------------------------------------------------------- */
/* 顶栏                                                                       */
/* -------------------------------------------------------------------------- */
function buildHeader(): HTMLElement {
  headerMetaEl = h('div', { class: 'app-header__meta' });
  renderHeaderMeta();
  return h('header', { class: 'app-header' }, [
    h('div', { class: 'app-header__brand' }, [
      h('span', { class: 'app-header__mark' }, [iconEl('scan', 20)]),
      h('span', { class: 'app-header__name', text: '术前影像测量方案系统' }),
      h('span', { class: 'app-header__scope', text: '骨科 · 术前影像测量与方案确认' }),
    ]),
    buildTabs(),
    headerMetaEl,
  ]);
}

/**
 * 主视图切换页签（T54）。
 *
 * 两个页签共用**同一个台次**：左边台次板不变，选中哪台手术，
 * 审计页签就调阅哪台的审计链——质控与内审不必另开一个系统。
 */
function buildTabs(): HTMLElement {
  const nav = h('nav', { class: 'app-tabs', 'aria-label': '主视图切换' });
  nav.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    const button = target?.closest('button[data-view]') as HTMLButtonElement | null;
    if (!button) return;
    const next = button.getAttribute('data-view');
    if (next !== 'measure' && next !== 'audit') return;
    switchView(next);
  });
  renderTabs(nav);
  tabsEl = nav;
  return nav;
}

/** 页签按钮的选中态。 */
function renderTabs(nav: HTMLElement): void {
  nav.replaceChildren(
    ...(['measure', 'audit'] as const).map((key) =>
      h(
        'button',
        {
          class: `app-tabs__item${state.view === key ? ' app-tabs__item--active' : ''}`,
          type: 'button',
          'data-view': key,
          'aria-pressed': state.view === key ? 'true' : 'false',
          text: key === 'measure' ? '量测台次' : '审计调阅',
        },
      ),
    ),
  );
}

/**
 * 顶栏右侧：数据源、最后刷新时间、当前术者。
 *
 * 这三项全部来自台次板载荷——界面不自己猜「现在读的是哪一路」。
 */
function renderHeaderMeta(): void {
  if (!headerMetaEl) return;
  headerMetaEl.textContent = '';
  const payload = state.payload;
  const row = selectedRow();

  headerMetaEl.append(
    h('span', { class: 'chip' }, [
      h('span', { class: 'badge__icon' }, [iconEl('clipboard', 14)]),
      `数据源：${payload?.source_label ?? '（读取中）'}`,
    ]),
    h('span', {
      class: 'chip',
      text: payload?.refreshed_at ? `最后刷新 ${payload.refreshed_at.slice(11, 19)}` : '尚未成功刷新过',
    }),
    h('span', { class: 'chip' }, [
      h('span', { class: 'badge__icon' }, [iconEl('user', 14)]),
      row ? row.surgeon_name || row.surgeon_code : '未选台次',
    ]),
    h(
      'button',
      { class: 'btn btn--icon', type: 'button', 'aria-label': '刷新台次', title: '刷新台次' },
      [h('span', { class: 'btn__icon' }, [iconEl('refresh', 16)])],
    ),
  );
}

/* -------------------------------------------------------------------------- */
/* 中间：视口区（唯一主角）                                                   */
/* -------------------------------------------------------------------------- */

/**
 * 视口区由 `viewport.ts` 常驻挂载（T46）。
 *
 * 为什么不再在 `buildViewport()` 里现搭：视口有自己的状态（当前序列、当前层、
 * 缩放平移、正在画的那一笔）。台次板每次刷新都重建面板的话，术者刚量到一半
 * 就会被清空——那比不做还糟。所以视口只挂一次，切台次时调 `refresh()` 重取数据。
 */
function viewportCase(): {
  case_id: string;
  encounter_no: string;
  body_part?: string;
  operation_level?: string;
  dept_code?: string;
} | null {
  const row = selectedRow();
  if (!row) return null;
  return {
    case_id: row.case_id,
    encounter_no: row.encounter_no,
    body_part: row.body_part,
    operation_level: row.operation_level,
    dept_code: row.dept_code,
  };
}

/* -------------------------------------------------------------------------- */
/* 右侧：方案条目列                                                             */
/* -------------------------------------------------------------------------- */

/**
 * 台次筛选项（供方案条目列的「按台次」下拉用）。
 *
 * 选项来自台次板的真实载荷——界面上能选的台次，就是今天排台板上有的台次。
 */
function caseFilterOptions(): PlanEntriesFilterOption[] {
  const rows = state.payload?.cases ?? [];
  return rows.map((row) => ({
    value: row.case_id,
    label: `${row.case_id} · ${row.scheduled_time}${row.surgeon_name ? ` · ${row.surgeon_name}` : ''}`,
    count: row.entry_count,
  }));
}

/* -------------------------------------------------------------------------- */
/* 底部：确认层（T48）                                                         */
/* -------------------------------------------------------------------------- */

/**
 * 当前登录工号。
 *
 * 真实部署里这个值来自院内 SSO（登录票据），由后端会话带出；
 * 本轮演示态用两种办法取它，**都写在这里，不散在别处**：
 * 1. URL 上的 `?actor=工号`（用来验证「不是术者」那条路径：按钮置灰 + R3 依据）；
 * 2. 取不到就用当前台次的术者工号——演示时你就是这台手术的术者。
 */
function currentActor(): string {
  const override = new URLSearchParams(window.location.search).get('actor');
  if (override !== null && override.trim() !== '') {
    return override.trim();
  }
  return selectedRow()?.surgeon_code ?? '';
}

/**
 * 确认层要用的台次（含方案版本）。
 *
 * `?plan=<版本号>` 可以回看指定版本（版本链上的旧版本也能打开核对），
 * 不带这个参数时用台次板给的当前版本。
 */
function confirmCase(): { case_id: string; plan_version?: number | null } | null {
  const row = selectedRow();
  if (!row) return null;
  const override = Number.parseInt(new URLSearchParams(window.location.search).get('plan') ?? '', 10);
  return {
    case_id: row.case_id,
    plan_version: Number.isInteger(override) && override > 0 ? override : row.plan_version,
  };
}

/* -------------------------------------------------------------------------- */
/* 渲染与联动                                                                 */
/* -------------------------------------------------------------------------- */

/** 渲染台次板（真实数据 → 视图模型 → 虚拟节点 → DOM）。 */
function renderBoard(): void {
  const model = buildCaseBoardModel(state.payload, {
    loading: state.loading,
    error: state.error,
    selectedCaseId: state.selectedCaseId,
  });
  const node = mountVNode(renderCaseBoard(model)) as HTMLElement;

  if (caseBoardEl && caseBoardEl.parentElement) {
    caseBoardEl.replaceWith(node);
  }
  caseBoardEl = node;

  // 行点击 → 选中台次（事件委托，避免给每行单独挂监听）。
  node.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    const row = target?.closest('tr[data-case-id]') as HTMLElement | null;
    if (!row) return;
    if (row.getAttribute('data-interactive') !== 'true') return;
    const caseId = row.getAttribute('data-case-id');
    if (caseId) selectCase(caseId);
  });
  node.addEventListener('keydown', (event) => {
    const keyboard = event as KeyboardEvent;
    if (keyboard.key !== 'Enter' && keyboard.key !== ' ') return;
    const target = keyboard.target as HTMLElement | null;
    const row = target?.closest('tr[data-case-id]') as HTMLElement | null;
    if (!row || row.getAttribute('data-interactive') !== 'true') return;
    keyboard.preventDefault();
    const caseId = row.getAttribute('data-case-id');
    if (caseId) selectCase(caseId);
  });
}

/** 渲染视口区与条目列（跟随选中台次联动）。 */
function renderSidePanels(): void {
  // 视口常驻挂载，只重取数据，不重建（保住缩放、平移与画到一半的那一笔）。
  viewportController?.refresh();
  // 条目列同样常驻：重取数据即可，重建会把筛选条件与滚动位置丢掉。
  entriesController?.refresh();
  // 确认层同理：常驻挂载，重取数据即可。
  confirmController?.refresh();
}

/** 选中一台手术：台次板高亮 + 视口区与条目列联动。 */
function selectCase(caseId: string): void {
  state.selectedCaseId = caseId;
  renderBoard();
  renderSidePanels();
  renderHeaderMeta();
  // 审计页签跟着切台次重取（它是常驻挂载的，不重建）。
  if (state.view === 'audit') {
    void auditController?.refresh();
  }
}

/**
 * 切换主视图（量测台次 / 审计调阅）。
 *
 * 左边台次板**始终在场**——两个页签看的是同一批台次，
 * 换页签不该把选中的手术弄丢。
 */
function switchView(view: ViewKey): void {
  state.view = view;
  if (tabsEl) renderTabs(tabsEl);
  renderView();
  if (view === 'audit') {
    void auditController?.refresh();
  }
}

/** 按当前视图收起/展开三栏。 */
function renderView(): void {
  const isAudit = state.view === 'audit';
  if (viewportEl) viewportEl.hidden = isAudit;
  if (entriesEl) entriesEl.hidden = isAudit;
  if (confirmEl) confirmEl.hidden = isAudit;
  if (auditController) auditController.element.hidden = !isAudit;
}

/** 取台次板载荷并重绘。 */
async function loadBoard(): Promise<void> {
  state.loading = true;
  state.error = null;
  renderBoard();
  try {
    const response = await fetch('/api/v1/cases', { headers: { accept: 'application/json' } });
    if (!response.ok) {
      throw new Error(`台次板接口返回 HTTP ${response.status}`);
    }
    const payload = (await response.json()) as CaseBoardPayload;
    state.payload = payload;
    state.loading = false;
    // 默认选中第一台可点的台次：术者打开界面就该有一台手术在眼前。
    const first = payload.cases.find((row) => row.case_status !== 'cancelled');
    if (!state.selectedCaseId && first) {
      state.selectedCaseId = first.case_id;
    }
  } catch (error) {
    state.loading = false;
    state.error = error instanceof Error ? error.message : String(error);
  }
  renderBoard();
  renderSidePanels();
  renderHeaderMeta();
}

/* -------------------------------------------------------------------------- */
/* 装配                                                                       */
/* -------------------------------------------------------------------------- */
export function mountMainScreen(root: HTMLElement): void {
  const boardPlaceholder = h('section', {
    class: 'panel panel--cases',
    'aria-label': '今日台次板',
    id: 'case-board-host',
  });
  const viewport = mountViewport({
    getCase: () => viewportCase(),
    getActor: () => selectedRow()?.surgeon_code ?? '',
  });
  // 方案条目列（T47）：常驻挂载；点行 → 走跳转接口 → 视口定位到那一层。
  const entries = mountPlanEntries({
    getCase: () => viewportCase(),
    getCaseOptions: () => caseFilterOptions(),
    onSelectCase: (caseId) => selectCase(caseId),
    gotoLayer: (target) => viewportController?.gotoLayer(target) ?? Promise.resolve(false),
    // 保存草稿要留一行「谁存的」；导出方案卡要知道当前版本号。
    getActor: () => currentActor(),
    getPlanVersion: () => selectedRow()?.plan_version ?? null,
    // 草稿存好后刷新台次板：版本号与徽标要跟着真回执走。
    onDraftSaved: () => {
      void loadBoard();
    },
  });
  // 确认层（T48）：常驻挂载；术者本人确认 → 走写回队列，界面按真实回执切三态。
  const confirm = mountConfirmPanel({
    getCase: () => confirmCase(),
    getActor: () => currentActor(),
  });
  // 审计调阅页签（T54）：常驻挂载；切台次或切到该页签时重取数据。
  const audit = mountAuditTab({
    getCase: () => viewportCase(),
  });

  root.append(
    buildHeader(),
    h('main', { class: 'app-main' }, [
      boardPlaceholder,
      viewport.element,
      entries.element,
      audit.element,
    ]),
    confirm.element,
  );
  caseBoardEl = boardPlaceholder;
  viewportEl = viewport.element;
  viewportController = viewport;
  entriesController = entries;
  entriesEl = entries.element;
  confirmController = confirm;
  confirmEl = confirm.element;
  auditController = audit;
  renderView();

  void loadBoard();

  // 实时推送：排台改台次、术者确认方案、写回回执到达——
  // 三件事都当场刷新台次板，徽标只跟着真实回执变。
  const realtime = new RealtimeClient({
    streamUrl: '/api/v1/events/stream',
    snapshotUrl: '/api/v1/events/snapshot',
    onEvent: (event) => {
      if (
        event.event_type === 'case_changed' ||
        event.event_type === 'plan_state_changed' ||
        event.event_type === 'writeback_receipt'
      ) {
        void loadBoard();
      }
    },
  });
  realtime.connect();
}

const appRoot = document.getElementById('app');
if (appRoot) {
  mountMainScreen(appRoot);
}
