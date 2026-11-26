/**
 * 方案卡导出页测试（T49）。
 *
 * 这一组测试盯七件事：
 *
 * 1. **导出页渲染**：抬头（台次号 / 术者 / 部位 / 级别 / 排台时间）、条目表、
 *    证据粒度列、签字区四块都在；每行带序列 UID 与层号。
 * 2. **默认脱敏**（R7）：默认这一版**不含**术者姓名与住院号，只含 UID + 测值 + 参数名。
 * 3. **显式勾选含明细**：勾上之后姓名与住院号才出现，并且**必须**记审计。
 * 4. **R6 字段位校验**：缺签字位给一条黄底提示（缺谁 + 依据 + 怎么补），
 *    **不拦导出**；三方齐了给绿底。
 * 5. **打印样式**：导出页挂的是 `plan-card-export.css` 里的 `@media print`
 *    （A4 版心、条目行不跨页断开、工具条不上纸）。
 * 6. **文件名含台次号与版本号**。
 * 7. **HTML 转义**：字段里的尖括号与引号不得原样进页面。
 *
 * 外加一组**路由级**断言（真起一个本地 HTTP 服务打真请求）：
 * 导出页回 200 HTML、文件导出带 `Content-Disposition` 文件名、
 * 非 GET 回 405、台次不存在回 404、含明细那一版**留了审计**。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildPlanCard } from '../domain/planCard.ts';
import type { CaseRecord, PlanEntry } from '../domain/types.ts';
import {
  IDENTIFIABLE_EXPORT_FIELDS,
  PLAN_CARD_PRINT_STEPS,
  REDACTED_PLACEHOLDER,
  buildPlanCardExportManifest,
  buildPlanCardExportPage,
  planCardExportFileName,
  renderPlanCardExportHtml,
} from './planCardExport.ts';
import { createPlanCardExportHandler } from '../web/planCardExport.ts';
import type { ExportConsent } from './gate.ts';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const SERIES_A = '1.2.840.113619.2.55.3.604688435.782.1750010001';
const SOP_A = `${SERIES_A}.12`;
const CASE_ID = 'TK20261124001';

/** 台次事实（含姓名与住院号——R7 要管的就是这两个）。 */
const CASE_RECORD: CaseRecord = {
  case_id: CASE_ID,
  encounter_no: 'ZY20261124001',
  patient_id: 'P0001',
  dept_code: 'ORTHO',
  operation_level: '三级',
  body_part: 'FEMUR_NECK',
  scheduled_at: '2026-11-24T08:00:00+08:00',
  surgeon_code: 'D0017',
  surgeon_name: '张某某',
  status: 'scheduled',
};

/** 一条条目（实例级）。 */
function entryOf(overrides: Partial<PlanEntry> = {}): PlanEntry {
  return {
    param_name: '长度',
    value: 88,
    unit: 'mm',
    tool_name: 'length',
    study_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750000001',
    series_instance_uid: SERIES_A,
    sop_instance_uid: SOP_A,
    frame_number: 12,
    granularity: 'instance',
    note: '',
    measurement_id: 'M001',
    revision: 1,
    geometry: { length: 88 },
    basis_refs: [],
    ...overrides,
  };
}

/** 两条条目：一条实例级、一条序列级（缺层号）。 */
const ENTRIES: PlanEntry[] = [
  entryOf(),
  entryOf({
    measurement_id: 'M002',
    param_name: '入钉角',
    value: 65.2,
    unit: '°',
    tool_name: 'bidirectional',
    frame_number: null,
    granularity: 'series',
    note: '缺层号，只能定位到序列',
  }),
];

function cardOf(entries: PlanEntry[] = ENTRIES) {
  return buildPlanCard({ caseRecord: CASE_RECORD, entries, planVersion: 2 });
}

/* ------------------------------------------------------------------ *
 * 1. 导出页渲染
 * ------------------------------------------------------------------ */

test('导出页渲染：抬头 / 条目表 / 证据粒度列 / 签字区四块都在，每行带序列 UID 与层号', () => {
  const page = buildPlanCardExportPage({ card: cardOf() });
  const html = renderPlanCardExportHtml(page);

  // 抬头：台次号 / 术者 / 部位 / 手术级别 / 排台时间
  assert.match(html, /台次号/);
  assert.match(html, /术者工号/);
  assert.match(html, /手术部位/);
  assert.match(html, /手术级别/);
  assert.match(html, /排台时间/);
  assert.ok(html.includes(CASE_ID));

  // 条目表：参数 / 数值 / 证据粒度 / 证据引用 / 测量方式 / 依据 / 备注
  assert.match(html, /证据粒度/);
  assert.match(html, /证据引用（序列 · 层）/);
  assert.ok(html.includes('实例级'));
  assert.ok(html.includes('序列级'));

  // 每行带序列 UID 与层号（等宽 + 可复制）
  assert.ok(html.includes(SERIES_A));
  assert.ok(html.includes('层 12'));
  assert.match(html, /class="uid" data-copyable="1"/);
  // 序列级那条写明层号未记录，不假装精确
  assert.ok(html.includes('层号未记录'));

  // 签字区：术者 / 器械护士 / 巡回护士
  assert.match(html, /器械护士/);
  assert.match(html, /巡回护士/);
  assert.match(html, /class="sig/);

  // 存 PDF 的路径说明在页面上
  for (const step of PLAN_CARD_PRINT_STEPS) {
    assert.ok(html.includes(step.slice(0, 10)), '打印路径说明缺一条');
  }
});

/* ------------------------------------------------------------------ *
 * 2. 默认脱敏（R7）
 * ------------------------------------------------------------------ */

test('默认脱敏：不含术者姓名与住院号，只含 UID + 测值 + 参数名', () => {
  const page = buildPlanCardExportPage({ card: cardOf() });
  const html = renderPlanCardExportHtml(page);

  assert.equal(page.deidentification.mode, 'default');
  assert.equal(page.deidentification.audit_required, false);
  assert.deepEqual(page.deidentification.included_identifiable_fields, []);
  assert.deepEqual(page.deidentification.excluded_identifiable_fields, [
    'surgeon_name',
    'encounter_no',
  ]);

  // 姓名与住院号一个字都不许出现在页面上
  assert.ok(!html.includes(CASE_RECORD.surgeon_name), '默认导出泄露了术者姓名');
  assert.ok(!html.includes(CASE_RECORD.encounter_no), '默认导出泄露了住院号');

  // 但 UID / 测值 / 参数名必须在
  assert.ok(html.includes(SERIES_A));
  assert.ok(html.includes('88'));
  assert.ok(html.includes('长度'));
  // 被脱敏的位置要写明是脱敏，不是空着
  assert.ok(html.includes(REDACTED_PLACEHOLDER));
  // 术者工号不是患者可识别明细，留着（备料要按工号找人）
  assert.ok(html.includes('D0017'));
});

/* ------------------------------------------------------------------ *
 * 3. 显式勾选含明细
 * ------------------------------------------------------------------ */

/**
 * 一次**留痕的勾选**（R7）。
 *
 * 授权本身是「谁、何时、勾了哪些字段、为什么」的一次留痕，
 * 勾选动作已经写进审计表（`store/exportConsents.ts` 的 `grant()`）。
 */
function consentOf(fields: readonly string[] = ['surgeon_name', 'encounter_no']): ExportConsent {
  return {
    consent_id: `consent/${CASE_ID}/2026-11-24T09:00:00+08:00/D0017`,
    case_id: CASE_ID,
    actor: 'D0017',
    granted_fields: [...fields],
    reason: '术前讨论需要核对住院号',
    granted_at: '2026-11-24T09:00:00+08:00',
    expires_at: '2026-11-24T09:30:00+08:00',
  };
}

test('显式勾选含明细：留痕的授权才放行，姓名与住院号才出现，且必须记审计', () => {
  const page = buildPlanCardExportPage({
    card: cardOf(),
    includeIdentifiable: true,
    consent: consentOf(),
    now: '2026-11-24T09:10:00+08:00',
  });
  const html = renderPlanCardExportHtml(page);

  assert.equal(page.deidentification.mode, 'explicit');
  assert.equal(page.deidentification.audit_required, true);
  assert.deepEqual(page.deidentification.included_identifiable_fields, [
    'surgeon_name',
    'encounter_no',
  ]);
  assert.ok(html.includes(CASE_RECORD.surgeon_name));
  assert.ok(html.includes(CASE_RECORD.encounter_no));
  // 勾选框默认是勾上的（页面据此显示「已含明细」）
  assert.match(html, /id="include-identifiable"[^>]*checked/);
  // 说明里写明「含明细会留一行审计」
  assert.ok(html.includes('审计'));
});

test('勾了但没留痕：不放行可识别字段，照实说清为什么', () => {
  const page = buildPlanCardExportPage({
    card: cardOf(),
    includeIdentifiable: true,
    now: '2026-11-24T09:10:00+08:00',
  });
  const html = renderPlanCardExportHtml(page);

  assert.equal(page.deidentification.mode, 'default');
  assert.equal(page.deidentification.audit_required, false);
  assert.deepEqual(page.deidentification.included_identifiable_fields, []);
  assert.deepEqual(page.deidentification.excluded_identifiable_fields, [
    'surgeon_name',
    'encounter_no',
  ]);
  // 字段照旧脱敏
  assert.ok(!html.includes(CASE_RECORD.surgeon_name));
  assert.ok(!html.includes(CASE_RECORD.encounter_no));
  assert.ok(html.includes(REDACTED_PLACEHOLDER));
  // 说明里点明「勾了但没有留痕的授权」——不让使用者以为勾了没用
  assert.ok(page.deidentification.note.includes('拿不出留痕的勾选授权'));
});

test('授权过期：不再放行可识别字段', () => {
  const page = buildPlanCardExportPage({
    card: cardOf(),
    includeIdentifiable: true,
    consent: consentOf(),
    now: '2026-11-24T10:00:00+08:00',
  });
  assert.equal(page.deidentification.mode, 'default');
  assert.deepEqual(page.deidentification.included_identifiable_fields, []);
});

test('可识别字段清单固定为术者姓名与住院号两样，不多不少', () => {
  assert.deepEqual(
    IDENTIFIABLE_EXPORT_FIELDS.map((item) => item.key),
    ['surgeon_name', 'encounter_no'],
  );
});

/* ------------------------------------------------------------------ *
 * 4. R6 字段位校验
 * ------------------------------------------------------------------ */

test('R6 缺签字位：给一条黄底提示（缺谁 + 依据 + 怎么补），但不拦导出', () => {
  const page = buildPlanCardExportPage({ card: cardOf(), signatureRoles: [] });
  const html = renderPlanCardExportHtml(page);

  const hint = page.hints.find((item) => item.rule_id === 'R6');
  assert.ok(hint, '缺签字位时必须有 R6 提示');
  assert.equal(hint?.tone, 'prompt');
  assert.ok(hint?.detail.includes('器械护士'));
  assert.ok(hint?.detail.includes('巡回护士'));
  // 依据指针与条款原文都要在页面上
  assert.ok(html.includes('手术安全核查表'));
  assert.ok((hint?.basis.length ?? 0) > 0);
  assert.ok((hint?.clause_text.length ?? 0) > 0);

  // 缺位不拦导出：页面照常渲染出条目与签字区
  assert.ok(html.includes('signatures'));
  assert.ok(html.includes(SERIES_A));
  // 缺位的签字位画成虚线并写清缺谁
  assert.ok(html.includes('sig--missing'));
  assert.ok(html.includes('缺巡回护士签名字段位'));
});

test('R6 三方齐了：给绿底说明，不再提示缺位', () => {
  const page = buildPlanCardExportPage({
    card: cardOf(),
    signatureRoles: ['surgeon', 'scrub_nurse', 'circulating_nurse'],
  });
  const hint = page.hints.find((item) => item.rule_id === 'R6');
  assert.equal(hint?.tone, 'ok');
  assert.ok(!page.signature_slots.some((slot) => !slot.present));
});

/* ------------------------------------------------------------------ *
 * 5. 打印样式
 * ------------------------------------------------------------------ */

test('打印样式：导出页挂的是 @media print 样式（A4 版心 / 条目行不跨页 / 工具条不上纸）', () => {
  const css = readFileSyncSafe(join(PROJECT_ROOT, 'web', 'src', 'styles', 'plan-card-export.css'));
  assert.ok(css.includes('@media print'), '导出页样式缺 @media print 段');
  assert.ok(css.includes('@page'), '打印样式缺 A4 版心设置');
  assert.ok(css.includes('size: A4'));
  assert.ok(css.includes('break-inside: avoid'), '打印样式没防止条目行跨页断开');
  assert.ok(css.includes('display: table-header-group'), '打印样式没让表头每页重复');
  assert.ok(css.includes('.no-print'), '打印样式没去掉导航与按钮');

  // 页面确实外链了这份样式（服务端渲染那一版）
  const page = buildPlanCardExportPage({ card: cardOf() });
  const html = renderPlanCardExportHtml(page);
  assert.ok(html.includes('/src/styles/plan-card-export.css'));
  assert.ok(html.includes('/src/styles/tokens.css'));
});

test('文件导出那一版把样式内联进文件：拷到别的机器上照样打得出来', () => {
  const page = buildPlanCardExportPage({ card: cardOf() });
  const html = renderPlanCardExportHtml(page, {
    inlineStyles: {
      tokens: ':root { --color-surface: var(--c-paper-50); }',
      export: '@media print { .no-print { display: none !important; } }',
    },
    inlineScript: 'console.log("x");',
  });
  assert.ok(html.includes('<style>'));
  assert.ok(html.includes('@media print'));
  assert.ok(html.includes('console.log("x");'));
  // 不再外链样式（文件是自足的）
  assert.ok(!html.includes('/src/styles/plan-card-export.css'));
});

/* ------------------------------------------------------------------ *
 * 6. 文件名
 * ------------------------------------------------------------------ */

test('导出文件名含台次号与版本号', () => {
  assert.equal(planCardExportFileName('TK20261124001', 2), 'plan-card-TK20261124001-v2.html');
  const page = buildPlanCardExportPage({ card: cardOf() });
  assert.equal(page.file_name, 'plan-card-TK20261124001-v2.html');
  assert.ok(page.file_name.includes(CASE_ID));
  assert.ok(page.file_name.includes('v2'));
});

/* ------------------------------------------------------------------ *
 * 7. HTML 转义
 * ------------------------------------------------------------------ */

test('HTML 转义：字段里的尖括号与引号不得原样进页面', () => {
  const card = buildPlanCard({
    caseRecord: { ...CASE_RECORD, body_part: '<script>alert(1)</script>' },
    entries: ENTRIES,
    planVersion: 1,
  });
  const html = renderPlanCardExportHtml(buildPlanCardExportPage({ card }));
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;'));
});

/* ------------------------------------------------------------------ *
 * 8. 导出清单
 * ------------------------------------------------------------------ */

test('导出清单：带文件名、脱敏模式、R6 结论与缺失签字位', () => {
  const page = buildPlanCardExportPage({ card: cardOf(), signatureRoles: ['surgeon'] });
  const manifest = buildPlanCardExportManifest(page, 4096);
  assert.equal(manifest.file_name, 'plan-card-TK20261124001-v2.html');
  assert.equal(manifest.bytes, 4096);
  assert.equal(manifest.deidentification.mode, 'default');
  assert.equal(manifest.r6.verdict, 'prompted');
  assert.deepEqual(manifest.signature_roles, ['surgeon']);
  assert.deepEqual(manifest.missing_signature_roles, ['scrub_nurse', 'circulating_nurse']);
  assert.equal(manifest.counts.total, 2);
});

/* ------------------------------------------------------------------ *
 * 9. 路由级：真起服务打真请求
 * ------------------------------------------------------------------ */

test('导出页路由：页面 200 / 文件导出带文件名 / 非 GET 405 / 台次不存在 404 / 含明细留审计', async () => {
  const records: Array<{ mode: string; actor: string; file_name?: string }> = [];
  const granted: ExportConsent[] = [];
  const handler = createPlanCardExportHandler({
    webRoot: join(PROJECT_ROOT, 'web'),
    getCase: (caseId) => (caseId === CASE_ID ? CASE_RECORD : undefined),
    listEntries: (_caseId, _version) => ENTRIES,
    getSignatureRoles: () => [],
    recordExport: (record) => {
      records.push({ mode: record.mode, actor: record.actor, file_name: record.file_name });
    },
    // 勾选「含姓名与住院号」→ 当场落授权（授权台账顺带写一行审计）。
    grantConsent: (input) => {
      const consent: ExportConsent = {
        consent_id: `consent/${input.case_id}/2026-11-24T09:00:00+08:00/${input.actor}`,
        case_id: input.case_id,
        actor: input.actor,
        granted_fields: [...input.fields],
        reason: input.reason,
        granted_at: '2026-11-24T09:00:00+08:00',
        expires_at: '2026-11-24T09:30:00+08:00',
      };
      granted.push(consent);
      return consent;
    },
    getConsent: (consentId) => granted.find((item) => item.consent_id === consentId) ?? null,
    now: () => '2026-11-24T09:00:00+08:00',
  });

  const server = createServer((req, res) => {
    if (!handler(req, res)) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 导出页
    const pageRes = await fetch(`${base}/api/v1/cases/${CASE_ID}/plans/2/plan-card`);
    assert.equal(pageRes.status, 200);
    assert.match(pageRes.headers.get('content-type') ?? '', /text\/html/);
    const html = await pageRes.text();
    assert.ok(html.includes(CASE_ID));
    assert.ok(!html.includes(CASE_RECORD.surgeon_name));

    // 文件导出：带 Content-Disposition，文件名含台次号与版本号
    const fileRes = await fetch(`${base}/api/v1/cases/${CASE_ID}/plans/2/plan-card/file`);
    assert.equal(fileRes.status, 200);
    const disposition = fileRes.headers.get('content-disposition') ?? '';
    assert.ok(disposition.includes('plan-card-TK20261124001-v2.html'));
    const fileHtml = await fileRes.text();
    assert.ok(fileHtml.includes('<style>'));

    // 含明细：显式勾选 → 页面带姓名与住院号，并留一行审计
    const identifiableRes = await fetch(
      `${base}/api/v1/cases/${CASE_ID}/plans/2/plan-card?include_identifiable=1&actor=D0017`,
    );
    assert.equal(identifiableRes.status, 200);
    const identifiableHtml = await identifiableRes.text();
    assert.ok(identifiableHtml.includes(CASE_RECORD.surgeon_name));
    assert.ok(identifiableHtml.includes(CASE_RECORD.encounter_no));

    // 非 GET → 405
    const postRes = await fetch(`${base}/api/v1/cases/${CASE_ID}/plans/2/plan-card`, {
      method: 'POST',
    });
    assert.equal(postRes.status, 405);

    // 台次不存在 → 404
    const missingRes = await fetch(`${base}/api/v1/cases/TK999/plans/1/plan-card`);
    assert.equal(missingRes.status, 404);
    const missingBody = (await missingRes.json()) as { code?: string };
    assert.equal(missingBody.code, 'PLAN_CARD_CASE_NOT_FOUND');

    // 审计：脱敏导出与含明细导出各一行，含明细那一行标 explicit
    assert.equal(records.length, 3);
    assert.equal(records[0]?.mode, 'default');
    assert.equal(records[1]?.mode, 'default');
    assert.equal(records[1]?.file_name, 'plan-card-TK20261124001-v2.html');
    assert.equal(records[2]?.mode, 'explicit');
    assert.equal(records[2]?.actor, 'D0017');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** 读文件（读不到就还空串，断言会失败并说清缺什么）。 */
function readFileSyncSafe(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}
