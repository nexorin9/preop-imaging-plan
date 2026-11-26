#!/usr/bin/env node
/**
 * 采集真实运行截图 —— 脚本化、可重跑。
 *
 * 证据纪律：截图必须是**真实运行输出**（真起的服务 + 真浏览器渲染），
 * 禁止用设计稿、示意图或概念图冒充。本脚本只做「打开页面 → 等渲染 →
 * 截图」，不生成任何图像内容。
 *
 * 用法：
 *   node scripts/capture-screenshots.mjs [--base http://127.0.0.1:8787] [--out docs/screenshots]
 *
 * 依赖：playwright（含 chromium）。本轮不写进 package.json 的依赖树，
 * 因为院内网通常取不到包源；本机用 npx 缓存的 playwright 即可，
 * 找不到时设 PLAYWRIGHT_MODULE 指向 playwright 包目录。
 */

import { createRequire } from 'node:module';
import { mkdirSync, readdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);

function loadPlaywright() {
  const candidates = [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {
      /* 继续找下一个 */
    }
  }
  // 兜底：扫 npx 缓存里的 playwright 包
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

function parseArgs(argv) {
  const args = { base: 'http://127.0.0.1:8787', out: 'docs/screenshots' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base' && argv[i + 1]) {
      args.base = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--out' && argv[i + 1]) {
      args.out = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const { chromium } = loadPlaywright();
const outDir = resolve(args.out);
mkdirSync(outDir, { recursive: true });

/** 优先用 playwright 自带 chromium；本机没装浏览器时退回系统 Chrome。 */
async function launchBrowser(browserType) {
  try {
    return await browserType.launch();
  } catch (error) {
    console.error(`内置 chromium 不可用（${error.message}），改用系统 Chrome`);
    return browserType.launch({ channel: 'chrome' });
  }
}

/** 视口档位：1440 / 1024 / 768 / 390 */
const WIDTHS = [1440, 1024, 768, 390];

const browser = await launchBrowser(chromium);
try {
  for (const width of WIDTHS) {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      deviceScaleFactor: 2,
    });
    // 主屏常驻一条 SSE 连接（/api/v1/events/stream），网络**永远不会 idle**，
    // 所以不能等 networkidle：等「台次板表格真的渲染出来」才是对的判据。
    await page.goto(`${args.base}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.table--cases tbody tr', { timeout: 20000 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(outDir, `00-case-board-main-${width}.png`) });
    console.log(`已采集 主屏 ${width}px → ${join(outDir, `00-case-board-main-${width}.png`)}`);
    await page.close();
  }

  const statesPage = await browser.newPage({
    viewport: { width: 1440, height: 1200 },
    deviceScaleFactor: 2,
  });
  await statesPage.goto(`${args.base}/states.html`, { waitUntil: 'domcontentloaded' });
  await statesPage.waitForSelector('.states-page', { timeout: 20000 });
  await statesPage.waitForTimeout(400);
  await statesPage.screenshot({ path: join(outDir, '00-case-board-states.png'), fullPage: true });
  console.log(`已采集 七态样例 → ${join(outDir, '00-case-board-states.png')}`);
  await statesPage.close();
} finally {
  await browser.close();
}
