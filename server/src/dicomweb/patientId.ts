/**
 * 检索键映射：住院号（encounter_no）→ 归档 PatientID。
 *
 * 源产品的检索键是「患者 + 日期」（retrieveStudyMetadata.js 的 searchForInstances），
 * 本产品换成「住院号 → 归档 PatientID」：排台板给的是住院号，归档给的是 PatientID，
 * 两者的对应关系由院内约定，不同医院不一样，因此这里做成三段策略而不是写死一种：
 *
 * 1. mapping_table：院内已有对照表（配置项 ARCHIVE_PATIENT_ID_MAP，JSON 形态）；
 * 2. prefix：院内约定「住院号加统一前缀」；
 * 3. direct：直接用归一后的住院号（很多医院归档 PatientID 就是住院号）。
 *
 * 归一规则：去首尾与中间空白、去掉连字符、全大写——同一台次在三种取数形态下
 * 写出的住院号大小写与空格常常不一致，不归一会检索不到。
 */

import { DicomwebError } from './errors.ts';

export type PatientIdStrategy = 'mapping_table' | 'prefix' | 'direct';

export interface PatientIdResolution {
  /** 原始住院号（台次上写的）。 */
  encounter_no: string;
  /** 归一后的住院号。 */
  normalized_encounter_no: string;
  /** 实际用于检索的归档 PatientID。 */
  archive_patient_id: string;
  /** 用的是哪一段策略。 */
  strategy: PatientIdStrategy;
}

export interface PatientIdOptions {
  /** 住院号 → 归档 PatientID 的对照表。 */
  mapping?: Record<string, string>;
  /** 归档 PatientID 的统一前缀。 */
  prefix?: string;
}

/** 住院号归一：去空白与连字符、转大写。 */
export function normalizeEncounterNo(value: string): string {
  return value.replace(/[\s-]+/g, '').trim().toUpperCase();
}

/** 归一后的住院号 → 归档 PatientID 的解析结果。 */
export function resolveArchivePatientId(
  encounterNo: string,
  options: PatientIdOptions = {},
): PatientIdResolution {
  const normalized = normalizeEncounterNo(encounterNo ?? '');
  if (!normalized) {
    throw new DicomwebError('DICOMWEB_CONFIG', {
      message: '台次上没有住院号，无法映射归档 PatientID。',
      detail: 'encounter_no 为空',
    });
  }

  const mapping = options.mapping ?? {};
  for (const [key, value] of Object.entries(mapping)) {
    if (normalizeEncounterNo(key) === normalized && value) {
      return {
        encounter_no: encounterNo,
        normalized_encounter_no: normalized,
        archive_patient_id: String(value).trim(),
        strategy: 'mapping_table',
      };
    }
  }

  const prefix = (options.prefix ?? '').trim();
  if (prefix) {
    return {
      encounter_no: encounterNo,
      normalized_encounter_no: normalized,
      archive_patient_id: `${prefix}${normalized}`,
      strategy: 'prefix',
    };
  }

  return {
    encounter_no: encounterNo,
    normalized_encounter_no: normalized,
    archive_patient_id: normalized,
    strategy: 'direct',
  };
}
