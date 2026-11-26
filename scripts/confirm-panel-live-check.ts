/**
 * 确认层的端到端真实路径演练（T48）。
 *
 * 起一个本地「排台系统」替身（真实 HTTP），把地址与令牌**通过环境变量**交给服务，
 * 然后真的走一遍术者确认：
 *
 * - **术者本人确认**：条款复检全过 → 确认审计落一行 → 出站 POST 一次 →
 *   排台侧收到 **1 次** 请求（带 `Authorization: Bearer` 与 `Idempotency-Key`）→
 *   确认层拿到「已写回」与真实回执码；
 * - **非术者确认**：当场 403 → 排台侧请求数**不变**（一次都不多发）；
 * - **没带第二种身份标识**：当场 400 → 排台侧请求数**不变**；
 * - **条款拒判**（回看第 1 版，含未绑定条目）：409 → 排台侧请求数**不变**。
 *
 * 替身只出现在**测试数据层**：产品代码走的是真实协议、真实路径、真实凭据位
 * （`OR_SCHEDULING_BASE_URL` / `OR_SCHEDULING_TOKEN` 从环境变量读）。
 * 这里验证的是**确认动作真的会出站、且只在放行时出站**这条工程事实。
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildXlsx } from '../server/src/adapters/__tests__/xlsxWriter.ts';
import { WRITEBACK_PATH } from '../server/src/writeback/client.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 东八区当天日期（YYYY-MM-DD）。 */
function todayInShanghai(now = new Date()): string {
  return new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** 排台侧收到的请求。 */
export interface RecordedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  idempotency_key: string | undefined;
  body: string;
}

/** 起一个本地排台替身（真实 HTTP）。 */
export async function startSchedulingStandin(receiptCode: string): Promise<{
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        authorization: req.headers.authorization,
        idempotency_key: req.headers['idempotency-key'] as string | undefined,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ receipt_code: receiptCode, accepted: true }));
    });
  });
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolvePromise) => {
        server.closeAllConnections();
        server.close(() => resolvePromise());
      }),
  };
}

/**
 * 只看**写回**请求（POST 到排台的方案写回端点）。
 *
 * 为什么不能数全部请求：排台根地址同时被台次板的 REST 取数形态使用
 * （GET /api/v1/surgery-cases），那一次 GET 不是写回。数混了会得出
 * 「拒判时也发过请求」这种冤枉结论。
 */
function writebackRequests(requests: RecordedRequest[]): RecordedRequest[] {
  return requests.filter(
    (item) => item.method === 'POST' && item.url.startsWith(WRITEBACK_PATH),
  );
}

/** 等服务健康检查通过。 */
async function waitForHealth(base: string, timeoutMs = 30000): Promise<void> {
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
  throw new Error('服务在 30 秒内没起来');
}

/** 跑一个子进程（播种脚本），失败即退出。 */
async function runNode(args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const code = await new Promise<number>((resolvePromise) => {
    const child = spawn(process.execPath, args, { cwd: PROJECT_ROOT, env, stdio: 'inherit' });
    child.on('exit', (value) => resolvePromise(value ?? 1));
  });
  if (code !== 0) {
    throw new Error(`子进程退出码 ${code}：${args.join(' ')}`);
  }
}

const TOKEN = 'demo-scheduling-token';
const RECEIPT = 'RC-20261126-0001';

async function main(): Promise<number> {
  const workDir = mkdtempSync(join(tmpdir(), 'preop-confirm-live-'));
  const dbPath = join(workDir, 'confirm-live.db');
  const inboxDir = join(workDir, 'inbox');
  const reportPath = join(PROJECT_ROOT, 'reports', 'confirm-panel-live-check.json');
  mkdirSync(inboxDir, { recursive: true });

  // 台次事实走**文件投递**形态（真 xlsx）：台次板读到它，确认层才拿得到术者与住院号。
  const DAY = todayInShanghai();
  writeFileSync(
    join(inboxDir, `排台_${DAY}_东院区.xlsx`),
    buildXlsx([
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
    ]),
  );

  const standin = await startSchedulingStandin(RECEIPT);
  const port = 8891 + (process.pid % 120);
  const base = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PREOP_DB_PATH: dbPath,
    SCHEDULING_FILE_DIR: inboxDir,
    OR_SCHEDULING_BASE_URL: standin.baseUrl,
    OR_SCHEDULING_TOKEN: TOKEN,
    PORT: String(port),
  };

  // 1. 播种演示库（真测量 + 真方案版本 + 真状态机）。
  await runNode([join(PROJECT_ROOT, 'scripts', 'seed-confirm-demo.ts'), '--db', dbPath], env);

  // 2. 起服务。
  const server = spawn(process.execPath, [join(PROJECT_ROOT, 'server', 'src', 'cli.ts'), 'serve'], {
    cwd: PROJECT_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const serverLog: string[] = [];
  server.stdout.on('data', (chunk) => serverLog.push(String(chunk)));
  server.stderr.on('data', (chunk) => serverLog.push(String(chunk)));

  const steps: Array<{ step: string; expect: string; actual: string; passed: boolean }> = [];
  const check = (step: string, expect: string, actual: string, passed: boolean): void => {
    steps.push({ step, expect, actual, passed });
    console.log(`${passed ? '✔' : '✖'} ${step}：${actual}`);
  };

  try {
    await waitForHealth(base);

    const caseId = 'TK20261124001';
    const confirmUrl = `${base}/api/v1/cases/${caseId}/plans/2/confirm`;

    // 台次事实来自台次板：先让台次板真的取一次数（文件投递形态），
    // 确认层才有术者与住院号可核——这正是工作台的真实顺序。
    const board = await fetch(`${base}/api/v1/cases`);
    const boardBody = (await board.json()) as {
      ok: boolean;
      source_label: string;
      cases: Array<{ case_id: string; surgeon_code: string }>;
    };
    check(
      '台次板取数（文件投递）',
      'ok=true 且读到本台次',
      `来源 ${boardBody.source_label}｜台次 ${boardBody.cases.length} 条`,
      boardBody.ok === true && boardBody.cases.some((item) => item.case_id === caseId),
    );

    // 3. 术者本人看确认层：可确认、无拒判。
    const asSurgeon = await fetch(`${confirmUrl}?actor=D0017&patient_id=P0001`);
    const surgeonBody = (await asSurgeon.json()) as {
      can_confirm: boolean;
      confirm_entry_visible: boolean;
      rejections: Array<{ rule_id: string }>;
      prompts: Array<{ rule_id: string; blocking: boolean }>;
      entry_count: number;
      bound_series: Array<{ series_instance_uid: string; entry_count: number }>;
      writeback: { phase: string };
    };
    check('术者本人看确认层', 'can_confirm=true 且无拒判', `can_confirm=${surgeonBody.can_confirm} 拒判 ${surgeonBody.rejections.length} 条`, surgeonBody.can_confirm === true && surgeonBody.rejections.length === 0);
    check('提示不阻断确认', '黄底提示在、按钮仍可点', `提示 ${surgeonBody.prompts.map((p) => p.rule_id).join('、')}（blocking=${surgeonBody.prompts[0]?.blocking}）`, surgeonBody.prompts.length > 0 && surgeonBody.prompts[0]?.blocking === false);
    check('绑定序列清单', '按序列归并且带条目数', `序列 ${surgeonBody.bound_series.length} 条 / 条目 ${surgeonBody.entry_count} 条`, surgeonBody.bound_series.length > 0 && surgeonBody.bound_series.every((item) => item.entry_count > 0));

    // 4. 非术者看确认层：按钮置灰 + R3 拒判卡。
    const asOther = await fetch(`${confirmUrl}?actor=D0099&patient_id=P0001`);
    const otherBody = (await asOther.json()) as {
      can_confirm: boolean;
      confirm_disabled_reason: string | null;
      rejections: Array<{ rule_id: string }>;
      identity_notes: Array<{ rule_id: string; pointer: string }>;
    };
    check(
      '非术者看确认层',
      'can_confirm=false 且出现 R3 拒判卡',
      `can_confirm=${otherBody.can_confirm} 拒判 ${otherBody.rejections.map((r) => r.rule_id).join('、')}`,
      otherBody.can_confirm === false && otherBody.rejections.some((r) => r.rule_id === 'R3'),
    );
    check(
      'R3 依据可展开',
      '依据指针带文号',
      otherBody.identity_notes.find((n) => n.rule_id === 'R3')?.pointer.slice(0, 60) ?? '无',
      /国卫医发〔2018〕8号/.test(otherBody.identity_notes.find((n) => n.rule_id === 'R3')?.pointer ?? ''),
    );

    // 5. 没带第二种身份标识：确认入口不出现。
    const noIdentity = await fetch(`${confirmUrl}?actor=D0017`);
    const noIdentityBody = (await noIdentity.json()) as {
      confirm_entry_visible: boolean;
      confirm_disabled_reason: string | null;
    };
    check(
      '没带第二种身份标识',
      'confirm_entry_visible=false 且写清缺哪一种标识',
      `visible=${noIdentityBody.confirm_entry_visible} 说明 ${noIdentityBody.confirm_disabled_reason?.slice(0, 40) ?? '无'}…`,
      noIdentityBody.confirm_entry_visible === false && /patient_id/.test(noIdentityBody.confirm_disabled_reason ?? ''),
    );

    // 6. 非术者确认：403，一次出站请求都不发。
    const forbidden = await fetch(confirmUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor_code: 'D0099', patient_id: 'P0001' }),
    });
    const forbiddenBody = (await forbidden.json()) as { error: string; message: string };
    check(
      '非术者确认',
      '403 CONFIRM_NOT_SURGEON 且排台侧请求数不变',
      `HTTP ${forbidden.status} ${forbiddenBody.error}｜写回请求 ${writebackRequests(standin.requests).length} 次`,
      forbidden.status === 403 &&
        forbiddenBody.error === 'CONFIRM_NOT_SURGEON' &&
        writebackRequests(standin.requests).length === 0,
    );

    // 7. 没带身份标识确认：400，一次出站请求都不发。
    const missingIdentity = await fetch(confirmUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor_code: 'D0017' }),
    });
    const missingBody = (await missingIdentity.json()) as { error: string };
    check(
      '没带身份标识确认',
      '400 CONFIRM_SECOND_IDENTITY_MISSING 且排台侧请求数不变',
      `HTTP ${missingIdentity.status} ${missingBody.error}｜写回请求 ${writebackRequests(standin.requests).length} 次`,
      missingIdentity.status === 400 &&
        missingBody.error === 'CONFIRM_SECOND_IDENTITY_MISSING' &&
        writebackRequests(standin.requests).length === 0,
    );

    // 8. 条款拒判（第 1 版含未绑定条目）：409，一次出站请求都不发。
    const rejected = await fetch(`${base}/api/v1/cases/${caseId}/plans/1/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor_code: 'D0017', patient_id: 'P0001' }),
    });
    const rejectedBody = (await rejected.json()) as {
      error: string;
      rejections: Array<{ rule_id: string; basis_pointers: string[] }>;
    };
    check(
      '条款拒判时确认',
      '409 CONFIRM_REJECTED_BY_RULES 且排台侧请求数不变',
      `HTTP ${rejected.status} ${rejectedBody.error}｜拒判 ${rejectedBody.rejections.map((r) => r.rule_id).join('、')}｜写回请求 ${writebackRequests(standin.requests).length} 次`,
      rejected.status === 409 &&
        rejectedBody.error === 'CONFIRM_REJECTED_BY_RULES' &&
        rejectedBody.rejections.some((r) => r.rule_id === 'R1') &&
        writebackRequests(standin.requests).length === 0,
    );

    // 9. 术者本人确认：真的出站一次，排台侧收到带凭据的请求。
    const confirmed = await fetch(confirmUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor_code: 'D0017', patient_id: 'P0001' }),
    });
    const confirmedBody = (await confirmed.json()) as {
      ok: boolean;
      confirmed: boolean;
      writeback: { phase: string; label: string; receipt_code: string | null; retry_available: boolean };
    };
    check(
      '术者本人确认',
      'HTTP 200 且写回态=已写回（带真实回执码）',
      `HTTP ${confirmed.status} 写回态 ${confirmedBody.writeback?.phase} 回执 ${confirmedBody.writeback?.receipt_code ?? '无'}`,
      confirmed.status === 200 && confirmedBody.writeback?.phase === 'written_back' && confirmedBody.writeback?.receipt_code === RECEIPT,
    );
    const writes = writebackRequests(standin.requests);
    check('排台侧收到的写回请求数', '恰好 1 次 POST', `${writes.length} 次（总请求 ${standin.requests.length} 次，含台次板取数）`, writes.length === 1);
    const sent = writes[0];
    check(
      '出站请求带凭据与幂等键',
      'Authorization: Bearer + Idempotency-Key: plan/{case}/{version}',
      `authorization=${sent?.authorization ?? '无'} idempotency-key=${sent?.idempotency_key ?? '无'}`,
      sent?.authorization === `Bearer ${TOKEN}` && sent?.idempotency_key === `plan/${caseId}/2`,
    );

    // 10. 确认后确认层显示已写回（状态由真实回执推进）。
    const afterConfirm = await fetch(`${confirmUrl}?actor=D0017&patient_id=P0001`);
    const afterBody = (await afterConfirm.json()) as {
      writeback: { phase: string; receipt_code: string | null };
    };
    check(
      '确认后确认层写回态',
      '已写回且带回执码',
      `${afterBody.writeback.phase} / ${afterBody.writeback.receipt_code ?? '无'}`,
      afterBody.writeback.phase === 'written_back' && afterBody.writeback.receipt_code === RECEIPT,
    );

    const failed = steps.filter((item) => !item.passed);
    const report = {
      generated_at: new Date().toISOString(),
      database: dbPath,
      scheduling_base_url: standin.baseUrl,
      receipt_code: RECEIPT,
      steps,
      summary: {
        total: steps.length,
        passed: steps.length - failed.length,
        failed: failed.length,
      },
      server_log_tail: serverLog.join('').split('\n').slice(-12).join('\n'),
    };
    writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(`核对报告：${reportPath}`);
    console.log(`合计 ${report.summary.total} 项，通过 ${report.summary.passed} 项，失败 ${report.summary.failed} 项`);
    return failed.length === 0 ? 0 : 1;
  } finally {
    server.kill('SIGTERM');
    await standin.close();
  }
}

process.exitCode = await main();
