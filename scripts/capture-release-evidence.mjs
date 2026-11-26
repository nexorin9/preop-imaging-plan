#!/usr/bin/env node
/**
 * 发布取证截图（T56）——**真实运行输出**，不是设计稿。
 *
 * 采什么：
 *   01-case-board.png    主屏满数据（台次板有行 · 视口真的画出影像 · 方案条目列有条目）
 *   02-empty.png        空态（另起一个服务实例，投递目录为空 → 台次板真的 0 台）
 *   03-error.png        错态（归档替身真的回 401 → 产品真的走了一次出站调用）
 *   04-loading.png      加载态（归档替身真的挂住 20 秒 → 界面停在「正在检索归档序列…」）
 *   05-width-*.png      1440 / 1024 / 768 / 390 四档宽度，断言不横向溢出
 *   06-plan-card.png    真实导出的方案卡（服务自己那条导出页接口）
 *   07-export-csv.png   真实导出的 CSV（CLI 导出的文件，按 text/plain 原样呈现）
 *
 * 证据纪律（为什么不是「拍一张好看的」）：
 * 1. **先看断言再看截图**：每一张截图前都先核对画面上真的出现了那一态
 *    （台次板有行、视口画布真的画了像素、错态三段齐全……）。
 *    断言不过就抛错退出，**宁可不拍，也不拍一张假的**。
 * 2. **故障是真的**：错态与加载态不是在前端改响应，而是让归档替身真的回 401 /
 *    真的挂住，产品真的走了一次出站调用才落到那一态。
 * 3. **数据是真的**：测量走 `POST /api/v1/measurements` 真落库，方案卡走真导出接口，
 *    CSV 走真导出命令；截图里的每一行都来自真实产物。
 *
 * 用法：
 *   node scripts/capture-release-evidence.mjs [--out docs/screenshots] [--day YYYY-MM-DD]
 *
 * 依赖：playwright（含 chromium）。找不到时设 PLAYWRIGHT_MODULE 指向 playwright 包目录；
 * 内置 chromium 起不来时退回系统 Chrome（与其它采集脚本一致）。
 */

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/* -------------------------------------------------------------------------- */
/* 参数                                                                       */
/* -------------------------------------------------------------------------- */

const args = {
  out: join(PROJECT_ROOT, 'docs', 'screenshots'),
  day: shanghaiToday(),
  deliveryDir: join(PROJECT_ROOT, 'tests', 'samples', 'delivery'),
  mainPort: 8787,
  emptyPort: 8788,
  errorPort: 8789,
  slowPort: 8790,
  archivePort: 8799,
  archive401Port: 8800,
  archiveSlowPort: 8801,
  csvPort: 8802,
  schedulingStubPort: 8803,
};

const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index += 1) {
  const flag = argv[index];
  const value = argv[index + 1];
  if (flag === '--out' && value) {
    args.out = resolve(value);
    index += 1;
  } else if (flag === '--day' && value) {
    args.day = value;
    index += 1;
  } else if (flag === '--delivery-dir' && value) {
    args.deliveryDir = resolve(value);
    index += 1;
  }
}

/** 上海时区的今天（排台日按院内习惯走东八区）。 */
function shanghaiToday() {
  const shifted = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

/* -------------------------------------------------------------------------- */
/* 进程与就绪等待                                                             */
/* -------------------------------------------------------------------------- */

const children = [];

function startProcess(label, command, commandArgs, env) {
  const child = spawn(command, commandArgs, {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    if (process.env.CAPTURE_VERBOSE === '1') process.stdout.write(`[${label}] ${chunk}`);
  });
  child.stderr.on('data', (chunk) => {
    if (process.env.CAPTURE_VERBOSE === '1') process.stderr.write(`[${label}] ${chunk}`);
  });
  children.push(child);
  return child;
}

async function waitForHttp(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'unknown';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  }
  throw new Error(`等不到 ${url} 就绪（${lastError}）`);
}

function stopAll() {
  for (const child of children) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* 已经退了 */
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Playwright                                                                 */
/* -------------------------------------------------------------------------- */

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
  throw new Error(
    '找不到 playwright：请先执行 `npx playwright install chromium`，或设置 PLAYWRIGHT_MODULE 指向包目录',
  );
}

async function launchBrowser(browserType) {
  try {
    return await browserType.launch();
  } catch (error) {
    console.error(`内置 chromium 不可用（${error.message}），改用系统 Chrome`);
    return browserType.launch({ channel: 'chrome' });
  }
}

/* -------------------------------------------------------------------------- */
/* 采集清单（每一条都带自己的断言）                                            */
/* -------------------------------------------------------------------------- */

/** 采集记录：写进 reports/capture-evidence.json，作为截图的取证台账。 */
const evidence = [];

/**
 * 截一张图：先跑断言，再截图。
 * 断言不过就抛错——脚本因此失败，**不会**留下那张假的截图。
 */
async function capture(browser, options) {
  const page = await browser.newPage({
    viewport: options.viewport,
    deviceScaleFactor: 2,
  });
  try {
    await page.goto(options.url, { waitUntil: 'domcontentloaded' });
    if (options.prepare) await options.prepare(page);
    if (options.assert) {
      const detail = await options.assert(page);
      if (detail === false || detail === undefined || detail === null) {
        throw new Error(`断言不过：${options.name}`);
      }
    }
    await page.waitForTimeout(options.settleMs ?? 400);
    await page.screenshot({ path: join(args.out, options.file), fullPage: options.fullPage ?? false });
    evidence.push({ file: options.file, name: options.name, url: options.url, detail: options.detail ?? '' });
    console.log(`已采集 ${options.file}（${options.name}）`);
  } finally {
    await page.close();
  }
}

/** 页面里没有横向溢出（宽度塌了会横向滚动，那不算「布局不塌」）。 */
async function assertNoHorizontalOverflow(page) {
  const overflow = await page.evaluate(() => {
    const doc = document.documentElement;
    return { scroll: doc.scrollWidth, client: doc.clientWidth };
  });
  if (overflow.scroll > overflow.client + 1) {
    throw new Error(`横向溢出：内容宽 ${overflow.scroll} > 视口宽 ${overflow.client}`);
  }
  return `视口 ${overflow.client}px，内容宽 ${overflow.scroll}px（不溢出）`;
}

/* -------------------------------------------------------------------------- */
/* 主流程                                                                     */
/* -------------------------------------------------------------------------- */

async function main() {
  mkdirSync(args.out, { recursive: true });
  const deliveryFile = join(args.deliveryDir, `排台_${args.day}_东院区.xlsx`);
  if (!existsSync(deliveryFile)) {
    // 当天没有投递文件就现生成一份（脚本化、可重跑）。
    console.log(`当天（${args.day}）没有投递文件，先生成一份：${deliveryFile}`);
    startProcess('gen-delivery', process.execPath, [
      join(PROJECT_ROOT, 'scripts', 'gen-sample-delivery.ts'),
      '--day',
      args.day,
    ], {});
    await new Promise((resolveWait) => setTimeout(resolveWait, 1500));
    if (!existsSync(deliveryFile)) throw new Error(`投递文件没生成出来：${deliveryFile}`);
  }

  /* --- 归档替身：正常 / 401 / 挂住 20 秒 --- */
  startProcess('archive', process.execPath, [
    join(PROJECT_ROOT, 'scripts', 'dev-archive-stub.mjs'),
    '--port',
    String(args.archivePort),
  ], {});
  startProcess('archive-401', process.execPath, [
    join(PROJECT_ROOT, 'scripts', 'dev-archive-stub.mjs'),
    '--port',
    String(args.archive401Port),
    '--status',
    '401',
  ], {});
  startProcess('archive-slow', process.execPath, [
    join(PROJECT_ROOT, 'scripts', 'dev-archive-stub.mjs'),
    '--port',
    String(args.archiveSlowPort),
    '--delay-ms',
    '20000',
  ], {});
  await waitForHttp(`http://127.0.0.1:${args.archivePort}/dicom-web/studies?PatientID=probe`);

  /* --- 产品服务：主屏 / 空态 / 错态 / 加载态 --- */
  const emptyDir = join(tmpdir(), `preop-empty-${process.pid}`);
  mkdirSync(emptyDir, { recursive: true });

  /* 空态走**排台正式接口**：本机起一个排台接口替身，真的回一次「今天没有台次」
     （顶层空数组）。为什么不用「投递目录为空」：目录里没有当天的文件时，产品按
     设计判成「当日投递缺失 → 改走排台接口」，那是**来源受限**，不是空态；
     而排台接口真的回了空列表，才是产品定义的空态（「今天没有排台」）。 */
  const schedulingStub = createServer((req, res) => {
    if ((req.url ?? '').startsWith('/api/v1/surgery-cases')) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end('[]');
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end('{"error":"not found"}');
  });
  await new Promise((resolveListen) => schedulingStub.listen(args.schedulingStubPort, '127.0.0.1', resolveListen));

  const mainDb = join(PROJECT_ROOT, 'data', 'capture-main.db');
  const serverEnv = (port, archivePort, deliveryDir, dbPath) => ({
    PORT: String(port),
    DICOMWEB_BASE_URL: `http://127.0.0.1:${archivePort}/dicom-web`,
    DICOMWEB_TOKEN: 'capture-demo-token',
    SCHEDULING_FILE_DIR: deliveryDir,
    PREOP_DB_PATH: dbPath,
  });

  const emptyEnv = {
    ...serverEnv(args.emptyPort, args.archivePort, emptyDir, join(PROJECT_ROOT, 'data', 'capture-empty.db')),
    PREOP_CASE_SOURCE: 'scheduling_api',
    OR_SCHEDULING_BASE_URL: `http://127.0.0.1:${args.schedulingStubPort}`,
    OR_SCHEDULING_TRUSTED_ROOT: `http://127.0.0.1:${args.schedulingStubPort}`,
    OR_SCHEDULING_TOKEN: 'capture-demo-token',
  };

  startProcess('server-main', process.execPath, [join(PROJECT_ROOT, 'server', 'src', 'cli.ts'), 'serve'],
    serverEnv(args.mainPort, args.archivePort, args.deliveryDir, mainDb));
  startProcess('server-empty', process.execPath, [join(PROJECT_ROOT, 'server', 'src', 'cli.ts'), 'serve'],
    emptyEnv);
  startProcess('server-error', process.execPath, [join(PROJECT_ROOT, 'server', 'src', 'cli.ts'), 'serve'],
    serverEnv(args.errorPort, args.archive401Port, args.deliveryDir, join(PROJECT_ROOT, 'data', 'capture-error.db')));
  startProcess('server-slow', process.execPath, [join(PROJECT_ROOT, 'server', 'src', 'cli.ts'), 'serve'],
    serverEnv(args.slowPort, args.archiveSlowPort, args.deliveryDir, join(PROJECT_ROOT, 'data', 'capture-slow.db')));

  await waitForHttp(`http://127.0.0.1:${args.mainPort}/healthz`);
  await waitForHttp(`http://127.0.0.1:${args.emptyPort}/healthz`);
  await waitForHttp(`http://127.0.0.1:${args.errorPort}/healthz`);
  await waitForHttp(`http://127.0.0.1:${args.slowPort}/healthz`);

  /* --- 主屏：先经真接口建测量与草稿方案，界面才有真数据 --- */
  const base = `http://127.0.0.1:${args.mainPort}`;
  const boardPayload = await (await fetch(`${base}/api/v1/cases`)).json();
  const cases = boardPayload.cases ?? [];
  if (cases.length === 0) throw new Error('台次板一条台次都没有，主屏没东西可截');
  const targetCase = cases[0];
  const caseId = targetCase.case_id;
  const encounterNo = targetCase.encounter_no;

  /* 先让产品自己去归档取一次序列清单（真出站调用）：
     绑定校验（R1「引用的影像标识必须真实存在」）拿的就是这份清单。
     清单没取到之前就建方案，条目会被判成「待补」（引用找不到实例），
     截出来的方案卡便是一张全待补的空壳——那是取数顺序不对，不是产品对。 */
  const seriesUrl = `${base}/api/v1/archive/series?encounter_no=${encodeURIComponent(encounterNo)}&case_id=${encodeURIComponent(caseId)}`;
  const seriesPayload = await (await fetch(seriesUrl)).json();
  const usableSeries = (seriesPayload.series ?? []).filter((item) => item.usable);
  if (usableSeries.length === 0) {
    throw new Error(`归档没取回可用序列，主屏没东西可量：${JSON.stringify(seriesPayload).slice(0, 200)}`);
  }
  const series = usableSeries[0];
  const studyUid = series.study_instance_uid;
  const seriesUid = series.series_instance_uid;
  const frameOf = (frameNumber) => {
    const frame = (series.frames ?? []).find((item) => item.frame_number === frameNumber);
    if (!frame) throw new Error(`归档清单里没有第 ${frameNumber} 层`);
    return frame;
  };
  console.log(`归档就绪：序列 ${seriesUid} · ${(series.frames ?? []).length} 层`);

  const measurements = [
    {
      tool_name: 'length',
      param_name: '病灶长径',
      unit: 'mm',
      points: [
        { x: 270, y: 226 },
        { x: 352, y: 226 },
      ],
      frame_number: 1,
    },
    {
      tool_name: 'elliptical_roi',
      param_name: '病灶 ROI 长短径',
      unit: 'mm',
      points: [
        { x: 269, y: 196 },
        { x: 353, y: 256 },
      ],
      frame_number: 1,
    },
    {
      tool_name: 'bidirectional',
      param_name: '入钉角',
      unit: '°',
      points: [
        { x: 240, y: 180 },
        { x: 280, y: 230 },
        { x: 240, y: 250 },
        { x: 280, y: 200 },
      ],
      frame_number: 2,
    },
  ];

  for (const measurement of measurements) {
    const frame = frameOf(measurement.frame_number);
    const response = await fetch(`${base}/api/v1/measurements`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        case_id: caseId,
        ...measurement,
        study_instance_uid: studyUid,
        reference_series_uid: seriesUid,
        sop_instance_uid: frame.sop_instance_uid,
        created_by: 'D0017',
      }),
    });
    if (!response.ok) {
      throw new Error(`测量写入失败：HTTP ${response.status} ${await response.text()}`);
    }
  }

  const draftResponse = await fetch(`${base}/api/v1/cases/${encodeURIComponent(caseId)}/plans/draft`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ actor_code: 'D0017' }),
  });
  if (!draftResponse.ok) {
    throw new Error(`保存草稿失败：HTTP ${draftResponse.status} ${await draftResponse.text()}`);
  }
  const draftPayload = await draftResponse.json();
  const planVersion = draftPayload.plan_version ?? draftPayload.version ?? 1;

  const entriesPayload = await (await fetch(`${base}/api/v1/plan-entries?case_id=${encodeURIComponent(caseId)}`)).json();
  if ((entriesPayload.entry_count ?? 0) < measurements.length) {
    throw new Error(`方案条目列只有 ${entriesPayload.entry_count} 条，比建进去的 ${measurements.length} 条少`);
  }
  console.log(`主屏数据就绪：台次 ${caseId}（${encounterNo}）· 测量 ${measurements.length} 条 · 草稿第 ${planVersion} 版`);

  /* --- 真实导出：方案卡（走服务自己的导出页）与 CSV（走导出命令） --- */
  const planCardUrl = `${base}/api/v1/cases/${encodeURIComponent(caseId)}/plans/${planVersion}/plan-card`;
  const planCardResponse = await fetch(planCardUrl);
  if (!planCardResponse.ok) throw new Error(`方案卡导出页取不到：HTTP ${planCardResponse.status}`);
  const planCardHtml = await planCardResponse.text();
  if (!planCardHtml.includes('序列') || !planCardHtml.includes('层')) {
    throw new Error('方案卡导出页里没有序列引用与层号，页面不对');
  }

  const csvOut = join(PROJECT_ROOT, 'out', 'capture-evidence-export.csv');
  mkdirSync(dirname(csvOut), { recursive: true });
  const exportResult = spawnSyncCapture([
    process.execPath,
    join(PROJECT_ROOT, 'server', 'src', 'cli.ts'),
    'export',
    '--db',
    mainDb,
    '--case-id',
    caseId,
    '--out',
    csvOut,
    '--report',
    join(PROJECT_ROOT, 'reports', 'capture-evidence-export.json'),
  ]);
  if (exportResult.status !== 0) {
    throw new Error(`导出 CSV 失败（退出码 ${exportResult.status}）：${exportResult.stderr ?? ''}`);
  }
  const csvBytes = readFileSync(csvOut);
  if (csvBytes[0] !== 0xef || csvBytes[1] !== 0xbb || csvBytes[2] !== 0xbf) {
    throw new Error('导出的 CSV 没有 UTF-8 BOM');
  }
  const csvRows = csvBytes.toString('utf8').split('\n').filter((line) => line.trim() !== '').length - 1;
  if (csvRows < measurements.length) throw new Error(`导出的 CSV 只有 ${csvRows} 行`);

  /* --- CSV 静态服务（按 text/plain 原样呈现文件字节） --- */
  const csvServer = createServer((req, res) => {
    if ((req.url ?? '').startsWith('/capture-evidence-export.csv')) {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(csvBytes);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolveListen) => csvServer.listen(args.csvPort, '127.0.0.1', resolveListen));

  /* --- 浏览器采集 --- */
  const { chromium } = loadPlaywright();
  const browser = await launchBrowser(chromium);
  try {
    /* 1. 主屏满数据 */
    await capture(browser, {
      name: '主屏满数据',
      file: '01-case-board.png',
      url: `${base}/`,
      viewport: { width: 1440, height: 900 },
      prepare: async (page) => {
        await page.waitForSelector('.table--cases tbody tr', { timeout: 20000 });
        await page.waitForSelector('.table--entries tbody tr', { timeout: 20000 });
      },
      assert: async (page) => {
        const rows = await page.locator('.table--cases tbody tr').count();
        if (rows < 1) throw new Error('台次板没有行');
        const entryRows = await page.locator('.table--entries tbody tr').count();
        if (entryRows < measurements.length) {
          throw new Error(`方案条目列只有 ${entryRows} 行`);
        }
        // 视口画布真的画了东西：取像素，非全黑说明影像真渲染出来了。
        const painted = await page.evaluate(() => {
          const canvas = document.querySelector('.viewport__canvas');
          if (!canvas) return { ok: false, reason: '没有画布' };
          const ctx = canvas.getContext('2d');
          if (!ctx) return { ok: false, reason: '取不到 2d 上下文' };
          const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          let nonBlank = 0;
          for (let index = 0; index < data.length; index += 4) {
            if (data[index] > 8 || data[index + 1] > 8 || data[index + 2] > 8) nonBlank += 1;
          }
          return { ok: nonBlank > 5000, nonBlank, width: canvas.width, height: canvas.height };
        });
        if (!painted.ok) throw new Error(`视口没画出影像：${JSON.stringify(painted)}`);
        await assertNoHorizontalOverflow(page);
        return `台次 ${rows} 行 · 方案条目 ${entryRows} 行 · 视口画布 ${painted.width}×${painted.height} 画了 ${painted.nonBlank} 个非空像素`;
      },
      detail: '主屏：台次板 + 视口 + 方案条目列三栏联动（真台次 · 真测量 · 真草稿方案）',
    });

    /* 2. 空态：另一个服务实例，排台正式接口真的回了空列表 */
    const emptyBoardPayload = await (await fetch(`http://127.0.0.1:${args.emptyPort}/api/v1/cases`)).json();
    if (emptyBoardPayload.ok !== true) {
      throw new Error(`空态那一路取数并不成功（ok=${emptyBoardPayload.ok}），截的是来源受限，不是空态`);
    }
    if ((emptyBoardPayload.cases ?? []).length !== 0) {
      throw new Error('空态那一路取到了台次');
    }
    await capture(browser, {
      name: '空态',
      file: '02-empty.png',
      url: `http://127.0.0.1:${args.emptyPort}/`,
      viewport: { width: 1440, height: 900 },
      prepare: async (page) => {
        // 只认「今日台次板」这一块里的空态——视口区 / 条目列 / 确认层也各有自己的
        // .state-empty（没选台次时同屏出现三处），不限定范围就会拿到三个元素。
        await page.waitForSelector('[aria-label="今日台次板"] .state-empty', { timeout: 20000 });
      },
      assert: async (page) => {
        const text = await page.locator('[aria-label="今日台次板"] .state-empty').innerText();
        if (text.trim() === '') throw new Error('空态没有文字');
        const rows = await page.locator('.table--cases tbody tr').count();
        if (rows !== 0) throw new Error(`空态却有 ${rows} 行台次`);
        return `空态文案：${text.replace(/\s+/g, ' ').slice(0, 60)}`;
      },
      detail: '空态：排台正式接口真的回了空列表 → 台次板 0 台，给出下一步动作',
    });

    /* 3. 错态：归档真的回 401 */
    await capture(browser, {
      name: '错态（归档 401）',
      file: '03-error.png',
      url: `http://127.0.0.1:${args.errorPort}/`,
      viewport: { width: 1440, height: 900 },
      prepare: async (page) => {
        await page.waitForFunction(
          () => {
            const layer = document.querySelector('.viewport__state');
            return Boolean(layer && layer.getAttribute('data-state') === 'error');
          },
          { timeout: 30000 },
        );
      },
      assert: async (page) => {
        const text = await page.locator('[aria-label="影像视口区"] .viewport__state').innerText();
        for (const part of ['DICOMWEB_UNAUTHORIZED', '归档', '已发生的动作']) {
          if (!text.includes(part)) throw new Error(`错态缺「${part}」：${text.slice(0, 160)}`);
        }
        await assertNoHorizontalOverflow(page);
        return `错态三段齐全：${text.replace(/\s+/g, ' ').slice(0, 80)}`;
      },
      detail: '错态：归档服务真的回了 401 → 产品真的走了一次出站调用才落到这一态',
    });

    /* 4. 加载态：归档真的挂住 */
    await capture(browser, {
      name: '加载态',
      file: '04-loading.png',
      url: `http://127.0.0.1:${args.slowPort}/`,
      viewport: { width: 1440, height: 900 },
      prepare: async (page) => {
        await page.waitForFunction(
          () => {
            const layer = document.querySelector('.viewport__state');
            const caption = document.querySelector('.state-loading__caption');
            return Boolean(layer && !layer.hasAttribute('hidden') && caption && caption.textContent);
          },
          { timeout: 30000 },
        );
      },
      assert: async (page) => {
        const text = await page.locator('[aria-label="影像视口区"] .viewport__state').innerText();
        if (!text.includes('正在检索归档序列')) {
          throw new Error(`加载文案不对：${text.slice(0, 120)}`);
        }
        if (!text.includes('/api/v1/archive/series')) {
          throw new Error('加载态没有可复制的请求串');
        }
        return `加载态文案与请求串都在`;
      },
      detail: '加载态：归档服务真的挂住 20 秒 → 界面停在检索中，并给出一行可复制的请求串',
    });

    /* 5. 四档宽度 */
    for (const width of [1440, 1024, 768, 390]) {
      await capture(browser, {
        name: `宽度 ${width}px`,
        file: `05-width-${width}.png`,
        url: `${base}/`,
        viewport: { width, height: 900 },
        prepare: async (page) => {
          await page.waitForSelector('.table--cases tbody tr', { timeout: 20000 });
        },
        assert: async (page) => {
          const detail = await assertNoHorizontalOverflow(page);
          return detail;
        },
        detail: `布局在 ${width}px 宽度下不塌（无横向溢出）`,
      });
    }

    /* 6. 真实导出的方案卡 */
    await capture(browser, {
      name: '真实导出的方案卡',
      file: '06-plan-card.png',
      url: planCardUrl,
      viewport: { width: 1440, height: 1200 },
      prepare: async (page) => {
        await page.waitForSelector('.export-page', { timeout: 20000 });
        await page.waitForSelector('table.entries tbody tr', { timeout: 20000 });
      },
      assert: async (page) => {
        const text = await page.locator('body').innerText();
        if (!text.includes('序列')) throw new Error('方案卡上没有序列引用');
        const rows = await page.locator('table.entries tbody tr').count();
        if (rows < measurements.length) {
          throw new Error(`方案卡只有 ${rows} 行条目，比建进去的 ${measurements.length} 条少`);
        }
        // 条目必须真绑到归档里的实例上（实例级 + 有测值），而不是一排「待补」。
        if (!text.includes('实例级')) {
          throw new Error('方案卡条目没有一条绑到实例级，引用没绑上归档清单');
        }
        if (text.includes('未在归档清单中找到')) {
          throw new Error('方案卡里有条目没绑上归档清单（引用的实例在归档里找不到）');
        }
        const styles = await page.evaluate(() => document.styleSheets.length);
        if (styles < 2) throw new Error(`方案卡只加载了 ${styles} 份样式`);
        return `方案卡 ${rows} 行条目 · 全部绑到实例级 · 加载了 ${styles} 份样式 · 正文含序列引用与层号`;
      },
      detail: '方案卡：服务自己那条导出接口返回的 HTML（浏览器里打开的那一版）',
      fullPage: true,
    });

    /* 7. 真实导出的 CSV */
    await capture(browser, {
      name: '真实导出的 CSV',
      file: '07-export-csv.png',
      url: `http://127.0.0.1:${args.csvPort}/capture-evidence-export.csv`,
      viewport: { width: 1440, height: 900 },
      assert: async (page) => {
        const text = await page.locator('body').innerText();
        if (!text.includes('series_instance_uid')) throw new Error('CSV 里没有序列引用列');
        if (!text.includes('frame_number')) throw new Error('CSV 里没有层号列');
        return `CSV 正文 ${text.split('\n').length} 行`;
      },
      detail: '测量导出 CSV：CLI 真导出的文件（UTF-8 BOM + 12 列固定列序），按 text/plain 原样呈现',
    });
  } finally {
    await browser.close();
    csvServer.close();
    schedulingStub.close();
  }

  /* --- 取证台账 --- */
  const manifest = {
    captured_at: new Date().toISOString(),
    day: args.day,
    case_id: caseId,
    encounter_no: encounterNo,
    plan_version: planVersion,
    measurements: measurements.length,
    csv_rows: csvRows,
    plan_card_url: planCardUrl,
    files: evidence,
  };
  writeFileSync(
    join(PROJECT_ROOT, 'reports', 'capture-evidence.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  console.log(`取证台账已落：reports/capture-evidence.json（${evidence.length} 张）`);
}

/** 同步跑一条命令并收回结果（导出 CSV 用）。 */
function spawnSyncCapture(commandArgs) {
  const { spawnSync } = require('node:child_process');
  return spawnSync(commandArgs[0], commandArgs.slice(1), {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
  });
}

try {
  await main();
} catch (error) {
  console.error(`采集失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  stopAll();
  setTimeout(() => process.exit(process.exitCode ?? 0), 300);
}
