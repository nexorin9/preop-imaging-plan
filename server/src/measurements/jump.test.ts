/**
 * 测量跳转定位的单测。
 *
 * 覆盖任务要求的五条：实例级一条、序列级一条、跳转一条、跨模板序列一条、层号越界一条；
 * 外加两条失败路径：序列不在归档清单、声明切片数与实取数不符。
 *
 * 断言口径：
 * - 跳得动就给视口，跳不动必须写清**为什么跳不动**（不留空白视口）；
 * - 层号超出序列声明的切片范围 → 判**归档未就绪**，不按该序列做测量；
 * - 缺层号 → 明说定位精度降为序列级，不假装更精确。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { buildArchiveIndex, parseArchiveSample } from '../dicomweb/metadata.ts';
import type { ArchiveIndex, RawRecord, SeriesMetadata } from '../dicomweb/metadata.ts';
import { resolveTemplate } from '../hanging/protocol.ts';
import type { Protocol } from '../hanging/protocol.ts';
import type { MeasurementRecord } from '../domain/types.ts';
import {
  checkFrameAgainstSliceRange,
  checkSeriesSliceCount,
  resolveSeriesSliceRange,
  resolveViewportForSeries,
  resolveJumpTarget,
} from './jump.ts';

const SERIES_LOCAL = '1.2.840.113619.2.55.3.604688435.782.1750010001';
const SOP_LOCAL = '1.2.840.113619.2.55.3.604688435.782.1750010001.12';
const SERIES_REBUILD = '1.2.840.113619.2.55.3.604688435.782.1750010002';
const SOP_REBUILD = '1.2.840.113619.2.55.3.604688435.782.1750010002.18';

/** 归档清单（脱敏样例，与竖切链路同源）。 */
function loadArchive(): ArchiveIndex {
  const raw = JSON.parse(
    readFileSync(new URL('../../../tests/samples/dicom-series-sample.json', import.meta.url), 'utf8'),
  ) as RawRecord;
  return buildArchiveIndex(parseArchiveSample(raw));
}

/** 股骨颈入路模板（部位 + 级别 + 科室都命中）。 */
function loadProtocol(): Protocol {
  const resolution = resolveTemplate('FEMUR_NECK', '3', { deptCode: 'ORTHO' });
  assert.equal(resolution.matched, true);
  return resolution.protocol;
}

function measurement(overrides: Partial<MeasurementRecord> = {}): MeasurementRecord {
  return {
    measurement_id: 'M001',
    tool_name: 'length',
    points: [
      { x: 120.5, y: 240.25 },
      { x: 208.5, y: 240.25 },
    ],
    unit: 'mm',
    study_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750000001',
    reference_series_uid: SERIES_REBUILD,
    sop_instance_uid: SOP_REBUILD,
    frame_number: 18,
    created_by: 'D0017',
    created_at: '2026-11-24T09:12:00+08:00',
    revision: 1,
    ...overrides,
  };
}

test('跳转：实例级测量定位到序列与层号，并给出视口', () => {
  const archive = loadArchive();
  const protocol = loadProtocol();

  const jump = resolveJumpTarget({
    measurement: measurement(),
    archive,
    protocol,
  });

  assert.equal(jump.granularity, 'instance');
  assert.equal(jump.granularity_label, '实例级');
  assert.equal(jump.series_instance_uid, SERIES_REBUILD);
  assert.equal(jump.sop_instance_uid, SOP_REBUILD);
  assert.equal(jump.frame_number, 18);
  assert.equal(jump.study_instance_uid, '1.2.840.113619.2.55.3.604688435.782.1750000001');
  assert.equal(jump.archive_ready, true);
  assert.equal(jump.displayed, true);
  assert.ok(jump.viewport, '应当命中一个视口');
  assert.equal(jump.viewport?.role, 'key_slice');
  assert.match(jump.note, /第 18 层/);
});

test('序列级：缺层号时只能定位到序列，明说精度降级', () => {
  const archive = loadArchive();
  const protocol = loadProtocol();

  const jump = resolveJumpTarget({
    measurement: measurement({ frame_number: undefined }),
    archive,
    protocol,
  });

  assert.equal(jump.granularity, 'series');
  assert.equal(jump.granularity_label, '序列级');
  assert.equal(jump.frame_number, null);
  assert.match(jump.note, /只能定位到序列/);
  assert.match(jump.note, /降为序列级/);
  assert.equal(jump.archive_ready, true);
});

test('跨模板序列：目标序列不在当前模板视口内，给明确说明而不是空白视口', () => {
  const archive = loadArchive();
  const protocol = loadProtocol();

  // 「左股骨颈 CT 定位」这条序列不在股骨颈入路模板的任何视口里
  // （模板要正位 / 侧位 / 关键切面，而该序列描述三者都不命中）。
  const jump = resolveJumpTarget({
    measurement: measurement({
      reference_series_uid: SERIES_LOCAL,
      sop_instance_uid: SOP_LOCAL,
      frame_number: 12,
    }),
    archive,
    protocol,
  });

  assert.equal(jump.displayed, false);
  assert.equal(jump.viewport, null);
  assert.ok(
    jump.issues.some((issue) => issue.code === 'SERIES_NOT_IN_TEMPLATE'),
    '应当报出「序列不在当前模板中」',
  );
  const notice = jump.issues.find((issue) => issue.code === 'SERIES_NOT_IN_TEMPLATE');
  assert.match(notice?.message ?? '', /未在当前模板中显示/);
  assert.ok(jump.suggested_action.length > 0, '应当给出建议动作');
});

test('层号越界：层号超出序列声明的切片范围时判归档未就绪', () => {
  const archive = loadArchive();
  const protocol = loadProtocol();

  const jump = resolveJumpTarget({
    measurement: measurement({ frame_number: 99 }),
    archive,
    protocol,
  });

  assert.equal(jump.archive_ready, false);
  assert.ok(
    jump.issues.some((issue) => issue.code === 'FRAME_OUT_OF_RANGE'),
    '应当报出层号越界',
  );
  const issue = jump.issues.find((item) => item.code === 'FRAME_OUT_OF_RANGE');
  assert.match(issue?.message ?? '', /归档未就绪/);
  assert.match(jump.note, /归档未就绪/);
});

test('切片数不符：序列声明 3 片而实取 2 片时判归档未就绪', () => {
  const series: SeriesMetadata = {
    seriesInstanceUid: '9.9.9',
    studyInstanceUid: '9.9',
    modality: 'CT',
    seriesDescription: '测试序列',
    numberOfInstances: 3,
    instances: [
      { sopInstanceUid: '9.9.9.1', instanceNumber: 1 },
      { sopInstanceUid: '9.9.9.2', instanceNumber: 2 },
    ],
    missingFields: [],
  };
  const range = resolveSeriesSliceRange(series);
  assert.ok(range);
  assert.equal(range.declared_count, 3);
  assert.equal(range.retrieved_count, 2);

  const countCheck = checkSeriesSliceCount(range);
  assert.equal(countCheck.ok, false);
  assert.equal(countCheck.code, 'SERIES_SLICE_COUNT_MISMATCH');

  const frameCheck = checkFrameAgainstSliceRange(3, range);
  assert.equal(frameCheck.ok, false);
  assert.equal(frameCheck.code, 'FRAME_OUT_OF_RANGE');
  assert.match(frameCheck.message, /归档未就绪/);
});

test('序列不在归档清单：报错而不是空白视口', () => {
  const archive = loadArchive();
  const protocol = loadProtocol();

  const jump = resolveJumpTarget({
    measurement: measurement({
      reference_series_uid: '1.2.3.4.5',
      sop_instance_uid: '1.2.3.4.5.9',
    }),
    archive,
    protocol,
  });

  assert.equal(jump.archive_ready, false);
  assert.ok(jump.issues.some((issue) => issue.code === 'SERIES_NOT_IN_ARCHIVE'));
  assert.equal(jump.viewport, null);
});

test('视口匹配：未绑定步骤时全模板可见，指定步骤时只在该步骤可见视口里找', () => {
  const archive = loadArchive();
  const protocol = loadProtocol();
  const series = archive.seriesByUid.get(SERIES_REBUILD);
  assert.ok(series);

  const all = resolveViewportForSeries(protocol, series);
  assert.ok(all.viewport);
  assert.equal(all.viewport?.role, 'key_slice');

  // 「量测」步只看定位排版的正位 / 侧位视口，重建序列不在其中。
  const measureStep = resolveViewportForSeries(protocol, series, { stepId: 'measure' });
  assert.equal(measureStep.viewport, null);
  assert.match(measureStep.reason, /未在当前模板中显示/);
});
