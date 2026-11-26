/**
 * 确认层：术者本人确认 + 拒判原因与依据条款可见（T48）。
 *
 * 确认是本产品的**责任边界**——术者本人确认之后才允许写回排台。
 * 这一层要把三件事说清：**谁在确认、确认哪一版、依据哪条序列**；
 * 也要在被规则拦住时把**缺什么、依据哪条条款、怎么补**写出来。
 *
 * 界面纪律：
 *
 * 1. **红黄分列**：红底是拒判（挡写回），黄底是提示（不阻断）。
 *    两者混排会让术者以为黄底也拦住了流程——那是误报，比不提示更糟。
 * 2. **拒判不许只给红叉**：每张卡片都要有规则号、缺什么、依据指针、条款原文、怎么补。
 * 3. **入口不出现 ≠ 按钮置灰**：第二种身份标识没带时，确认入口**不出现**，
 *    旁边写清缺哪一种标识；身份不对（非术者）时按钮**置灰**并说明「谁不是谁」。
 * 4. **写回态只由真实回执驱动**：写回中 / 已写回 / 写回失败（带错误码与重试入口）。
 * 5. 图标一律内联 SVG（`icons.ts`），emoji 不得作图标；渲染走虚拟节点层（`vdom.ts`），
 *    测试里断言的那棵树就是浏览器里渲染的那一棵。
 */

import { h } from './dom.ts';
import { ICON_PATHS, type IconName } from './icons.ts';
import { emptyState } from './ui-states.ts';
import { mountVNode, v, type VNode } from './vdom.ts';

/* -------------------------------------------------------------------------- */
/* 载荷类型（与服务端 server/src/web/confirmPanel.ts 一一对应）                     */
/* -------------------------------------------------------------------------- */

/** 证据粒度统计。 */
export interface ConfirmGranularityCounts {
  instance: number;
  series: number;
  unbound: number;
}

/** 一条绑定序列。 */
export interface ConfirmBoundSeries {
  series_instance_uid: string;
  label: string;
  entry_count: number;
  edit_count: number;
  granularity_counts: ConfirmGranularityCounts;
}

/** 一张条款卡（红底拒判与黄底提示共用形状）。 */
export interface ConfirmRuleCard {
  rule_id: string;
  title: string;
  detail: string;
  missing_fields: string[];
  basis_pointers: string[];
  clause_text: string;
  how_to_fix: string;
  error_code: string | null;
  blocking: boolean;
}

/** 身份依据（R3 / R5，可展开）。 */
export interface ConfirmIdentityNote {
  rule_id: string;
  title: string;
  pointer: string;
  clause_text: string;
}

/** 写回态。 */
export interface ConfirmWritebackState {
  phase: 'idle' | 'writing' | 'written_back' | 'write_failed' | 'cancelled';
  label: string;
  detail: string;
  error_code: string | null;
  retry_available: boolean;
  receipt_code: string | null;
}

/** 确认层载荷。 */
export interface ConfirmPanelPayload {
  ok: boolean;
  case_id: string;
  plan_version: number;
  surgeon_code: string;
  surgeon_name: string;
  actor_code: string;
  encounter_no: string;
  second_identity: { field: string; value: string } | null;
  entry_count: number;
  edit_count: number;
  bound_series: ConfirmBoundSeries[];
  rejections: ConfirmRuleCard[];
  prompts: ConfirmRuleCard[];
  confirm_entry_visible: boolean;
  can_confirm: boolean;
  confirm_disabled_reason: string | null;
  identity_notes: ConfirmIdentityNote[];
  writeback: ConfirmWritebackState;
  message: string;
  action: string;
  code?: string;
}

/* -------------------------------------------------------------------------- */
/* 视图模型                                                                      */
/* -------------------------------------------------------------------------- */

/** 确认层的界面状态。 */
export type ConfirmPanelState = 'loading' | 'ready' | 'error' | 'empty';

/** 一张条款卡的界面形态。 */
export interface ConfirmRuleCardView {
  rule_id: string;
  title: string;
  detail: string;
  /** 缺什么（逐个字段名）。 */
  missing_text: string;
  /** 依据指针（一行一条）。 */
  basis_pointers: string[];
  /** 条款原文。 */
  clause_text: string;
  /** 怎么补。 */
  how_to_fix: string;
  error_code: string | null;
  /** CSS 类名（红底 / 黄底）。 */
  card_class: string;
  /** 语义色调。 */
  tone: 'danger' | 'warning';
}

/** 确认层视图模型。 */
export interface ConfirmPanelModel {
  state: ConfirmPanelState;
  case_id: string;
  plan_version: number;
  /** 摘要行：台次 / 版本 / 条目数 / 修改次数 / 序列数。 */
  summary: string[];
  entry_count: number;
  edit_count: number;
  bound_series: ConfirmBoundSeries[];
  actor_code: string;
  surgeon_code: string;
  surgeon_name: string;
  /** 当前填写的第二种身份标识。 */
  second_identity: string;
  rejections: ConfirmRuleCardView[];
  prompts: ConfirmRuleCardView[];
  /** 确认入口是否出现（缺第二种身份标识时不出现）。 */
  confirm_entry_visible: boolean;
  can_confirm: boolean;
  confirm_disabled_reason: string | null;
  identity_notes: ConfirmIdentityNote[];
  writeback: ConfirmWritebackState;
  /** 写回态徽标类名。 */
  writeback_class: string;
  message: string;
  action: string;
  loading: boolean;
  /** 错误态（三段：错误码 + 降级说明 + 已发生的动作）。 */
  error: { code: string; title: string; hint: string } | null;
  empty: { title: string; hint: string; action: string } | null;
  /**
   * 「没有待处理提示」的空态。
   *
   * 条款复检全过时不是「没事」，而是一件**该做的事**（可以确认了）——
   * 所以这里给空态 + 下一步动作，而不是只留一句绿字。
   */
  no_pending_notice: { title: string; hint: string; action: string } | null;
}

/** 条款卡 → 界面卡片。 */
export function toRuleCardView(card: ConfirmRuleCard): ConfirmRuleCardView {
  return {
    rule_id: card.rule_id,
    title: card.title,
    detail: card.detail,
    missing_text:
      card.missing_fields.length > 0 ? `缺：${card.missing_fields.join('、')}` : '不缺字段，是口径不符',
    basis_pointers: card.basis_pointers,
    clause_text: card.clause_text,
    how_to_fix: card.how_to_fix,
    error_code: card.error_code,
    card_class: card.blocking ? 'confirm-card confirm-card--reject' : 'confirm-card confirm-card--prompt',
    tone: card.blocking ? 'danger' : 'warning',
  };
}

/** 写回态 → 徽标类名。 */
export function writebackBadgeClass(phase: string): string {
  switch (phase) {
    case 'written_back':
      return 'badge--success';
    case 'writing':
      return 'badge--info';
    case 'write_failed':
      return 'badge--danger';
    case 'cancelled':
      return 'badge--muted';
    default:
      return 'badge--warning';
  }
}

/**
 * 把服务端载荷翻成视图模型。
 *
 * 判定顺序：加载中 → 取数失败 → 没选台次 → 正常。
 */
export function buildConfirmPanelModel(
  payload: ConfirmPanelPayload | null,
  options: {
    loading?: boolean;
    error?: string | null;
    /** 当前填写的第二种身份标识（界面输入框的值）。 */
    secondIdentity?: string;
  } = {},
): ConfirmPanelModel {
  const secondIdentity = options.secondIdentity ?? '';
  const base: ConfirmPanelModel = {
    state: 'loading',
    case_id: '',
    plan_version: 0,
    summary: [],
    entry_count: 0,
    edit_count: 0,
    bound_series: [],
    actor_code: '',
    surgeon_code: '',
    surgeon_name: '',
    second_identity: secondIdentity,
    rejections: [],
    prompts: [],
    confirm_entry_visible: false,
    can_confirm: false,
    confirm_disabled_reason: null,
    identity_notes: [],
    writeback: {
      phase: 'idle',
      label: '待确认',
      detail: '',
      error_code: null,
      retry_available: false,
      receipt_code: null,
    },
    writeback_class: 'badge--warning',
    message: '',
    action: '',
    loading: options.loading === true,
    error: null,
    empty: null,
    no_pending_notice: null,
  };

  if (options.error) {
    return {
      ...base,
      state: 'error',
      loading: false,
      error: {
        code: 'CONFIRM_PANEL_FETCH_FAILED',
        title: '确认层暂时取不出来',
        hint: options.error,
      },
    };
  }
  if (!payload) {
    if (options.loading) return base;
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

  const summary = [
    payload.case_id,
    `方案 v${payload.plan_version}`,
    `${payload.entry_count} 条`,
    payload.edit_count > 0 ? `改过 ${payload.edit_count} 次` : '未改动',
    `依据 ${payload.bound_series.length} 条序列`,
  ];

  return {
    ...base,
    state: 'ready',
    loading: false,
    case_id: payload.case_id,
    plan_version: payload.plan_version,
    summary,
    entry_count: payload.entry_count,
    edit_count: payload.edit_count,
    bound_series: payload.bound_series,
    actor_code: payload.actor_code,
    surgeon_code: payload.surgeon_code,
    surgeon_name: payload.surgeon_name,
    second_identity: secondIdentity,
    rejections: payload.rejections.map(toRuleCardView),
    prompts: payload.prompts.map(toRuleCardView),
    confirm_entry_visible: payload.confirm_entry_visible,
    can_confirm: payload.can_confirm,
    confirm_disabled_reason: payload.confirm_disabled_reason,
    identity_notes: payload.identity_notes,
    writeback: payload.writeback,
    writeback_class: writebackBadgeClass(payload.writeback.phase),
    message: payload.message,
    action: payload.action,
    error: null,
    empty: null,
    // 条款复检全过 → 给「没有待处理提示」的空态与下一步（确认这一版）。
    no_pending_notice:
      payload.rejections.length === 0 && payload.prompts.length === 0
        ? {
            title: emptyState('no_pending_notice').title,
            hint: emptyState('no_pending_notice').hint,
            action: emptyState('no_pending_notice').action,
          }
        : null,
  };
}

/* -------------------------------------------------------------------------- */
/* 渲染                                                                          */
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

/** 一张条款卡（红底拒判 / 黄底提示）。 */
function ruleCardNode(card: ConfirmRuleCardView): VNode {
  return v('div', { class: card.card_class, 'data-rule-id': card.rule_id }, [
    v('div', { class: 'confirm-card__head' }, [
      v('span', { class: 'confirm-card__rule mono', text: card.rule_id }),
      v('span', { class: 'confirm-card__title', text: card.title }),
      card.error_code
        ? v('span', { class: 'confirm-card__code mono', text: card.error_code })
        : null,
    ].filter((item): item is VNode => item !== null)),
    v('p', { class: 'confirm-card__detail', text: card.detail }),
    v('p', { class: 'confirm-card__missing mono', text: card.missing_text }),
    v('div', { class: 'confirm-card__basis' }, [
      v('span', { class: 'confirm-card__basis-label', text: '依据' }),
      v(
        'ul',
        { class: 'confirm-card__basis-list' },
        card.basis_pointers.map((pointer) => v('li', { class: 'mono', text: pointer })),
      ),
    ]),
    v('blockquote', { class: 'confirm-card__clause', text: card.clause_text }),
    v('p', { class: 'confirm-card__fix' }, [
      v('span', { class: 'confirm-card__fix-label', text: '怎么补' }),
      v('span', { text: card.how_to_fix }),
    ]),
  ]);
}

/** 身份行（当前工号 / 本台次术者 / 第二种身份标识）。 */
function identityNode(model: ConfirmPanelModel): VNode {
  return v('div', { class: 'confirm-bar__identity' }, [
    v('span', { class: 'confirm-bar__id-item' }, [
      v('span', { class: 'confirm-bar__id-label', text: '当前登录' }),
      v('span', { class: 'mono', text: model.actor_code === '' ? '未登录' : model.actor_code }),
    ]),
    v('span', { class: 'confirm-bar__id-item' }, [
      v('span', { class: 'confirm-bar__id-label', text: '本台次术者' }),
      v('span', { class: 'mono', text: model.surgeon_code === '' ? '查不到' : model.surgeon_code }),
      model.surgeon_name === '' ? null : v('span', { text: model.surgeon_name }),
    ].filter((item): item is VNode => item !== null)),
    v('label', { class: 'field field--inline', for: 'confirm-second-identity' }, [
      v('span', { class: 'field__label', text: '第二种身份标识' }),
      v('input', {
        class: 'input',
        id: 'confirm-second-identity',
        type: 'text',
        placeholder: '患者标识（如腕带上的 P0001）',
        value: model.second_identity,
        'data-role': 'second-identity',
        'aria-describedby': 'confirm-second-identity-hint',
      }),
    ]),
    v('span', {
      class: 'confirm-bar__id-hint',
      id: 'confirm-second-identity-hint',
      text: '与住院号做二次身份查对（R5）；不填则确认入口不出现',
    }),
  ]);
}

/**
 * 渲染确认层。
 *
 * 一屏一个主角的纪律在底部这一层同样成立：**每屏只保留一个 primary 按钮**（确认这一版）；
 * 「重试写回」是次级动作，样式上不与主按钮争。
 */
export function renderConfirmPanel(model: ConfirmPanelModel): VNode {
  const head = v('div', { class: 'confirm-bar__head' }, [
    v('span', { class: 'confirm-bar__title', text: '确认这一版' }),
    v('span', { class: `badge ${model.writeback_class}`, text: model.writeback.label }),
    ...model.summary.map((item) =>
      v('span', { class: 'confirm-bar__summary-item', text: item }),
    ),
  ]);

  let body: VNode;
  if (model.loading) {
    body = v('div', { class: 'confirm-bar__body' }, [
      v('div', { class: 'state-loading' }, [
        v('span', { class: 'skeleton-line', 'aria-hidden': 'true' }),
        v('span', { class: 'state-loading__caption', text: '正在核对确认条件…' }),
      ]),
    ]);
  } else if (model.error) {
    // 错态三段：错误码 + 降级说明 + 已发生的动作。
    body = v('div', { class: 'confirm-bar__body' }, [
      v('div', { class: 'state-error' }, [
        v('span', { class: 'state-error__icon' }, [iconNode('alert', 20)]),
        v('span', { class: 'state-error__code mono', text: model.error.code }),
        v('span', { class: 'state-error__title', text: model.error.title }),
        v('span', { class: 'state-error__part' }, [
          v('span', { class: 'state-error__part-label', text: '已发生的动作' }),
          v('span', {
            class: 'state-error__part-text',
            text: '确认条件没有核对出来；本版方案仍是「待确认」，没有被确认，也没有进入写回队列。',
          }),
        ]),
        v('span', { class: 'state-error__part' }, [
          v('span', { class: 'state-error__part-label', text: '下一步' }),
          v('span', { class: 'state-error__part-text', text: model.error.hint }),
        ]),
        v('button', { class: 'btn', type: 'button', text: '重试' }),
      ]),
    ]);
  } else if (model.empty) {
    body = v('div', { class: 'confirm-bar__body' }, [
      v('div', { class: 'state-empty' }, [
        v('span', { class: 'state-empty__title', text: model.empty.title }),
        v('span', { class: 'state-empty__hint', text: model.empty.hint }),
        v('button', { class: 'btn', type: 'button', text: model.empty.action }),
      ]),
    ]);
  } else {
    const ruleBlocks: VNode[] = [];
    if (model.rejections.length > 0) {
      ruleBlocks.push(
        v('div', { class: 'confirm-rules confirm-rules--reject' }, [
          v('div', { class: 'confirm-rules__head' }, [
            v('span', { class: 'confirm-rules__title', text: '拒判（本次不挂回排台）' }),
            v('span', { class: 'confirm-rules__count', text: `${model.rejections.length} 条` }),
          ]),
          ...model.rejections.map(ruleCardNode),
        ]),
      );
    }
    if (model.prompts.length > 0) {
      ruleBlocks.push(
        v('div', { class: 'confirm-rules confirm-rules--prompt' }, [
          v('div', { class: 'confirm-rules__head' }, [
            v('span', { class: 'confirm-rules__title', text: '提示（不阻断确认）' }),
            v('span', { class: 'confirm-rules__count', text: `${model.prompts.length} 条` }),
          ]),
          ...model.prompts.map(ruleCardNode),
        ]),
      );
    }
    body = v('div', { class: 'confirm-bar__body' }, [
      identityNode(model),
      // 确认入口不可用时的**可见**说明：置灰只写在 title 里是不够的，
      // 术者看不到「为什么按不动」——置灰 + 一句写清原因，才是可用的置灰。
      !model.confirm_disabled_reason
        ? null
        : v('div', { class: 'confirm-bar__blocked' }, [
            v('span', { class: 'notice notice--danger' }, [
              v('span', { class: 'notice__icon' }, [iconNode('alert', 14)]),
              model.confirm_entry_visible ? '确认入口暂不可用' : '确认入口未开放',
            ]),
            v('span', { class: 'confirm-bar__blocked-text', text: model.confirm_disabled_reason }),
          ]),
      ruleBlocks.length > 0
        ? v('div', { class: 'confirm-bar__rules' }, ruleBlocks)
        : v('div', { class: 'confirm-bar__rules confirm-bar__rules--clean' }, [
            v('span', { class: 'notice notice--ok' }, [
              v('span', { class: 'notice__icon' }, [iconNode('check', 14)]),
              '条款复检全过：无拒判、无提示',
            ]),
          ]),
      // 「没有待处理提示」也要给下一步动作：条款全过的时候，下一步就是确认这一版。
      model.no_pending_notice
        ? v('div', { class: 'state-empty state-empty--ok', 'data-state': 'no_pending_notice' }, [
            v('span', { class: 'state-empty__icon' }, [iconNode('check', 24)]),
            v('span', { class: 'state-empty__title', text: model.no_pending_notice.title }),
            v('span', { class: 'state-empty__hint', text: model.no_pending_notice.hint }),
            model.confirm_entry_visible
              ? v(
                  'button',
                  {
                    class: 'btn btn--primary',
                    type: 'button',
                    disabled: !model.can_confirm,
                    title: model.can_confirm
                      ? '确认本版方案并进入写回队列'
                      : (model.confirm_disabled_reason ?? ''),
                    'data-role': 'confirm-plan-empty',
                  },
                  [v('span', { class: 'btn__icon' }, [iconNode('check', 16)]), model.no_pending_notice.action],
                )
              : null,
          ].filter((item): item is VNode => item !== null))
        : null,
      v('div', { class: 'confirm-bar__message' }, [
        v('span', { class: 'confirm-bar__message-text', text: model.message }),
        model.action === '' ? null : v('span', { class: 'confirm-bar__action-text', text: model.action }),
      ].filter((item): item is VNode => item !== null)),
    ].filter((item): item is VNode => item !== null));
  }

  const actions: VNode[] = [];
  // 确认入口：缺第二种身份标识时**不出现**（不是置灰）。
  if (model.confirm_entry_visible) {
    actions.push(
      v(
        'button',
        {
          class: 'btn btn--primary',
          type: 'button',
          disabled: !model.can_confirm,
          title: model.can_confirm ? '确认本版方案并进入写回队列' : (model.confirm_disabled_reason ?? ''),
          'data-role': 'confirm-plan',
        },
        [v('span', { class: 'btn__icon' }, [iconNode('check', 16)]), '确认这一版'],
      ),
    );
  }
  if (model.writeback.retry_available) {
    actions.push(
      v(
        'button',
        {
          class: 'btn',
          type: 'button',
          'data-role': 'retry-writeback',
          title: model.writeback.error_code
            ? `写回失败（${model.writeback.error_code}）：重试投一次`
            : '重试写回',
        },
        [v('span', { class: 'btn__icon' }, [iconNode('refresh', 16)]), '重试写回'],
      ),
    );
  }

  return v('footer', { class: 'confirm-bar', 'aria-label': '确认层' }, [
    head,
    body,
    v('div', { class: 'confirm-bar__actions' }, actions),
  ]);
}

/* -------------------------------------------------------------------------- */
/* 装配（DOM 层）                                                                */
/* -------------------------------------------------------------------------- */

/** 装配选项。 */
export interface ConfirmPanelOptions {
  /** 取当前选中的台次（含方案版本）。 */
  getCase: () => { case_id: string; plan_version?: number | null } | null;
  /** 取当前登录工号。 */
  getActor: () => string;
  /** fetch 实现（默认用全局 fetch）。 */
  fetchImpl?: typeof fetch;
}

/** 确认层控制器。 */
export interface ConfirmPanelController {
  /** 面板元素。 */
  element: HTMLElement;
  /** 重新取数（台次切换、身份标识变化后调用）。 */
  refresh: () => void;
  /** 取当前填写的第二种身份标识。 */
  getSecondIdentity: () => string;
}

/** 确认层请求串。 */
export function confirmPanelQuery(caseId: string, actor: string, patientId: string): string {
  const search = new URLSearchParams();
  if (actor !== '') search.set('actor', actor);
  if (patientId !== '') search.set('patient_id', patientId);
  const query = search.toString();
  return query === '' ? '' : `?${query}`;
}

/**
 * 挂载确认层。
 *
 * 控制器负责：取数 → 建模 → 渲染 → 挂事件。
 * 事件用**事件委托**挂在面板上，重绘后不必重新挂一遍。
 */
export function mountConfirmPanel(options: ConfirmPanelOptions): ConfirmPanelController {
  const fetchImpl = options.fetchImpl ?? ((globalThis as unknown as { fetch: typeof fetch }).fetch);
  const panel = h('footer', { class: 'confirm-bar', 'aria-label': '确认层' });
  const toast = h('div', { class: 'toast', hidden: true, role: 'status', 'aria-live': 'polite' });

  let payload: ConfirmPanelPayload | null = null;
  let loading = true;
  let error: string | null = null;
  let secondIdentity = '';

  /** 渲染一帧。 */
  function render(): void {
    const model = buildConfirmPanelModel(payload, { loading, error, secondIdentity });
    const node = mountVNode(renderConfirmPanel(model)) as HTMLElement;
    panel.replaceChildren(...Array.from(node.childNodes), toast);
  }

  /** 弹一条提示（写操作反馈）。 */
  function showToast(text: string): void {
    toast.textContent = text;
    toast.hidden = false;
    window.setTimeout(() => {
      toast.hidden = true;
    }, 2400);
  }

  /** 取一次载荷。 */
  async function load(): Promise<void> {
    const current = options.getCase();
    if (!current || !current.plan_version) {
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
      const query = confirmPanelQuery(current.case_id, options.getActor(), secondIdentity);
      const response = await fetchImpl(
        `/api/v1/cases/${encodeURIComponent(current.case_id)}/plans/${current.plan_version}/confirm${query}`,
        { headers: { accept: 'application/json' } },
      );
      if (!response.ok) {
        throw new Error(`确认层接口返回 HTTP ${response.status}`);
      }
      payload = (await response.json()) as ConfirmPanelPayload;
      loading = false;
      error = null;
    } catch (cause) {
      payload = null;
      loading = false;
      error = cause instanceof Error ? cause.message : String(cause);
    }
    render();
  }

  /** 确认本版方案。 */
  async function confirm(): Promise<void> {
    const current = options.getCase();
    if (!current || !current.plan_version) return;
    const button = panel.querySelector('[data-role="confirm-plan"]') as HTMLButtonElement | null;
    if (button) button.disabled = true;
    try {
      const response = await fetchImpl(
        `/api/v1/cases/${encodeURIComponent(current.case_id)}/plans/${current.plan_version}/confirm`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            actor_code: options.getActor(),
            patient_id: secondIdentity,
          }),
        },
      );
      const body = (await response.json()) as {
        ok: boolean;
        error?: string;
        message?: string;
        writeback?: { phase: string; label: string; error_code: string | null };
      };
      if (!response.ok) {
        showToast(body.message ?? `确认未通过（${body.error ?? response.status}）`);
        await load();
        return;
      }
      showToast(`已确认，写回态：${body.writeback?.label ?? '已提交'}`);
      await load();
    } catch (cause) {
      showToast(`确认失败：${cause instanceof Error ? cause.message : String(cause)}`);
      await load();
    }
  }

  /** 重试写回。 */
  async function retry(): Promise<void> {
    await confirm();
  }

  panel.addEventListener('input', (event) => {
    const target = event.target as HTMLInputElement | null;
    if (!target || target.getAttribute('data-role') !== 'second-identity') return;
    secondIdentity = target.value.trim();
    void load();
  });

  panel.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    const confirmButton = target?.closest('[data-role="confirm-plan"]') as HTMLElement | null;
    if (confirmButton) {
      void confirm();
      return;
    }
    // 空态里的「确认这一版」与主按钮走同一条动作（同一份责任边界）。
    const emptyConfirmButton = target?.closest('[data-role="confirm-plan-empty"]') as HTMLElement | null;
    if (emptyConfirmButton) {
      void confirm();
      return;
    }
    const retryButton = target?.closest('[data-role="retry-writeback"]') as HTMLElement | null;
    if (retryButton) {
      void retry();
    }
  });

  void load();

  return {
    element: panel,
    refresh: () => void load(),
    getSecondIdentity: () => secondIdentity,
  };
}
