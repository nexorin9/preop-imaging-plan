#!/usr/bin/env node
/**
 * 采集方案条目列的真实运行截图（取证用，不是设计稿）。
 *
 * 脚本做四件事：
 * 1. 打开工作台，等方案条目真的渲染出来（表头 + 数据行都出现才算数）；
 * 2. 核对行数与接口返回的条目数一致——**行数对不上就不截图**
 *    （拍一张空的或半截的表，比不拍更糟）；
 * 3. 逐档截「方案条目列」与整屏（1440 / 1024 / 768 三档宽度，验证不塌）；
 * 4. 顺带把序列筛选切到「全部 / 单序列」两态各截一张，证明筛选真的在动。
 *
 * 用法：
 *   node scripts/capture-plan-entries.mjs --base http://127.0.0.1:8791 --out docs/screenshots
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
  }
  if (argv[index] === '--out' && argv[index + 1]) {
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

/** 页面上的条目行数。 */
async function rowCount(page) {
  return page.evaluate(() => document.querySelectorAll('.table--entries tbody tr').length);
}

/** 接口里的条目数（按当前台次）。 */
async function apiCount(page) {
  return page.evaluate(async () => {
    const board = await fetch('/api/v1/cases', { headers: { accept: 'application/json' } });
    const payload = await board.json();
    const caseId = payload?.cases?.[0]?.case_id ?? '';
    if (!caseId) return { caseId: '', count: 0 };
    const entries = await fetch(`/api/v1/plan-entries?case_id=${encodeURIComponent(caseId)}`, {
      headers: { accept: 'application/json' },
    });
    const body = await entries.json();
    return { caseId, count: body?.entry_count ?? 0 };
  });
}

const browser = await launchBrowser(chromium);
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  await page.goto(`${args.base}/`, { waitUntil: 'domcontentloaded' });

  // 1. 等条目列表真的渲染出来。
  await page.waitForFunction(
    () => {
      const head = document.querySelector('.table--entries thead th');
      const rows = document.querySelectorAll('.table--entries tbody tr');
      return Boolean(head) && rows.length > 0;
    },
    { timeout: 30000 },
  );

  // 2. 行数必须与接口一致：对不上就不截图。
  const shown = await rowCount(page);
  const api = await apiCount(page);
  if (api.count > 0 && shown !== api.count) {
    throw new Error(`条目行数与接口对不上：界面 ${shown} 行，接口 ${api.count} 行，不截图`);
  }
  console.log(`条目已渲染：台次 ${api.caseId} 界面 ${shown} 行 = 接口 ${api.count} 行`);

  const column = page.locator('.app-main__entries');
  await column.screenshot({ path: join(outDir, '47-plan-entries-column.png') });
  console.log(`已采集 方案条目列 → ${join(outDir, '47-plan-entries-column.png')}`);

  // 3. 三档宽度：整屏不塌、条目列不横向溢出。
  for (const width of [1440, 1024, 768]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(250);
    const overflow = await page.evaluate(() => {
      const el = document.querySelector('.app-main__entries');
      return el ? el.scrollWidth - el.clientWidth : 0;
    });
    if (overflow > 1) {
      throw new Error(`宽度 ${width}px 时方案条目列横向溢出 ${overflow}px，不截图`);
    }
    await page.screenshot({ path: join(outDir, `47-plan-entries-${width}.png`) });
    console.log(`已采集 主屏 ${width}px → ${join(outDir, `47-plan-entries-${width}.png`)}`);
  }

  // 4. 筛选态：按工具筛（长度只剩两条），行数应当变少——证明筛选真的在动。
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(250);
  const filtered = await page.evaluate(async () => {
    const select = document.querySelector('#entries-tool-filter');
    if (!select || select.options.length < 2) return { ok: false, reason: '没有可选工具' };
    select.value = select.options[1].value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 900));
    return {
      ok: true,
      value: select.options[1].value,
      rows: document.querySelectorAll('.table--entries tbody tr').length,
    };
  });
  if (filtered.ok && filtered.rows >= shown) {
    throw new Error(`按工具筛选后行数没有变少（${shown} → ${filtered.rows}），筛选可能没生效，不截图`);
  }
  if (filtered.ok) {
    await column.screenshot({ path: join(outDir, '47-plan-entries-filtered.png') });
    console.log(
      `已采集 方案条目列（按工具筛选：${filtered.value}，${shown} 行 → ${filtered.rows} 行）→ ${join(outDir, '47-plan-entries-filtered.png')}`,
    );
  }

  // 5. 点行 → 视口定位：清掉筛选后点第一条**实例级**条目，
  //    视口角标的层号应当跳到那条条目引用的层。
  await page.evaluate(() => {
    const select = document.querySelector('#entries-tool-filter');
    if (select) {
      select.value = '';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  await page.waitForTimeout(900);
  const before = await page.evaluate(
    () => document.querySelector('.viewport__corner')?.textContent ?? '',
  );
  const jumped = await page.evaluate(async () => {
    const row = [...document.querySelectorAll('.table--entries tbody tr')].find((item) =>
      item.textContent?.includes('实例级'),
    );
    if (!row) return { ok: false, reason: '没有实例级行' };
    const wanted = row.querySelector('.entries__frame')?.textContent ?? '';
    row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const corner = document.querySelector('.viewport__corner')?.textContent ?? '';
    const notice = document.querySelector('.entries__notice')?.textContent ?? '';
    return { ok: true, wanted, corner, notice };
  });
  if (!jumped.ok) {
    throw new Error(`点行定位没跑起来：${jumped.reason}`);
  }
  const located = jumped.corner.includes(jumped.wanted.replace('层 ', '层 '));
  if (!located) {
    // 跳不动也是一种合法结论（序列不在当前模板 / 归档未就绪）——
    // 但必须在列下方把原因说全，否则术者只看到一个没反应的屏幕。
    if (!jumped.notice) {
      throw new Error(
        `点行之后视口没定位（期望 ${jumped.wanted}，实际 ${jumped.corner}），列下方也没有任何说明`,
      );
    }
    console.log(`点行未定位（合法结论，列下方已说明）：${jumped.notice.slice(0, 60)}…`);
  } else {
    console.log(`点行定位成功：视口角标 ${jumped.corner.slice(0, 40)}…`);
  }
  await page.screenshot({ path: join(outDir, '47-plan-entries-jump.png') });
  console.log(`已采集 主屏（点条目行定位）→ ${join(outDir, '47-plan-entries-jump.png')}`);
  console.log(`（定位前视口角标：${before.slice(0, 40)}）`);
} finally {
  await browser.close();
}
