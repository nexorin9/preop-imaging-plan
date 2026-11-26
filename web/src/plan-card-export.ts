/**
 * 方案卡导出页的交互（T49）。
 *
 * 这一版页面是**服务端渲染**的（`server/src/export/planCardExport.ts`），
 * 本模块只补三件浏览器里才能做的事：
 *
 * 1. **打印 / 存为 PDF**：调 `window.print()`，剩下的在打印对话框里选「另存为 PDF」。
 * 2. **复制序列 UID**：每条证据引用可点一下复制（术者核对时要把 UID 贴进病历）。
 * 3. **显式勾选「含姓名与住院号」**：勾上以后**回服务端重新取一版**——
 *    含明细的那一版必须由服务端渲染并留一行审计，前端自己拼一份不算数。
 *
 * 纪律：
 * - 图标不用 emoji（这里只有文字按钮，图标在服务端渲染的按钮里也没用）；
 * - 勾选框在离线快照里是置灰的（`disabled`），此时本模块**不接管**它的 change 事件——
 *   给一个点了没反应的框还不如不给；
 * - 复制失败（浏览器不给剪贴板权限）要**说出来**，不假装复制成功。
 */

/** 提示条：显示一句话，2 秒后自动消失。 */
function toast(message: string, isError = false): void {
  const el = document.querySelector('[data-role="toast"]');
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
  el.setAttribute('data-tone', isError ? 'error' : 'ok');
  window.setTimeout(() => {
    el.hidden = true;
  }, 2000);
}

/** 打印 / 存为 PDF。 */
function bindPrint(): void {
  const button = document.querySelector('[data-role="print"]');
  if (!button) return;
  button.addEventListener('click', () => {
    window.print();
  });
}

/** 序列 UID 点击复制。 */
function bindCopy(): void {
  const nodes = document.querySelectorAll('[data-copyable]');
  nodes.forEach((node) => {
    node.setAttribute('title', '点击复制序列 UID');
    node.addEventListener('click', async () => {
      const text = (node.textContent ?? '').trim();
      if (text === '') return;
      try {
        await navigator.clipboard.writeText(text);
        toast('序列 UID 已复制');
      } catch {
        toast('复制失败：浏览器未授权剪贴板，请手动选中复制', true);
      }
    });
  });
}

/**
 * 「含姓名与住院号」的显式勾选。
 *
 * 勾上以后**回到服务端**取带明细的那一版（带 `include_identifiable=1`）——
 * 服务端会因此留一行审计（R7）。前端自己把字段显示出来是**不行的**：
 * 那一版必须由服务端判定「谁勾的、哪一版、什么字段」，审计才对得上。
 */
function bindIncludeIdentifiable(): void {
  const checkbox = document.querySelector('[data-role="include-identifiable"]');
  if (!checkbox) return;
  if (checkbox.hasAttribute('disabled')) return;
  checkbox.addEventListener('change', () => {
    const input = checkbox as HTMLInputElement;
    if (!input.checked) return;
    const url = new URL(window.location.href);
    url.searchParams.set('include_identifiable', '1');
    toast('正在重新导出（含姓名与住院号，本次会留一行审计）');
    window.location.assign(url.toString());
  });
}

bindPrint();
bindCopy();
bindIncludeIdentifiable();
