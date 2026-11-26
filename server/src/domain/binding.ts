/**
 * 四级实体绑定链（spec.md §6「权威数据源与实体绑定」/ plan.md §5.1）。
 *
 * 绑定链：`case_id → encounter_no → StudyInstanceUID → SeriesInstanceUID → SOPInstanceUID + frame_number`
 *
 * 本模块把它拆成**四级**并逐级给出绑定状态：
 * - 台次级（case）  ：台次主键 + 住院号 + 患者标识是否成立（绑定键集合的构造与校验）；
 * - 检查级（study）  ：StudyInstanceUID 是否在归档清单中；
 * - 序列级（series）：SeriesInstanceUID 是否在归档清单中、且属于本台次患者；
 * - 实例级（instance）：SOPInstanceUID 是否落在该序列内、层号是否齐备。
 *
 * 每级状态三取一：**已绑定（bound）/ 缺失（missing）/ 歧义（ambiguous）**。
 * 「歧义」不是「没找到」，而是「找到了不止一个可能、或身份对不上」——
 * 这两种情况都**不许系统自己挑一个**，必须产出候选列表交给人指定。
 *
 * 三条硬纪律（均来自 spec.md §5 规则表，判定算子见 ruleBasis.ts）：
 * 1. **PatientID 精确匹配**：归档序列的 PatientID 与台次身份锚点（住院号 / 患者标识）
 *    不一致即判歧义，产出 PATIENT_MISMATCH 与「待人工指定」条目，**不做模糊命中**
 *    （「P0112」与「P0112-OLD」不是同一个人）。
 * 2. **床号不作绑定键**：床号会随转科变化，严禁作为身份查对的标识（R5）。
 *    绑定键构造器拒绝含床号字段的键集合；住院号与患者标识都为空、只剩床号时，
 *    报「绑定键不成立」并点名缺哪个主键字段，**不许拿床号补位**。
 * 3. **身份查对依据可回溯**：每条错误都挂 R5（查对制度第 2 条）的依据指针，
 *    与 `tests/gold/` 里人工标注的 `expected_basis` 逐字一致，不另造说法。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/services/MeasurementService/`
 * 与 `platform/core/src/DICOMWeb/index.js`）只管「测量记录挂在哪个序列、哪一层」，
 * **不认台次、住院号与身份查对**——那部分由院外系统承担。
 * 本模块在源产品的 UID 绑定之上补出台次与患者这一级，
 * 是「手术台次 → 归档影像」这条院内接缝的落点（见 spec.md §11「开源对照」）。
 */

import type { ArchiveIndex } from '../dicomweb/metadata.ts';
import { normalizeEncounterNo, resolveArchivePatientId } from '../dicomweb/patientId.ts';
import type { PatientIdOptions } from '../dicomweb/patientId.ts';
import { ruleBasis } from './ruleBasis.ts';
import type { BasisPointer, CaseRecord } from './types.ts';

/** 绑定链级别。 */
export const BINDING_LEVELS = ['case', 'study', 'series', 'instance'] as const;

export type BindingLevel = (typeof BINDING_LEVELS)[number];

/** 级别中文标签（界面与报告共用）。 */
export const BINDING_LEVEL_LABELS: Record<BindingLevel, string> = {
  case: '台次级',
  study: '检查级',
  series: '序列级',
  instance: '实例级',
};

/** 每级绑定状态。 */
export type BindingStatus = 'bound' | 'missing' | 'ambiguous';

/** 绑定链错误码。取值与 `tests/gold/` 里人工标注的 `expected_warnings` 对齐。 */
export const BINDING_ERROR_CODES = [
  'BINDING_KEY_INVALID',
  'BED_NO_AS_IDENTITY',
  'SECOND_IDENTITY_MISSING',
  'PATIENT_MISMATCH',
] as const;

export type BindingErrorCode = (typeof BINDING_ERROR_CODES)[number];

/** 一条绑定链错误：带错误码、中文说明与依据指针。 */
export interface BindingError {
  code: BindingErrorCode;
  /** 面向用户的中文说明（写清缺什么、为什么不匹配、该找谁）。 */
  message: string;
  /** 依据指针（文件 + 文号 + 条款）。 */
  basis: BasisPointer[];
  /** 缺哪个主键字段（仅 BINDING_KEY_INVALID 有值）。 */
  missing_fields: string[];
}

/** 某一级绑定状态。 */
export interface BindingLevelState {
  level: BindingLevel;
  /** 级别中文标签。 */
  label: string;
  status: BindingStatus;
  /** 本级实际绑定的键值（已绑定时非空）。 */
  bound_key: string | null;
  /** 缺失字段名（缺什么就点名什么，不写「未知」）。 */
  missing: string[];
  /** 中文说明：为什么落这一档。 */
  detail: string;
}

/** 歧义候选：人工指定时可选的序列（按患者精确匹配筛出）。 */
export interface BindingCandidate {
  series_instance_uid: string;
  study_instance_uid: string;
  patient_id: string;
  modality: string;
  series_description: string;
  instance_count: number;
}

/** 绑定链解析结果。 */
export interface BindingChainResult {
  case_id: string;
  /** 四级状态（按台次→检查→序列→实例顺序）。 */
  levels: BindingLevelState[];
  /** 身份查对与键集合错误（可能为空数组）。 */
  errors: BindingError[];
  /** 歧义候选（需人工指定时列出；不做模糊命中）。 */
  candidates: BindingCandidate[];
  /** 是否必须转人工指定。 */
  requires_manual_assignment: boolean;
}

/** 绑定链输入：台次 + 归档清单 + 待解析的引用。 */
export interface BindingChainInput {
  caseRecord: CaseRecord;
  archive: ArchiveIndex;
  /** 被引用的影像标识（来自测量记录或方案条目）。 */
  reference?: {
    study_instance_uid?: string | null;
    series_instance_uid?: string | null;
    sop_instance_uid?: string | null;
    frame_number?: number | null;
  };
  /**
   * 住院号 → 归档 PatientID 的院内映射约定（对照表 / 统一前缀）。
   *
   * 不传时按「直连」策略：归档 PatientID 就是归一后的住院号。
   * 医院按前缀发放 PatientID 时必须把前缀传进来，否则本院合法的影像会被误判成串台。
   */
  patientIdOptions?: PatientIdOptions;
}

/**
 * 绑定键集合：只允许「能唯一定位一个人」的字段。
 *
 * 字段名单是白名单——不是黑名单：床号、姓名、科室都不在名单里，
 * 因为它们都指不出「是哪一个人」。名单之外的字段一律不进绑定键。
 */
export const BINDING_KEY_FIELDS = ['case_id', 'encounter_no', 'patient_id'] as const;

/**
 * 床号类字段名（构造器要拒掉的那些）。
 * 中英文写法都列上——院内导出里 `bed_no` 与「床号」两种都出现过。
 */
export const BED_KEY_FIELDS = [
  'bed_no',
  'bed_number',
  'bed_no_str',
  'bed',
  'bed_id',
  'bed_label',
  'ward_bed',
  'bedCode',
  '床号',
  '病床号',
] as const;

/** 构造后的绑定键集合。 */
export interface BindingKeySet {
  case_id: string;
  encounter_no: string;
  patient_id: string;
  /** 实际进入绑定键的字段名（供界面与审计查看）。 */
  keys: string[];
}

/** 绑定键构造结果。 */
export interface BindingKeySetOutcome {
  ok: boolean;
  /** 构造成功时的键集合；失败时为 undefined。 */
  keySet?: BindingKeySet;
  /** 构造失败时的错误（拒绝含床号键 / 缺主键字段）。 */
  error?: BindingError;
  /** 缺哪个主键字段。 */
  missing_fields: string[];
}

/** R5（查对制度第 2 条）依据指针——身份查对类错误的唯一出处。 */
function r5Basis(): BasisPointer[] {
  return ruleBasis('R5').basis;
}

/**
 * 患者标识归一：去首尾与中间空白、转大写。
 * 只做大小写与空白的归一，**不做前缀 / 包含 / 编辑距离的相似匹配**——
 * 「P0112」与「P0112-OLD」是两个人，归一后仍然不同。
 */
export function normalizePatientId(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, '').trim().toUpperCase();
}

/**
 * 判断一个值是否长得像床号（含「床」字，如「12床」「12-3床」）。
 * 只用于**拒绝**床号充当身份标识，不用于任何正向匹配。
 */
export function looksLikeBedNumber(value: string | null | undefined): boolean {
  const text = (value ?? '').trim();
  if (text === '') return false;
  return /床/.test(text);
}

/** 原始记录里的键是否属于床号类字段。 */
export function isBedKeyField(field: string): boolean {
  const normalized = field.trim().toLowerCase();
  return BED_KEY_FIELDS.some(
    (bedField) => bedField.toLowerCase() === normalized || normalized.includes(bedField.toLowerCase()),
  );
}

/**
 * 绑定键集合构造器。
 *
 * 拒绝两件事：
 * 1. **键集合里带床号字段**——床号会随转科变化，不是身份标识（R5）；
 * 2. **住院号与患者标识缺一**——缺了就点名缺哪个字段，不拿床号补位。
 *
 * 构造器只做「能不能绑」这一件事，不做模糊匹配，也不猜。
 */
export function createBindingKeySet(raw: Record<string, unknown>): BindingKeySetOutcome {
  const bedFields = Object.keys(raw).filter((field) => isBedKeyField(field));

  const pick = (field: string): string => {
    const value = raw[field];
    if (value === undefined || value === null) return '';
    return String(value).trim();
  };

  const encounterNo = pick('encounter_no');
  const patientId = pick('patient_id');
  const missingFields: string[] = [];
  if (encounterNo === '') missingFields.push('encounter_no');
  if (patientId === '') missingFields.push('patient_id');

  // 缺主键优先报错：此时床号即便存在也不许补位，要点名缺哪个字段。
  if (missingFields.length > 0) {
    const bedNote =
      bedFields.length > 0
        ? `；记录里的${bedFields.map((field) => `「${field}」`).join('')}是床号，不得补位（床号会随转科变化，不是身份标识）`
        : '';
    return {
      ok: false,
      missing_fields: missingFields,
      error: {
        code: 'BINDING_KEY_INVALID',
        message: `绑定主键不成立：缺 ${missingFields.join(' 与 ')}${bedNote}`,
        basis: r5Basis(),
        missing_fields: missingFields,
      },
    };
  }

  if (bedFields.length > 0) {
    return {
      ok: false,
      missing_fields: [],
      error: {
        code: 'BED_NO_AS_IDENTITY',
        message: `绑定键集合含床号字段 ${bedFields.map((field) => `「${field}」`).join('')}：床号不作绑定键，严禁作为身份查对的标识`,
        basis: r5Basis(),
        missing_fields: [],
      },
    };
  }

  return {
    ok: true,
    missing_fields: [],
    keySet: {
      case_id: pick('case_id'),
      encounter_no: encounterNo,
      patient_id: patientId,
      keys: [...BINDING_KEY_FIELDS],
    },
  };
}

/**
 * 第二种身份标识校验（确认动作用）。
 *
 * R5 要求「至少使用两种身份查对方式」：台次侧已有住院号与患者标识，
 * 确认动作再带一种即可；但**床号不算**，工号也不算身份标识。
 */
export function validateSecondIdentity(value: string | null | undefined): BindingError | undefined {
  const text = (value ?? '').trim();
  if (text === '') {
    return {
      code: 'SECOND_IDENTITY_MISSING',
      message: '未携带第二种身份标识：确认动作至少要带住院号或患者标识，光有工号不成立',
      basis: r5Basis(),
      missing_fields: ['second_identity'],
    };
  }
  if (looksLikeBedNumber(text)) {
    return {
      code: 'BED_NO_AS_IDENTITY',
      message: `第二种身份标识「${text}」是床号，不得用于身份查对`,
      basis: r5Basis(),
      missing_fields: [],
    };
  }
  return undefined;
}

/**
 * 校验身份键集合（台次侧）。
 *
 * 与 `createBindingKeySet` 同源，但接受已归一好的台次字段，
 * 供「绑定链解析」在解析过程中调用。
 */
export function validateIdentityKeys(
  input: {
    encounter_no?: string | null;
    patient_id?: string | null;
    bed_no?: string | null;
  },
  options: { require_second_identity?: boolean; second_identity?: string | null } = {},
): IdentityKeyValidation {
  const errors: BindingError[] = [];
  const missingFields: string[] = [];

  const encounterNo = (input.encounter_no ?? '').trim();
  const patientId = (input.patient_id ?? '').trim();
  const bedNo = (input.bed_no ?? '').trim();

  if (encounterNo === '') missingFields.push('encounter_no');
  if (patientId === '') missingFields.push('patient_id');

  if (missingFields.length > 0) {
    const bedNote =
      bedNo === '' ? '' : `；记录里的床号「${bedNo}」不得补位（床号会随转科变化，不是身份标识）`;
    errors.push({
      code: 'BINDING_KEY_INVALID',
      message: `绑定主键不成立：缺 ${missingFields.join(' 与 ')}${bedNote}`,
      basis: r5Basis(),
      missing_fields: missingFields,
    });
    return { ok: false, errors, missing_fields: missingFields };
  }

  if (bedNo !== '') {
    errors.push({
      code: 'BED_NO_AS_IDENTITY',
      message: `床号「${bedNo}」不作绑定键：床号会随转科变化，严禁作为身份查对的标识`,
      basis: r5Basis(),
      missing_fields: [],
    });
  }

  if (options.require_second_identity) {
    const second = validateSecondIdentity(options.second_identity);
    if (second) errors.push(second);
  }

  return { ok: errors.length === 0, errors, missing_fields: missingFields };
}

/** 身份键校验结果。 */
export interface IdentityKeyValidation {
  ok: boolean;
  errors: BindingError[];
  missing_fields: string[];
}

/**
 * 本台次的**身份锚点集合**：归档侧 PatientID 允许取到的全部合法写法。
 *
 * 院内归档的 PatientID 与住院号的对应关系各院不同（见 `dicomweb/patientId.ts`
 * 的三段策略：对照表 / 统一前缀 / 直连），所以「同一个人」在归档侧可能写成
 * 台次上的患者标识、也可能是住院号按院内约定映射出来的那个值。
 * 这里把**合法的几种写法**都收成锚点：**逐字相等才算同一个人**，
 * 但合法的几种写法都要认，否则会把本院约定映射出来的影像误判成串台。
 */
export function patientAnchors(
  caseRecord: Pick<CaseRecord, 'patient_id' | 'encounter_no'>,
  options: PatientIdOptions = {},
): string[] {
  const anchors = new Set<string>();
  const patientId = normalizePatientId(caseRecord.patient_id);
  if (patientId !== '') anchors.add(patientId);
  const encounterNo = (caseRecord.encounter_no ?? '').trim();
  if (encounterNo !== '') {
    try {
      // 直连策略下它就是归一后的住院号；有对照表 / 前缀时是院内约定的那个值。
      const resolved = resolveArchivePatientId(encounterNo, options);
      const archiveId = normalizePatientId(resolved.archive_patient_id);
      if (archiveId !== '') anchors.add(archiveId);
    } catch {
      // 住院号为空时解析会抛；台次级校验会单独报缺主键，这里不重复报。
    }
  }
  return [...anchors];
}

/** 归档清单里属于该患者的序列（患者标识精确匹配），作为人工指定候选。 */
export function collectPatientCandidates(
  archive: ArchiveIndex,
  anchors: string[] | string | null | undefined,
): BindingCandidate[] {
  const accepted = new Set(
    (Array.isArray(anchors) ? anchors : [anchors])
      .map((value) => normalizePatientId(value))
      .filter((value) => value !== ''),
  );
  if (accepted.size === 0) return [];
  const candidates: BindingCandidate[] = [];
  for (const [uid, series] of archive.seriesByUid) {
    if (!accepted.has(normalizePatientId(series.patientId))) continue;
    candidates.push({
      series_instance_uid: uid,
      study_instance_uid: series.studyInstanceUid ?? '',
      patient_id: series.patientId ?? '',
      modality: series.modality ?? '',
      series_description: series.seriesDescription ?? '',
      instance_count: series.instances.length,
    });
  }
  // 排序用码位比较而不是 localeCompare：UID 是数字串，
  // locale 的数字分组规则在不同平台上排序结果会飘，候选列表顺序必须稳定。
  return candidates.sort((a, b) =>
    a.series_instance_uid < b.series_instance_uid ? -1 : a.series_instance_uid > b.series_instance_uid ? 1 : 0,
  );
}

/** 患者标识比对结果。 */
export interface PatientIdentityCheck {
  status: 'matched' | 'mismatch' | 'unverified';
  /** 台次侧身份锚点（住院号与患者标识归一后的集合）。 */
  expected_patient_id: string;
  /** 归档序列侧 PatientID（缺失时为 null，表示无法核验）。 */
  actual_patient_id: string | null;
  /** 不匹配时的错误（matched / unverified 时为 undefined）。 */
  error?: BindingError;
  /** 人工指定候选（该患者在归档里真实拥有的序列）。 */
  candidates: BindingCandidate[];
}

/**
 * 患者标识精确比对。
 *
 * 台次侧的身份锚点见 `patientAnchors()`：台次上的患者标识，加上住院号按院内
 * 约定映射出来的归档 PatientID。**必须逐字相等**：
 * - 两侧都有值且命中其一 → matched；
 * - 两侧都有值但都不命中 → mismatch（串台或取到别次住院的影像），产出候选与错误；
 * - 任一侧缺失 → unverified（**无法核验不等于通过**，只是不判串台）。
 */
export function checkPatientIdentity(
  caseRecord: Pick<CaseRecord, 'patient_id' | 'encounter_no'>,
  archive: ArchiveIndex,
  seriesInstanceUid: string | null | undefined,
  options: PatientIdOptions = {},
): PatientIdentityCheck {
  const anchors = patientAnchors(caseRecord, options);
  const expected = anchors.join(' / ');
  const candidates = collectPatientCandidates(archive, anchors);
  const series = seriesInstanceUid ? archive.seriesByUid.get(seriesInstanceUid) : undefined;
  const actual = series?.patientId ? normalizePatientId(series.patientId) : null;

  if (!series || actual === null || actual === '') {
    return {
      status: 'unverified',
      expected_patient_id: expected,
      actual_patient_id: actual,
      candidates,
    };
  }

  // 台次侧一个身份锚点都没有（住院号与患者标识都缺）：**核验无从谈起**，
  // 不是「核验出来不是同一个人」。此时报串台是把派生现象说成独立故障——
  // 真正该报的是「绑定主键不成立」（R5），身份比对要等主键补齐后才谈得上。
  if (anchors.length === 0) {
    return {
      status: 'unverified',
      expected_patient_id: expected,
      actual_patient_id: actual,
      candidates,
    };
  }

  if (!anchors.includes(actual)) {
    return {
      status: 'mismatch',
      expected_patient_id: expected,
      actual_patient_id: actual,
      candidates,
      error: {
        code: 'PATIENT_MISMATCH',
        message:
          `所引序列的归档 PatientID（${series.patientId}）与台次身份锚点（${expected}）不是同一人` +
          `，已转人工指定，不做模糊命中` +
          (candidates.length > 0
            ? `；该患者在归档里的序列共 ${candidates.length} 条`
            : '；归档清单里没有该患者的序列'),
        basis: r5Basis(),
        missing_fields: [],
      },
    };
  }

  return {
    status: 'matched',
    expected_patient_id: expected,
    actual_patient_id: actual,
    candidates,
  };
}

/**
 * 一条「待人工指定」记录。
 *
 * 患者标识对不上时，系统**不替人挑一条序列**，而是把这条记录连同候选列表交出去：
 * 术者或技师指定正确序列后，这条测量才重新可绑定。
 */
export interface ManualAssignment {
  measurement_id: string;
  /** 台次侧身份锚点。 */
  expected_patient_id: string;
  /** 归档序列侧 PatientID（实际取到的那条）。 */
  actual_patient_id: string;
  /** 实际取到的序列 UID。 */
  series_instance_uid: string;
  /** 面向用户的中文说明。 */
  message: string;
  /** 候选序列（该患者在归档里真实拥有的序列）。 */
  candidates: BindingCandidate[];
  /** 依据指针（R5 查对制度第 2 条）。 */
  basis: BasisPointer[];
}

/**
 * 解析四级绑定链。
 *
 * 「歧义」只发生在两处：序列级身份对不上（PATIENT_MISMATCH），
 * 与引用缺失导致候选不唯一（同一患者有多条序列且引用未指明）。
 * 两种都**不自动挑一条**，而是把候选列表交出去等人工指定。
 */
export function resolveBindingChain(input: BindingChainInput): BindingChainResult {
  const { caseRecord, archive, reference } = input;
  const patientIdOptions = input.patientIdOptions ?? {};
  const errors: BindingError[] = [];
  const candidates: BindingCandidate[] = [];
  const levels: BindingLevelState[] = [];

  const keyCheck = validateIdentityKeys({
    encounter_no: caseRecord.encounter_no,
    patient_id: caseRecord.patient_id,
  });
  errors.push(...keyCheck.errors);

  // 台次级：主键与身份键是否成立。
  levels.push({
    level: 'case',
    label: BINDING_LEVEL_LABELS.case,
    status: keyCheck.ok ? 'bound' : 'missing',
    bound_key: keyCheck.ok ? caseRecord.case_id : null,
    missing: keyCheck.missing_fields,
    detail: keyCheck.ok
      ? `台次 ${caseRecord.case_id} 的住院号与患者标识齐备`
      : keyCheck.errors[0]?.message ?? '绑定主键不成立',
  });

  // 检查级：StudyInstanceUID 是否在归档清单中。
  const studyUid = reference?.study_instance_uid?.trim() ?? '';
  const studyFound = studyUid !== '' && archiveHasStudy(archive, studyUid);
  levels.push({
    level: 'study',
    label: BINDING_LEVEL_LABELS.study,
    status: studyUid === '' ? 'missing' : studyFound ? 'bound' : 'missing',
    bound_key: studyFound ? studyUid : null,
    missing: studyFound ? [] : ['study_instance_uid'],
    detail:
      studyUid === ''
        ? '未带检查标识：无从判断这条测量属于哪一次检查'
        : studyFound
          ? `已绑定到检查 ${studyUid}`
          : `所引检查 ${studyUid} 未在归档清单中找到`,
  });

  // 序列级：SeriesInstanceUID 是否在归档清单中、且属于本台次患者。
  const seriesUid = reference?.series_instance_uid?.trim() ?? '';
  const series = seriesUid !== '' ? archive.seriesByUid.get(seriesUid) : undefined;
  let seriesStatus: BindingStatus;
  let seriesDetail: string;
  let seriesMissing: string[] = [];
  let identity: PatientIdentityCheck | undefined;

  if (seriesUid === '') {
    const patientCandidates = collectPatientCandidates(archive, patientAnchors(caseRecord));
    candidates.push(...patientCandidates);
    if (patientCandidates.length === 0) {
      seriesStatus = 'missing';
      seriesMissing = ['series_instance_uid'];
      seriesDetail = '未带序列标识：归档清单里也找不到该患者的序列';
    } else if (patientCandidates.length === 1) {
      seriesStatus = 'bound';
      seriesDetail = `归档清单里该患者只有一条序列，唯一绑定到 ${patientCandidates[0]?.series_instance_uid}`;
    } else {
      seriesStatus = 'ambiguous';
      seriesDetail = `归档清单里该患者有 ${patientCandidates.length} 条序列，引用未指明哪一条，需人工指定`;
    }
  } else if (!series) {
    seriesStatus = 'missing';
    seriesMissing = ['series_instance_uid'];
    seriesDetail = `所引序列 ${seriesUid} 未在归档清单中找到`;
  } else {
    identity = checkPatientIdentity(caseRecord, archive, seriesUid, patientIdOptions);
    if (identity.status === 'mismatch') {
      seriesStatus = 'ambiguous';
      seriesDetail = identity.error?.message ?? '所引序列的患者标识与台次不一致';
      candidates.push(...identity.candidates);
      if (identity.error) errors.push(identity.error);
    } else if (identity.status === 'unverified') {
      seriesStatus = 'bound';
      seriesDetail = `已绑定到序列 ${seriesUid}（归档未提供 PatientID，本次未做身份核验）`;
    } else {
      seriesStatus = 'bound';
      seriesDetail = `已绑定到序列 ${seriesUid}（PatientID ${identity.actual_patient_id} 与台次一致）`;
    }
  }

  levels.push({
    level: 'series',
    label: BINDING_LEVEL_LABELS.series,
    status: seriesStatus,
    bound_key: seriesStatus === 'bound' ? seriesUid || null : null,
    missing: seriesMissing,
    detail: seriesDetail,
  });

  // 实例级：SOPInstanceUID 是否落在该序列内、层号是否齐备。
  const sopUid = reference?.sop_instance_uid?.trim() ?? '';
  const frameNumber = reference?.frame_number ?? null;
  const instanceHit = sopUid !== '' ? archive.instanceBySop.get(sopUid) : undefined;
  const instanceMissing: string[] = [];
  let instanceDetail: string;
  if (sopUid === '') {
    instanceMissing.push('sop_instance_uid');
    instanceDetail = '未带实例标识：证据粒度最多到序列级';
  } else if (!instanceHit) {
    instanceMissing.push('sop_instance_uid');
    instanceDetail = `所引实例 ${sopUid} 未在归档清单中找到`;
  } else if (instanceHit.seriesUid === '' || (seriesUid !== '' && instanceHit.seriesUid !== seriesUid)) {
    instanceMissing.push('sop_instance_uid');
    instanceDetail = `所引实例 ${sopUid} 与所引序列对不上（绑定键相互矛盾）`;
  } else {
    instanceDetail =
      frameNumber === null
        ? `已绑定到实例 ${sopUid}，但缺层号：证据粒度降为序列级`
        : `已绑定到实例 ${sopUid}（序列 ${instanceHit.seriesUid} · 层 ${frameNumber}）`;
    if (frameNumber === null) instanceMissing.push('frame_number');
  }

  levels.push({
    level: 'instance',
    label: BINDING_LEVEL_LABELS.instance,
    status: sopUid === '' || !instanceHit ? 'missing' : 'bound',
    bound_key: instanceHit && instanceHit.seriesUid !== '' ? sopUid : null,
    missing: instanceMissing,
    detail: instanceDetail,
  });

  const requiresManualAssignment =
    levels.some((level) => level.status === 'ambiguous') ||
    errors.some((error) => error.code === 'PATIENT_MISMATCH');

  return {
    case_id: caseRecord.case_id,
    levels,
    errors,
    candidates,
    requires_manual_assignment: requiresManualAssignment,
  };
}

/** 归档清单里是否存在该检查（任一序列挂在这个检查下即算存在）。 */
function archiveHasStudy(archive: ArchiveIndex, studyUid: string): boolean {
  for (const series of archive.seriesByUid.values()) {
    if (series.studyInstanceUid === studyUid) return true;
  }
  return false;
}

/** 绑定链的一行可读摘要（方案卡 / 界面 / 报告共用）。 */
export function summarizeBindingChain(result: BindingChainResult): string {
  const parts = result.levels.map((level) => `${level.label} ${level.status}`);
  const suffix = result.requires_manual_assignment ? '（需人工指定）' : '';
  return `${parts.join(' → ')}${suffix}`;
}
