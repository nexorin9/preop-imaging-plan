/**
 * 审计包（单台次的完整证据包）——T55 · M11-b。
 *
 * 内审调阅时问的是一句完整的话：
 * **「这一版方案是怎么来的？为什么是这个数？挂回台次挂上了没有？」**
 *
 * 现有产物答这句话要翻四个地方：方案条目在 `out/plan-entries.csv`，
 * 审计流水在 `reports/audit-trail.json`，写回回执在队列表里，
 * 归档元数据在 DICOMweb 清单里。内审老师不会去翻四个地方——
 * 所以本模块把它们**收成一个包**。
 *
 * 证据包里有四段：
 *
 * | 段 | 回答什么 | 内容 |
 * |---|---|---|
 * | `plan_entries` | 这一版方案**量了什么** | 参数 / 测值 / 单位 / 序列引用 / 证据粒度 / 依据指针 |
 * | `writeback_receipts` | **挂回台次挂上了没有** | 幂等键 / 回执码 / 响应码 / 分类 / 队列终态 |
 * | `audit_trail` | **谁在何时把它推到哪一步** | 审计流水（倒序，含序列引用与条款依据） |
 * | `metadata_snapshot` | **依据的那条序列当时长什么样** | 序列描述 / 影像数 / 实例号 / 层号 |
 *
 * 最后一段是本模块**新加**的：前三段都是「本系统里发生了什么」，
 * 只有第四段能把「依据」落到**影像那一层**——
 * 内审问「你说这条测值来自序列 1.2.840… 的第 12 层，那一层当时在归档里是什么」，
 * 答案就在这段快照里（序列描述、影像张数、实例号、层号）。
 *
 * 三条纪律：
 *
 * 1. **只追加，不改写**。证据包是一次性快照，取的是**当下**的库内容；
 *    之后库里怎么变，这份包不动——它是那时的样子。
 * 2. **默认脱敏**（R7）。包里带的是 UID 与测值；姓名、住院号这类
 *    患者可识别明细**默认不带**，要带必须显式勾选并留审计
 *    （授权台账 `store/exportConsents.ts`）。
 * 3. **缺什么写什么**。写回没发生过、归档不可达、元数据缺失——
 *    相应的那段是空数组并写明原因，**不静默省略整段**。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/services/MeasurementService`
 * 的 `EVENTS.MEASUREMENT_ADDED / UPDATED / REMOVED`）确立了「**事件流只追加、
 * 不改写**」的做法，但那只到**测量级**为止。本模块把同一做法抬到
 * 「方案 / 台次 / 写回 / 审计 / 元数据」这一层——院内排台业务要的是
 * 「谁在何时把这一版挂回台次的、依据哪条序列」，测量级事件回答不了
 * （见 spec.md §11「开源对照」）。
 */

import type { AuditRecord } from '../domain/audit.ts';
import { buildAuditTimeline } from '../domain/auditView.ts';
import type { AuditTimelineItem } from '../domain/auditView.ts';
import type { PlanEntry } from '../domain/types.ts';
import { granularityLabel } from '../measurements/granularity.ts';
import type { ArchiveIndex } from '../dicomweb/metadata.ts';

/** 写回回执（一行 = 一次投递的结果）。 */
export interface WritebackReceipt {
  /** 幂等键（= `plan/{case_id}/{plan_version}`）。 */
  idempotency_key: string;
  /** 方案版本号。 */
  plan_version: number;
  /** 回执码（排台侧给的凭据号）。 */
  receipt_code: string | null;
  /** HTTP 响应码。 */
  receipt_status: number | null;
  /** 回执分类（2xx / 4xx / 409 / 5xx / 网络中断 …）。 */
  receipt_class: string | null;
  /** 队列终态（pending / retrying / succeeded / dead …）。 */
  queue_state: string | null;
  /** 已发出的请求次数。 */
  attempt_count: number | null;
  /** 发生时刻。 */
  occurred_at: string;
  /** 一行中文说明。 */
  note: string;
}

/** 归档元数据快照（一条序列当时的样貌）。 */
export interface MetadataSnapshotSeries {
  series_instance_uid: string;
  study_instance_uid: string;
  /** 序列描述（归档侧原文，可能含生僻字）。 */
  series_description: string | null;
  /** 影像模态（CT / MR / DR …）。 */
  modality: string | null;
  /** 归档声明的影像张数。 */
  number_of_instances: number | null;
  /** 实际取到的实例数。 */
  loaded_instances: number;
  /** 关键字段缺失清单（空 = 该序列可调起）。 */
  missing_fields: string[];
  /** 本方案引用到的实例（层号 + 实例号）。 */
  referenced_instances: Array<{
    sop_instance_uid: string;
    instance_number: number | null;
    frame_number: number | null;
  }>;
}

/** 证据包里的一条方案条目。 */
export interface AuditPackageEntry {
  measurement_id: string;
  param_name: string;
  value: number | null;
  unit: string;
  tool_name: string;
  study_instance_uid: string;
  series_instance_uid: string;
  sop_instance_uid: string;
  frame_number: number | null;
  /** 证据粒度（机器值）。 */
  granularity: string;
  /** 证据粒度中文标签（与方案卡、CSV 逐字相同）。 */
  granularity_label: string;
  /** 修订号（同一测量改过几次）。 */
  revision: number;
  /** 降级或待补原因。 */
  note: string;
  /** 命中的依据指针（文件 + 文号 + 条款）。 */
  basis: Array<{ rule_id: string; verdict: string; pointer: string }>;
}

/** 证据包（单台次单版本）。 */
export interface AuditPackage {
  schema: 'preop-audit-package/v1';
  generated_at: string;
  case_id: string;
  plan_version: number;
  /** 幂等键。 */
  idempotency_key: string;
  /** 脱敏状态（默认脱敏 / 已显式勾选含明细）。 */
  deidentification: {
    mode: 'default' | 'explicit';
    included_identifiable_fields: string[];
    excluded_identifiable_fields: string[];
    audit_required: boolean;
    note: string;
  };
  /** 条目数统计（按证据粒度）。 */
  counts: {
    entries: number;
    instance: number;
    series: number;
    unbound: number;
    receipts: number;
    audit_records: number;
    snapshot_series: number;
  };
  /** 第一段：这一版方案量了什么。 */
  plan_entries: AuditPackageEntry[];
  /** 第二段：挂回台次挂上了没有。 */
  writeback_receipts: WritebackReceipt[];
  /** 第三段：谁在何时把它推到哪一步。 */
  audit_trail: AuditTimelineItem[];
  /** 第四段：依据的那条序列当时长什么样。 */
  metadata_snapshot: MetadataSnapshotSeries[];
  /** 每段的说明与缺口（缺什么写什么，不静默省略）。 */
  sections: Array<{ key: string; title: string; row_count: number; note: string }>;
}

/** 组装证据包的入参。 */
export interface BuildAuditPackageInput {
  case_id: string;
  plan_version: number;
  generated_at: string;
  /** 幂等键。 */
  idempotency_key: string;
  /** 这一版的方案条目。 */
  entries: readonly PlanEntry[];
  /** 写回回执。 */
  receipts: readonly WritebackReceipt[];
  /** 该台次的审计流水。 */
  audit_records: readonly AuditRecord[];
  /** 归档索引（用于取元数据快照）；缺省则该段为空。 */
  archive_index?: ArchiveIndex | null;
  /** 脱敏说明。 */
  deidentification: AuditPackage['deidentification'];
}

/**
 * 方案条目 → 证据包条目。
 *
 * 依据指针只取「规则号 + 判定结论 + 指针」三样：
 * 条款原文已经在 `basis_refs[].basis[].basis_text` 里，
 * 这里不必再抄一遍——包会大一半，而内审要的是**指路**不是全文。
 */
function toPackageEntry(entry: PlanEntry): AuditPackageEntry {
  return {
    measurement_id: entry.measurement_id,
    param_name: entry.param_name,
    value: entry.value ?? null,
    unit: entry.unit,
    tool_name: entry.tool_name,
    study_instance_uid: entry.study_instance_uid ?? '',
    series_instance_uid: entry.series_instance_uid ?? '',
    sop_instance_uid: entry.sop_instance_uid ?? '',
    frame_number: entry.frame_number ?? null,
    granularity: entry.granularity,
    granularity_label: granularityLabel(entry.granularity),
    revision: entry.revision,
    note: entry.note ?? '',
    basis: (entry.basis_refs ?? []).flatMap((ref) =>
      (ref.basis ?? []).map((pointer) => ({
        rule_id: ref.rule_id,
        verdict: ref.verdict,
        pointer: pointer.pointer,
      })),
    ),
  };
}

/**
 * 归档元数据快照。
 *
 * 只快照**本方案引用到**的序列——别的序列与这份方案无关，
 * 全量导进来只是把包撑大，不增加任何可核对性。
 *
 * 每条序列带两样东西：
 * - **序列本身的样貌**（描述 / 模态 / 张数 / 缺什么关键字段）；
 * - **本方案引用到的实例**（实例号 + 层号）——这就是「依据哪一条、哪一层」。
 */
export function buildMetadataSnapshot(
  entries: readonly PlanEntry[],
  archive: ArchiveIndex | null | undefined,
): MetadataSnapshotSeries[] {
  if (!archive) return [];

  // 按序列 UID 归拢本方案引用到的实例。
  const referenced = new Map<string, Map<string, { instance_number: number | null; frame_number: number | null }>>();
  for (const entry of entries) {
    const seriesUid = (entry.series_instance_uid ?? '').trim();
    const sopUid = (entry.sop_instance_uid ?? '').trim();
    if (seriesUid === '') continue;
    const bucket = referenced.get(seriesUid) ?? new Map();
    if (sopUid !== '' && !bucket.has(sopUid)) {
      const found = archive.instanceBySop.get(sopUid);
      bucket.set(sopUid, {
        instance_number: found?.instance.instanceNumber ?? null,
        frame_number: found?.instance.frameNumber ?? entry.frame_number ?? null,
      });
    }
    referenced.set(seriesUid, bucket);
  }

  const snapshots: MetadataSnapshotSeries[] = [];
  for (const [seriesUid, instances] of referenced) {
    const series = archive.seriesByUid.get(seriesUid);
    // 序列在归档清单里查不到：写清「查不到」，不静默跳过——
    // 「引用了一条归档里没有的序列」本身就是内审要看的事。
    if (!series) {
      snapshots.push({
        series_instance_uid: seriesUid,
        study_instance_uid: '',
        series_description: null,
        modality: null,
        number_of_instances: null,
        loaded_instances: 0,
        missing_fields: ['SeriesInstanceUID 在归档清单中查不到该序列'],
        referenced_instances: [...instances.entries()].map(([sop, info]) => ({
          sop_instance_uid: sop,
          instance_number: info.instance_number,
          frame_number: info.frame_number,
        })),
      });
      continue;
    }
    snapshots.push({
      series_instance_uid: seriesUid,
      study_instance_uid: series.studyInstanceUid ?? '',
      series_description: series.seriesDescription ?? null,
      modality: series.modality ?? null,
      number_of_instances: series.numberOfInstances ?? null,
      loaded_instances: series.instances.length,
      missing_fields: [...(series.missingFields ?? [])],
      referenced_instances: [...instances.entries()].map(([sop, info]) => ({
        sop_instance_uid: sop,
        instance_number: info.instance_number,
        frame_number: info.frame_number,
      })),
    });
  }
  return snapshots.sort((a, b) => a.series_instance_uid.localeCompare(b.series_instance_uid));
}

/**
 * 组装证据包。
 *
 * 四段各自计数、各自写明「这段有多少行、为什么是这个数」——
 * 内审翻到某一段是空的，看得出是**本来就没有**（这一版还没写回）
 * 还是**取不到**（归档不可达），而不是两样都变成一片空白。
 */
export function buildAuditPackage(input: BuildAuditPackageInput): AuditPackage {
  const entries = input.entries.map(toPackageEntry);
  const receipts = [...input.receipts];
  const auditTrail = buildAuditTimeline(input.audit_records);
  const snapshot = buildMetadataSnapshot(input.entries, input.archive_index ?? null);

  const counts = {
    entries: entries.length,
    instance: entries.filter((entry) => entry.granularity === 'instance').length,
    series: entries.filter((entry) => entry.granularity === 'series').length,
    unbound: entries.filter((entry) => entry.granularity === 'unbound').length,
    receipts: receipts.length,
    audit_records: auditTrail.length,
    snapshot_series: snapshot.length,
  };

  const sections = [
    {
      key: 'plan_entries',
      title: '这一版方案量了什么',
      row_count: counts.entries,
      note:
        counts.entries === 0
          ? '这一版没有方案条目：方案尚未提交或已被撤销，条目不物理删除（可回查）。'
          : `共 ${counts.entries} 条：实例级 ${counts.instance} 条 · 序列级 ${counts.series} 条 · 待补 ${counts.unbound} 条。`,
    },
    {
      key: 'writeback_receipts',
      title: '挂回台次挂上了没有',
      row_count: counts.receipts,
      note:
        counts.receipts === 0
          ? '没有写回回执：这一版还没写回，或写回从未发起（未发起与失败是两回事，看审计流水那一段）。'
          : `${counts.receipts} 次投递结果；幂等键相同即同一份方案，重投不产生第二份。`,
    },
    {
      key: 'audit_trail',
      title: '谁在何时把它推到哪一步',
      row_count: counts.audit_records,
      note:
        counts.audit_records === 0
          ? '没有审计留痕：该台次在本系统里还没有任何业务动作。'
          : `${counts.audit_records} 行审计（倒序，最近在前）；每行带触发人、状态变化、依据序列与依据条款。`,
    },
    {
      key: 'metadata_snapshot',
      title: '依据的那条序列当时长什么样',
      row_count: counts.snapshot_series,
      note:
        counts.snapshot_series === 0
          ? '没有元数据快照：本次没有可用的归档索引（归档不可达或方案没有序列引用）。'
          : `快照 ${counts.snapshot_series} 条序列，每条列出本方案引用到的实例与层号——「依据哪条序列哪一层」在这里落地。`,
    },
  ];

  return {
    schema: 'preop-audit-package/v1',
    generated_at: input.generated_at,
    case_id: input.case_id,
    plan_version: input.plan_version,
    idempotency_key: input.idempotency_key,
    deidentification: { ...input.deidentification },
    counts,
    plan_entries: entries,
    writeback_receipts: receipts,
    audit_trail: auditTrail,
    metadata_snapshot: snapshot,
    sections,
  };
}
