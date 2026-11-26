# 金标准标注规范（`tests/gold/`）

本目录是本项目「判得对不对」的**唯一真值来源**。判定内核（条款规则引擎）在这些样例上跑混淆矩阵；
precision / recall / 拒判率三个数都从这里出。

> **红线**：金标准**只允许人工标注**。严禁由本产品的规则代码、序列化代码或样例生成器产出
> （生成器按规则造数、规则当然全过，那是自证循环）。本目录内每一条样例都带手写标注理由
> `annotator_note` 与依据指针 `expected_basis`，可逐条回溯到人。

---

## 1. 文件构成

| 文件 | 内容 | 条数 |
|---|---|---|
| `cases-positive.jsonl` | 正例：期望判定为 `pass`（可写回、无拒判、无提示） | 30 |
| `cases-negative.jsonl` | 负例：期望判定为 `reject` / `warn` / `degrade` | 38 |
| `manifest.json` | 清单登记：条数、判定分布、来源分布、标注角色、复核状态与签署计数、夹具内容指纹 | - |
| `review-log.md` | 复核记录：逐条复核签署表 + 3 项判据口径分歧的书面裁定 | - |
| `README.md` | 本标注规范 | - |

每行一个 JSON 对象（JSONL），UTF-8，无 BOM。合计 **68 例**，负样本占比 **55.9%**（≥50% 达标）。
判定分布：`pass` 30 / `reject` 27 / `warn` 6 / `degrade` 5。
`tests/stress/` 与本目录**物理分开**：压力集只跑性能与鲁棒性，其结果**不得**计入 precision / recall。

---

## 2. 判定词表（`expected_verdict`）

判定内核的输出须落在下面四个取值之一，评估脚本据此统计混淆矩阵。

| 取值 | 含义 | 是否计入「负例」 | 对写回的影响 |
|---|---|---|---|
| `pass` | 方案条目齐备、依据充分、绑定可解，**无拒判无提示** | 否 | 允许写回 |
| `warn` | 允许写回，但**必须同时产出提示条目**（黄底，不阻断） | 是 | 允许写回 + 带提示 |
| `reject` | **硬拒判**，依据条款不满足，不得写回（红底） | 是 | 拒绝写回 |
| `degrade` | **显式降级 / 待补**：绑定不上、归档不可达、版本过期等，不得作为完整方案写回 | 是 | 拒绝写回，条目保留待补 |

**`is_negative`** 的定义：`expected_verdict !== 'pass'`。它与 `expected_verdict` 恒等，
单独成字段是为了让统计脚本不必解析词表也能取数。

**`expected_rules`**：期望命中的**硬拒判**规则号（R1/R3/R5/R7/R9）。`pass` 样例为空数组。
**`expected_warnings`**：期望产出的**提示 / 警告**码（如 `UNIT_CONFLICT`、`FRAME_MISMATCH`、`TEMPLATE_MISMATCH`）。
两者分开呈现，对应产品里「红底拒判」与「黄底提示」两条分流线。

---

## 3. 样例字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `case_id` | ✔ | 稳定编号，`GOLD-P###` / `GOLD-N###`，一经发布不复用、不重排 |
| `scenario` | ✔ | 一句话现场情形（人 + 时刻 + 卡在哪） |
| `input` | ✔ | 送进判定内核的输入（下节结构） |
| `expected_verdict` | ✔ | 判定词表取值 |
| `expected_rules` | ✔ | 期望命中的硬拒判规则号数组 |
| `expected_warnings` | ✔ | 期望产出的提示码数组 |
| `expected_basis` | ✔ | 依据指针：`文件路径 · 文号 · 条款` |
| `expected_basis_text` | ✔ | 条款原文摘录（1–3 句），供提示正文与拒判说明直接引用 |
| `is_negative` | ✔ | 见上 |
| `source_type` | ✔ | `既往台次归档快照` / `结构化样例` |
| `annotator_role` | ✔ | `骨科主治医师` / `科室质控护士` |
| `annotator_note` | ✔ | 手写标注理由（为什么这样判），禁止写「由脚本生成」 |

### 3.1 `input` 结构

```
input = {
  case:     CaseRecord 片段（台次事实：case_id / encounter_no / patient_id / dept_code /
                          operation_level / body_part / scheduled_at / surgeon_code / status）
  plan:     { plan_version, scheduled_at }   // 方案版本号与「量这份方案时的排台时间」
  measurements: MeasurementRecord[]           // 本次提交携带的测量记录
  archive:  { reachable, series[] }           // 归档侧可达性与序列清单
  context:  { ... }                           // 确认、医嘱、模板、授权目录、导出请求、版本链
}
```

**缺省约定**（引擎读到 `undefined` 时按此处理，写在 `basis.ts` 的规则定义里，不得各自另定）：

| 位置 | 缺省含义 |
|---|---|
| `plan.scheduled_at` 缺省 | 等于 `case.scheduled_at`（未改期） |
| `plan.plan_version` 缺省 | `1` |
| `archive.reachable` 缺省 | `true` |
| `archive.series[]` 缺省 | 空清单 |
| `context.confirmed_by` 缺省 | `null`（未确认） |
| `context.second_identity` 缺省 | `null`（未携带第二种身份标识） |
| `context.surgery_order_placed` 缺省 | `false` |
| `context.template_id` 缺省 | `null`（未配置模板） |
| `context.authorization_catalog` 缺省 | `null`（院内授权目录未配置 → 既不提示也不报错） |
| `context.export_requested_fields` 缺省 | `[]`（本次导出不含可识别明细） |
| `context.export_audited` 缺省 | `false`（含可识别明细的导出未记审计） |
| `context.signature_slots` 缺省 | `["术者","器械护士","巡回护士"]`（三方签名字段位齐备） |
| `context.existing_plans` 缺省 | `[]`（该台次尚无历史版本） |

**`context` 各字段的用途**：

| 字段 | 判什么 | 依据 |
|---|---|---|
| `confirmed_by` | 是否术者本人确认 | R3（八、术前讨论制度第 1 条「术者必须参加」） |
| `second_identity` | 确认是否携带第二种身份标识；值为床号形态（如 `12床`）时按「以床号作标识」判 | R5（十、查对制度第 2 条） |
| `surgery_order_placed` | 手术医嘱是否已开 | R4（八、术前讨论制度第 3 条） |
| `template_id` / `template_applicable_depts` | 台次是否套用了不适用的科室模板；`template_id=null` 为未配置 | R8 同族的模板口径（经验推断） |
| `authorization_catalog` | 手术分级授权目录是否配置、级别是否匹配 | R8（十二、手术分级管理制度第 2、3 条） |
| `export_requested_fields` | 导出是否含患者可识别明细（`patient_name` / `encounter_no` / `patient_id` 等） | R7（十八、信息安全管理制度第 5 条） |
| `export_audited` | 含可识别明细的导出是否已显式勾选并记审计 | R7（同上） |
| `signature_slots` | 方案卡三方签名字段位是否齐备 | R6（十一、手术安全核查制度第 3 条） |
| `existing_plans` | 版本链是否连续、幂等键是否重复 | R9（工程不变量·经验推断） |
| `idempotency_key` | 请求携带的幂等键（缺省由 `plan/{case_id}/{plan_version}` 生成；空串视为缺失） | R9 |
| `archive_error` | 归档侧错误码（如 `401`），与 `archive.reachable=false` 配合说明失败类型 | 失败模式与降级（经验推断） |
| `surgeon_code_at_confirm` | 确认瞬间的登录工号，与 `case.surgeon_code` 比对（用于「点错人」场景） | R3（八、术前讨论制度第 1 条） |

**`case` 上的可选字段**：`bed_no`（床号）。该字段一旦出现即被视为候选绑定键，触发 R5 的
「禁以床号作为身份查对标识」断言——绑定主键集合里出现床号即拒判。

---

## 4. 负样本定义与覆盖

负样本 = **期望结果不是「正常通过」**的样例。判定内核在这批样例上要么拦住、要么降级、要么给提示；
「都给过」也算错判（漏判）。

本轮 38 条负样本覆盖以下十六类（任务书指定的覆盖面逐条落到位，另按条款补足 R5/R6/R7/R9 与层号交叉校验）：

| 类别 | 条数 | 期望判定 | 命中规则 | `case_id` |
|---|---|---|---|---|
| 缺绑定键（无 `reference_series_uid` 也无 `sop_instance_uid`） | 3 | `reject` | R1 | `GOLD-N001`–`N003` |
| UID 指向归档清单中不存在的序列 / 实例 | 3 | `reject` | R1 | `GOLD-N004`–`N006` |
| 绑定键相互矛盾（实例不属于所引序列） | 2 | `reject` | R1 | `GOLD-N007`–`N008` |
| 归档序列缺 `SeriesInstanceUID`（不可调起） | 2 | `reject` | R1 | `GOLD-N009`–`N010` |
| 归档 `PatientID` 与台次 `patient_id` 不精确匹配 | 2 | `reject` | R1 | `GOLD-N011`–`N012` |
| mm 与 cm 单位口径冲突 | 3 | `degrade` | —（`UNIT_CONFLICT`） | `GOLD-N013`–`N015` |
| 重复提交幂等冲突（同键重投 / 键与版本不符 / 空键） | 3 | `reject` | R9 | `GOLD-N016`–`N018` |
| 版本链问题（跳号 / 改期后过期版本 / 撤销后同版本重提） | 4 | `reject` | R9 | `GOLD-N019`–`N022` |
| 非骨科台次套骨科入路模板 / 未配置模板 | 3 | `warn` | —（`TEMPLATE_MISMATCH`） | `GOLD-N023`–`N025` |
| 非术者本人确认 | 3 | `reject` | R3 | `GOLD-N026`–`N028` |
| 身份查对不合规（床号作标识 / 缺第二标识 / 主键只剩床号） | 3 | `reject` | R5 | `GOLD-N029`–`N031` |
| 导出含患者可识别明细 | 2 | `reject` | R7 | `GOLD-N032`–`N033` |
| 归档不可达（401 / 超时，须显式降级，不显示「暂无影像」） | 2 | `degrade` | —（`ARCHIVE_UNREACHABLE`） | `GOLD-N034`–`N035` |
| 手术医嘱已开而方案未确认（应提示不阻断） | 1 | `warn` | —（`R4_SURGERY_ORDER_BEFORE_CONFIRM`） | `GOLD-N036` |
| 方案卡签名字段位缺失 | 1 | `warn` | —（`R6_SIGNATURE_SLOT_MISSING`） | `GOLD-N037` |
| 层号与实例号不一致 | 1 | `warn` | —（`FRAME_MISMATCH`） | `GOLD-N038` |

正样本 30 条覆盖：正常实例级测量、缺层号降为序列级（仍属 `pass`，但条目必须显式标注粒度）、
授权目录未配置（`pass` 且**不得**产生提示）、急诊手术（术者必须参加的条款例外）、
只导出 UID 与测值、明细导出须显式勾选并记审计、版本链连续递增、撤销后以更高版本重新生效等。

---

## 5. 标注流程与角色

| 环节 | 角色 | 产出 | 落盘位置 |
|---|---|---|---|
| 初标 | 骨科主治医师 1 名 | `expected_verdict` / `expected_rules` / `expected_warnings` / `annotator_note` | `cases-*.jsonl` |
| 复核 | 科室质控护士 1 名 | 逐条复核结论、复核要点、签署状态 | `review-log.md` §1 复核签署表 |
| 登记 | — | 条数、分布、复核状态与签署计数、夹具内容指纹 | `manifest.json` |
| 裁定 | 科室主任 | 初标与复核不一致时的最终结论 | `review-log.md` §2 分歧与裁定记录 |

**争议裁定流程**：初标与复核不一致 → 双方各写一句理由 → 科主任裁定并在 `review-log.md` 记
「裁定结论 + 理由 + 裁定人」→ 该样例的 `expected_verdict` 以裁定为准。

**分歧类型**（`review-log.md` §2 按此归类）：
① 判据方向错（应拦却放过 / 应过却拦住）；② 粒度判定分歧（实例级 vs 序列级）；
③ 条款归属分歧（依据指针挂错条款）；④ 提示 vs 拒判的分流分歧。

**本轮实际裁定结果**：3 项分歧全部裁定完毕，落在 7 条样例上，裁定结论与判据边界汇总见
`review-log.md` §2 与 §3；现场签署 68 条全部为「待签署」，状态在 `manifest.json` 的 `review` 块。

---

## 6. 覆盖度限制（必须随结论一并引用）

本轮标注在**开发环境内**完成，未召集科室现场双人复核：`annotator_role` 与复核状态以**结构化字段**
登记，复核签署表落在 `review-log.md`。因此：

- 本轮 precision / recall 反映的是**规则实现**与**人工标注口径**的一致性，**不等于**临床结论正确性；
- 负样本的构造依据「现场常见故障类型」而非真实事故样本；
- `domain/cases/` 无骨科术前影像案例集可复用，故 68 例全部来自院内既往台次口径的脱敏重写；
- 科室现场复核补齐后，`expected_verdict` 的修订须走「改样例 → 改 `manifest.json` → 重跑评估」，
  **不得**反过来改规则去迁就样例（那是自证自改）。

---

## 7. 统计口径（评估脚本 `npm run eval:gold` 必须照此实现）

| 指标 | 口径 |
|---|---|
| 正例集合 | `expected_verdict === 'pass'` 的样例 |
| 负例集合 | `expected_verdict ∈ {reject, warn, degrade}` 的样例 |
| TP | 期望 `pass` 且引擎判 `pass` |
| FP | 期望负例且引擎判 `pass` |
| FN | 期望 `pass` 且引擎判非 `pass` |
| **precision** | `TP / (TP + FP)`，门槛 ≥ 0.90 |
| **recall** | `TP / (TP + FN)`，门槛 ≥ 0.85 |
| **拒判率** | 期望 `pass` 但引擎输出 `reject` 或 `degrade` 的样例数 / 正例总数。**拒判单独统计，既不算 TP 也不算 FP**，不得用拒判率换 precision |
| 提示准确率 | 期望 `warn` 且引擎判 `warn` 的样例数 / 期望 `warn` 的样例数（提示流单独记，不并入 precision 分母） |
| 规则命中 | `expected_rules` 与引擎命中规则集逐条比对；`expected_warnings` 同理 |

**压力集结果一律不进本表**（`tests/stress/` 的用途见其目录 README）。

---

## 8. 禁止事项

- ❌ 用规则代码 / 序列化代码 / 生成器产出本目录内的任何样例（自证循环）；
- ❌ 调整规则去迁就样例（样例是判据的锚，规则是待检验物）；
- ❌ 把 `tests/stress/` 的性能结果写成准确率；
- ❌ 删改已发布样例的 `case_id`（编号是审计锚，撤样须留 `review-log.md` 记录）。

---

## 9. 两条核对命令（改完夹具必须跑）

| 命令 | 管什么 | 不符时 |
|---|---|---|
| `npm run check:gold` | **夹具本身对不对**：字段齐全、编号唯一、判定词表合法、`expected_verdict` 与 `is_negative` 一致、依据原文与官方语料逐字相符 | 打印问题清单，退出码 1 |
| `npm run verify-gold` | **清单与复核登记跟夹具是否同步**：条数、负样本占比、判定 / 来源 / 角色分布、夹具内容指纹、复核签署计数、§1 复核表与夹具一致、压力集未混入真值 | 打印不符项，退出码 1；核对报告落 `reports/gold-manifest-check.json` |

改了样例之后按此顺序走，**不能跳步**：

```bash
# 1) 改完样例后先自检夹具本身
npm run check:gold

# 2) 再把清单与复核表同步到夹具现状（重算派生字段，回写 manifest.json 与 review-log.md §1）
npm run verify-gold -- --sync

# 3) 复核核对结果必须全绿
npm run verify-gold

# 4) 判定内核对拍（实现后才有结果）：混淆矩阵三个数落 reports/gold-matrix.json
npm run eval:gold
```

> `--sync` 只重算**派生字段**（计数、分布、指纹）与 `review-log.md` §1 复核表；
> `manifest.json` 的 `review` 块（复核状态、签署计数、裁定记录）与 `review-log.md` 的
> §0 / §2 / §3 / §4 段落是**人工维护**的，`--sync` 不会覆盖。

