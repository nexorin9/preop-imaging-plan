/**
 * 术前影像测量方案系统 · 状态区块的 DOM 渲染（加载 / 空 / 错）。
 *
 * 与 `ui-states.ts` 的分工：
 * - `ui-states.ts` 管**文案**（四类空态、三段错态各是什么字）；
 * - 本模块管**排版**（同一套结构在四个面板里长得一样）。
 *
 * 为什么要统一排版：加载态如果只是转一个圈，术者分不清「在读台次」还是
 * 「在读片子」；错态如果只有一句红字，信息科来了只能问「哪个台次」。
 * 所以加载态固定带**一句说明 + 一行可复制的请求串**，错态固定分三段。
 *
 * 三条纪律：
 * 1. 图标用内联 SVG（`icons.ts`），**emoji 不得作图标**；
 * 2. 颜色、字号、间距一律走 `tokens.css` 的令牌，样式表之外不写裸值；
 * 3. 可交互元素都要能 Tab 走查（有 `focus-visible` 轮廓），按钮用真 `<button>`。
 */

import { h } from './dom.ts';
import { iconEl } from './icons.ts';
import {
  buildErrorBlock,
  emptyState,
  loadingCaption,
  type EmptyStateKind,
  type ErrorBlock,
  type ErrorBlockInput,
  type LoadingContext,
} from './ui-states.ts';

/** 空态区块：标题 + 说明 + 下一步动作按钮。 */
export function renderEmptyState(
  kind: EmptyStateKind,
  options: {
    action?: string;
    hint?: string;
    onAction?: () => void;
    tone?: 'neutral' | 'ok';
  } = {},
): HTMLElement {
  const copy = emptyState(kind);
  const tone = options.tone ?? 'neutral';
  const box = h('div', {
    class: `state-empty${tone === 'ok' ? ' state-empty--ok' : ''}`,
    'data-state': kind,
  });
  box.append(
    h('span', { class: 'state-empty__icon' }, [iconEl(tone === 'ok' ? 'check' : 'info', 24)]),
    h('span', { class: 'state-empty__title', text: copy.title }),
    h('span', { class: 'state-empty__hint', text: options.hint ?? copy.hint }),
  );
  const action = h(
    'button',
    { class: 'btn', type: 'button', 'data-role': 'state-action' },
    [options.action ?? copy.action],
  );
  if (options.onAction) {
    action.addEventListener('click', options.onAction);
  }
  box.append(action);
  return box;
}

/** 错态区块：错误码 + 降级说明 + 已发生的动作（+ 下一步）。 */
export function renderErrorBlock(input: ErrorBlockInput): HTMLElement {
  const block: ErrorBlock = buildErrorBlock(input);
  const box = h('div', { class: 'state-error', 'data-state': 'error' });
  box.append(
    h('span', { class: 'state-error__icon' }, [iconEl('alert', 20)]),
    h('span', { class: 'state-error__code mono', text: block.code }),
    h('span', { class: 'state-error__title', text: block.degradation }),
  );
  if (block.happened !== '') {
    box.append(
      h('span', { class: 'state-error__part' }, [
        h('span', { class: 'state-error__part-label', text: block.labels.happened }),
        h('span', { class: 'state-error__part-text', text: block.happened }),
      ]),
    );
  }
  if (block.next !== '') {
    box.append(
      h('span', { class: 'state-error__part' }, [
        h('span', { class: 'state-error__part-label', text: block.labels.next }),
        h('span', { class: 'state-error__part-text', text: block.next }),
      ]),
    );
  }
  return box;
}

/**
 * 加载态区块：骨架屏 + 一句说明 + 一行**可复制的请求串**。
 *
 * 请求串是刻意留的：院内网络慢的时候，术者/信息科要靠它定位到具体是哪个接口
 * 在等。不给请求串就只能干等，给了就能直接贴进工单。
 */
export function renderLoadingState(
  context: LoadingContext,
  requestUrl = '',
  options: { onCopy?: (text: string) => void } = {},
): HTMLElement {
  const box = h('div', { class: 'state-loading', 'data-state': 'loading' });
  box.append(
    h('span', { class: 'skeleton-line', 'aria-hidden': 'true' }),
    h('span', { class: 'skeleton-line skeleton-line--short', 'aria-hidden': 'true' }),
    h('span', { class: 'skeleton-block', 'aria-hidden': 'true' }),
    h('span', { class: 'state-loading__caption', text: loadingCaption(context) }),
  );
  if (requestUrl !== '') {
    const copyButton = h(
      'button',
      {
        class: 'btn btn--ghost state-loading__copy',
        type: 'button',
        'data-role': 'copy-request',
        title: '复制请求串：发给信息科可定位到具体接口',
      },
      [h('span', { class: 'btn__icon' }, [iconEl('copy', 14)]), '复制请求串'],
    );
    copyButton.addEventListener('click', () => {
      options.onCopy?.(requestUrl);
    });
    box.append(
      h('span', { class: 'state-loading__request' }, [
        h('span', { class: 'state-loading__request-label', text: '正在请求' }),
        h('code', { class: 'mono state-loading__request-url', text: requestUrl }),
        copyButton,
      ]),
    );
  }
  return box;
}
