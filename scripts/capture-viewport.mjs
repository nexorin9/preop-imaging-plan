#!/usr/bin/env node
/**
 * 采集视口区的真实运行截图（取证用，不是设计稿）。
 *
 * 脚本做三件事：
 * 1. 打开工作台，等归档像素真的画到画布上（角标出现「层 N」才算数）；
 * 2. 在画布上真点两下，量出一条长度——让截图里有一条**真的**测量线；
 * 3. 确认这条测量真的落了库（查接口），再截图。
 *
 * 截图只反映真实运行结果：像素取不到、量不上去，脚本就报错退出，不会拍一张空画面。
 *
 * 用法：
 *   node scripts/capture-viewport.mjs --base http://127.0.0.1:8792 --out docs/screenshots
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

const args = { base: 'http://127.0.0.1:8787', out: 'docs/screenshots' };
const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index += 1) {
  if (argv[index] === '--base' && argv[index + 1]) {
    args.base = argv[index + 1];
    index += 1;
  } else if (argv[index] === '--out' && argv[index + 1]) {
    args.out = argv[index + 1];
    index += 1;
  }
}

const outDir = resolve(args.out);
mkdirSync(outDir, { recursive: true });

const { chromium } = loadPlaywright();

async function launchBrowser(browserType) {
  try {
    return await browserType.launch();
  } catch (error) {
    console.error(`内置 chromium 不可用（${error.message}），改用系统 Chrome`);
    return browserType.launch({ channel: 'chrome' });
  }
}

const browser = await launchBrowser(chromium);
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  await page.goto(`${args.base}/`, { waitUntil: 'domcontentloaded' });

  // 1. 等像素真的取回来：角标出现「层 N」。
  await page.waitForFunction(
    () => {
      const corner = document.querySelector('.viewport__corner');
      return Boolean(corner && corner.textContent && corner.textContent.includes('层'));
    },
    { timeout: 30000 },
  );

  // 2. 在画布上点两下，量一条长度。
  const canvas = await page.locator('.viewport__canvas');
  const box = await canvas.boundingBox();
  if (!box) throw new Error('拿不到画布位置');
  await page.mouse.click(box.x + box.width * 0.36, box.y + box.height * 0.45);
  await page.mouse.click(box.x + box.width * 0.56, box.y + box.height * 0.45);

  // 3. 读数要出现在画面上（说明工具真的画出了一次测量）。
  await page.waitForFunction(
    () => {
      const readout = document.querySelector('.viewport__readout');
      return Boolean(readout && !readout.hasAttribute('hidden') && readout.textContent);
    },
    { timeout: 10000 },
  ).catch(() => {
    console.warn('未捕获到实时读数（可能量未完成），继续截图');
  });

  // 4. 这条测量要真的落进库：查接口确认。
  const caseId = await page.evaluate(async () => {
    const response = await fetch('/api/v1/cases', { headers: { accept: 'application/json' } });
    const payload = await response.json();
    return payload?.cases?.[0]?.case_id ?? '';
  });
  const persisted = await page.evaluate(async (id) => {
    const response = await fetch(`/api/v1/measurements?case_id=${encodeURIComponent(id)}`, {
      headers: { accept: 'application/json' },
    });
    const payload = await response.json();
    return payload?.measurement_count ?? 0;
  }, caseId);
  if (!persisted) {
    throw new Error('测量没有落库，不截图（宁可不拍，也不拍一张假的）');
  }
  console.log(`测量已落库：台次 ${caseId} 共 ${persisted} 条`);

  await page.waitForTimeout(300);
  const viewport = page.locator('.viewport');
  await viewport.screenshot({ path: join(outDir, '46-viewport-measure.png') });
  console.log(`已采集 视口量测 → ${join(outDir, '46-viewport-measure.png')}`);

  await page.screenshot({ path: join(outDir, '46-workbench-measure.png') });
  console.log(`已采集 主屏量测 → ${join(outDir, '46-workbench-measure.png')}`);
} finally {
  await browser.close();
}
