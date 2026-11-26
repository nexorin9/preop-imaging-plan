/**
 * 术前影像测量方案系统 · 七态样例页（T3 骨架期产物）。
 *
 * 为什么单独一页：主屏要保持产品感（像真实可运行的画面，不是一张状态对照表），
 * 而七态必须**每一态都有可截图的元素**。因此把七态集中到 /states 页面，
 * 台次板行、方案条目列行、按钮三处各一组，供 T50 打磨与 T56 截图对照。
 *
 * 本页只放静态样例，不接业务逻辑。
 */

import { h } from './dom.ts';
import { iconEl, type IconName } from './icons.ts';

type Tone = 'info' | 'success' | 'warning' | 'danger' | 'muted';

function badge(label: string, tone: Tone, icon: IconName): HTMLElement {
  return h('span', { class: `badge badge--${tone}` }, [
    h('span', { class: 'badge__icon' }, [iconEl(icon, 14)]),
    label,
  ]);
}

function sample(label: string, note: string, body: Node): HTMLElement {
  return h('div', { class: 'state-sample' }, [
    h('div', { class: 'state-sample__label', text: `${label} · ${note}` }),
    h('div', { class: 'state-sample__body' }, [body]),
  ]);
}

function group(title: string, desc: string, samples: HTMLElement[]): HTMLElement {
  return h('section', { class: 'state-group' }, [
    h('h2', { class: 'state-group__title', text: title }),
    h('p', { class: 'state-group__desc', text: desc }),
    h('div', { class: 'state-grid' }, samples),
  ]);
}

/** 一行台次（表头 + 单行），rowAttrs 用来挂状态类与无障碍属性。 */
function caseRowSample(rowClass: string, badgeNode: HTMLElement, disabled = false): HTMLElement {
  const thead = h('thead', {}, [
    h('tr', {}, [
      h('th', { scope: 'col', class: 'col-id', text: '台次' }),
      h('th', { scope: 'col', class: 'col-time num', text: '时间' }),
      h('th', { scope: 'col', class: 'col-status', text: '状态' }),
    ]),
  ]);
  const tbody = h('tbody', {}, [
    h(
      'tr',
      { class: rowClass, tabindex: '0', 'aria-disabled': disabled ? 'true' : 'false' },
      [
        h('td', { class: 'table__cell--stack' }, [
          h('span', { class: 'table__cell--id', text: 'DEMO-CASE-01' }),
          h('span', { class: 'table__cell--sub', text: '左股骨颈' }),
        ]),
        h('td', { class: 'num', text: '08:00' }),
        h('td', {}, [badgeNode]),
      ],
    ),
  ]);
  return h('table', { class: 'table table--cases' }, [thead, tbody]);
}

function entryRowSample(rowClass: string, badgeNode: HTMLElement, sub = 'DEMO-SERIES-01 · 层 12'): HTMLElement {
  const thead = h('thead', {}, [
    h('tr', {}, [
      h('th', { scope: 'col', class: 'col-param', text: '参数' }),
      h('th', { scope: 'col', class: 'col-value num', text: '数值' }),
      h('th', { scope: 'col', class: 'col-gran', text: '证据粒度' }),
    ]),
  ]);
  const tbody = h('tbody', {}, [
    h('tr', { class: rowClass, tabindex: '0' }, [
      h('td', { class: 'table__cell--stack' }, [
        h('span', { text: '病灶长径' }),
        h('span', { class: 'table__cell--sub', text: sub }),
      ]),
      h('td', { class: 'num mono', text: '88.0 mm' }),
      h('td', {}, [badgeNode]),
    ]),
  ]);
  return h('table', { class: 'table table--entries' }, [thead, tbody]);
}

/** 加载态的一行：骨架条 + 说明，不用转圈。 */
function loadingRowSample(caption: string, variant: 'cases' | 'entries'): HTMLElement {
  const headCells =
    variant === 'cases'
      ? [
          h('th', { scope: 'col', class: 'col-id', text: '台次' }),
          h('th', { scope: 'col', class: 'col-time num', text: '时间' }),
          h('th', { scope: 'col', class: 'col-status', text: '状态' }),
        ]
      : [
          h('th', { scope: 'col', class: 'col-param', text: '参数' }),
          h('th', { scope: 'col', class: 'col-value num', text: '数值' }),
          h('th', { scope: 'col', class: 'col-gran', text: '证据粒度' }),
        ];
  const thead = h('thead', {}, [h('tr', {}, headCells)]);
  const tbody = h('tbody', {}, [
    h('tr', { 'aria-busy': 'true' }, [
      h('td', { colspan: '2' }, [h('div', { class: 'skeleton-line' })]),
      h('td', {}, [h('span', { class: 'state-loading__caption', text: caption })]),
    ]),
  ]);
  return h('table', { class: `table table--${variant}` }, [thead, tbody]);
}

function buttonSample(label: string, note: string, button: HTMLElement): HTMLElement {
  return sample(label, note, button);
}

function buildStatesPage(): HTMLElement {
  const page = h('div', { class: 'states-page' });

  page.append(
    h('div', { class: 'states-page__head' }, [
      h('div', {}, [
        h('h1', { class: 'states-page__title', text: '骨架状态样例' }),
        h('p', {
          class: 'states-page__desc',
          text:
            '灰度视觉骨架的七态对照：默认、悬停、按下、焦点可见、禁用、加载、空与错。' +
            '每态在台次板行、方案条目列行、按钮三处各留一个可截图元素，供 T50 打磨与 T56 实测截图对照。' +
            '样例值一律带 DEMO- 前缀，不是真实台次号、住院号或 DICOM UID。' +
            '本页是骨架期产物，真实业务数据接入后随主屏一起下线。',
        }),
      ]),
      h('a', { class: 'btn btn--ghost states-page__back', href: '/' }, [
        h('span', { class: 'btn__icon' }, [iconEl('scan', 16)]),
        '返回台次板',
      ]),
    ]),
  );

  page.append(
    group('台次板行 · 七态', '同一行台次的七种呈现；前四态用静态状态类与伪类共用声明，便于逐态截图。', [
      sample('默认', '未交互', caseRowSample('', badge('未开始', 'info', 'dot'))),
      sample('悬停', '行悬停高亮', caseRowSample('is-hover', badge('未开始', 'info', 'dot'))),
      sample('按下', '行按下', caseRowSample('is-pressed', badge('未开始', 'info', 'dot'))),
      sample('焦点可见', '键盘可达', caseRowSample('is-focus', badge('未开始', 'info', 'dot'))),
      sample('禁用', '台次已取消，不可选中', caseRowSample('', badge('已取消', 'muted', 'close'), true)),
      sample('加载', '台次刷新中', loadingRowSample('刷新中…', 'cases')),
      sample('错误', '归档不可达，显式标注而非空白', caseRowSample('', badge('无归档影像', 'muted', 'slash'))),
    ]),
  );

  page.append(
    group('方案条目列行 · 七态', '条目行必须能回答「这个数来自哪条序列的哪一层」；缺层号显式标序列级。', [
      sample('默认', '实例级条目', entryRowSample('', badge('实例级', 'info', 'image'))),
      sample('悬停', '行悬停高亮', entryRowSample('is-hover', badge('实例级', 'info', 'image'))),
      sample('按下', '行按下', entryRowSample('is-pressed', badge('实例级', 'info', 'image'))),
      sample('焦点可见', '键盘可达', entryRowSample('is-focus', badge('实例级', 'info', 'image'))),
      sample('禁用', '条目待补，尚未绑定序列', entryRowSample('', badge('待补', 'warning', 'alert'))),
      sample('加载', '条目载入中', loadingRowSample('载入中…', 'entries')),
      sample('错误', '序列级降级，无层号', entryRowSample('', badge('序列级', 'warning', 'alert'), 'DEMO-SERIES-02 · 无层号')),
    ]),
  );

  page.append(
    group('按钮 · 七态', '每屏只允许一个 primary 按钮；禁用态仍保留焦点轮廓，键盘可达。', [
      buttonSample('默认', '次级按钮', h('button', { class: 'btn', type: 'button' }, ['保存草稿'])),
      buttonSample('悬停', '悬停态', h('button', { class: 'btn is-hover', type: 'button' }, ['保存草稿'])),
      buttonSample('按下', '按下位移 1px', h('button', { class: 'btn is-pressed', type: 'button' }, ['保存草稿'])),
      buttonSample('焦点可见', 'focus-visible 轮廓', h('button', { class: 'btn is-focus', type: 'button' }, ['保存草稿'])),
      buttonSample('禁用', '不可用但可聚焦', h('button', { class: 'btn', type: 'button', disabled: true }, ['保存草稿'])),
      buttonSample('加载', '写回进行中', h('button', { class: 'btn', type: 'button', 'aria-busy': 'true' }, ['写回中…'])),
      buttonSample('主按钮', '每屏唯一 primary', h('button', { class: 'btn btn--primary', type: 'button' }, ['确认这一版'])),
    ]),
  );

  page.append(
    group('表格空态与错态', '空态给下一步动作，不给一张空白页；错态给错误码、降级说明与重试入口。', [
      sample('空态', '没有条目', h('div', { class: 'table-empty' }, [
        h('span', { class: 'badge__icon' }, [iconEl('ruler', 20)]),
        h('p', { class: 'table-empty__title', text: '还没有测量条目' }),
        h('p', { class: 'table-empty__hint', text: '在视口里量一个尺寸，条目会自动落到这里' }),
        h('button', { class: 'btn', type: 'button' }, ['去视口量测']),
      ])),
      sample('错态', '归档服务未授权', h('div', { class: 'table-empty' }, [
        h('span', { class: 'state-error__icon' }, [iconEl('alert', 20)]),
        h('p', { class: 'table-empty__title', text: 'DICOMWEB_UNAUTHORIZED' }),
        h('p', { class: 'table-empty__hint', text: '归档服务未授权，本台次方案未创建，其余台次不受影响' }),
        h('button', { class: 'btn', type: 'button' }, ['重新检索归档']),
      ])),
    ]),
  );

  return page;
}

const root = document.getElementById('states-root');
if (root) {
  root.append(buildStatesPage());
}
