# 输出样例与核对方法

> 本文件是给现场核对用的：**每一份产物怎么打开、打开后该看到什么、怎么确认没乱码**。
> 产品说明在 `README.md`，本文件只放产物与核对动作。

---

## 1. 测量导出 CSV（术者带走的那一份）

### 1.1 怎么生成

```bash
# 默认读台次样例，跑得起来、不依赖库
npm run export

# 从真实测量库导（先 npm run store 落一份库）
npm run export -- --db data/preop-imaging-plan.db --case-id TK20261124001

# 指定输出路径
npm run export -- --out out/measurements-export.csv
```

产物两份：

| 产物 | 默认路径 | 作用 |
|---|---|---|
| CSV | `out/measurements-export.csv` | 术者带走的那份表格（UTF-8 BOM，Excel 直接打开） |
| 自检报告 | `reports/measurement-export.json` | 行数、字节数、BOM 是否落盘、R7 白名单是否被违反 |

### 1.2 列序（固定 12 列，不随实现改动）

| 列 | 含义 | 空值写法 |
|---|---|---|
| `case_id` | 台次号 | — |
| `param_name` | 参数名（长度 / 夹角 / ROI 长径 / ROI 短径 …） | — |
| `value` | 测值 | 留空表示算不出来（不写 0、不写 NaN） |
| `unit` | 单位（`mm` / `cm` / `°`） | — |
| `tool_name` | 测量工具（`length` / `bidirectional` / `arrow` / `elliptical_roi`） | — |
| `study_instance_uid` | 检查 UID | — |
| `series_instance_uid` | 序列 UID | 留空 = 未绑定到序列（待补） |
| `sop_instance_uid` | 实例 UID | 留空 = 未绑定到实例（待补） |
| `frame_number` | 层号 | 留空 = 只能定位到序列（序列级） |
| `granularity` | 证据粒度（实例级 / 序列级 / 待补） | — |
| `created_by` | 量测人工号 | — |
| `created_at` | 量测时刻（`YYYY-MM-DD HH:mm` 口径） | — |

### 1.3 样本输出（脱敏片段）

```csv
case_id,param_name,value,unit,tool_name,study_instance_uid,series_instance_uid,sop_instance_uid,frame_number,granularity,created_by,created_at
TK20261124001,病灶长径,88,mm,length,1.2.840.…,1.2.840.…,1.2.840.…,12,实例级,D0017,2026-11-24T09:12:00+08:00
TK20261124001,入钉角,65.2,°,bidirectional,1.2.840.…,1.2.840.…,1.2.840.…,18,实例级,D0017,2026-11-24T09:21:00+08:00
TK20261124001,病灶 ROI长径,100,mm,elliptical_roi,1.2.840.…,1.2.840.…,1.2.840.…,,序列级,D0017,2026-11-24T09:26:00+08:00
```

对照着看三件事：

- **单位各归各的**：同一台次里 mm 与 cm 混着记时，两条各留原单位原测值，**导出层不换算**——
  谁记成 cm 就在 `unit` 列写 cm，由人判断要不要重录。
- **粒度写在行里**：缺层号的那条是「序列级」，缺绑定键的那条是「待补」，
  不会假装自己比实际更精确。
- **不含患者可识别明细**：白名单只有上表 12 列，没有姓名、住院号、患者号（R7）。

---

## 2. Excel 打开不乱码：怎么核对

### 2.1 为什么要 BOM

院内 Excel 多数装在中文 Windows 上，默认按本地代码页（GBK/GB18030）解无 BOM 的文本文件，
中文会显示成「病灶长径」这类乱码，列也可能对不上。
本产品在 CSV 开头写入 UTF-8 BOM（字节 `EF BB BF`），Excel 见到它就按 UTF-8 解，中文正常。

### 2.2 三步核对法（任选一种工具）

| 步骤 | 用什么 | 看到什么算通过 |
|---|---|---|
| ① 确认 BOM 在 | 终端：`xxd -l 3 out/measurements-export.csv` | 输出 `efbb bf` 开头三字节 |
| ② 用表格软件打开 | Excel / WPS / Numbers / LibreOffice Calc **直接双击打开** | 「病灶长径」「入钉角」等中文正常显示，没有 `锟斤拷` / `��` |
| ③ 确认列没错位 | 表格软件里数第一行的列数 | 12 列；每行字段数一致，UID 没有被截断 |

①的等价命令（系统不同二选一）：

```bash
xxd -l 3 out/measurements-export.csv          # macOS / Linux
hexdump -C -n 3 out/measurements-export.csv    # 同上，另一家工具
```

若 Excel 双击打开仍是乱码（部分安全策略会拦截带 BOM 的下载文件），
用「数据 → 从文本/CSV 导入」，在导入向导里把**文件原始格式**选成 **UTF-8 (65001)**，再导入。

### 2.3 反向核对：故意去掉 BOM 会怎样

```bash
# 去掉 BOM 另存一份，用表格软件打开对比——这就是没有 BOM 时的样子
tail -c +4 out/measurements-export.csv > /tmp/no-bom.csv
```

在中文 Windows 的 Excel 上打开 `/tmp/no-bom.csv`，中文通常变成乱码；
同一份文件带 BOM 就正常。这一步能直观说明 BOM 不是摆设。

### 2.4 机器可核对的等价断言

不想手点表格软件时，下面三条命令等价于上面的三步：

```bash
# BOM 是否落盘（应为 true）
node -e "const b=require('fs').readFileSync('out/measurements-export.csv');console.log(b[0]===0xef&&b[1]===0xbb&&b[2]===0xbf)"

# 表头列序是否逐字一致（应为 true）
node -e "const t=require('fs').readFileSync('out/measurements-export.csv','utf8').replace(/^\uFEFF/,'');console.log(t.split('\n')[0]==='case_id,param_name,value,unit,tool_name,study_instance_uid,series_instance_uid,sop_instance_uid,frame_number,granularity,created_by,created_at')"

# 自检报告里 R7 白名单是否干净（应为 []）
node -e "console.log(require('./reports/measurement-export.json').forbidden_fields_found)"
```

---

## 3. 其余产物

| 产物 | 命令 | 默认路径 | 核对点 |
|---|---|---|---|
| 方案条目 CSV | `npm run slice` | `out/plan-entries.csv` | 每行带 `series_instance_uid` + `frame_number`；缺绑定键的行写「待补」不丢 |
| 术前影像方案卡 | `npm run plan-card` | `reports/plan-card.html` / `.json` | 抬头含台次/部位/级别/术者；条目表每行带证据粒度与「序列 · 层」引用；签字区三处 |
| 测量落库报告 | `npm run store` | `reports/measurement-store.json` | 新增/修改/撤销条数；revision 递增；事件流条数 |
| 跳转定位报告 | `npm run jump -- --measurement <id>` | `reports/measurement-jump.json` | `granularity` / `frame_number` / `displayed`；跳不动时写清原因 |
| 导出自检报告 | `npm run export` | `reports/measurement-export.json` | `rows` / `bytes` / `utf8_bom` / `forbidden_fields_found` |
| 台次状态报告 | `npm run case-state -- --case-id <台次号>` | `reports/case-state.json` | `current.status`；`allowed_transitions` 每项带触发条件与是否需要回执；`history` 逐行记谁在何时推的；`transition_table.completeness.complete=true`（16/16 种组合穷举） |

## 4. 台次状态报告怎么核对

```bash
# 查当前状态 + 现在还能推进到哪 + 状态历史
npm run case-state -- --case-id TK20261124001

# 推进一次（合法）
npm run case-state -- --case-id TK20261124001 --to in_progress --actor D0017

# 置为「已确认」：只认真实回执，手工置位会被拒（退出码 1）
npm run case-state -- --case-id TK20261124001 --to confirmed \
  --role system --actor writeback-queue --receipt-code RC-20261124-0001

# 非法跳转：退出码 1，库里的状态与历史一行不动
npm run case-state -- --case-id TK20261124001 --to scheduled --actor D0017
```

四个核对点：

1. `transition_table.completeness.complete` 为 `true`，且 `total=16`——台次 4 个状态的
   from×to 组合被合法表（5 条）与非法表（11 条）恰好覆盖；
2. `history` 里每一行都有 `actor` 与 `occurred_at`——「谁在何时把它推到哪一步」查得到；
3. 置为「已确认」那行带 `receipt_code` 与 `idempotency_key`——状态钉在真实回执上，不是钉在一次点击上；
4. 非法跳转后重新查，状态与历史行数都不变——拒绝不静默改数据。

---

## 5. 产物归档包（方案卡 / 条目 CSV / 审计包 / 清单）

一份归档包把「某台次第 1 版交出去的**全套**东西」收在一个目录里——
内审调阅要这一句完整的话，答案不该散在四个目录里。

### 5.1 怎么生成

```bash
# 从台次样例归档（跑得起来、不依赖库）
npm run archive -- --case-id TK20261124001

# 从真实库归档（取库里那一版的条目 + 审计流水 + 写回队列）
npm run archive -- --case-id TK20261124001 --db data/preop-imaging-plan.db
```

产物落在 `reports/exports/<台次号>/v<版本号>/`：

| 产物 | 文件名 | 作用 |
|---|---|---|
| 方案卡 | `plan-card-<台次号>-v<版本号>.html` | 术者带走的那张纸（样式是并排的兄弟文件，整目录拷走照样打得出来） |
| 方案条目 CSV | `plan-entries-<台次号>-v<版本号>.csv` | 与方案卡**同源**的一批条目（UTF-8 BOM，Excel 直接打开） |
| 审计包 | `audit-package-<台次号>-v<版本号>.json` | 证据包：条目 + 写回回执 + 审计流水 + 元数据快照 |
| 归档清单 | `manifest-<台次号>-v<版本号>.json` | 产物清单（字节数 + sha256）、脱敏状态、核对面、对账结论 |
| 令牌层样式 | `tokens.css` | 归档目录里**唯一**带颜色值的文件（改一次色不用重出全部归档） |
| 导出页样式 | `plan-card-export.css` | 打印口径（`@media print`）在这里 |

**文件名必含台次号与版本号**：病历夹里同时躺着三版方案卡时，
文件名是唯一区分它们的东西。（样式文件例外——它们不按台次分副本，
一份归档只带一份样式。）

### 5.2 方案卡片段（脱敏）

```html
<tr data-granularity="实例级" data-measurement-id="M001">
  <td>病灶长径</td>
  <td class="num">88mm</td>
  <td><span class="badge badge--ok">实例级</span></td>
  <td class="ref">
    <span class="uid" data-copyable="1">1.2.840.113619.2.55.3.604688435.782.1750010001</span>
    <span class="ref__frame">层 12</span>
  </td>
  <td>长度测量 · 长 88mm</td>
  <td class="basis">R1 · 十五、病历管理制度第 4 条</td>
  <td></td>
</tr>
```

读法：**每一行都带着自己的证据**——测值（88mm）、证据粒度（实例级）、
引用（哪条序列、第几层）、测量方式（长度测量）、依据（哪条条款）。
纸上的数**不是孤零零一个数**，而是「这个数从哪来」的完整交代。

### 5.3 方案条目 CSV 片段（脱敏）

```csv
param_name,value,unit,tool_name,series_instance_uid,sop_instance_uid,frame_number,granularity,measurement_id,revision,note,study_instance_uid,basis_rule_ids,basis_pointer
病灶长径,88,mm,length,1.2.840.113619.2.55.3.604688435.782.1750010001,1.2.840.113619.2.55.3.604688435.782.1750010001.12,12,实例级,M001,1,,1.2.840.113619.2.55.3.604688435.782.1750000001,R1,domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html · 国卫医发〔2018〕8号 · 十五、病历管理制度第 4 条
病灶 ROI长径,100,mm,elliptical_roi,1.2.840.113619.2.55.3.604688435.782.1750010002,1.2.840.113619.2.55.3.604688435.782.1750010002.22,,序列级,M004,1,缺层号，证据粒度降为序列级（所引实例已知，层号待补）,1.2.840.113619.2.55.3.604688435.782.1750000001,R1,domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html · 国卫医发〔2018〕8号 · 十五、病历管理制度第 4 条
```

读法：CSV 与方案卡**逐行对应**（同一批条目、同样的测值与粒度）。
最后一行是**序列级**——缺层号的那一条明写「层号待补」，不假装自己比实际更精确。

### 5.4 审计流水片段（脱敏）

```json
{
  "audit_id": 9,
  "created_at": "2026-11-25T21:12:12.181Z",
  "action_label": "导出",
  "event_label": "导出术前影像方案卡",
  "actor": "D0017",
  "version_label": "第 1 版",
  "series_ref_text": "序列 1.2.840.113619.2.55.3.604688435.782.1750010001 · 第 12 层、序列 1.2.840.113619.2.55.3.604688435.782.1750010002 · 第 18 层",
  "basis_text": "domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html · 国卫医发〔2018〕8号 · 十五、病历管理制度第 4 条"
}
```

读法：一行审计同时回答「**谁**（D0017）在**何时**（时间戳）做了什么
（导出方案卡）、依据**哪条序列哪一层**（series_ref_text）、按**哪条条款**判的
（basis_text）、**哪一版**（version_label）」。

### 5.5 三个核对动作

```bash
# ① 归档命令自己对账：方案卡每一行 ↔ CSV 每一行
npm run archive -- --case-id TK20261124001
#   对账：方案卡 7 行 ↔ CSV 7 行，对上 7 行，对不上 0 行

# ② 事后复核：只看归档目录，核对指纹 + 逐行对账（不装本系统也能做）
node -e "
  import('./server/src/export/archiveBundle.ts').then(({verifyArchivedBundle}) => {
    const r = verifyArchivedBundle('reports/exports/TK20261124001/v1');
    console.log(r.verdict, r.consistency.matched_rows, '行对上');
  });
"

# ③ 脱敏扫描：产物里有没有本不该出现的患者可识别明细
grep -c 'ZY20261124001' reports/exports/TK20261124001/v1/plan-card-TK20261124001-v1.html
#   0 —— 默认脱敏下住院号一次都不出现
```

三条命令的三个结论：

1. **对账**：`mismatched_rows = 0` 才算归档成功；对不上时命令退出码非 0，
   并逐条列出「哪一行、哪个字段、方案卡是什么、CSV 是什么」；
2. **复核**：`verified` = 指纹全对 + 逐行对得上；产物被动过判 `tampered`；
3. **脱敏**：默认脱敏下住院号 / 姓名一次都不出现；显式勾选（含明细并留审计）
   才放行，且那一版在清单里记 `mode: explicit`。

### 5.6 打印样式（归档件自带）

归档的方案卡 HTML **自带样式**（令牌层 + 导出样式内联进文件），
拷到别的电脑上照样打得出来。打印口径：

| 项 | 口径 |
|---|---|
| 纸张 | A4，版心上下 14mm / 左右 12mm |
| 工具条、按钮、复制反馈浮层 | 不上纸（`.no-print` / `.toast`） |
| 条目行 | 不跨页断开（一条测量不被切成两半） |
| 签字区 | 整块不跨页（三个签字位不分开到两页） |
| 表头 | 每页重复（第二页起仍有列名） |
| 抬头 | 不与表格分离（抬头单独占一页时纸就废了） |

