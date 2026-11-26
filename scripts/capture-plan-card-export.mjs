#!/usr/bin/env node
/**
 * 采集方案卡导出页的真实运行截图（取证用，不是设计稿）。
 *
 * 脚本做六件事：
 * 1. 造一份**今天**的排台投递文件（真 xlsx，文件投递形态）放到临时 inbox；
 * 2. 播种演示库（真测量记录 + 真方案版本，第 2 版只含已绑定条目）；
 * 3. 起常驻服务（端口临时分配），等 /healthz 通过；
 * 4. 在浏览器里打开**真的导出页**（服务端渲染的那一版），核对渲染内容；
 * 5. 逐态截图：默认脱敏 / 显式含明细 / 文件导出（自带样式那一版）；
 *    另用 headless Chromium 的打印通道真打一份 A4 PDF，验证 @media print 走通；
 * 6. 收尾：停服务、清临时目录。
 *
 * 纪律：**内容对不上就不截图**——拍一张空的或半截的方案卡，比不拍更糟。
 * 默认脱敏那一版**不许**出现术者姓名与住院号；含明细那一版**必须**出现。
 *
 * 用法：
 *   node scripts/capture-plan-card-export.mjs --out docs/screenshots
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
const CASE_ID = 'TK20261124001';
const PLAN_VERSION = 2;
const workDir = join(tmpdir(), `preop-plan-card-capture-${process.pid}`);
const inboxDir = join(workDir, 'inbox');
const dbPath = join(workDir, 'plan-card-demo.db');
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
        CASE_ID,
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
/* 2. 播种演示库（第 2 版方案 = 只含已绑定条目）                          */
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
const PORT = 9121 + (process.pid % 200);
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 1200 }, deviceScaleFactor: 2 });

  const pageUrl = `${base}/api/v1/cases/${CASE_ID}/plans/${PLAN_VERSION}/plan-card`;

  /** 读导出页当前渲染出来的事实（用于「对不上就不截图」的守卫）。 */
  async function exportPageState() {
    return page.evaluate(() => {
      const rows = [...document.querySelectorAll('.entries tbody tr')];
      return {
        title: document.querySelector('.sheet__title')?.textContent ?? '',
        caseId: document.body.getAttribute('data-case-id') ?? '',
        mode: document.body.getAttribute('data-export-mode') ?? '',
        rowCount: rows.length,
        granularities: [...new Set(rows.map((row) => row.getAttribute('data-granularity')))],
        signatureSlots: document.querySelectorAll('.sig').length,
        missingSlots: document.querySelectorAll('.sig--missing').length,
        hints: [...document.querySelectorAll('.hint')].map((item) =>
          (item.querySelector('.hint__title')?.textContent ?? '').trim(),
        ),
        hasSurgeonName: (document.body.textContent ?? '').includes('张主治'),
        hasEncounterNo: (document.body.textContent ?? '').includes('ZY20261124001'),
        hasSeriesUid: (document.body.textContent ?? '').includes('1.2.840.113619'),
        toolbarVisible: Boolean(document.querySelector('.toolbar')),
      };
    });
  }

  /* 1) 默认脱敏：姓名与住院号都不许出现。 */
  await page.goto(pageUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.entries tbody tr', { timeout: 30000 });
  const defaultState = await exportPageState();
  console.log('默认脱敏态：', JSON.stringify(defaultState));

  if (defaultState.caseId !== CASE_ID) throw new Error('导出页台次号不对，不截图');
  if (defaultState.rowCount < 1) throw new Error('导出页没有条目行，不截图');
  if (defaultState.signatureSlots !== 3) throw new Error('三方签字位不齐，不截图');
  if (defaultState.mode !== 'default') throw new Error('默认不是脱敏态，不截图');
  if (defaultState.hasSurgeonName || defaultState.hasEncounterNo) {
    throw new Error('默认导出泄露了姓名或住院号，不截图');
  }
  if (!defaultState.hasSeriesUid) throw new Error('导出页没有序列 UID，不截图');
  if (defaultState.hints.length === 0) throw new Error('缺签字位时没有 R6 提示，不截图');

  await page.screenshot({ path: join(outDir, '49-plan-card-export.png'), fullPage: true });

  /* 2) 显式含明细：勾选后回服务端重取，姓名与住院号必须出现。 */
  await page.goto(`${pageUrl}?include_identifiable=1&actor=D0017`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('.entries tbody tr', { timeout: 30000 });
  const identifiableState = await exportPageState();
  console.log('含明细态：', JSON.stringify(identifiableState));
  if (identifiableState.mode !== 'explicit') throw new Error('勾选后没有切到含明细态，不截图');
  if (!identifiableState.hasSurgeonName || !identifiableState.hasEncounterNo) {
    throw new Error('含明细态缺姓名或住院号，不截图');
  }
  await page.screenshot({ path: join(outDir, '49-plan-card-export-identifiable.png'), fullPage: true });

  /* 3) 文件导出那一版（自带样式与脚本，离线也能打开）。
        文件走的是 attachment 下载，浏览器直接跳会触发下载而不是渲染——
        所以先把文件**落盘**，再用 file:// 打开截图，这也正好验证「拷走也能打开」。 */
  const fileResponse = await fetch(
    `${base}/api/v1/cases/${CASE_ID}/plans/${PLAN_VERSION}/plan-card/file`,
  );
  if (!fileResponse.ok) throw new Error(`文件导出失败：HTTP ${fileResponse.status}`);
  const fileHtml = await fileResponse.text();
  const offlinePath = join(workDir, 'plan-card-export-offline.html');
  writeFileSync(offlinePath, fileHtml, 'utf8');
  await page.goto(`file://${offlinePath}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.entries tbody tr', { timeout: 30000 });
  const fileState = await exportPageState();
  console.log('文件导出态：', JSON.stringify(fileState));
  if (fileState.rowCount < 1) throw new Error('文件导出那一版没有条目行，不截图');
  await page.screenshot({ path: join(outDir, '49-plan-card-export-file.png'), fullPage: true });

  /* 4) 打印通道：真打一份 A4 PDF，验证 @media print 走通（工具条不上纸）。 */
  const pdfPath = join(outDir, '49-plan-card-print.pdf');
  await page.pdf({ path: pdfPath, format: 'A4', printBackground: true, margin: { top: '14mm', bottom: '14mm', left: '12mm', right: '12mm' } });
  console.log(`打印 PDF：${pdfPath}`);

  console.log('截图完成。');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
  rmSync(workDir, { recursive: true, force: true });
}
