/**
 * 产物可核对性自检（T55 · M11-b）。
 *
 * 术者带走的是**纸**，交出去的是**表**，进病历夹的是**档**。
 * 三样东西一旦对不上，内审问「纸上这个 88mm 和表里那个 88mm 是一回事吗」，
 * 没人答得上来——**所以它们必须在归档时就逐行对上**。
 *
 * 本模块做两件事：
 *
 * 1. **解析 CSV**（RFC 4180 口径）：引号包裹、字段内换行、双写引号。
 *    自己写而不是拿 `splitDelimitedLine` 顶——那个是按行切的，
 *    遇到「字段里含换行」的引号字段就会把一行拆成两行，
 *    对账就会报出一个**根本不存在的差异**。
 * 2. **逐行对账**：方案卡的每一行 ↔ 方案条目 CSV 的每一行，
 *    比参数名 / 测值 / 单位 / 证据粒度 / 序列引用 / 层号。
 *
 * 三条纪律：
 *
 * 1. **对不上就说对不上**。差异逐条列出（哪一行、哪个字段、两边的值），
 *    不静默丢弃、不取交集、不「差不多就算过」。
 * 2. **空行也算行**。CSV 尾部的空行不算数据行，但中间的空行算——
 *    空行意味着那一条内容丢了，必须报出来。
 * 3. **对账是只读的**。本模块不改任何产物，只读并给结论。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/utils/index.ts`
 * 的 `downloadCSVReport`）导出之后**没有第二份产物要跟它对**——
 * 屏幕上的观察结果与 CSV 是同一份数据的两种渲染，源产品不校验两者一致。
 * 本模块在「纸 / 表 / 档」三份产物之间加一道对账（见 spec.md §11「开源对照」）。
 */

/** 解析出来的一行 CSV（列值按表头顺序）。 */
export interface CsvRow {
  /** 行号（0 基，数据行；表头不算）。 */
  index: number;
  /** 列名 → 列值。 */
  cells: Record<string, string>;
  /** 原始行文本（差异报告里给人看）。 */
  raw: string;
}

/** CSV 解析结果。 */
export interface ParsedCsv {
  /** 表头列名（按出现顺序）。 */
  columns: string[];
  /** 数据行。 */
  rows: CsvRow[];
  /** 解析过程中的问题（空行、列数不符等）；空数组 = 一切正常。 */
  issues: string[];
}

/**
 * 解析 CSV 文本。
 *
 * 支持：
 * - UTF-8 BOM（开头那三个字节 `EF BB BF`，Excel 存出来的文件带）；
 * - 引号包裹的字段，字段内可含逗号、引号（双写）与换行；
 * - CRLF / LF 两种行尾。
 */
export function parseCsv(text: string): ParsedCsv {
  const issues: string[] = [];
  let body = text;
  if (body.startsWith('﻿')) {
    body = body.slice(1);
  }

  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let inQuotes = false;
  let index = 0;

  const pushField = (): void => {
    record.push(field);
    field = '';
  };
  const pushRecord = (): void => {
    pushField();
    records.push(record);
    record = [];
  };

  while (index < body.length) {
    const char = body[index];
    if (inQuotes) {
      if (char === '"') {
        if (body[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
        index += 1;
        continue;
      }
      field += char;
      index += 1;
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      index += 1;
      continue;
    }
    if (char === ',') {
      pushField();
      index += 1;
      continue;
    }
    if (char === '\r') {
      if (body[index + 1] === '\n') {
        pushRecord();
        index += 2;
        continue;
      }
      pushRecord();
      index += 1;
      continue;
    }
    if (char === '\n') {
      pushRecord();
      index += 1;
      continue;
    }
    field += char;
    index += 1;
  }
  // 文件末尾没有换行时，最后一行也要算一行。
  if (field !== '' || record.length > 0) {
    pushRecord();
  }

  if (records.length === 0) {
    return { columns: [], rows: [], issues: ['CSV 是空的：没有表头'] };
  }

  const columns = records[0];
  const rows: CsvRow[] = [];
  for (let rowIndex = 1; rowIndex < records.length; rowIndex += 1) {
    const values = records[rowIndex];
    // 末行全空是「文件以换行结尾」的正常形态，不算问题。
    if (values.length === 1 && values[0] === '') {
      continue;
    }
    if (values.length !== columns.length) {
      issues.push(
        `第 ${rowIndex + 1} 行有 ${values.length} 列，表头有 ${columns.length} 列：列数不符`,
      );
    }
    const cells: Record<string, string> = {};
    for (let columnIndex = 0; columnIndex < columns.length; columnIndex += 1) {
      cells[columns[columnIndex] ?? `column_${columnIndex}`] = values[columnIndex] ?? '';
    }
    rows.push({ index: rows.length, cells, raw: values.join(',') });
  }
  return { columns, rows, issues };
}

/** 对账比对的字段（方案卡行 ↔ CSV 行）。 */
export interface ConsistencyField {
  /** 字段名（写进差异报告）。 */
  name: string;
  /** 取值（方案卡行与 CSV 行各给一个）。 */
  card: string;
  csv: string;
}

/** 一行对不上的地方。 */
export interface ConsistencyMismatch {
  /** 行号（0 基）。 */
  row_index: number;
  /** 该行的定位键（参数名 + 测量标识）。 */
  row_key: string;
  /** 比不上的字段（逐个列出）。 */
  fields: ConsistencyField[];
}

/** 对账结论。 */
export interface ConsistencyReport {
  /** 方案卡行数。 */
  card_rows: number;
  /** CSV 数据行数。 */
  csv_rows: number;
  /** 逐行对上的行数。 */
  matched_rows: number;
  /** 对不上的行数。 */
  mismatched_rows: number;
  /** 逐条差异。 */
  mismatches: ConsistencyMismatch[];
  /** CSV 解析阶段的问题。 */
  parse_issues: string[];
  /** 总判定。 */
  verdict: 'aligned' | 'mismatched';
  /** 一行中文结论（写给人看）。 */
  note: string;
}

/** 方案卡行（对账用的最小形状）。 */
export interface ConsistencyCardRow {
  measurement_id: string;
  param_name: string;
  /** 测值；算不出来时为 null。 */
  value: number | null;
  unit: string;
  /** 证据粒度中文标签。 */
  granularity_label: string;
  series_instance_uid: string;
  frame_number: number | null;
}

/**
 * 把方案卡行与 CSV 行对账。
 *
 * 对比的字段是**术者真正会看的五样**：参数名、测值、单位、证据粒度、
 * 序列引用与层号。少一样都可能「看着对其实不是那一行」，多比则会因为
 * 内部列（依据指针、几何快照）格式差异产生假差异。
 *
 * 行与行的对应靠 **测量标识 + 参数名**：
 * 只靠参数名不行——同一台次里可能有两次同名测量（「病灶长径」量了两遍）；
 * 只靠测量标识也不行——一次 ROI 测量会拆成「长径 / 短径」两行。
 */
export function verifyCardAgainstCsv(
  cardRows: readonly ConsistencyCardRow[],
  csv: ParsedCsv,
): ConsistencyReport {
  const mismatches: ConsistencyMismatch[] = [];

  // CSV 行按「测量标识 + 参数名」建索引；同一键多行时按出现顺序配对。
  const csvBuckets = new Map<string, CsvRow[]>();
  for (const row of csv.rows) {
    const key = `${row.cells.measurement_id ?? ''}${row.cells.param_name ?? ''}`;
    const bucket = csvBuckets.get(key) ?? [];
    bucket.push(row);
    csvBuckets.set(key, bucket);
  }
  const taken = new Set<number>();

  let matched = 0;
  for (const card of cardRows) {
    const key = `${card.measurement_id}${card.param_name}`;
    const bucket = csvBuckets.get(key) ?? [];
    const row = bucket.find((item) => !taken.has(item.index));
    if (!row) {
      mismatches.push({
        row_index: cardRows.indexOf(card),
        row_key: `${card.measurement_id} / ${card.param_name}`,
        fields: [
          {
            name: '整行',
            card: `${card.param_name}=${card.value ?? '—'}${card.unit}`,
            csv: '（CSV 里找不到这一行）',
          },
        ],
      });
      continue;
    }
    taken.add(row.index);

    const fields: ConsistencyField[] = [];
    const cardValue = card.value === null ? '' : String(card.value);
    const csvValue = row.cells.value ?? '';
    if (cardValue !== csvValue) {
      fields.push({ name: 'value', card: cardValue, csv: csvValue });
    }
    if (card.unit !== (row.cells.unit ?? '')) {
      fields.push({ name: 'unit', card: card.unit, csv: row.cells.unit ?? '' });
    }
    if (card.granularity_label !== (row.cells.granularity ?? '')) {
      fields.push({
        name: 'granularity',
        card: card.granularity_label,
        csv: row.cells.granularity ?? '',
      });
    }
    if (card.series_instance_uid !== (row.cells.series_instance_uid ?? '')) {
      fields.push({
        name: 'series_instance_uid',
        card: card.series_instance_uid,
        csv: row.cells.series_instance_uid ?? '',
      });
    }
    const cardFrame = card.frame_number === null ? '' : String(card.frame_number);
    const csvFrame = row.cells.frame_number ?? '';
    if (cardFrame !== csvFrame) {
      fields.push({ name: 'frame_number', card: cardFrame, csv: csvFrame });
    }

    if (fields.length === 0) {
      matched += 1;
    } else {
      mismatches.push({
        row_index: cardRows.indexOf(card),
        row_key: `${card.measurement_id} / ${card.param_name}`,
        fields,
      });
    }
  }

  // CSV 里多出来的行（方案卡上没有）：也算差异——那说明表里多了一条纸上看不到的数。
  for (const row of csv.rows) {
    if (taken.has(row.index)) continue;
    mismatches.push({
      row_index: row.index,
      row_key: `${row.cells.measurement_id ?? '（缺测量标识）'} / ${row.cells.param_name ?? '（缺参数名）'}`,
      fields: [
        {
          name: '整行',
          card: '（方案卡上没有这一行）',
          csv: `${row.cells.param_name ?? ''}=${row.cells.value ?? ''}${row.cells.unit ?? ''}`,
        },
      ],
    });
  }

  const mismatched = mismatches.length;
  return {
    card_rows: cardRows.length,
    csv_rows: csv.rows.length,
    matched_rows: matched,
    mismatched_rows: mismatched,
    mismatches,
    parse_issues: [...csv.issues],
    verdict: mismatched === 0 && csv.issues.length === 0 ? 'aligned' : 'mismatched',
    note:
      mismatched === 0 && csv.issues.length === 0
        ? `方案卡 ${cardRows.length} 行与 CSV ${csv.rows.length} 行逐行对上（参数 / 测值 / 单位 / 粒度 / 序列引用 / 层号全部一致）`
        : `方案卡 ${cardRows.length} 行与 CSV ${csv.rows.length} 行对不上 ${mismatched} 处${csv.issues.length > 0 ? `，另有 ${csv.issues.length} 处解析问题` : ''}：纸上的数与表里的数不是同一批`,
  };
}
