/**
 * 压力集生成器（脚本化 · 可重跑 · 断网降级）。
 *
 * 生成 `tests/stress/dirty/` 下的脏数据样本，用于**性能与鲁棒性**验证：
 * 边界输入、超长字段、生僻字、越界坐标、缺字段、重复键、孤立引用。
 *
 * 三条纪律：
 * 1. **不访问任何外部资源**（无网络依赖），断网可跑；
 * 2. **同种子两次运行输出逐字节一致**（自带线性同余发生器，不依赖 Math.random）；
 * 3. **绝不写入 `tests/gold/`**——压力集不承载真值，文件内不含 `expected_verdict` 字段。
 *
 * 用法：node scripts/gen-stress.ts [--count 600] [--seed 20261124] [--out tests/stress/dirty]
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Lcg } from './lib/rng.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..');

/** 生僻字序列（GB18030 投递场景的描述文本片段）。 */
const RARE_CHARS = ['髁', '胫', '髂', '骶', '肩胛', '盂唇', '骨骺', '籽骨'];

/** 脏数据变体：每条记录带一种脏点，用于守住失败路径。 */
const VARIANTS = [
  'missing_frame_number',
  'unit_conflict',
  'out_of_range_point',
  'duplicate_measurement_id',
  'oversized_field',
  'rare_char_description',
  'missing_binding_key',
  'orphan_sop_uid',
  'empty_unit',
  'non_finite_point',
] as const;

type Variant = (typeof VARIANTS)[number];

interface StressRecord {
  record_id: string;
  variant: Variant;
  case_id: string;
  series_instance_uid: string;
  sop_instance_uid: string | null;
  frame_number: number | null;
  tool_name: string;
  unit: string;
  points: { x: number; y: number }[];
  series_description: string;
  rows: number;
  columns: number;
}

function buildRecord(rng: Lcg, index: number): StressRecord {
  const variant = rng.pick(VARIANTS);
  const seriesUid = `SER-S${String(index % 40).padStart(4, '0')}`;
  const sopUid = `SOP-S${String(index).padStart(6, '0')}`;
  const frame = rng.int(120) + 1;
  const toolName = rng.pick(['length', 'bidirectional', 'arrow', 'elliptical_roi']);
  const rows = 512;
  const columns = 512;

  const base = {
    record_id: `STRESS-${String(index).padStart(6, '0')}`,
    variant,
    case_id: `C-S${String(index % 40).padStart(4, '0')}`,
    series_instance_uid: seriesUid,
    sop_instance_uid: sopUid,
    frame_number: frame,
    tool_name: toolName,
    unit: 'mm',
    points: [
      { x: rng.int(500) + 1, y: rng.int(500) + 1 },
      { x: rng.int(500) + 1, y: rng.int(500) + 1 },
    ],
    series_description: `左肩关节 CT 冠状位重建 第 ${frame} 层`,
    rows,
    columns,
  };

  switch (variant) {
    case 'missing_frame_number':
      return { ...base, frame_number: null };
    case 'unit_conflict':
      return { ...base, unit: index % 2 === 0 ? 'cm' : 'mm' };
    case 'out_of_range_point':
      return {
        ...base,
        points: [
          { x: -rng.int(40) - 1, y: rng.int(500) + 1 },
          { x: columns + rng.int(40) + 1, y: rng.int(500) + 1 },
        ],
      };
    case 'duplicate_measurement_id':
      // 与前一条共用 measurement_id：模拟重复投递
      return { ...base, record_id: `STRESS-${String(Math.max(0, index - 1)).padStart(6, '0')}` };
    case 'oversized_field':
      return { ...base, series_description: `${base.series_description}${'长'.repeat(2000)}` };
    case 'rare_char_description':
      return {
        ...base,
        series_description: `${base.series_description} ${RARE_CHARS.join('')}`,
      };
    case 'missing_binding_key':
      return { ...base, sop_instance_uid: null };
    case 'orphan_sop_uid':
      return { ...base, sop_instance_uid: `SOP-ORPHAN-${String(index).padStart(6, '0')}` };
    case 'empty_unit':
      return { ...base, unit: '' };
    case 'non_finite_point':
      return { ...base, points: [{ x: Number.NaN, y: 10 }, { x: 20, y: 20 }] };
    default:
      return base;
  }
}

function parseArgs(argv: string[]): { count: number; seed: number; out: string } {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token?.startsWith('--')) {
      const key = token.slice(2);
      const value = argv[i + 1];
      if (value !== undefined && !value.startsWith('--')) {
        args.set(key, value);
        i += 1;
      }
    }
  }
  return {
    count: Number(args.get('count') ?? 600),
    seed: Number(args.get('seed') ?? 20261124),
    out: args.get('out') ?? 'tests/stress/dirty',
  };
}

function main(): void {
  const { count, seed, out } = parseArgs(process.argv.slice(2));
  const outDir = resolve(PROJECT_ROOT, out);

  // 纪律三：压力集绝不写入金标准目录
  if (outDir.includes(`${resolve(PROJECT_ROOT, 'tests/gold')}`)) {
    throw new Error('拒绝把压力集写入 tests/gold/');
  }

  const rng = new Lcg(seed);
  const records: StressRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    records.push(buildRecord(rng, i));
  }

  // 纪律二：自检文件内不得出现真值字段
  for (const record of records) {
    const serialized = JSON.stringify(record);
    if (serialized.includes('expected_verdict') || serialized.includes('expected_basis')) {
      throw new Error(`压力集记录 ${record.record_id} 含有真值字段`);
    }
  }

  mkdirSync(outDir, { recursive: true });
  const target = resolve(outDir, 'dirty-records.jsonl');
  const body = `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
  writeFileSync(target, body, 'utf8');

  const variantCounts = new Map<Variant, number>();
  for (const record of records) {
    variantCounts.set(record.variant, (variantCounts.get(record.variant) ?? 0) + 1);
  }
  const summary = {
    generated_at_source: 'scripts/gen-stress.ts',
    seed,
    count: records.length,
    out: target,
    variant_counts: Object.fromEntries(variantCounts),
    carries_truth: false,
    note: '压力集只用于性能与鲁棒性，结果不得计入 precision / recall',
  };
  writeFileSync(resolve(outDir, 'stress-manifest.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');

  process.stdout.write(
    `压力集已生成：${records.length} 条 → ${target}\n变体分布：${JSON.stringify(summary.variant_counts)}\n`,
  );
}

main();
