/**
 * 归档命令的端到端演练（T55 · M11-b）。
 *
 * 这一组走**真命令行**：起真进程、跑真命令、读真落盘的文件。
 *
 * 盯五件事：
 *
 * 1. **命令跑通**：退出码 0，四样产物落在 `reports/exports/<台次号>/v<版本号>/`；
 * 2. **文件名含台次号与版本号**：病历夹里分得清是哪一版；
 * 3. **逐行对账**：方案卡与 CSV 行行对上（命令自己报「对上 N 行」）；
 * 4. **默认脱敏**：产物里不出现术者姓名与住院号；
 * 5. **事后复核**：命令跑完后再复核一遍这份归档，判 verified。
 *
 * 外加两条**反向**断言：
 * - 缺台次号 → 退出码非 0（用法错误要在第一道门就被挡住）；
 * - 产物被动过之后复核判 tampered（不是「照样通过」）。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { verifyArchivedBundle } from '../server/src/export/archiveBundle.ts';

const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** 跑一次真命令，返回退出码与输出。 */
function runArchive(args: string[]): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(
      process.execPath,
      [join('server', 'src', 'cli.ts'), 'archive', ...args],
      { cwd: PROJECT_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return { code: 0, stdout, stderr: '' };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return {
      code: failure.status ?? 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    };
  }
}

test('归档命令端到端：四样产物落盘 + 逐行对上 + 默认脱敏 + 事后复核通过', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preop-archive-cli-'));
  try {
    const result = runArchive([
      '--case-id',
      'TK20261124001',
      '--plan-version',
      '1',
      '--out',
      dir,
    ]);
    assert.equal(result.code, 0, `归档命令应成功退出：${result.stderr}\n${result.stdout}`);

    // 四样产物齐（+ 两份样式：整目录拷走照样打得出来）。
    const archiveDir = join(dir, 'TK20261124001', 'v1');
    const files = readdirSync(archiveDir).sort();
    assert.deepEqual(files, [
      'audit-package-TK20261124001-v1.json',
      'manifest-TK20261124001-v1.json',
      'plan-card-TK20261124001-v1.html',
      'plan-card-export.css',
      'plan-entries-TK20261124001-v1.csv',
      'tokens.css',
    ]);

    // 命令自己报出对账结论。
    assert.match(result.stdout, /对上 7 行，对不上 0 行/);
    assert.match(result.stdout, /归档：通过/);

    // 清单里记着核对面与结论。
    const manifest = JSON.parse(
      readFileSync(join(archiveDir, 'manifest-TK20261124001-v1.json'), 'utf8'),
    ) as {
      schema: string;
      rows: unknown[];
      consistency: { card_rows: number; csv_rows: number; matched_rows: number; mismatched_rows: number };
      deidentification: { mode: string; included_identifiable_fields: string[] };
      artifacts: Array<{ file_name: string; bytes: number; sha256: string }>;
    };
    assert.equal(manifest.schema, 'preop-artifact-archive/v1');
    assert.equal(manifest.rows.length, 7);
    assert.equal(manifest.consistency.mismatched_rows, 0);
    assert.equal(manifest.consistency.matched_rows, 7);
    assert.equal(manifest.deidentification.mode, 'default');
    assert.deepEqual(manifest.deidentification.included_identifiable_fields, []);
    // 清单列三样业务产物（它自己的指纹写进自己会成环；样式是副本不记）。
    assert.equal(manifest.artifacts.length, 3);

    // 样式是并排的兄弟文件（相对引用）：整目录拷走照样打得出来。
    const html = readFileSync(join(archiveDir, 'plan-card-TK20261124001-v1.html'), 'utf8');
    assert.ok(html.includes('href="tokens.css"'));
    assert.ok(html.includes('href="plan-card-export.css"'));
    assert.ok(!html.includes('<style>'), '归档里的 HTML 不应内联样式');

    // 默认脱敏：方案卡里没有术者姓名与住院号。
    assert.ok(!html.includes('示例术者'), '默认脱敏下方案卡不得带术者姓名');
    assert.ok(!html.includes('ZY20261124001'), '默认脱敏下方案卡不得带住院号');

    // CSV 带 BOM，Excel 直接打开不乱码。
    const csv = readFileSync(join(archiveDir, 'plan-entries-TK20261124001-v1.csv'));
    assert.equal(csv[0], 0xef);
    assert.equal(csv[1], 0xbb);
    assert.equal(csv[2], 0xbf);

    // 事后复核：把归档目录交给复核器（不装本系统也能做的事）。
    const recheck = verifyArchivedBundle(archiveDir);
    assert.equal(recheck.verdict, 'verified');
    assert.equal(recheck.consistency.matched_rows, 7);

    // 产物被动过之后：复核判 tampered，不是「照样通过」。
    const csvPath = join(archiveDir, 'plan-entries-TK20261124001-v1.csv');
    writeFileSync(csvPath, readFileSync(csvPath, 'utf8').replace('88,mm', '99,mm'), 'utf8');
    const tampered = verifyArchivedBundle(archiveDir);
    assert.equal(tampered.verdict, 'tampered');
    assert.equal(tampered.fingerprints_ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('归档命令：缺台次号时退出码非 0（用法错误在第一道门被挡住）', () => {
  const result = runArchive([]);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /--case-id/);
});

test('归档命令：版本号非法时退出码非 0（不静默按 0 版归档）', () => {
  const result = runArchive(['--case-id', 'TK20261124001', '--plan-version', '0']);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /正整数/);
});
