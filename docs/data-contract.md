# 台次取数数据契约

> 三种真实取数形态（只读 SQL 视图 / 排台每日导出文件 / 排台正式接口）读进来的台次事实，
> 必须归一成**同一个** `CaseRecord` 结构；后面的条款校验、身份查对、模板匹配都只认这一种结构。

本文是取数侧的字段契约（实现见 `server/src/adapters/caseAdapter.ts`，类型与失败契约见
`server/src/adapters/types.ts`）。方案写回侧的字段别名表在 `server/src/writeback/fieldAliases.ts`，
两张表作用域不同，见文末「口径边界」。

---

## 1. 取数形态与各自要踩的坑

| 形态 | 对端 / 协议 / 方向 | 典型列名写法 | 字段坑 | 本轮实现 |
|---|---|---|---|---|
| **只读 SQL 视图** | 院内 HIS / 手麻 `v_or_case`，只读账号，`$HIS_DB_*` | 视图列名，中文居多 | 视图列改名频繁；客户端编码非 UTF-8；只读账号权限不足；`NUMBER` 与空串互转 | **T38（已落地）** |
| **文件投递** | 排台每日导出 xlsx（共享目录 / SFTP） | 中文表头，或英文表头 | 合并单元格（台次号需向下填充）；UTF-16 与 GB18030 混编；隐藏行；空行与合计行混入；时间写成 Excel 序列号 | **T39（已落地）** |
| **正式接口** | 排台系统 `GET /api/v1/surgery-cases?date=…`，`$OR_SCHEDULING_TOKEN` | 英文驼峰（`caseId` / `encounterNo`）或中文 | 字段中文名与英文名混用；时间戳格式不统一；分页与时间窗参数各家不同；响应有顶层数组与分页包装两种形状 | **T40（已落地）** |

三条形态的适配器各自负责**读**，读到原始行之后一律交给本文这条归一化管线：

```
原始行 → 列名归一（别名表） → 逐字段取值 → 逐字段归一（时间 / 编码 / 空串）
       → 必填校验 → 去重 → 完整台次记录 / 降级行
```

---

## 1.1 只读 SQL 视图（T38 已落地）

| 项 | 内容 |
|---|---|
| 协议 | MySQL / MariaDB **线上协议**（握手 v10 + `mysql_native_password` / `caching_sha2_password` 快速认证 + `COM_QUERY` 文本协议），实现见 `server/src/adapters/mysqlProtocol.ts` |
| 凭据 | `HIS_DB_HOST` / `HIS_DB_PORT` / `HIS_DB_NAME` / `HIS_DB_USER` / `HIS_DB_PASSWORD`，**只从环境变量读**；口令不进 argv、不入库、不入日志 |
| 视图名 | `HIS_DB_VIEW`，默认 `v_or_case`（只允许字母 / 数字 / 下划线，杜绝拼接风险） |
| 字符集 | `HIS_DB_CHARSET`，默认 `utf8mb4`；老库多为 `gbk` / `gb18030`，连接后显式 `SET NAMES <charset>` |
| 超时 | `HIS_DB_TIMEOUT_MS`，默认 8000 毫秒（连接与语句共用） |
| 取数顺序 | ① `SELECT * FROM <视图> LIMIT 0` 探列名 → ② 按别名表把视图列映射到规范字段 → ③ 按时间窗取数 → ④ 逐格按库字符集解码 → ⑤ 交归一化管线 |
| 边界 | 只读视图**只查不改**；SQL 由白名单列名 + ISO 时间字面量拼成，不接受任何外部输入拼接 |

### 四条现场失败路径

| 失败 | 错误码 | 界面可见状态 | 回报什么 | 院内动作 |
|---|---|---|---|---|
| 连不上 / 超时 | `HIS_SQL_UNAVAILABLE` / `HIS_SQL_TIMEOUT` | 来源受限，改走排台接口 | 原始异常详情 | 查内网连通性与账号状态 |
| 关键列改名 | `HIS_SQL_COLUMN_MISSING` | 来源受限 | 缺失字段 + **视图里本该叫什么**（如 `case_id（视图里可能叫：台次号 / 手术台次号 / 排台号 / 排台台次号）`） | 核对视图定义 |
| 只读账号权限不足 | `HIS_SQL_PERMISSION_DENIED` | 来源受限 | 原始 errno（1142 / 1143 / 1044） | 为只读账号开通 `v_or_case` 的 SELECT |
| 视图 / 库不存在 | `HIS_SQL_VIEW_MISSING` | 来源受限 | 原始 errno（1146 / 1049） | 核对视图名与所在库 |
| 客户端编码非 UTF-8 | 行级 `CASE_ROW_BAD_ENCODING` | 该行降级 | **原值十六进制**逐行回报 | 按库字符集显式转换；转换失败的行人工核对 |

**「来源受限」的语义**：这一路取数整体不可用时，台次列表为空**但不是「今天没有台次」**——
结果里带 `source_restricted: true` 与 `restriction`（错误码 / 徽标 / 中文说明 / 建议动作 / 影响范围 / 改走哪个来源 / 原始驱动错误码），
界面据此显示「来源受限」并切到排台正式接口。

**视图缺非关键列**（例如视图把「手术部位」改了名）：该维度记为**未知**（值为 null），**不猜值**；
台次照常读入，缺口进诊断里的 `unknown_dimensions`，回报给信息科改视图。
这与「行里这一格为空」不同——后者是这一台次的数据问题，按行降级（`CASE_ROW_MISSING_FIELD`）。

### 自检命令

```bash
npm run sql-adapter -- --date 2026-11-25   # 真连只读视图；产物 reports/sql-adapter.json
npm run check:sql-adapter-live             # 端到端真实路径演练（真实协议 + 环境变量凭据）
```

---

## 1.2 文件投递 xlsx（T39 已落地）

| 项 | 内容 |
|---|---|
| 协议 | 共享目录 / SFTP 落地目录上的 **xlsx（OOXML ZIP 容器）**；也吃得下被改名成 `.xlsx` 的 CSV / TSV 文本（现场真见过），实现见 `server/src/adapters/xlsxReader.ts` |
| 凭据位 | 投递目录 `SCHEDULING_FILE_DIR` **只从环境变量读**；院区 `SCHEDULING_FILE_CAMPUS`、工作表 `SCHEDULING_FILE_SHEET`、表头扫描行数 `SCHEDULING_FILE_HEADER_SCAN`、台次号继承开关 `SCHEDULING_FILE_INHERIT_CASE_ID`、显式字符集 `SCHEDULING_FILE_CHARSET` 同理 |
| 文件名约定 | `<前缀>_<YYYY-MM-DD>[_<院区>].xlsx`（如 `排台_2026-11-25_东院区.xlsx`）；**日期认不出来就不是投递文件**，别的表不会误读进来 |
| 取数顺序 | ① 按日期 + 院区筛出当天的文件 → ② 容器判定（ZIP / 文本）→ ③ 字符集判定 → ④ 选表（认出的台次列最多的那张）→ ⑤ 认表头（前 N 行里认出的台次列最多的那行）→ ⑥ 整理数据行 → ⑦ 交归一化管线 |
| 边界 | **只读不写**；目录只读不删不改，重复投递靠去重而不是靠改文件 |

### 六类现场脏点逐条怎么处理

| 脏点 | 现场样子 | 本产品的处理 | 留痕 |
|---|---|---|---|
| 合并单元格 | 台次号那列被合并成一格（值只写在左上角） | 合并区域**向下填充**，读到每一行 | `stats.merged_ranges` |
| 视觉合并（没写合并区域） | 台次号列只写第一行，后面留空 | 按「继承上一非空值」补；**只在住院号一致（或表里没有住院号列）时才继承**——住院号不同说明是另一台手术，让它继承会把一台挂到别人的台次号下 | `stats.inherited_case_id_rows` |
| 编码混编 | UTF-8 / GB18030 / UTF-16LE 混在同一目录 | 按 BOM → 站点配置 → 文件声明 → 内容特征四级判定；**认不出就整批拒收并回报第几个字节解不开**，不乱码入库 | `charset` + `charset_reason` |
| 隐藏行 | 导出模板把「已取消的台次」藏起来 | 跳过隐藏行 | `stats.hidden_rows` |
| 空行 / 合计行 / 页脚行 | 数据区里混着小计、合计、表尾页脚 | 剔除并分别计数；**其余异常行保留**，回报行号与原因 | `stats.empty_rows` / `total_rows` / `footer_rows` |
| 重复投递 | 同一个文件重发一遍，或两个院区文件内容重叠 | 按 `case_id + scheduled_at` 去重，重复的那份降级留痕（不静默丢） | 降级行 `CASE_ROW_DUPLICATE` |

### 字符集判定为什么还要一个「站点配置」

`SCHEDULING_FILE_CHARSET` 配了就按它读，优先级 **BOM > 站点配置 > 文件声明 > 内容特征**。
理由是有一类字节**两种编码都解得开**：某些汉字的 GB18030 字节恰好也是合法 UTF-8
（「陆」= `0xC1 0xC6` 就是合法 UTF-8 双字节序列），于是按 UTF-8 严格解码整段成立，
嗅探判成 UTF-8，中文读出来是「һ֣лФ」这种**看不出错**的东西——
没有替换字符、没有异常，脏数据就这么进了库。
院内排班员知道自家导出系统写的是什么编码，配一次即可根治。

### 失败路径

| 失败 | 错误码 | 界面可见状态 | 回报什么 | 院内动作 |
|---|---|---|---|---|
| 投递目录没配 | `FILE_SOURCE_CONFIG` | 来源受限，改走排台接口 | 缺哪个环境变量 | 配 `SCHEDULING_FILE_DIR` |
| 当天没有投递文件 | `FILE_SOURCE_NOT_FOUND` | 来源受限（**不是「今天没有台次」**） | 目录与日期 | 让排班员导出一次 |
| 文件打不开 / 被截断 | `FILE_SOURCE_UNREADABLE` | 来源受限 | 文件名 + 原始异常 | 重新导出一次 |
| 字符集认不出 | `FILE_SOURCE_BAD_CHARSET` | 来源受限 | **第几个字节解不开** + 原值前 16 字节十六进制 | 另存为「CSV UTF-8」或 xlsx 重新导出 |
| 关键列改名 | `FILE_SOURCE_COLUMN_MISSING` | 来源受限，该文件**整批拒收** | 文件名 + 缺失列名 + **首个受影响行号** | 核对导出模板（改列名不必改代码） |
| 认不出表头 | `FILE_SOURCE_NO_HEADER` | 来源受限 | 文件名 + 工作表名 | 确认导出的是排台表不是别的统计表 |

### 自检命令

```bash
npm run file-adapter -- --date 2026-11-25   # 读当天投递文件；产物 reports/file-adapter.json
npm run check:file-adapter-live             # 端到端真实路径演练（真 xlsx 文件 + 环境变量投递目录）
```

---

## 1.3 排台正式接口 REST（T40 已落地 · 台次主数据源）

| 项 | 内容 |
|---|---|
| 协议 | `GET {OR_SCHEDULING_BASE_URL}/api/v1/surgery-cases?date=YYYY-MM-DD&page=N&pageSize=M`，`Accept: application/json`，`Authorization: Bearer $OR_SCHEDULING_TOKEN` |
| 凭据位 | `OR_SCHEDULING_BASE_URL` / `OR_SCHEDULING_TOKEN` / `OR_SCHEDULING_TRUSTED_ROOT` / `OR_SCHEDULING_TIMEOUT_MS` **只从环境变量读**；令牌只发往**同源**地址（受信排台根判定沿用 `writeback/auth.ts` 的 `isTrustedSchedulingUrl`），地址不在受信根内**连请求都不发** |
| 响应形状 | **顶层数组** 与 **`{items,total}` 分页包装**都吃得下；包装键白名单 `items` / `data` / `list` / `rows` / `records` |
| 列名 | 中英混用走**同一张别名表**（§2 的候选列名），归一后与只读视图、文件投递两路**逐字段相等** |
| 分页 | 按响应里的 `total` 与已收条数判断还要不要翻页；**每页都带 `page` / `pageSize`**（只靠服务端默认页长会跳条）；翻页上限 `OR_SCHEDULING_API_MAX_PAGES` 与每页条数 `OR_SCHEDULING_API_PAGE_SIZE` 可配 |
| 边界 | **只读**；本产品对排台系统的写入发生在另一条路径（写回方案，`POST /api/v1/surgery-plans`），读侧不写任何东西 |

### 三种响应形状逐条怎么处理

| 形状 | 现场样子 | 本产品的处理 | 留痕 |
|---|---|---|---|
| 顶层数组 | 老厂商直接返回一个数组 | 整份当作这一页；**条数正好等于每页条数时告警**（无法判断是否还有后续页，不假装取全了） | `shape=array` + `warnings` |
| 分页包装 | `{items:[…], total: 137}` | 按 `total` 逐页取，直到取满或撞上翻页上限 | `shape=paginated` + `reported_total` + `pages_fetched` |
| 认不出 | HTML 错误页、`{"ok":true}`、JSON 字符串 | **不猜**：报来源受限，不当成空台次 | 错误码 `SCHEDULING_API_BAD_RESPONSE` |

### 失败路径

| 失败 | 错误码 | 界面可见状态 | 回报什么 | 院内动作 |
|---|---|---|---|---|
| 地址 / 令牌未配 | `SCHEDULING_API_CONFIG` | 来源受限，改走排台每日导出文件 | 缺哪个环境变量 | 补齐 `OR_SCHEDULING_*` |
| 地址不在受信根内 | `SCHEDULING_API_CONFIG` | 来源受限；**请求根本没发出**，令牌不会外泄 | 受信根地址 | 核对 `OR_SCHEDULING_TRUSTED_ROOT` |
| 令牌未通过校验 | `SCHEDULING_API_UNAUTHORIZED` | 需重新授权 | HTTP 状态码 401 | 找厂商重发令牌 |
| 无权读取该排台日 | `SCHEDULING_API_FORBIDDEN` | 无权读取 | HTTP 状态码 403 | 核对账号的科室授权 |
| 接口路径不存在 | `SCHEDULING_API_NOT_FOUND` | 接口路径不存在 | HTTP 状态码 404 | 核对该厂商版本的接口路径 |
| 超时 | `SCHEDULING_API_TIMEOUT` | 来源超时（可重试） | 超时毫秒数 | 稍后重试；连续超时查排台侧负载 |
| 网络中断 | `SCHEDULING_API_NETWORK` | 连不上排台系统（可重试，**自动重试**） | 原始异常 | 查院内网络与代理 |
| 排台侧 5xx | `SCHEDULING_API_SERVER_ERROR` | 排台侧报错（**自动重试**，指数退避） | HTTP 状态码 + 重试次数 | 稍后重试；持续 5xx 找厂商 |
| 响应认不出 | `SCHEDULING_API_BAD_RESPONSE` | 响应认不出 | 响应前 200 字符 | 核对该厂商的响应结构 |
| 关键列改名 | `SCHEDULING_API_COLUMN_MISSING` | 来源受限，该批**整批拒收** | 缺失列名 | 找厂商核对字段名 |
| 当天没有排台 | —— | **空态**（不是错误，不报红） | 空态文案 | 确认当天确实没排台 |

### 自检命令

```bash
npm run rest-adapter -- --date 2026-11-25   # 读当天台次；产物 reports/rest-adapter.json
npm run check:rest-adapter-live             # 端到端真实路径演练（真 HTTP 服务 + 环境变量地址与令牌）
```

---

## 2. `CaseRecord` 字段契约

| 字段 | 类型 | 必填 | 来源列候选（中文） | 来源列候选（英文） | 归一化规则 | 缺失时的降级 |
|---|---|---|---|---|---|---|
| `case_id` | string | ✔ **关键** | 台次号、手术台次号、排台号、排台台次号、手术台次 | `case_id` / `caseId` / `caseID` | 去首尾空白；空串 → 空 | 该列整批缺 → **整批拒收**；该行缺 → 该行降级（`CASE_ROW_MISSING_FIELD`） |
| `encounter_no` | string | ✔ **关键** | 住院号、就诊号、住院流水号、病例号 | `encounter_no` / `encounterNo` / `encounter_id` | 去首尾空白 | 同上 |
| `patient_id` | string | ✔ | 患者标识、患者 ID、患者标识号、住院标识 | `patient_id` / `patientId` | 去首尾空白 | 该行降级；归档侧 PatientID 对不上时由绑定层判歧义（**不自动绑定**） |
| `dept_code` | string | ✔ | 科室编码、科室代码、手术科室、科室 | `dept_code` / `deptCode` | **去全部空白 + 大写**（`" OR THO "` → `ORTHO`） | 该行降级 |
| `operation_level` | string | ✔ | 手术级别、手术等级、台级别、级别 | `operation_level` / `operationLevel` | 去首尾空白 | 该行降级 |
| `body_part` | string | ✔ | 手术部位、部位编码、手术部位编码、部位 | `body_part` / `bodyPart` / `operative_site` | **去全部空白 + 大写** | 该行降级 |
| `scheduled_at` | string (ISO8601) | ✔ **关键** | 排台时间、计划手术时间、手术时间、台次时间 | `scheduled_at` / `scheduledAt` / `operation_time` | 统一为 `YYYY-MM-DDTHH:mm:ss+08:00`（见 §4） | 该列整批缺 → **整批拒收**；该行解析不出 → 该行降级（`CASE_ROW_BAD_TIME`） |
| `surgeon_code` | string | ✔ | 术者代码、术者工号、主刀医师工号、主刀代码、术者编码 | `surgeon_code` / `surgeonCode` | 去首尾空白 | 该行降级 |
| `surgeon_name` | string | ✔ | 术者姓名、主刀医师、术者、手术医师 | `surgeon_name` / `surgeonName` | 去首尾空白 | 该行降级 |
| `patient_name` | string | ✖ | 患者姓名、患者名称、姓名 | `patient_name` / `patientName` | 去首尾空白；**空串 → 没有** | 不降级；明细默认不导出（R7） |
| `status` | enum | ✔ **关键** | 台次状态、排台状态、手术状态、状态 | `status` / `case_status` / `caseStatus` | 归一到四态（见 §3） | 该列整批缺 → **整批拒收**；该行值不认识 → 该行降级（`CASE_ROW_BAD_STATUS`，**不猜**） |

**关键列**指「没有它就认不出这是哪台手术」的列：`case_id` / `encounter_no` / `scheduled_at` / `status`。
关键列**整批缺** → 整批拒收；关键列**某一行缺** → 该行降级。

---

## 3. 台次状态归一

只认 spec.md §2.5 的四态与常见中文写法，**认不出来就降级，不硬塞、不猜**：

| 归一后 | 接受的写法 |
|---|---|
| `scheduled` | `scheduled`、`已排台`、`排台`、`待手术` |
| `in_progress` | `in_progress`、`进行中`、`手术中` |
| `confirmed` | `confirmed`、`已确认` |
| `cancelled` | `cancelled`、`已取消`、`取消` |

英文写法大小写不敏感（`SCHEDULED` → `scheduled`）。
其余取值（例如「已完成」）不在四态里，该行降级并回报 `CASE_ROW_BAD_STATUS`。

---

## 4. 时间归一

排台时间一律归一成 **带 `+08:00` 时区的 ISO8601**（`2026-11-25T08:30:00+08:00`），
理由是后续所有「今天 / 本周」的排台分组、幂等键与写回体都按这一个时刻算。

| 源里写法 | 归一后 | 说明 |
|---|---|---|
| `2026-11-25 08:30` | `2026-11-25T08:30:00+08:00` | 墙上时间，按院内本地时区理解 |
| `2026/11/25 08:30:15` | `2026-11-25T08:30:15+08:00` | 同上 |
| `2026年11月25日 13:45` | `2026-11-25T13:45:00+08:00` | 同上 |
| `2026-11-25` | `2026-11-25T00:00:00+08:00` | 只到日期，按当天零点 |
| `2026-11-25T08:30:00+08:00` | `2026-11-25T08:30:00+08:00` | 带偏移的绝对时刻，换算到 +08:00 |
| `2026-11-25T00:30:00Z` | `2026-11-25T08:30:00+08:00` | UTC 换算到 +08:00 |
| `45658`（Excel 序列号） | `2025-01-01T00:00:00+08:00` | xlsx 导出常见，按 1900 纪元换算 |
| `下周二上午` | — | 解析不出 → 该行降级（`CASE_ROW_BAD_TIME`） |

**墙上时间 vs 绝对时刻**：不带时区的写法是**墙上时间**（这台手术排在 25 号早上八点半），
按 +08:00 直接理解；带 `Z` 或偏移量的是**绝对时刻**，换算到 +08:00 再存。
两种口径混在一张表里是现场常见事（导出列不带时区、接口字段带时区），所以归一时必须分开判。

---

## 5. 失败契约

| 层级 | 触发条件 | 处置 | 回报什么 |
|---|---|---|---|
| **行级** | 一行不是数据行 / 必填字段缺值 / 时间解析不出 / 状态不认识 / 同台次同排台时间重复 | 该行降级，**其余行照常产出** | 行号（1 起；文件投递是工作表实际行号）+ 错误码 + 中文原因 + 已归一出来的字段值 |
| **列级** | 同一行里两个列名归一到同一个规范字段 | 取优先级更高的那个（规范名排最前），**不阻断该行** | 重复列名（`CASE_ROW_DUPLICATE_COLUMN`） |
| **批级** | 关键列（`case_id` / `encounter_no` / `scheduled_at` / `status`）整批缺 | **整批拒收**，本次读到 0 条台次 | 来源名（文件名 / 视图名 / 接口名）+ 缺失列名（`CASE_BATCH_REJECTED`） |

错误码一览：

| 错误码 | 含义 |
|---|---|
| `CASE_ROW_NOT_OBJECT` | 这一行不是数据行 |
| `CASE_ROW_MISSING_FIELD` | 必填字段在这一行没有值 |
| `CASE_ROW_BAD_TIME` | 排台时间解析不出时刻 |
| `CASE_ROW_BAD_STATUS` | 台次状态不在四态里 |
| `CASE_ROW_DUPLICATE` | 同一台次号 + 同一排台时间重复出现 |
| `CASE_ROW_DUPLICATE_COLUMN` | 同一行里两个列名归一到同一字段 |
| `CASE_ROW_BAD_ENCODING` | 这一行有字段按源字符集解不出来（原值已回报，不静默改数据） |
| `CASE_BATCH_REJECTED` | 关键列缺失，整批拒收 |
| `CASE_ALIAS_CONFLICT` | 别名表自身有冲突（实现缺陷，当场抛） |

取数**来源级**错误码（整路不可用 → 来源受限，改走下一个来源；见 §1.1 / §1.2）：

| 错误码 | 形态 | 含义 |
|---|---|---|
| `HIS_SQL_UNAVAILABLE` / `HIS_SQL_TIMEOUT` | 只读视图 | 连不上 / 超时 |
| `HIS_SQL_COLUMN_MISSING` | 只读视图 | 视图关键列改名 |
| `HIS_SQL_PERMISSION_DENIED` | 只读视图 | 只读账号权限不足 |
| `HIS_SQL_VIEW_MISSING` | 只读视图 | 视图或库不存在 |
| `HIS_SQL_AUTH_FAILED` / `HIS_SQL_CONFIG` | 只读视图 | 口令不对 / 连接信息没配全 |
| `FILE_SOURCE_CONFIG` | 文件投递 | 投递目录没配 |
| `FILE_SOURCE_NOT_FOUND` | 文件投递 | 当天没有投递文件 |
| `FILE_SOURCE_UNREADABLE` | 文件投递 | 文件打不开或被截断 |
| `FILE_SOURCE_BAD_CHARSET` | 文件投递 | 字符集认不出（回报第几个字节解不开） |
| `FILE_SOURCE_COLUMN_MISSING` | 文件投递 | 导出表头改了关键列名 |
| `FILE_SOURCE_NO_HEADER` | 文件投递 | 认不出表头 |

**不静默丢**：坏行既不进台次列表、也不从报告里消失——它在 `degraded` 里带着行号和原因。
整批拒收时台次列表是空的，界面必须显示「来源不可用」，不能显示成「今天没有台次」。

---

## 6. conformance 验收口径

同一份脱敏台次样例，分别经三种形态读入，产出的 `CaseRecord` 必须**逐字段相等**。
本轮先用同一批事实的两种列名写法验证管线本身：

```bash
npm run case-adapter
```

产物 `reports/case-adapter.json` 记录：

- `conformance.equal` —— 中文列名与英文列名两种写法的归一结果是否逐字段相等；
- `conformance.differences` —— 不等时的逐字段差异（行号 + 字段 + 两侧取值）；
- `conformance.degraded_equal` —— 两种写法的降级行（行号 / 错误码 / 原因）是否一致；
- `batch_rejection` —— 缺关键列来源的整批拒收实测结果（错误码 + 来源名 + 缺失列名）。

T38 / T39 / T40 三个适配器落地后，同一份脱敏样例须再经三路读入，
逐字段相等才算取数适配层达标。

**T41 已落地**：三路合验由 `npm run test:conformance` 执行，产物落
`reports/adapter-conformance.json`：

- 三份载体（只读视图导出结果 / xlsx 投递件 / 排台接口 JSON）在**源层写法确实不同**
  ——列名中文 vs 英文驼峰、排台时间斜杠日期 / 中文日期 / Excel 序列号 / 带时区 ISO、
  编码带空格且大小写不一、患者姓名分别是空串 / 空单元格 / 字段不存在；
- 归一之后三路**逐字段相等**（`comparison.diffs` 为空），且与手写标准答案
  `tests/conformance/case-facts.json` 一致（`expected_match.matched` 为 true）；
- 差异字段逐个列出并标出**是哪一路不同**（`diffs[].differing_sources`）；
- 三条适配器的失败路径各跑一遍，错误码**两两可区分**
  （`HIS_SQL_UNAVAILABLE` / `HIS_SQL_COLUMN_MISSING` / `FILE_SOURCE_COLUMN_MISSING` /
  `FILE_SOURCE_BAD_CHARSET` / `SCHEDULING_API_TIMEOUT` / `SCHEDULING_API_UNAUTHORIZED`），
  各带徽标与建议动作；任一条不成立则退出码非 0。

夹具说明见 `tests/conformance/README.md`。

---

## 7. 口径边界

- **取数侧**的「病例号」按**就诊 / 住院标识**处理（`encounter_no`）——
  源系统台次表里这一列就是病案号 / 就诊号那一栏。
- **写回侧**的「病例号」指排台系统方案主键（`case_id`，见 `writeback/fieldAliases.ts`）——
  那是排台系统回执字段的写法。

两张表作用域不同：一张读源系统台次表，一张投影排台方案体，不在同一批字段上互换。
每张表内部**不允许**一个列名归一到两个字段（`CASE_ALIAS_CONFLICT` 当场抛）。
