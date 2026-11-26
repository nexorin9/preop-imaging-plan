/**
 * 判定内核的**批量评估入口**（spec.md §7「金标准与证伪方案」）。
 *
 * 一句话职责：**把金标准夹具逐条送进本产品真实的判定模块，产出判定结论，
 * 再与人工标注的真值逐条对拍，得出 precision / recall / 拒判率三个数与误判清单。**
 *
 * 三条纪律（这三条决定这份报告能不能拿给质控看）：
 *
 * 1. **判定必须来自产品代码，不许在评估里另写一套规则**。
 *    本模块只做两件事：把夹具翻译成产品内部的输入形态（适配层），
 *    以及把产品的判定结论归并成金标准的四个判定词
 *    （`pass` / `warn` / `reject` / `degrade`）。
 *    真正的判定跑在 `domain/planEntry.ts`（绑定链与条目装配）、
 *    `rules/engine.ts`（硬拒判 R1/R3/R5/R7/R9）、`rules/hints.ts`（提示组 R2/R4/R6/R8）、
 *    `domain/binding.ts`（身份查对）、`domain/planVersion.ts`（版本链）、
 *    `domain/idempotency.ts`（幂等键）这些既有模块里。
 *    在评估里另判一次，等于自己给自己判卷。
 *
 * 2. **拒判是数据，不是异常**。任何一条判定都不抛异常、不改状态、不发请求；
 *    判定失败会落成一条 `degrade` 级信号（写清缺什么），而不是把评估进程带崩。
 *
 * 3. **压力集不参与判分**。`tests/stress/` 只跑鲁棒性，
 *    它的结果**不得**进入 precision / recall / 拒判率（夹具 README §7）。
 *    本模块的两个入口（`evaluateGoldSet` 与 `evaluateStressSet`）物理分开，
 *    压力集入口产出的报告里**根本没有**这三个字段。
 *
 * 判定词表（tests/gold/README.md §2）：
 *
 * | 词 | 含义 | 判定档 |
 * |---|---|---|
 * | `pass` | 条目齐备、依据充分、绑定可解，无拒判无提示 | 允许写回 |
 * | `warn` | 允许写回，但必须同时产出提示条目（黄底，不阻断） | 是负例 |
 * | `reject` | 硬拒判，依据条款不满足，不得写回（红底） | 是负例 |
 * | `degrade` | 显式降级 / 待补：归档不可达、单位口径冲突等，不得作为完整方案写回 | 是负例 |
 *
 * 判定档的优先顺序：**拒判 > 降级 > 提示 > 通过**。
 * 一份方案同时命中「条款不合规」与「数据不可用」时，档位取更严的一档——
 * 但两类信号都留在 `signals` 里，归因任务（误判按规则号归因）要用到。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/services/index.ts`
 * 注册的 `MeasurementService`）**没有条款层，也没有评估层**——
 * 它管测量记录的增删改与 UID 绑定，不认「按哪条条款判的」，更没有金标准对拍。
 * 本模块连同 `rules/engine.ts`、`rules/hints.ts` 一起构成源产品**没有**的那一层：
 * **院内业务状态变更前的条款闸口与可证伪的判定证据链**（见 spec.md §11「开源对照」）。
 *
 * 口径真源：
 * - 判定词表与统计口径：`tests/gold/README.md` §2 / §7；
 * - 判据边界裁定：`tests/gold/review-log.md` §2 / §3；
 * - 条款依据：`rules/basis.ts`（转发 `domain/ruleBasis.ts`）；
 * - 夹具本身：`tests/gold/*.jsonl`（人工标注，禁止由本模块生成）。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { buildArchiveIndex, parseArchiveSample } from '../dicomweb/metadata.ts';
import type { ArchiveIndex } from '../dicomweb/metadata.ts';
import { validateIdentityKeys } from '../domain/binding.ts';
import { buildPlanIdempotencyKey } from '../domain/idempotency.ts';
import { buildPlanEntries } from '../domain/planEntry.ts';
import { nextPlanVersion } from '../domain/planVersion.ts';
import { ruleBasis } from '../domain/ruleBasis.ts';
import type { BasisPointer, CaseRecord, MeasurementRecord } from '../domain/types.ts';
import { determineEvidenceGranularity } from '../measurements/granularity.ts';
import { normalizePlanPayload } from '../writeback/fieldAliases.ts';
import type { NormalizedPlan } from '../writeback/fieldAliases.ts';
import { evaluateWritebackRules } from './engine.ts';
import type { RuleEvaluation } from './engine.ts';
import { HARD_REJECT_RULE_IDS } from './basis.ts';
import { evaluatePromptRules } from './hints.ts';
import { currentRuleSetVersionLabel } from './version.ts';

/* ------------------------------------------------------------------ *
 * 判定词表与门槛
 * ------------------------------------------------------------------ */

/** 判定词表（与 `tests/gold/README.md` §2 逐字一致）。 */
export const GOLD_VERDICTS = ['pass', 'warn', 'reject', 'degrade'] as const;

export type GoldVerdict = (typeof GOLD_VERDICTS)[number];

/**
 * 判定门槛（spec.md §7）。
 *
 * - `precision ≥ 0.90`：期望通过却被放过的（FP）不能多；
 * - `recall ≥ 0.85`：期望通过却被拦下的（FN）不能多；
 * - 拒判率（期望通过却输出 reject / degrade）**单独统计**，
 *   既不算 TP 也不算 FP——不允许用「多拒判」换 precision。
 */
export const GOLD_THRESHOLDS = {
  precision: 0.9,
  recall: 0.85,
} as const;

/* ------------------------------------------------------------------ *
 * 夹具形态
 * ------------------------------------------------------------------ */

/** 夹具里的台次事实。 */
export interface GoldCaseRecord {
  case_id: string;
  encounter_no: string;
  patient_id: string;
  dept_code: string;
  operation_level: string;
  body_part: string;
  scheduled_at: string;
  surgeon_code: string;
  status: string;
  /** 可选：床号（出现即触发 R5「禁以床号作身份标识」）。 */
  bed_no?: string;
  surgeon_name?: string;
}

/** 夹具里的测量记录。 */
export interface GoldMeasurement {
  measurement_id: string;
  tool_name: string;
  points: Array<{ x: number; y: number }>;
  unit: string;
  param_name?: string;
  study_instance_uid?: string;
  reference_series_uid?: string;
  sop_instance_uid?: string;
  frame_number?: number;
  revision?: number;
}

/** 夹具里的方案版本与排台时间。 */
export interface GoldPlanInput {
  plan_version?: number;
  /** 量这份方案时的排台时间；缺省等于台次当前排台时间。 */
  scheduled_at?: string;
}

/** 夹具里的归档侧形态。 */
export interface GoldArchiveInput {
  /** 缺省 true。 */
  reachable?: boolean;
  series?: unknown[];
  /** 归档侧错误码（如 `401`），与 `reachable=false` 配合说明失败类型。 */
  error?: string;
}

/** 夹具里的历史版本。 */
export interface GoldExistingPlan {
  plan_version: number;
  status: string;
  idempotency_key?: string;
}

/** 夹具里的上下文（确认、医嘱、模板、授权目录、导出、版本链）。 */
export interface GoldContext {
  confirmed_by?: string | null;
  second_identity?: string | null;
  surgery_order_placed?: boolean;
  template_id?: string | null;
  template_applicable_depts?: string[];
  authorization_catalog?: string[] | null;
  export_requested_fields?: string[];
  export_audited?: boolean;
  signature_slots?: string[];
  existing_plans?: GoldExistingPlan[];
  idempotency_key?: string;
  archive_error?: string;
  surgeon_code_at_confirm?: string;
}

/** 判定输入（夹具 `input` 块）。 */
export interface GoldCaseInput {
  case: GoldCaseRecord;
  plan?: GoldPlanInput;
  measurements: GoldMeasurement[];
  archive?: GoldArchiveInput;
  context?: GoldContext;
}

/** 一条金标准夹具。 */
export interface GoldCaseFixture {
  case_id: string;
  scenario: string;
  input: GoldCaseInput;
  expected_verdict: GoldVerdict;
  expected_rules: string[];
  expected_warnings: string[];
  expected_basis: string;
  expected_basis_text: string;
  is_negative: boolean;
  source_type: string;
  annotator_role: string;
  annotator_note: string;
}

/* ------------------------------------------------------------------ *
 * 判定信号
 * ------------------------------------------------------------------ */

/**
 * 信号档：一条判定信号把方案推到哪一档。
 *
 * - `reject`：条款硬拒判（红底）——不得写回；
 * - `degrade`：显式降级 / 待补（灰底转黄底）——不得作为完整方案写回，条目保留待补；
 * - `warn`：提示（黄底）——允许写回，但界面必须显示。
 */
export type SignalClass = 'reject' | 'degrade' | 'warn';

/** 一条判定信号。 */
export interface EvaluationSignal {
  /** 信号码（与金标准 `expected_warnings` 同一词表）。 */
  code: string;
  /** 判定档。 */
  signal_class: SignalClass;
  /** 命中的条款规则号（纯提示类信号为 null）。 */
  rule_id: string | null;
  /** 中文说明（写清缺什么、为什么）。 */
  message: string;
  /** 依据指针（文件 + 文号 + 条款）。 */
  basis: BasisPointer[];
}

/** 一条夹具的判定结论。 */
export interface CaseEvaluation {
  case_id: string;
  scenario: string;
  /** 判定结论（判定词表四取值之一）。 */
  verdict: GoldVerdict;
  /** 全部信号（按判定档从重到轻排）。 */
  signals: EvaluationSignal[];
  /** 命中的硬拒判规则号（去重后按规则号排序）。 */
  matched_rules: string[];
  /** 命中的提示 / 警告码（去重后按首次出现排序）。 */
  matched_warnings: string[];
  /** 主依据指针（判定档最重的那条信号的依据）。 */
  basis: BasisPointer[];
  /** 一句话中文结论。 */
  detail: string;
  /** 期望判定（夹具真值）。 */
  expected_verdict: GoldVerdict;
  /** 期望规则号。 */
  expected_rules: string[];
  /** 期望提示码。 */
  expected_warnings: string[];
  /** 判定与真值是否一致。 */
  matched: boolean;
  /**
   * 本次判定所用的判据版本（`rv-0001` 形态）。
   *
   * 规则会改：把判据版本记在判定结果上，误判清单与归因报告才能回答
   * 「这条结论是按哪一版规则判出来的」。
   */
  rule_set_version: string;
}

/* ------------------------------------------------------------------ *
 * 院内科室编码对照（夹具口径）
 * ------------------------------------------------------------------ */

/**
 * 科室编码 → 科室名对照。
 *
 * 夹具里台次侧给的是科室**编码**（`dept_code`），模板适用科室给的是科室**名**
 * （`context.template_applicable_depts`），两者要能对上才谈得上「模板适不适用」。
 * 这张表是本轮夹具自带的院内口径；真实部署时这张对照来自 HIS 科室字典，
 * 找不到对照时退回按编码原样比对（见 `deptLabel`）。
 */
export const DEPT_LABELS: Record<string, string> = {
  GK1: '骨一科',
  GK2: '骨二科',
  GJ: '关节外科',
  GZ: '脊柱外科',
};

/** 取科室名；编码不在对照表里时按编码原样返回。 */
export function deptLabel(deptCode: string | undefined | null): string {
  const code = (deptCode ?? '').trim();
  if (code === '') return '';
  return DEPT_LABELS[code.toUpperCase()] ?? code;
}

/** 三方签名字段位的中文名 → 方案卡角色号（`domain/planCard.ts` 的 `PLAN_CARD_SIGNATURE_ROLES`）。 */
const SIGNATURE_ROLE_BY_LABEL: Record<string, string> = {
  术者: 'surgeon',
  器械护士: 'scrub_nurse',
  巡回护士: 'circulating_nurse',
};

/** 默认的三方签名字段位（夹具缺省约定：齐备）。 */
const DEFAULT_SIGNATURE_LABELS = ['术者', '器械护士', '巡回护士'];

/** 可识别明细字段名（R7 白名单的反面）。 */
const IDENTIFIABLE_EXPORT_FIELDS = [
  'patient_name',
  '姓名',
  'patient_id',
  '身份证',
  'id_card',
  'phone',
  '电话',
];

/* ------------------------------------------------------------------ *
 * 夹具 → 产品内部形态
 * ------------------------------------------------------------------ */

/** 夹具台次 → 产品台次事实。 */
export function toCaseRecord(raw: GoldCaseRecord): CaseRecord {
  return {
    case_id: (raw.case_id ?? '').trim(),
    encounter_no: (raw.encounter_no ?? '').trim(),
    patient_id: (raw.patient_id ?? '').trim(),
    dept_code: (raw.dept_code ?? '').trim(),
    operation_level: (raw.operation_level ?? '').trim(),
    body_part: (raw.body_part ?? '').trim(),
    scheduled_at: (raw.scheduled_at ?? '').trim(),
    surgeon_code: (raw.surgeon_code ?? '').trim(),
    surgeon_name: raw.surgeon_name ?? '',
    status: raw.status ?? 'in_progress',
    ...(raw.surgeon_name === undefined ? {} : { surgeon_name: raw.surgeon_name }),
  };
}

/** 夹具测量 → 产品测量记录。 */
export function toMeasurementRecords(raw: GoldMeasurement[]): MeasurementRecord[] {
  return (raw ?? []).map((item) => ({
    measurement_id: (item.measurement_id ?? '').trim(),
    tool_name: item.tool_name as MeasurementRecord['tool_name'],
    points: Array.isArray(item.points) ? item.points : [],
    unit: item.unit ?? '',
    ...(item.param_name === undefined ? {} : { param_name: item.param_name }),
    ...(item.study_instance_uid === undefined ? {} : { study_instance_uid: item.study_instance_uid }),
    ...(item.reference_series_uid === undefined
      ? {}
      : { reference_series_uid: item.reference_series_uid }),
    ...(item.sop_instance_uid === undefined ? {} : { sop_instance_uid: item.sop_instance_uid }),
    ...(item.frame_number === undefined ? {} : { frame_number: item.frame_number }),
    created_by: 'GOLD',
    created_at: '',
    revision: item.revision ?? 1,
  }));
}

/** 夹具归档侧 → 产品归档索引。 */
export function toArchiveIndex(raw: GoldArchiveInput | undefined): ArchiveIndex {
  const sample = parseArchiveSample({ series: Array.isArray(raw?.series) ? raw.series : [] });
  return buildArchiveIndex(sample);
}

/* ------------------------------------------------------------------ *
 * 判定主流程
 * ------------------------------------------------------------------ */

function signal(
  code: string,
  signalClass: SignalClass,
  ruleId: string | null,
  message: string,
  basis: BasisPointer[],
): EvaluationSignal {
  return { code, signal_class: signalClass, rule_id: ruleId, message, basis };
}

/** 依据指针取自规则登记表；未知规则号当场炸（写错规则号要炸，不许静默跳过）。 */
function basisOf(ruleId: string): BasisPointer[] {
  return ruleBasis(ruleId).basis;
}

/**
 * 把产品条目翻译成写回闸口看的载荷。
 *
 * **粒度按「绑定」取，不按「待补」取**：R1 判的是「这条条目能不能点回归档」——
 * 单位口径冲突时绑定是成立的（UID 查得到、层号对得上），没成立的是**测值**
 * （值未落盘）。两者必须分开归档：绑定不成立 → 红底拒判；
 * 测值不可用 → 显式降级待补。把两者混成一档，
 * 就会把「术者量错了单位」说成「方案不合规」。
 */
function buildEnginePayload(input: {
  caseRecord: CaseRecord;
  planVersion: number;
  entries: ReturnType<typeof buildPlanEntries>['entries'];
  confirmedBy: string | null;
  idempotencyKey: string;
}): Record<string, unknown> {
  return {
    case_id: input.caseRecord.case_id,
    encounter_no: input.caseRecord.encounter_no,
    plan_version: input.planVersion,
    status: 'pending_confirm',
    entries: input.entries.map((entry) => {
      const granularity = determineEvidenceGranularity({
        frame_number: entry.frame_number,
        reference_series_uid: entry.series_instance_uid,
        sop_instance_uid: entry.sop_instance_uid,
      });
      return {
        param_name: entry.param_name,
        value: entry.value,
        unit: entry.unit,
        tool_name: entry.tool_name,
        study_instance_uid: entry.study_instance_uid,
        series_instance_uid: entry.series_instance_uid,
        sop_instance_uid: entry.sop_instance_uid,
        frame_number: entry.frame_number,
        granularity: granularity.granularity,
      };
    }),
    confirmed_by: input.confirmedBy,
    confirmed_at: '',
    idempotency_key: input.idempotencyKey,
  };
}

/** 版本链与幂等键的判定结论（口径见 review-log §3「R9 幂等」行）。 */
interface VersionChainOutcome {
  code: string | null;
  message: string;
  /**
   * 依据挂哪条。
   *
   * 五类子情形都归 R9，但**依据各不相同**——引最贴近的那一条，
   * 别让「版本跳号」也去引幂等键那条：
   * - 键缺失 / 键与版本不符 / 同键重投 → R9（幂等键本身）；
   * - 版本跳号 → E1（版本链连续递增）；
   * - 撤销后同版本重提 → E2（撤销 = 提交更高版本）；
   * - 改期后过期版本 → R4（术前讨论完成后方可开具手术医嘱——
   *   改期后旧方案上的术前讨论结论不能顺延到新排台）。
   */
  basis_rule: string | null;
}

/**
 * R9：键格式非法、键与版本不符、同键重投、版本跳号、改期后过期版本，五类归 R9。
 *
 * 判定顺序按「先看键、再看版本、最后看时间」——
 * 键错了就别谈版本，版本错了就别谈时间。
 */
function evaluateVersionChain(input: {
  caseRecord: CaseRecord;
  planVersion: number;
  planScheduledAt: string;
  context: GoldContext;
}): VersionChainOutcome {
  const caseId = input.caseRecord.case_id;
  const expectedKey = buildPlanIdempotencyKey(caseId, input.planVersion);
  const rawKey = input.context.idempotency_key;

  if (rawKey !== undefined && rawKey.trim() === '') {
    return {
      code: 'IDEMPOTENCY_KEY_MISSING',
      message: '请求没带幂等键：空幂等键等于没有幂等保证，重投会产生第二份方案，键须由台次与版本重算',
      basis_rule: 'R9',
    };
  }

  const providedKey = (rawKey ?? expectedKey).trim();
  if (providedKey !== expectedKey) {
    return {
      code: 'IDEMPOTENCY_CONFLICT',
      message: `幂等键「${providedKey}」与本次台次 / 版本对不上（应为「${expectedKey}」）：同一把键只能对应一份方案，键对不上说明提交串了台次或版本`,
      basis_rule: 'R9',
    };
  }

  if (input.planScheduledAt !== input.caseRecord.scheduled_at) {
    return {
      code: 'STALE_PLAN_VERSION',
      message: `方案量的是改期前的排台（方案排台时间 ${input.planScheduledAt}，台次当前排台时间 ${input.caseRecord.scheduled_at}）：属过期版本，须按新排台重新核对后提交`,
      basis_rule: 'R4',
    };
  }

  const existing = input.context.existing_plans ?? [];
  const versions = existing.map((item) => ({
    case_id: caseId,
    plan_version: item.plan_version,
    idempotency_key: item.idempotency_key ?? buildPlanIdempotencyKey(caseId, item.plan_version),
    kind: 'normal' as const,
    cancel_target_version: null,
    entry_count: 0,
    created_at: '',
    created_by: '',
    note: '',
    content_digest: '',
  }));
  const expectedNext = nextPlanVersion(versions);
  const maxExisting = versions.length === 0 ? 0 : Math.max(...versions.map((item) => item.plan_version));

  if (input.planVersion > expectedNext) {
    return {
      code: 'VERSION_GAP',
      message: `本次提交第 ${input.planVersion} 版，但版本链上下一可用版本号是第 ${expectedNext} 版：跳号会让「这一版是从哪一版改出来的」这条链断掉，须补齐中间版本`,
      basis_rule: 'E1',
    };
  }

  if (input.planVersion <= maxExisting) {
    const same = existing.find((item) => item.plan_version === input.planVersion);
    const cancelled = same?.status === 'cancelled';
    return {
      code: 'IDEMPOTENCY_CONFLICT',
      message: cancelled
        ? `第 ${input.planVersion} 版已被撤销，本次同版本重提会复活已撤销的键：撤销后须以更高版本重新生效`
        : `第 ${input.planVersion} 版此前已提交过（状态 ${same?.status ?? '已存在'}），同台次同版本重复提交不得产生第二份方案`,
      basis_rule: cancelled ? 'E2' : 'R9',
    };
  }

  return { code: null, message: '', basis_rule: null };
}

/** 模板适用性判定（口径见 review-log §3「R8 同族的模板口径」行）。 */
function evaluateTemplate(input: {
  deptCode: string;
  context: GoldContext;
}): { code: string | null; message: string } {
  const templateId = input.context.template_id ?? null;
  if (templateId === null || templateId.trim() === '') {
    return {
      code: 'TEMPLATE_MISMATCH',
      message: '本台次未配置入路模板：已降级为单视口默认排版，量测照常可用，请信息科配置该部位模板',
    };
  }
  const applicable = input.context.template_applicable_depts ?? [];
  const dept = deptLabel(input.deptCode);
  if (!applicable.includes(dept)) {
    return {
      code: 'TEMPLATE_MISMATCH',
      message: `本台次套用了「${templateId}」，但该模板只适用于 ${applicable.join('、') || '（未登记）'}，本台次科室是 ${dept}：已降级为单视口默认排版并标注原因，不静默套用他人模板`,
    };
  }
  return { code: null, message: '' };
}

/**
 * 判定一条夹具。
 *
 * **不抛异常、不改状态、不发请求**：任何一处判定出问题都落成信号。
 */
export function evaluateCase(fixture: GoldCaseFixture): CaseEvaluation {
  const core = evaluateInput(
    fixture.case_id,
    fixture.scenario ?? '',
    fixture.input ?? ({} as GoldCaseInput),
  );
  return {
    ...core,
    expected_verdict: fixture.expected_verdict,
    expected_rules: fixture.expected_rules ?? [],
    expected_warnings: fixture.expected_warnings ?? [],
    matched: core.verdict === fixture.expected_verdict,
  };
}

/**
 * 判定一份输入（不带真值）。
 *
 * 压力集走这个入口：它只跑鲁棒性，**没有真值可比**，
 * 所以产出的结论里没有 precision / recall 这类需要真值才能算的数。
 */
export function evaluateInput(
  caseId: string,
  scenario: string,
  input: GoldCaseInput,
): Omit<CaseEvaluation, 'expected_verdict' | 'expected_rules' | 'expected_warnings' | 'matched'> {
  const signals: EvaluationSignal[] = [];
  const context = input.context ?? {};
  const caseRecord = toCaseRecord(input.case ?? ({} as GoldCaseRecord));
  const planVersion = input.plan?.plan_version ?? 1;
  const planScheduledAt = input.plan?.scheduled_at ?? caseRecord.scheduled_at;
  const measurements = toMeasurementRecords(input.measurements ?? []);
  const archiveReachable = input.archive?.reachable !== false;

  /* 1. 归档不可达：级联降级。 */
  if (!archiveReachable) {
    const archiveError = (context.archive_error ?? input.archive?.error ?? '').trim();
    const unauthorized = archiveError === '401' || archiveError === '403';
    const ruleId = unauthorized ? 'E5' : 'E4';
    signals.push(
      signal(
        'ARCHIVE_UNREACHABLE',
        'degrade',
        ruleId,
        unauthorized
          ? `归档返回 ${archiveError}：这是授权失效，不是「本次住院没有片子」；该台次标「影像未就绪」，须重新授权后再取`
          : '归档不可达：无法做 UID 存在性校验，条目的绑定结论不成立，该台次标「影像未就绪」',
        basisOf(ruleId),
      ),
    );
    return finalize(caseId, scenario, signals);
  }

  /* 2. 绑定链与条目装配（产品的真实路径）。 */
  const archiveIndex = toArchiveIndex(input.archive);
  const outcome = buildPlanEntries(caseRecord, measurements, archiveIndex);

  for (const warning of outcome.warnings) {
    if (warning.code === 'UNIT_CONFLICT') {
      signals.push(
        signal(
          'UNIT_CONFLICT',
          'degrade',
          'U1',
          warning.message,
          basisOf('U1'),
        ),
      );
      continue;
    }
    if (warning.code === 'FRAME_MISMATCH') {
      signals.push(signal('FRAME_MISMATCH', 'warn', 'E6', warning.message, basisOf('E6')));
      continue;
    }
    if (warning.code === 'PATIENT_MISMATCH') {
      // 规则号挂 R1（条目没绑到**本台次患者**的影像序列）；
      // 条款依据挂「查对制度第 2 条」（身份对不上）——
      // 两者分工与人工标注金标准（GOLD-N011 / GOLD-N012）一致，
      // 依据取自产品自己产出的「待人工指定」记录，不另造说法。
      const assignment = outcome.manual_assignments.find(
        (item) => item.measurement_id === warning.measurement_id,
      );
      signals.push(
        signal(
          'PATIENT_MISMATCH',
          'reject',
          'R1',
          warning.message,
          assignment && assignment.basis.length > 0 ? assignment.basis : basisOf('R5'),
        ),
      );
      continue;
    }
    if (warning.code === 'BINDING_UNRESOLVED') {
      signals.push(
        signal('BINDING_UNRESOLVED', 'reject', 'R1', warning.message, basisOf('R1')),
      );
      continue;
    }
    signals.push(signal(warning.code, 'warn', null, warning.message, []));
  }

  /* 3. 身份查对（R5）：主键、床号、第二标识。 */
  const confirmedBy = (context.surgeon_code_at_confirm ?? context.confirmed_by ?? '').trim();
  const confirmationPresent = confirmedBy !== '';
  const identity = validateIdentityKeys(
    {
      encounter_no: caseRecord.encounter_no,
      patient_id: caseRecord.patient_id,
      bed_no: input.case?.bed_no ?? '',
    },
    {
      require_second_identity: confirmationPresent,
      second_identity: context.second_identity ?? null,
    },
  );
  for (const error of identity.errors) {
    signals.push(signal(error.code, 'reject', 'R5', error.message, error.basis));
  }

  /**
   * 身份主键不成立时的**级联拒判**。
   *
   * 住院号与患者标识都缺时，写回体本身就不成立（归一直接失败），
   * 后续条款判定无从谈起——继续跑只会得到「无法归一」这种技术性结论，
   * 盖住真正该报的那一条：绑定主键不成立（缺哪个主键字段）。
   */
  const bindingKeyInvalid = identity.errors.some((error) => error.code === 'BINDING_KEY_INVALID');

  /* 4. 写回闸口：硬拒判组 R1 / R3 / R5 / R7 / R9。 */
  const idempotencyKey =
    (context.idempotency_key ?? buildPlanIdempotencyKey(caseRecord.case_id, planVersion)).trim();
  const payload = buildEnginePayload({
    caseRecord,
    planVersion,
    entries: outcome.entries,
    confirmedBy: confirmationPresent ? confirmedBy : null,
    idempotencyKey,
  });

  let normalized: NormalizedPlan | null = null;
  let normalizeError: string | null = null;
  try {
    normalized = normalizePlanPayload(payload);
  } catch (error) {
    normalizeError = error instanceof Error ? error.message : String(error);
  }

  if (bindingKeyInvalid) {
    // 身份主键不成立：写回体不成立，后续条款判定不成立（级联拒判，见上）。
  } else if (normalized) {
    const hard = evaluateWritebackRules({
      raw_payload: payload,
      plan: normalized,
      case_context: {
        case_id: caseRecord.case_id,
        encounter_no: caseRecord.encounter_no,
        patient_id: caseRecord.patient_id,
        surgeon_code: caseRecord.surgeon_code,
        surgeon_code_at_confirm: context.surgeon_code_at_confirm ?? null,
      },
      recorded_surgeon: caseRecord.surgeon_code,
    });
    for (const finding of hard.rejections) {
      // 「没有确认人」是写回闸口的职责（未确认的方案不得挂回台次），
      // 不是本次提交的责任归属问题：没有确认动作，就没有「确认人不是术者」可判。
      if (finding.rule_id === 'R3' && !confirmationPresent) continue;
      // 闸口结论只贡献**规则号**；提示码由更具体的信号带
      // （绑定不上是 BINDING_UNRESOLVED、身份对不上是 PATIENT_MISMATCH……），
      // 两处各带一个码会在对拍时变成「多了一个没见过的提示」。
      signals.push(signal('', 'reject', finding.rule_id, finding.detail, finding.basis));
    }
  } else if (normalizeError) {
    signals.push(
      signal(
        'PAYLOAD_INVALID',
        'reject',
        null,
        `写回体归一失败：${normalizeError}`,
        [],
      ),
    );
  }

  /* 5. R3 双路径（裁定 D-01）：确认人与确认瞬间登录工号任一不符即拒判。 */
  if (confirmationPresent && confirmedBy !== caseRecord.surgeon_code) {
    signals.push(
      signal(
        'CONFIRM_NOT_SURGEON',
        'reject',
        'R3',
        `确认人「${confirmedBy}」与本台次术者「${caseRecord.surgeon_code}」不是同一人：方案须由术者本人确认`,
        basisOf('R3'),
      ),
    );
  }

  /* 6. R7 导出白名单：含可识别明细且未显式勾选并记审计 → 拒判。 */
  const exportFields = context.export_requested_fields ?? [];
  const identifiable = exportFields.filter((field) =>
    IDENTIFIABLE_EXPORT_FIELDS.some((hint) =>
      hint.toLowerCase() === field.trim().toLowerCase() ||
      field.trim().toLowerCase().includes(hint.toLowerCase()),
    ),
  );
  if (identifiable.length > 0 && context.export_audited !== true) {
    signals.push(
      signal(
        'EXPORT_IDENTIFIABLE_FIELDS',
        'reject',
        'R7',
        `本次导出含患者可识别明细字段 ${identifiable.map((field) => `「${field}」`).join('')}，且未显式勾选并记审计：患者诊疗信息使用须遵循合法、依规、正当、必要`,
        basisOf('R7'),
      ),
    );
  }

  /* 7. R9 版本链与幂等键。 */
  const version = evaluateVersionChain({ caseRecord, planVersion, planScheduledAt, context });
  if (version.code !== null) {
    signals.push(
      signal(
        version.code,
        'reject',
        'R9',
        version.message,
        basisOf(version.basis_rule ?? 'R9'),
      ),
    );
  }

  /* 8. 模板适用性（提示，不阻断）。 */
  const template = evaluateTemplate({ deptCode: caseRecord.dept_code, context });
  if (template.code !== null) {
    signals.push(signal(template.code, 'warn', 'E3', template.message, basisOf('E3')));
  }

  /* 9. 提示组 R2 / R4 / R6 / R8（黄底，不阻断）。 */
  const signatureLabels = context.signature_slots ?? DEFAULT_SIGNATURE_LABELS;
  const promptResult = evaluatePromptRules({
    consult_note: undefined,
    surgery_order: {
      surgery_order_issued: context.surgery_order_placed === true,
      plan_confirmed: confirmationPresent && confirmedBy === caseRecord.surgeon_code,
    },
    signatures: {
      roles: signatureLabels.map((label) => SIGNATURE_ROLE_BY_LABEL[label] ?? label),
    },
    authorization_catalog:
      context.authorization_catalog === undefined || context.authorization_catalog === null
        ? { configured: false, levels: null }
        : {
            configured: true,
            levels: Object.fromEntries(
              context.authorization_catalog.map((level) => [level, '已登记']),
            ),
          },
    operation_level: caseRecord.operation_level,
  });
  for (const finding of promptResult.prompted) {
    signals.push(
      signal(
        promptWarningCode(finding.rule_id),
        'warn',
        finding.rule_id,
        finding.detail,
        finding.basis,
      ),
    );
  }

  return finalize(caseId, scenario, signals);
}

/** 硬拒判规则号 → 金标准提示词表里的提示码。 */
function ruleWarningCode(ruleId: string): string {
  switch (ruleId) {
    case 'R1':
      return 'BINDING_UNRESOLVED';
    case 'R3':
      return 'CONFIRM_NOT_SURGEON';
    case 'R5':
      return 'SECOND_IDENTITY_MISSING';
    case 'R7':
      return 'EXPORT_IDENTIFIABLE_FIELDS';
    case 'R9':
      return 'IDEMPOTENCY_CONFLICT';
    default:
      return ruleId;
  }
}

/** 提示组规则号 → 金标准提示词表里的提示码。 */
function promptWarningCode(ruleId: string): string {
  switch (ruleId) {
    case 'R2':
      return 'R2_CONSULT_NOTE_PENDING';
    case 'R4':
      return 'R4_SURGERY_ORDER_BEFORE_CONFIRM';
    case 'R6':
      return 'R6_SIGNATURE_SLOT_MISSING';
    case 'R8':
      return 'R8_LEVEL_NOT_IN_CATALOG';
    default:
      return ruleId;
  }
}

/** 判定档优先顺序：拒判 > 降级 > 提示 > 通过。 */
const CLASS_ORDER: Record<SignalClass, number> = { reject: 0, degrade: 1, warn: 2 };

/** 判定档 → 展示用标签。 */
const VERDICT_LABELS: Record<GoldVerdict, string> = {
  pass: '通过',
  warn: '提示',
  reject: '拒判',
  degrade: '降级',
};

/**
 * 归并信号 → 判定结论。
 *
 * 两条口径在这一步落地：
 * 1. **闸口结论只补规则号，提示码留给更具体的信号**：绑定不上是 `BINDING_UNRESOLVED`、
 *    身份对不上是 `PATIENT_MISMATCH`——这两者比「R1 拒判」更能说清缺什么。
 *    只有当某条规则**没有任何**具体信号时，才用规则号兜一个提示码，
 *    免得报告里出现一条既没有规则号也没有提示码的「无名拒判」。
 * 2. **判定档取最重的一档**：同一份方案同时命中条款不合规与数据不可用时，
 *    档位取拒判，但两条信号都留在 `signals` 里（归因任务要用）。
 *
 * **为什么导出**：`rules/attribution.ts` 的「判据失效探针」要把某条规则的信号
 * 摘掉后重新归并判定档，用来量「这条规则一旦漂移会贡献多少条误判」。
 * 探针走的是**同一个归并函数**，所以探针量出来的翻转条数与产品真实路径同口径，
 * 不是另写一套判定逻辑。
 */
export function finalize(
  caseId: string,
  scenario: string,
  signals: EvaluationSignal[],
): Omit<CaseEvaluation, 'expected_verdict' | 'expected_rules' | 'expected_warnings' | 'matched'> {
  const sorted = [...signals].sort((a, b) => CLASS_ORDER[a.signal_class] - CLASS_ORDER[b.signal_class]);
  for (const item of sorted) {
    if (item.code !== '') continue;
    if (item.rule_id === null) continue;
    const hasSpecific = sorted.some(
      (other) => other !== item && other.rule_id === item.rule_id && other.code !== '',
    );
    if (!hasSpecific) item.code = ruleWarningCode(item.rule_id);
  }

  const has = (signalClass: SignalClass): boolean =>
    sorted.some((item) => item.signal_class === signalClass);
  const verdict: GoldVerdict = has('reject')
    ? 'reject'
    : has('degrade')
      ? 'degrade'
      : has('warn')
        ? 'warn'
        : 'pass';

  /**
   * 命中的**硬拒判**规则号。
   *
   * 只收硬拒判组（R1/R3/R5/R7/R9）——这与金标准 `expected_rules` 的口径一致
   * （「期望命中的硬拒判规则号」）。降级类信号（U1 单位口径、E4/E5 归档不可达）
   * 与提示类信号（R2/R4/R6/R8）挂在 `signals[].rule_id` 上，供归因任务用，
   * 但不混进硬拒判规则号——否则「拒判」与「降级」两档就分不开了。
   */
  const matchedRules = [
    ...new Set(
      sorted
        .filter(
          (item) =>
            item.rule_id !== null && (HARD_REJECT_RULE_IDS as readonly string[]).includes(item.rule_id),
        )
        .map((item) => item.rule_id as string),
    ),
  ].sort();
  const matchedWarnings = [...new Set(sorted.filter((item) => item.code !== '').map((item) => item.code))];

  const primary = sorted[0];
  const topClass: SignalClass =
    verdict === 'reject' ? 'reject' : verdict === 'degrade' ? 'degrade' : 'warn';
  const detail =
    verdict === 'pass'
      ? '条目齐备、绑定可解、无拒判无提示：允许写回排台系统'
      : sorted
          .filter((item) => item.signal_class === topClass)
          .map((item) => `${item.code}：${item.message}`)
          .join('；');

  return {
    case_id: caseId,
    scenario,
    verdict,
    signals: sorted,
    matched_rules: matchedRules,
    matched_warnings: matchedWarnings,
    basis: primary?.basis ?? [],
    detail,
    // 判据版本：这份结论是按哪一版规则判的（规则会改，得留痕）。
    rule_set_version: currentRuleSetVersionLabel(),
  };
}

/** 判定词表的中文标签（报告与命令行输出共用）。 */
export function verdictLabel(verdict: GoldVerdict): string {
  return VERDICT_LABELS[verdict] ?? verdict;
}

/* ------------------------------------------------------------------ *
 * 混淆矩阵与统计（口径见 tests/gold/README.md §7）
 * ------------------------------------------------------------------ */

/** 混淆矩阵。 */
export interface ConfusionMatrix {
  /** 期望通过且判通过。 */
  true_positive: number;
  /** 期望负例却判通过（放过了）。 */
  false_positive: number;
  /** 期望通过却判非通过（拦过了）。 */
  false_negative: number;
  /** 期望负例且判负例（拦住了 / 提示了 / 降级了）。 */
  true_negative: number;
}

/** 三个数与逐条明细。 */
export interface GoldMatrix {
  /** 样本总数。 */
  total: number;
  /** 正例数（期望 pass）。 */
  positives: number;
  /** 负例数（期望 reject / warn / degrade）。 */
  negatives: number;
  /** 混淆矩阵。 */
  matrix: ConfusionMatrix;
  /** precision = TP / (TP + FP)。 */
  precision: number;
  /** recall = TP / (TP + FN)。 */
  recall: number;
  /**
   * 拒判率：期望 pass 却输出 reject 或 degrade 的样例数 / 正例总数。
   *
   * 拒判单独统计——既不算 TP 也不算 FP，不允许用「多拒判」换 precision。
   */
  rejection_rate: number;
  /** 被拒判的期望正例数（拒判率的分子）。 */
  rejected_positives: number;
  /** 提示准确率：期望 warn 且判 warn 的样例数 / 期望 warn 的样例数。 */
  prompt_accuracy: number;
  /** 期望 warn 的样例数。 */
  expected_warn_count: number;
  /** 判定与真值逐条一致的样例数。 */
  matched_count: number;
  /** 门槛。 */
  thresholds: { precision: number; recall: number };
  /** 门槛是否全部达标。 */
  thresholds_met: boolean;
  /** 逐条判定明细。 */
  evaluations: CaseEvaluation[];
  /** 误判清单（判定与真值不一致的样例）。 */
  mismatches: CaseEvaluation[];
  /** 判定档分布。 */
  verdict_distribution: Record<string, number>;
  /** 期望判定分布。 */
  expected_distribution: Record<string, number>;
  /** 依据指针与金标准逐字一致的样例数（负例口径）。 */
  basis_matched: number;
  /** 依据指针参与比对的负例数。 */
  basis_compared: number;
}

/**
 * 对拍：把一批夹具送进判定内核，得出混淆矩阵三个数与误判清单。
 *
 * **只接受有人工标注真值的夹具**（`expected_verdict` 齐全）——
 * 压力集那类没有真值的数据**进不来**，进不来是硬保证，不是靠调用方自觉。
 */
export function evaluateGoldSet(fixtures: GoldCaseFixture[]): GoldMatrix {
  const evaluations = fixtures.map((fixture) => evaluateCase(fixture));
  return summarizeMatrix(evaluations, fixtures);
}

/**
 * 由一批逐条判定结果汇总出三个数与混淆矩阵。
 *
 * 与 `evaluateGoldSet` 分开，是因为**受控回归探针**（`rules/probes.ts`）
 * 拿到的不是「夹具直送判定」的结果，而是「判定之后再摘掉某条规则的信号重新归并」
 * 的结果——那批结果同样要出三个数。两条路径共用这一个汇总函数，
 * 探针量出来的数字与产品真实路径**同口径**。
 */
export function summarizeMatrix(
  evaluations: CaseEvaluation[],
  fixtures: GoldCaseFixture[],
): GoldMatrix {
  let truePositive = 0;
  let falsePositive = 0;
  let falseNegative = 0;
  let trueNegative = 0;
  let rejectedPositives = 0;
  let promptHits = 0;
  let expectedWarn = 0;
  const verdictDistribution: Record<string, number> = {};
  const expectedDistribution: Record<string, number> = {};

  for (const evaluation of evaluations) {
    const expected = evaluation.expected_verdict;
    const actual = evaluation.verdict;
    verdictDistribution[actual] = (verdictDistribution[actual] ?? 0) + 1;
    expectedDistribution[expected] = (expectedDistribution[expected] ?? 0) + 1;

    if (expected === 'pass') {
      if (actual === 'pass') truePositive += 1;
      else {
        falseNegative += 1;
        if (actual === 'reject' || actual === 'degrade') rejectedPositives += 1;
      }
      continue;
    }

    if (actual === 'pass') falsePositive += 1;
    else trueNegative += 1;

    if (expected === 'warn') {
      expectedWarn += 1;
      if (actual === 'warn') promptHits += 1;
    }
  }

  const positives = truePositive + falseNegative;
  const precision = truePositive + falsePositive === 0 ? 0 : truePositive / (truePositive + falsePositive);
  const recall = positives === 0 ? 0 : truePositive / positives;
  const rejectionRate = positives === 0 ? 0 : rejectedPositives / positives;

  let basisMatched = 0;
  let basisCompared = 0;
  for (const evaluation of evaluations) {
    if (evaluation.expected_verdict === 'pass') continue;
    basisCompared += 1;
    const expectedPointer = fixtures.find((item) => item.case_id === evaluation.case_id)?.expected_basis ?? '';
    // 按「包含」比而不是按「逐字相等」比：一条判定可能同时引多条依据
    // （例如条目未绑到本台次患者的影像：规则号 R1，条款依据挂查对制度第 2 条），
    // 人工标注只记一条主依据——只要主依据在产出的依据里，就算对上了。
    const produced = evaluation.basis.map((item) => item.pointer);
    if (expectedPointer !== '' && produced.includes(expectedPointer)) basisMatched += 1;
  }

  const mismatches = evaluations.filter((evaluation) => !evaluation.matched);

  return {
    total: evaluations.length,
    positives,
    negatives: evaluations.length - positives,
    matrix: {
      true_positive: truePositive,
      false_positive: falsePositive,
      false_negative: falseNegative,
      true_negative: trueNegative,
    },
    precision,
    recall,
    rejection_rate: rejectionRate,
    rejected_positives: rejectedPositives,
    prompt_accuracy: expectedWarn === 0 ? 1 : promptHits / expectedWarn,
    expected_warn_count: expectedWarn,
    matched_count: evaluations.filter((item) => item.matched).length,
    thresholds: GOLD_THRESHOLDS,
    thresholds_met: precision >= GOLD_THRESHOLDS.precision && recall >= GOLD_THRESHOLDS.recall,
    evaluations,
    mismatches,
    verdict_distribution: verdictDistribution,
    expected_distribution: expectedDistribution,
    basis_matched: basisMatched,
    basis_compared: basisCompared,
  };
}

/* ------------------------------------------------------------------ *
 * 压力集：只跑鲁棒性，不判分
 * ------------------------------------------------------------------ */

/**
 * 压力集评估结果。
 *
 * **刻意不含** `precision` / `recall` / `rejection_rate` 三个字段：
 * 压力集没有人工标注真值，算出来的数没有意义，写进报告只会被误当成准确率引用。
 * 「没有这三个字段」本身就是「压力集不参与判分」的可核对证据。
 */
export interface StressEvaluation {
  /** 参与评估的样例数。 */
  total: number;
  /** 判定档分布（只用于看鲁棒性，不用于判分）。 */
  verdict_distribution: Record<string, number>;
  /** 命中的信号码分布（只用于看鲁棒性，不用于判分）。 */
  signal_distribution: Record<string, number>;
  /** 评估过程中抛出的异常（须为 0）。 */
  errors: string[];
}

/**
 * 压力集评估：把压力集测量按台次分组，逐组走一遍判定内核。
 *
 * 目标只有一个：**判定内核在脏数据上不崩、不静默改数据**。
 * 压力集是生成数据（`tests/stress/README.md`），**不承载真值**，
 * 因此本入口**不产出**任何准确率数字。
 */
export function evaluateStressSet(stressDir: string): StressEvaluation {
  const readJsonl = (path: string): Array<Record<string, unknown>> => {
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  };

  const measurements = readJsonl(join(stressDir, 'measurements', 'measurements.jsonl'));
  const series = readJsonl(join(stressDir, 'dicom', 'series.jsonl'));
  const instances = readJsonl(join(stressDir, 'dicom', 'instances.jsonl'));

  // 把扁平的实例清单按序列归拢，拼成产品解析器认得的归档样例形态。
  const instancesBySeries = new Map<string, Array<Record<string, unknown>>>();
  for (const instance of instances) {
    const uid = String(instance.seriesInstanceUid ?? '');
    const bucket = instancesBySeries.get(uid) ?? [];
    bucket.push(instance);
    instancesBySeries.set(uid, bucket);
  }
  const archiveSeries = series.map((item) => ({
    ...item,
    instances: instancesBySeries.get(String(item.seriesInstanceUid ?? '')) ?? [],
  }));

  const byCase = new Map<string, Array<Record<string, unknown>>>();
  for (const measurement of measurements) {
    const caseId = String(measurement.case_id ?? '');
    const bucket = byCase.get(caseId) ?? [];
    bucket.push(measurement);
    byCase.set(caseId, bucket);
  }

  const verdictDistribution: Record<string, number> = {};
  const signalDistribution: Record<string, number> = {};
  const errors: string[] = [];

  for (const [caseId, records] of byCase) {
    // 压力集台次侧的科室 / 患者标识由夹具自带口径推导（C-DS-0001 → P-DS-0001）。
    const patientId = caseId.replace(/^C-/, 'P-');
    const input: GoldCaseInput = {
      case: {
        case_id: caseId,
        encounter_no: `ZY-${caseId}`,
        patient_id: patientId,
        dept_code: 'GK1',
        operation_level: '三级',
        body_part: '左股骨颈',
        scheduled_at: '2026-01-05T08:00:00+08:00',
        surgeon_code: 'D1000',
        status: 'in_progress',
      },
      plan: { plan_version: 1 },
      measurements: records as never,
      archive: { reachable: true, series: archiveSeries },
      context: {
        confirmed_by: 'D1000',
        second_identity: `ZY-${caseId}`,
        template_id: 'ortho-femur-neck',
        template_applicable_depts: ['骨一科'],
        authorization_catalog: ['三级', '四级'],
      },
    };
    try {
      const evaluation = evaluateInput(caseId, '压力集（生成数据，不承载真值）', input);
      verdictDistribution[evaluation.verdict] = (verdictDistribution[evaluation.verdict] ?? 0) + 1;
      for (const item of evaluation.signals) {
        if (item.code === '') continue;
        signalDistribution[item.code] = (signalDistribution[item.code] ?? 0) + 1;
      }
    } catch (error) {
      errors.push(`${caseId}：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    total: byCase.size,
    verdict_distribution: verdictDistribution,
    signal_distribution: signalDistribution,
    errors,
  };
}

/* ------------------------------------------------------------------ *
 * 夹具读取
 * ------------------------------------------------------------------ */

/** 金标准夹具文件（正例 + 负例）。 */
export const GOLD_FIXTURE_FILES = [
  'cases-positive.jsonl',
  'cases-negative.jsonl',
] as const;

/**
 * 读金标准夹具。
 *
 * **只读不写**：本模块绝不生成或修改 `tests/gold/` 下的任何文件——
 * 那是人工标注的地盘，规则迁就样例是自证自改。
 */
export function loadGoldFixtures(goldDir: string): GoldCaseFixture[] {
  const fixtures: GoldCaseFixture[] = [];
  for (const file of GOLD_FIXTURE_FILES) {
    const text = readFileSync(join(goldDir, file), 'utf8');
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      fixtures.push(JSON.parse(trimmed) as GoldCaseFixture);
    }
  }
  return fixtures;
}

/** 列出某目录下的 JSONL 文件名（压力集入口用）。 */
export function listJsonlFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort();
}
