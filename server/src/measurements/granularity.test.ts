/**
 * 证据粒度判定的单测。
 *
 * 覆盖任务要求的判据：实例级一条、序列级一条（缺层号）、序列级一条（只绑定序列）、
 * 待补一条；外加三条与主路径同源的边界：空值容错、revision 演进、证据引用文案。
 *
 * 断言口径：
 * - 粒度**不缓存**：每版按当时的字段重新判定，历史版本不被当前版带偏；
 * - 降级必须写清缺什么，不给笼统的「精度不足」；
 * - 面向用户的中文标签只有一份（唯一真源），四处显示共用。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { MeasurementRecord } from '../domain/types.ts';
import {
  GRANULARITY_LABELS,
  GRANULARITY_TONES,
  buildEvidenceRef,
  determineEvidenceGranularity,
  granularityLabel,
  granularityTimeline,
  granularityTone,
} from './granularity.ts';

const SERIES = '1.2.840.113619.2.55.3.604688435.782.1750010001';
const SOP = '1.2.840.113619.2.55.3.604688435.782.1750010001.12';

test('实例级：带层号的测量判为实例级，不降级', () => {
  const evidence = determineEvidenceGranularity({
    frame_number: 12,
    reference_series_uid: SERIES,
    sop_instance_uid: SOP,
  });

  assert.equal(evidence.granularity, 'instance');
  assert.equal(evidence.label, '实例级');
  assert.equal(evidence.tone, 'ok');
  assert.equal(evidence.degraded, false);
  assert.equal(evidence.degrade_note, '');
  assert.match(evidence.reason, /第 12 层/);
});

test('序列级：缺层号时降级并写明层号待补', () => {
  const evidence = determineEvidenceGranularity({
    frame_number: undefined,
    reference_series_uid: SERIES,
    sop_instance_uid: SOP,
  });

  assert.equal(evidence.granularity, 'series');
  assert.equal(evidence.label, '序列级');
  assert.equal(evidence.tone, 'warn');
  assert.equal(evidence.degraded, true);
  assert.match(evidence.degrade_note, /缺层号/);
  assert.match(evidence.degrade_note, /层号待补/);
});

test('序列级：只绑定到序列时也判序列级', () => {
  const evidence = determineEvidenceGranularity({
    reference_series_uid: SERIES,
    sop_instance_uid: '',
  });

  assert.equal(evidence.granularity, 'series');
  assert.equal(evidence.degraded, true);
  assert.match(evidence.degrade_note, /仅绑定到序列/);
});

test('待补：既无序列也无实例时判待补并给 R1 依据', () => {
  const evidence = determineEvidenceGranularity({});

  assert.equal(evidence.granularity, 'unbound');
  assert.equal(evidence.label, '待补');
  assert.equal(evidence.tone, 'error');
  assert.equal(evidence.degraded, true);
  assert.match(evidence.reason, /R1/);
});

test('空值容错：null 层号与空白 UID 按「缺」处理，不误判实例级', () => {
  const nullFrame = determineEvidenceGranularity({
    frame_number: null,
    reference_series_uid: SERIES,
    sop_instance_uid: SOP,
  });
  assert.equal(nullFrame.granularity, 'series');

  const blankUid = determineEvidenceGranularity({
    frame_number: 12,
    reference_series_uid: '   ',
    sop_instance_uid: '  ',
  });
  assert.equal(blankUid.granularity, 'unbound');
});

test('revision 演进：补上层号后当前版升到实例级，历史版本仍按当时粒度', () => {
  const rev1 = {
    revision: 1,
    payload: {
      measurement_id: 'M001',
      tool_name: 'length',
      points: [],
      unit: 'mm',
      reference_series_uid: SERIES,
      sop_instance_uid: SOP,
      created_by: 'D0017',
      created_at: '2026-11-24T09:12:00+08:00',
      revision: 1,
    } as MeasurementRecord,
  };
  const rev2 = {
    revision: 2,
    payload: { ...rev1.payload, frame_number: 12, revision: 2 } as MeasurementRecord,
  };

  const timeline = granularityTimeline([rev1, rev2]);

  assert.equal(timeline.length, 2);
  assert.equal(timeline[0]?.granularity, 'series');
  assert.equal(timeline[0]?.degraded, true);
  assert.equal(timeline[1]?.granularity, 'instance');
  assert.equal(timeline[1]?.degraded, false);
  assert.match(timeline[1]?.reason ?? '', /第 12 层/);
});

test('证据引用：实例级写「序列 · 层 N」，序列级明写序列级', () => {
  const instanceRef = buildEvidenceRef({
    frame_number: 12,
    reference_series_uid: SERIES,
    sop_instance_uid: SOP,
  });
  assert.equal(instanceRef.granularity, 'instance');
  assert.match(instanceRef.text, /· 层 12/);

  const seriesRef = buildEvidenceRef({
    reference_series_uid: SERIES,
    sop_instance_uid: SOP,
  });
  assert.equal(seriesRef.granularity, 'series');
  assert.match(seriesRef.text, /序列级/);
});

test('中文标签与色调只有一份：四处显示共用同一份定义', () => {
  assert.equal(GRANULARITY_LABELS.instance, '实例级');
  assert.equal(GRANULARITY_LABELS.series, '序列级');
  assert.equal(GRANULARITY_LABELS.unbound, '待补');
  assert.equal(granularityLabel('instance'), GRANULARITY_LABELS.instance);
  assert.equal(granularityLabel('series'), GRANULARITY_LABELS.series);
  assert.equal(granularityLabel('unbound'), GRANULARITY_LABELS.unbound);
  assert.equal(granularityTone('instance'), GRANULARITY_TONES.instance);
  assert.equal(granularityTone('series'), GRANULARITY_TONES.series);
  assert.equal(granularityTone('unbound'), GRANULARITY_TONES.unbound);
});
