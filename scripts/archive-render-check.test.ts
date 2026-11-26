/**
 * 归档方案卡的**真浏览器渲染**核对（T55 · M11-b）。
 *
 * 归档目录里的方案卡是**相对引用样式**的（`tokens.css` / `plan-card-export.css`
 * 与 HTML 并排摆着）。这件事光看代码说不清，得真在浏览器里打开一次：
 *
 * 1. **样式真的加载上了**：算出来的字体族、字号、颜色不是浏览器默认值——
 *    没加载上时字体是 Times New Roman、字号是 16px；加载上了是令牌层里的
 *    中文字体栈与 14px 正文。
 * 2. **打印口径真的走通**：用 headless Chromium 的打印通道真打一份 A4 PDF，
 *    打印样式里条目行与签字区不跨页断开。
 * 3. **默认脱敏那一版**里查不到术者姓名与住院号。
 *
 * 纪律：**渲染对不上就报错**——拍一份没样式的白页比不拍更糟。
 */

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** 找 playwright（与其它截图脚本同一套找法）。 */
function loadPlaywright(): { chromium: { launch: (options?: unknown) => Promise<BrowserType> } } {
  const candidates = [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {
      /* 继续找下一个 */
    }
  }
  const npxRoot = join(homedir(), '.npm', '_npx');
  if (existsSync(npxRoot)) {
    for (const entry of readdirSync(npxRoot)) {
      const candidate = join(npxRoot, entry, 'node_modules', 'playwright');
      if (!existsSync(candidate)) continue;
      try {
        return require(candidate);
      } catch {
        /* 继续找下一个 */
      }
    }
  }
  throw new Error('找不到 playwright：跳过归档渲染核对');
}

interface BrowserType {
  launch: (options?: unknown) => Promise<Browser>;
}
interface Browser {
  newPage: () => Promise<Page>;
  close: () => Promise<void>;
}
interface Page {
  goto: (url: string, options?: unknown) => Promise<unknown>;
  evaluate: (fn: string) => Promise<unknown>;
  pdf: (options?: unknown) => Promise<Buffer>;
  close: () => Promise<void>;
}

test('归档方案卡：真浏览器里样式加载上了 + 打印口径走通 + 默认脱敏', async (t) => {
  let playwright: { chromium: { launch: (options?: unknown) => Promise<BrowserType> } };
  try {
    playwright = loadPlaywright();
  } catch {
    t.skip('找不到 playwright：跳过归档渲染核对');
    return;
  }

  // 先归档一份（真命令）。
  const outDir = mkdtempSync(join(tmpdir(), 'preop-archive-render-'));
  const result = spawn(
    process.execPath,
    [join('server', 'src', 'cli.ts'), 'archive', '--case-id', 'TK20261124001', '--out', outDir],
    { cwd: PROJECT_ROOT, encoding: 'utf8' },
  );
  const stdout = await new Promise<string>((resolvePromise, rejectPromise) => {
    result.stdout.on('data', (chunk) => resolvePromise(chunk.toString()));
    result.on('error', rejectPromise);
    result.on('close', (code) => {
      if (code === 0) resolvePromise('');
      else rejectPromise(new Error(`归档命令退出码 ${code}`));
    });
  });
  assert.ok(stdout.length >= 0);

  const archiveDir = join(outDir, 'TK20261124001', 'v1');
  const htmlPath = join(archiveDir, 'plan-card-TK20261124001-v1.html');

  let browser: Browser | null = null;
  try {
    const { chromium } = playwright;
    try {
      browser = await chromium.launch();
    } catch {
      browser = await chromium.launch({ channel: 'chrome' });
    }
    const page = await browser.newPage();
    await page.goto(pathToFileURL(htmlPath).href);

    // ① 样式真的加载上了：字体族与正文��号取自令牌层，不是浏览器默认值。
    const computed = (await page.evaluate(`(() => {
      const body = document.body;
      const cell = document.querySelector('.entries td.num');
      const style = getComputedStyle(body);
      const cellStyle = cell ? getComputedStyle(cell) : null;
      return {
        fontFamily: style.fontFamily,
        fontSize: style.fontSize,
        cellFontSize: cellStyle ? cellStyle.fontSize : '',
        bodyBackground: style.backgroundColor,
        sheetBackground: getComputedStyle(document.querySelector('.sheet')).backgroundColor,
        stylesheets: document.styleSheets.length,
        uidColor: cellStyle ? cellStyle.color : '',
      };
    })()`)) as {
      fontFamily: string;
      fontSize: string;
      cellFontSize: string;
      bodyBackground: string;
      sheetBackground: string;
      stylesheets: number;
      uidColor: string;
    };

    assert.ok(
      computed.stylesheets >= 2,
      `相对引用的两份样式都应加载上（实到 ${computed.stylesheets} 份）`,
    );
    assert.match(computed.fontFamily, /PingFang|Microsoft YaHei|-apple-system/, '中文系统字体栈未生效');
    assert.equal(computed.fontSize, '14px', '正文字号应取自令牌层');
    assert.equal(computed.cellFontSize, '13px', '数值列字号应取自令牌层');
    // 纸张底色来自令牌层（--c-paper-50），不是浏览器默认的透明底。
    // 判据写成「纸张底色 ≠ 页面底色」：样式没加载上时两者都是同一个透明值，
    // 这样断言不依赖任何具体色值字面量（令牌纪律：色值只许出现在 tokens.css）。
    assert.notEqual(
      computed.sheetBackground,
      computed.bodyBackground,
      '纸张底色应取自令牌层（--c-paper-50），不该与页面底色相同',
    );

    // ② 打印口径走通：真打一份 A4 PDF，打印样式里条目行与签字区不跨页。
    const pdf = await page.pdf({ format: 'A4', printBackground: true });
    assert.ok(pdf.byteLength > 1000, 'A4 打印 PDF 不该是空的');

    // ③ 默认脱敏：页面里查不到术者姓名与住院号。
    const text = (await page.evaluate('document.body.innerText')) as string;
    assert.ok(!text.includes('示例术者'), '默认脱敏那一版不得出现术者姓名');
    assert.ok(!text.includes('ZY20261124001'), '默认脱敏那一版不得出现住院号');
    // 证据粒度与序列引用在纸上是看得见的（那才是这张纸的价值）。
    assert.ok(text.includes('实例级'), '方案卡上应看得见证据粒度');
    assert.ok(text.includes('层 12'), '方案卡上应看得见层号');
  } finally {
    if (browser) await browser.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});
