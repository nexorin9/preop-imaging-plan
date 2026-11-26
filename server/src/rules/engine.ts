/**
 * 条款硬拒判引擎（R1 / R3 / R5 / R7 / R9）。
 *
 * 一句话职责：**在把方案写回院内排台业务系统之前，按条款把「不能写」的方案拦下来，
 * 并说清是哪一条不合规、缺什么、依据哪份文件哪条条款。**
 *
 * 三条纪律（这三条决定了它能不能真的用起来）：
 *
 * 1. **拒判是数据，不是异常**。`assertWritable()` 返回结构化结论，
 *    **不抛异常**——把拒判做成异常，会让排台看板与台次状态跟着一起挂掉，
 *    现场看到的就变成「系统坏了」而不是「这份方案少一样东西」。
 *    调用方据 `writable` 决定放不放行；本次写回**不发出请求**，条目一条不丢。
 * 2. **只挡写回，不挡现场**。硬拒判组拦的是「把院内业务状态改掉」这一个动作。
 *    台次照样排在排台板上、方案卡照样发给器械岗、术者照样看得到自己量的数——
 *    拦的只是「挂回排台」。理由写在 `rules/basis.ts` 的 `HARD_REJECT_RULE_NOTES` 里。
 * 3. **缺什么就写缺什么**。每条拒判都点名缺哪个字段、为什么不成立，
 *    不给「校验失败」「不合规」这种没法照着补的话。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/services/index.ts`
 * 注册的 `MeasurementService` 与 `platform/core/src/DICOMWeb/index.js`）**没有条款层**——
 * 它管的是测量记录的增删改、UID 绑定与像素取回，压根不认「能不能写回业务系统」。
 * 本模块连同 `writeback/replay.ts` 的人工重放复检、方案条目的依据引用，
 * 一起构成源产品**没有**的那一层：**院内业务状态变更前的条款闸口**
 * （见 spec.md §11「开源对照」）。
 *
 * 口径真源：
 * - 依据表：`rules/basis.ts`（转发 `domain/ruleBasis.ts`，与 `tests/gold/` 逐字对过拍）；
 * - 字段别名与归一：`writeback/fieldAliases.ts`；
 * - 身份锚点与床号判定：`domain/binding.ts`；
 * - 幂等键口径：`domain/idempotency.ts`。
 */

import { isBedKeyField, normalizePatientId, patientAnchors } from '../domain/binding.ts';
import { assertIdempotencyKeyMatches, buildPlanIdempotencyKey } from '../domain/idempotency.ts';
import { PlanIdempotencyError } from '../domain/idempotency.ts';
import type { BasisPointer } from '../domain/types.ts';
import { resolveAlias } from '../writeback/fieldAliases.ts';
import type { NormalizedPlan, NormalizedPlanEntry } from '../writeback/fieldAliases.ts';
import {
  HARD_REJECT_RULE_IDS,
  HARD_REJECT_RULE_NOTES,
  RULE_ERROR_CODES,
  ruleBasis,
} from './basis.ts';
import type { HardRejectRuleId, RuleErrorCode } from './basis.ts';
import { currentRuleSetVersionLabel } from './version.ts';

/* ------------------------------------------------------------------ *
 * 输入与输出
 * ------------------------------------------------------------------ */

/** 台次上下文（身份锚点与术者）。 */
export interface RuleCaseContext {
  /** 台次号。 */
  case_id: string;
  /** 住院号（写回体里已有；缺省取方案里的）。 */
  encounter_no?: string | null;
  /** 患者标识（R5 要求的第二种身份查对方式）。 */
  patient_id?: string | null;
  /** 本台次术者工号（R3 比对用；缺省取方案状态历史里记录的提交人）。 */
  surgeon_code?: string | null;
  /**
   * 确认瞬间的登录工号（R3 双路径比对用）。
   *
   * 「点错人挂到同组另一台术者名下」是这个字段的来处：
   * 方案上记录的 `confirmed_by` 与台次术者一致，但按下确认键的人不是他。
   * 只看 `confirmed_by` 判不出来，所以 R3 走**双路径**——
   * 任一路径与台次术者不符即拒判（裁定 D-01，见 tests/gold/review-log.md §2）。
   */
  surgeon_code_at_confirm?: string | null;
  /** 归档侧该序列的 PatientID（给了就做串台核对；没给则本次未核验）。 */
  archive_patient_id?: string | null;
}

/** 幂等台账视图（R9 用；不传则本次只核对幂等键形态，不做重复提交核对）。 */
export interface IdempotencyLedgerView {
  /** 台账里的幂等键。 */
  idempotency_key: string;
  /** 该键是否已经完成过一次提交。 */
  completed: boolean;
  /** 台账里首次提交的内容指纹。 */
  content_digest?: string | null;
  /** 本次提交的内容指纹。 */
  current_digest?: string | null;
  /** 首次提交的结果快照（命中重复时回放的就是它）。 */
  first_result?: unknown;
}

/**
 * 归档清单视图（R1 的 UID 存在性校验用）。
 *
 * 只取两个索引，够判「这个 UID 在归档里有没有」；
 * 不传就只判「条目有没有绑到序列或实例」，并在结论里写明本次未做存在性校验。
 */
export interface ArchiveUidIndex {
  seriesByUid: Map<string, unknown>;
  instanceBySop: Map<string, unknown>;
}

/** 判定输入。 */
export interface RuleEvaluationInput {
  /** 原始载荷（字段名核对用：认不出的字段、白名单外的字段都在这里抓）。 */
  raw_payload: Record<string, unknown>;
  /** 归一后的方案。 */
  plan: NormalizedPlan;
  /** 台次上下文。 */
  case_context: RuleCaseContext;
  /** 方案状态历史里记录的提交人（术者）；取不到为 null。 */
  recorded_surgeon?: string | null;
  /** 幂等台账视图（R9）。 */
  idempotency?: IdempotencyLedgerView;
  /** 归档清单（R1 的 UID 存在性校验）。 */
  archive?: ArchiveUidIndex;
}

/** 一条规则的判定结论。 */
export interface RuleFinding {
  /** 规则号。 */
  rule_id: HardRejectRuleId;
  /** 规则标题。 */
  title: string;
  /** 判定：通过 / 拒判。 */
  verdict: 'satisfied' | 'rejected';
  /** 这一条为什么这么判（中文，写清缺什么）。 */
  detail: string;
  /** 依据指针（文件 + 文号 + 条款）。 */
  basis: BasisPointer[];
  /** 缺什么（逐个字段名点名；不适用时为空数组）。 */
  missing_fields: string[];
  /** 拒判时的错误码；通过时为 null。 */
  error_code: RuleErrorCode | null;
  /** R9 专用：同键重复提交（回放首次结果，不新建第二份）。 */
  duplicate: boolean;
}

/** 判定结果。 */
export interface RuleEvaluation {
  /** 五条全过才为 true；false 表示本次不得写回。 */
  writable: boolean;
  /** 逐条结论（R1 / R3 / R5 / R7 / R9 各一条，不缺条）。 */
  findings: RuleFinding[];
  /** 拒判的那些条。 */
  rejections: RuleFinding[];
  /** 缺什么（逐条短句，给操作人看）。 */
  missing: string[];
  /** 一句话结论（中文）。 */
  message: string;
  /** 建议动作。 */
  action: string;
  /** R9 命中重复时的首次结果快照（回放的就是它）。 */
  duplicate_result: unknown | null;
  /**
   * 本次判定所用的判据版本（`rv-0001` 形态）。
   *
   * 写回前的闸口结论同样要带版本号：规则改了以后，
   * 「当时为什么放行 / 为什么拦下」必须能对着当时的判据解释。
   */
  rule_set_version: string;
}

/* ------------------------------------------------------------------ *
 * 字段白名单与床号判定（R7 / R5 共用）
 * ------------------------------------------------------------------ */

/**
 * 白名单之外、且**属于患者可识别明细**的字段名。
 *
 * 这几个不是「排台契约里没有」，而是「带了就不该往外送」——
 * 命中时给出的文案要说清这一点，而不是只说「字段认不出」。
 */
export const IDENTIFIABLE_FIELD_HINTS = [
  'patient_name',
  '姓名',
  'patient_id',
  '身份证',
  'id_card',
  'phone',
  '电话',
  '性别',
  '年龄',
] as const;

/** 判断一个字段名是否属于患者可识别明细。 */
export function isIdentifiableField(field: string): boolean {
  const normalized = field.trim().toLowerCase();
  return IDENTIFIABLE_FIELD_HINTS.some(
    (hint) => hint.toLowerCase() === normalized || normalized.includes(hint.toLowerCase()),
  );
}

/**
 * 白名单复核：写回体（与逐条条目）的字段名必须都在排台契约里。
 *
 * 返回问题清单（空数组 = 合规）。
 */
export function checkPayloadWhitelist(raw: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const key of Object.keys(raw)) {
    if (resolveAlias(key, 'plan') !== null) continue;
    if (isIdentifiableField(key)) {
      problems.push(`方案对象含患者可识别明细字段「${key}」：不属于排台契约白名单，不得随写回送出`);
      continue;
    }
    problems.push(`方案对象字段「${key}」不在排台契约白名单里：写回只送契约内的字段`);
  }
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  entries.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
    for (const key of Object.keys(entry as Record<string, unknown>)) {
      if (resolveAlias(key, 'entry') !== null) continue;
      if (isIdentifiableField(key)) {
        problems.push(`第 ${index + 1} 条条目含患者可识别明细字段「${key}」：不得随写回送出`);
        continue;
      }
      problems.push(`第 ${index + 1} 条条目的字段「${key}」不在排台契约白名单里`);
    }
  });
  return problems;
}

/** 原始载荷里的床号类字段（含条目内部）。 */
export function collectBedFields(raw: Record<string, unknown>): string[] {
  const fields: string[] = [];
  for (const key of Object.keys(raw)) {
    if (isBedKeyField(key)) fields.push(key);
  }
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  entries.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
    for (const key of Object.keys(entry as Record<string, unknown>)) {
      if (isBedKeyField(key)) fields.push(`entries[${index}].${key}`);
    }
  });
  return fields;
}

/* ------------------------------------------------------------------ *
 * 五个算子
 * ------------------------------------------------------------------ */

/** R1：每条条目都要绑到具体影像序列或实例（必要时核对 UID 在归档里确实存在）。 */
function checkR1(
  plan: NormalizedPlan,
  archive: ArchiveUidIndex | undefined,
): { verdict: 'satisfied' | 'rejected'; detail: string; missing_fields: string[] } {
  if (plan.entries.length === 0) {
    return {
      verdict: 'rejected',
      detail: '本版方案没有任何条目：无内容可写回台次，不得把一份空方案挂回排台',
      missing_fields: ['entries'],
    };
  }
  const unbound: string[] = [];
  const missingFields: string[] = [];
  plan.entries.forEach((entry: NormalizedPlanEntry, index) => {
    const hasSeries = (entry.series_instance_uid ?? '').trim() !== '';
    const hasSop = (entry.sop_instance_uid ?? '').trim() !== '';
    const granularity = (entry.granularity ?? '').trim();
    if (!hasSeries && !hasSop) {
      unbound.push(`第 ${index + 1} 条`);
      missingFields.push(`entries[${index}].series_instance_uid|sop_instance_uid`);
    } else if (granularity === 'unbound') {
      unbound.push(`第 ${index + 1} 条（粒度标为待补）`);
      missingFields.push(`entries[${index}].granularity`);
    }
  });
  if (unbound.length > 0) {
    return {
      verdict: 'rejected',
      detail: `${unbound.join('、')}既没有序列标识也没有实例标识：方案条目必须绑定到具体影像序列或实例，否则无法追溯这条数出自哪张片子`,
      missing_fields: missingFields,
    };
  }

  // UID 存在性校验：给了归档清单才做。查不到的条目点名写清是哪个 UID。
  if (archive) {
    const absent: string[] = [];
    plan.entries.forEach((entry: NormalizedPlanEntry, index) => {
      const sop = (entry.sop_instance_uid ?? '').trim();
      const series = (entry.series_instance_uid ?? '').trim();
      if (sop !== '' && !archive.instanceBySop.has(sop)) {
        absent.push(`第 ${index + 1} 条的实例 ${sop}`);
        missingFields.push(`entries[${index}].sop_instance_uid`);
        return;
      }
      if (sop === '' && series !== '' && !archive.seriesByUid.has(series)) {
        absent.push(`第 ${index + 1} 条的序列 ${series}`);
        missingFields.push(`entries[${index}].series_instance_uid`);
      }
    });
    if (absent.length > 0) {
      return {
        verdict: 'rejected',
        detail: `${absent.join('、')}未在归档清单中找到：引用的影像标识必须真实存在，否则这条数点不回任何一张片子`,
        missing_fields: missingFields,
      };
    }
    return {
      verdict: 'satisfied',
      detail: `本版 ${plan.entries.length} 条条目都绑到了序列或实例，且在归档清单里逐条查得到`,
      missing_fields: [],
    };
  }

  return {
    verdict: 'satisfied',
    detail: `本版 ${plan.entries.length} 条条目都绑到了序列或实例，可点回归档（本次未提供归档清单，未做 UID 存在性校验）`,
    missing_fields: [],
  };
}

/** R3：方案须由术者本人确认。 */
function checkR3(
  plan: NormalizedPlan,
  input: RuleEvaluationInput,
): { verdict: 'satisfied' | 'rejected'; detail: string; missing_fields: string[] } {
  const confirmedBy = (plan.confirmed_by ?? '').trim();
  const expected =
    (input.case_context.surgeon_code ?? '').trim() || (input.recorded_surgeon ?? '').trim();
  if (confirmedBy === '') {
    return {
      verdict: 'rejected',
      detail: '本版方案没有确认人：写回只发生在术者本人确认之后，无人确认的方案不得挂回排台',
      missing_fields: ['confirmed_by'],
    };
  }
  if (expected === '') {
    return {
      verdict: 'rejected',
      detail:
        '查不到本台次术者：既没有台次上下文里的术者工号，也查不到本版的提交人，无法核验确认人是否为术者本人',
      missing_fields: ['case_context.surgeon_code'],
    };
  }
  if (confirmedBy !== expected) {
    return {
      verdict: 'rejected',
      detail: `确认人「${confirmedBy}」与本台次术者「${expected}」不是同一人：方案须由术者本人确认`,
      missing_fields: ['confirmed_by'],
    };
  }
  // 双路径（裁定 D-01）：确认瞬间的登录工号也要与台次术者一致。
  // 「点错人」这一类，方案上记的确认人是对的、按按钮的人不是——只查前者会放过。
  const atConfirm = (input.case_context.surgeon_code_at_confirm ?? '').trim();
  if (atConfirm !== '' && atConfirm !== expected) {
    return {
      verdict: 'rejected',
      detail: `确认瞬间的登录工号「${atConfirm}」与本台次术者「${expected}」不是同一人：确认动作须由术者本人作出`,
      missing_fields: ['case_context.surgeon_code_at_confirm'],
    };
  }
  return {
    verdict: 'satisfied',
    detail: `确认人「${confirmedBy}」与本台次术者一致`,
    missing_fields: [],
  };
}

/** R5：至少两种身份查对方式，禁以床号标识。 */
function checkR5(
  plan: NormalizedPlan,
  input: RuleEvaluationInput,
): { verdict: 'satisfied' | 'rejected'; detail: string; missing_fields: string[] } {
  const encounterNo = (input.case_context.encounter_no ?? plan.encounter_no ?? '').trim();
  if (encounterNo === '') {
    return {
      verdict: 'rejected',
      detail: '写回体里没有住院号：身份查对无从做起，至少要有住院号与患者标识两种',
      missing_fields: ['encounter_no'],
    };
  }
  const patientId = (input.case_context.patient_id ?? '').trim();
  if (patientId === '') {
    return {
      verdict: 'rejected',
      detail:
        '取不到第二种身份标识（患者标识）：至少要使用两种身份查对方式，请带上患者标识后重试',
      missing_fields: ['case_context.patient_id'],
    };
  }
  const bedFields = collectBedFields(input.raw_payload);
  if (bedFields.length > 0) {
    return {
      verdict: 'rejected',
      detail: `载荷里的${bedFields.map((field) => `「${field}」`).join('')}是床号：床号会随转科变化，不得作为身份查对的标识`,
      missing_fields: bedFields,
    };
  }
  const archivePatientId = (input.case_context.archive_patient_id ?? '').trim();
  if (archivePatientId !== '') {
    const anchors = patientAnchors({
      patient_id: patientId,
      encounter_no: encounterNo,
    });
    if (!anchors.includes(normalizePatientId(archivePatientId))) {
      return {
        verdict: 'rejected',
        detail: `归档侧 PatientID（${archivePatientId}）与台次身份锚点（${anchors.join(' / ')}）不是同一人：可能串台，不得写回`,
        missing_fields: ['case_context.archive_patient_id'],
      };
    }
  }
  return {
    verdict: 'satisfied',
    detail: `身份查对齐备：住院号 ${encounterNo} + 患者标识 ${patientId}，未用床号作标识`,
    missing_fields: [],
  };
}

/** R7：患者诊疗信息使用遵循合法依规正当必要。 */
function checkR7(
  input: RuleEvaluationInput,
): { verdict: 'satisfied' | 'rejected'; detail: string; missing_fields: string[] } {
  const problems = checkPayloadWhitelist(input.raw_payload);
  if (problems.length > 0) {
    return {
      verdict: 'rejected',
      detail: problems.join('；'),
      missing_fields: problems,
    };
  }
  return {
    verdict: 'satisfied',
    detail: '写回体字段在排台契约白名单内，未夹带患者可识别明细',
    missing_fields: [],
  };
}

/** R9：同台次同版本重复提交不得产生第二份方案（工程不变量 · 经验推断）。 */
function checkR9(
  plan: NormalizedPlan,
  input: RuleEvaluationInput,
): {
  verdict: 'satisfied' | 'rejected';
  detail: string;
  missing_fields: string[];
  duplicate: boolean;
  duplicate_result: unknown | null;
} {
  const caseId = (plan.case_id ?? '').trim();
  const providedKey = (plan.idempotency_key ?? '').trim();
  const expectedKey = buildPlanIdempotencyKey(caseId, plan.plan_version);

  if (providedKey !== '' && providedKey !== expectedKey) {
    try {
      assertIdempotencyKeyMatches({
        case_id: caseId,
        plan_version: plan.plan_version,
        provided_key: providedKey,
      });
    } catch (error) {
      const message =
        error instanceof PlanIdempotencyError
          ? error.message
          : `幂等键与台次 / 版本对不上：应为「${expectedKey}」，收到的是「${providedKey}」`;
      return {
        verdict: 'rejected',
        detail: `${message}：同一把幂等键只能对应一份方案，键对不上说明提交串了台次或版本`,
        missing_fields: ['idempotency_key'],
        duplicate: false,
        duplicate_result: null,
      };
    }
  }

  const ledger = input.idempotency;
  if (!ledger) {
    return {
      verdict: 'satisfied',
      detail: `幂等键「${expectedKey}」由台次与版本共同决定，本次未提供幂等台账视图，未做重复提交核对`,
      missing_fields: [],
      duplicate: false,
      duplicate_result: null,
    };
  }

  if (!ledger.completed) {
    return {
      verdict: 'satisfied',
      detail: `幂等键「${expectedKey}」此前未提交过：本次是首次投递`,
      missing_fields: [],
      duplicate: false,
      duplicate_result: null,
    };
  }

  const firstDigest = (ledger.content_digest ?? '').trim();
  const currentDigest = (ledger.current_digest ?? '').trim();
  if (firstDigest !== '' && currentDigest !== '' && firstDigest !== currentDigest) {
    return {
      verdict: 'rejected',
      detail:
        `幂等键「${expectedKey}」此前已提交过另一份内容（首次指纹 ${firstDigest.slice(0, 12)}…，` +
        `本次 ${currentDigest.slice(0, 12)}…）：同一把幂等键不允许提交两份不同的方案`,
      missing_fields: ['idempotency_key'],
      duplicate: false,
      duplicate_result: null,
    };
  }

  return {
    verdict: 'satisfied',
    detail: `幂等键「${expectedKey}」此前已提交过且内容一致：回放首次结果，不新建第二份方案`,
    missing_fields: [],
    duplicate: true,
    duplicate_result: ledger.first_result ?? null,
  };
}

/* ------------------------------------------------------------------ *
 * 判定入口
 * ------------------------------------------------------------------ */

/** 把一条算子结论装成 finding（带依据指针与错误码）。 */
function toFinding(
  ruleId: HardRejectRuleId,
  outcome: {
    verdict: 'satisfied' | 'rejected';
    detail: string;
    missing_fields?: string[];
  },
  errorCode: RuleErrorCode | null,
  duplicate = false,
): RuleFinding {
  const rule = ruleBasis(ruleId);
  return {
    rule_id: ruleId,
    title: rule.title,
    verdict: outcome.verdict,
    detail: outcome.detail,
    basis: rule.basis,
    missing_fields: outcome.missing_fields ?? [],
    error_code: outcome.verdict === 'rejected' ? errorCode : null,
    duplicate,
  };
}

/**
 * 按条款硬拒判组逐条判定。
 *
 * **五条一条不少**：每条都给出结论（通过 / 拒判）与依据指针，
 * 拒判时写清缺什么——操作人看到的是「哪一条不合规、缺什么、怎么补」，
 * 不是一句「校验失败」。
 *
 * 本函数**不抛异常、不改任何状态**：它只读输入、只产出结论。
 */
export function evaluateWritebackRules(input: RuleEvaluationInput): RuleEvaluation {
  const r1 = checkR1(input.plan, input.archive);
  const r3 = checkR3(input.plan, input);
  const r5 = checkR5(input.plan, input);
  const r7 = checkR7(input);
  const r9 = checkR9(input.plan, input);

  const findings: RuleFinding[] = [
    toFinding('R1', r1, 'RULE_R1_UNBOUND_ENTRY'),
    toFinding('R3', r3, 'RULE_R3_NOT_SURGEON'),
    toFinding('R5', r5, 'RULE_R5_IDENTITY'),
    toFinding('R7', r7, 'RULE_R7_FIELD_NOT_ALLOWED'),
    toFinding('R9', r9, 'RULE_R9_IDEMPOTENCY', r9.duplicate),
  ];

  const rejections = findings.filter((finding) => finding.verdict === 'rejected');
  const missing = rejections.map((finding) => `${finding.rule_id}：${finding.detail}`);
  const duplicateResult = r9.duplicate_result;

  return {
    writable: rejections.length === 0,
    findings,
    rejections,
    missing,
    message:
      rejections.length === 0
        ? `五条硬拒判全过（${HARD_REJECT_RULE_IDS.map((id) => HARD_REJECT_RULE_NOTES[id]).join(' · ')}），本次可以写回排台系统`
        : `复检未通过：${rejections.map((finding) => finding.rule_id).join('、')} 不满足，本次不向排台系统发出请求`,
    action:
      rejections.length === 0
        ? '按同一把幂等键写回本版方案；不会产生第二份方案。'
        : '按上面写清缺什么补齐后再提交；本次未发出请求，方案条目一条未丢，台次看板与开台不受影响。',
    duplicate_result: duplicateResult,
    rule_set_version: currentRuleSetVersionLabel(),
  };
}

/**
 * 写回前的可写性断言。
 *
 * **刻意不抛异常**：拒判是数据。调用方读 `writable`：
 * false → 本次不向排台系统发出请求，条目原样留在本地，方案状态与台次状态一律不动；
 * true  → 可以继续走写回链路。
 *
 * 另有一条：命中 R9 重复提交时 `duplicate_result` 带首次结果，
 * 调用方应**回放它**而不是新建第二份方案。
 */
export function assertWritable(input: RuleEvaluationInput): RuleEvaluation {
  return evaluateWritebackRules(input);
}

/** 只看硬拒判组里被拒的规则号（给日志与徽标用）。 */
export function rejectedRuleIds(evaluation: RuleEvaluation): string[] {
  return evaluation.rejections.map((finding) => finding.rule_id);
}
