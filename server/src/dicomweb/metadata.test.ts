import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildArchiveIndex,
  decodeTextBytes,
  describeMissingFields,
  getNumberArray,
  getString,
  parseArchiveSample,
  parseInstanceRecords,
  parseSeriesRecord,
} from './metadata.ts';

const SERIES_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001';
const SOP_UID = '1.2.840.113619.2.55.3.604688435.782.1750010001.12';
const STUDY_UID = '1.2.840.113619.2.55.3.604688435.782.1750000001';

/** 同一份元数据的两种 JSON 形状：院内扁平导出 与 application/dicom+json 按标签形态。 */
const FLAT_SHAPE = {
  seriesInstanceUid: SERIES_UID,
  studyInstanceUid: STUDY_UID,
  patientId: 'P0001',
  modality: 'CT',
  seriesDescription: '左股骨颈 CT 定位',
  rows: 512,
  columns: 512,
  pixelSpacing: '0.5\\0.5',
  windowCenter: '40\\60',
  windowWidth: '400\\800',
  sliceThickness: '0.5',
  bitsAllocated: 16,
  instances: [
    { sopInstanceUid: SOP_UID, seriesInstanceUid: SERIES_UID, instanceNumber: 12 },
  ],
};

const TAG_SHAPE = {
  '0020000D': { vr: 'UI', Value: [STUDY_UID] },
  '0020000E': { vr: 'UI', Value: [SERIES_UID] },
  '00100020': { vr: 'LO', Value: ['P0001'] },
  '00080060': { vr: 'CS', Value: ['CT'] },
  '0008103E': { vr: 'LO', Value: ['左股骨颈 CT 定位'] },
  '00280010': { vr: 'US', Value: [512] },
  '00280011': { vr: 'US', Value: [512] },
  '00280030': { vr: 'DS', Value: ['0.5\\0.5'] },
  '00281050': { vr: 'DS', Value: ['40\\60'] },
  '00281051': { vr: 'DS', Value: ['400\\800'] },
  '00180050': { vr: 'DS', Value: ['0.5'] },
  '00280100': { vr: 'US', Value: [16] },
  instances: [
    {
      '00080018': { vr: 'UI', Value: [SOP_UID] },
      '0020000E': { vr: 'UI', Value: [SERIES_UID] },
      '00200013': { vr: 'IS', Value: [12] },
    },
  ],
};

// —— 用例一：两种形状各一条，解析结果逐字段相等 ——

test('形状一（院内扁平导出）解析出全部字段', () => {
  const flat = parseSeriesRecord(FLAT_SHAPE);
  assert.equal(flat.seriesInstanceUid, SERIES_UID);
  assert.equal(flat.studyInstanceUid, STUDY_UID);
  assert.equal(flat.patientId, 'P0001');
  assert.equal(flat.modality, 'CT');
  assert.equal(flat.seriesDescription, '左股骨颈 CT 定位');
  assert.equal(flat.rows, 512);
  assert.equal(flat.columns, 512);
  assert.equal(flat.sliceThickness, 0.5);
  assert.equal(flat.bitsAllocated, 16);
  assert.deepEqual(flat.missingFields, []);
});

test('形状二（application/dicom+json 按标签）解析出全部字段', () => {
  const tagged = parseSeriesRecord(TAG_SHAPE);
  assert.equal(tagged.seriesInstanceUid, SERIES_UID);
  assert.equal(tagged.studyInstanceUid, STUDY_UID);
  assert.equal(tagged.patientId, 'P0001');
  assert.equal(tagged.modality, 'CT');
  assert.equal(tagged.seriesDescription, '左股骨颈 CT 定位');
  assert.equal(tagged.rows, 512);
  assert.equal(tagged.columns, 512);
  assert.equal(tagged.sliceThickness, 0.5);
  assert.equal(tagged.bitsAllocated, 16);
  assert.deepEqual(tagged.missingFields, []);
});

test('同一份元数据在两种形状下解析结果逐字段相等', () => {
  assert.deepEqual(parseSeriesRecord(TAG_SHAPE), parseSeriesRecord(FLAT_SHAPE));
});

// —— 用例二：多值形态（反斜杠分隔 + 单值）——

test('pixelSpacing 与 windowCenter/windowWidth 的反斜杠多值解析为数组，单值形态同样接受', () => {
  const multi = parseSeriesRecord(FLAT_SHAPE);
  assert.deepEqual(multi.pixelSpacing, [0.5, 0.5]);
  assert.deepEqual(multi.windowCenter, [40, 60]);
  assert.deepEqual(multi.windowWidth, [400, 800]);

  const single = parseSeriesRecord({
    ...FLAT_SHAPE,
    pixelSpacing: '0.625',
    windowCenter: '40',
    windowWidth: '400',
  });
  assert.deepEqual(single.pixelSpacing, [0.625]);
  assert.deepEqual(single.windowCenter, [40]);
  assert.deepEqual(single.windowWidth, [400]);
});

test('多值字段在按标签形态下同样解出数组', () => {
  const tagged = parseSeriesRecord(TAG_SHAPE);
  assert.deepEqual(tagged.pixelSpacing, [0.5, 0.5]);
  assert.deepEqual(tagged.windowCenter, [40, 60]);
  assert.deepEqual(tagged.windowWidth, [400, 800]);
});

test('缺字段返回 undefined 而不是空串', () => {
  assert.equal(getString({ '0020000E': { vr: 'UI', Value: [] } }, 'seriesInstanceUid'), undefined);
  assert.equal(getString({ seriesDescription: '   ' }, 'seriesDescription'), undefined);
  assert.equal(getString({ '00281050': { vr: 'DS', Value: ['40'] } }, 'windowCenter'), '40');
  assert.equal(getNumberArray({ '00280030': { vr: 'DS', Value: [] } }, 'pixelSpacing'), undefined);
});

// —— 用例三：UID 缺失 → 标为不可调起并回报缺失字段名，不静默丢弃 ——

test('缺 SeriesInstanceUID 的序列归入不可调起清单并回报缺失字段名', () => {
  const sample = parseArchiveSample({
    series: [
      FLAT_SHAPE,
      {
        patientId: 'P0001',
        modality: 'CT',
        instances: [{ sopInstanceUid: '1.2.840.113619.2.55.3.604688435.782.1750010003.05', instanceNumber: 5 }],
      },
    ],
  });
  assert.equal(sample.series.length, 1);
  assert.equal(sample.unloadableSeries.length, 1);
  assert.deepEqual(sample.unloadableSeries[0]?.missingFields, ['seriesInstanceUid']);
  assert.deepEqual(sample.missingFields, ['seriesInstanceUid']);

  const index = buildArchiveIndex(sample);
  assert.equal(index.unloadableCount, 1);
  assert.deepEqual(index.missingFields, ['seriesInstanceUid']);
  assert.equal(index.instanceBySop.get('1.2.840.113619.2.55.3.604688435.782.1750010003.05')?.seriesUid, '');
});

test('缺 SOPInstanceUID 的序列同样标为不可调起，并回报缺 sopInstanceUid', () => {
  const sample = parseArchiveSample({
    series: [
      {
        seriesInstanceUid: SERIES_UID,
        patientId: 'P0001',
        modality: 'CT',
        instances: [{ instanceNumber: 7 }],
      },
    ],
  });
  assert.equal(sample.series.length, 0);
  assert.equal(sample.unloadableSeries.length, 1);
  assert.deepEqual(sample.unloadableSeries[0]?.missingFields, ['sopInstanceUid']);
  assert.deepEqual(sample.missingFields, ['sopInstanceUid']);
});

test('实例级解析同样回报缺失字段名', () => {
  const outcomes = parseInstanceRecords([
    { sopInstanceUid: SOP_UID, seriesInstanceUid: SERIES_UID, instanceNumber: 1 },
    { seriesInstanceUid: SERIES_UID, instanceNumber: 2 },
  ]);
  assert.deepEqual(outcomes[0]?.missingFields, []);
  assert.deepEqual(outcomes[1]?.missingFields, ['sopInstanceUid']);
});

test('缺失字段名可转成面向用户的一句缺什么', () => {
  assert.equal(describeMissingFields([]), '');
  assert.equal(describeMissingFields(['seriesInstanceUid']), 'SeriesInstanceUID');
  assert.equal(
    describeMissingFields(['seriesInstanceUid', 'sopInstanceUid']),
    'SeriesInstanceUID / SOPInstanceUID',
  );
});

// —— 用例四：生僻字与编码 ——

test('GB18030 投递的序列描述按字节解码，不乱码', () => {
  const decoded = decodeTextBytes('1/O5ybnHvrG5x9XboaS5x9bKxsa7taOo9773xLnYvdqjqQ==', 'gb18030');
  assert.equal(decoded.ok, true);
  assert.equal(decoded.text, '左股骨颈骨折·骨质破坏（骶髂关节）');
});

test('GB18030 生僻字（扩展区汉字与生僻符号）解码后不乱码', () => {
  const decoded = decodeTextBytes('1/O5ybnHvrG5x9XboaSVNds1/ZOjqPe+98S52L3ao6k=', 'GB18030');
  assert.equal(decoded.ok, true);
  assert.equal(decoded.text, '左股骨颈骨折·𡈽龘（骶髂关节）');
  assert.ok(decoded.text.includes('𡈽'));
  assert.ok(decoded.text.includes('龘'));
  assert.ok(!decoded.text.includes('�'));
});

test('声明成 GB 系但实际是 UTF-8 字节时按 UTF-8 解码，不产生乱码', () => {
  const utf8Bytes = Buffer.from('左股骨颈骨折', 'utf8').toString('base64');
  const decoded = decodeTextBytes(utf8Bytes, 'gb18030');
  assert.equal(decoded.ok, true);
  assert.equal(decoded.text, '左股骨颈骨折');
  assert.equal(decoded.encoding, 'utf-8');
});

test('解码失败保留原字节的十六进制前缀供排查，不写入乱码', () => {
  const decoded = decodeTextBytes('//79gA==', 'gb18030');
  assert.equal(decoded.ok, false);
  assert.equal(decoded.text, '');
  assert.equal(decoded.hexPrefix, 'fffefd80');
});

test('序列描述解码失败时保留十六进制前缀，描述留空而不是塞乱码', () => {
  const series = parseSeriesRecord({
    seriesInstanceUid: SERIES_UID,
    patientId: 'P0001',
    seriesDescriptionRawBase64: '//79gA==',
    seriesDescriptionEncoding: 'GB18030',
    instances: [{ sopInstanceUid: SOP_UID, instanceNumber: 1 }],
  });
  assert.equal(series.seriesDescription, undefined);
  assert.equal(series.seriesDescriptionHexPrefix, 'fffefd80');
  assert.deepEqual(series.missingFields, []);
});

test('序列描述以 GB18030 字节投递时，解码结果并入序列元数据', () => {
  const series = parseSeriesRecord({
    seriesInstanceUid: SERIES_UID,
    patientId: 'P0001',
    seriesDescriptionRawBase64: '1/O5ybnHvrG5x9XboaSVNds1/ZOjqPe+98S52L3ao6k=',
    seriesDescriptionEncoding: 'GB18030',
    instances: [{ sopInstanceUid: SOP_UID, instanceNumber: 1 }],
  });
  assert.equal(series.seriesDescription, '左股骨颈骨折·𡈽龘（骶髂关节）');
  assert.equal(series.seriesDescriptionEncoding, 'gb18030');
  assert.equal(series.seriesDescriptionHexPrefix, undefined);
});
