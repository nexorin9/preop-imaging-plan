/**
 * 失败路径回归台自身的单测（`npm test` 覆盖）。
 *
 * 这组用例不为「再跑一遍回归」——回归由 `npm run test:failures` 负责。
 * 它管的是**回归机制本身站不站得住**：
 *
 * 1. 断言机制真的会拦（`check(false)` 得抛）；
 * 2. 替身真的扮演了它声称的故障（401 真的回 401，不是回 200）；
 * 3. 分类对**真实响应**敏感（同一段代码，200/422/503/409 给出的分类各不相同）；
 * 4. 回归跑完的结果是**有内容的**（逐条用例带断言记录，不是空数组蒙混过关）。
 *
 * 第 2、3 条是「回归不是空转」的直接证据：把替身的行为改掉，用例就会红。
 */

import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { test } from 'node:test';

import {
  attemptWriteback,
  check,
  runFailureRegression,
  startArchiveStub,
  startWritebackStub,
} from './failureHarness.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('断言机制会拦：check(false) 抛错并留下未通过的记号', () => {
  const notes: string[] = [];
  assert.throws(() => check(false, '这条不该通过', notes), /这条不该通过/);
  assert.equal(notes.length, 1);
  assert.match(notes[0] ?? '', /^✗ /);
});

test('断言机制会放行：check(true) 不抛且留下通过的记号', () => {
  const notes: string[] = [];
  check(true, '这条应该通过', notes);
  assert.equal(notes.length, 1);
  assert.match(notes[0] ?? '', /^✓ /);
});

test('归档替身真的扮演了它声称的故障：401 / 403 / 404 / 500 各回各的状态码', async () => {
  const expected: Array<[Parameters<typeof startArchiveStub>[0], number]> = [
    ['unauthorized', 401],
    ['forbidden', 403],
    ['not_found', 404],
    ['server_error', 500],
  ];
  for (const [mode, status] of expected) {
    const archive = await startArchiveStub(mode);
    try {
      const response = await fetch(`${archive.baseUrl}/dicom-web/studies?PatientID=E000123`);
      assert.equal(response.status, status, `${mode} 替身应当回 ${status}`);
    } finally {
      await archive.close();
    }
  }
});

test('写回分类对真实响应敏感：201 / 422 / 503 / 409 给出四种不同分类', async () => {
  const cases: Array<[Parameters<typeof startWritebackStub>[0], string]> = [
    ['accept', 'accepted'],
    ['reject_4xx', 'rejected'],
    ['upstream_5xx', 'upstream_error'],
    ['duplicate_409', 'duplicate'],
  ];
  for (const [mode, expectedClass] of cases) {
    const stub = await startWritebackStub(mode);
    try {
      const attempt = await attemptWriteback(stub);
      assert.equal(
        attempt.classification.receipt_class,
        expectedClass,
        `${mode} 应当归为 ${expectedClass}`,
      );
      assert.ok(attempt.classification.action.length > 0, '每类回执都要带建议动作');
      assert.ok(attempt.classification.badge.length > 0, '每类回执都要带徽标');
    } finally {
      await stub.close();
    }
  }
});

test('写回替身按幂等键去重：同键两次只留下 1 份方案，第二次回 409', async () => {
  const stub = await startWritebackStub('accept');
  try {
    const first = await attemptWriteback(stub);
    const second = await attemptWriteback(stub);
    assert.equal(first.classification.receipt_class, 'accepted');
    assert.equal(second.classification.receipt_class, 'duplicate');
    assert.equal(stub.plans.size, 1, '排台侧只应留下 1 份方案');
    assert.equal(
      first.classification.receipt_code,
      second.classification.receipt_code,
      '第二次回放的必须是首次回执号',
    );
  } finally {
    await stub.close();
  }
});

test('整轮失败路径回归：27 条用例全绿，且每条都带断言记录（不是空数组）', async () => {
  const report = await runFailureRegression(PROJECT_ROOT);

  assert.equal(report.total, 27, '用例条数应与登记的一致');
  assert.equal(report.failed_count, 0, `不该有失败用例：${JSON.stringify(report.cases.filter((item) => !item.passed).map((item) => item.key))}`);
  assert.equal(report.all_passed, true);
  assert.equal(report.passed_count, report.total);

  for (const item of report.cases) {
    assert.ok(item.assertions.length > 0, `${item.key} 没有任何断言记录——这条用例等于没验`);
    assert.ok(item.assertions.every((line) => line.startsWith('✓ ')), `${item.key} 有未通过的断言`);
    assert.ok(item.detail.length > 0, `${item.key} 缺少人读说明`);
    assert.ok(item.expected.length > 0, `${item.key} 没写期望`);
  }

  /* 六个面都得有覆盖，且每面都有通过数。 */
  for (const area of ['archive', 'case_source', 'writeback', 'idempotency', 'draft', 'service', 'data'] as const) {
    assert.ok(report.area_counts[area] > 0, `${area} 这一面没有用例`);
    assert.equal(report.area_passed[area], report.area_counts[area], `${area} 这一面有未通过用例`);
  }

  /* 关键服务级断言：归档各种失败下服务不 500。 */
  const serviceCase = report.cases.find((item) => item.key === 'service_no_500_under_archive_failures');
  assert.ok(serviceCase, '缺服务级用例');
  assert.equal(serviceCase?.passed, true);
  assert.ok(
    serviceCase?.assertions.some((line) => line.includes('/healthz 仍回 200')),
    '服务级用例没有验到 /healthz',
  );

  /* 草稿那条新写入口：六条路径都在，且都不回 5xx。 */
  const draftCase = report.cases.find((item) => item.key === 'draft_save_six_paths');
  assert.ok(draftCase, '缺保存草稿那条写入口的用例');
  assert.equal(draftCase?.passed, true);
  for (const expected of ['① 新建草稿回 201', '② 同内容重投回 200', '③ 缺工号回 400', '④ 台次不存在回 404', '⑤ 无测量回 400', '⑥ 非 POST 回 405']) {
    assert.ok(
      draftCase?.assertions.some((line) => line.includes(expected)),
      `草稿用例没有验到「${expected}」`,
    );
  }

  /* 关键数据级断言：失败不静默改数据。 */
  const dataCase = report.cases.find((item) => item.key === 'no_silent_data_mutation');
  assert.ok(dataCase, '缺「失败不静默改数据」用例');
  assert.equal(dataCase?.passed, true);
  assert.ok(
    dataCase?.assertions.some((line) => line.includes('方案状态未被改写')),
    '数据级用例没有验到状态未被改写',
  );
});
