/**
 * 归档元数据解析：兼容 DICOMweb JSON 的两种形状。
 *
 * 形状一（按标签的 application/dicom+json）：`{ "0020000E": { "vr": "UI", "Value": ["1.2.840..."] } }`
 * 形状二（院内扁平导出）：`{ "seriesInstanceUid": "1.2.840...", "pixelSpacing": "0.5\\0.5" }`
 *
 * 两种形状必须解析出**逐字段相等**的结果，否则同一个序列在两路取数下会得到不同的绑定链。
 * 字段口径见 spec.md §2.2。
 *
 * 源产品对应实现：github_ref/viewers/platform/core/src/DICOMWeb/index.js 导出的
 * `getAttribute` / `getString` / `getNumber`。本模块的 `getAttribute` / `getString` /
 * `getNumber` / `getNumberArray` 沿用同样的取值语义：
 *   1. 先按业务字段名找，再按 DICOM 标签找；
 *   2. 拆 {vr, Value[]} 取首个值，空数组视为「没有值」；
 *   3. 缺字段返回 undefined，**不返回空串**（空串会被下游当成合法的空描述）。
 */

import type { InstanceMetadata, SeriesMetadata } from '../domain/types.ts';

export type RawRecord = Record<string, unknown>;

/** 业务字段名 → DICOM 标签。覆盖 spec.md §2.2 列出的全部字段。 */
export const FIELD_TAGS: Record<string, string> = {
  patientId: '00100020',
  studyInstanceUid: '0020000D',
  seriesInstanceUid: '0020000E',
  sopInstanceUid: '00080018',
  modality: '00080060',
  seriesDescription: '0008103E',
  studyDescription: '00081030',
  accessionNumber: '00080050',
  studyDate: '00080020',
  instanceNumber: '00200013',
  numberOfInstances: '00200008',
  sliceThickness: '00180050',
  rows: '00280010',
  columns: '00280011',
  pixelSpacing: '00280030',
  windowCenter: '00281050',
  windowWidth: '00281051',
  bitsAllocated: '00280100',
};

/** 关键 UID 字段：缺任何一个，该序列就不可调起（spec.md §2.2 的降级口径）。 */
export const CRITICAL_UID_FIELDS = ['seriesInstanceUid', 'sopInstanceUid'] as const;

/** 缺失字段名的面向用户写法（界面与告警文案用 DICOM 标准名，业务人员认得）。 */
export const FIELD_DISPLAY_NAMES: Record<string, string> = {
  seriesInstanceUid: 'SeriesInstanceUID',
  sopInstanceUid: 'SOPInstanceUID',
  studyInstanceUid: 'StudyInstanceUID',
  patientId: 'PatientID',
};

/** 把缺失字段名列表转成一句可读的缺什么。 */
export function describeMissingFields(fields: string[]): string {
  if (fields.length === 0) {
    return '';
  }
  return fields.map((field) => FIELD_DISPLAY_NAMES[field] ?? field).join(' / ');
}

const TAG_TO_FIELD: Record<string, string> = Object.fromEntries(
  Object.entries(FIELD_TAGS).map(([field, tag]) => [tag, field]),
);

/** GB 系编码族：这些编码对 UTF-8 字节解码「成功但乱码」，需专门防一手。 */
const GB_FAMILY_ENCODINGS = new Set(['gb2312', 'gbk', 'gb18030', 'gb_2312-80']);

/**
 * 拆出 {vr, Value[]} 形态里的实际值；裸值原样返回。
 * Value 为空数组时返回 undefined——空数组与「值是空串」不是一回事。
 */
export function unwrapValue(raw: unknown): unknown {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const holder = raw as { Value?: unknown };
    if ('Value' in holder) {
      const value = holder.Value;
      if (Array.isArray(value)) {
        return value.length > 0 ? value[0] : undefined;
      }
      return value ?? undefined;
    }
  }
  return raw;
}

/** 在记录里找原始值：先按业务字段名找，再按 DICOM 标签找。 */
function pickRaw(record: RawRecord, field: string): unknown {
  if (record[field] !== undefined) {
    return record[field];
  }
  const tag = FIELD_TAGS[field];
  if (tag && record[tag] !== undefined) {
    return record[tag];
  }
  return undefined;
}

/**
 * 拆出 {vr, Value[]} 的首个值；裸值原样返回。对齐源产品 `getAttribute`。
 */
export function getAttribute(record: RawRecord, field: string): unknown {
  return unwrapValue(pickRaw(record, field));
}

/** 读字符串字段：缺字段返回 undefined，不返回空串。对齐源产品 `getString`。 */
export function getString(record: RawRecord, field: string): string | undefined {
  const value = getAttribute(record, field);
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return undefined;
}

/** 读数值字段：DICOM 的 DS/IS 常以字符串承载，解析失败返回 undefined。对齐源产品 `getNumber`。 */
export function getNumber(record: RawRecord, field: string): number | undefined {
  const value = getAttribute(record, field);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * 读多值数值字段：DICOM 用反斜杠分隔（如 `0.5\0.5`），
 * 单值形态（`0.5`）同样接受；两种都给 undefined。
 */
export function getNumberArray(record: RawRecord, field: string): number[] | undefined {
  const value = getAttribute(record, field);
  if (value === undefined || value === null) {
    return undefined;
  }
  const parts: string[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item !== undefined && item !== null) {
        parts.push(String(item));
      }
    }
  } else if (typeof value === 'string') {
    parts.push(...value.split('\\'));
  } else if (typeof value === 'number') {
    parts.push(String(value));
  } else {
    return undefined;
  }
  const numbers: number[] = [];
  for (const part of parts) {
    const parsed = Number.parseFloat(part.trim());
    if (Number.isFinite(parsed)) {
      numbers.push(parsed);
    }
  }
  return numbers.length > 0 ? numbers : undefined;
}

/** 兼容别名：Task 1 竖切链路沿用的读法保留，语义与 get* 完全一致。 */
export const readString = getString;
export const readNumber = getNumber;
export const readNumberArray = getNumberArray;

/** 文本解码结果。 */
export interface TextDecodeResult {
  text: string;
  ok: boolean;
  /** 解码失败时的原字节十六进制前缀（供排查；解码成功时不出现）。 */
  hexPrefix?: string;
  /** 实际采用的编码名。 */
  encoding?: string;
}

/** 归一编码标签：'GB18030' 与 'gb18030' 等价。 */
function normalizeEncoding(encoding: string): string {
  return encoding.trim().toLowerCase().replace(/[-_]/g, '');
}

/** 严格解码一次；失败返回 undefined（不吞异常，便于区分「解码失败」与「空文本」）。 */
function strictDecode(bytes: Buffer, encoding: string): string | undefined {
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return text.includes('�') ? undefined : text;
  } catch {
    return undefined;
  }
}

/**
 * 解码归档投递的原始字节：院内归档常以 GB18030 投递序列描述，
 * 解码失败时保留原字节的十六进制前缀供排查，不写入乱码。
 *
 * 防乱码规则（中文描述在归档里最常踩的一脚）：
 * GB 系编码对 **UTF-8 字节** 解码往往「成功但乱码」（如 UTF-8 的「左股骨颈骨折」
 * 被按 GB18030 解成「宸﹁偂楠ㄩ楠ㄦ姌」）。因此当声明编码属 GB 族、
 * 且同一份字节按 UTF-8 严格解码能通过时，一律采用 UTF-8 结果——
 * 真 GB18030 的中文字节几乎不可能同时是合法 UTF-8，所以这个判据不会误伤。
 */
export function decodeTextBytes(base64: string, encoding = 'utf-8'): TextDecodeResult {
  let bytes: Buffer;
  try {
    bytes = Buffer.from(base64, 'base64');
  } catch {
    return { text: '', ok: false, hexPrefix: '' };
  }
  if (bytes.length === 0) {
    return { text: '', ok: false, hexPrefix: '' };
  }
  const declared = normalizeEncoding(encoding);
  const declaredText = declared ? strictDecode(bytes, declared) : undefined;
  const utf8Text = strictDecode(bytes, 'utf-8');

  if (GB_FAMILY_ENCODINGS.has(declared) && utf8Text !== undefined) {
    // 字节其实是 UTF-8，声明成 GB 系：按 UTF-8 取，避免乱码入库。
    return { text: utf8Text, ok: true, encoding: 'utf-8' };
  }
  if (declaredText !== undefined) {
    return { text: declaredText, ok: true, encoding: declared };
  }
  if (utf8Text !== undefined) {
    return { text: utf8Text, ok: true, encoding: 'utf-8' };
  }
  // 都解不动：保留原字节的十六进制前缀供排查，绝不写入乱码。
  return { text: '', ok: false, hexPrefix: bytes.subarray(0, 16).toString('hex') };
}

/** 解析一条实例记录。 */
export function parseInstanceRecord(raw: RawRecord): InstanceMetadata {
  const instanceNumber = getNumber(raw, 'instanceNumber');
  const frameNumber = getNumber(raw, 'frameNumber');
  return {
    sopInstanceUid: getString(raw, 'sopInstanceUid'),
    seriesInstanceUid: getString(raw, 'seriesInstanceUid'),
    instanceNumber,
    frameNumber: frameNumber ?? instanceNumber,
  };
}

/** 实例级解析结果：元数据 + 缺失字段名。 */
export interface InstanceParseOutcome {
  metadata: InstanceMetadata;
  /** 缺失的关键字段名；空数组表示该实例可定位。 */
  missingFields: string[];
}

/** 批量解析实例元数据：真实规模压测与检索编排都走这条批量入口。 */
export function parseInstanceRecords(raws: RawRecord[]): InstanceParseOutcome[] {
  return raws.map((raw) => {
    const metadata = parseInstanceRecord(raw);
    const missingFields: string[] = [];
    if (!metadata.sopInstanceUid) {
      missingFields.push('sopInstanceUid');
    }
    if (!metadata.seriesInstanceUid) {
      missingFields.push('seriesInstanceUid');
    }
    return { metadata, missingFields };
  });
}

/**
 * 解析一条序列记录（含内嵌实例清单）。
 * 关键 UID 缺失不丢弃，而是写进 `missingFields`，由调用方决定是否可调起。
 */
export function parseSeriesRecord(raw: RawRecord): SeriesMetadata {
  const rawInstances = Array.isArray(raw.instances) ? (raw.instances as RawRecord[]) : [];
  const descriptionBase64 = getString(raw, 'seriesDescriptionRawBase64');
  const encoding = getString(raw, 'seriesDescriptionEncoding') ?? 'gb18030';
  let seriesDescription = getString(raw, 'seriesDescription');
  let seriesDescriptionHexPrefix: string | undefined;
  let seriesDescriptionEncoding: string | undefined;
  if (descriptionBase64) {
    const decoded = decodeTextBytes(descriptionBase64, encoding);
    if (decoded.ok && decoded.text) {
      seriesDescription = decoded.text;
      seriesDescriptionEncoding = decoded.encoding ?? encoding;
    } else {
      // 解码失败：保留原字节十六进制前缀，描述留空而不是塞乱码。
      seriesDescriptionHexPrefix = decoded.hexPrefix ?? '';
      seriesDescriptionEncoding = encoding;
    }
  }

  const instances = rawInstances.map(parseInstanceRecord);
  const missingFields: string[] = [];
  if (!getString(raw, 'seriesInstanceUid')) {
    missingFields.push('seriesInstanceUid');
  }
  if (!instances.some((instance) => instance.sopInstanceUid)) {
    missingFields.push('sopInstanceUid');
  }

  return {
    seriesInstanceUid: getString(raw, 'seriesInstanceUid'),
    studyInstanceUid: getString(raw, 'studyInstanceUid'),
    patientId: getString(raw, 'patientId'),
    modality: getString(raw, 'modality'),
    seriesDescription,
    seriesDescriptionRawBase64: descriptionBase64,
    seriesDescriptionEncoding: descriptionBase64 ? seriesDescriptionEncoding : undefined,
    seriesDescriptionHexPrefix,
    missingFields,
    numberOfInstances: getNumber(raw, 'numberOfInstances'),
    rows: getNumber(raw, 'rows'),
    columns: getNumber(raw, 'columns'),
    pixelSpacing: getNumberArray(raw, 'pixelSpacing'),
    windowCenter: getNumberArray(raw, 'windowCenter'),
    windowWidth: getNumberArray(raw, 'windowWidth'),
    sliceThickness: getNumber(raw, 'sliceThickness'),
    bitsAllocated: getNumber(raw, 'bitsAllocated'),
    instances,
  };
}

/** 归档样例的解析结果：可调起序列与不可调起序列分开。 */
export interface ArchiveSample {
  studyInstanceUid?: string;
  patientId?: string;
  series: SeriesMetadata[];
  /** 缺 SeriesInstanceUID 或 SOPInstanceUID 的序列：不可调起，保留以便回报缺失字段名。 */
  unloadableSeries: SeriesMetadata[];
  /** 全部缺失字段名（去重）：界面提示「哪条序列缺什么」用。 */
  missingFields: string[];
}

/** 解析归档样例文件（studies → series → instances 的内嵌形态）。 */
export function parseArchiveSample(raw: RawRecord): ArchiveSample {
  const rawSeries = Array.isArray(raw.series) ? (raw.series as RawRecord[]) : [];
  const series: SeriesMetadata[] = [];
  const unloadableSeries: SeriesMetadata[] = [];
  const missing = new Set<string>();
  for (const rawRecord of rawSeries) {
    const parsed = parseSeriesRecord(rawRecord);
    if (parsed.missingFields.length === 0) {
      series.push(parsed);
    } else {
      unloadableSeries.push(parsed);
      for (const field of parsed.missingFields) {
        missing.add(field);
      }
    }
  }
  return {
    studyInstanceUid: getString(raw, 'studyInstanceUid'),
    patientId: getString(raw, 'patientId'),
    series,
    unloadableSeries,
    missingFields: [...missing].sort(),
  };
}

/** 归档检索索引：按序列 UID 与实例 UID 建索引，供绑定链解析使用。 */
export interface ArchiveIndex {
  seriesByUid: Map<string, SeriesMetadata>;
  instanceBySop: Map<string, { seriesUid: string; instance: InstanceMetadata }>;
  unloadableCount: number;
  /** 不可调起序列的缺失字段名汇总（去重）。 */
  missingFields: string[];
}

/** 由解析结果建索引。 */
export function buildArchiveIndex(sample: ArchiveSample): ArchiveIndex {
  const seriesByUid = new Map<string, SeriesMetadata>();
  const instanceBySop = new Map<string, { seriesUid: string; instance: InstanceMetadata }>();
  for (const series of sample.series) {
    const uid = series.seriesInstanceUid as string;
    seriesByUid.set(uid, series);
    for (const instance of series.instances) {
      if (instance.sopInstanceUid) {
        instanceBySop.set(instance.sopInstanceUid, { seriesUid: uid, instance });
      }
    }
  }
  for (const series of sample.unloadableSeries) {
    for (const instance of series.instances) {
      if (instance.sopInstanceUid) {
        instanceBySop.set(instance.sopInstanceUid, { seriesUid: '', instance });
      }
    }
  }
  return {
    seriesByUid,
    instanceBySop,
    unloadableCount: sample.unloadableSeries.length,
    missingFields: sample.missingFields,
  };
}

/**
 * 归档序列清单的最小输入（与 `web/frame.ts` 的 `SeriesListItem` 同形）。
 */
export interface ArchiveSeriesInput {
  series_instance_uid: string;
  study_instance_uid: string;
  modality?: string;
  series_description?: string;
  frames: Array<{
    sop_instance_uid: string;
    instance_number: number | null;
    frame_number: number;
  }>;
}

/**
 * 由**已装载的归档序列清单**建索引。
 *
 * 为什么要有这条：跳转定位与绑定判定要回答「这个序列 UID 在归档里存不存在、
 * 它有几层、这一层的层号是多少」。样例索引只认样例文件里的序列——
 * 术者在界面上量的是**归档真取回来**的那条序列，判定却拿样例索引去核，
 * 结论必然是「不在归档里」。所以索引要跟着界面实际调起的那份归档走。
 */
export function buildArchiveIndexFromSeries(inputs: readonly ArchiveSeriesInput[]): ArchiveIndex {
  const seriesByUid = new Map<string, SeriesMetadata>();
  const instanceBySop = new Map<string, { seriesUid: string; instance: InstanceMetadata }>();
  for (const input of inputs) {
    const uid = input.series_instance_uid;
    if (!uid) continue;
    const instances: InstanceMetadata[] = input.frames.map((frame) => ({
      sopInstanceUid: frame.sop_instance_uid,
      seriesInstanceUid: uid,
      instanceNumber: frame.instance_number ?? undefined,
      frameNumber: frame.frame_number,
    }));
    seriesByUid.set(uid, {
      seriesInstanceUid: uid,
      studyInstanceUid: input.study_instance_uid,
      modality: input.modality,
      seriesDescription: input.series_description,
      missingFields: [],
      numberOfInstances: instances.length,
      instances,
    });
    for (const instance of instances) {
      if (instance.sopInstanceUid) {
        instanceBySop.set(instance.sopInstanceUid, { seriesUid: uid, instance });
      }
    }
  }
  return { seriesByUid, instanceBySop, unloadableCount: 0, missingFields: [] };
}
