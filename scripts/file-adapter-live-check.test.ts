/**
 * 文件投递（xlsx）适配器的端到端真实路径断言。
 *
 * 守的是三件事：
 * 1. **投递目录只走环境变量**：命令行输出与报告产物里都只出现环境变量给的目录，
 *    产品代码里不写死路径；
 * 2. **真实文件**：跑的是真 xlsx（真 ZIP 容器、真合并区域、真隐藏行），
 *    合并单元格 / 脏行 / 重复投递这些现场脏点逐条落到预期；
 * 3. **失败路径各有各的落点**：错误码、建议动作、退到哪个来源，都不能压成一句「读不到」。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { LIVE_DAY, runFileAdapterLiveCheck } from './file-adapter-live-check.ts';

interface LiveReport {
  source_restricted: boolean;
  restriction: { code: string; badge: string; action: string; fallback_source: string; message: string } | null;
  cases: Array<{ case_id: string; encounter_no: string; scheduled_at: string; status: string; surgeon_name: string }>;
  degraded: Array<{ row_number: number; code: string; reason: string }>;
  diagnostics: {
    dir: string;
    matched_files: string[];
    files: Array<{
      file_name: string;
      charset: string;
      sheet_name: string;
      header_row_number: number;
      rejected: boolean;
      rejection_code: string | null;
      rejection_message: string | null;
      first_affected_row: number | null;
      case_count: number;
      stats: {
        title_rows: number;
        empty_rows: number;
        total_rows: number;
        footer_rows: number;
        hidden_rows: number;
        merged_ranges: number;
        inherited_case_id_rows: number;
        first_data_row: number | null;
      };
    }>;
  };
}

test('文件投递取数：环境变量投递目录 → 真实 xlsx → 归一成 CaseRecord，现场脏点逐条落到预期', async () => {
  const results = await runFileAdapterLiveCheck();
  const byScenario = new Map(results.map((result) => [result.scenario, result]));

  // —— 场景一：正常读入（一次把现场那些毛病凑齐）——
  const ok = byScenario.get('正常读入（含合并单元格 / 隐藏行 / 脏行 / 重复投递）');
  assert.ok(ok);
  assert.equal(ok.exit_code, 0, `命令行失败：${ok.stderr}`);

  const report = ok.report as unknown as LiveReport;
  assert.ok(report);
  assert.equal(report.source_restricted, false);

  // 读到的台次：第 2 行、第 3 行（合并单元格填下来的）、第 6 行。
  // 第 5 行是合计行、第 7 行是隐藏行、第 8 行是重复投递、第 9 行是表尾页脚。
  assert.equal(report.cases.length, 3);
  assert.equal(report.cases[0]!.case_id, 'TK20261125001');
  assert.equal(report.cases[0]!.scheduled_at, '2026-11-25T08:30:00+08:00');
  assert.equal(report.cases[0]!.status, 'scheduled');
  assert.equal(report.cases[0]!.surgeon_name, '张一鸣');
  // 合并区域把台次号填到了第 3 行，第 3 行照样读得出台次。
  assert.equal(report.cases[1]!.case_id, 'TK20261125001');
  assert.equal(report.cases[1]!.scheduled_at, '2026-11-25T10:00:00+08:00');
  assert.equal(report.cases[2]!.case_id, 'TK20261125002');

  // 重复投递那一行降级留痕，不静默丢。
  assert.equal(report.degraded.length, 1);
  assert.equal(report.degraded[0]!.code, 'CASE_ROW_DUPLICATE');
  assert.equal(report.degraded[0]!.row_number, 8);

  const file = report.diagnostics.files[0]!;
  assert.equal(file.rejected, false);
  assert.equal(file.sheet_name, '排台');
  assert.equal(file.header_row_number, 1);
  assert.equal(file.charset, 'UTF-8');
  assert.equal(file.stats.merged_ranges, 1);
  assert.equal(file.stats.hidden_rows, 1);
  assert.equal(file.stats.empty_rows, 1);
  assert.equal(file.stats.total_rows, 1);
  assert.equal(file.stats.footer_rows, 1);

  // 投递目录只从环境变量来：命令行输出与报告产物里的目录就是环境变量给的那个。
  assert.equal(report.diagnostics.dir, ok.inbox);
  assert.ok(ok.stdout.includes(ok.inbox));

  // —— 场景二 / 三：编码 ——
  for (const [name, charset] of [
    ['GB18030 编码', 'GB18030'],
    ['UTF-16LE 编码', 'UTF-16LE'],
  ] as const) {
    const scenario = byScenario.get(name);
    assert.ok(scenario);
    assert.equal(scenario.exit_code, 0, `${name} 应当读得出：${scenario.stderr}`);
    const encoded = scenario.report as unknown as LiveReport;
    assert.equal(encoded.source_restricted, false);
    assert.equal(encoded.cases.length, 1);
    assert.equal(encoded.cases[0]!.surgeon_name, '张一鸣');
    assert.equal(encoded.diagnostics.files[0]!.charset, charset);
  }

  // —— 场景四：缺关键列 → 整批拒收 ——
  const renamed = byScenario.get('缺关键列');
  assert.ok(renamed);
  assert.equal(renamed.exit_code, 1);
  const renamedReport = renamed.report as unknown as LiveReport;
  assert.equal(renamedReport.source_restricted, true);
  assert.equal(renamedReport.restriction!.code, 'FILE_SOURCE_COLUMN_MISSING');
  assert.equal(renamedReport.restriction!.fallback_source, 'scheduling_api');
  assert.ok(renamedReport.restriction!.action.includes('排班员'));
  assert.equal(renamedReport.diagnostics.files[0]!.rejected, true);
  assert.equal(renamedReport.diagnostics.files[0]!.first_affected_row, 2);
  assert.ok(renamedReport.diagnostics.files[0]!.rejection_message!.includes('case_id'));

  // —— 场景五：当天没有投递文件 ——
  const missing = byScenario.get('当天没有投递文件');
  assert.ok(missing);
  assert.equal(missing.exit_code, 1);
  const missingReport = missing.report as unknown as LiveReport;
  assert.equal(missingReport.source_restricted, true);
  assert.equal(missingReport.restriction!.code, 'FILE_SOURCE_NOT_FOUND');
  assert.ok(missingReport.restriction!.message.includes(LIVE_DAY));
  assert.ok(missingReport.restriction!.action.includes('排班员'));
});
