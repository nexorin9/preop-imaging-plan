/**
 * 术前影像测量方案系统 · 图标集（骨架期）。
 *
 * 纪律：图标一律为 24×24 线性内联 SVG，**emoji 不得作图标**。
 * 形态与 Lucide 一致（stroke 1.8 / round linecap / round linejoin），源码内联
 * 是为了本轮零构建依赖：界面不引入 npm 包，院内网取不到包源。
 * T45 起若引入 lucide 包，按同名调用替换本模块即可，调用点不必改。
 */

export type IconName =
  | 'scan'
  | 'ruler'
  | 'angle'
  | 'ellipse'
  | 'check'
  | 'info'
  | 'alert'
  | 'dot'
  | 'clock'
  | 'close'
  | 'search'
  | 'copy'
  | 'refresh'
  | 'user'
  | 'clipboard'
  | 'image'
  | 'slash'
  | 'activity'
  | 'move'
  | 'zoom-in'
  | 'zoom-out'
  | 'redo'
  | 'chevron-up'
  | 'chevron-down';

/**
 * 图标路径表（原始 SVG 片段）。
 *
 * 导出它是为了让**虚拟节点层**（`vdom.ts` / `case-board.ts`）能用同一套图标：
 * 界面里一处 `iconEl()`、一处虚拟节点图标，两边各写一套路径迟早会画歪。
 */
export const ICON_PATHS: Record<IconName, string> = {
  scan: '<circle cx="12" cy="12" r="7"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  ruler: '<path d="M3.5 14.5 14.5 3.5l6 6-11 11z"/><path d="M7 11l2 2M10 8l2 2M13 5l2 2"/>',
  angle: '<path d="M4 20h16"/><path d="M4 20 16 6"/><path d="M11.5 20a8 8 0 0 0-2-5.2"/>',
  ellipse: '<ellipse cx="12" cy="12" rx="8" ry="5"/><path d="M12 7v10"/>',
  check: '<path d="m5 13 4 4 10-10"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  alert: '<path d="M12 3.5 2.8 20h18.4z"/><path d="M12 10v4M12 17h.01"/>',
  dot: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  close: '<path d="M6 6 18 18M18 6 6 18"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="m20 20-4.6-4.6"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/>',
  refresh: '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.5 4.5v5h-5"/>',
  user: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>',
  clipboard: '<rect x="5.5" y="4.5" width="13" height="16" rx="2"/><path d="M9.5 4.5h5v3h-5z"/><path d="M9 12h6M9 16h4"/>',
  image: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="m4 17 5-5 4 4 3-3 4 4"/>',
  slash: '<circle cx="12" cy="12" r="8"/><path d="m6.3 6.3 11.4 11.4"/>',
  activity: '<path d="M3 12h4l3 8 4-16 3 8h4"/>',
  move: '<path d="M12 3v18M3 12h18"/><path d="m9 6 3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3"/>',
  'zoom-in': '<circle cx="11" cy="11" r="6"/><path d="m20 20-4.6-4.6M11 8.5v5M8.5 11h5"/>',
  'zoom-out': '<circle cx="11" cy="11" r="6"/><path d="m20 20-4.6-4.6M8.5 11h5"/>',
  redo: '<path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/>',
  'chevron-up': '<path d="m6 15 6-6 6 6"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
};

/** 图标尺寸三档：随字号走（14 / 16 / 20）。 */
export type IconSize = 14 | 16 | 20;

const SVG_NS = 'http://www.w3.org/2000/svg';

/** 建一个线性图标元素（内联 SVG，非 emoji、非位图）。 */
export function iconEl(name: IconName, size: IconSize = 16): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.innerHTML = ICON_PATHS[name];
  return svg;
}
