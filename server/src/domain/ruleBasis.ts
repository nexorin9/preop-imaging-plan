/**
 * 条款依据登记表（**唯一真源**）。
 *
 * 「这条方案条目为什么这么判」必须能被一条查询回答出来，而不是靠回忆。
 * 每条依据都落到三样东西上：**依据文件 + 文号 + 条款**，外加逐字核对的原文摘录。
 *
 * 原文出处：`domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html`
 * （国卫医发〔2018〕8号）。原文摘录逐字取自该文件，检索方式：
 * `python3 cf_corpus.py --show core_systems_18 --lines 400`。
 * 条款指针与原文摘录同时被 `tests/gold/` 的 `expected_basis` / `expected_basis_text`
 * 逐字校验（见 `ruleBasis.test.ts`）——**依据表与人工标注金标准对得上**，
 * 不是自己跟自己对。
 *
 * 工程不变量（`empirical: true`）没有官方条款覆盖，如实标「经验推断」，
 * 不混进硬规则。它们的指针格式为「工程不变量 · spec 出处（说明·经验推断）」。
 */

import type { BasisPointer, EntryBasisRef, RuleBasis, RuleVerdict } from './types.ts';

/** 依据文件（仓库内相对路径）。 */
export const CORPUS_FILE =
  'domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html';

/** 文号。 */
export const CORPUS_DOC_NUMBER = '国卫医发〔2018〕8号';

/** 官方条款依据指针。 */
function official(clause: string, text: string): BasisPointer {
  return {
    basis_file: CORPUS_FILE,
    basis_doc_number: CORPUS_DOC_NUMBER,
    basis_clause: clause,
    basis_text: text,
    pointer: `${CORPUS_FILE} · ${CORPUS_DOC_NUMBER} · ${clause}`,
  };
}

/**
 * 工程不变量依据指针（无官方条款覆盖）。
 *
 * `note` 为空时括号里只写「经验推断」；非空时写成「说明·经验推断」——
 * 与 `tests/gold/` 里 `expected_basis` 的写法逐字一致。
 */
function empirical(specRef: string, text: string, note = ''): BasisPointer {
  const tail = note === '' ? '经验推断' : `${note}·经验推断`;
  return {
    basis_file: '',
    basis_doc_number: '',
    basis_clause: specRef,
    basis_text: text,
    pointer: `工程不变量 · ${specRef}（${tail}）`,
  };
}

/**
 * 规则登记表。
 *
 * 规则集与 `spec.md` §5「规则表」一一对应：
 * R1–R8 有官方条款覆盖，R9 与 E/U 开头的是工程不变量。
 */
export const RULE_BASIS: Readonly<Record<string, RuleBasis>> = {
  R1: {
    rule_id: 'R1',
    title: '方案条目必须绑定到具体影像序列或实例',
    operator:
      'reference_series_uid ∪ sop_instance_uid 必填其一；UID 经 QIDO-RS 存在性校验；缺 → 拒判并入待补清单',
    decidability: '可判定',
    empirical: false,
    basis: [
      official(
        '十五、病历管理制度第 4 条',
        '医疗机构应当保障病历资料安全，病历内容记录与修改信息可追溯。',
      ),
    ],
  },
  R2: {
    rule_id: 'R2',
    title: '术前讨论结论须记入病历',
    operator:
      '回写契约校验：POST /api/v1/consult-notes 成功后 consult_note_id 非空且落本地台账；失败 → 待写队列',
    decidability: '可判定',
    empirical: false,
    basis: [official('八、术前讨论制度第 4 条', '术前讨论的结论应当记入病历。')],
  },
  R3: {
    rule_id: 'R3',
    title: '方案须由术者本人确认',
    operator: 'confirmed_by == case.surgeon_code；不等 → 拒写回',
    decidability: '可判定',
    empirical: false,
    basis: [
      official(
        '八、术前讨论制度第 1 条',
        '除以紧急抢救生命为目的的急诊手术外，所有住院患者手术必须实施术前讨论，术者必须参加。',
      ),
    ],
  },
  R4: {
    rule_id: 'R4',
    title: '术前讨论完成后方可开具手术医嘱',
    operator: '状态比对：手术医嘱已开 ∧ 方案未确认 → 产出提示条目（不阻断）',
    decidability: '可判定（比对式提示）',
    empirical: false,
    basis: [
      official(
        '八、术前讨论制度第 3 条',
        '术前讨论完成后，方可开具手术医嘱，签署手术知情同意书。',
      ),
    ],
  },
  R5: {
    rule_id: 'R5',
    title: '至少两种身份查对方式，禁以床号标识',
    operator:
      '主键集合断言：绑定键含 encounter_no/patient_id 且不含床号字段；确认动作须携带第二种身份标识',
    decidability: '可判定',
    empirical: false,
    basis: [
      official(
        '十、查对制度第 2 条',
        '每项医疗行为都必须查对患者身份。应当至少使用两种身份查对方式，严禁将床号作为身份查对的标识。',
      ),
    ],
  },
  R6: {
    rule_id: 'R6',
    title: '手术安全核查表须纳入病历',
    operator: '导出方案卡须含术者/器械/巡回三方签名字段位；缺位 → 导出提示',
    decidability: '可判定（字段位校验）',
    empirical: false,
    basis: [official('十一、手术安全核查制度第 3 条', '手术安全核查表应当纳入病历。')],
  },
  R7: {
    rule_id: 'R7',
    title: '患者诊疗信息使用遵循合法依规正当必要',
    operator: '导出字段白名单：默认只含 UID + 测值 + 参数名；含姓名/住院号须显式勾选并记审计',
    decidability: '可判定',
    empirical: false,
    basis: [
      official(
        '十八、信息安全管理制度第 5 条',
        '使用患者诊疗信息应当遵循合法、依规、正当、必要的原则，不得出售或擅自向他人或其他机构提供患者诊疗信息。',
      ),
    ],
  },
  R8: {
    rule_id: 'R8',
    title: '手术分级授权口径',
    operator:
      '台次 operation_level 与院内授权目录比对 → 仅提示；目录未配置 → 不提示、不报错',
    decidability: '部分可判定（降级为不提示）',
    empirical: false,
    basis: [
      official(
        '十二、手术分级管理制度第 2 条',
        '医疗机构应当建立手术分级管理工作制度和手术分级管理目录。',
      ),
      official(
        '十二、手术分级管理制度第 3 条',
        '医疗机构应当建立手术分级授权管理机制，建立手术医师技术档案。',
      ),
    ],
  },
  R9: {
    rule_id: 'R9',
    title: '同台次同版本重复提交不得产生第二份方案',
    operator: 'Idempotency-Key 去重；重复提交返回首次结果，不新建',
    decidability: '可判定（工程不变量）',
    empirical: true,
    basis: [
      empirical(
        'spec.md §5 R9',
        '同台次同版本重复提交不得产生第二份方案。',
        '无官方条款覆盖',
      ),
    ],
  },
  U1: {
    rule_id: 'U1',
    title: '同一台次内长度单位口径冲突显式失败',
    operator: '同台次内 mm 与 cm 混用 → 显式失败并标 coercion_path=none，不静默换算',
    decidability: '可判定（工程不变量）',
    empirical: true,
    basis: [
      empirical(
        'spec.md §2.3',
        '同一台次内 mm 与 cm 混用时显式失败并标 coercion_path=none，不静默换算。',
        '单位口径冲突显式失败',
      ),
    ],
  },
  E1: {
    rule_id: 'E1',
    title: '版本链完整性：版本号连续递增且不重复',
    operator: '版本号必须连续递增且不重复；跳号提交被拒并给错误码',
    decidability: '可判定（工程不变量）',
    empirical: true,
    basis: [
      empirical(
        'spec.md §6 版本链',
        '版本链完整性校验：版本号必须连续递增且不重复，跳号提交被拒并给错误码。',
        '版本号必须连续递增且不重复',
      ),
    ],
  },
  E2: {
    rule_id: 'E2',
    title: '撤销语义：提交更高版本取消，不物理删除',
    operator: '提交更高版本且 status=cancelled 表示撤销当前方案，旧版本保留不被物理删除',
    decidability: '可判定（工程不变量）',
    empirical: true,
    basis: [
      empirical(
        'spec.md §6 版本链',
        '撤销语义：提交更高版本且 status=cancelled 表示撤销当前方案，旧版本保留不被物理删除。',
        '撤销 = 提交更高版本，不物理删除',
      ),
    ],
  },
  E3: {
    rule_id: 'E3',
    title: '模板按部位与科室驱动选择',
    operator: '模板未配置或与科室不匹配时降级并标注原因，不静默套用他人模板',
    decidability: '可判定（工程不变量）',
    empirical: true,
    basis: [
      empirical(
        'spec.md §2.1 部位与科室驱动模板选择',
        '模板未配置或与科室不匹配时降级并标注原因，不静默套用他人模板。',
      ),
    ],
  },
  E4: {
    rule_id: 'E4',
    title: '归档不可达须显式降级',
    operator: '归档不可达 → 该台次标「影像未就绪」，其余台次不受影响；界面显式红标',
    decidability: '可判定（工程不变量）',
    empirical: true,
    basis: [
      empirical(
        'spec.md §6 失败模式与降级',
        '归档不可达 / 401 / 超时 → 该台次标「影像未就绪」，其余台次不受影响；界面显式红标，绝不显示「已写回」而实际未写。',
        '归档不可达须显式降级',
      ),
    ],
  },
  E5: {
    rule_id: 'E5',
    title: '归档 401 须显式降级',
    operator: '401 / 403 显式提示重新授权（不静默空列表）；其余台次不受影响',
    decidability: '可判定（工程不变量）',
    empirical: true,
    basis: [
      empirical(
        'spec.md §6 失败模式与降级',
        '401 / 403 显式提示重新授权（不静默空列表）；其余台次不受影响。',
        '归档 401 须显式降级',
      ),
    ],
  },
  E6: {
    rule_id: 'E6',
    title: '层号与实例号交叉校验',
    operator: '层号与所引实例号不一致时按所引实例的层号落盘并给出告警，不得静默取其一',
    decidability: '可判定（工程不变量）',
    empirical: true,
    basis: [
      empirical(
        'spec.md §2.3 层号与实例号交叉校验',
        '层号与所引实例号不一致时按所引实例的层号落盘并给出告警，不得静默取其一。',
      ),
    ],
  },
};

/** 取规则元数据；未知规则号抛错（写错规则号要当场炸，不许静默跳过）。 */
export function ruleBasis(ruleId: string): RuleBasis {
  const rule = RULE_BASIS[ruleId];
  if (!rule) {
    throw new Error(`未知规则号 ${ruleId}：依据登记表里没有这一条`);
  }
  return rule;
}

/**
 * 造一条条目级依据引用。
 *
 * `detail` 写的是**这一条**为什么落这一档（不写规则的一般说明）——
 * 「谁在哪儿判的、判成什么、为什么」，这样一条方案条目被拎出来单独问时，
 * 依据链是闭合的。
 */
export function entryBasisRef(
  ruleId: string,
  verdict: RuleVerdict,
  detail: string,
): EntryBasisRef {
  const rule = ruleBasis(ruleId);
  return {
    rule_id: rule.rule_id,
    title: rule.title,
    operator: rule.operator,
    decidability: rule.decidability,
    empirical: rule.empirical,
    verdict,
    detail,
    basis: rule.basis,
  };
}

/** 一行可读的依据摘要：规则号 + 条款（方案卡与界面徽标共用）。 */
export function basisSummary(ref: EntryBasisRef): string {
  const clause = ref.basis.map((item) => item.basis_clause).join('、');
  return `${ref.rule_id} · ${clause}`;
}
