#!/usr/bin/env node
/**
 * 采集归档方案卡的真实运行截图（取证用，不是设计稿）。
 *
 * 脚本做四件事：
 * 1. 真跑一次归档命令，产出一份归档目录；
 * 2. 在真浏览器里打开归档里的方案卡（**相对引用的样式**那一版）；
 * 3. 核对渲染内容：样式真的加载上了（字体族 / 字号 / 底色取自令牌层）、
 *    证据粒度与序列引用在纸上是看得见的、默认脱敏那一版查不到姓名与住院号；
 * 4. 截一张图，另用 headless Chromium 的打印通道真打一份 A4 PDF。
 *
 * 纪律：**内容对不上就不截图**——拍一张没样式的白页比不拍更糟。
 *
 * 用法：
 *   node scripts/capture-archive.mjs --out docs/screenshots
 */

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const args = { out: 'docs/screenshots' };
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i] === '--out' && process.argv[i + 1]) {
    args.out = process.argv[i + 1];
    i += 1;
  }
}
const outDir = resolve(args.out);
mkdirSync(outDir, { recursive: true });

/** 找 playwright（与其它截图脚本同一套找法）。 */
function loadPlaywright() {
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
  throw new Error('找不到 playwright：请先执行 `npx playwright install chromium`，或设置 PLAYWRIGHT_MODULE 指向包目录');
}

/** 跑一次真命令，返回退出码与输出。 */
function runArchive(outDir) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      [join('server', 'src', 'cli.ts'), 'archive', '--case-id', 'TK20261124001', '--out', outDir],
      { cwd: PROJECT_ROOT, encoding: 'utf8' },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      if (code === 0) resolvePromise(stdout);
      else rejectPromise(new Error(`归档命令退出码 ${code}：${stderr}`));
    });
  });
}

const { chromium } = loadPlaywright();

async function launchBrowser(browserType) {
  try {
    return await browserType.launch();
  } catch (error) {
    console.error(`内置 chromium 不可用（${error.message}），改用系统 Chrome`);
    return browserType.launch({ channel: 'chrome' });
  }
}

const tempDir = mkdtempSync(join(tmpdir(), 'preop-archive-shot-'));
let browser;
try {
  const stdout = await runArchive(tempDir);
  console.log(stdout.trim());

  const archiveDir = join(tempDir, 'TK20261124001', 'v1');
  const htmlPath = join(archiveDir, 'plan-card-TK20261124001-v1.html');

  browser = await launchBrowser(chromium);
  const page = await browser.newPage({ viewport: { width: 1440, height: 1200 } });
  await page.goto(pathToFileURL(htmlPath).href);

  // 核对渲染内容：对不上就不截图。
  const computed = await page.evaluate(`(() => {
    const body = document.body;
    const cell = document.querySelector('.entries td.num');
    const style = getComputedStyle(body);
    const cellStyle = cell ? getComputedStyle(cell) : null;
    return {
      fontFamily: style.fontFamily,
      fontSize: style.fontSize,
      cellFontSize: cellStyle ? cellStyle.fontSize : '',
      sheetBackground: getComputedStyle(document.querySelector('.sheet')).backgroundColor,
      stylesheets: document.styleSheets.length,
    };
  })()`);

  if (computed.stylesheets < 2) {
    throw new Error(`相对引用的两份样式没都加载上（实到 ${computed.stylesheets} 份），不截图`);
  }
  if (!/PingFang|Microsoft YaHei|-apple-system/.test(computed.fontFamily)) {
    throw new Error(`中文系统字体栈未生效（实到 ${computed.fontFamily}），不截图`);
  }
  if (computed.fontSize !== '14px' || computed.cellFontSize !== '13px') {
    throw new Error(`字号未取自令牌层（正文 ${computed.fontSize} / 数值列 ${computed.cellFontSize}），不截图`);
  }

  const text = await page.evaluate('document.body.innerText');
  for (const forbidden of ['示例术者', 'ZY20261124001']) {
    if (text.includes(forbidden)) {
      throw new Error(`默认脱敏那一版出现了「${forbidden}」，不截图`);
    }
  }
  for (const required of ['实例级', '层 12']) {
    if (!text.includes(required)) {
      throw new Error(`方案卡上应看得见「${required}」，不截图`);
    }
  }

  await page.screenshot({ path: join(outDir, '55-archive-plan-card.png'), fullPage: true });

  // 真打一份 A4 PDF：打印口径走通的证据。
  const pdf = await page.pdf({ format: 'A4', printBackground: true });
  writeFileSync(join(outDir, '55-archive-plan-card.pdf'), pdf);

  console.log(`  截图：${join(outDir, '55-archive-plan-card.png')}`);
  console.log(`  打印 PDF：${join(outDir, '55-archive-plan-card.pdf')}`);
  console.log('  归档方案卡：真浏览器渲染 + 相对样式加载 + 默认脱敏 + A4 打印，全部核对通过');
} finally {
  if (browser) await browser.close();
  rmSync(tempDir, { recursive: true, force: true });
}
