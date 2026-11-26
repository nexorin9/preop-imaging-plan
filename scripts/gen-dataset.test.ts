/**
 * 规模压测集生成器的自检（T17 · M3-f）。
 *
 * 这组用例守的是生成器的**四条纪律**，不是业务判定：
 * 1. 同种子两次运行逐字节一致；
 * 2. 断网守卫真的拦得住（守卫不是摆设）；
 * 3. 脏数据变体齐备（四类必需变体必须真的被注入）；
 * 4. 压力集不承载真值，且拒绝写入 tests/gold/。
 *
 * 另加一条**产品侧对照**：生成出来的两种 JSON 形状（标签形态 / 扁平导出形态）
 * 必须能被产品的解析器解析出**逐字段相等**的结果——否则压测集本身是废的。
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  DEFAULT_OPTIONS,
  assertNoTruthFields,
  assertOutputAllowed,
  generateDataset,
  parseArgs,
} from './gen-dataset.ts';
import { FIELD_TAGS, parseInstanceRecords } from '../server/src/dicomweb/metadata.ts';

const PROJECT_ROOT = resolve(import.meta.dirname, '..');
const STRESS_ROOT = join(PROJECT_ROOT, 'tests', 'stress');

/** 测试用的临时输出目录（必须在压力集目录内，否则守卫会拒绝执行）。 */
const tempDirs: string[] = [];

function tempOutDir(): string {
  const dir = mkdtempSync(join(STRESS_ROOT, '.tmp-gen-'));
  tempDirs.push(dir);
  return dir;
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('规模压测集生成器', () => {
  it('默认参数就是验收规模：2000 条实例元数据 + 5000 条测量记录', () => {
    const options = parseArgs([]);
    assert.equal(options.instances, 2000);
    assert.equal(options.measurements, 5000);
    assert.equal(options.seed, DEFAULT_OPTIONS.seed);
    assert.equal(options.out, 'tests/stress');
  });

  it('同种子两次运行输出逐字节一致（三个数据文件 sha256 相同）', async () => {
    const optionsA = {
      ...parseArgs([]),
      instances: 120,
      measurements: 150,
      series: 12,
      out: tempOutDir(),
      report: join(tempOutDir(), 'report-a.json'),
    };
    const optionsB = {
      ...optionsA,
      out: tempOutDir(),
      report: join(tempOutDir(), 'report-b.json'),
    };

    const resultA = await generateDataset(optionsA);
    const resultB = await generateDataset(optionsB);

    assert.equal(resultA.fingerprint, resultB.fingerprint, '两次运行数据指纹应一致');
    for (const relativePath of [
      'dicom/instances.jsonl',
      'dicom/series.jsonl',
      'measurements/measurements.jsonl',
      'dicom/dataset-manifest.json',
      'measurements/dataset-manifest.json',
    ]) {
      const pathA = join(optionsA.out, relativePath);
      const pathB = join(optionsB.out, relativePath);
      assert.equal(sha256(pathA), sha256(pathB), `${relativePath} 应逐字节一致`);
    }
  });

  it('换种子产出不同的数据集（指纹必须变）', async () => {
    const base = {
      ...parseArgs([]),
      instances: 80,
      measurements: 90,
      series: 10,
      out: tempOutDir(),
      // 报告也必须落在临时目录：默认报告路径是 reports/dataset-gen.json，
      // 测试若写它，会把真实规模运行（2000 / 5000）的产物报告覆盖成
      // 小规模临时运行的样子，证据链就断了。
      report: join(tempOutDir(), 'report-seed.json'),
    };
    const resultA = await generateDataset({ ...base, seed: 1 });
    const resultB = await generateDataset({ ...base, seed: 2, out: tempOutDir() });
    assert.notEqual(resultA.fingerprint, resultB.fingerprint);
  });

  it('断网模式：守卫拦得住探针，且生成照常完成（网络访问次数 0）', async () => {
    const result = await generateDataset({
      ...parseArgs([]),
      instances: 60,
      measurements: 60,
      series: 8,
      offline: true,
      out: tempOutDir(),
      report: join(tempOutDir(), 'report-offline.json'),
    });
    assert.equal(result.offline.guard_installed, true);
    assert.equal(result.offline.probe_blocked, true, '探针请求必须被守卫拦下');
    assert.equal(result.offline.network_attempts, 0, '生成过程不得有任何意外网络访问');
    assert.equal(result.counts.instances, 60);
  });

  it('脏数据变体齐备：四类必需变体都被真正注入', async () => {
    const result = await generateDataset({
      ...parseArgs([]),
      instances: 400,
      measurements: 600,
      series: 20,
      dirtyRatio: 0.4,
      out: tempOutDir(),
      report: join(tempOutDir(), 'report-dirty.json'),
    });
    for (const variant of [
      'missing_frame_number',
      'unit_conflict',
      'out_of_range_point',
      'duplicate_measurement_id',
    ]) {
      assert.ok(
        (result.measurementDirty[variant] ?? 0) > 0,
        `测量脏点「${variant}」应至少出现一条，实际分布 ${JSON.stringify(result.measurementDirty)}`,
      );
    }
    for (const variant of [
      'missing_sop_instance_uid',
      'missing_series_instance_uid',
      'rare_char_gb18030',
      'orphan_series_ref',
    ]) {
      assert.ok(
        (result.instanceDirty[variant] ?? 0) > 0,
        `实例脏点「${variant}」应至少出现一条，实际分布 ${JSON.stringify(result.instanceDirty)}`,
      );
    }
  });

  it('两种 JSON 形状都被产品解析器吃下，且同一条元数据的两种形状解析结果逐字段相等', async () => {
    const outDir = tempOutDir();
    await generateDataset({
      ...parseArgs([]),
      instances: 200,
      measurements: 100,
      series: 10,
      out: outDir,
      report: join(outDir, 'report-parse.json'),
    });
    const raw = readFileSync(join(outDir, 'dicom', 'instances.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    const outcomes = parseInstanceRecords(raw);
    assert.equal(outcomes.length, raw.length);

    // 干净记录（字段齐全者）应能定位到实例级；两种形状都在同一份清单里，
    // 说明解析器对两种形态都能工作。
    const located = outcomes.filter((o) => o.missingFields.length === 0);
    assert.ok(located.length > 0, '应有一部分实例能被完整定位');

    // 逐字段相等：把同一条扁平记录改成标签形态，两次解析结果必须完全一致。
    const flat = raw.find(
      (r) =>
        typeof r.sopInstanceUid === 'string' &&
        typeof r.seriesInstanceUid === 'string' &&
        typeof r.instanceNumber === 'number',
    );
    assert.ok(flat, '样本里应存在扁平形态的干净记录');
    const tagged: Record<string, unknown> = {};
    for (const [field, tag] of Object.entries(FIELD_TAGS)) {
      const value = flat[field];
      if (value === undefined) {
        continue;
      }
      tagged[tag] = { vr: 'XX', Value: [value] };
    }
    const [flatParsed] = parseInstanceRecords([flat]);
    const [taggedParsed] = parseInstanceRecords([tagged]);
    assert.deepEqual(flatParsed?.metadata, taggedParsed?.metadata);
    assert.deepEqual(flatParsed?.missingFields, taggedParsed?.missingFields);
  });

  it('压力集不承载真值：数据文件内没有判定结论字段与金标准编号', async () => {
    const outDir = tempOutDir();
    await generateDataset({
      ...parseArgs([]),
      instances: 100,
      measurements: 120,
      series: 10,
      out: outDir,
      report: join(outDir, 'report-truth.json'),
    });
    const dataFiles = [
      join(outDir, 'dicom', 'instances.jsonl'),
      join(outDir, 'dicom', 'series.jsonl'),
      join(outDir, 'dicom', 'dataset-manifest.json'),
      join(outDir, 'measurements', 'measurements.jsonl'),
      join(outDir, 'measurements', 'dataset-manifest.json'),
    ];
    assert.doesNotThrow(() => assertNoTruthFields(dataFiles));
    for (const file of dataFiles) {
      const text = readFileSync(file, 'utf8');
      assert.ok(!text.includes('expected_'), `${file} 不应出现真值字段名`);
      assert.ok(!/GOLD-[PN]\d+/.test(text), `${file} 不应出现金标准编号`);
    }
  });

  it('拒绝把压力集写进 tests/gold/（金标准与压力集必须物理分开）', () => {
    assert.throws(
      () => assertOutputAllowed(join(PROJECT_ROOT, 'tests', 'gold', 'stress')),
      /拒绝把压力集写入/,
    );
    assert.throws(() => assertOutputAllowed(join(PROJECT_ROOT, 'tests', 'gold')), /拒绝把压力集写入/);
  });

  it('输出目录必须在压力集目录内（防止误写到仓库别处）', () => {
    assert.throws(() => assertOutputAllowed(join(PROJECT_ROOT, 'tests', 'samples')), /压力集只能落在/);
  });
});
