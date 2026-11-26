#!/usr/bin/env node
/**
 * 采集界面状态的真实运行截图（T50：加载 / 空 / 错三态 + 操作反馈）。
 *
 * 脚本做三件事：
 * 1. **加载态**：把归档序列接口挂起，界面停在「正在检索归档序列…」，
 *    拍下骨架屏 + 一行可复制的请求串（这张图证明请求串真的在界面上）；
 * 2. **错态**：让归档接口回 401，界面停在错态三段（错误码 + 降级说明 +
 *    已发生的动作），拍下整屏；
 * 3. **主屏**：正常放行，点一次「保存草稿」，拍下按钮按下后的反馈与
 *    草稿徽标切换（这三条动作之一）。
 *
 * 截图只反映真实运行结果：状态没出现就报错退出，不拍一张假的。
 *
 * 用法：
 *   node scripts/capture-ui-states.mjs --base http://127.0.0.1:8787 --out docs/screenshots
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

const args = { base: 'http://127.0.0.1:8787', out: 'docs/screenshots', day: '2026-11-25' };
const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index += 1) {
  if (argv[index] === '--base' && argv[index + 1]) {
    args.base = argv[index + 1];
    index += 1;
  } else if (argv[index] === '--out' && argv[index + 1]) {
    args.out = argv[index + 1];
    index += 1;
  } else if (argv[index] === '--day' && argv[index + 1]) {
    args.day = argv[index + 1];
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
  /* ------------------------------------------------------------------ */
  /* 1. 加载态：挂起归档序列接口，看骨架屏与可复制请求串                  */
  /* ------------------------------------------------------------------ */
  const loadingPage = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
  });
  await loadingPage.route('**/api/v1/archive/series**', async (route) => {
    // 挂起 20 秒：界面停在加载态，够拍一张图。
    await new Promise((resolve) => setTimeout(resolve, 20000));
    await route.abort();
  });
  await loadingPage.goto(`${args.base}/`, { waitUntil: 'domcontentloaded' });
  await loadingPage.waitForFunction(
    () => {
      const layer = document.querySelector('.viewport__state');
      const caption = document.querySelector('.state-loading__caption');
      return Boolean(layer && !layer.hasAttribute('hidden') && caption && caption.textContent);
    },
    { timeout: 20000 },
  );
  const loadingText = await loadingPage.locator('.viewport__state').innerText();
  if (!loadingText.includes('正在检索归档序列')) {
    throw new Error(`加载文案不对：${loadingText.slice(0, 120)}`);
  }
  if (!loadingText.includes('/api/v1/archive/series')) {
    throw new Error('加载态没有可复制的请求串');
  }
  await loadingPage.screenshot({ path: join(outDir, '50-ui-loading.png') });
  console.log(`已采集 加载态 → ${join(outDir, '50-ui-loading.png')}`);
  await loadingPage.close();

  /* ------------------------------------------------------------------ */
  /* 2. 错态：归档接口回 401，看错态三段                                  */
  /* ------------------------------------------------------------------ */
  const errorPage = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
  });
  await errorPage.route('**/api/v1/archive/series**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({
        ok: false,
        case_id: 'TK20261125001',
        series: [],
        code: 'DICOMWEB_UNAUTHORIZED',
        message: '归档服务未授权：没有拿到 Bearer 凭据。',
        badge: '需重新授权',
        tone: 'error',
        scope: 'this_case',
        action: '让信息科重新授权归档服务，再点刷新台次。',
      }),
    });
  });
  await errorPage.goto(`${args.base}/`, { waitUntil: 'domcontentloaded' });
  await errorPage.waitForFunction(
    () => {
      const layer = document.querySelector('.viewport__state');
      return Boolean(layer && layer.getAttribute('data-state') === 'error');
    },
    { timeout: 20000 },
  );
  const errorText = await errorPage.locator('.viewport__state').innerText();
  for (const part of ['DICOMWEB_UNAUTHORIZED', '归档服务未授权', '已发生的动作']) {
    if (!errorText.includes(part)) {
      throw new Error(`错态缺「${part}」：${errorText.slice(0, 200)}`);
    }
  }
  await errorPage.screenshot({ path: join(outDir, '50-ui-error.png') });
  console.log(`已采集 错态 → ${join(outDir, '50-ui-error.png')}`);
  await errorPage.close();

  /* ------------------------------------------------------------------ */
  /* 3. 主屏：正常放行，点一次「保存草稿」，看反馈与徽标切换              */
  /* ------------------------------------------------------------------ */
  const mainPage = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
  });
  // 台次板默认读「今天」。样例投递文件落在 2026-11-25，
  // 这里把台次板请求改写成那一天（只改这一条请求，其余照常走真接口）。
  await mainPage.route('**/api/v1/cases**', async (route) => {
    const url = new URL(route.request().url());
    const isBoardList = url.pathname === '/api/v1/cases';
    if (!isBoardList) {
      await route.continue();
      return;
    }
    url.searchParams.set('date', args.day);
    await route.continue({ url: url.toString() });
  });
  await mainPage.goto(`${args.base}/`, { waitUntil: 'domcontentloaded' });
  await mainPage.waitForFunction(
    () => Boolean(document.querySelector('[data-role="save-draft"]')),
    { timeout: 20000 },
  );
  // 先量一条（走真接口），这样「保存草稿」有真东西可存。
  const caseId = await mainPage.evaluate(async (day) => {
    const response = await fetch(`/api/v1/cases?date=${encodeURIComponent(day)}`, {
      headers: { accept: 'application/json' },
    });
    const payload = await response.json();
    const first = payload?.cases?.[0]?.case_id ?? '';
    if (first === '') return '';
    const created = await fetch('/api/v1/measurements', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        case_id: first,
        tool_name: 'length',
        points: [
          { x: 120.5, y: 240.25 },
          { x: 208.5, y: 240.25 },
        ],
        unit: 'mm',
        param_name: '测量长度',
        study_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750000001',
        reference_series_uid: '1.2.840.113619.2.55.3.604688435.782.1750010001',
        sop_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750010001.12',
        frame_number: 12,
        created_by: 'D0017',
      }),
    });
    return created.ok ? first : '';
  }, args.day);
  if (caseId === '') {
    throw new Error('没能为台次建出测量，不截图（宁可不拍，也不拍一张假的）');
  }
  const before = await mainPage.locator('[data-role="draft-badge"]').innerText();
  await mainPage.click('[data-role="save-draft"]');
  // 保存成功的反馈：提示条出现 + 徽标切到「草稿 vN」。
  await mainPage.waitForFunction(
    () => {
      const badge = document.querySelector('[data-role="draft-badge"]');
      const toast = document.querySelector('.toast');
      return (
        Boolean(badge && badge.textContent && badge.textContent.includes('草稿 v')) &&
        Boolean(toast && !toast.hasAttribute('hidden'))
      );
    },
    { timeout: 20000 },
  );
  const after = await mainPage.locator('[data-role="draft-badge"]').innerText();
  // 面板各带一条提示条（条目列一条、确认层一条），取第一条即可。
  const toastText = await mainPage.locator('.toast').first().innerText();
  console.log(`草稿徽标：${before} → ${after}；提示条：${toastText}`);
  await mainPage.screenshot({ path: join(outDir, '50-ui-save-draft.png') });
  console.log(`已采集 保存草稿反馈 → ${join(outDir, '50-ui-save-draft.png')}`);
  await mainPage.close();
} finally {
  await browser.close();
}
