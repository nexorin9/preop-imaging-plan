/**
 * 极小虚拟节点层（台次板用）。
 *
 * 为什么要有这一层：台次板是**要被核对**的界面——徽标六态、数据源标注、
 * 空态提示每一条都得能断言。而浏览器 DOM 在 Node 里跑不起来，
 * 于是台次板改成「先算出一棵纯数据的树，再挂到 DOM 上」：
 *
 * - `renderCaseBoard()` 产出 `VNode`（纯数据，无 DOM 依赖）；
 * - `serializeVNode()` 把树序列化成**人读文本**，供快照测试逐字比对；
 * - `mountVNode()` 把同一棵树挂成真 DOM，浏览器里渲染的就是被测的那一棵。
 *
 * 这样「测试里断言的」与「浏览器里显示的」是**同一份代码路径**，
 * 不是两份长得像的实现——截图好看但断言没测到的情况就不会发生。
 *
 * 本层**不引入任何框架**：交付到院内网的 PC 上常常装不上 npm 包源。
 */

/** 一个虚拟节点。 */
export interface VNode {
  tag: string;
  attrs: Record<string, string>;
  /** 文本内容（`text` 属性写进来的内容）。 */
  text?: string;
  /**
   * 原始内部 HTML（只给图标这类「一整段固定 SVG 片段」用）。
   *
   * 内容必须是**代码里写死的常量**（本项目只有 `icons.ts` 的图标路径表），
   * 绝不接受来自接口或用户输入的字符串。
   */
  raw?: string;
  children: Array<VNode | string>;
}

/** 建虚拟节点。属性值里的 `undefined` / `false` 视为不写。 */
export function v(
  tag: string,
  attrs: Record<string, string | number | boolean | undefined> = {},
  children: Array<VNode | string> = [],
): VNode {
  const normalized: Record<string, string> = {};
  let textValue: string | undefined;
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (key === 'text') {
      textValue = String(value);
      continue;
    }
    normalized[key] = value === true ? '' : String(value);
  }
  return textValue === undefined
    ? { tag, attrs: normalized, children }
    : { tag, attrs: normalized, text: textValue, children };
}

/** 文本节点。 */
export function text(value: string): string {
  return value;
}

/** 属性名排序（快照要稳定，属性顺序不能随写入顺序变）。 */
function sortedAttrs(attrs: Record<string, string>): string {
  return Object.keys(attrs)
    .sort()
    .map((key) => {
      const value = attrs[key] ?? '';
      return value === '' ? ` ${key}` : ` ${key}="${value}"`;
    })
    .join('');
}

/**
 * 把树序列化成**人读文本**（快照测试比对的就是它）。
 *
 * 格式：每个节点一行，缩进两格，文本节点跟在父节点后面：
 *
 * ```
 * <section class="panel">
 *   <span class="panel__title">今日台次</span>
 * </section>
 * ```
 */
export function serializeVNode(node: VNode | string, depth = 0): string {
  const indent = '  '.repeat(depth);
  if (typeof node === 'string') {
    return `${indent}${node}`;
  }
  const open = `<${node.tag}${sortedAttrs(node.attrs)}>`;
  if (node.raw !== undefined) {
    return `${indent}${open}${node.raw}</${node.tag}>`;
  }
  if (node.text !== undefined && node.children.length === 0) {
    return `${indent}${open}${node.text}</${node.tag}>`;
  }
  if (node.children.length === 0) {
    return `${indent}${open}`;
  }
  const lines = node.children.map((child) => serializeVNode(child, depth + 1));
  return [`${indent}${open}`, ...lines, `${indent}</${node.tag}>`].join('\n');
}

/** SVG 命名空间（图标必须落在这里，否则浏览器当普通 HTML 元素，图标不画）。 */
const SVG_NS = 'http://www.w3.org/2000/svg';

/** 把树挂成真 DOM。 */
export function mountVNode(node: VNode | string): Node {
  if (typeof node === 'string') {
    return document.createTextNode(node);
  }
  // 图标元素必须用 SVG 命名空间建：`document.createElement('svg')` 落的是
  // XHTML 命名空间，浏览器不会把它当矢量图渲染（画出来是 0×0 的空盒子）。
  const isSvg = node.tag === 'svg';
  const element = isSvg
    ? (document.createElementNS(SVG_NS, node.tag) as unknown as HTMLElement)
    : document.createElement(node.tag);
  for (const [key, value] of Object.entries(node.attrs)) {
    if (key === 'class') {
      if (isSvg) {
        element.setAttribute('class', value);
      } else {
        element.className = value;
      }
    } else {
      element.setAttribute(key, value);
    }
  }
  if (node.raw !== undefined) {
    // SVG 元素上设置 innerHTML 时，片段按「外来内容」规则解析，
    // 里面的 path/circle 仍然是 SVG 元素。
    element.innerHTML = node.raw;
  }
  if (node.text !== undefined) {
    element.textContent = node.text;
  }
  for (const child of node.children) {
    element.appendChild(mountVNode(child));
  }
  return element;
}
