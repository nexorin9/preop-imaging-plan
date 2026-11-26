/**
 * 只读 SQL 视图适配器的端到端真实路径断言。
 *
 * 守的是三件事：
 * 1. **凭据只走环境变量**：命令行输出、报告产物里都不该出现口令；
 * 2. **真实协议**：替身侧确实收到了握手后的 `SET NAMES` 与 `SELECT`；
 * 3. **四条失败路径各有各的落点**：错误码、建议动作、退到哪个来源，都不能压成一句「取不到」。
 */

import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { LIVE_SCENARIOS, runSqlAdapterLiveCheck } from './sql-adapter-live-check.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('只读视图取数：环境变量凭据 → 真实 MySQL 协议 → 归一成 CaseRecord，口令不出现在任何产物里', async () => {
  const results = await runSqlAdapterLiveCheck();
  const byScenario = new Map(results.map((result) => [result.scenario, result]));

  // —— 场景一：正常读入 ——
  const ok = byScenario.get('正常读入');
  assert.ok(ok);
  assert.equal(ok.exit_code, 0, `命令行失败：${ok.stderr}`);
  assert.ok(ok.statements.some((sql) => /^SET NAMES/i.test(sql)));
  assert.ok(ok.statements.some((sql) => /SELECT .* FROM `v_or_case`/.test(sql)));
  assert.ok(ok.statements.some((sql) => /WHERE `排台时间` >= '2026-11-25 00:00:00'/.test(sql)));

  const report = ok.report as {
    source_restricted: boolean;
    cases: Array<{ case_id: string; encounter_no: string; scheduled_at: string; status: string }>;
    diagnostics: { view: string; filter_mode: string; view_columns: string[] };
  } | null;
  assert.ok(report);
  assert.equal(report.source_restricted, false);
  assert.equal(report.cases.length, 1);
  assert.equal(report.cases[0]!.case_id, 'TK20261125001');
  assert.equal(report.cases[0]!.encounter_no, 'ZY20261125001');
  assert.equal(report.cases[0]!.scheduled_at, '2026-11-25T08:30:00+08:00');
  assert.equal(report.cases[0]!.status, 'scheduled');
  assert.equal(report.diagnostics.view, 'v_or_case');
  assert.equal(report.diagnostics.filter_mode, 'sql_window');

  // —— 场景二：权限不足 ——
  const denied = byScenario.get('权限不足');
  assert.ok(denied);
  assert.equal(denied.exit_code, 1);
  const deniedReport = denied.report as {
    source_restricted: boolean;
    restriction: { code: string; action: string; fallback_source: string; original_error_code: number };
  } | null;
  assert.ok(deniedReport);
  assert.equal(deniedReport.source_restricted, true);
  assert.equal(deniedReport.restriction.code, 'HIS_SQL_PERMISSION_DENIED');
  assert.equal(deniedReport.restriction.original_error_code, 1142);
  assert.ok(deniedReport.restriction.action.includes('SELECT'));
  assert.equal(deniedReport.restriction.fallback_source, 'scheduling_api');

  // —— 场景三：关键列改名 ——
  const renamed = byScenario.get('关键列改名');
  assert.ok(renamed);
  assert.equal(renamed.exit_code, 1);
  const renamedReport = renamed.report as {
    restriction: { code: string; message: string; action: string };
  } | null;
  assert.ok(renamedReport);
  assert.equal(renamedReport.restriction.code, 'HIS_SQL_COLUMN_MISSING');
  assert.ok(renamedReport.restriction.message.includes('台次号'));
  assert.ok(renamedReport.restriction.action.includes('视图定义'));

  // —— 场景四：客户端编码非 UTF-8 ——
  const gbk = byScenario.get('客户端编码非 UTF-8');
  assert.ok(gbk);
  assert.equal(gbk.exit_code, 0);
  assert.ok(gbk.statements.some((sql) => /^SET NAMES gbk$/i.test(sql)));
  const gbkReport = gbk.report as {
    cases: Array<{ surgeon_name: string }>;
    degraded: Array<{ code: string; reason: string }>;
    diagnostics: { charset: string };
  } | null;
  assert.ok(gbkReport);
  assert.equal(gbkReport.diagnostics.charset, 'gbk');
  assert.equal(gbkReport.cases.length, 1);
  assert.equal(gbkReport.cases[0]!.surgeon_name, '张一鸣');
  assert.equal(gbkReport.degraded.length, 1);
  assert.equal(gbkReport.degraded[0]!.code, 'CASE_ROW_BAD_ENCODING');
  assert.ok(gbkReport.degraded[0]!.reason.includes('fffe41'));

  // —— 凭据纪律：口令不出现在输出、报告与任何场景里 ——
  for (const result of results) {
    assert.ok(!result.stdout.includes(result.password), '口令出现在了命令行输出里');
    assert.ok(!result.stderr.includes(result.password), '口令出现在了错误输出里');
    assert.ok(
      !JSON.stringify(result.report ?? {}).includes(result.password),
      '口令出现在了报告产物里',
    );
  }

  // 每个场景都落了产物文件（正常读入落到规范路径）。
  const { existsSync } = await import('node:fs');
  for (const scenario of LIVE_SCENARIOS) {
    const path =
      scenario.name === '正常读入'
        ? join(PROJECT_ROOT, 'reports', 'sql-adapter.json')
        : join(PROJECT_ROOT, 'reports', `sql-adapter-live-${scenario.slug}.json`);
    assert.ok(existsSync(path), `缺少产物：${path}`);
  }
});
