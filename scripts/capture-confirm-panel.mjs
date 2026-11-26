#!/usr/bin/env node
/**
 * 采集确认层的真实运行截图（取证用，不是设计稿）。
 *
 * 脚本做六件事：
 * 1. 造一份**今天**的排台投递文件（真 xlsx，文件投递形态）放到临时 inbox；
 * 2. 播种演示库（真测量记录 + 真方案版本 + 真状态机）；
 * 3. 起常驻服务（端口临时分配），等 /healthz 通过；
 * 4. 在浏览器里打开工作台，填第二种身份标识，等确认层真的渲染出来；
 * 5. 逐态截图：可确认 / R1 拒判 / 非术者置灰 / 未开放入口；
 * 6. 收尾：停服务、清临时目录。
 *
 * 纪律：**行数与状态对不上就不截图**——拍一张空的或半截的确认层，比不拍更糟。
 *
 * 用法：
 *   node scripts/capture-confirm-panel.mjs --out docs/screenshots
 */

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { buildXlsx } from '../server/src/adapters/__tests__/xlsxWriter.ts';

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

const args = { out: 'docs/screenshots' };
const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index += 1) {
  if (argv[index] === '--out' && argv[index + 1]) {
    args.out = argv[index + 1];
    index += 1;
  }
}

const PROJECT_ROOT = resolve(import.meta.dirname, '..');
const outDir = resolve(args.out);
mkdirSync(outDir, { recursive: true });

/** 东八区当天日期（YYYY-MM-DD）。 */
function todayInShanghai(now = new Date()) {
  return new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

const DAY = todayInShanghai();
const workDir = join(tmpdir(), `preop-confirm-capture-${process.pid}`);
const inboxDir = join(workDir, 'inbox');
const dbPath = join(workDir, 'confirm-demo.db');
mkdirSync(inboxDir, { recursive: true });

/* ------------------------------------------------------------------ */
/* 1. 今天的排台投递文件（真 xlsx · 文件投递形态）                        */
/* ------------------------------------------------------------------ */
const deliveryBytes = buildXlsx([
  {
    name: '排台',
    rows: [
      [
        '台次号',
        '住院号',
        '患者标识',
        '手术科室',
        '手术级别',
        '手术部位',
        '排台时间',
        '术者代码',
        '术者姓名',
        '台次状态',
      ],
      [
        'TK20261124001',
        'ZY20261124001',
        'P0001',
        'ORTHO',
        '3',
        'FEMUR_NECK',
        `${DAY} 08:30:00`,
        'D0017',
        '张主治',
        '已排台',
      ],
    ],
  },
]);
writeFileSync(join(inboxDir, `排台_${DAY}_东院区.xlsx`), deliveryBytes);

/* ------------------------------------------------------------------ */
/* 2. 播种演示库                                                          */
/* ------------------------------------------------------------------ */
await new Promise((resolvePromise, rejectPromise) => {
  const child = spawn(
    process.execPath,
    [join(PROJECT_ROOT, 'scripts', 'seed-confirm-demo.ts'), '--db', dbPath],
    { cwd: PROJECT_ROOT, stdio: 'inherit' },
  );
  child.on('exit', (code) =>
    code === 0 ? resolvePromise() : rejectPromise(new Error(`播种失败，退出码 ${code}`)),
  );
});

/* ------------------------------------------------------------------ */
/* 3. 起常驻服务                                                          */
/* ------------------------------------------------------------------ */
const PORT = 8891 + (process.pid % 200);
const server = spawn(process.execPath, [join(PROJECT_ROOT, 'server', 'src', 'cli.ts'), 'serve'], {
  cwd: PROJECT_ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    PREOP_DB_PATH: dbPath,
    SCHEDULING_FILE_DIR: inboxDir,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const serverLog = [];
server.stdout.on('data', (chunk) => serverLog.push(String(chunk)));
server.stderr.on('data', (chunk) => serverLog.push(String(chunk)));

const base = `http://127.0.0.1:${PORT}`;

/** 等服务健康检查通过。 */
async function waitForHealth(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/healthz`);
      if (response.ok) return;
    } catch {
      /* 服务还没起来 */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`服务在 ${timeoutMs} ms 内没起来：\n${serverLog.join('')}`);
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

let browser;
try {
  await waitForHealth();
  console.log(`服务已就绪：${base}`);

  browser = await launchBrowser(chromium);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });

  /** 等确认层真的渲染出来（摘要行 + 身份行都要在）。 */
  async function waitForPanel() {
    await page.waitForFunction(
      () => {
        const title = document.querySelector('.confirm-bar__title');
        const identity = document.querySelector('.confirm-bar__identity');
        return Boolean(title) && Boolean(identity);
      },
      { timeout: 30000 },
    );
  }

  /** 读确认层当前状态（用于「对不上就不截图」的守卫）。 */
  async function panelState() {
    return page.evaluate(() => {
      const panel = document.querySelector('.confirm-bar');
      const confirmButton = document.querySelector('[data-role="confirm-plan"]');
      const rejects = [...document.querySelectorAll('.confirm-card--reject')].map((item) =>
        (item.getAttribute('data-rule-id') ?? ''),
      );
      const prompts = [...document.querySelectorAll('.confirm-card--prompt')].map((item) =>
        (item.getAttribute('data-rule-id') ?? ''),
      );
      return {
        summary: document.querySelector('.confirm-bar__head')?.textContent ?? '',
        hasConfirmButton: Boolean(confirmButton),
        confirmDisabled: confirmButton ? confirmButton.hasAttribute('disabled') : null,
        rejects,
        prompts,
        blocked: document.querySelector('.confirm-bar__blocked-text')?.textContent ?? '',
        text: panel?.textContent ?? '',
      };
    });
  }

  // 1) 可确认态：填第二种身份标识 → 确认入口出现、按钮可点、提示不阻断。
  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
  await waitForPanel();
  await page.fill('#confirm-second-identity', 'P0001');
  await page.waitForTimeout(1200);
  const ready = await panelState();
  if (!ready.hasConfirmButton) {
    throw new Error('填了第二种身份标识后确认按钮仍未出现，确认入口口径有问题，不截图');
  }
  if (ready.confirmDisabled !== false) {
    throw new Error(`确认按钮仍是置灰态（${ready.confirmDisabled}），不截图`);
  }
  if (ready.prompts.length === 0) {
    throw new Error('确认层没有黄底提示，提示不阻断这一态没拍到，不截图');
  }
  console.log(`可确认态：${ready.summary}｜提示 ${ready.prompts.join('、')}｜拒判 ${ready.rejects.join('、') || '无'}`);
  await page.screenshot({ path: join(outDir, '48-confirm-panel-ready.png') });
  await page.locator('.confirm-bar').screenshot({ path: join(outDir, '48-confirm-panel-bar.png') });
  console.log(`已采集 确认层（可确认）→ ${join(outDir, '48-confirm-panel-ready.png')}`);

  // 2) R1 拒判态：回看第 1 版（含待补条目）。
  await page.goto(`${base}/?plan=1`, { waitUntil: 'domcontentloaded' });
  await waitForPanel();
  await page.fill('#confirm-second-identity', 'P0001');
  await page.waitForTimeout(1200);
  const rejected = await panelState();
  if (!rejected.rejects.includes('R1')) {
    throw new Error(`第 1 版没有出现 R1 拒判卡（实际拒判 ${rejected.rejects.join('、') || '无'}），不截图`);
  }
  if (rejected.confirmDisabled !== true) {
    throw new Error('有 R1 拒判时确认按钮却不是置灰态，不截图');
  }
  console.log(`拒判态：拒判 ${rejected.rejects.join('、')}｜提示 ${rejected.prompts.join('、')}`);
  await page.locator('.confirm-bar').screenshot({ path: join(outDir, '48-confirm-panel-reject.png') });
  console.log(`已采集 确认层（R1 拒判）→ ${join(outDir, '48-confirm-panel-reject.png')}`);

  // 3) 非术者态：当前登录工号不是本台次术者 → 按钮置灰 + R3 拒判卡。
  await page.goto(`${base}/?actor=D0099`, { waitUntil: 'domcontentloaded' });
  await waitForPanel();
  await page.fill('#confirm-second-identity', 'P0001');
  await page.waitForTimeout(1200);
  const other = await panelState();
  if (!other.hasConfirmButton || other.confirmDisabled !== true) {
    throw new Error('非术者登录时确认按钮没有置灰，不截图');
  }
  if (!other.rejects.includes('R3')) {
    throw new Error(`非术者登录时没有 R3 拒判卡（实际 ${other.rejects.join('、') || '无'}），不截图`);
  }
  console.log(`非术者态：拒判 ${other.rejects.join('、')}｜说明 ${other.blocked.slice(0, 48)}…`);
  await page.locator('.confirm-bar').screenshot({ path: join(outDir, '48-confirm-panel-not-surgeon.png') });
  console.log(`已采集 确认层（非术者置灰）→ ${join(outDir, '48-confirm-panel-not-surgeon.png')}`);

  // 4) 未开放入口态：清空第二种身份标识 → 确认入口不出现。
  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
  await waitForPanel();
  await page.fill('#confirm-second-identity', '');
  await page.waitForTimeout(1200);
  const noIdentity = await panelState();
  if (noIdentity.hasConfirmButton) {
    throw new Error('没带第二种身份标识时确认入口仍然出现，不截图');
  }
  if (!noIdentity.blocked.includes('patient_id')) {
    throw new Error(`未开放入口态没有写清缺哪一种标识（${noIdentity.blocked}），不截图`);
  }
  console.log(`未开放入口态：${noIdentity.blocked.slice(0, 48)}…`);
  await page.locator('.confirm-bar').screenshot({ path: join(outDir, '48-confirm-panel-no-identity.png') });
  console.log(`已采集 确认层（未开放入口）→ ${join(outDir, '48-confirm-panel-no-identity.png')}`);

  console.log('确认层截图采集完成。');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
  rmSync(workDir, { recursive: true, force: true });
}
