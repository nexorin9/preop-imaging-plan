# 术前影像测量方案系统

> 输入一台待手术台次与该患者的归档影像，输出**每行都带序列 UID 与层号**的术前方案条目；术者本人确认后幂等写回院内排台，器械护士与术前讨论按同一份方案备料与讨论。

骨科主刀医师术前要在归档 CT 上量病灶长短径、定入钉角。今天这件事靠 Excel 方案表 + PPT 截图 + 口头交代完成——**记录不了「这个数来自哪个序列的哪一层」**，改一次方案要重发一遍，器械岗备料时也无从核对尺寸出自哪里。

本系统把台次、归档序列、影像测量、方案条目、术者确认、排台写回串成一条闭环：**量出来的数必须带出处，确认有责任人，写回不重复**。

---

## 适用场景 / 目标岗位

| 岗位 | 什么时候用 | 得到什么 |
|------|------------|----------|
| 骨科主刀医师 | 术前一个工作日，排台已定、影像已归档 | 带序列 UID 与层号的病灶长短径、入钉角方案条目；术者本人确认后写回台次 |
| 器械护士 | 术前备料窗口，按方案卡逐项核对植入型号与尺寸 | 可打印的方案卡：条目、测值、证据粒度与三方签字位，缺项处直接标明 |
| 手术室护士长 | 开台前核对本次台次走到哪一步 | 台次当前状态徽标与方案版本，一眼看出「未开始 / 测量中 / 待确认 / 已写回 / 写回失败」 |
| 骨科主刀医师（早上第一眼） | 打开台次板，确认今天有几台、哪台还没量 | 当天台次列表：每台的徽标、术者、部位与排台时间，顶部写清数据源与最后刷新时间 |
| 科室质控与内审 | 抽检某个台次，或事后追溯某次方案改动 | 界面上「审计调阅」页签给出**倒序审计时间线**（谁 / 何时 / 状态变化 / 依据哪条序列 / 哪一版 / 依据哪条条款）与**方案版本链**（版本 / 状态 / 确认人 / 条目数 / 写回回执）；一条查询也能问出来 |
| 信息科 | 联调归档与排台接口，排查取数异常 | 明确的错误码与降级说明，区分「没有片子」与「归档服务不可达」 |

---

## 能力要点

- **台次板一眼看清今天几台、每台走到哪一步**：台次来自院内三种真实取数形态（只读视图 / 文件投递 / 排台接口），归一成同一份台次事实；每台一个徽标（未开始 / 测量中 / 待确认 / 已写回 / 写回失败 / 已取消），**「已写回」只由排台系统回的真实回执点亮**——查不到回执就显示「写回失败」，绝不显示绿色而实际没写。顶部写清当前数据源与最后成功刷新时间；来源挂了就**保留上一份快照**并标注「数据源不可达（自几点）」，台次不会整块消失。
- **点开台次即调起归档序列**：按住院号检索归档影像，同一份元数据的两种 JSON 形态（按标签的 DICOM JSON 与院内扁平导出）解析结果逐字段相等，归档以 GB18030 投递的序列描述不乱码。
- **在归档影像上直接量**：浏览器里调起该次住院的归档序列与某一层，三种工具（长度两点 / 双向两组点 / 椭圆 ROI 拖拽框）随点随出毫米与角度读数（单位按 DICOM 像素间距换算）；滚轮缩放、拖拽平移，**测量点记在影像像素坐标上，缩放平移之后仍指着同一层同一处**；画到一半可取消，画完可重画——重画产生新版本，**旧版保留可回查**（术前讨论常要翻回「一开始量的是哪一段」）。
- **按科室入路模板排版**：股骨颈 / 股骨粗隆间 / 胫骨平台 / 膝关节 / 肩关节各带自己的视口排版与三步引导（量测 → 核对 → 确认）；部位或手术级别没配上模板时**显式降级为单视口并写明原因**，不假装这台是按标准入路排的。
- **该在哪步量的，只能在那步量**：「核对」「确认」步的测量工具全部置灰并写明「本步不产出新测量」；切到后两步时，每条测量标出是**本步新增**、**其他步骤产生**还是**待核对**，上一版残留不会悄悄混进方案。
- **量出来的数带出处**：每条条目写清序列 UID、实例 UID 与层号，可点回归档；**层号取不到就标「序列级（无层号）」，不假装更精确**。
- **方案条目列是今天量了什么的那张清单**：右侧一列逐条列出参数、数值与单位、序列 UID 与层号、证据粒度与修改次数，**序列 UID 与层号一键复制**（贴进术前讨论底稿）；按台次、按序列、按工具三个下拉随时收窄，筛选口径与 CSV 导出、审计调阅**共用同一套算子**——屏幕上有一条、导出里没有，这种对不上账的事不会发生；**点一行，视口直接跳到那一层**，跳不动时把原因说全（序列不在当前模板 / 归档未就绪 / 缺层号），不留空白画面。
- **口径不替你猜**：同一台次内混用毫米与厘米时显式拦下并写明冲突的两条单位与各自测值，不静默换算；ROI 长短径相等时提示重画。
- **确认层把责任边界摆在明处**：底部确认层写清这一版是哪个台次、几条条目、改过几次、依据哪几条序列；**红底拒判逐条写清「哪条不合规 · 缺什么 · 依据哪份文件哪条条款 · 怎么补」**，黄底提示摆出来但**一条都不拦确认**；当前登录工号不是本台次术者时按钮置灰并写清「谁不是谁」（R3 依据可展开），**没带第二种身份标识（患者标识）时确认入口干脆不出现**（R5），只说清缺哪一种标识；确认通过才落一行确认审计并进写回队列，界面按真实回执切「写回中 / 已写回 / 写回失败」，挂了给错误码与重试入口——条目一条未丢。
- **台次状态只有一条推法**：待开始 → 进行中 → 已确认（另有已取消），16 种状态组合逐条写明能不能推、为什么不能推；「已确认」只认真实写回回执，手工点不动，非法跳转一律拒绝且库里的状态一行不改，谁在何时推的一查就有。
- **写回不重复也不丢**：幂等键 `plan/{case_id}/{plan_version}` + 退避重试队列——排台系统挂不上就按 **1 秒 / 4 秒 / 16 秒**退避重投（最多 3 次，每次带同一把幂等键，不会产生第二份方案），三次退避用尽仍未挂上就进死信、条目一条不丢等人重放；队列终态回写方案状态，「已挂回台次」只认真回执。
- **审计链一条查得出来，导出默认脱敏**：审计表**只追加**（表上挂了触发器，`UPDATE` / `DELETE` 一律被挡），业务动作与审计行**同事务**落库——审计写不进去，动作整体回滚，不留「只有一半有审计的动作」。界面「审计调阅」页签按**倒序**列动作（调阅的人问得最多的是「最近发生了什么」），每行带触发人、状态变化、**依据哪条序列（可点回定位串）**、哪一版、依据哪条条款；方案版本链把「这一版是谁确认的、挂回去没有」摆在一张表上。导出侧**三处共用同一张字段白名单与同一个闸门**（方案卡 / 测量 CSV / 审计导出）：默认只含 UID、测值与参数名，姓名与住院号**必须显式勾选并留一行审计**（谁点的、什么时候、勾了哪些字段、为什么），**勾了但拿不出留痕的授权照样不放行**——留不下痕的勾选不算勾选。
- **归档不可达时看得见**：401 / 403 / 404 / 超时 / 实例数不足各有独立错误码与降级文案，不会一律显示成「暂无影像」，把系统故障伪装成没有片子。
- **条款判一遍，红底黄底分得清**：写回前按 R1 / R3 / R5 / R7 / R9 判一次，不合规**不发出请求**（红底）；另外四条按 R2 / R4 / R6 / R8 给**提示**（黄底）——术前讨论结论记进病历了没有、手术医嘱是不是先开了、方案卡三方签名字段位齐不齐、本台次级别在不在授权目录里；**提示一条都不拦流程**，授权目录没配就说「不适用」，不拿自己的配置缺失去说科室不合规。
- **结论说了一定能在病历里找到**：术前讨论结论按院内契约写回病历接口，回执里的 `consult_note_id` 拿回来才算记入；接口在忙或回执缺凭据，结论进待写队列、界面标「待写」，**术者照常确认方案、台次照常开**。
- **方案卡是一张能直接打印的纸**：抬头（台次号 / 术者 / 部位 / 级别 / 排台时间）、条目表（每行带证据粒度徽标与「序列 UID · 层号」，等宽可点击复制）、三方签名字段位（术者 / 器械护士 / 巡回护士），打印样式按 A4 版心走——**工具条与按钮不上纸、条目行不跨页断开、表头每页重复**；页脚写清「另存为 PDF」的四步操作与打印后要核对的三处。**默认脱敏**：只含 UID、测值与参数名，术者姓名与住院号不在这张纸上；确实要带（比如随卡附住院号）得在页面上显式勾选，**这一版会留一行审计**（谁、何时、哪一版、带了哪些字段）。三方签字位缺位给一条黄底提示（R6：手术安全核查表须随方案卡纳入病历），**缺位不拦导出**——签字位可先留空，打印后手签亦可。
- **接得上、看得见、交接得走**：一条 `npm run doctor` 做完部署自检——环境变量缺哪几个、归档与排台通不通、库结构全不全、写回队列有没有积压、端口占没占、磁盘余量够不够，**逐项给结论并附「怎么办」**（缺配置时退出码非 0，可直接用在部署脚本里）；`/healthz` 恒回 200 并带上「库可写 / 结构落后几版 / 队列积压与死信 / 最近一次成功取数时刻」四段事实，下游挂了也不让这个端点跟着变红；容器与 systemd 均以非 root 运行、只监听内网地址、凭据只从环境变量读。
- **省下的时间有实测数字兜底，但只报测到的那部分**：本产品**机器侧**（检索 → 排版 → 测量 → 确认 → 写回五段）实测中位 **6.6 毫秒/台**（5 例台次 × 5 轮取中位，落 `reports/benchmark.json`）；**人工侧**（术者在归档工作站上找序列 + 选切面 + 量尺寸 + 写方案 + 口头交代）的采集包已就位（`tests/bench/baseline.json` + `docs/bench-collection.md`），**本轮尚未采集**——立项时那句「40 分钟压到 6 分钟」因此仍是**估算**，本系统不拿它当结论对外说。人工基线与术者操作节拍由科室按规程采完，`npm run bench:compare` 会自动把估算换成实测。

---

## 快速开始

### 依赖

- Node.js **≥ 22.6**（竖切链路直接用 Node 内置的 TypeScript 类型剥离执行，**零第三方依赖**，`npm install` 也不会装任何东西）
- 容器镜像基线同为 **Node 22**（`Dockerfile`）：库文件用 Node 内置的 `node:sqlite`，该模块自 **Node 22.5** 起才提供，Node 18 起不来（详见 `docs/deploy.md`）
- 测量记录落库用 Node 内置的 `node:sqlite`（**不引入第三方依赖**），单文件库默认写在 `data/preop-imaging-plan.db`，可用 `PREOP_DB_PATH` 改指；不配库也能跑通竖切

### 安装

```bash
git clone <仓库地址>            # 或直接解压交付包
cd preop-imaging-plan
npm install                      # 当前阶段无第三方依赖，此步为后续接入预留
```

### 配置

复制 `.env.example` 为 `.env` 并按院内实际情况填写。**所有凭据只从环境变量读，不入库、不入日志**：

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `DICOMWEB_BASE_URL` | 空 | 归档影像服务根地址，如 `https://archive.internal.example/dicom-web` |
| `DICOMWEB_TOKEN` | 空 | 归档访问令牌（Bearer），只在发往受信根时附带 |
| `OR_SCHEDULING_BASE_URL` | 空 | 院内排台系统根地址 |
| `OR_SCHEDULING_TOKEN` | 空 | 排台接口令牌（Bearer），只在发往受信根时附带 |
| `OR_SCHEDULING_TRUSTED_ROOT` | 空 | 受信排台根；留空时取 `OR_SCHEDULING_BASE_URL` 的 origin，令牌只发往同源地址 |
| `OR_SCHEDULING_TIMEOUT_MS` | `8000` | 写回请求超时（毫秒），超时抛 `WRITEBACK_TIMEOUT` 而非挂起 |
| `CONSULT_NOTES_BASE_URL` | 空 | 院内病历 / 术前讨论接口根地址（术前讨论结论记入病历用） |
| `CONSULT_NOTES_TOKEN` | 空 | 病历接口令牌（Bearer），只在发往受信根时附带 |
| `CONSULT_NOTES_TRUSTED_ROOT` | 空 | 受信根；留空时取 `CONSULT_NOTES_BASE_URL` 的 origin，令牌只发往同源地址 |
| `CONSULT_NOTES_TIMEOUT_MS` | `8000` | 结论回写超时（毫秒），超时进待写队列而不挂起 |
| `HIS_DB_HOST` / `HIS_DB_PORT` / `HIS_DB_NAME` | 空 | HIS / 手麻只读视图 `v_or_case` 的连接信息（只读账号） |
| `HIS_DB_USER` / `HIS_DB_PASSWORD` | 空 | 只读账号凭据；密码只从环境变量读 |
| `HIS_DB_VIEW` | `v_or_case` | 只读视图名；只允许字母 / 数字 / 下划线 |
| `HIS_DB_CHARSET` | `utf8mb4` | 客户端与结果集字符集；老库多为 `gbk` / `gb18030`，连接后显式 `SET NAMES` |
| `HIS_DB_TIMEOUT_MS` | `8000` | 只读视图连接与语句超时（毫秒），超时抛 `HIS_SQL_TIMEOUT` 而非挂起 |
| `SCHEDULING_FILE_DIR` | `data/scheduling-inbox` | 排台每日导出的**文件投递目录**（共享目录 / SFTP 落地目录）；文件名约定 `<前缀>_<YYYY-MM-DD>[_<院区>].xlsx` |
| `SCHEDULING_FILE_CAMPUS` | 空 | 院区筛选；留空表示当天下所有院区的文件都读 |
| `SCHEDULING_FILE_SHEET` | 空 | 指定工作表名；留空表示自动选「认出的台次列最多的那张表」 |
| `SCHEDULING_FILE_HEADER_SCAN` | `20` | 表头扫描行数（前 N 行里找表头） |
| `SCHEDULING_FILE_INHERIT_CASE_ID` | `1` | 台次号列留空时是否继承上一非空值（只在住院号一致时才继承） |
| `PORT` | `8787` | 本地服务监听端口 |
| `PREOP_HOST` | `127.0.0.1` | 监听地址：默认只绑回环地址（院内机上只有本机能访问）；容器内须改成 `0.0.0.0`，宿主机侧仍用 `127.0.0.1:端口` 的发布方式挡住外网 |
| `PREOP_INBOUND_MODE` | `callback` | 入站变更通道：`callback`（排台系统回调本服务）或 `poll`（本服务轮询排台接口）；**两者不同时生效**，改完要重启服务 |
| `DICOMWEB_TIMEOUT_MS` | `8000` | 归档出站请求超时（毫秒），超时抛 `DICOMWEB_TIMEOUT` 而非挂起 |
| `PREOP_DB_PATH` | `data/preop-imaging-plan.db` | 测量记录 SQLite 单文件路径（Node 内置 `node:sqlite`，不引入第三方依赖）；留空则用内存库 |
| `WRITEBACK_RETRY_BASE_MS` | `1000` | 写回队列**首次退避**的等待时长（毫秒）；第 n 次退避 = 本值 × `WRITEBACK_RETRY_FACTOR`^(n-1) |
| `WRITEBACK_RETRY_FACTOR` | `4` | 写回队列的退避倍数（默认 1s → 4s → 16s）；留空用默认值 |
| `WRITEBACK_MAX_RETRIES` | `3` | 写回队列的重试上限（不含首次投递）；退避用尽后本版进死信，条目保留等人工重放 |

```bash
cp .env.example .env
```

**手上没有 PACS 也能看一眼界面**（仅本机演示用，合成数据，不是产品的对接面）：

```bash
node scripts/dev-archive-stub.mjs --port 8799        # 本机演示用归档替身（合成影像，无患者信息）
SCHEDULING_FILE_DIR=tests/conformance \
DICOMWEB_BASE_URL=http://127.0.0.1:8799/dicom-web \
DICOMWEB_TOKEN=demo-token npm start                  # 起服务，浏览器打开 http://127.0.0.1:8787/
```

真实部署时 `DICOMWEB_BASE_URL` / `DICOMWEB_TOKEN` 指向院内 PACS，**凭据只从环境变量读，且只发往受信归档根**；上面的替身只在本机演示与截图取证时用。

配置填完之后先跑一遍自检（缺什么、怎么补，逐项写清）：

```bash
npm run doctor                    # 部署自检：环境变量 / 归档与排台连通性 / 库结构 / 队列积压 / 端口 / 磁盘
npm run doctor -- --skip-network  # 离线自检：不发出站请求
```

部署到院内机的完整步骤（systemd / PM2 / Docker Compose 三选一、环境变量来源、备份与升级、排障手册）见 **`docs/deploy.md`**。

### 构建与验证

```bash
npm test                                   # 单元测试（几何算子、元数据解析、方案条目构建）
npm run slice -- tests/samples/case-sample.json   # 竖切：台次样例 → 方案条目 CSV
cat out/plan-entries.csv                    # 核对产物：每行带序列 UID 与层号
```

### 主命令速查

```bash
npm run slice -- <台次样例文件>    # 竖切：跑通「台次 → 测量 → 方案条目」并落 CSV
npm test                           # 单元测试
npm run doctor                    # 部署自检：环境变量 / 归档与排台连通性 / 库结构 / 队列积压 / 端口，逐项给结论与「怎么办」，落 reports/doctor.json
npm run doctor -- --skip-network  # 离线自检：不发出站请求，只查配置、库结构、队列、端口与磁盘
npm run bench                      # 竖切链路耗时基准，落 reports/bench-slice.json
npm run bench:e2e                 # 产品侧端到端基准：同一批 5 例台次真跑「检索→排版→测量→确认→写回」五段分段计时，落 reports/benchmark.json
npm run bench:baseline            # 人工基线采集包校验与汇总：来源不明的数字当场拒，落 reports/baseline-summary.json
npm run bench:compare             # 人工基线 × 本产品同口径对拍，落 reports/benchmark.md 与 docs/benchmark.md
npm run hanging -- --body-part FEMUR_NECK --level 3 --dept ORTHO   # 按部位与级别解析科室入路模板（阶段 / 步骤 / 视口）
npm run measure -- tests/samples/case-sample.json   # 测量记录 schema 自检：测值可重算 + 单位口径一致性命中
npm run store -- tests/samples/case-sample.json     # 测量记录落库：新增→修改→撤销→跳转定位，落 reports/measurement-store.json
npm run jump -- --measurement M001                  # 测量跳转定位：跳到哪一层 / 跳不动时写清原因，落 reports/measurement-jump.json
npm run plan-card                                  # 术前影像方案卡：HTML + JSON，每行带证据粒度与序列引用
npm run export                                     # 测量导出 CSV（UTF-8 BOM，Excel 直接打开），落 out/measurements-export.csv
npm run archive -- --case-id TK20261124001        # 产物归档：方案卡 + 条目 CSV + 审计包 + 清单成套落到 reports/exports/<台次号>/v<版本号>/，并逐行对账 + 脱敏扫描
npm run binding                                   # 四级实体绑定链：台次→检查→序列→实例逐级状态 + 身份查对，落 reports/binding-chain.json
npm run case-state -- --case-id TK20261124001     # 台次状态机：当前状态 + 现在还能推进到哪 + 状态历史（谁在何时推的），落 reports/case-state.json
npm run plan-state -- --case-id TK20261124001 --plan-version 1   # 方案状态机：这一版走到哪一步 + 还能往前推吗 + 谁推的，落 reports/plan-state.json
npm run plan-version -- --case-id TK20261124001        # 方案版本链：改了几版、当前是哪一版、这一版比上一版改了什么，落 reports/plan-version.json
npm run plan-version -- --case-id TK20261124001 --cancel            # 撤销当前版（以更高版本表达，旧版本保留可回查）
npm run idempotency -- --case-id TK20261124001   # 幂等去重：提交一版 + 原样重投一次，回放首次结果不新建第二份，落 reports/idempotency.json
npm run audit -- --case-id TK20261124001        # 状态迁移审计：提交→待确认→术者确认→写回→导出整条链落一行行审计，落 reports/audit-trail.json
npm run export-consent -- --case-id TK20261124001 --actor D0017 --fields surgeon_name,encounter_no --reason "术前讨论核对住院号"   # 显式勾选导出含姓名与住院号（落一行审计），落 reports/export-consent.json
npm run writeback -- --plan tests/samples/plan-sample-cn.json   # 写回院内排台：真发一次 POST /api/v1/surgery-plans（带幂等键），回显回执号
npm run writeback -- --dry-run                  # 写回干跑：只打将要发出的请求（令牌打码）与请求体，不发出
npm run rules                                  # 条款硬拒判闸口：R1/R3/R5/R7/R9 逐条判定（只判不发），落 reports/rules-gate.json
npm run check:rules-gate-live                  # 闸口端到端演练：合规方案放行（排台侧收到 1 次请求）、不合规方案拒判（排台侧收到 0 次）
npm run rules-hints                             # 条款提示组 R2/R4/R6/R8 逐条判定 + 红底/黄底分流，落 reports/prompt-rules.json
npm run consult-note -- --dry-run               # 术前讨论结论回写干跑：只装配请求体（令牌打码），不发出
npm run consult-note                            # 术前讨论结论回写：真发一次 POST /api/v1/consult-notes，回显 consult_note_id
npm run check:consult-note-live                 # 结论回写端到端演练：成功落台账 / 缺凭据进队列 / 500 进队列 / 409 幂等 / 受信根外不发请求
npm run writeback-receipts        # 写回回执分类口径表：2xx/4xx/409/5xx/网络中断各自落到哪个徽标与队列去向，落 reports/writeback-receipts.json
npm run writeback-queue -- --plan tests/samples/plan-sample.json --run   # 写回重投队列：入队 + 跑一轮投递（挂不上就按 1s/4s/16s 退避重投），落 reports/writeback-queue.json
npm run writeback-queue -- --list  # 只看队列现状：待投递 / 投递中 / 已挂回 / 死信各几条
npm run replay-writeback -- --list  # 只看死信：超次未写回的条目（台次 / 版本 / 最后错误码 / 重试次数 / 时间）
npm run replay-writeback -- --case TK20261124001 --actor D0099 --patient-id P0001   # 人工重放：先按 R1/R3/R5/R7 复检，再用同一把幂等键重投
npm run test:writeback              # 写回安全回归四类事故：同键并发 / 中断续跑 / 重复投递 / 回执一致性（含真实进程演练）
npm run report:writeback-safety     # 写回安全回归报告：四类场景 → 断言 → 实测结果，落 reports/writeback-safety.md
npm run report:geometry            # 几何算子边界用例集：21 条用例的用例数与失败数，落 reports/geometry-cases.json
npm run gen:dataset -- --offline   # 规模压测集：2000 条归档实例元数据 + 5000 条测量记录，同种子逐字节一致，断网可跑
npm run eval:gold:stress             # 压力集只跑鲁棒性（不判分）：报告里没有 precision / recall 字段，落 reports/stress-eval.json
npm run test:conformance    # 回归一：三路取数（只读视图 / 文件投递 / 排台接口）读同一份台次事实，逐字段相等
npm run test:gold           # 回归二：金标准对拍，precision / recall / 拒判率三个数写进 reports/gold-matrix.json
npm run test:failures       # 回归三：失败路径（归档挂了 / 令牌过期 / 排台 5xx / 网络断了…），服务不 500、数据不被静默改写
npm run test:regression     # 三套回归一起跑，落 reports/regression.md
npm run rule-matrix                # 规则矩阵：规则号/依据文件/文号/条款/算子/可判定性/命中数/误判数/生效状态，落 reports/rule-matrix.csv
npm run rule-recall -- --case TK20261124001 --plan-version 1   # 判据版本回看：这一版当时按哪版规则判的（版本号 + 当时的判据集合）
npm run case-adapter                 # 台次取数归一：中文列名与英文列名两种写法逐字段比对 + 缺关键列整批拒收，落 reports/case-adapter.json
npm run sql-adapter -- --date 2026-11-25   # 台次取数：真连院内只读视图（连接信息只从环境变量读），落 reports/sql-adapter.json
npm run check:sql-adapter-live       # 只读视图端到端真实路径演练：真实协议 + 环境变量凭据，四条失败路径各自落地
npm run file-adapter -- --date 2026-11-25   # 台次取数：读排台每日导出的 xlsx 投递文件（投递目录只从环境变量读），落 reports/file-adapter.json
npm run check:file-adapter-live     # 文件投递端到端真实路径演练：真 xlsx 文件 + 环境变量投递目录，五条路径各自落地
npm run seed:confirm-demo             # 播种确认层演示数据：真测量 + 两版方案（第 1 版含待补条目 / 第 2 版只含已绑定条目）
npm run check:confirm-panel-live      # 确认层端到端真实路径演练：术者本人确认出站 1 次（带凭据与幂等键），非术者 / 缺身份标识 / 条款拒判一律 0 次
npm run capture:confirm-panel         # 采集确认层的真实运行截图（可确认 / R1 拒判 / 非术者置灰 / 未开放入口），落 docs/screenshots/
npm start                          # 起常驻服务；浏览器打开 http://127.0.0.1:8787/ 进入台次板界面
```

---

## 命令 / API / 配置说明

### 关键配置项

凭据类变量**一律只从环境变量读取**；`.env.example` 只列变量名不列值；出站请求日志默认脱敏 token。最常用的几项：

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `DICOMWEB_BASE_URL` | 空 | 归档影像服务根地址（QIDO-RS / WADO-RS 挂在这下面） |
| `DICOMWEB_TOKEN` | 空 | 归档访问令牌（Bearer），**只在发往受信归档根时**才随请求带出 |
| `OR_SCHEDULING_BASE_URL` | 空 | 院内排台系统根地址（读台次、写回方案都打这里） |
| `OR_SCHEDULING_TOKEN` | 空 | 排台接口令牌（Bearer），只在发往受信排台根时附带 |
| `HIS_DB_HOST` / `HIS_DB_PORT` / `HIS_DB_NAME` / `HIS_DB_USER` / `HIS_DB_PASSWORD` | 空 | 院内只读视图 `v_or_case` 的连接信息与只读账号；**口令只从环境变量读**，不接受命令行传口令 |
| `PORT` | `8787` | 本地服务监听端口（默认只绑 `127.0.0.1`，院内机上只有本机能访问） |

完整变量清单（含 `CONSULT_NOTES_*` 结论回写、`SCHEDULING_FILE_*` 文件投递、`PREOP_INBOUND_MODE` 入站通道、写回退避参数等）见上方「### 配置」小节的表格。

### CLI 子命令 / 接口端点

| 命令或路径 | 用途 | 关键参数 |
|------------|------|----------|
| `npm run slice -- <file>` | 竖切：读台次样例 + 归档样例，产出方案条目 CSV | `--series <file>` 指定归档样例；`--out <file>` 指定产物路径（默认 `out/plan-entries.csv`） |
| `npm test` | 单元测试（元数据两种形状、几何算子、条目构建与降级） | 无 |
| `npm run doctor` | **部署自检**：逐项给结论与修复建议——环境变量齐备性、归档与排台连通性、库结构与写权限、写回队列积压、入站通道、监听端口、磁盘余量；落 `reports/doctor.json`，**有阻断项退出码 1**（可直接用在部署脚本里判断） | `--db <file>`（默认 `PREOP_DB_PATH` 或 `data/preop-imaging-plan.db`）、`--out <file>`（默认 `reports/doctor.json`）、`--port <n>`（默认 `PORT` 或 8787）、`--skip-network`（离线自检，不发出站请求） |
| `npm run bench` | 竖切链路耗时基准 | `--iterations <n>`、`--case <file>`、`--mode slice\|e2e`（`e2e` 复用端到端测量脚本，落 `reports/benchmark.json`）、`--out <file>` |
| `npm run bench:e2e` | 产品侧端到端基准：5 例台次真跑「检索 → 排版 → 测量 → 确认 → 写回」五段（检索与写回走真实 HTTP，凭据从环境变量读），分段计时取中位，落 `reports/benchmark.json`；**只量机器处理耗时，不含术者操作节拍** | `--iterations <n>`（默认 5 轮）、`--out <file>`（默认 `reports/benchmark.json`） |
| `npm run bench:baseline` | 人工基线采集包校验与汇总：口径 / 台次样本 / 采集者记录行逐项校验，来源不明或缺采集时间的数字当场拒绝；采够了才给均值，采不够明写「未达统计量」 | `--out <file>`（默认 `reports/baseline-summary.json`）、`--strict`（未达统计量时退出码 1，供 CI 卡口径） |
| `npm run bench:compare` | 人工基线 × 本产品同口径对拍：口径对照、两组数字、每台省多少分钟、与立项估算的差距，落 `reports/benchmark.md` 与 `docs/benchmark.md` | `--report-out <file>`（默认 `reports/benchmark.md`）、`--docs-out <file>`（默认 `docs/benchmark.md`） |
| `npm run hanging -- --body-part <部位>` | 按部位编码与手术级别解析科室入路模板：阶段 / 步骤 / 视口 / 降级原因 / 工具可用性矩阵 / 三步回放，落 JSON 报告 | `--body-part <编码或中文名>`、`--level <级别>`、`--dept <科室编码>`、`--case <台次样例>`（回放用测量记录）、`--step-entered-at <ISO>`（回放的本步进入时刻）、`--out <file>`（默认 `reports/hanging-template.json`） |
| `npm run measure -- <测量样例>` | 测量记录 schema 自检：按 schema 重建每条记录、跑几何算子出测值、逐条校验，并判定台次内单位口径是否一致（混用即显式失败，不静默换算） | 样例文件（默认 `tests/samples/case-sample.json`）、`--out <file>`（默认 `reports/measurement-schema.json`） |
| `npm run store -- <台次样例>` | 测量记录落库演练：把测量写进 SQLite，走「新增 → 修改（版本递增）→ 撤销（软删除）→ 跳转定位」，并打印事件流与每条的定位精度 | 样例文件（默认 `tests/samples/case-sample.json`）、`--db <file>`（默认 `data/preop-imaging-plan.db`，也可用环境变量 `PREOP_DB_PATH` 指定）、`--out <file>`（默认 `reports/measurement-store.json`） |
| `npm run jump -- --measurement <测量标识>` | 测量跳转定位：给出该条测量能定位到哪一层、当前模板里有没有对应视口、层号是否越界；跳不动时写清原因与建议动作 | `--measurement <id>`（必填）、`--case <台次样例>`、`--body-part <部位>`、`--level <级别>`、`--dept <科室编码>`、`--step <步骤 id>`、`--out <file>`（默认 `reports/measurement-jump.json`） |
| `npm run plan-card` | 术前影像方案卡：抬头 + 条目表（每行带证据粒度与序列·层引用）+ 三方签名字段位，落 HTML 与 JSON 两份 | `--case <台次样例>`、`--plan-version <n>`、`--html-out <file>`（默认 `reports/plan-card.html`）、`--json-out <file>`（默认 `reports/plan-card.json`） |
| `npm run plan-card-export` | **方案卡导出页（可打印的那一张）**：落一份**自带样式与脚本**的 HTML 文件（拷到别的电脑上照样打得出来）+ 一份清单（文件名 / 字节数 / 脱敏模式 / R6 结论 / 缺失签字位）；默认脱敏，`--include-identifiable` 才带姓名与住院号并留审计 | `--case <台次样例>`、`--plan-version <n>`（默认 1）、`--out <目录>`（默认 `out/`）、`--report <file>`（默认 `reports/plan-card-export.json`）、`--include-identifiable`、`--actor <工号>`、`--signature-role <角色>`（可重复，用于演示签字位齐备的形态） |
| `npm run export` | 测量导出 CSV：按台次筛出测量，落一份 **UTF-8 BOM** 的表格（Excel 打开中文不乱码），列序固定 12 列；附自检报告（行数 / BOM / R7 白名单） | `--case <台次样例>`（默认 `tests/samples/case-sample.json`）、`--db <file>` + `--case-id <台次号>`（从真实测量库导）、`--out <file>`（默认 `out/measurements-export.csv`）、`--report <file>`（默认 `reports/measurement-export.json`） |
| `npm run archive -- --case-id <台次号>` | **产物归档包**：把这一版交出去的全套东西收进 `reports/exports/<台次号>/v<版本号>/`——方案卡 HTML（样式是并排的兄弟文件，整目录拷走照样打得出来）+ 方案条目 CSV（与卡同源）+ 审计包 JSON（条目 / 写回回执 / 审计流水 / 元数据快照）+ 清单 JSON（字节数 + 指纹 + 脱敏状态 + 核对面）；**方案卡与 CSV 逐行对不上或产物漏出患者信息时退出码非 0** | `--case-id <台次号>`（必填）、`--plan-version <n>`（默认 1）、`--db <file>`（取库里那一版的条目 / 审计流水 / 写回队列）、`--out <目录>`（默认 `reports/exports`）、`--case <台次样例>`、`--series <归档样例>`、`--include-identifiable`、`--actor <工号>` |
| `npm run binding` | 四级实体绑定链：逐级给出「已绑定 / 缺失 / 歧义」状态与中文说明；身份查对不通过时产出候选序列与「待人工指定」清单（不做模糊命中） | `--case <台次样例>`、`--series <归档样例>`、`--measurement <测量标识>`（只看一条）、`--out <file>`（默认 `reports/binding-chain.json`） |
| `npm run case-state -- --case-id <台次号>` | 台次状态机：查当前状态、现在还能推进到哪、状态历史（谁在何时把它推到哪一步）；带 `--to` 时按事实推进一次，非法跳转一律拒绝且**库里的状态一行不动** | `--case-id <台次号>`（必填）、`--to <状态>`（`scheduled`/`in_progress`/`confirmed`/`cancelled`）、`--trigger <触发条件>`、`--role <角色>`（`surgeon`/`nurse`/`scheduler`/`system`）、`--actor <工号>`、`--receipt-code <回执码>`（置为「已确认」必填）、`--idempotency-key <幂等键>`、`--db <file>`、`--out <file>`（默认 `reports/case-state.json`） |
| `npm run plan-state -- --case-id <台次号> --plan-version <n>` | 方案状态机：查这一版走到哪一步、现在还能推进到哪、状态历史（谁在何时把它推到哪一步）；带 `--to` 时按事实推进一次，非法跳转一律拒绝且**库里的状态一行不动** | `--case-id <台次号>`（必填）、`--plan-version <n>`（默认 1）、`--to <状态>`（`draft`/`pending_confirm`/`written_back`/`write_failed`/`cancelled`）、`--trigger <触发条件>`、`--role <角色>`（`surgeon`/`scheduler`/`system`）、`--actor <工号>`、`--receipt-code <回执码>`（置为「已写回」必填）、`--http-status <响应码>`（2xx 与 409 才算已写回）、`--confirmed-by <术者工号>`、`--attempt <重试次数>`、`--idempotency-key <幂等键>`、`--db <file>`、`--out <file>`（默认 `reports/plan-state.json`） |
| `npm run plan-version -- --case-id <台次号>` | 方案版本链：列出版本链（每版状态 / 条目数 / 谁提交 / 备注）+ 当前版本指针 + 链完整性体检（连续 / 唯一 / 撤销指向合法）；带 `--submit` 提交一版，带 `--cancel` 以更高版本表达撤销，带 `--from N --to M` 对比两版差异 | `--case-id <台次号>`（必填）、`--submit`、`--cancel`、`--plan-version <n>`（缺省取链上的下一个）、`--cancel-target <n>`（被撤销的版本，缺省取当前版）、`--from <n>`、`--to <n>`、`--actor <工号>`、`--note <备注>`、`--case <台次样例>`、`--db <file>`、`--out <file>`（默认 `reports/plan-version.json`） |
| `npm run report:geometry` | 几何算子边界用例集：跑完点重合 / 零长度线段 / 单点输入 / 负坐标 / 三点共线 / 退化 ROI / 坐标越界七类边界，落用例数与失败数 | 无（产物固定 `reports/geometry-cases.json`；有未达预期用例时退出码 1） |
| `npm run idempotency -- --case-id <台次号>` | 幂等键与重复提交去重：提交一版后**原样重投一次**，验证同键重投回放首次结果（含首次的回执码与确认时间）而不新建第二份；查这一台次的幂等台账 | `--case-id <台次号>`（必填）、`--key <幂等键>`（演示「键不接受自由指定」，带错键当场拒并退出码 1）、`--plan-version <n>`、`--actor <工号>`、`--db <file>`（默认 `data/idempotency-demo.db`）、`--out <file>`（默认 `reports/idempotency.json`） |
| `npm run audit -- --case-id <台次号>` | 状态迁移审计：走一遍真实业务动作（提交版本 → 待确认 → 术者本人确认 → 写回拿到回执 → 导出），把「谁 / 何时 / 依据哪条序列 / 哪一版」逐行落进只追加的审计表，再按台次读回可读视图 | `--case-id <台次号>`（必填）、`--plan-version <n>`（默认 1）、`--actor <工号>`（默认 D0017）、`--receipt-code <回执码>`、`--http-status <响应码>`（2xx 与 409 才算写回成功）、`--db <file>`、`--out <file>`（默认 `reports/audit-trail.json`） |
| `npm run export-consent -- --case-id <台次号>` | **导出含明细的显式勾选（R7）**：落一次授权（谁点的、什么时候、勾了哪些字段、为什么），**同一事务里写一行审计**——勾选动作本身要留痕；没接审计台账时整次勾选不成立 | `--case-id <台次号>`（必填）、`--actor <工号>`（必填，缺了退出码 1）、`--fields <字段,逗号分隔>`（必填，如 `surgeon_name,encounter_no`）、`--reason <理由>`、`--ttl <分钟>`（默认 30）、`--db <file>`、`--out <file>`（默认 `reports/export-consent.json`） |
| `npm run gen:dataset` | 规模压测集生成器：生成归档实例元数据（两种 JSON 形状并存）与测量记录（含缺层号 / 单位冲突 / 越界坐标 / 重复 ID 等脏点），同种子两次运行**逐字节一致**，落 `tests/stress/` 与 `reports/dataset-gen.json` | `--seed <n>`（默认 20261124）、`--instances <n>`（默认 2000）、`--measurements <n>`（默认 5000）、`--series <n>`（默认 80）、`--dirty-ratio <0~1>`（默认 0.15）、`--out <dir>`（默认 `tests/stress`）、`--offline`（断网模式：先发一次探针请求自证网络已被拦下，再照常生成） |
| `npm run perf:scale` | 真实规模压测：在 2000 条归档元数据与 5000 条测量记录上量写入 / 筛选 / 序列化的耗时与内存，逐项比对门槛；含「按序列筛走索引而非全表扫描」的结构断言与「含脏记录批次整批拒收」的原子性断言 | `--repeats <n>`（默认 3 轮取中位数）；产物 `reports/perf-dicomweb.json`、`reports/perf-measurements.json`、`reports/perf-summary.md`；任一门槛不达标退出码 1 |
| `npm start` | 起常驻服务 | `PORT` 环境变量指定端口 |
| `GET /` | 浏览器界面（台次板主屏骨架） | 无 |
| `GET /states.html` | 七态样例页（骨架期产物，供七态逐态截图对照） | 无 |
| `GET /healthz` | 进程存活探针 | 无 |
| `GET /api/v1/archive/preflight` | 归档影像预检：这台手术的影像现在能不能用（就绪 / 未就绪 / 空态 + 徽标 + 建议动作） | `encounter_no`（住院号，必填）、`case_id`（可选） |
| `GET /api/v1/archive/series` | **视口序列清单**：这台住院有哪些可用序列、每条序列有哪些层（层号 = 实例号），连同像素间距与行列数一起给界面；归档不可用时回 200 + 降级载荷（错误码 / 徽标 / 建议动作） | `encounter_no`（住院号，必填）、`case_id`（可选） |
| `GET /api/v1/archive/frame` | **视口取一层**：按归档三元组取回某一层的像素（base64 内嵌）+ 该层几何事实（层号、序列 UID、实例 UID、行列数、像素间距、窗宽窗位）；归档没开 `rendered` 端点时自动退回逐层 `frames`，画面照样可用并标退化 | `study`、`series`、`sop`（三者必填）、`frame`（层号，正整数） |
| `POST /api/v1/measurements` | **新画一条测量**：视口里的点已按像素间距换算成毫米，服务端用几何算子重算测值后落库（带序列 UID、实例 UID 与层号）；测值**不采信界面报上来的数** | 请求体：`case_id` / `tool_name` / `points[]` / `unit` / `param_name` / `study_instance_uid` / `reference_series_uid` / `sop_instance_uid` / `frame_number` / `created_by` |
| `PUT /api/v1/measurements/{测量标识}` | **重画一条测量**：同一个测量标识，版本递增，**旧版快照保留可回查**（回执里带上一版的点位与测值） | 请求体同上（`points` 换新点位即可）；测量不存在回 404 |
| `GET /api/v1/measurements/{测量标识}/revisions` | **测量版本回查**：这一条量过几版、每版是谁在何时改的、各版点位与测值 | 测量不存在回 404（`MEASUREMENT_NOT_FOUND`） |
| `GET /api/v1/measurements?case_id=…` | **按台次列出测量**：视口据此把已画的测量画回画面（带层号，画回哪一层才对得上哪一层） | `case_id`（必填）、`include_removed=true`（连已撤销的一起列） |
| `GET /api/v1/plan-entries?case_id=…` | **方案条目列**：本台次的方案条目清单——参数、数值与单位、序列 UID、层号、证据粒度（实例级 / 序列级（无层号）/ 待补（缺绑定键））、修改次数、可复制的证据引用；**筛选口径与 CSV 导出、审计调阅共用同一套算子**（`measurements/filters.ts`），界面不自己筛 | `case_id`（必填，缺则回 400 `CASE_ID_MISSING`）、`series_uid`（按序列，可选）、`tool`（按工具，可选）；台次号写错回 200 且是空清单；非 GET 回 405 `PLAN_ENTRIES_ROUTE_READ_ONLY` |
| `GET /api/v1/hanging/template` | 挂片模板查询：模板匹配三态（命中 / 未配置 / 不匹配）+ 工具可用性矩阵 + 三步回放标注，界面按此渲染 | `body_part`、`level`、`dept` 均可选 |
| `GET /api/v1/measurements/{测量标识}/jump` | 测量跳转定位：证据粒度 + 序列/实例 UID + 层号 + 命中的视口 + 归档就绪结论；序列不在当前模板里时写明原因 | `body_part`、`level`、`dept`、`step` 均可选；测量不存在回 404 |
| `GET /api/v1/cases/{台次号}/state` | 台次当前状态 + 现在还能推进到哪（每个目标状态带触发条件、允许角色、是否需要真实回执）；**只读**，不提供手工置位的写入口 | 台次不存在回 404（`CASE_NOT_FOUND`） |
| `GET /api/v1/cases/{台次号}/state/history` | 台次状态历史：谁在何时把它推到哪一步（带触发条件、角色、回执码、幂等键） | 按台次查，最旧在前 |
| `GET /api/v1/cases/{台次号}/plans/{版本号}/state` | 方案某一版的当前状态 + 现在还能推进到哪（每个目标带触发条件、允许角色、回执性质、是否要求术者已确认）；**只读**，写方法回 405 | 版本不存在回 404（`PLAN_NOT_FOUND`）；非 GET 回 405（`PLAN_STATE_ROUTE_READ_ONLY`） |
| `GET /api/v1/cases/{台次号}/plans/{版本号}/state/history` | 方案状态历史：谁在何时把它推到哪一步（带回执码、响应码、幂等键、确认人、确认时间、重试次数） | 按台次 + 版本查，最旧在前 |
| `GET /api/v1/cases/{台次号}/plans/{版本号}/confirm` | **确认层（查看）**：这一版能不能确认——台次 / 方案版本 / 条目数 / 绑定序列清单 / 修改次数、红底拒判（规则号 + 缺什么 + 依据文件·文号·条款原文 + 怎么补）与黄底提示（不阻断）分列、当前登录工号与本台次术者的比对结果（R3 依据可展开）、第二种身份标识有没有带（R5）、写回当前态（写回中 / 已写回 / 写回失败 + 错误码 + 重试入口） | `actor`（当前登录工号）、`patient_id`（第二种身份标识，**缺则确认入口不出现**）；台次不存在回 404 `CONFIRM_CASE_NOT_FOUND`，版本不存在回 404 `CONFIRM_PLAN_NOT_FOUND`；**「条目数」口径**：确认层的 `entry_count` = **这一版方案里的条目数**（不含待补条目——没有序列引用的条目写回必然被 R1 挡下，留在方案条目列里等补齐），方案条目列的条数 = 今天在这个台次量出来的**全部**条目（含待补），两个数不是一回事 |
| `GET /api/v1/cases/{台次号}/plans/{版本号}/plan-card` | **方案卡导出页（浏览器里看的那一版）**：抬头 + 条目表（证据粒度徽标 / 序列 UID · 层号）+ 三方签名字段位 + 存 PDF 路径；工具条上有「打印 / 存为 PDF」「下载 HTML 文件」与「含术者姓名与住院号」勾选框；**默认脱敏** | `include_identifiable=1`（显式勾选含明细，本次会留一行审计）、`actor`（导出人）；台次不存在回 404 `PLAN_CARD_CASE_NOT_FOUND`，该版没有条目回 404 `PLAN_CARD_PLAN_NOT_FOUND`，非 GET 回 405 `PLAN_CARD_ROUTE_READ_ONLY` |
| `GET /api/v1/cases/{台次号}/plans/{版本号}/plan-card/file` | **方案卡文件导出**：同一页的**自带样式与脚本**的 HTML 文件（`Content-Disposition` 带 `plan-card-{台次号}-v{版本号}.html`），拷到别的电脑上照样打得出来 | 同上（`include_identifiable=1` 同样会留审计） |
| `GET /api/v1/cases/{台次号}/plans/versions` | 方案版本链：每版的状态 / 条目数 / 谁提交 / 备注 + 当前版本指针 + 链完整性；每版带「比上一版改了什么」；**只读**，写方法回 405 | 台次无版本时回 200 且 `count=0` |
| `GET /api/v1/cases/{台次号}/plans/versions/{版本号}` | 某一版明细：该版全部方案条目 + 状态 + 撤销指向 | 版本不存在回 404（`PLAN_VERSION_NOT_FOUND`）；非 GET 回 405（`PLAN_VERSION_ROUTE_READ_ONLY`） |
| `GET /api/v1/cases/{台次号}/plans/versions/diff` | 两版差异：条目新增 / 删除 / 修改逐条列出（改值、改层号、改引用都在列） | `from` 与 `to` 两个正整数版本号，缺任一回 400（`PLAN_VERSION_INVALID`） |
| `GET /api/v1/cases/{台次号}/plans/idempotency` | 幂等台账：这一台次上有几份方案、每个幂等键投递了几次、首次结果（回执码 / 确认人 / 确认时间）；**只读**，写方法回 405 | 缺台次号回 400（`PLAN_IDEMPOTENCY_CASE_ID_MISSING`）；非 GET 回 405（`PLAN_IDEMPOTENCY_ROUTE_READ_ONLY`） |
| `GET /api/v1/cases/{台次号}/audit` | 台次审计可读视图：**倒序**时间线（谁 / 何时 / 动作 / 状态变化 / 依据哪条序列 / 哪一版 / 依据哪条条款）+ **方案版本链**（版本 / 状态 / 确认人 / 条目数 / 写回回执）+ 按版本分组；**只读**，写方法回 405 | 缺台次号回 400（`AUDIT_CASE_ID_MISSING`）；非 GET 回 405（`AUDIT_ROUTE_READ_ONLY`） |
| `POST /api/v1/cases/{台次号}/export-consents` | **导出含明细的显式勾选**：落一次授权并**同时写一行审计**（`export_identifiable_optin`），回 `consent_id` 供导出时放行 | 请求体 `{actor, fields[], reason, ttl_minutes?}`；缺工号回 400（`EXPORT_CONSENT_ACTOR_MISSING`）、缺字段回 400（`EXPORT_CONSENT_FIELDS_EMPTY`）、审计写不进去回 500（`EXPORT_CONSENT_AUDIT_FAILED`，**整次勾选不生效**） |
| `GET /api/v1/cases/{台次号}/export-consents` | 这个台次上勾过几次：授权 id / 操作人 / 勾了哪些字段 / 理由 / 有效期，以及**当前可勾字段清单**（与白名单登记表同源） | 无 |
| `GET /api/v1/audit` | 全局审计查询：按动作类别 / 操作人 / 事件筛 | `action`（`state_transition`/`confirmation`/`writeback`/`export`/`replay`）、`actor`、`event` 均可选；非法动作类别回 400（`AUDIT_ACTION_INVALID`） |
| `GET /api/v1/audit/series-ref` | 序列引用三元组解析：把审计行里的 UID 三元组 + 层号展开成可定位的引用，缺字段时写明缺哪个键并把粒度降为序列级 | `study`、`series`、`sop`、`frame`；缺 `series` 回 400（`AUDIT_SERIES_REF_INCOMPLETE`） |
| `GET /api/v1/slice/plan-entries` | 竖切结果预览（JSON） | 无 |
| `npm run writeback -- --plan <方案文件>` | **写回院内排台**：把术者确认过的方案挂回排台业务系统（真发一次 `POST /api/v1/surgery-plans`）；排台侧中文列名与英文列名先归一再序列化，两份写法写出去的请求体逐字段相等 | `--plan <file>`（默认 `tests/samples/plan-sample.json`；中文列名样例见 `tests/samples/plan-sample-cn.json`）、`--dry-run`（只打将要发出的请求，不发）、`--out <file>`（默认 `reports/writeback-request.json`）；地址与令牌只从 `OR_SCHEDULING_BASE_URL` / `OR_SCHEDULING_TOKEN` 读 |
| `npm run writeback-receipts` | **写回回执分类口径表**：把一次写回结果分成 8 类（2xx 带回执码 / 2xx 无回执码 / 409 幂等冲突 / 4xx 逐字段驳回 / 5xx 服务异常 / 网络中断或超时 / 意料之外的响应码 / 未发出请求），逐类写死「界面徽标 + 队列去向 + 方案状态推进目标 + 条目去向」；**「已挂回台次」只认真回执** | `--out <file>`（默认 `reports/writeback-receipts.json`）；报告含不变量自查（没标已挂回的分类一律不得把状态目标指向 `written_back`） |
| `npm run rule-matrix` | **规则矩阵（给质控看的那张表）**：把登记在册的每条规则摊成一行——依据文件 / 文号 / 条款 / 判定算子 / 可判定性 / 命中数 / 误判数 / 生效状态；命中数与误判数取自**本轮金标准对拍**（压力集不计入），**受控回归探针的翻转数另列**，两者不混；矩阵里出现「登记表里查不到的规则号」直接报错，不静默跳过 | `--with-probes`（额外跑受控回归探针量各规则脆弱度）、`--out <file>`（默认 `reports/rule-matrix.csv`）、`--report <file>`（默认 `reports/rule-matrix.json`）、`--registry <file>`（判据版本登记表路径） |
| `npm run rule-recall -- --case <台次号> --plan-version <n>` | **判据版本回看**：给定台次与方案版本，还原「这一版当时是按哪版规则判的」——版本链那一行记着判据版本号，判据版本登记表记着那一版的判据集合快照（每条规则的依据条款与算子）；**查不到就如实说查不到，不拿当前判据顶替** | `--case <台次号>`（必填）、`--plan-version <n>`（必填）、`--db <file>`（默认 `data/preop-imaging-plan.db`，也可用 `PREOP_DB_PATH`）、`--registry <file>`（判据版本登记表路径）、`--out <file>`（默认 `reports/rule-recall.json`）；查不到时退出码 1 |
| `npm run rules` | **条款硬拒判闸口**：写回之前按 R1（条目绑定序列或实例）/ R3（术者本人确认）/ R5（两种身份查对、禁床号）/ R7（字段白名单）/ R9（幂等键去重）逐条判定，只判不发——排台系统那边一个字节都不动；每条给「通过 / 拒判 + 缺什么 + 依据哪份文件哪条条款」 | `--plan <file>`（默认 `tests/samples/plan-sample.json`）、`--case <台次样例>`（默认 `tests/samples/case-sample.json`，取术者工号与身份锚点）、`--out <file>`（默认 `reports/rules-gate.json`）；拒判时退出码 1 |
| `npm run check:rules-gate-live` | 闸口端到端演练：合规方案真发一次（排台侧收到 1 次 `POST /api/v1/surgery-plans`）；确认人不是本台次术者的方案**排台侧收到 0 次请求**、命令行退出码 1 并打印依据指针 | 无（排台替身只出现在测试数据层，凭据只从环境变量读） |
| `npm run rules-hints` | **条款提示组（R2 / R4 / R6 / R8）+ 红底/黄底分流**：四条**比对式提示**逐条给结论与依据指针——R2 术前讨论结论记入病历（回执契约校验）、R4 术前讨论完成后方可开手术医嘱（次序比对）、R6 手术安全核查表纳入病历（三方签名字段位）、R8 手术分级授权目录比对（**目录未配置 → 不提示、不报错**）；同时把硬拒判（红底）与提示（黄底）分流成一份界面可直接渲染的清单 | `--case <台次样例>`、`--plan <方案文件>`、`--catalog <院内手术授权目录.json>`（不给 = 目录未配置）、`--surgery-order-issued true\|false`（手术医嘱是否已开）、`--plan-confirmed true\|false`、`--out <file>`（默认 `reports/prompt-rules.json`） |
| `npm run consult-note` | **术前讨论结论回写（记入病历）**：真发一次 `POST {CONSULT_NOTES_BASE_URL}/api/v1/consult-notes`（Bearer + `Idempotency-Key: consult/{case_id}/{plan_version}`）；回执带 `consult_note_id` 且落本地台账 = 已记入；**回写失败 / 回执缺凭据 / 台账未落 → 进待写队列、界面标「待写」，不阻断方案确认** | `--case <台次样例>`、`--conclusion <结论正文>`、`--plan-version <n>`、`--dry-run`（只装配请求体不发）、`--out <file>`（默认 `reports/consult-note.json`）；地址与令牌只从 `CONSULT_NOTES_BASE_URL` / `CONSULT_NOTES_TOKEN` 读 |
| `npm run check:consult-note-live` | 结论回写端到端演练（真实本地 HTTP 院内接口替身）：成功落台账 / 2xx 但回执缺凭据进队列 / 500 进队列 / 409 幂等不产生第二条 / 受信根外不带令牌且不发请求 | 无（院内接口替身只出现在测试数据层，凭据只从环境变量读） |
| `npm run case-adapter` | **台次取数归一（三个取数适配器共用的那条管线）**：把源里的原始行按字段别名表归一成同一个 `CaseRecord`——时间统一成带 `+08:00` 的 ISO8601、科室与部位编码去空格并大写、空串归一成「没有」；同一批台次事实用**中文列名**与**英文列名**两种写法各读一遍，逐字段比对是否相等；缺关键列的来源走一遍，确认**整批拒收**并回报文件名与缺失列名 | `--cn <file>`（默认 `tests/samples/case-rows-cn.json`）、`--en <file>`（默认 `tests/samples/case-rows-en.json`）、`--reject <file>`（默认 `tests/samples/case-rows-missing-critical.json`）、`--out <file>`（默认 `reports/case-adapter.json`）；两种写法不等或缺关键列未拒收 → 退出码 1 |
| `npm run writeback-queue -- --plan <方案文件> [--run] [--list]` | **写回重投队列**：把一版待写回的方案入队（同键重复入队命中同一行，不新建第二份），`--run` 跑一轮——挂不上就按 **1 秒 / 4 秒 / 16 秒**指数退避重投（最多 3 次），三次退避用尽进死信、条目一条不丢；队列终态回写方案状态（已挂回台次 → 「已写回」，超次 → 「写回失败」） | `--plan <file>`（默认 `tests/samples/plan-sample.json`）、`--run`（跑一轮投递）、`--list`（只看队列现状）、`--db <file>`（默认 `data/writeback-queue.db`，也可用环境变量 `PREOP_DB_PATH` 指定）、`--out <file>`（默认 `reports/writeback-queue.json`）；地址与令牌只从 `OR_SCHEDULING_BASE_URL` / `OR_SCHEDULING_TOKEN` 读 |
| `npm run sql-adapter` | **院内只读视图取数（HIS / 手麻 `v_or_case`）**：先探视图结构（只取列名）→ 按字段别名表把视图列映射到规范字段 → 按排台日取数 → 逐格按**库字符集**解码 → 走与另外两种取数形态**同一条**归一化管线；产出与文件投递、排台接口**逐字段相等**的 `CaseRecord`。视图缺列 → 该维度记为**未知**（不猜值），台次照常读入 | `--date <YYYY-MM-DD>`（默认今天）、`--out <file>`（默认 `reports/sql-adapter.json`）；连接信息与口令**只从环境变量读**（`HIS_DB_*`），不接受命令行传口令；读到台次 → 退出码 0，来源受限 → 退出码 1 |
| `npm run check:sql-adapter-live` | 只读视图端到端真实路径演练（真实 MySQL / MariaDB 协议 + 环境变量凭据）：正常读入 / 只读账号权限不足（errno 1142）/ 关键列改名 / 客户端编码非 UTF-8（GBK）四条路径各自落地，并断言口令不出现在输出、报告与日志里 | 无（院内只读视图替身只出现在测试数据层，协议与凭据位是真的） |
| `npm run file-adapter` | **排台每日导出（xlsx 文件投递）取数**：读共享目录里当天的排台导出文件（文件名按 `<前缀>_<YYYY-MM-DD>[_<院区>].xlsx` 约定）→ 认表头 → **合并单元格向下填充** → 剔除空行 / 合计行 / 表尾页脚、跳过隐藏行 → 走与另外两种取数形态**同一条**归一化管线 → 产出 `CaseRecord`；**字符集按字节嗅探**（UTF-8 / GB18030 / UTF-16LE），认不出就回报第几个字节解不开；缺关键列 → 该文件**整批拒收**并回报文件名 + 缺失列名 + 首个受影响行号；重复投递按 `case_id + scheduled_at` 去重 | `--date <YYYY-MM-DD>`（默认今天）、`--out <file>`（默认 `reports/file-adapter.json`）；**投递目录只从环境变量读**（`SCHEDULING_FILE_DIR`）；读到台次 → 退出码 0，来源受限 → 退出码 1 |
| `npm run check:file-adapter-live` | 文件投递端到端真实路径演练（真 xlsx 文件 + 环境变量投递目录）：正常读入（含合并单元格 / 隐藏行 / 脏行 / 重复投递）/ GB18030 编码 / UTF-16LE 编码 / 缺关键列 / 当天没有投递文件五条路径各自落地 | 无（样例投递文件是排台系统导出的真 xlsx 格式，目录与凭据位是真的） |
| `npm run rest-adapter` | **排台正式接口取数（第三路取数）**：本产品作为客户端真发一次 `GET {OR_SCHEDULING_BASE_URL}/api/v1/surgery-cases`（Bearer 令牌只从环境变量读），分页拉当日台次并归一成 `CaseRecord`；路径不对 / 401 / 403 / 超时 / 响应认不出 / 关键列改名各给错误码与建议动作 | `--date <YYYY-MM-DD>`（默认今天）、`--out <file>`（默认 `reports/rest-adapter.json`）；读到台次 → 退出码 0，来源受限 → 退出码 1 |
| `npm run case-board` | **台次板（命令行视角）**：跑一遍「三路取数接力（排台接口 → 只读视图 → 文件投递）→ 归一 → 状态徽标 → 来源标注」，落人读表格与机器可核对载荷；**来源挂了就保留上一份快照**并写明「数据源不可达（自几点）」 | `--date <YYYY-MM-DD>`（默认今天）、`--out <file>`（默认 `reports/case-board.json`）；读到台次 → 退出码 0，三路来源全不可达 → 退出码 1（逐路打印失败原因与建议动作） |
| `npm run test:conformance` | **回归一 · 三路取数口径一致**：同一份脱敏台次事实分别经院内只读视图（真 MySQL 协议）、排台每日导出 xlsx（真 xlsx 文件）、排台正式接口（真 HTTP 服务）读进来，逐字段比对，差异字段逐个列出并标出**是哪一路不同**；再与手写标准答案（`tests/conformance/case-facts.json`）比一次——三路一起错也能「相等」，必须有独立基准；三条取数路径的失败路径各跑一遍，断言错误码**两两可区分** | 无（替身只出现在测试数据层，协议与字段规范是真的）；三路不等或失败码分不清 → 退出码 1 |
| `npm run test:gold` | **回归二 · 金标准对拍**：跑产品真实的判定入口全量评估 `tests/gold/`，把 **precision / recall / 拒判率**三个数写进 `reports/gold-matrix.json`，并与 spec.md §7 写下的门槛（precision ≥ 0.90、recall ≥ 0.85）比对；同时核对**压力集隔离**——`tests/stress/` 只跑性能与鲁棒性，它的报告里根本没有这三个字段，也不得混进金标准 | 无；门槛不达标 / 门槛与 spec 写的不一致 / 压力集串进判分 → 退出码 1 |
| `npm run test:failures` | **回归三 · 失败路径**：27 条用例把现场的坏情况一条条钉成断言——归档 401/403/404/超时/5xx、归档没有 rendered 端点、归档实例数不足、只读视图连不上 / 关键列改名、投递件缺列 / 编码认不出、排台接口 401/403/404/5xx/超时/响应认不出/字段改名、写回 4xx 逐字段驳回 / 409 幂等冲突 / 5xx / 网络中断 / 超时、同幂等键重投、保存草稿接口六条路径（201 / 200 幂等 / 400 缺工号 / 404 台次不存在 / 400 无测量 / 405 非 POST）；并断言**任一失败路径都不会让服务整体 500**、**失败不静默改数据**（方案状态 / 条目数 / 台账行数前后不变，真要改状态只能走登记在册的迁移并留下历史行）；界面可见状态的文案从 `web/src/ui-states.ts` 取（唯一真源），不在回归里另抄一份 | 无（归档 / 排台替身走真 HTTP，方案状态走真 SQLite 文件）；任一条不站住 → 退出码 1 |
| `npm run test:regression` | 三套回归一起跑并落**人读结论** `reports/regression.md`：三套的通过情况、三个判定指标数字、失败路径覆盖清单（逐条期望 / 实际 / 徽标） | 无；任一套不绿 → 退出码 1 |
| `npm run replay-writeback -- --case <台次号> [--list]` | **写回死信与人工重放**：超次未写回的条目按台次列出（台次 / 版本 / 最后错误码 / 重试次数 / 进死信时间），人工重放前先按 **R1 / R3 / R5 / R7** 复检（不合规**不发出请求**、条目一条不丢），复检通过才用**同一把幂等键**重投；重放留痕（谁、何时、原错误码、新结果） | `--case <台次号>`（必填）、`--version <n>`（只重放某一版）、`--actor <工号>`（**必填**：审计要回答「谁重放」）、`--patient-id <患者标识>`（**必填**：R5 要求的第二种身份查对方式）、`--surgeon <术者工号>`（R3 比对用，缺省取方案状态历史里记录的提交人）、`--list`（只看死信）、`--db <file>`（默认 `data/writeback-queue.db`，也可用 `PREOP_DB_PATH`）、`--out <file>`（默认 `reports/writeback-replay.json`）；地址与令牌只从 `OR_SCHEDULING_BASE_URL` / `OR_SCHEDULING_TOKEN` 读 |
| `POST /api/v1/surgery-plans` | **写回院内排台**（方案条目落地为业务状态）。本产品作为客户端调用该接口：`Authorization: Bearer $OR_SCHEDULING_TOKEN`、`Idempotency-Key: plan/{case_id}/{plan_version}`、`Content-Type: application/json`；请求体顶层 7 字段（`case_id` / `encounter_no` / `plan_version` / `status` / `entries[]` / `confirmed_by` / `confirmed_at`）+ 每条条目 7 字段（`param_name` / `value` / `unit` / `series_instance_uid` / `sop_instance_uid` / `frame_number` / `granularity`）；409 视为已写回（不新建），2xx 回执号即「已挂回台次」的凭据 | 地址与令牌只从环境变量读；令牌只发往受信排台根（同源）内的地址 |
| `POST /api/v1/cases/{台次号}/plans/{版本号}/confirm` | **术者本人确认（并触发写回）**：先校验当前登录工号就是本台次术者（R3，双路径比对）、再校验第二种身份标识已带（R5）、再按条款复检（R1/R3/R5/R7/R9）——**拒判时一次出站请求都不发**，条目一条未丢；放行才记录一行确认审计、入写回队列并投递，写回态由真实回执决定 | 请求体：`actor_code`（当前登录工号）、`patient_id`（第二种身份标识）；非术者回 403 `CONFIRM_NOT_SURGEON`，缺身份标识回 400 `CONFIRM_SECOND_IDENTITY_MISSING`，条款拒判回 409 `CONFIRM_REJECTED_BY_RULES`（逐条带缺什么与依据），成功回 200 且写回态为 `writing` / `written_back` / `write_failed` |
| `POST /api/v1/cases/{台次号}/plans/draft` | **保存草稿**（界面「保存草稿」动作的落点）：把本台次当前量到的测量登记成一版**草稿**方案（版本链落一行 + 状态登记为「草稿」）；**草稿不写回排台业务系统**——挂回只有「术者本人确认」那一条路。同内容重投幂等（复用当前版，不新建第二份） | 请求体：`actor_code`（当前登录工号，**必填**：草稿要留一行「谁在何时存了哪一版」）；缺工号回 400 `PLAN_DRAFT_ACTOR_MISSING`，台次不存在回 404 `PLAN_DRAFT_CASE_NOT_FOUND`，一条都没量回 400 `PLAN_DRAFT_NO_MEASUREMENTS`，非 POST 回 405 `PLAN_DRAFT_ROUTE_METHOD_NOT_ALLOWED`；成功回 201（同内容重投回 200 且 `duplicate=true`） |
| `GET /api/v1/cases?date=YYYY-MM-DD` | **台次板**（主屏数据源）：今天有哪些台次、每台走到哪一步——徽标（未开始 / 测量中 / 待确认 / 已写回 / 写回失败 / 已取消）**只由状态机与真实写回回执点亮**，查不到回执就显示「写回失败」绝不显示绿色；顶部给当前数据源与最后成功刷新时间；来源挂了就**保留上一份快照**并标注「数据源不可达（自几点）」，台次不整块消失 | `date`（排台日 `YYYY-MM-DD`，缺省取今天，东八区）；日期非法回 400 `CASE_DATE_INVALID`；非 GET 回 405 `CASE_BOARD_ROUTE_READ_ONLY`；载荷含 `ok` / `source_label` / `refreshed_at` / `cases[]` / `degraded[]` / `attempts[]` |
| `GET /api/v1/events/stream` | **实时推送通道（SSE）**：浏览器连上后，五类事件（台次变更 / 方案状态变更 / 写回回执 / 队列状态 / 数据源不可达）到达即刷新，不必手动刷页面；心跳 15 秒一次，断线后浏览器按 `retry: 3000` 自动重连 | 无（浏览器用 `EventSource` 连接）；非 GET 回 405 `SSE_STREAM_METHOD_NOT_ALLOWED`；心跳与重连时长可用 `PREOP_SSE_HEARTBEAT_MS` / `PREOP_SSE_RETRY_MS` 调整 |
| `POST /api/v1/events/case-changed` | **台次变更入站回调**（排台系统推给本服务，**仅回调模式**）：受理后走同一套指纹去重口径——同一台次的同一次变更重复到达只处理一次，回执 `duplicate=true`，**不重复触发刷新与写回** | 请求体：`case_id`（台次号）、`event_id`（上游事件号，可选）、变更载荷；非 POST 回 405 `INBOUND_CASE_CHANGED_METHOD_NOT_ALLOWED`；当前是轮询模式回 409 `INBOUND_MODE_POLL`（两条通道不同时生效，避免同一次变更受理两遍）；回执含 `accepted` / `duplicate` / `fingerprint` / `event_id` |
| `GET /api/v1/events/poll` | **轮询自检**（**仅轮询模式**）：看入站通道当前状态与最近一轮轮询结果（取到几台、受理几台、重复几台、降级几行）；带 `now=1` 立即触发一轮轮询 | `now=1`（立即跑一轮）；当前是回调模式回 409 `INBOUND_MODE_CALLBACK` |
| `GET /api/v1/events/snapshot?after_id=N` | **断线补拉快照**：SSE 断线重连后，按最后收到的事件序号补拉这期间漏掉的事件，不靠人工刷新补齐 | `after_id`（最后收到的事件序号）、`limit`（默认 200，最多 1000） |
| `GET {OR_SCHEDULING_BASE_URL}/api/v1/surgery-cases?date=…` | **排台正式接口（出站读，本产品作为客户端调用）**：台次事实的一路来源——分页拉当日台次（`date` + `from` / `to` + `page` + `pageSize`），与院内只读视图、排台每日导出文件**归一成同一份台次事实** | `Authorization: Bearer $OR_SCHEDULING_TOKEN`（只发往受信排台根）；地址与令牌只从环境变量读；**不同厂商接口路径不同**，路径不对回 404 `SCHEDULING_API_NOT_FOUND`，关键列改名回 `SCHEDULING_API_COLUMN_MISSING`（回报缺哪个字段） |

### 错误与降级

| 场景 | 表现 | 处理方式 |
|------|------|----------|
| 归档 401 / 403 | 台次标「影像未就绪」，给错误码 | 提示重新授权；其余台次不受影响，不静默返回空列表 |
| 归档 404 | 空态文案「本次住院没有可调起的归档影像，请确认检查是否已完成归档」 | 区分「没有片子」与「服务不可达」 |
| 归档超时 | 抛 `DICOMWEB_TIMEOUT` | 保留最后一次成功检索时间，不挂起 |
| 归档未提供 rendered 端点 | 该实例取不到整实例渲染图 | 自动退回逐实例 `frames` 取像素，画面照样可用并标注退化说明 |
| 视口取帧时归档 401 / 超时 / 网络中断 | 回 200 + 降级载荷（错误码、徽标、建议动作），画面区显式写明「这次没取到」 | 不显示空白画布，也不把系统故障说成「这台没有片子」 |
| 取帧缺 `pixelSpacing` | 像素换算成毫米缺依据 | 按 1mm/像素兜底并在界面上标注，测量值仍是该层量出来的 |
| 测量点数不足 / 两端点重合 / ROI 退化为一点 | 回 400 + 错误码（`GEOMETRY_INSUFFICIENT_POINTS` / `GEOMETRY_DEGENERATE_SEGMENT` / `GEOMETRY_DEGENERATE_ROI`） | **不产生 NaN 测值**，也不落库；界面提示重画 |
| 同一测量标识重复新建 | 回 409（`MEASUREMENT_DUPLICATE`） | 覆盖式改写会让人查无对证：重画一律走 `PUT`，版本递增、旧版保留 |
| 重画后查旧版 | `GET .../revisions` 逐版给出点位、测值、操作人与时间 | 术前讨论要回看「一开始量的是哪一段」时查得到 |
| 序列声明的实例数大于实际取回数 | 该序列标「归档未就绪」 | 不按不完整序列做测量，其余序列照常可用 |
| 归档故障对服务的影响 | 预检接口回 **200 + 降级载荷**（错误码、徽标、建议动作、影响范围、最后一次成功检索时间） | 只有缺住院号这类请求本身不合法才回 400；`/healthz` 始终 200 |
| 归档序列缺 `SeriesInstanceUID` | 该序列标「不可调起」并回报缺失字段名 | 相关测量落「待补」，写清缺什么，不静默丢弃 |
| 层号缺失 | 条目粒度降为序列级 | 界面与导出三处均显式标注「序列级（无层号）」 |
| 方案条目列缺台次号 | 回 400（`CASE_ID_MISSING`） | 请求本身不合法，不返回半截清单 |
| 方案条目列台次号写错 | 回 200 且是空清单（`entry_count=0`） | 这是业务状态不是故障；界面给「本台次还没有方案条目」空态与下一步动作 |
| 方案条目列被非 GET 调用 | 回 405（`PLAN_ENTRIES_ROUTE_READ_ONLY`） | 条目列是只读面，写入口只有测量写入与确认写回两处 |
| 方案条目列读库失败 | 回 200 + 降级载荷（`PLAN_ENTRIES_UNAVAILABLE` + 建议动作） | 不显示空白列；界面给错误码与建议动作 |
| 点条目行跳不动（序列不在当前模板 / 归档未就绪 / 缺层号） | 列下方写明原因与建议动作 | 不跳到空白视口，也不把系统故障说成「这条量错了」 |
| 同台次毫米 / 厘米混用 | 该测量落「待补」，标 `coercion_path=none` | 写出基准单位与冲突单位，需人工确认后重录 |
| 归档 PatientID 与台次身份锚点对不上（串台 / 取到别次住院的影像） | 该测量落「待人工指定」，测值不落盘，他人影像的 UID 不留在方案条目上 | 列出该患者在归档里真实拥有的候选序列，等人工指定；**不做模糊命中**（「P0112」与「P0112-OLD」不是同一个人） |
| 住院号或患者标识为空、只剩床号 | 报「绑定主键不成立」并点名缺哪个字段 | **不许拿床号补位**（床号随转科变化，不是身份标识） |
| 台次记录里带了床号字段 | 绑定键集合构造器直接拒绝 | 报「床号不作绑定键」，提示改用住院号或患者标识 |
| 确认动作只带了床号或只带工号 | 缺第二种身份标识即拒绝确认 | 提示补住院号或患者标识，床号不算身份标识 |
| 勾选「含姓名与住院号」但没带工号 | 方案卡导出页回 400（`PLAN_CARD_EXPORT_ACTOR_MISSING`） | R7 要记「谁勾的」；提示补上工号，或取消勾选按默认脱敏导出 |
| 勾选「含姓名与住院号」但**拿不出留痕的授权** | 字段**不放行**，抬头照旧写「（未包含）」，脱敏说明写明「拿不出留痕的勾选授权」 | 留不下痕的勾选不算勾选；让术者重新勾一次（勾选动作会当场留一行审计） |
| 导出授权台账没接审计台账 | 整次勾选不成立，回 `EXPORT_CONSENT_AUDIT_FAILED` | 宁可这次勾选没生效，也不要留下一张「授权了但没人知道谁点的」的纸 |
| 导出时请求了可识别字段但授权已过期 / 没覆盖到 | 该字段被挡下，落 `EXPORT_IDENTIFIABLE_REQUIRES_CONSENT` 违规项 | 不静默丢字段：由调用方决定拒绝导出还是带提示继续 |
| 导出时请求了登记表外的字段 / 本面不支持的字段 | 落 `EXPORT_FIELD_UNKNOWN` / `EXPORT_FIELD_NOT_ON_SURFACE` 违规项 | 不装作没看见；违规项随导出清单一起落盘 |
| 审计链取不出来（库不可读 / 接口 5xx） | 审计页签回错态三段：错误码 + 降级说明 + 「已发出的请求没有改写任何审计行」 | 审计表只追加，重试不会留下重复记录 |
| 审计路由被非 GET 调用 | 回 405（`AUDIT_ROUTE_READ_ONLY`） | 审计表只追加，不给任何改写入口；「勾选含明细」的写入口归授权台账（它只**追加**一行审计） |
| 台次取数失败（连不上 / 缺列 / 编码错 / 权限不足） | 返回可读中文错误与错误码 | 降级到其余可用取数形态，并标注「来源受限」 |
| 只读视图连不上或超时 | 报 `HIS_SQL_UNAVAILABLE` / `HIS_SQL_TIMEOUT` | 整路受限，台次改从**排台正式接口**取；界面标「来源受限」并写明建议动作，不显示成「今天没有台次」 |
| 只读视图里关键列被改名（如「台次号」没了） | 报 `HIS_SQL_COLUMN_MISSING`，回报缺哪个字段**以及视图里本该叫什么** | 整路受限改走排台接口；建议动作写明「请信息科核对视图定义是否改过列名」 |
| 只读账号没有视图的 SELECT 权限 | 报 `HIS_SQL_PERMISSION_DENIED`，带原始 errno（1142 / 1143 / 1044） | 整路受限；建议动作写明「请信息科为只读账号开通 `v_or_case` 的 SELECT 权限（只授予只读）」 |
| 只读视图或所在库不存在 | 报 `HIS_SQL_VIEW_MISSING`，带原始 errno（1146 / 1049） | 整路受限；建议动作写明核对视图名与所在库 |
| 只读视图改了非关键列名（如「手术部位」） | 该维度记为**未知**（值为 null），台次照常读入 | **不猜值**；缺口进诊断里的 `unknown_dimensions`，回报给信息科改视图 |
| 客户端编码不是 UTF-8（老库 GB18030） | 按 `HIS_DB_CHARSET` 显式 `SET NAMES` 后逐格解码 | 中文正常读出，不乱码；某格解码失败 → 该行降级并**逐行回报原值十六进制**，不静默改数据 |
| 部位没配入路模板 | 排版降级为单视口默认排版 | 写明「未匹配入路模板」与建议动作（补部位编码或联系信息科配模板），**不阻断测量** |
| 部位命中但手术级别没覆盖 | 保留该部位模板并标注例外 | 提示术者核对入路与级别口径，不静默当成命中 |
| 一个模板都没配 | 模板选择清单隐藏（给不出可选模板就不给清单） | 仍按单视口排版，量测照常可用，标注「未配置入路模板」 |
| 当前步骤不产出测量（核对 / 确认步） | 工具栏里四种测量工具全灰 | 原因写明「本步骤不产出新测量」并指出该工具在「量测」步可用，不静默禁用 |
| 测量早于本步进入时刻 | 该条标「待核对」，不计入本步产出 | 提示术者核对后计入方案（上一版残留不自动算数） |
| 写回 4xx | 逐字段回报「哪个字段不通过、为什么」 | 不笼统提示「写回失败」 |
| 写回 409 | 视为已写回，返回首次结果 | 不新建第二份方案，台次徽标转「已写回」 |
| 写回 5xx / 网络中断 | 进重试队列（1s / 4s / 16s 退避，最多 3 次） | 超次进死信，条目保留等人重放，不丢数据 |
| 队列重投又碰上 5xx / 网络中断 | 本版按同一把幂等键再排一次退避（1s → 4s → 16s） | 方案状态**不动**（仍留在「待确认」），条目保留在队列里；退避时刻落在库里，服务重启不打乱节奏 |
| 退避用尽仍未拿到真回执 | 本版进死信（`dead`），条目一条不丢 | 方案落「写回失败」，按台次可查最后错误码与重试次数，等人工重放通道处理 |
| 排台侧回了 2xx 但没给回执号 | 拿不出成功回执也拿不出失败回执 | 方案状态**不推进**（仍留在「待确认」），另记一行 `writeback_state_unlinked`——写回去了但状态没动，内审一眼看见，不被「已挂回」的徽标盖过去 |
| 方案还没由术者本人确认就想入队写回 | 报 `WRITEBACK_QUEUE_PLAN_NOT_CONFIRMED` | 不入队：让队列替术者做「已确认」的决定，越权 |
| 方案状态不是「待确认」或「写回失败」（草稿 / 已写回 / 已作废） | 草稿与已作废：进死信并写明原因；已写回：不再重复投递 | 不发出请求；已写回的直接收尾（不产生第二份方案） |
| 条款硬拒判命中（R1 / R3 / R5 / R7 / R9） | 界面红底 + 逐条写清缺什么与依据哪条条款 | **只挡写回**：台次看板与开台照常；判不过时排台系统一次请求都收不到 |
| 术前讨论结论回写失败（超时 / 网络 / 5xx） | 结论进待写队列，界面标「待写」并写明队列键 | **不阻断方案确认**——术者照常确认方案、台次照常开 |
| 院内接口回 2xx 但回执缺 `consult_note_id` | 判「契约不成立」，点名缺哪个凭据 | 不算已记入病历；结论进待写队列等人工核对 |
| 院内接口回 409（同一份结论已存在） | 回放首次凭据 | 不新建第二份结论，台账里仍只有一条 |
| 手术医嘱已开而方案未确认 | 界面黄底提示 + 条款原文 | **只提示不阻断**；提示里写清「术前讨论完成后，方可开具手术医嘱」 |
| 方案卡导出缺三方签名字段位 | 界面黄底提示，点名缺哪一栏 | **只提示不阻断导出**；签字位可先留空、导出后手签亦可 |
| 院内手术授权目录未配置 | 结论判「不适用」（灰底） | **既不提示也不报错**——拿自己的配置缺失去说科室不合规是不成立的 |
| 已在死信里的那一版又想入队 | 报 `WRITEBACK_QUEUE_ITEM_DEAD`，写明最后错误码与已重试次数 | 自动重投的次数已用完，不在这里悄悄复活——退避上限形同虚设就等于没有；请走人工重放通道（重放前按条款复检） |
| 人工重放时条目不再合规（R1 / R3 / R5 / R7 任一条不满足） | 复检结论逐条写清缺什么，**不发出任何请求** | 队列行仍留在死信、条目一条不丢；本次重放落一行审计（谁试的、为什么被拦下），补齐后原样再放 |
| 人工重放仍拿不到真回执 | 本版继续留在死信，方案状态不推进成「已写回」 | 条目一条不丢；重放留痕写明原错误码与新错误码，等排台侧恢复再放 |
| 排台地址或写回令牌未配置 | 报 `WRITEBACK_CONFIG`，写明缺 `OR_SCHEDULING_BASE_URL` 还是 `OR_SCHEDULING_TOKEN` | 不发出请求；方案条目留在方案卡里，补齐配置后可原样重推 |
| 排台地址不在受信根内（同源不成立） | 令牌不随请求发出，报 `WRITEBACK_CONFIG` | 宁可不发，也不把令牌发到别处 |
| 方案里有认不出的字段（排台侧新增列名等） | 报 `WRITEBACK_FIELD_UNKNOWN`，点名是哪个字段 | **不静默丢字段**：丢了等于没写回去，而界面会显示「已写回」；补进字段别名表后再提交 |
| 写回前条款闸口判不过（R1 / R3 / R5 / R7 / R9 任一条不满足） | 逐条写清「哪一条不合规、缺什么、依据哪份文件哪条条款」，**排台系统一次请求都收不到** | 只挡写回：台次照样排在排台板上、方案卡照样发给器械岗，方案状态与台次状态一个字节都不动；补齐后原样再提交 |
| 条款闸口查不到本台次术者工号（台次上下文缺失） | R3 判拒并写明「既没有台次上下文里的术者工号，也查不到本版的提交人」 | 不拿「确认人自己」当术者来自证；把台次上下文补上（`--case <台次样例>`）再提交 |
| 同一把幂等键重复提交且内容一致 | 闸口判为重复，回放**首次**结果，不发出第二次请求 | 不产生第二份方案 |
| 同一把幂等键但内容不同 | R9 判拒，给出两次内容指纹的前 12 位 | 首次那份一条都不动，不静默覆盖 |
| 写回请求体自带的幂等键与台次 / 版本对不上 | 报 `WRITEBACK_IDEMPOTENCY_KEY`，写明「应为哪个键、收到的是哪个键」 | 幂等键由台次与版本共同决定，不接受自由指定；请求根本没发出去 |
| 排台侧返回的不是 JSON | 报 `WRITEBACK_BAD_RESPONSE` | 按响应码说话，不把「读不出回执」当成「已写回」 |
| 排台侧响应超时 | 报 `WRITEBACK_TIMEOUT`（可重试） | 抛错而不是挂起；重试带同一幂等键，不会产生第二份方案 |
| 方案想被手工点成「已写回」 | 报 `PLAN_ROLE_NOT_ALLOWED`；角色改成系统但不带回执报 `PLAN_RECEIPT_MISSING`，带回执但响应码不是 2xx/409 报 `PLAN_RECEIPT_REJECTED` | 三种拒绝都**状态与历史一行不动**；只有写回客户端拿到的真实回执才能置位 |
| 方案状态接口被写成写操作 | 回 **405** + `PLAN_STATE_ROUTE_READ_ONLY` | 状态推进只由业务动作与写回队列驱动，界面上没有手工置位的入口 |
| 方案版本号非法 / 该版本不存在 | 回 400 `PLAN_VERSION_INVALID` / 404 `PLAN_NOT_FOUND` | 不是 500；界面据此提示「该版本尚未登记」 |
| 方案版本号跳号（如链上只有第 1 版却提交第 3 版） | 报 `PLAN_VERSION_NOT_CONTIGUOUS`，写明「当前最大版本是第几版、下一版应为第几版」 | 拒绝后**版本表、条目表、指针表一行不动**；链断了「这一版改自哪一版」就答不上来 |
| 同一版本号提交了**不同**内容 | 报 `PLAN_VERSION_CONFLICT`，并给出两次内容指纹的前 12 位 | 历史版本不许被后来的内容顶掉 |
| 同一版本号提交了**相同**内容 | 返回首次那一版（不新建第二份） | 术者连点两下「提交」不会多出一版方案 |
| 撤销的不是当前版 / 被撤销的版本不存在 / 撤销版带了条目 | 分别报 `PLAN_VERSION_CANCEL_TARGET_NOT_CURRENT` / `PLAN_VERSION_CANCEL_TARGET_MISSING` / `PLAN_VERSION_CANCEL_ENTRIES_PRESENT` | 撤销只撤当前挂着的那一版；撤销是标记不是又一份方案 |
| 版本链接口被写成写操作 | 回 **405** + `PLAN_VERSION_ROUTE_READ_ONLY` | 提交与撤销是术者 / 排台岗的业务动作，并按状态机留审计行，不开 HTTP 写入口 |
| 请求体带了与台次 / 版本对不上的幂等键 | 报 `PLAN_IDEMPOTENCY_KEY_MISMATCH`，写明「应为哪个键、收到的是哪个键」 | 幂等键由台次与版本共同决定，**不接受自由指定**；拒绝时方案与台账一行都不动 |
| 请求体带来的幂等键形态就不对（不是 `plan/{台次号}/{正整数}`） | 报 `PLAN_IDEMPOTENCY_KEY_INVALID` | 不做「尽力解析」，形态不合当场拒 |
| 同一个幂等键被投递了多次 | 回放**首次**的结果（首次的回执码、首次的确认时间），投递次数 +1 | 不新建第二份方案；台次上仍然只有一份方案 |
| 同一个幂等键但内容不同 | 报 `PLAN_VERSION_CONFLICT`，给出两次内容指纹的前 12 位 | 首次那份一条都不动，不静默覆盖 |
| 两个请求并发提交同一个幂等键 | 只有一个写入，另一个等首次结果返回 | 数据库唯一索引 + 事务保证；两个进程同时提交也只留一份方案 |
| 业务写失败后重试 | 释放幂等键的占用，重试能重新提交上去 | 一次失败不会把这次提交永久烧掉 |
| 幂等台账接口被写成写操作 | 回 **405** + `PLAN_IDEMPOTENCY_ROUTE_READ_ONLY` | 占键、补回执、释放占用都是业务动作，不开 HTTP 写入口 |
| 部署环境变量没配齐 | `npm run doctor` 报「缺 N 个必需环境变量」，逐个写明**缺了会关闭哪项能力**与怎么填 | 不靠启动日志猜；自检结论可直接卡在部署脚本里（退出码 1） |
| 归档 / 排台认不得当前凭据 | doctor 报 401（凭据被拒）或 403（无权限），给出「重新申请只读令牌」的补法 | 区分「地址不对」「凭据不对」「网络不通」，不一律显示成「暂无影像」 |
| 库结构落后或写不进去 | doctor 报「缺 N 张表 / M 条索引」或「库文件只读」，给出 `npm run migrate` 与修属主的做法 | 测量、台次状态与审计都写在这里，写不进去等于业务状态推进不了 |
| 写回队列积压或出死信 | doctor 报待投递条数与死信条数，死信给出 `npm run replay-writeback --list` 的补法 | 重放仍带同一把幂等键，**不会产生第二份方案** |
| 健康检查端点取载荷失败 | `/healthz` 仍回 **200**，载荷标 `degraded` 并写明错误 | 进程活着就是活着；不让监控把「下游故障」误判成「本产品挂了」 |
| 排台正式接口路径与厂商版本对不上（404） | 报 `SCHEDULING_API_NOT_FOUND` | 核对该厂商版本的台次接口路径（不同厂商路径不同），不静默改路径重试 |
| 排台正式接口 401 / 403 | 报 `SCHEDULING_API_UNAUTHORIZED` / `SCHEDULING_API_FORBIDDEN` | 找厂商或信息科重发令牌 / 核对该账号的台次读取权限；整路受限，台次改从只读视图或投递文件取 |
| 排台正式接口响应认不出 / 关键列改名 | 报 `SCHEDULING_API_BAD_RESPONSE` / `SCHEDULING_API_COLUMN_MISSING`（回报缺哪个字段） | 整路受限；找厂商核对响应结构与字段名，**不猜值** |
| 入站回调与轮询两条通道同时开着 | 其中一条回 409（`INBOUND_MODE_POLL` / `INBOUND_MODE_CALLBACK`） | **只开一条**：同一次台次变更受理两遍会让台次板多闪一次、多写一行事件；要切模式改 `PREOP_INBOUND_MODE` 后重启 |
| 同一个台次变更重复到达（排台回调重投） | 回执 `duplicate=true`，指纹相同 | 只处理一次：不重复触发刷新，也不重复触发写回 |
| 入站回调被非 POST 调用 | 回 405（`INBOUND_CASE_CHANGED_METHOD_NOT_ALLOWED`） | 回调通道只接受 POST |
| 入站回调没带台次号 | 回 400（`INBOUND_CASE_ID_MISSING`） | 没有台次号就不知道是哪台手术变了；不受理、不落事件 |
| 入站变更通道中断（轮询拉取失败） | 轮询结果标 `restricted=true` + 错误码 `INBOUND_POLL_FAILED` + 徽标「拉取失败」 | **不当作「今天没有台次」**（那是把系统故障说成没有数据）：界面标「数据源不可达」并保留上一份快照；找信息科核对排台接口地址、令牌与网络 |
| SSE 连接断开 | 浏览器按 `retry: 3000` 自动重连 | 重连后用 `GET /api/v1/events/snapshot?after_id=<最后收到的事件序号>` 补拉这期间漏掉的事件，不靠人工刷新补齐 |
| SSE 推送通道被非 GET 调用 | 回 405（`SSE_STREAM_METHOD_NOT_ALLOWED`） | 浏览器用 `EventSource` 连接；这条通道不提供写入入口 |
| 台次板排台日写得不是 `YYYY-MM-DD` | 回 400（`CASE_DATE_INVALID`） | 请求本身不合法，不给半截台次 |
| 台次板被非 GET 调用 | 回 405（`CASE_BOARD_ROUTE_READ_ONLY`） | 台次事实来自排台系统，不接受从界面写回 |

### 对接现有系统

| 对端系统 | 方向 | 协议 | 凭据来源 |
|----------|------|------|----------|
| 归档影像服务 | 读 | DICOMweb QIDO-RS / WADO-RS | `DICOMWEB_BASE_URL` + `DICOMWEB_TOKEN`（只发往受信根） |
| 院内排台系统 | 读 + 写 | REST（`GET /api/v1/surgery-cases`、`POST /api/v1/surgery-plans`） | `OR_SCHEDULING_BASE_URL` + `OR_SCHEDULING_TOKEN` |
| HIS / 手麻只读视图 | 读 | 只读 SQL（`v_or_case`，只读账号） | `HIS_DB_*` 环境变量 |
| 排台每日导出 | 读 | 文件投递（xlsx，含合并单元格与 GB18030） | 共享目录路径 |

**部署与运维对接**：

| 项 | 口径 |
|---|---|
| 部署形态 | 院内内网单台 PC（排台室或信息科）；Node 进程常驻（systemd / PM2 / Docker Compose），**只监听内网地址**（默认 `127.0.0.1`，容器内 `0.0.0.0` 但宿主机发布仍绑 `127.0.0.1`） |
| 运行账号 | systemd 与容器均以**非 root** 运行（systemd `User=preop`；容器 uid 10001 + `cap_drop: ALL` + `no-new-privileges`） |
| 健康检查 | `GET /healthz` **恒回 200**；载荷含 `database`（可写 / 结构版本 / 待迁移版数）、`queue`（积压 / 死信）、`last_pull`（最近一次成功取数时刻）四段事实；容器 `HEALTHCHECK` 与 compose `healthcheck` 都用它 |
| 部署自检 | `npm run doctor`：环境变量齐备性 / 归档与排台连通性 / 库结构与写权限 / 队列积压 / 入站通道 / 端口 / 磁盘，逐项给结论与「怎么办」，**有阻断项退出码 1** |
| 凭据来源 | 全部只从环境变量读：systemd 走 `EnvironmentFile`、容器走 `env_file`；**镜像里不含任何凭据**，`.env` 已被 `.gitignore` 排除 |
| 部署说明 | `docs/deploy.md`：部署位置与前提、三种部署方式、环境变量清单与来源、首次部署流程、备份与升级步骤、排障手册 |

**验证方式**：真实接口需要院内凭据与网络环境，本仓库用**脱敏替身**验证——`tests/samples/` 下是一份带脏数据的台次样例与一份两种 JSON 形态并存的归档样例；写回链路用 `scripts/writeback-live-check.ts` 起一个本地排台替身（真实 HTTP），把地址与令牌**经环境变量**交给命令行，真跑一次 `npm run writeback`，再逐字段核对排台侧收到的请求；只读视图链路用 `scripts/sql-adapter-live-check.ts` 起一个本地 HIS 视图替身（**真实 MySQL / MariaDB 协议**），把连接信息与口令**经环境变量**交给命令行，真跑一次 `npm run sql-adapter`，再核对正常读入与连不上 / 权限不足 / 关键列改名 / 编码非 UTF-8 四条路径各自落地。替身只出现在测试数据层，**不是最终对接方式**，接入真实环境时协议、字段规范与凭据位不变。

---

## 典型场景

### 场景 1：主刀医师术前一天定方案

1. 在排台板上点开当天的台次，系统按住院号调起该患者归档序列，按科室入路模板排成三视口；
2. 在关键切面上拖出长度线、双向线与椭圆 ROI，读数实时显示（单位取自影像像素间距换算）；
3. 每量一条，右侧方案条目列就多一行，带序列 UID 与层号；层号取不到的自动标「序列级（无层号）」；
4. 术者本人确认后，方案幂等写回排台，台次徽标翻成「已写回」。

```bash
# 竖切复现这条主路径：台次样例 → 带序列 UID 与层号的方案条目
npm run slice -- tests/samples/case-sample.json
cat out/plan-entries.csv
```

### 场景 2：器械护士按方案卡备料

1. 术者导出的方案卡进入器械岗备料清单；
2. 护士逐行核对植入型号与尺寸，卡上每条都印着序列 UID 与层号，能当场回查归档确认量的是哪一层；
3. 三方签字位（术者 / 器械护士 / 巡回护士）留痕；缺位时导出会提示，而不是悄悄漏掉。

```bash
# 产物核对：方案卡与 CSV 条目逐行可对上
cat out/plan-entries.csv
```

### 场景 3：质控抽检一次台次

1. 界面顶栏切到「审计调阅」，左边台次板选中这台手术——**两张表一屏看完**：审计时间线（**倒序**，最近在前）逐行给出动作、触发人、状态变化、**依据哪条序列**（带可点回定位串）、哪一版、依据哪条条款；方案版本链给出每版的版本、状态、确认人、条目数与写回回执；
2. 按台次号查出该次方案的全部动作流水，含方案版本之间的增删改差异；
3. 导出默认脱敏，只含 UID、测值与参数名；需要含姓名或住院号时须显式勾选，**这一勾选本身留一行审计**（谁点的、什么时候、勾了哪些字段、为什么）——**勾了但拿不出留痕的授权，字段照样不放行**，脱敏说明里写明为什么；
4. 内审追问「这一版当时按哪版规则判的」——回看得出那一版的判据集合（每条规则的依据条款与算子），查不到就如实说查不到，不拿今天的规则顶替。

```bash
# 这一台手术的审计链（倒序时间线 + 方案版本链）
curl -s http://127.0.0.1:8787/api/v1/cases/TK20261124001/audit

# 显式勾选导出含姓名与住院号（落一行审计；没接审计台账就不生效）
npm run export-consent -- --case-id TK20261124001 --actor D0017 \
  --fields surgeon_name,encounter_no --reason "术前讨论核对住院号"
cat reports/export-consent.json

# 这一版当时按哪版规则判的（回看：版本号 + 当时的判据集合快照）
npm run rule-recall -- --case TK20261124001 --plan-version 1
cat reports/rule-recall.json

# 规则矩阵：有哪些规则、各按哪条条款判、判了多少次、错过多少回
npm run rule-matrix
cat reports/rule-matrix.csv
```

### 场景 4：科室开台前先定「这台怎么看」

1. 信息科按部位编码与手术级别查出这台手术用哪套入路模板，得到几个排版阶段与三步引导（量测 → 核对 → 确认）；
2. 部位没配模板时，返回的不是空白也不是报错，而是**降级后的单视口排版 + 一句原因 + 一条建议动作**，术者照样能量；
3. 换到「核对」这一步时，之前量下的每条测量都被标出「由『量测』步骤产出」，跨步骤串味一眼看见。

```bash
# 查这台手术该按哪套入路模板排版（命中与未命中都看得到）
npm run hanging -- --body-part FEMUR_NECK --level 3 --dept ORTHO
npm run hanging -- --body-part SPINE_Lumbar --level 3 --dept ORTHO   # 未匹配 → 降级并写明原因
cat reports/hanging-template.json
```

### 场景 5：排台系统临时挂不上，方案不能就这么算了

1. 术者已确认方案，写回时排台系统正好在维护（5xx）或内网抖了一下（网络中断）；
2. 这一版**不丢**：队列按 1 秒 / 4 秒 / 16 秒退避自动重投，**每次带同一把幂等键**，所以排台侧最多只存一份方案；
3. 三次退避走完仍未挂上，本版进死信——台次板上写明「进死信待人工处理」，条目与最后错误码按台次可查，等信息科恢复后人工重放；
4. 信息科接手时先看死信（哪一版、卡在哪、重试了几次），重放前系统按 **R1 / R3 / R5 / R7** 复检一遍——不合规**不发出请求**，条目仍留在死信里；合规才用**同一把幂等键**重投，不会产生第二份方案。

```bash
# 入队并跑一轮：挂不上就排下一次退避，报告里写清退避多久后再投
npm run writeback-queue -- --plan tests/samples/plan-sample.json --run
# 只看队列现状：待投递 / 投递中 / 已挂回 / 死信各几条
npm run writeback-queue -- --list
# 只看死信：超次未写回的条目（台次 / 版本 / 最后错误码 / 重试次数 / 时间）
npm run replay-writeback -- --list
# 人工重放：先复检（R1/R3/R5/R7），再按同一把幂等键重投；--actor 是谁重放，--patient-id 是第二种身份查对方式
npm run replay-writeback -- --case TK20261124001 --actor D0099 --patient-id P0001
```

### 场景 6：术前讨论的结论，说了就得能在病历里找到

1. 术者确认方案后，把这次术前讨论的结论连同带序列引用的测量条目一起写回院内病历接口；
2. 回执里带回 `consult_note_id`，这条结论才算**记入病历**——本地台账按这个号落一行，质控与内审调阅时能查到；
3. 院内接口正好在维护（5xx）、网络抖了一下，或者回执**没带凭据**——结论不会丢，它进待写队列，台次板上标「待写」并写明是哪一条（`consult/{台次号}/{版本}`）；
4. 关键的一点：**结论待写不拦人**。术者照常确认方案、台次照常开台；队列按退避重投，送达后这一条自动从「待写」转成「已记入」。

```bash
# 干跑：只装配请求体（令牌打码），不发出
npm run consult-note -- --dry-run
# 真发一次：回显回执里的 consult_note_id（拿不到它就不算记入病历）
npm run consult-note
# 看这一台次现在有哪条待写、哪条已记入
npm run rules-hints
cat reports/consult-note.json
```

### 场景 7：术者在归档影像上量病灶长短径

1. 术者在台次板点开一台手术，视口区按住院号调起该次住院的归档序列，选好序列与层，画面上就是那一层的归档像素；
2. 选「长度」工具，在病灶两端各点一下——读数随点随出（毫米，按 DICOM 像素间距换算），画错了按 Esc 或点「取消本次」，残点不留；
3. 量完落库：这一条带**序列 UID、实例 UID 与层号**，服务端用几何算子重算测值后入库（界面报上来的数字不采信）；
4. 想改？选中这条点「重画选中」再点两点——**同一个测量标识，版本递增，旧版保留**，`GET /api/v1/measurements/{测量标识}/revisions` 查得到上一版量的是哪里；
5. 滚轮缩放、拖拽平移都不影响测量落点：测量点记在影像像素坐标上，放大后它还指着同一层同一处；视口角标常驻显示当前层号与序列 UID（可复制），贴进术前讨论底稿时不用再翻。

```bash
# 这一台次现在量了哪些（带层号）
curl -s "http://127.0.0.1:8787/api/v1/measurements?case_id=<台次号>"
# 某条量过几版、各版点位与测值
curl -s "http://127.0.0.1:8787/api/v1/measurements/<测量标识>/revisions"
```

### 场景 8：术者在方案条目列里核对今天量的每一处尺寸

1. 量完几条后，右侧「方案条目」列逐条列出今天这一台量出来的东西：参数、数值与单位、序列 UID 与层号、证据粒度；
2. **序列级的那条一眼就看出来**：粒度列写「序列级（无层号）」、行底色偏警示色、「序列 · 层」列写「无层号」——它没有落到具体一层，不能与实例级条目混着看；
3. 要把依据贴进术前讨论底稿，点行内的复制按钮，剪贴板里是**完整的序列 UID 与层号**（界面上显示的是缩略的 UID 尾段）；
4. 发现量错了？点这一行，视口直接跳到那一层——跳不动时（比如这条序列不在当前入路模板的视口里、或者归档层号对不上）会把原因和建议动作写在列下方，不留一个让人以为系统坏了的空白画面；
5. 条目太多看不清？按序列、按工具收窄，**筛选口径与导出、审计共用同一套算子**，筛完再导出不会多出或少掉条目。

```bash
# 本台次的方案条目（含筛选项与粒度统计）
curl -s "http://127.0.0.1:8787/api/v1/plan-entries?case_id=<台次号>"
# 只看某条序列上的条目
curl -s "http://127.0.0.1:8787/api/v1/plan-entries?case_id=<台次号>&series_uid=<序列UID>"
# 只看长度类测量
curl -s "http://127.0.0.1:8787/api/v1/plan-entries?case_id=<台次号>&tool=length"
```

### 场景 9：术者在确认层把这一版挂回排台

1. 量完、核对完，术者在底部确认层看到这一版的全貌：台次、方案版本、条目数、改过几次、依据哪几条序列；
2. **先把第二种身份标识带上**（腕带上的患者标识）。不填就**不出现**确认按钮——R5 要求至少两种身份查对方式，只拿住院号不够；
3. 条款复检的结果分两栏摆着：**红底是拒判**（哪一条不合规、缺什么、依据哪份文件哪条条款、怎么补），**黄底是提示**（提醒一下，不拦你确认）；
4. 当前登录工号不是本台次术者时，确认按钮**置灰**并写清「谁不是谁」，R3 的依据可以展开看；
5. 点了「确认这一版」：先落一行确认审计，再进写回队列；确认层切到「写回中」，
   拿到排台系统的真实回执后才变「已写回」；挂了则显示错误码与「重试写回」入口——**条目一条未丢**。

```bash
# 看这一版能不能确认（带工号与第二种身份标识）
curl -s "http://127.0.0.1:8787/api/v1/cases/<台次号>/plans/<版本号>/confirm?actor=<工号>&patient_id=<患者标识>"
# 术者本人确认（真实出站写回：带 Bearer 与幂等键）
curl -s -X POST -H "Content-Type: application/json" \
  -d '{"actor_code":"<工号>","patient_id":"<患者标识>"}' \
  "http://127.0.0.1:8787/api/v1/cases/<台次号>/plans/<版本号>/confirm"
```

### 场景 10：术者把方案卡打出来，器械护士照着备料

1. 术者在台次板上点开这台手术 → 「导出方案卡」：浏览器里打开一页浅色的纸，
   抬头是台次号 / 术者 / 部位 / 级别 / 排台时间，下面是条目表——每行写着参数、数值与单位、
   **证据粒度徽标**（实例级 / 序列级）和「哪条序列、第几层」（等宽，点一下复制）；
2. 三方签字位（术者 / 器械护士 / 巡回护士）在页脚，**缺位时页面上有一条黄底提示**
   写清缺谁、依据哪条条款、怎么补——但**导出不拦**：签字位留空，打印后手签亦可；
3. 点「打印 / 存为 PDF」，选 A4、纵向、勾「背景图形」：工具条与按钮不上纸，
   **条目行不跨页断开**，表头每页重复，页脚还印着「打印后核对三处」的提醒；
4. 确实需要把住院号印在这张纸上（比如随卡送回病房），在工具条上**显式勾选**
   「含术者姓名与住院号」——服务端重新出一版，并且**留一行审计**（谁、何时、哪一版、带了哪些字段）；
5. 也可以直接「下载 HTML 文件」：这份文件**自带样式与脚本**，拷到器械岗的电脑上照样打得出来。

```bash
# 浏览器里看的那一版（默认脱敏）
curl -s "http://127.0.0.1:8787/api/v1/cases/<台次号>/plans/<版本号>/plan-card" | head -20
# 文件导出（自带样式与脚本，文件名含台次号与版本号）
curl -sD - -o /tmp/plan-card.html "http://127.0.0.1:8787/api/v1/cases/<台次号>/plans/<版本号>/plan-card/file" | grep -i content-disposition
# 命令行直接落一份文件（离线可用）
npm run plan-card-export -- --case tests/samples/case-sample.json --plan-version 2
```

### 场景 11：信息科接手这套东西，先跑一遍自检

1. 在院内机上装好 Node（≥22.6）、把代码放到位，把归档与排台的地址和令牌写进环境变量文件
   （`.env` 或 systemd 的 `EnvironmentFile`，**不写进代码、不进镜像**）；
2. `npm run migrate` 建库并迁移（幂等，再跑一次不会重复建表）；
3. `npm run doctor`：逐项看结论——必需环境变量齐不齐、归档与排台通不通（探针用一个不存在的
   PatientID，只验地址与凭据，**不碰患者数据**）、库结构全不全、队列有没有积压、端口占没占、
   磁盘余量够不够；每项都附「怎么办」，**有阻断项时退出码是 1**，可以直接卡在部署脚本里；
4. `npm start` 起常驻服务（或 systemd / PM2 / `docker compose up -d`），浏览器打开
   `http://127.0.0.1:8787/` 进台次板；排台室同事平时就用这个地址；
5. 挂一个监控盯着 `GET /healthz`（**恒回 200**）：载荷里 `database.writable`、
   `queue.dead`、`last_pull.at` 三项用来判断「库写得进吗、方案挂上去了吗、台次数据是新的吗」；
   归档或排台本身有问题时，这个端点不会红——跑 `npm run doctor` 才看得准。

```bash
# 部署前自检（离线：不发出站请求，只查配置、库、队列、端口、磁盘）
npm run doctor -- --skip-network
# 完整自检（含归档与排台连通性探测），报告落 reports/doctor.json
npm run doctor
# 服务起来之后看健康检查
curl -s http://127.0.0.1:8787/healthz | python3 -m json.tool
# 写回队列有死信时看明细并人工重放（重放仍带同一把幂等键，不会产生第二份方案）
npm run replay-writeback -- --list
```

---

## 输出样例

### 方案条目 CSV（`out/plan-entries.csv`）

```csv
param_name,value,unit,tool_name,series_instance_uid,sop_instance_uid,frame_number,granularity,granularity_code,measurement_id,revision,note,study_instance_uid,basis_rule_ids,basis_pointer,geometry
病灶长径,88,mm,length,1.2.840.113619.2.55.3.604688435.782.1750010001,1.2.840.113619.2.55.3.604688435.782.1750010001.12,12,实例级,instance,M001,1,,1.2.840.113619.2.55.3.604688435.782.1750000001,R1,domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html · 国卫医发〔2018〕8号 · 十五、病历管理制度第 4 条,长 88mm
病灶 ROI长径,100,mm,elliptical_roi,1.2.840.113619.2.55.3.604688435.782.1750010002,1.2.840.113619.2.55.3.604688435.782.1750010002.22,,序列级,series,M004,1,缺层号，证据粒度降为序列级（所引实例已知，层号待补）,1.2.840.113619.2.55.3.604688435.782.1750000001,R1,domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html · 国卫医发〔2018〕8号 · 十五、病历管理制度第 4 条,长径 100mm · 短径 60mm
病灶长径（厘米记）,,cm,length,1.2.840.113619.2.55.3.604688435.782.1750010001,1.2.840.113619.2.55.3.604688435.782.1750010001.12,12,待补,unbound,M006,1,单位口径冲突：基准 mm，本条 cm，需人工确认后重录,1.2.840.113619.2.55.3.604688435.782.1750000001,R1;U1,domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html · 国卫医发〔2018〕8号 · 十五、病历管理制度第 4 条 | 工程不变量 · spec.md §2.3（单位口径冲突显式失败·经验推断）,
```

读法：前两行是可直接写回的条目；最后一行是**待补**——同台次单位口径冲突，测值没有落盘，
条目上同时挂着两条依据（R1 绑定成立、U1 单位口径被拒）。待补条目同样留在产物里，没有被悄悄丢掉。

| 列 | 读它做什么 |
|----|------------|
| `study_instance_uid` / `series_instance_uid` / `sop_instance_uid` / `frame_number` | 引用三元组 + 层号：每行都能点回归档的那一层 |
| `granularity` / `granularity_code` | 证据粒度（中文标签 / 机器值），序列级与待补必须显式标出 |
| `basis_rule_ids` | 这行命中的规则号（如 `R1`、`R1;U1`） |
| `basis_pointer` | 依据指针：依据文件 · 文号 · 条款（可与 `tests/gold/` 的人工标注逐字比对） |
| `geometry` | 几何结果快照：ROI 的长短径成对出现，方案卡据此复现测量方式 |

### 方案卡条目行（`reports/plan-card.html`）

```html
<tr data-granularity="instance">
  <td>病灶长径</td>
  <td class="num">88mm</td>
  <td class="gran gran--ok">实例级</td>
  <td class="ref">序列 1.2.840.113619.2.55.3.604688435.782.1750010001 · 层 12</td>
  <td>length · 长 88mm</td>
  <td class="basis">R1 · 十五、病历管理制度第 4 条</td>
  <td></td>
</tr>
```

读法：证据粒度不是只存在库里的字段——方案卡上每行都写着「实例级 / 序列级 / 待补」，
并在引用列写清「哪条序列、第几层」；序列级条目明写「层号待补」。
「测量方式」列带上几何快照（ROI 的长径与短径成对出现），
「依据」列写明这一行按哪条规则、哪份文件、哪条条款判的。

### 方案卡导出页（`out/plan-card-{台次号}-v{版本号}.html`）

术者真正带走的那一张：**自带样式与脚本**的 HTML 文件，拷到别的电脑上、插进病历夹里照样打得出来。
抬头区（姓名与住院号默认脱敏，写成「（未包含）」）、条目表、三方签字位、存 PDF 路径四段：

```html
<div class="head-grid__item head-grid__item--identifiable">
  <dt>术者姓名</dt>
  <dd>（未包含）</dd>
</div>
<div class="hint hint--prompt">
  <p class="hint__title">R6 · 手术安全核查表须纳入病历</p>
  <p class="hint__detail">方案卡导出缺术者、器械护士、巡回护士签名字段位：…缺位只作导出提示，不阻断导出</p>
  <p class="hint__basis">依据：… · 国卫医发〔2018〕8号 · 十一、手术安全核查制度第 3 条</p>
</div>
<div class="sig sig--missing">
  <span class="sig__role">器械护士</span><span class="sig__line"></span>
  <span class="sig__missing">缺器械护士签名字段位（导出后手签亦可）</span>
</div>
```

清单（`reports/plan-card-export.json`）把这一次导出说全，机器可核对：

```json
{
  "file_name": "plan-card-TK20261124001-v2.html",
  "bytes": 39959,
  "deidentification": { "mode": "default", "included_identifiable_fields": [], "excluded_identifiable_fields": ["surgeon_name", "encounter_no"], "audit_required": false },
  "missing_signature_roles": ["surgeon", "scrub_nurse", "circulating_nurse"],
  "r6": { "verdict": "prompted", "detail": "方案卡导出缺术者、器械护士、巡回护士签名字段位：…" },
  "counts": { "total": 7, "instance": 3, "series": 2, "unbound": 2 }
}
```

### 测量导出 CSV（`out/measurements-export.csv`）

术者要带走的那一份：贴进术前讨论底稿、发给器械岗。固定 12 列，**UTF-8 BOM 开头**（Excel 直接双击打开，中文不乱码）。

```csv
case_id,param_name,value,unit,tool_name,study_instance_uid,series_instance_uid,sop_instance_uid,frame_number,granularity,created_by,created_at
TK20261124001,病灶长径,88,mm,length,1.2.840.…,1.2.840.…,1.2.840.…,12,实例级,D0017,2026-11-24T09:12:00+08:00
TK20261124001,入钉角,65.2,°,bidirectional,1.2.840.…,1.2.840.…,1.2.840.…,18,实例级,D0017,2026-11-24T09:21:00+08:00
TK20261124001,病灶 ROI长径,100,mm,elliptical_roi,1.2.840.…,1.2.840.…,1.2.840.…,,序列级,D0017,2026-11-24T09:26:00+08:00
```

读法：

| 看哪一列 | 读它做什么 |
|-----------|------------|
| `value` + `unit` | 测值与它自己的单位；同台次 mm 与 cm 混记时**各留各的**，导出层不换算（换算只允许发生在同一测量的历史版本之间） |
| `granularity` | 实例级 / 序列级 / 待补——缺层号的写序列级，缺绑定键的写待补，不假装更精确 |
| `series_instance_uid` + `sop_instance_uid` + `frame_number` | 每行都能点回归档的那一层 |
| 白名单 | 只有这 12 列，**没有姓名、住院号、患者号**（R7） |

`elliptical_roi` 一条测量导出两行（长径 / 短径）——只导长径会把短径悄悄丢掉，
而短径正是术者判断病灶形态要用的数。核对与乱码排查步骤见 `docs/examples.md`。

### 跳转定位结论（`reports/measurement-jump.json`）

```json
{
  "measurement_id": "M001",
  "granularity": "instance",
  "granularity_label": "实例级",
  "series_instance_uid": "1.2.840.113619.2.55.3.604688435.782.1750010001",
  "frame_number": 12,
  "displayed": false,
  "archive_ready": true,
  "issues": [
    {
      "code": "SERIES_NOT_IN_TEMPLATE",
      "severity": "notice",
      "message": "该测量所在序列未在当前模板中显示：左股骨颈 CT 定位（CT） 不在模板「股骨颈入路模板」的任何视口里"
    }
  ],
  "suggested_action": "请在台次详情中改用含该序列的排版，或联系信息科把该序列并入科室入路模板"
}
```

读法：跳不动时给的是**原因和下一步**，不是一个空白视口。

### 方案条目列（`GET /api/v1/plan-entries`）

```json
{
  "ok": true,
  "case_id": "TK-DEMO-C01",
  "entry_count": 5,
  "case_total": 5,
  "rows": [
    {
      "measurement_id": "Mmwwc8ue9G9W7",
      "param_name": "病灶长径",
      "value": 200,
      "unit": "mm",
      "tool_name": "length",
      "tool_label": "长度测量",
      "series_instance_uid": "1.2.840.113619.2.55.3.604688435.782.1750000001.1",
      "sop_instance_uid": "1.2.840.113619.2.55.3.604688435.782.1750000001.1.2",
      "frame_number": 2,
      "granularity": "instance",
      "granularity_label": "实例级",
      "granularity_display": "实例级",
      "granularity_tone": "ok",
      "evidence_ref": "序列 1.2.840.113619.2.55.3.604688435.782.1750000001.1 · 层 2",
      "revision": 1,
      "edit_count": 0,
      "locatable": true
    },
    {
      "measurement_id": "Mmwwc8ueoU8DP",
      "param_name": "病灶短径",
      "value": 120,
      "unit": "mm",
      "granularity": "series",
      "granularity_label": "序列级",
      "granularity_display": "序列级（无层号）",
      "granularity_tone": "warn",
      "granularity_note": "缺层号，证据粒度降为序列级（所引实例已知，层号待补）",
      "frame_number": null,
      "locatable": false
    }
  ],
  "counts": { "total": 5, "instance": 4, "series": 1, "unbound": 0 },
  "filters": {
    "series": [
      { "value": "1.2.840.113619.2.55.3.604688435.782.1750000001.1", "label": "…1750000001.1（4 条）", "count": 4 }
    ],
    "tools": [
      { "value": "length", "label": "长度测量（2 条）", "count": 2 },
      { "value": "bidirectional", "label": "双向夹角（1 条）", "count": 1 },
      { "value": "elliptical_roi", "label": "椭圆 ROI（1 条）", "count": 1 }
    ],
    "applied": { "series_uid": "", "tool": "" }
  },
  "message": "共 5 条方案条目（实例级 4 · 序列级 1 · 待补 0）"
}
```

读法：`granularity_label` 是**词**（实例级 / 序列级 / 待补），与方案卡、CSV 导出逐字相同；
`granularity_display` 在词后面补一句括号说明（序列级（无层号）/ 待补（缺绑定键）），让术者一眼看出这条到底缺什么。
`entry_count` 与 `case_total` 都是**行**口径：一条椭圆 ROI 测量算两行（长径 + 短径），与导出的行数一致。

### 竖切终端输出

```text
术前影像测量方案系统 · 竖切
  台次：TK20261124001（L_FEMUR_NECK，术者 D0017）
  排台时间：2026-11-25T08:30:00+08:00
  测量记录：6 条 → 方案条目：7 条
  证据粒度：实例级 3 条 / 序列级 2 条 / 待补 2 条
  产物：.../preop-imaging-plan/out/plan-entries.csv
  提示与降级：
    - CASE_STATUS_INVALID 台次状态值「SCHEDULED」不在允许取值内（scheduled / in_progress / confirmed / cancelled），按未知状态处理，不参与状态推进
    - BINDING_UNRESOLVED [M005] 所引实例所属序列缺 SeriesInstanceUID（归档清单中有 1 条不可调起序列），该序列不可调起
    - UNIT_CONFLICT [M006] 单位口径冲突：本台次长度类测量以首条 M001 的 mm 为准，本条记为 cm，未静默换算（coercion_path=none）
```

### 部署自检结论（`npm run doctor`）

```text
术前影像测量方案系统 · 部署自检
  [正常] 环境变量齐备性：必需项齐备，台次取数可用形态 2 种。
      已配置 12 项；台次取数可用形态：排台接口、HIS 只读视图。
  [正常] 归档影像服务连通性：归档可达且凭据有效。
      探测 https://archive.internal.example/dicom-web/studies（探针 PatientID 不存在，只验地址与凭据，不取患者数据） · HTTP 200 · 12 毫秒
  [正常] 排台系统连通性：排台可达且令牌有效（取数与写回用的是同一把令牌）。
      探测 https://or-scheduling.internal.example/api/v1/surgery-cases（当日第 1 页第 1 条，只验连通与授权） · HTTP 200 · 9 毫秒
  [正常] 本地库结构与写权限：库结构完整（第 4 版），可写。
      21 张表 / 27 条索引，写锁探测通过。
  [需留意] 写回队列积压：有 2 条待投递，尚未全部写回。
      待投递 2 · 重试中 0 · 已成功 14。
      怎么办：若长时间不降，查排台接口是否可达（跑本命令的「排台系统连通性」一项）。
  [正常] 入站变更通道：当前走排台回调（POST /api/v1/events/case-changed），轮询通道关闭。
  [正常] 监听端口：端口 8787 空闲，服务可以启动。
  [正常] 磁盘余量：数据目录剩余 47.15 GiB，够用。
  合计 8 项：正常 7 · 需留意 1 · 阻断 0 · 未配置 0
  总判定：有需留意的项，不阻断运行
  产物：.../preop-imaging-plan/reports/doctor.json
  提示：量测、确认、挂回台次在浏览器里做；命令行只负责自检与排障。
```

配置不全时，缺的那几项会直接写清「缺了会关闭哪项能力」与怎么补：

```text
  [阻断] 环境变量齐备性：缺 2 个必需环境变量：OR_SCHEDULING_BASE_URL、OR_SCHEDULING_TOKEN
      OR_SCHEDULING_BASE_URL —— 缺了会关闭「排台台次取数与方案写回」；OR_SCHEDULING_TOKEN —— 缺了会关闭「排台台次取数与方案写回」
      怎么办：OR_SCHEDULING_BASE_URL：填院内排台系统根地址，如 https://or-scheduling.internal.example；OR_SCHEDULING_TOKEN：填排台接口令牌（Bearer），只写进服务进程的环境变量
```

### 健康检查载荷（`GET /healthz`）

```json
{
  "status": "ok",
  "service": "preop-imaging-plan",
  "node_version": "v22.6.0",
  "pid": 51055,
  "started_at": "2026-11-25T06:00:25.456Z",
  "uptime_seconds": 3,
  "database": { "path": "/data/preop-imaging-plan.db", "exists": true, "writable": true, "schema_version": 4, "expected_schema_version": 4, "pending_migrations": 0, "error": null },
  "queue": { "pending": 0, "retrying": 0, "succeeded": 0, "dead": 0, "backlog": 0, "error": null },
  "last_pull": { "at": "2026-11-25T13:58:00+08:00", "source": "台次板快照", "message": "最近一次取数成功；当前入站模式为回调，变更由排台系统推送。" },
  "note": "本端点恒回 200：进程活着就是活着。下游（归档 / 排台）故障请看 doctor 报告。"
}
```

> 健康检查**恒回 200**：归档挂了、排台挂了都不让它变红——否则分不清「本产品挂了」还是「归档挂了」。判断下游是否正常，用 `npm run doctor`。

### 四级绑定链（`npm run binding`）

```text
术前影像测量方案系统 · 四级实体绑定链
  台次：TK20261124001（住院号 ZY20261124001 · 患者标识 P0001）
  身份锚点：P0001 / ZY20261124001
    - M001：台次级 bound → 检查级 bound → 序列级 bound → 实例级 bound
    - M005：台次级 bound → 检查级 bound → 序列级 missing → 实例级 bound
  需人工指定：0 条
  产物：.../preop-imaging-plan/reports/binding-chain.json
```

身份查对不通过时（归档 PatientID 与台次身份锚点不一致），序列级判「歧义」并给出候选：

```text
    - M001：台次级 bound → 检查级 bound → 序列级 ambiguous → 实例级 bound（需人工指定）
        PATIENT_MISMATCH：所引序列的归档 PatientID（P0999）与台次身份锚点（P0001 / ZY20261124001）不是同一人，已转人工指定，不做模糊命中；该患者在归档里的序列共 1 条
```

### 真实规模压测结论（`reports/perf-summary.md`）

```text
达标｜2000 条实例元数据批量解析：实测 0.31 ms，门槛 100 ms｜每条 0.16 µs
达标｜5000 条测量记录批量写入（单事务，含版本快照与事件）：实测 155.45 ms，门槛 1500 ms｜每条 31.09 µs
达标｜5000 条测量记录逐条写入（每条一事务）：实测 449.08 ms，门槛 20000 ms｜逐条路径保留可见成本
达标｜5000 条中按序列筛选（库侧带索引查询）：实测 0.37 ms，门槛 5 ms
      ｜查询计划：SEARCH measurements USING INDEX idx_measurements_series (reference_series_uid=?)
达标｜筛选耗时增长比（命中 30 行不变，表 500 行 → ~4900 行）：实测 0.94 ×，门槛 2 ×
      ｜索引路径 0.94×；同表强制全表扫描 5.36×（扫描成本 ∝ 表行数，索引成本与表大小基本无关）
达标｜100 个方案 × 50 条条目的序列化：实测 5.28 ms，门槛 200 ms
```

读法：最后两行是关键——**命中行数固定、只让表变大**时，走索引的查询几乎不涨（0.94×），
强制全表扫描则涨 5.36×。这就是「按序列筛不是全表扫描」的可核对证据，而不是一句承诺。
（以上为一次实测的抄录；耗时与内存是测量值，每次运行会有小幅抖动，门槛不变。）

### 台次状态机（`npm run case-state`）

```text
术前影像测量方案系统 · 台次状态机
  台次：TK20261124001（当前「已确认」 · 更新于 2026-11-25T01:23:00+08:00 · 操作人 writeback-queue）
  现在可推进：已取消（方案已确认但手术改期，台次取消（原方案与写回记录保留可回查））
  状态历史 2 行：
    - 待开始 → 进行中 · D0017 · 2026-11-25T01:22:57+08:00
    - 进行中 → 已确认 · writeback-queue · 2026-11-25T01:23:00+08:00 · 回执 RC-20261124-0001
  迁移表：合法 5 条 + 非法 11 条 = 16/16 种组合（穷举无遗漏）
  产物：.../preop-imaging-plan/reports/case-state.json
```

非法跳转一律拒绝，库里的状态与历史**一行都不动**：

```text
  拒绝：CASE_INVALID_TRANSITION：不得回退到「待开始」：台次状态只能前进（in_progress → scheduled）
  台次状态未改动（非法推进不落库）
```

「已确认」只认真实回执，手工点按钮推不动：

```text
  拒绝：CASE_RECEIPT_MISSING：台次置为「已确认」只能由方案写回的真实回执驱动：未携带回执码，不接受手工置位
  拒绝：CASE_ROLE_NOT_ALLOWED：「术者」无权把台次推进到「已确认」；该状态只允许：系统（写回队列）
```

台次状态只有 4 个（待开始 / 进行中 / 已确认 / 已取消），从 × 到共 16 种组合：
合法 5 条、非法 11 条**逐条写明拒绝理由**，不存在「表里没写就当非法」的兜底。

### 方案状态机（`npm run plan-state`）

方案这一版走到哪一步，由五条**事实**推进：术者提交待确认、写回成功（真实回执）、写回失败、
队列重投本版、方案作废。写回失败是**常态分支**而不是异常——院内排台偶尔超时、偶尔 4xx，
都得落到一个明确状态上，不能既不写回也不报错，更不能显示成「已写回」。

```text
术前影像测量方案系统 · 方案状态机
  方案：TK20261124001 第 1 版（当前「已写回」 · 幂等键 plan/TK20261124001/1 · 更新于 2026-11-25T05:20:56+08:00）
  推进：待确认 → 已写回（方案写回成功（真实回执） · 系统（写回队列） writeback-queue）
  回执：RC-001（响应码 200）
  现在可推进：已作废（撤销本版方案（提交更高版本并作废当前版）：写回记录与条目保留可回查，不物理删除）
  状态历史 4 行：
    - 草稿 → 待确认 · D0017 · 2026-11-25T05:20:56+08:00 · 幂等键 plan/TK20261124001/1
    - 待确认 → 写回失败 · writeback-queue · 2026-11-25T05:20:56+08:00 · 回执 RC-500（500）
    - 写回失败 → 待确认 · writeback-queue · 2026-11-25T05:20:56+08:00 · 幂等键 plan/TK20261124001/1
    - 待确认 → 已写回 · writeback-queue · 2026-11-25T05:20:56+08:00 · 回执 RC-001（200） · 幂等键 plan/TK20261124001/1
  迁移表：合法 8 条 + 非法 17 条 = 25/25 种组合（穷举无遗漏）
  产物：.../preop-imaging-plan/reports/plan-state.json
```

「已写回」只认真实回执——2xx 与 409 才算（409 是排台侧已存过同一份方案，重投不新建）：

```text
  拒绝：PLAN_RECEIPT_MISSING：方案置为「已写回」只能由写回客户端的真实回执驱动：未携带回执，不接受本地置位
  拒绝：PLAN_RECEIPT_REJECTED：回执响应码 500 不是 2xx 也不是 409，不得置为「已写回」：写回客户端拿到真实回执才算数
  拒绝：PLAN_ROLE_NOT_ALLOWED：「术者」无权把方案推进到「已写回」；该状态只允许：系统（写回队列）
  方案状态未改动（非法推进不落库）
```

方案状态有 5 个（草稿 / 待确认 / 已写回 / 写回失败 / 已作废），从 × 到共 25 种组合：
合法 8 条、非法 17 条**逐条写明拒绝理由**。「已作废」是终态；「写回失败」不得直接跳「已写回」，
必须先回「待确认」由写回客户端重新拿到回执——失败一次就等于成功，是这条状态机最不能松的口子。

### 方案版本链（`npm run plan-version`）

方案改了要能说清「改了什么、谁改的、什么时候改的」。同一台次下方案一版一版往前长，
版本号**连续递增且不重复**；撤销不是删掉旧版，而是**以更高版本表达撤销**——
旧版本的条目、状态与审计行一行都不物理删除，质控与内审调阅时查得到「这台手术改过几次」。

```text
术前影像测量方案系统 · 方案版本链
  台次 TK20261124001：共 2 版，当前版本指针 2
    - 第 1 版 · 草稿 · 条目 7 条 · D0017 · 2026-11-25T05:28:05+08:00
        备注：术前讨论后的第 1 版方案
    - 第 2 版 · 草稿 · 条目 7 条 · D0017 · 2026-11-25T05:28:05+08:00
        备注：术前讨论后把病灶长径改到 120mm
  链完整性：连续 · 版本号唯一
  产物：.../preop-imaging-plan/reports/plan-version.json
```

两版差异逐条列出（术者在术前讨论里最常问的一句话）：

```text
术前影像测量方案系统 · 方案版本差异
  第 1 版 → 第 2 版：新增 0 条、删除 0 条、修改 1 条、未变 6 条
    ~ 「病灶长径」：测值 88 → 120；长度 88 → 120
  产物：.../preop-imaging-plan/reports/plan-version.json
```

改一条、改层号、改引用都进差异列表；数值按 **0.01 容差**比较（88 与 88.0000001 不算「改过了」，
否则差异列表全是噪声，真正该看的改动反而被淹掉）。撤销当前版的写法：

```text
术前影像测量方案系统 · 方案版本链
  已提交撤销版：第 3 版撤销第 2 版（当前版状态「已作废」，旧版本保留可回查，不物理删除）
```

### 幂等台账（`npm run idempotency`）

术者连点两下「提交」、排台岗在两个窗口各提交一次——**同一次提交只算一次**。
幂等键 `plan/{台次号}/{版本号}` 由台次与版本共同决定，**不接受请求体自由指定**；
键相同即视为同一次投递，回放**首次**的结果（首次的回执码、首次的确认时间），不新建第二份。

```text
术前影像测量方案系统 · 幂等键与重复提交去重
  幂等键：plan/TK20261124001/1（由台次与版本共同决定，不接受请求体自由指定）
  第 1 次提交：新建一份方案 · 第 1 版 · 条目 7 条
  第 2 次提交（原样重投）：回放首次结果，未新建第二份 · 首次回执码 尚无（还没写回） · 首次确认人 尚无（还没确认）
  台次上现有：版本 1 份 · 条目 7 条 · 幂等台账 1 行
  产物：.../preop-imaging-plan/reports/idempotency.json
```

带上一个对不上的键，当场被拒（退出码 1，方案与台账一行不动）：

```text
  拒绝：PLAN_IDEMPOTENCY_KEY_MISMATCH：幂等键必须由台次与版本共同决定，应为「plan/TK20261124001/1」，收到的是「plan/TK20261124001/9」
  幂等键由台次与版本共同决定；拒绝时方案与台账一行都不动
```

并发同键提交时**只有一个写入**，另一个等首次结果返回——数据库唯一索引加事务保证，
两个真实进程同时提交同一键也只留一份方案（测试里有两个子进程并发提交同一键的断言）。

### 状态迁移审计（`npm run audit`）

质控与内审问的是四个问题：**什么时候、谁、依据哪条序列、哪一版**。
这一条链由**只追加**的审计表逐行记下，任何一次改动都改不动它。

```text
术前影像测量方案系统 · 状态迁移审计
  台次：TK20261124001 · 第 1 版 · 幂等键 plan/TK20261124001/1
  · 提交方案版本：新建一版方案
  · 术者提交待确认：已推进（状态迁移留一行审计）
  · 术者本人确认：已记录（恰好一行确认审计）
  · 写回并拿到回执：已推进（写回类审计，带幂等键与回执码）
  · 台次状态推进到已确认：已推进（台次级审计，与方案审计互相印证）
  · 导出测量明细：已导出（导出类审计）
  审计行 6 行：状态迁移 3 · 确认 1 · 写回 1 · 导出 1
  依据序列 4 条（每条带 UID 三元组 + 层号 + 可点击定位串）· 条款依据 2 条
  产物：.../preop-imaging-plan/reports/audit-trail.json
```

逐行读回来的样子（`reports/audit-trail.json` 的 `timeline` 段，每行一句可读说明）：

```text
2026-11-24T09:00:00+08:00 D0017（第 1 版）状态迁移·方案状态迁移（draft → pending_confirm）；依据 序列 …1750010001 · 第 12 层、序列 …1750010002 · 第 18 层；条款 R1、U1
2026-11-24T09:20:00+08:00 D0017（第 1 版）确认·术者本人确认（pending_confirm → pending_confirm）；依据 序列 …1750010001 · 第 12 层；条款 R1、U1
2026-11-24T09:35:00+08:00 writeback-queue（第 1 版）写回·写回成功（真实回执）（pending_confirm → written_back）；依据 …；回执 RC-DEMO-0001
```

「依据哪条序列」不是一句文字，而是**可点的定位串**：每条引用带 UID 三元组 + 层号 + 定位串，
点开走 `GET /api/v1/audit/series-ref` 就能回到影像那一层；层号缺失时粒度显式降为序列级。

### 审计调阅页签与导出白名单（`GET /api/v1/cases/{台次号}/audit` + `POST .../export-consents`）

界面「审计调阅」页签拿到的是同一份数据，**倒序**（最近在前）：

```text
审计调阅 · 台次 TK20261124001 · 2 条留痕 · 2 个版本

方案版本链
  版本   状态       确认人  条目数  写回回执
  第 2 版  待确认    D0017    7      尚未写回
  第 1 版  已挂回台次 D0017    5      已挂回台次（回执 RC-DEMO-0001）

审计时间线（最近在前）
  时间                动作    触发人  状态变化                            版本      依据序列                 依据条款
  2026-11-24 09:20    确认    D0017   pending_confirm → pending_confirm  第 2 版   序列 1.2.840.2 · 第 12 层  国卫医发〔2018〕8号 · 十五、病历管理制度第 4 条
  2026-11-24 09:00    状态迁移 D0017  draft → pending_confirm            第 2 版   —                        —
```

导出侧的闸门（**三处导出面共用同一张登记表**）：

```text
术前影像测量方案系统 · 导出含明细勾选（R7）
  台次：TK20261124001
  操作人：D0017
  勾选字段：surgeon_name、encounter_no
  理由：术前讨论核对住院号
  授权 id：consent/TK20261124001/2026-11-24T09:00:00+08:00/D0017
  有效期至：2026-11-24T09:30:00+08:00
  审计行：#7 2026-11-24T09:00:00+08:00
  产物：.../preop-imaging-plan/reports/export-consent.json
```

**勾了但没留痕不放行**：勾选框勾上了、但拿不出留痕的授权（谁点的、什么时候、为什么都没记），
方案卡抬头那两个位置照旧写「（未包含）」，脱敏说明里写明「拿不出留痕的勾选授权，因此未放行」——
不让术者以为「勾了怎么还是（未包含）」。完整调阅口径见 `docs/audit.md`。

### 写回排台系统的请求与回执（`npm run writeback`）

术者点下「挂回台次」之后，真正发生的是一次带幂等键的 `POST`。
排台侧的列名有中文写法也有英文写法，**先归一再序列化**——两份写法写出去的请求体逐字段相等。

```text
术前影像测量方案系统 · 写回排台系统
  台次：TK20261124001 · 第 1 版 · 状态 pending_confirm
  幂等键：plan/TK20261124001/1
  条目：3 条（每条带序列 UID 与层号）
  请求：POST https://or-scheduling.internal.example/api/v1/surgery-plans
  回执：RC-20261125-0011 · HTTP 200
  产物：.../preop-imaging-plan/reports/writeback-request.json
```

排台侧收到的请求体（`reports/writeback-request.json` 的 `request.body` 段，脱敏样例）：

```json
{
  "case_id": "TK20261124001",
  "encounter_no": "ZY20261124001",
  "plan_version": 1,
  "status": "pending_confirm",
  "confirmed_by": "D0017",
  "confirmed_at": "2026-11-24T09:00:00+08:00",
  "entries": [
    {
      "param_name": "病灶长径",
      "value": 88,
      "unit": "mm",
      "series_instance_uid": "1.2.840.113619.2.55.3.604688435.782.1750010001",
      "sop_instance_uid": "1.2.840.113619.2.55.3.604688435.782.1750010001.12",
      "frame_number": 12,
      "granularity": "instance"
    },
    {
      "param_name": "病灶短径",
      "value": 60,
      "unit": "mm",
      "series_instance_uid": "1.2.840.113619.2.55.3.604688435.782.1750010001",
      "sop_instance_uid": null,
      "frame_number": null,
      "granularity": "series"
    }
  ]
}
```

要点：**每条条目都带序列 UID**，实例级条目还带层号；层号取不到的条目粒度显式降为序列级，
不假装更精确。请求头带 `Idempotency-Key: plan/TK20261124001/1`（键由台次与版本共同决定），
令牌只从环境变量读、只发往受信排台根内的地址，日志里只落「本次是否带凭据」这一个布尔位。

### 写回回执分类（`npm run writeback-receipts`）

术者点下「挂回台次」之后，排台系统回什么决定台次板上挂什么徽标、这份方案进不进重试队列。
**分类错了，界面就会显示「已挂回台次」而排台上根本没有这份方案**——所以口径逐类写死，不靠兜底。

```text
术前影像测量方案系统 · 写回回执分类
  分类口径：8 类（accepted / duplicate 视为已挂回）
  HTTP 201  accepted                 徽标「已挂回台次」 → mark_written_back / 状态 written_back
  HTTP 200  accepted_without_receipt 徽标「回执缺失」 → enqueue_retry / 状态 不推进
  HTTP 409  duplicate                徽标「已挂回台次（幂等冲突）」 → return_first_result / 状态 written_back
  HTTP 422  rejected                 徽标「写回被驳回」 → hold_for_manual_fix / 状态 write_failed
  HTTP 503  upstream_error           徽标「排台服务异常」 → enqueue_retry / 状态 write_failed
  不变量自查：通过
```

排台侧逐字段驳回时，界面拿到的是**一条条指着字段的原因**，不是一句「写回失败」：

```text
entries[0].frame_number：层号超出序列声明的切片数
entries[1].value：数值必须大于 0
```

| 排台系统回了什么 | 分类 | 台次徽标 | 进重试队列 | 方案状态 |
|---|---|---|---|---|
| 2xx 且带回执码 | `accepted` | 已挂回台次 | 否 | `written_back` |
| 2xx 但没有回执码 | `accepted_without_receipt` | 回执缺失 | 是（同一幂等键） | **不推进**，留在 `pending_confirm` |
| 409 幂等冲突 | `duplicate` | 已挂回台次（幂等冲突） | 否 | `written_back` |
| 4xx 逐字段驳回 | `rejected` | 写回被驳回 | 否（等人改） | `write_failed` |
| 5xx 服务异常 | `upstream_error` | 排台服务异常 | 是 | `write_failed` |
| 网络中断 / 超时 | `network_interrupted` | 连不上排台系统 | 是 | `write_failed` |
| 1xx / 3xx 等意料之外 | `unknown_response` | 回执异常 | 否 | `write_failed` |
| 请求根本没发出（配置 / 载荷问题） | `not_sent` | 未发出请求 | 否（先修配置） | `write_failed` |

### 写回重投队列（`npm run writeback-queue`）

排台系统临时挂不上（服务在维护、内网抖一下）时，这一版方案**不能就这么算了**——
术者以为挂回去了，器械岗按一份不存在的方案备料，比直接报失败更糟。
队列接管这段：挂不上就按 **1 秒 / 4 秒 / 16 秒**退避重投，**最多 3 次**；
三次退避走完仍未拿到真回执，本版进死信，条目一条不丢，等人工重放。
每次重投带**同一把**幂等键 `plan/{case_id}/{plan_version}`，所以重投**不会产生第二份方案**。

```text
术前影像测量方案系统 · 写回重投队列
  退避口径：第 1 次 1000 毫秒、第 2 次 4000 毫秒、第 3 次 16000 毫秒；最多重试 3 次
  入队：TK20261124001 第 1 版 · 幂等键 plan/TK20261124001/1 · 3 条条目 · 首次入队
  本轮投递：取出 1 条
  队列现状：待投递 0 · 投递中 0 · 已挂回 0 · 死信 1
  报告：…/reports/writeback-queue.json
```

报告 `reports/writeback-queue.json` 逐条给出这一版挂在哪、还差什么：

| 队列状态 | 含义 | 界面徽标 | 下一步 |
|---|---|---|---|
| `pending` | 在队列里等下一次投递 | 待投递 | 退避到点自动重投（带同一把幂等键） |
| `retrying` | 正在向排台系统投递 | 投递中 | 拿到回执即收尾 |
| `succeeded` | 拿到 2xx / 409 真回执，方案已挂回台次 | 已挂回台次 | 方案状态推进到「已写回」 |
| `dead` | 不可重试（4xx 驳回）或退避用尽 | 进死信待人工处理 | 条目保留，等人工重放通道处理 |

```json
{
  "queue_state": "pending",
  "idempotency_key": "plan/TK20261124001/1",
  "receipt_class": "upstream_error",
  "badge": "排台服务异常",
  "written_back": false,
  "http_status": 503,
  "error_code": "WRITEBACK_UPSTREAM",
  "attempt_count": 1,
  "retry_count": 1,
  "backoff_ms": 1000,
  "next_attempt_at": "2026-11-24T09:00:01.000Z",
  "plan_status": "pending_confirm"
}
```

### 写回死信与人工重放（`npm run replay-writeback`）

退避用尽之后，这一版方案**留在死信里等人接手**——不是丢掉，也不是自动复活。
重放前系统按条款复检一遍（R1 / R3 / R5 / R7），不合规的内容**不发出任何请求**；
复检通过才用**同一把**幂等键重投，排台侧按 409 幂等冲突返回首次结果，不产生第二份方案。

```text
术前影像测量方案系统 · 写回死信与人工重放
  死信：台次 TK20261124001 共 1 条
    · 第 1 版 · 最后错误 WRITEBACK_UPSTREAM（HTTP 503）· 已重试 3 次 · 进死信 2026-11-24T22:15:37.666Z · 条目 3 条未丢
  复检：四条全过
    R1 通过 · 本版 3 条条目都绑到了序列或实例，可点回归档
    R3 通过 · 确认人「D0017」与本台次术者一致
    R5 通过 · 身份查对齐备：住院号 ZY20261124001 + 患者标识 P0001，未用床号作标识
    R7 通过 · 写回体字段在排台契约白名单内，未夹带患者可识别明细；本版含住院号与术者工号，本次重放已按 R7 在审计留痕
  重放：第 1 版 → 人工重放成功：已挂回台次（回执 RC-20261124-0211 · HTTP 201）
  回执：RC-20261124-0211 · HTTP 201
  方案状态：write_failed → written_back
  条目去向：方案条目已随本版方案挂回排台系统。
  建议动作：无需处理；可在排台板上核对回执号，器械岗按本版方案备料。
```

复检四条各自说什么（被拒时逐条写清缺什么，**不笼统提示**）：

| 规则 | 复检什么 | 不满足时的口径 |
|---|---|---|
| R1 | 每条条目都绑到具体影像序列或实例 | 第 N 条既没有序列标识也没有实例标识：无法追溯这条数出自哪张片子 |
| R3 | 确认人是本台次术者本人 | 确认人「D0017」与本台次术者「D0321」不是同一人 |
| R5 | 至少两种身份查对方式，且不以床号作标识 | 取不到第二种身份标识（患者标识）：请带上患者标识后重试 |
| R7 | 写回体只含排台契约白名单内的字段，不夹带患者可识别明细 | 方案对象含患者可识别明细字段「patient_name」：不得随写回送出 |

完整报告见 `reports/writeback-safety.md`（含逐条断言表与八类回执的置位口径），原始演练数据见 `reports/writeback-safety-live.json`。

### 条款硬拒判闸口（`npm run rules`）

写回之前先按条款判一遍。**只判不发**——排台系统那边一个字节都不动：

```text
术前影像测量方案系统 · 条款硬拒判闸口
  台次：TK20261124001 · 第 1 版 · 状态 pending_confirm
  · R1 方案条目必须绑定到具体影像序列或实例：通过 —— 本版 3 条条目都绑到了序列或实例，可点回归档
  · R3 方案须由术者本人确认：通过 —— 确认人「D0017」与本台次术者一致
  · R5 至少两种身份查对方式，禁以床号标识：通过 —— 身份查对齐备：住院号 ZY20261124001 + 患者标识 P0001，未用床号作标识
  · R7 患者诊疗信息使用遵循合法依规正当必要：通过 —— 写回体字段在排台契约白名单内，未夹带患者可识别明细
  · R9 同台次同版本重复提交不得产生第二份方案：通过 —— 幂等键「plan/TK20261124001/1」由台次与版本共同决定
  结论：五条硬拒判全过，本次可以写回排台系统
  本次只判定，未向排台系统发出任何请求。
  产物：reports/rules-gate.json
```

判不过时逐条点名缺什么，并给出依据指针（文件 + 文号 + 条款），报告落 `reports/rules-gate.json`：

```json
{
  "writable": false,
  "message": "复检未通过：R3 不满足，本次不向排台系统发出请求",
  "missing": ["R3：确认人「D0321」与本台次术者「D0017」不是同一人：方案须由术者本人确认"],
  "findings": [
    {
      "rule_id": "R3",
      "title": "方案须由术者本人确认",
      "verdict": "rejected",
      "detail": "确认人「D0321」与本台次术者「D0017」不是同一人：方案须由术者本人确认",
      "missing_fields": ["confirmed_by"],
      "error_code": "RULE_R3_NOT_SURGEON",
      "basis": [
        {
          "pointer": "domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html · 国卫医发〔2018〕8号 · 八、术前讨论制度第 1 条",
          "clause": "八、术前讨论制度第 1 条",
          "text": "除以紧急抢救生命为目的的急诊手术外，所有住院患者手术必须实施术前讨论，术者必须参加。"
        }
      ]
    }
  ],
  "scope_note": "硬拒判只作用于写回：本次判定不改变排台看板与台次状态。"
}
```

闸口真的接在出站请求之前——`npm run check:rules-gate-live` 用**真实本地 HTTP 排台替身**验过：
合规方案放行（替身收到 **1** 次 `POST /api/v1/surgery-plans`），
确认人不是本台次术者的方案**替身收到 0 次请求**、命令行退出码 1。

### 条款提示组与红底 / 黄底分流（`npm run rules-hints`）

除硬拒判外的四条规则以**提示**形态落地：命中了也**不阻断**方案确认、排台与开台。
界面按底色分流——**红底 = 不写回，黄底 = 提醒一下，灰底 = 判不了（不提示也不报错）**：

```text
术前影像测量方案系统 · 条款提示组（R2 / R4 / R6 / R8）
  台次：TK20261124001 · 第 1 版
  · R2 术前讨论结论须记入病历：提示 —— 术前讨论结论回写未成功，已进待写队列（待投递 · consult/TK20261124001/1）：结论待写，方案确认不受阻断
  · R4 术前讨论完成后方可开具手术医嘱：提示 —— 手术医嘱已开，但本台次方案还没有术者本人确认：条款要求术前讨论完成后方可开具手术医嘱，本条只作提示，不阻断排台与开台
  · R6 手术安全核查表须纳入病历：通过 —— 方案卡导出已带术者、器械护士、巡回护士三方签名字段位：手术安全核查表随方案卡一起纳入病历
  · R8 手术分级授权口径：不适用 —— 未配置院内手术授权目录：目录没配就说成不合规是不成立的，本次不提示，也不报错
  红底（拒判）：0 条
  黄底（提示）：2 条
  灰底（不适用）：1 条
  结论：无硬拒判、有 2 条提示（R2、R4）：不阻断流程
  本次只判定，未向排台系统与院内病历接口发出任何请求。
  产物：reports/prompt-rules.json
```

提示正文自带**条款原文**与依据指针，界面不必回查语料就能把依据摆在提示里：

```json
{
  "rule_id": "R4",
  "title": "术前讨论完成后方可开具手术医嘱",
  "verdict": "prompted",
  "tone": "prompt",
  "detail": "手术医嘱已开，但本台次方案还没有术者本人确认：条款要求术前讨论完成后方可开具手术医嘱，本条只作提示，不阻断排台与开台",
  "clause_text": "术前讨论完成后，方可开具手术医嘱，签署手术知情同意书。",
  "basis": [
    "domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html · 国卫医发〔2018〕8号 · 八、术前讨论制度第 3 条"
  ],
  "missing_fields": ["plan.confirmed_by"],
  "action": "请术者确认本版方案后重新核对；未确认不影响开台，但术前讨论底稿上会留一条提示。",
  "state": "order_before_confirm"
}
```

**R8 目录未配置时判「不适用」**——拿自己的配置缺失去说科室不合规，是这条最容易做坏的地方：

```text
· R8 手术分级授权口径：不适用 —— 未配置院内手术授权目录：目录没配就说成不合规是不成立的，本次不提示，也不报错
```

### 术前讨论结论回写（`npm run consult-note`）

把术前讨论结论按院内契约写回病历接口，并把回执里的 `consult_note_id` 拿回来——
**没有这个号，结论就没记进病历**：

```text
术前影像测量方案系统 · 术前讨论结论回写（记入病历）
  台次：TK20261124001 · 第 1 版
  幂等键：consult/TK20261124001/1
  结论条目：7 条（每条带序列 UID 与层号）
  结果：已记入病历 · consult_note_id=CN-20261124-0099 · 队列状态=（无）
  结论待写不阻断方案确认、排台与开台。
  产物：reports/consult-note.json
```

回写失败时结论**进待写队列**而不是拦住流程（`reports/consult-note.json` 落 `r2_view` 与 `r2` 两段）：

```json
{
  "result": {
    "recorded": false,
    "consult_note_id": null,
    "http_status": 500,
    "queued": true,
    "queue_state": "pending",
    "failure_reason": "CONSULT_NOTE_HTTP：病历服务维护中",
    "blocks_confirmation": false
  },
  "r2": {
    "verdict": "prompted",
    "detail": "术前讨论结论回写未成功，已进待写队列（待投递 · consult/TK20261124001/1）：结论待写，方案确认不受阻断"
  }
}
```

压力集（`npm run eval:gold:stress`）只跑鲁棒性，**它的结果不进上面任何一格**——
`reports/stress-eval.json` 里压根没有这三个字段。

### 误判归因与规则修正闭环（`npm run eval:gold -- --attribute`）

```text
归因            : 本轮无归因对象（实测误判 0 条）——改由受控回归探针给出脆弱度排序
误判类型分布    : {"should_pass_but_rejected":30,"should_reject_but_passed":38,"basis_pointer_wrong":4,"criterion_direction_wrong":33}
受控回归探针    : 16 条，最脆弱规则 widened:R5（翻转 39 条）
判据代码未改动  : 是（sha256 前后一致）
口径缺口        : D-04（影响 30 例）
产物            : reports/gold-attribution.json、reports/gold-attribution.md
```

**四类误判**（分类口径与修正方向）：

| 误判类型 | 判定口径 | 条数 | 首要修正方向 |
|---|---|---|---|
| 应判过却拒判 | 期望 pass，实判 reject / degrade / warn | 30 | 改判据 |
| 应拒判却放过 | 期望 reject / degrade / warn，实判 pass | 38 | 补负样本 |
| 依据指针错误 | 判定档一致，依据指针没落在人工标注那一条 | 4 | 改分流 |
| 判据方向错 | 规则集合与人工标注不一致，或 reject 与 degrade 档位错配 | 33 | 改判据 |

**规则级误判贡献**（归因**不是互斥划分**：一条误判可能牵涉两条规则，占比之和可能超过 100%）：

| 规则号 | 判据位置 | 误判贡献 | 实测 / 探针 | 占误判比例 | 主要错误类型 | 修正方向 |
|---|---|---|---|---|---|---|
| R5 | `server/src/domain/binding.ts:validateIdentityKeys`（第 310 行） | 66 | 0 / 66 | 62.9% | 判据方向错 | 改判据 |
| R1 | `server/src/rules/engine.ts:checkR1`（第 234 行） | 12 | 0 / 12 | 11.4% | 应拒判却放过 | 补负样本 |
| R9 | `server/src/rules/engine.ts:checkR9`（第 422 行） | 11 | 0 / 11 | 10.5% | 应拒判却放过 | 补负样本 |
| R3 | `server/src/rules/engine.ts:checkR3`（第 305 行） | 3 | 0 / 3 | 2.9% | 应拒判却放过 | 补负样本 |
| R7 | `server/src/rules/engine.ts:checkR7`（第 403 行） | 2 | 0 / 2 | 1.9% | 应拒判却放过 | 补负样本 |

> 「实测 / 探针」两列分清来源：**实测** = 名义基线真实产生的误判；**探针** = 受控回归探针人为制造的回归。
> 本轮实测列全为 0，说明当前判据在金标准上没暴露问题；但也说明一旦该规则判据漂移，它会是这样一批样例的下场。

**受控回归探针**（只动输入与判定结果的组装，一行判据代码都不改）：

| 探针 | 回归情景 | 翻转条数 | 探针态 precision / recall / 拒判率 |
|---|---|---|---|
| `lost:R1` | 绑到哪张片子说不清，方案照样放行 | 12 | 0.7143 / 1.0000 / 0.0000 |
| `lost:R9` | 同一台次同一版本重复提交产生第二份方案 | 7 | 0.8108 / 1.0000 / 0.0000 |
| `lost:R5` | 缺第二标识、夹带床号的方案被放行 | 3 | 0.9091 / 1.0000 / 0.0000 |
| `widened:R5` | 现场把 R5 写宽成「台次带床号即须按床号核验」，正常台次被整批拦下 | 39 | 0.0000 / 0.0000 / 1.0000 |
| `routing:R9` | 版本链各子情形统一挂 R9 一条依据——判定档没变，依据却指错了条款 | 0（判定档不变） | 1.0000 / 1.0000 / 0.0000 |

**前后三个数并列（回归可比基线）**：

| 场景 | precision | recall | 拒判率 | 判定 |
|---|---|---|---|---|
| 名义基线（`npm run eval:gold`） | 1.0000 | 1.0000 | 0.0000 | 达标 |
| 受控回归 `widened:R5`（修正前） | 0.0000 | 0.0000 | 1.0000 | 不达标 |
| 恢复该判据后（修正后） | 1.0000 | 1.0000 | 0.0000 | 达标 |

> **翻转 0 条 ≠ 这条规则稳健**：R2 / R8 在本轮金标准里**没有任何样例落到该规则上**（覆盖缺口），
> 探针翻不动它是因为没料可翻，不是它经得起改——要补覆盖样例后才谈得上脆弱度。
>
> **本轮实测误判 0 条**时，报告写的是「**本轮无归因对象**」并给出上表第一行的基线三个数供下轮比对，
> 而不是「没有规则贡献误判」——后者是**没有结论**，不是「结论是没有问题」。
>
> **口径缺口 D-04 单列登记**：金标准 30 条正例记了依据指针，但判定内核对 pass 档零信号不产出依据，
> 现有统计口径只比负例，这段差异**没有被任何指标测到**。本轮**不自行改口径**（改口径等于改判分），
> 列为待裁定项。

### 规则矩阵（`npm run rule-matrix`）

`reports/rule-matrix.csv`——九列固定口径，一行一条规则（摘录，完整表见产物）：

```csv
rule_id,basis_file,basis_doc_number,basis_clause,operator,decidability,hit_count,false_positive_count,status
R1,domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html,国卫医发〔2018〕8号,十五、病历管理制度第 4 条,reference_series_uid ∪ sop_instance_uid 必填其一；UID 经 QIDO-RS 存在性校验；缺 → 拒判并入待补清单,可判定,18,0,生效
R3,domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html,国卫医发〔2018〕8号,八、术前讨论制度第 1 条,confirmed_by == case.surgeon_code；不等 → 拒写回,可判定,12,0,生效
R9,（工程不变量 · 无官方文件）,（无官方文号 · 经验推断）,spec.md §5 R9,Idempotency-Key 去重；重复提交返回首次结果，不新建,可判定（工程不变量）,3,0,生效（工程不变量）
```

配套的 `reports/rule-matrix.json` 另记：判据版本号（`rv-0002`）、三段指纹（依据 / 规则定义 / 判据代码）、
孤儿行核对结论（几行、零孤儿）、命中数与误判数的口径说明。

> **误判数这一列本轮是 0**：68 例金标准逐条一致，实测误判 0 条。
> 这是**「本轮没测出错」**，不是「规则不会错」——受控回归探针量出的脆弱度另列在
> `reports/gold-attribution.md`，不混进这一列（人造回归 ≠ 现场判错）。

### 判据版本回看（`npm run rule-recall`）

```text
术前影像测量方案系统 · 判据版本回看
  台次：TK20261124001 · 第 1 版 · 本版条目 7 条
  判据版本：rv-0002（登记于 2026-11-25T15:08:45+08:00）
  指纹：88a5fef98a06…
  当时的判据集合：
    · R1 方案条目必须绑定到具体影像序列或实例｜十五、病历管理制度第 4 条｜生效
    · R3 方案须由术者本人确认｜八、术前讨论制度第 1 条｜生效
    · R9 同台次同版本重复提交不得产生第二份方案｜spec.md §5 R9｜生效（工程不变量）
```

> 查不到时命令打印「查不到——{原因}」并以退出码 1 结束：
> **不拿当前判据顶替当时的判据**。拿今天的规则冒充那天用的规则，正是这一层要防的事。

### 台次取数归一（`npm run case-adapter`）

```text
术前影像测量方案系统 · 台次取数归一
  中文列名来源：case-rows-cn.json（11 列）
  英文列名来源：case-rows-en.json
  归一结果：台次 3 条 · 降级 2 行（第 4 行 CASE_ROW_MISSING_FIELD / 第 5 行 CASE_ROW_BAD_TIME）
  两种列名写法逐字段比对：一致
  缺关键列来源：整批拒收（缺 case_id、scheduled_at）
  产物：…/reports/case-adapter.json
```

归一后的台次记录长这样（同一批事实，换成英文列名读进来也是这十个字段的值）：

```json
{
  "case_id": "TK-DEMO-001",
  "encounter_no": "ZY-DEMO-001",
  "patient_id": "P-DEMO-001",
  "dept_code": "ORTHO",
  "operation_level": "IV",
  "body_part": "L_FEMUR_NECK",
  "scheduled_at": "2026-11-25T08:30:00+08:00",
  "surgeon_code": "D-DEMO-01",
  "surgeon_name": "示例术者甲",
  "status": "scheduled"
}
```

> 坏行不静默丢：第 4 行缺手术部位、第 5 行排台时间写的是「下周二上午」，
> 两行都带**行号 + 错误码 + 中文原因**落在报告的 `degraded` 里，其余台次照常读入。
> 字段口径与失败契约见 [`docs/data-contract.md`](docs/data-contract.md)。

### 院内只读视图取数（`npm run sql-adapter`）

```text
术前影像测量方案系统 · 院内只读视图取数
  排台日：2026-11-25
  视图：v_or_case（10 列）
  取到台次：1 条 · 降级 0 行（过滤方式：sql_window，字符集 gbk）
  产物：…/reports/sql-adapter.json
```

视图的列名是中文、库里是 GB18030 也没关系——别名表把「台次号 / 住院号 / 排台时间」认出来，
时间按院内墙上时间统一成带 `+08:00` 的 ISO8601，编码按库字符集显式转换：

```json
{
  "source": "his_sql_view",
  "source_restricted": false,
  "cases": [
    {
      "case_id": "TK20261125001",
      "encounter_no": "ZY20261125001",
      "patient_id": "P000123",
      "dept_code": "ORTHO",
      "operation_level": "3",
      "body_part": "FEMUR_NECK",
      "scheduled_at": "2026-11-25T08:30:00+08:00",
      "surgeon_code": "D0017",
      "surgeon_name": "张一鸣",
      "status": "scheduled"
    }
  ]
}
```

**来源受限时**（连不上 / 权限不足 / 视图改名），台次列表为空**不是「今天没有台次」**，
而是一条带着错误码、建议动作与原始 errno 的受限说明：

```json
{
  "source_restricted": true,
  "restriction": {
    "code": "HIS_SQL_PERMISSION_DENIED",
    "badge": "需开只读权限",
    "message": "只读账号没有该视图的读取权限，未能读取院内只读视图，本次台次改从排台接口取。",
    "action": "请信息科为只读账号开通 v_or_case 的 SELECT 权限（只授予只读，不要给写权限）。",
    "scope": "all_cases",
    "fallback_source": "scheduling_api",
    "original_error_code": 1142
  }
}
```

> 视图缺**非关键**列时（比如「手术部位」被改名），该维度记为**未知**而不是猜值，
> 台次照常读入；关键列（台次号 / 住院号 / 排台时间 / 台次状态）缺失才整路受限。
> 字段口径与失败契约见 [`docs/data-contract.md`](docs/data-contract.md)。

### 排台投递文件取数（`npm run file-adapter`）

```text
术前影像测量方案系统 · 排台投递文件取数
  排台日：2026-11-25
  投递目录：tests/samples/delivery
  读到台次：3 条 · 降级 1 行（命中文件 1 个）
  文件：排台_2026-11-25_东院区.xlsx｜表「排台」表头第 1 行｜字符集 UTF-8｜台次 3 条
    合并区域 1 · 隐藏行 1 · 空行 1 · 合计行 1 · 页脚行 1 · 台次号继承 0
  降级：第 8 行 CASE_ROW_DUPLICATE｜第 8 行与第 2 行是同一台次（TK20261125001 @ 2026-11-25T08:30:00+08:00），按重复投递降级。
  产物：…/reports/file-adapter.json
```

样例投递文件（`tests/samples/delivery/排台_2026-11-25_东院区.xlsx`）**刻意带着现场的毛病**，
一次就能看出读得对不对：台次号那列被合并成一格（第 3 行读出同一个台次号）、
一行隐藏行、一行空行、一行合计行、一行重复投递、一行表尾页脚。
读出来的台次是 **3 条**（第 2、3、6 行），重复那一行**降级留痕**而不是静默丢。

```json
{
  "source": "scheduling_xlsx",
  "source_restricted": false,
  "cases": [
    {
      "case_id": "TK20261125001",
      "encounter_no": "ZY20261125001",
      "patient_id": "P000123",
      "dept_code": "ORTHO",
      "operation_level": "3",
      "body_part": "FEMUR_NECK",
      "scheduled_at": "2026-11-25T08:30:00+08:00",
      "surgeon_code": "D0017",
      "surgeon_name": "张一鸣",
      "status": "scheduled"
    }
  ],
  "diagnostics": {
    "dir": "tests/samples/delivery",
    "files": [
      {
        "file_name": "排台_2026-11-25_东院区.xlsx",
        "charset": "UTF-8",
        "charset_reason": "按 UTF-8 严格解码整段成立（文件没有 BOM，也没有声明编码）。",
        "sheet_name": "排台",
        "header_row_number": 1,
        "stats": {
          "merged_ranges": 1,
          "hidden_rows": 1,
          "empty_rows": 1,
          "total_rows": 1,
          "footer_rows": 1,
          "inherited_case_id_rows": 0
        }
      }
    ]
  }
}
```

**字符集按字节嗅探**，不靠扩展名猜：同一个共享目录里 UTF-8 / GB18030 / UTF-16LE 混着来，
读出来的中文都不乱码；两个都认不出时报**第几个字节解不开**并给出原值十六进制前缀，
不猜、不把乱码写进台次表。

**缺关键列时整批拒收**（不是「今天没有台次」），回报文件名、缺失列名与首个受影响行号：

```json
{
  "source_restricted": true,
  "restriction": {
    "code": "FILE_SOURCE_COLUMN_MISSING",
    "badge": "导出表头改动",
    "message": "文件「排台_2026-11-25_东院区.xlsx」的工作表「排台」里找不到关键列：case_id（表里可能叫：case_id / caseId / caseID / 台次号），该文件整批拒收（首个受影响行：第 2 行）。",
    "action": "请排班员核对导出模板是否改过列名；改完后在本产品里刷新取数即可，不必改代码。",
    "scope": "all_cases",
    "fallback_source": "scheduling_api"
  }
}
```

### 服务接口返回

```json
{
  "case_id": "TK20261124001",
  "entries": [
    {
      "param_name": "病灶长径",
      "value": 88,
      "unit": "mm",
      "tool_name": "length",
      "series_instance_uid": "1.2.840.113619.2.55.3.604688435.782.1750010001",
      "sop_instance_uid": "1.2.840.113619.2.55.3.604688435.782.1750010001.12",
      "frame_number": 12,
      "granularity": "instance",
      "note": "",
      "measurement_id": "M001",
      "revision": 1
    }
  ],
  "warnings": []
}
```

---

### 确认层载荷（`GET /api/v1/cases/{台次号}/plans/{版本号}/confirm`）

```json
{
  "ok": true,
  "case_id": "TK20261124001",
  "plan_version": 2,
  "surgeon_code": "D0017",
  "surgeon_name": "张主治",
  "actor_code": "D0017",
  "encounter_no": "ZY20261124001",
  "second_identity": { "field": "patient_id", "value": "P0001" },
  "entry_count": 5,
  "edit_count": 1,
  "bound_series": [
    {
      "series_instance_uid": "1.2.840.113619.2.55.3.604688435.782.1750010001",
      "label": "…1750010001",
      "entry_count": 3,
      "edit_count": 1,
      "granularity_counts": { "instance": 3, "series": 0, "unbound": 0 }
    }
  ],
  "rejections": [],
  "prompts": [
    {
      "rule_id": "R6",
      "title": "手术安全核查表须纳入病历",
      "detail": "方案卡导出缺术者、器械护士、巡回护士签名字段位：手术安全核查表须随方案卡一起纳入病历，缺位只作导出提示，不阻断导出",
      "missing_fields": ["signature_slots.surgeon", "signature_slots.scrub_nurse", "signature_slots.circulating_nurse"],
      "basis_pointers": ["domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html · 国卫医发〔2018〕8号 · 十一、手术安全核查制度第 3 条"],
      "clause_text": "手术安全核查表应当纳入病历。",
      "how_to_fix": "补齐术者、器械护士、巡回护士签名字段位后再导出（签字位可先留空，导出后手签亦可）。",
      "error_code": null,
      "blocking": false
    }
  ],
  "confirm_entry_visible": true,
  "can_confirm": true,
  "confirm_disabled_reason": null,
  "identity_notes": [
    {
      "rule_id": "R3",
      "title": "方案须由术者本人确认",
      "pointer": "domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html · 国卫医发〔2018〕8号 · 八、术前讨论制度第 4 条",
      "clause_text": "……术前讨论……主刀医师……"
    }
  ],
  "writeback": {
    "phase": "idle",
    "label": "待确认",
    "detail": "本版方案尚未确认：确认成功后才进入写回队列。",
    "error_code": null,
    "retry_available": false,
    "receipt_code": null
  },
  "message": "可以确认：5 条条目，依据 2 条序列",
  "action": "按「确认这一版」提交；提交后进入写回队列，由真实回执决定是否挂回排台。"
}
```

### 确认动作的拒判回执（`POST .../confirm` → 409）

```json
{
  "ok": false,
  "error": "CONFIRM_REJECTED_BY_RULES",
  "message": "复检未通过：R1 不满足，本次不向排台系统发出请求",
  "action": "按上面写清缺什么补齐后再提交；本次未发出请求，方案条目一条未丢，台次看板与开台不受影响。",
  "rule_set_version": "rv-0003",
  "rejections": [
    {
      "rule_id": "R1",
      "title": "方案条目必须绑定到具体影像序列或实例",
      "detail": "第 6 条、第 7 条（粒度标为待补）既没有序列标识也没有实例标识：方案条目必须绑定到具体影像序列或实例，否则无法追溯这条数出自哪张片子",
      "missing_fields": ["entries[5].granularity", "entries[6].granularity"],
      "error_code": "RULE_R1_UNBOUND_ENTRY",
      "basis_pointers": ["domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html · 国卫医发〔2018〕8号 · 十五、病历管理制度第 4 条"],
      "clause_text": "医疗机构应当保障病历资料安全，病历内容记录与修改信息可追溯。"
    }
  ]
}
```

### 界面三态与操作反馈（`web/src/ui-states.ts` + `web/src/state-dom.ts`）

界面上的「加载中 / 没有数据 / 出错了」不再各写各的：四类空态、三段错态、
各上下文的加载文案统一取自 `ui-states.ts`，四个面板共用同一套排版。

| 状态 | 画面上有什么 | 下一步动作 |
|------|------------|-----------|
| 加载（读台次 / 读序列 / 取像素 / 读条目 / 核对确认 / 存草稿） | 骨架屏 + 一句「正在做什么」+ **一行可复制的请求串**（点「复制请求串」发给信息科即可定位到具体接口） | 等待（不做无限转圈） |
| 空 · 未选台次 | 「还没有选中台次」+ 说明 | 在台次板选一台手术 |
| 空 · 该台次无归档序列 | 「该台次没有可调起的归档序列」+ 服务端给的具体原因 | 刷新台次重新检索 |
| 空 · 未测量任何条目 | 「本台次还没有量过任何尺寸」 | 去影像上量第一处 |
| 空 · 该方案无待处理提示 | 「这一版方案没有待处理提示」（条款复检全过） | 确认这一版 |
| 错 | **三段**：错误码（可贴进工单）+ 降级说明（这一台还能不能用）+ 已发生的动作（系统做了什么、没做什么）+ 下一步 | 按下一步处理 |

三条写动作各有即时反馈（按钮按下位移 1px + 提示条 + 状态徽标切换）：

| 动作 | 落点 | 反馈 |
|------|------|------|
| 保存草稿 | `POST /api/v1/cases/{台次号}/plans/draft` | 提示条写明「第几版、几条条目」；面板头草稿徽标从「未保存」切到「草稿 vN」；同内容重投提示「草稿未改动」 |
| 提交确认 | `POST /api/v1/cases/{台次号}/plans/{版本号}/confirm` | 提示条写明写回态；确认层徽标只由**真实回执**驱动（写回中 / 已写回 / 写回失败 + 错误码 + 重试入口） |
| 导出方案卡 | `GET /api/v1/cases/{台次号}/plans/{版本号}/plan-card` | 提示条提示正在打开导出页；导出页内「打印 / 存为 PDF」「复制序列 UID」「显式勾选含姓名与住院号」各有自己的反馈 |

> **保存草稿与确认是两条路**：草稿只是把今天量到的尺寸存成一版可回看的方案，**不碰排台业务系统**；
> 挂回排台必须走术者本人确认（条款复检 → 写回队列 → 真实回执）。

### 回归总表（`reports/regression.md`）

`npm run test:regression` 把三套回归跑一遍并落一份人读结论。三套各管一件事：
**取数口径一致**、**判定判得对**、**出事时还站得住**。

| 回归 | 命令 | 管什么 | 结论 | 产物 |
|---|---|---|---|---|
| 三路 conformance | `npm run test:conformance` | 同一份台次事实经只读视图 / 文件投递 / 排台接口读进来是不是同一个台次 | 通过（3 条台次逐字段相等，差异 0 处） | `reports/adapter-conformance.json` |
| 金标准回归 | `npm run test:gold` | 判定内核判得对不对 | 通过（precision 1.0000 / recall 1.0000 / 拒判率 0.0000，68 例金标准，负样本 55.9%） | `reports/gold-matrix.json`、`reports/gold-regression.json` |
| 失败路径回归 | `npm run test:failures` | 出事的时候产品还站不站得住 | 通过（26 条用例：归档读 7 / 台次取数 11 / 写回 5 / 幂等 1 / 服务整体 1 / 数据不被静默改写 1） | `reports/failure-regression.json` |

报告里除了三个数与覆盖清单，还逐条记了失败路径的**期望 / 实际 / 徽标**——
例如「归档 404 → `DICOMWEB_NOT_FOUND`，徽标『暂无归档影像』，空态不报红」、
「写回 4xx → `rejected`，逐字段驳回原因回显，方案状态目标 `write_failed`，条目一条不丢」。

> **压力集不进这三个数**：`tests/stress/` 的 40 例只跑性能与鲁棒性，
> 它的报告 `reports/stress-eval.json` 里**根本没有** precision / recall / 拒判率字段
> （`npm run test:gold` 会把这条做成断言，串进去就退出码 1）。

### 人工基线 × 本产品同口径对拍（`npm run bench:compare`）

对拍报告落在 [`docs/benchmark.md`](docs/benchmark.md)（轮次留痕在 `reports/benchmark.md`），人读版节选：

| 口径 | 人工基线 | 本产品 |
|---|---|---|
| 计时起点 | 术者在归档工作站点开该台次检查、开始翻序列清单 | 浏览器点开台次后发出第一次检索请求 |
| 计时终点 | 方案口径口头交代给器械护士并结束最后一次修改 | 写回请求收到排台系统回执 |
| 计量单位 | 分钟/台（记到 0.5 分钟） | 毫秒/台（取多轮中位） |
| 覆盖内容 | 找序列 / 选切面 / 量尺寸 / 写方案 / 口头交代 五步 | 检索 / 排版 / 测量 / 确认 / 写回 五段机器处理 |
| **不含** | — | **术者的操作节拍**（点开台次、拖拽测量线、点确认的等待） |

产品侧五段实测（本机、5 例台次 × 多轮中位）：

```
检索（归档 QIDO-RS 检索 + WADO-RS 元数据）：中位 4.66 ms
排版（科室入路模板解析 + 视口布局）：        中位 0.01 ms
测量（几何算子 + 测量记录构造）：            中位 0.01 ms
确认（方案条目构建 + 硬拒判判定 + 确认层装配）：中位 0.24 ms
写回（POST /api/v1/surgery-plans，幂等键 + Bearer）：中位 1.67 ms
合计：中位 6.58 ms/台（机器侧）
```

> **为什么不给「快 N 倍」**：人工侧还没采。两侧的计时终点不是同一个动作，
> 且本产品这列数字**不含术者拖拽测量线的思考时间**——把它当「本产品只要 6.7 毫秒」是错的。
> 采集包（`tests/bench/baseline.json`）与规程（`docs/bench-collection.md`）已就位，
> 科室按规程采完 3 名医师 × 5 例台次，跑 `npm run bench:compare` 就会自动出对比结论。

### 产物归档包（`npm run archive`）

一份归档包把「某台次第 1 版交出去的全套东西」收在一个目录里——
内审调阅要这一句完整的话，答案不该散在四个目录里。目录结构：

```
reports/exports/<台次号>/v<版本号>/
├── plan-card-<台次号>-v<版本号>.html     方案卡（样式是并排的兄弟文件，整目录拷走照样打得出来）
├── plan-entries-<台次号>-v<版本号>.csv   方案条目（与方案卡同源，逐行对应；UTF-8 BOM）
├── audit-package-<台次号>-v<版本号>.json  审计包（条目 + 写回回执 + 审计流水 + 元数据快照）
├── manifest-<台次号>-v<版本号>.json       清单（字节数 + sha256 + 脱敏状态 + 核对面 + 对账结论）
├── tokens.css                            令牌层样式（归档目录里唯一带颜色值的文件）
└── plan-card-export.css                  导出页样式（打印口径 @media print 在这里）
```

终端输出（`npm run archive -- --case-id TK20261124001`）：

```
术前影像测量方案系统 · 产物归档
  台次：TK20261124001（第 1 版）· 条目来源：sample_slice
  归档目录：…/reports/exports/TK20261124001/v1
    - plan-card-TK20261124001-v1.html（40610 字节 · sha256 caf93be365b2…）
    - plan-entries-TK20261124001-v1.csv（3223 字节 · sha256 05d079607241…）
    - audit-package-TK20261124001-v1.json（9124 字节 · sha256 9143b574605d…）
    - manifest-TK20261124001-v1.json（1793 字节 · sha256 ae4bfbb71b37…）
  对账：方案卡 7 行 ↔ CSV 7 行，对上 7 行，对不上 0 行
  结论：方案卡 7 行与 CSV 7 行逐行对上（参数 / 测值 / 单位 / 粒度 / 序列引用 / 层号全部一致）
  脱敏：默认脱敏（不含术者姓名与住院号）
  证据包：条目 7 条 · 回执 0 条 · 审计 0 行 · 元数据快照 2 条序列
  脱敏扫描：产物里没有本不该出现的可识别明细
  归档：通过（方案卡与 CSV 逐行对上，脱敏扫描干净）
```

**两条硬纪律**（不满足就退出码非 0，归档不假装成功）：

| 纪律 | 不满足时的表现 |
|---|---|
| 方案卡与 CSV 逐行对账 | 逐条列出「哪一行、哪个字段、方案卡是什么、CSV 是什么」，退出码 1 |
| 产物不漏出患者可识别明细 | 列出漏出的字段与上下文片段，退出码 1 |

清单里的**核对面**（方案卡每一行的取值）让这份归档**事后还能自己核对**：
拿到目录的人不装本系统，也能把 CSV 逐行对回清单里的核对面，
答得出「纸上那 88mm 和表里那 88mm 是不是同一个数」。产物被动过之后复核判 `tampered`。

完整样例（方案卡片段 / 条目 CSV 片段 / 审计流水片段）见
[`docs/examples.md`](docs/examples.md) §5。

---

## 概念 / 实测对照

### 视觉目标

结构化视觉目标卡见 [`docs/concepts/visual-target.md`](docs/concepts/visual-target.md)：三个状态（起始态 / 首个可用瞬间 / 成形态）的画面描述、配色与字号阶梯、以及「只用当前依赖真能做出来」的约束清单。
本环境不具备图像生成能力，**因此不提供概念图**——不伪造图片，也不拿设计稿冒充实测。

### 实测证据

**发布取证（当前版本重采）**：下面这组是**现在这套界面**的实拍——顶栏加了页签、
确认层改过之后，早先各阶段采的图与当前主屏已经不是一个样子，所以整组重采了一遍。
取证脚本 `npm run capture:evidence`（`scripts/capture-release-evidence.mjs`）**每一张都先断言后截图**：
断言不过就报错退出，不会留下那张假的。故障态也是真故障——错态是归档替身**真的回了 401**、
加载态是归档替身**真的挂住 20 秒**，产品真的走了一次出站调用才落到那一态；
数据也全是真数据：测量经 `POST /api/v1/measurements` 真落库，方案卡走服务自己的导出接口，CSV 走导出命令。

![主屏满数据：台次板 3 台 · 视口画布真的画出了归档像素（断言：非空像素 > 5000）· 方案条目列 4 条全部实例级](docs/screenshots/01-case-board.png)

![空态：排台正式接口真的回了空列表 → 台次板 0 台，给出下一步动作](docs/screenshots/02-empty.png)

![错态（归档真的回了 401）：错误码 + 降级说明 + 已发生的动作 + 下一步，三段齐全](docs/screenshots/03-error.png)

![加载态（归档真的挂住）：骨架屏 + 「正在检索归档序列…」+ 一行可复制的请求串](docs/screenshots/04-loading.png)

![1440px：三栏并列](docs/screenshots/05-width-1440.png)

![1024px：条目列落到下一行，不横向溢出](docs/screenshots/05-width-1024.png)

![768px：单栏排布，不横向溢出](docs/screenshots/05-width-768.png)

![390px：手机宽度单栏，不横向溢出](docs/screenshots/05-width-390.png)

![真实导出的方案卡：抬头 + 4 条条目（全部实例级，带序列 UID 与层号）+ 依据条款 + 三方签字位](docs/screenshots/06-plan-card.png)

![真实导出的测量 CSV（UTF-8 BOM + 12 列固定列序），按 text/plain 原样呈现文件字节](docs/screenshots/07-export-csv.png)

> 取证台账：`reports/capture-evidence.json`（每一张的文件名、页面地址与采集条件）。
> 采集脚本的规矩是「先看断言再看截图」：画面上没出现该出现的东西，宁可不拍。

下面这组是**各界面单独取证**时采的过程证据，保留下来是因为它们记录了具体交互
（点两下量出一条长度、按工具筛选、确认层四种状态、导出页两种脱敏口径、归档件打印）：

视口量测：真起服务 + 真浏览器渲染 + 真在画布上点两下量出一条长度，量完查接口确认**这条测量真的落了库**才截图：

![视口量测：归档影像上量出一条长度，带层号与序列 UID 角标](docs/screenshots/46-viewport-measure.png)

![主屏：台次板 + 视口 + 方案条目列三栏联动](docs/screenshots/46-workbench-measure.png)

方案条目列：真起服务 + 真浏览器渲染 + 真从接口核过行数（界面 5 行 = 接口 5 行，行数对不上脚本直接报错不截图），
再切一次「按工具筛选」验证筛选真的在动（5 行 → 2 行）：

![方案条目列：参数 / 数值 / 序列·层 / 证据粒度四列，序列级条目单独标注](docs/screenshots/47-plan-entries-column.png)

![方案条目列（按工具筛选后）：只留长度类测量两条](docs/screenshots/47-plan-entries-filtered.png)

![主屏：台次板 + 视口 + 方案条目列三栏联动（1440px）](docs/screenshots/47-plan-entries-1440.png)

![主屏三栏（1024px）：条目列落到下一行，不横向溢出](docs/screenshots/47-plan-entries-1024.png)

![主屏单栏（768px）](docs/screenshots/47-plan-entries-768.png)

![点条目行：跳不动时列下方把原因与建议动作写全，不留空白视口](docs/screenshots/47-plan-entries-jump.png)

> 上图这一张点的是**实例级**条目，但本机演示归档替身只提供一条「左股骨颈 CT 定位」序列，
> 它不在科室入路模板「股骨颈入路模板」的任何视口里——所以系统**没有跳**，而是把原因与建议动作
> 写在列下方。这是设计内的结论（跳不动要说清为什么），不是失败。

确认层：真起服务 + 真浏览器渲染，逐态核对**界面状态与接口状态一致**才截图
（确认入口该出现时出现、该置灰时置灰、该不出现时不出现；状态对不上脚本直接报错不截图）：

![确认层：术者本人 + 已带第二种身份标识 → 可以确认，黄底提示不阻断](docs/screenshots/48-confirm-panel-ready.png)

![确认层（红底拒判）：R1 逐条写清哪条没绑序列、依据哪份文件哪条条款、怎么补](docs/screenshots/48-confirm-panel-reject.png)

![确认层（非术者登录）：按钮置灰并写清「当前工号不是本台次术者」，R3 依据可展开](docs/screenshots/48-confirm-panel-not-surgeon.png)

![确认层（未开放入口）：没带第二种身份标识时确认按钮不出现，只说清缺哪一种标识](docs/screenshots/48-confirm-panel-no-identity.png)

![确认层整条特写：抬头（台次 · 版本 · 条目数 · 修改次数 · 依据序列数）+ 身份行 + 红黄分列的条款卡 + 确认按钮](docs/screenshots/48-confirm-panel-bar.png)

方案卡导出页：真起服务 + 真浏览器渲染，逐态核对**页面内容与规则判定一致**才截图
（默认脱敏那一版必须查不到姓名与住院号、勾选含明细那一版必须查得到、缺签字位时必须有 R6 提示；
对不上脚本直接报错不截图）：

![方案卡导出页：抬头 + 条目表（证据粒度徽标 / 序列 UID · 层号）+ 三方签字位 + 存 PDF 路径](docs/screenshots/49-plan-card-export.png)

![方案卡导出页（显式勾选含明细）：术者姓名与住院号出现，页头写明本次会留一行审计](docs/screenshots/49-plan-card-export-identifiable.png)

![方案卡导出页的文件版：样式与脚本内联在文件里，拷到别的机器上照样打得出来](docs/screenshots/49-plan-card-export-file.png)

> 打印通道也真跑过一遍：同一页用浏览器的 A4 打印路径真打了一份 PDF
> （`docs/screenshots/49-plan-card-print.pdf`），工具条与按钮不上纸、条目行不跨页断开。

界面三态与操作反馈：真起服务 + 真浏览器渲染，逐态核对**画面上真的出现了那一态**才截图
（加载态必须有一行可复制的请求串、错态必须三段齐全、草稿徽标必须跟着真回执切换；
对不上脚本直接报错不截图）：

![加载态：视口区骨架屏 + 「正在检索归档序列…」+ 一行可复制的请求串](docs/screenshots/50-ui-loading.png)

![错态三段：错误码 + 降级说明 + 已发生的动作 + 下一步](docs/screenshots/50-ui-error.png)

![操作反馈：保存草稿后提示条出现，草稿徽标从「未保存」切到「草稿 vN」](docs/screenshots/50-ui-save-draft.png)

归档方案卡：真跑一次归档命令产出归档目录，再在**真浏览器**里打开归档里那份方案卡
（样式是相对引用的兄弟文件，整目录拷走照样打得出来）。脚本逐项核对——
两份样式都加载上了、中文系统字体栈生效、字号取自令牌层、默认脱敏那一版查不到姓名与住院号、
证据粒度与层号在纸上看得见；对不上直接报错不截图：

![归档方案卡：抬头（术者姓名与住院号均为「未包含」）+ 条目表（证据粒度徽标 / 序列 UID · 层号）+ R6 签字位提示 + 三方签字位](docs/screenshots/55-archive-plan-card.png)

> 打印通道也真跑过一遍：同一页用浏览器的 A4 打印路径真打了一份 PDF
> （`docs/screenshots/55-archive-plan-card.pdf`），A4 版心、工具条与复制反馈浮层不上纸、
> 条目行与签字区不跨页断开。

> **诚实标注**：视觉目标是「应该长成什么样」，实测截图是「现在真的长什么样」。两者**必然有差距**——
> 视觉目标卡里的成形态画的是一台手术的全部上下文同时在屏上，实测里归档影像来自**本机演示归档替身**
> （合成灰度图，不含任何真实患者影像），像素纹理与真实 CT 不同；提示条出现与消失、面板进出动效、
> 打印分页这些差别在静态截图里也看不出来。差距以截图为准，不做「事后效果图」去抹平。

---

## 架构与数据流

```
┌──────────────────────┐   ┌──────────────────────┐   ┌──────────────────────┐
│ 台次三路取数           │   │ 归档影像服务           │   │ 院内排台系统          │
│ 只读视图 / 文件投递     │   │ QIDO-RS · WADO-RS     │   │ REST + 幂等键        │
│ → 归一为 CaseRecord   │   │ → 元数据 + 像素        │   │                      │
└──────────┬───────────┘   └──────────┬───────────┘   └──────────┬───────────┘
           │                          │                          │
           └────────────┬─────────────┴────────────┬─────────────┘
                        ▼                          ▼
              ┌───────────────────┐      ┌────────────────────┐
              │ 绑定链解析          │      │ 几何算子            │
              │ 台次→住院号→序列→   │      │ 长度/双向/ROI       │
              │ 实例→层号           │      │ 单位口径判定        │
              └─────────┬─────────┘      └─────────┬──────────┘
                        └────────────┬──────────────┘
                                     ▼
                          ┌────────────────────┐
                          │ 方案条目            │
                          │ 值 + 单位 + 引用三元组│
                          │ + 证据粒度 + 依据指针 │
                          └─────────┬──────────┘
                                    ▼
                          ┌────────────────────┐
                          │ 术者本人确认         │
                          │ 拒判（红）/ 提示（黄） │
                          └─────────┬──────────┘
                                    ▼
              ┌──────────────────────────────────────────┐
              │ 条款硬拒判闸口（写回前）                  │
              │ R1 绑定 / R3 术者确认 / R5 身份查对       │
              │ R7 字段白名单 / R9 幂等键去重             │
              │ 判不过 → 一次请求都不发                  │
              └────────┬───────────────────────────────┘
                       ▼
              ┌──────────────────────────────────────────┐
              │ 幂等写回队列                              │
              │ POST /api/v1/surgery-plans               │
              │ Idempotency-Key: plan/{case_id}/{version} │
              │ 退避重试 1s/4s/16s → 死信 → 人工重放       │
              └────────┬───────────────────────┬─────────┘
                       ▼                       ▼
              ┌─────────────────┐     ┌──────────────────┐
              │ 排台业务状态     │     │ 方案卡 / CSV /     │
              │ 台次徽标（回执）  │     │ 审计链（SQLite）   │
              └─────────────────┘     └──────────────────┘
```

### 视口这一段的取数与落库

```
┌──────────────────┐   GET /api/v1/archive/series    ┌────────────────────┐
│ 台次板选中一台    │ ──────────────────────────────▶ │ 归档检索编排        │
│ 住院号 / 台次号   │                                  │ 序列清单 + 层清单   │
└────────┬─────────┘                                  └─────────┬──────────┘
         │                                                      │ QIDO-RS / WADO-RS
         │            GET /api/v1/archive/frame                 │ （凭据只发往受信归档根）
         │ ◀───────────────────────────────────────────────────┘
         ▼
┌──────────────────────────────────────────────┐
│ 视口区（唯一主角）                            │
│ 像素贴到画布 · 三种工具 · 滚轮缩放 / 拖拽平移    │
│ 测量点记在影像像素坐标 → 缩放平移后仍指同一层   │
│ 实时读数：像素 × PixelSpacing → 毫米 / 度      │
└────────┬─────────────────────────────────────┘
         │ POST /api/v1/measurements（新画）
         │ PUT  /api/v1/measurements/{id}（重画 → 版本递增，旧版保留）
         ▼
┌──────────────────────────────────────────────┐
│ 测量记录（SQLite）                            │
│ 服务端几何算子重算测值（不采信界面报上来的数）   │
│ 带序列 UID / 实例 UID / 层号 + 版本链 + 事件留痕 │
└──────────────────────────────────────────────┘
```

### 方案条目列这一段

```
┌──────────────────────────────────────────────┐
│ 测量记录（SQLite · 同一批条目）                 │
│ 测量 → 一到两行条目（椭圆 ROI 拆长径 / 短径）    │
└────────┬─────────────────────────────────────┘
         │ GET /api/v1/plan-entries?case_id=…&series_uid=…&tool=…
         │ 筛选：filterByCase / filterMeasurementsBySeriesUID / filterTool
         │ （measurements/filters.ts —— 与 CSV 导出、审计调阅共用同一套算子）
         ▼
┌──────────────────────────────────────────────┐
│ 方案条目列                                    │
│ 参数（工具图标 + 参数名 + 修改次数）             │
│ 数值（右对齐 + tabular-nums）                  │
│ 序列 · 层（等宽 UID + 层号 + 一键复制）         │
│ 证据粒度（实例级 / 序列级（无层号）/ 待补）      │
└────────┬─────────────────────────────────────┘
         │ 点行 → GET /api/v1/measurements/{id}/jump（复用 T16 的跳转接口）
         ▼
┌──────────────────────────────────────────────┐
│ 视口定位到该序列该层                            │
│ 跳不动：序列不在当前模板 / 归档未就绪 / 缺层号     │
│ → 把原因与建议动作写在列下方，不留空白视口        │
└──────────────────────────────────────────────┘
```

### 确认层这一段

```
┌──────────────────────────────────────────────┐
│ 台次事实（台次板最近一次成功快照）               │
│ 术者工号 / 住院号 / 患者标识                     │
│ ＋ 方案条目（版本链里的这一版）                  │
└────────┬─────────────────────────────────────┘
         │ GET /api/v1/cases/{case}/plans/{v}/confirm
         │ POST（术者本人确认）
         ▼
┌──────────────────────────────────────────────┐
│ 身份闸口                                        │
│ ① 当前登录工号 = 本台次术者？否 → 按钮置灰      │
│   （R3，双路径比对：方案记的确认人 + 按下按钮的人）│
│ ② 第二种身份标识带了吗？否 → **确认入口不出现**  │
│   （R5：住院号之外还要患者标识）                │
└────────┬─────────────────────────────────────┘
         │ 通过
         ▼
┌──────────────────────────────────────────────┐
│ 条款复检（rules/engine.ts + rules/hints.ts）    │
│ 红底拒判 R1/R3/R5/R7/R9 → 一次出站请求都不发    │
│ 黄底提示 R2/R4/R6/R8 → 摆出来，不阻断           │
│ 每条都带：规则号 · 缺什么 · 依据 · 怎么补       │
└────────┬─────────────────────────────────────┘
         │ 放行
         ▼
┌──────────────────────────────────────────────┐
│ 记录一行确认审计（谁 · 何时 · 哪一版 · 依据序列）  │
│ → 入写回队列（幂等键 plan/{case}/{v}）           │
│ → 出站 POST /api/v1/surgery-plans               │
└────────┬─────────────────────────────────────┘
         │ 真实回执（2xx / 409 才算已写回）
         ▼
┌──────────────────────────────────────────────┐
│ 确认层写回态：写回中 / 已写回 / 写回失败          │
│ 失败 → 错误码 + 重试写回入口（条目一条未丢）      │
└──────────────────────────────────────────────┘
```

### 方案卡导出这一段

```
┌──────────────────────────────────────────────┐
│ 台次事实（台次板快照，冷启动时按今天前后 7 天再取）│
│ ＋ 方案条目（版本链里的这一版）                  │
└────────┬─────────────────────────────────────┘
         │ GET /api/v1/cases/{case}/plans/{v}/plan-card
         │ GET …/plan-card/file（文件导出，带 attachment 头）
         ▼
┌──────────────────────────────────────────────┐
│ 脱敏闸口（R7）                                  │
│ 默认：只含 UID + 测值 + 参数名                   │
│ 术者姓名 / 住院号 → 写「（未包含）」             │
│ 显式勾选 include_identifiable=1 才放出来          │
│ → 这一版**必须**留一行审计（谁 · 何时 · 哪一版）  │
└────────┬─────────────────────────────────────┘
         │
         ▼
┌──────────────────────────────────────────────┐
│ R6 字段位校验（rules/hints.ts 的 checkR6）       │
│ 缺术者 / 器械 / 巡回 → 黄底提示（缺谁 · 依据 ·   │
│ 怎么补）**不拦导出**，签字位可留空、导出后手签    │
└────────┬─────────────────────────────────────┘
         ▼
┌──────────────────────────────────────────────┐
│ 渲染导出页（server/src/export/planCardExport.ts）│
│ 抬头 + 条目表（粒度徽标 / 序列 UID · 层号）       │
│ + 三方签字位 + 存 PDF 路径                       │
│ 打印样式：@media print（A4 版心 · 去工具条 ·      │
│ 条目行不跨页断开 · 表头每页重复）                 │
└────────┬─────────────────────────────────────┘
         │ 服务端渲染（外链样式 + 客户端脚本）
         │ 文件导出（内联样式 + 内联脚本，离线可用）
         ▼
┌──────────────────────────────────────────────┐
│ 产物：浏览器里的一页 / 一份自带样式的 HTML 文件    │
│ 文件名：plan-card-{台次号}-v{版本号}.html        │
│ 留痕：一行导出审计（含明细那一版必记）             │
└──────────────────────────────────────────────┘
```

### 界面三态与保存草稿这一段

```
┌──────────────────────────────────────────────┐
│ 面板发起请求（台次板 / 视口 / 条目列 / 确认层）  │
└────────┬─────────────────────────────────────┘
         │
         ▼
┌──────────────────────────────────────────────┐
│ 加载态：骨架屏 + 一句「正在做什么」              │
│         + 一行**可复制**的请求串                │
│ （不做无限转圈：卡住时能把请求串发给信息科）      │
└────────┬─────────────────────────────────────┘
         │
    ┌────┴─────┬──────────────┬──────────────┐
    ▼          ▼              ▼              ▼
┌────────┐ ┌────────┐  ┌─────────────┐ ┌─────────────┐
│ 空态    │ │ 错态   │  │ 写入成功    │ │ 写入失败    │
│ 四类各有│ │ 三段： │  │ 提示条 +    │ │ 提示条写清  │
│ 专属文案│ │ 错误码 │  │ 状态徽标切换 │ │ 原因，徽标  │
│ + 下一步│ │ 降级说明│ │ （草稿 vN）  │ │ 不动（状态  │
│ 动作    │ │ 已发生 │  └─────────────┘ │ 未被篡改）  │
└────────┘ │ 的动作 │                  └─────────────┘
           └────────┘
```

保存草稿这一条（界面唯一的新写入动作）：

```
┌──────────────────────────────────────────────┐
│ 方案条目列工具条「保存草稿」                     │
└────────┬─────────────────────────────────────┘
         │ POST /api/v1/cases/{case_id}/plans/draft
         │ body: { actor_code }
         ▼
┌──────────────────────────────────────────────┐
│ 方案条目构建（domain/planEntry.ts）             │
│ 本台次当前测量 → 方案条目（带序列 UID 与层号，  │
│ 缺层号降为序列级；身份对不上 → 待人工指定）      │
└────────┬─────────────────────────────────────┘
         ▼
┌──────────────────────────────────────────────┐
│ 版本链 + 状态机（store/planVersionFlow.ts）     │
│ 落版本行 + 条目 + 当前版本指针                  │
│ 状态登记为「草稿」（**不越权**推进到待确认）     │
│ 幂等：同内容重投复用当前版，不新建第二份         │
└────────┬─────────────────────────────────────┘
         │
         ▼
┌──────────────────────────────────────────────┐
│ 产物：一版草稿方案（可回看、可导出方案卡）        │
│ **不进写回队列** —— 挂回排台只有术者本人确认那一条 │
└──────────────────────────────────────────────┘
```

### 关键不变量

- **幂等键由台次与版本共同决定**：`plan/{case_id}/{plan_version}`，不接受请求体自由指定；同键重复提交只返回首次结果，不产生第二份方案。
- **写回成功只认真实回执**：2xx 或 409 才置「已写回」，本地推测、乐观更新一律不许。
- **失败不静默改数据**：绑定不上、口径冲突、几何不可判定的测量落「待补」条目并写清缺什么，不丢弃、不猜值。
- **步骤决定可测性**：工具能不能按由服务端矩阵裁决（每步 × 每种测量工具 × 可用性与原因），界面不自行判断；核对与确认步只回看，不产出新测量。
- **粒度宁粗勿假**：层号取不到即降为序列级，并显式标注，不拿 `InstanceNumber` 之类的近似值冒充视口层号。
- **界面、导出、审计看的是同一批条目**：方案条目列的筛选走 `measurements/filters.ts` 的同一组算子（按台次 / 按序列 / 按工具），行展开与 CSV 导出同口径（一条椭圆 ROI 算两行）；界面上的「序列级」三个字与方案卡、CSV 导出**逐字相同**（文案唯一真源在 `measurements/granularity.ts`，界面不另写一套）。
- **条目列只读**：取条目不改动任何测量记录，连着取两次载荷逐字相同；写回仍走幂等闸口，不因界面上多了一列就多一条出站请求。
- **凭据只发往受信根**：归档令牌只随配置归档主机的请求发出；请求日志默认脱敏。
- **审计只追加**：审计表不提供 update / delete，SQLite 触发器把裸 SQL 的 `UPDATE` / `DELETE` 一并挡下（`AUDIT_LOG_IMMUTABLE`）。
- **不留只有一半有审计的动作**：状态行、状态历史与审计行落在**同一个事务**里——审计写不进去，整个推进回滚；非法跳转则三者一行都不动。
- **重放前先复检、合规才发**：人工重放按 R1（条目绑定序列或实例）/ R3（术者本人确认）/ R5（两种身份查对、不以床号作标识）/ R7（字段白名单）逐条复检，任一条不满足**一次请求都不发出**，队列行仍留在死信、条目一条不丢；复检通过才用**同一把**幂等键重投，不产生第二份方案。
- **条款闸口只挡写回、不挡现场**：R1 / R3 / R5 / R7 / R9 五条判不过时，出站请求**一次都不发**（不是先发出去再撤回——那样排台侧已经多了一份不该存在的方案）；而排台看板、台次状态、方案卡一条都不动，方案条目原样留在本地。拒判是**数据不是异常**：判定是纯只读函数，抛异常会让现场看到的变成「系统坏了」。
- **依据可溯源到原文**：每条拒判都带「依据文件 + 文号 + 条款 + 原文摘录」，并由 `tests/rules-basis.test.ts` 逐条核对——指针能在 `domain/corpus/records/` 下定位到文件、原文摘录**逐字命中**；没有官方条款的（如 R9）如实标「工程不变量 · 经验推断」，不冒充官方依据。
- **提示不阻断**：R2 / R4 / R6 / R8 四条**只提示、不拦流程**——命中时 `blocks_confirmation` 恒为 `false`，术者照常确认方案、台次照常开；界面按底色分流（红底拒判 / 黄底提示 / 灰底不适用），两类不混在一起渲染。
- **结论没记进病历就不算记进**：院内接口回 2xx 但回执缺 `consult_note_id` 时判「契约不成立」，结论进待写队列、界面标「待写」——**不拿 2xx 本身当凭据**。
- **判不了就说「不适用」**：院内手术授权目录未配置（或配了但为空）时 R8 判「不适用」，**既不提示也不报错**——拿自己的配置缺失去说科室不合规是不成立的。

---

## 安全与合规边界

- 本系统只做**影像测量与术前方案记录**，不输出诊断或治疗建议，不自动签名或代签。
- 方案条目与导出默认脱敏：只含 UID、测值与参数名；含姓名或住院号须显式勾选，勾选动作本身进审计。
- 依据《医疗质量安全核心制度要点》（国卫医发〔2018〕8 号）八、术前讨论制度与十五、病历管理制度：术前讨论结论记入病历、方案由术者本人确认、病历记录与修改可追溯；系统对这些要求的校验只挡**写回**，不阻断排台与开台。
- 患者身份查对不用床号；住院号与归档 `PatientID` 精确匹配，匹配不上即要求人工指定，不做模糊命中。
- 部署侧：服务**只监听内网地址**（默认 `127.0.0.1`），systemd 与容器均以非 root 运行；归档与排台令牌只从环境变量读，**不入库、不进日志、不进 `doctor` 报告、不进镜像**，且只发往受信根（同源）。

---

## 验收与自检

| 验收项 | 命令 | 期望结果 |
|--------|------|----------|
| 竖切跑通 | `npm run slice -- tests/samples/case-sample.json` | 退出码 0，生成 `out/plan-entries.csv`，含 7 条方案条目 |
| 审计链答得出四问（倒序 + 版本链） | `npm start` 后 `curl "http://127.0.0.1:8787/api/v1/cases/TK20261124001/audit"` | 返回 200，`order=desc`，`timeline` 按时间**倒序**，每行带 `actor` / `created_at` / `series_refs` / `basis_refs` / `plan_version`；`version_chain` 每版带版本 / 状态 / 确认人 / 条目数 / 写回回执 |
| 导出默认脱敏 | `npm start` 后 `curl "http://127.0.0.1:8787/api/v1/cases/TK20261124001/plans/1/plan-card"` | 抬头写「（未包含）」，页面**不含**姓名与住院号，脱敏说明写明「默认脱敏：只含 UID、测值与参数名」 |
| 勾选含明细留审计 | `npm run export-consent -- --case-id TK20261124001 --actor D0017 --fields surgeon_name,encounter_no --reason "术前讨论核对住院号"` | 退出码 0，落 `reports/export-consent.json`：**授权行旁边有一行审计**（`export_identifiable_optin`），行内写明谁点的、什么时候、勾了哪些字段、为什么 |
| 勾了但没留痕不放行 | `npm test -- server/src/export/planCardExport.test.ts` | `includeIdentifiable: true` 但**不带授权** → 模式仍为 `default`，姓名与住院号不出现，脱敏说明写明「拿不出留痕的勾选授权」 |
| 三处导出面共用同一张白名单 | `node --test server/src/export/gate.test.ts` | 退出码 0：测量 CSV / 审计导出 / 方案卡写出的列**逐字等于**闸门放行的列；默认三处都不含姓名与住院号；勾选含明细后放行，且授权台账同时留下一行审计 |
| 视口取一层像素 | `npm start` 后 `curl "http://127.0.0.1:8787/api/v1/archive/frame?study=<study>&series=<series>&sop=<sop>&frame=12"` | 返回 200，载荷含 `image_base64`（像素字节原样内嵌）、`frame_number`、`pixel_spacing`、`rows` / `columns` |
| 视口序列清单 | `npm start` 后 `curl "http://127.0.0.1:8787/api/v1/archive/series?encounter_no=<住院号>"` | 返回 200，列出可用序列与逐层清单（层号 = 实例号），带像素间距；归档不可用时回 200 + 错误码与徽标 |
| 量出来的数落库 | `npm start` 后 `curl -X POST http://127.0.0.1:8787/api/v1/measurements -d '{"case_id":"TK...","tool_name":"length","points":[{"x":60.25,"y":120.125},{"x":148.25,"y":120.125}],"unit":"mm","created_by":"D0017"}'` | 返回 201，测值由服务端几何算子重算得出（88mm），带 `revision=1` 与序列引用、层号 |
| 重画产生新版本 | `curl -X PUT http://127.0.0.1:8787/api/v1/measurements/<测量标识> -d '{"points":[...],"created_by":"D0017"}'` | 返回 200，`revision` 递增，回执带 `previous_revision`（上一版点位与测值仍查得到） |
| 缩放平移后测量仍指同一层 | `npm test` | 缩放、平移、缩放再平移三轮之后，影像像素坐标 ↔ 画布坐标往返误差 < 1e-9；绘制断言测量线端点落在预期画布位置 |
| 方案条目列取条目 | `npm start` 后 `curl "http://127.0.0.1:8787/api/v1/plan-entries?case_id=<台次号>"` | 返回 200，载荷含 `rows`（每行带 `param_name` / `value` / `unit` / `series_instance_uid` / `frame_number` / `granularity_display` / `edit_count`）、`counts` 与 `filters`；缺台次号回 400 `CASE_ID_MISSING`，非 GET 回 405 |
| 三种筛选同一口径 | `npm start` 后 `curl "http://127.0.0.1:8787/api/v1/plan-entries?case_id=<台次号>&tool=length"` | 返回 200，只剩长度类条目；筛选口径与 CSV 导出、审计调阅共用 `measurements/filters.ts` 的算子（单测逐条对拍） |
| 界面与导出行数一致 | `npm test` | 同一条测量在界面与 CSV 导出里的行数、参数名、粒度词逐字相同（一条椭圆 ROI 算两行） |
| 序列级不与实例级混排 | `npm start` 后 `curl "http://127.0.0.1:8787/api/v1/plan-entries?case_id=<台次号>"` | 序列级行 `granularity_display=序列级（无层号）`、`frame_number=null`、`locatable=false`；界面上该行另带警示底色与「无层号」标注 |
| 点行能定位到那一层 | `npm test` | 跳转四种结论各自对应一种动作：定位到层 / 定位到序列（缺层号）/ 解释（序列不在当前模板）/ 解释（归档未就绪） |
| 条目列实测截图 | `node scripts/capture-plan-entries.mjs --base http://127.0.0.1:8787 --out docs/screenshots` | 真起服务 + 真浏览器渲染；界面行数与接口行数对不上就报错不截图；产出 `docs/screenshots/47-plan-entries-*.png`（含 1440 / 1024 / 768 三档宽度与按工具筛选态） |
| 界面读数与库里的数一致 | `npm test` | 视口读数与服务端 `measurements/geometry.ts` 的算子逐值相等（长度 / 夹角 / ROI 长短径三组断言），不存在「界面一套、库里另一套」 |
| 确认层能不能确认 | `npm start` 后 `curl "http://127.0.0.1:8787/api/v1/cases/<台次号>/plans/<版本号>/confirm?actor=<工号>&patient_id=<患者标识>"` | 返回 200，载荷含 `entry_count` / `bound_series` / `rejections` / `prompts` / `can_confirm` / `writeback`；非术者时 `can_confirm=false` 且出现 R3 拒判卡 |
| 没带第二种身份标识 | `npm start` 后 `curl "http://127.0.0.1:8787/api/v1/cases/<台次号>/plans/<版本号>/confirm?actor=<工号>"` | 返回 200，`confirm_entry_visible=false`，`confirm_disabled_reason` 写清缺「患者标识 patient_id」（R5） |
| 术者本人确认才写回 | `npm run check:confirm-panel-live` | 14 项全绿：术者本人确认排台侧收到 **1 次** `POST /api/v1/surgery-plans`（带 `Authorization: Bearer` 与 `Idempotency-Key: plan/{case}/{v}`），确认层拿到真实回执码并置「已写回」；非术者（403）/ 缺身份标识（400）/ 条款拒判（409）三种情形排台侧写回请求数一律 **0 次** |
| 确认层实测截图 | `npm run capture:confirm-panel` | 真起服务 + 真浏览器渲染，逐态核对「入口该出现时出现、该置灰时置灰、该不出现时不出现」，状态对不上脚本直接报错不截图；产出 `docs/screenshots/48-confirm-panel-*.png` 四张 |
| 方案卡导出页可打开 | `npm start` 后 `curl "http://127.0.0.1:8787/api/v1/cases/<台次号>/plans/<版本号>/plan-card"` | 返回 200 `text/html`，抬头 / 条目表 / 证据粒度列 / 三方签字位四块都在，每行带序列 UID 与层号 |
| 导出默认脱敏 | 同上（不带 `include_identifiable`） | 页面里查不到术者姓名与住院号（写「（未包含）」），只含 UID + 测值 + 参数名；带 `include_identifiable=1` 时两者出现，且**多一行导出审计**（`mode=explicit`） |
| 缺签字位只提示不拦导出 | 同上（三方签字位未记录时） | 页面出现 R6 黄底提示（缺谁 + 依据文件·文号·条款 + 怎么补），导出照常出得来 |
| 打印样式 | `npm test` | `plan-card-export.css` 含 `@media print` + `@page size: A4` + `break-inside: avoid`（条目行不跨页断开）+ `display: table-header-group`（表头每页重复）+ `.no-print`（工具条不上纸）+ `.signatures`（签字区整块不跨页）+ `.toast`（复制反馈浮层不上纸） |
| 文件导出离线可用 | `npm run plan-card-export` | 落 `out/plan-card-{台次号}-v{版本号}.html`（自带样式与脚本）+ `reports/plan-card-export.json`（文件名 / 字节数 / 脱敏模式 / R6 结论 / 缺失签字位） |
| 归档四样产物齐 | `npm run archive -- --case-id TK20261124001` | 落 `reports/exports/<台次号>/v<版本号>/` 下四样：方案卡 HTML + 方案条目 CSV（带 BOM）+ 审计包 JSON + 清单 JSON，另带两份样式（整目录拷走照样打得出来）；**文件名必含台次号与版本号** |
| 归档逐行对账 | 同上 | 方案卡每一行 ↔ CSV 每一行逐行对上（参数 / 测值 / 单位 / 粒度 / 序列引用 / 层号）；对不上时逐条列出差异且**退出码非 0** |
| 归档默认脱敏 | 同上 | 产物里查不到术者姓名与住院号；显式勾选（含明细并留审计）才放行，清单里记 `mode: explicit` |
| 归档事后可复核 | `node -e "import('./server/src/export/archiveBundle.ts').then(({verifyArchivedBundle}) => console.log(verifyArchivedBundle('reports/exports/TK20261124001/v1').verdict))"` | 判 `verified`（指纹全对 + 逐行对得上）；产物被动过之后判 `tampered`，不「照样通过」 |
| 归档件真浏览器渲染 | `npm run check:archive-render` | 真浏览器打开归档里的方案卡：相对引用的两份样式都加载上、中文系统字体栈生效、字号取自令牌层（正文 14px / 数值列 13px）、默认脱敏那一版查不到姓名与住院号、证据粒度与层号在纸上看得见；另真打一份 A4 PDF 验证打印口径 |
| 归档件实测截图 | `npm run capture:archive` | 真归档 + 真浏览器渲染，逐项核对后再截图；产出 `docs/screenshots/55-archive-plan-card.png` 与一份 A4 打印 PDF |
| 导出页实测截图 | `node scripts/capture-plan-card-export.mjs --out docs/screenshots` | 真起服务 + 真浏览器渲染，默认脱敏那一版必须查不到姓名与住院号、勾选含明细那一版必须查得到、缺签字位时必须有 R6 提示；对不上脚本直接报错不截图；产出 `docs/screenshots/49-plan-card-*.png` 三张与一份 A4 打印 PDF |
| 保存草稿落库 | `npm start` 后 `curl -X POST http://127.0.0.1:8787/api/v1/cases/<台次号>/plans/draft -H 'Content-Type: application/json' -d '{"actor_code":"D0017"}'` | 返回 201，载荷含 `plan_version` / `status=draft` / `status_label=草稿` / `entry_count` / `idempotency_key`；同内容再存一次回 200 且 `duplicate=true`（不新建第二份） |
| 草稿不写回排台 | 同上 | 落库后方案状态仍是「草稿」，**不进写回队列**；挂回排台只有 `POST …/plans/{v}/confirm` 那一条路（术者本人确认 → 条款复检 → 写回队列 → 真实回执） |
| 草稿失败不静默 | 同上（分别去掉 `actor_code`、换成不存在的台次号、该台次一条都没量） | 分别回 400 `PLAN_DRAFT_ACTOR_MISSING` / 404 `PLAN_DRAFT_CASE_NOT_FOUND` / 400 `PLAN_DRAFT_NO_MEASUREMENTS`，且版本链里不留半截记录 |
| 四类空态各有说法 | `npm test` | 未选台次 / 该台次无归档序列 / 未测量任何条目 / 该方案无待处理提示，四类各有专属标题与**下一步动作**；同一句话不套两种状态 |
| 错态三段 | `npm test` | 错态固定三段：错误码（能贴进工单）+ 降级说明（这一台还能不能用）+ 已发生的动作（系统做了什么、没做什么）；影响范围不同（「一台挂」与「全部挂」）说法不同 |
| 加载态带可复制请求串 | `node scripts/capture-ui-states.mjs --base http://127.0.0.1:8787 --out docs/screenshots` | 真起服务 + 真浏览器渲染；加载态必须有一句「正在做什么」+ 一行**可复制**的请求串（截图脚本逐字断言两者都在，否则报错不截图） |
| 界面三态实测截图 | 同上 | 产出 `docs/screenshots/50-ui-loading.png`（加载态）、`50-ui-error.png`（错态三段）、`50-ui-save-draft.png`（保存草稿的提示条 + 徽标切换）三张 |
| 发布取证截图（四态 + 四档宽度 + 导出产物） | `npm run capture:evidence` | 真起服务 + 真浏览器渲染，每张**先断言后截图**：主屏断言台次板有行 / 视口画布非空像素 > 5000 / 条目列行数与建进去的条数相等；空态断言接口 `ok=true` 且 0 台（排台正式接口真的回了空列表）；错态断言错误码与三段齐全（归档真的回了 401）；加载态断言「正在检索归档序列…」+ 一行可复制请求串（归档真的挂住 20 秒）；四档宽度断言无横向溢出；方案卡断言条目全部实例级且「未在归档清单中找到」为 0；CSV 断言 BOM 与 12 列列序。断言不过脚本报错退出、不留那张假图；产出 `docs/screenshots/01-case-board.png` ~ `07-export-csv.png` 共 10 张 + 台账 `reports/capture-evidence.json` |
| 保存草稿的即时反馈 | 同上 | 点「保存草稿」后提示条写明「第几版、几条条目」，面板头徽标从「未保存」切到「草稿 vN」；同内容重投提示「草稿未改动」 |
| 焦点可见 | `npm run lint:tokens` + `python3 ../cf_ui_ref.py --audit .` | 令牌文件里的全局 `:focus-visible` 规则覆盖 `a / button / input / select / textarea / summary / [tabindex]`，全项目无 `outline: none`；体检 0 error |
| 动效可降级 | `npm test` + 样式自查 | `@media (prefers-reduced-motion: reduce)` 下四档时长归零、按钮 1px 按下位移去掉、提示条与状态层的淡入整个去掉，**状态变化本身保留** |
| 令牌纪律复核 | `npm run lint:tokens` | 退出码 0：令牌文件之外没有裸色值与裸字号（植入探针文件后检查器会报 BARE_COLOR_HEX 与 PX_FONT_SIZE 两类违规并退出码 1） |
| 条目带出处 | `cat out/plan-entries.csv` | 每行含 `param_name / value / unit / study_instance_uid / series_instance_uid / sop_instance_uid / frame_number / granularity` |
| 条目带依据 | `cut -d, -f15 out/plan-entries.csv` | 每行给出依据指针（依据文件 · 文号 · 条款），规则号见 `basis_rule_ids` 列 |
| 降级不丢数据 | `grep 待补 out/plan-entries.csv` | 2 条待补行（不可调起序列 1 条、单位口径冲突 1 条），各带原因说明 |
| 元数据两形状一致 | `npm test` | 单元测试 838 项全绿，含「两种 JSON 形状解析结果逐字段相等」「模板匹配三态」「工具可用性矩阵」「三步引导回放」「21 条几何边界用例」「测量记录增删改与事件同事务」「批量写入整批拒收」「按序列筛选走索引」「证据粒度判定与版本演进」「跳转定位四类结论」「方案条目逐字段契约」「依据指针与人工标注金标准逐字对照」「三处粒度文案一致」「三种测量工具交互 + 缩放平移对齐 + 读数与服务端算子逐值相等」「视口取帧四条路径」「重画版本链」断言 |
| 测量 schema 自检 | `npm run measure -- tests/samples/case-sample.json` | 退出码 0，落 `reports/measurement-schema.json`：6 条记录按 schema 重建并跑出测值；单位口径冲突显式报出 `M001=88mm ↔ M006=88cm`，`coercion_path=none`（未静默换算） |
| 测量记录落库与事件流 | `npm run store -- tests/samples/case-sample.json` | 退出码 0，落 `reports/measurement-store.json`：6 条测量入库（生效 5 · 撤销 1），事件 8 条（ADDED×6 / UPDATED×1 / REMOVED×1），修改那条 `revision` 由 1 递增到 2，每条给出跳转定位精度（实例级 / 序列级） |
| 单位换算只在版本之间 | `npm test` | 断言「跨测量换算」「版本未递增」「非长度单位」三类越界均被拒；同测量版本间换算后 `revision_note` 写明来源与去向 |
| GB18030 不乱码 | `npm test` | 生僻字序列描述解码断言通过 |
| 服务存活 | `npm start` 后 `curl http://127.0.0.1:8787/healthz` | 返回 200 与 `{"status":"ok",...}`；载荷含 `database`（可写 / 结构版本 / 待迁移版数）、`queue`（积压 / 死信）、`last_pull`（最近一次成功取数时刻）四段事实 |
| 健康检查恒回 200 | 归档或排台故障时 `curl -o /dev/null -w "%{http_code}" http://127.0.0.1:8787/healthz` | 仍回 200（下游故障由 `npm run doctor` 报告，不让这个端点跟着变红） |
| 部署自检跑通 | `npm run doctor` | 退出码 0，落 `reports/doctor.json`：8 项逐项给结论（环境变量 / 归档与排台连通性 / 库结构与写权限 / 队列积压 / 入站通道 / 端口 / 磁盘），每项带「怎么办」；有阻断项退出码 1 |
| 缺配置不抛异常 | `npm run doctor -- --skip-network`（清空必需环境变量后） | 仍跑完全部检查项并逐项给结论与补法，**不抛未捕获异常**；报告里不含任何令牌值 |
| 部署文件齐备 | `ls Dockerfile docker-compose.yml deploy/preop-imaging-plan.service docs/deploy.md` | 四份齐备：镜像基线 Node 22（非 root 用户 + 健康检查）、compose 端口发布绑 `127.0.0.1`、systemd 单元非 root + `EnvironmentFile`、部署说明含环境变量清单与备份升级步骤 |
| 归档故障不拖垮服务 | `npm start` 后 `curl "http://127.0.0.1:8787/api/v1/archive/preflight?encounter_no=E000123"` | 归档不可达时仍回 200，载荷含 `code` / `badge` / `action` / `scope` 与 `last_successful_at` |
| 失败路径对照表 | `npm run report:failures` | 落 `reports/dicomweb-failures.md`，10 条失败路径各有错误码与界面可见状态 |
| 入路模板解析 | `npm run hanging -- --body-part FEMUR_NECK --level 3 --dept ORTHO` | 退出码 0，落 `reports/hanging-template.json`：命中股骨颈模板、2 个阶段 / 3 步、定位双视口 + 关键切面单视口 |
| 未匹配模板显式降级 | `npm run hanging -- --body-part SPINE_Lumbar --level 3 --dept ORTHO` | 退出码 0，`state=body_part_mismatch`，降级为单视口并写明原因与建议动作 |
| 模板匹配三态 | `npm run hanging -- --body-part FEMUR_NECK --level 3 --dept ORTHO` | 载荷 `match.outcome` 取 `matched` / `not_configured` / `mismatch` 三态之一；不匹配时 `measurement_allowed` 仍为 `true` |
| 工具可用性矩阵 | `npm run hanging -- --body-part FEMUR_NECK --level 3 --dept ORTHO` | 「量测」步四种测量工具全可用；「核对」「确认」步全不可用且写明原因与「在量测步可用」 |
| 三步引导回放 | `npm run hanging -- --body-part FEMUR_NECK --level 3 --dept ORTHO --step-entered-at 2026-11-24T09:20:00+08:00` | 载荷 `replay.frames` 三帧，量测帧「本步新增 4 · 待核对 2」（进入时刻之前的测量不自动算数） |
| 几何边界用例集 | `npm run report:geometry` | 退出码 0，落 `reports/geometry-cases.json`：21 条用例全通过、失败 0 条，覆盖点重合 / 零长度线段 / 单点输入 / 负坐标 / 三点共线 / 退化 ROI / 坐标越界七类 |
| 不可测的显式拒绝 | `npm test` | 两端点重合、零长度线段、点数不足、坐标越界、NaN 坐标各有明确拒绝码与文案断言，不产出 NaN 测值 |
| 挂片模板接口 | `npm start` 后 `curl "http://127.0.0.1:8787/api/v1/hanging/template?body_part=FEMUR_NECK&level=3&dept=ORTHO"` | 返回 200 与 `match` / `tool_matrix` / `replay` 三段 JSON；部位对不上时同样回 200 并在 `match` 里写明不匹配与建议动作 |
| 跳转定位到那一层 | `npm run jump -- --measurement M003 --body-part FEMUR_NECK --level 3 --dept ORTHO` | 退出码 0，落 `reports/measurement-jump.json`：`granularity=instance`、`frame_number=18`、命中「关键切面」视口、`archive_ready=true` |
| 跳不动时写清原因 | `npm run jump -- --measurement M001 --body-part FEMUR_NECK --level 3 --dept ORTHO` | `displayed=false`，`issues` 里报 `SERIES_NOT_IN_TEMPLATE`：「该测量所在序列未在当前模板中显示」，并给出建议动作，不留空白视口 |
| 层号越界即归档未就绪 | `npm test` | 层号超出该序列声明的切片范围时报 `FRAME_OUT_OF_RANGE` 且 `archive_ready=false`；声明切片数与实取数不符时报 `SERIES_SLICE_COUNT_MISMATCH` |
| 粒度随版本演进 | `npm test` | 补上层号后当前版升为实例级，历史版本快照仍按当时字段显示序列级（「改之前长什么样」查得到） |
| 三处粒度文案一致 | `npm test` | 方案卡、CSV 导出、界面徽标三处的「实例级 / 序列级 / 待补」逐字相同（同一份唯一真源） |
| 审计链答得出四问 | `npm run audit -- --case-id TK20261124001` | 退出码 0，落 `reports/audit-trail.json`：逐行给出谁 / 何时 / 依据哪条序列 / 哪一版，每行带 UID 三元组 + 层号 + 可点击定位串与条款指针 |
| 一次确认一条审计 | `npm test` | 术者确认一次恰好一行确认审计；重复确认幂等回放首次那一行，不新增第二行；方案未登记 / 不在待确认 / 缺确认人时一行都不留 |
| 审计表不可改 | `npm test` | 裸 SQL 的 `UPDATE` 与 `DELETE` 都被触发器挡下（`AUDIT_LOG_IMMUTABLE`），store 本身也没有改写入口 |
| 审计只读路由 | `npm start` 后 `curl -X POST "http://127.0.0.1:8787/api/v1/audit"` | 回 405 与 `AUDIT_ROUTE_READ_ONLY`，审计行数不变；非法动作类别回 400（`AUDIT_ACTION_INVALID`） |
| 审计写失败整体回滚 | `npm test` | 破坏审计表后推进状态被拒，当前状态与状态历史一行都不动 |
| 写回请求逐字段对齐 | `npm test` | 断言排台侧收到 `POST /api/v1/surgery-plans`、`Authorization: Bearer <令牌>`、`Idempotency-Key: plan/TK20261124001/1`、请求体顶层 7 字段 + 每条条目 7 字段 |
| 中文列名与英文列名写出去一样 | `npm test` | 同一份方案用中文列名（病例号 / 住院号 / 方案版本 / 序列UID / 层号……）与英文列名各发一次，两次请求体逐字段相等 |
| 写回端到端真发一次 | `npm run writeback -- --plan tests/samples/plan-sample-cn.json` | 环境变量给地址与令牌后真发一次；排台侧收到契约内的请求体，命令行回显回执号；报告 `reports/writeback-request.json` 的 `result.receipt_code` 有值 |
| 写回干跑不发请求 | `npm run writeback -- --dry-run` | 只打将要发出的请求（令牌打码）与请求体，不发出任何请求 |
| 写回回执分类口径 | `npm run writeback-receipts` | 落 `reports/writeback-receipts.json`：8 类口径表 + 逐类实跑样本；不变量自查 `violations` 为空 |
| 条款闸口逐条判定 | `npm run rules` | 退出码 0，落 `reports/rules-gate.json`：R1 / R3 / R5 / R7 / R9 五条逐条给「通过 / 拒判 + 说明 + 依据指针」，本次未向排台系统发出任何请求 |
| 条款闸口拒判不外发 | `npm run check:rules-gate-live` | 确认人不是本台次术者的方案：**排台替身收到 0 次请求**，命令行退出码 1 并打印依据指针；合规方案放行（替身收到 1 次 `POST /api/v1/surgery-plans`） |
| 依据指针可溯源 | `npm test` | `tests/rules-basis.test.ts` 逐条核对：每条规则的依据指针能在 `domain/corpus/records/` 下定位到文件，且原文摘录**逐字命中**；R9 如实标「工程不变量 · 经验推断」 |
| 提示组四条齐备 | `npm run rules-hints` | 退出码 0，落 `reports/prompt-rules.json`：R2 / R4 / R6 / R8 四条逐条给「通过 / 提示 / 不适用 + 说明 + 条款原文 + 依据指针」，并给红底（拒判）/ 黄底（提示）/ 灰底（不适用）三档分流 |
| 提示不阻断 | `npm test` | 断言提示判定不抛异常、不改入参；`blocks_confirmation` 恒为 `false`；红底与黄底分两档不混 |
| 授权目录未配置不提示 | `npm run rules-hints` | 不给 `--catalog` 时 R8 判「不适用」（灰底），**不提示也不报错**；给了目录但级别不在其中时 R8 判「提示」并写明目录登记了哪几个级别 |
| 结论回写落台账 | `npm run consult-note` | 退出码 0，落 `reports/consult-note.json`：院内接口收到 `POST /api/v1/consult-notes` + Bearer 头 + `consult/{case_id}/{plan_version}` 幂等键，回执 `consult_note_id` 落本地台账，R2 判「通过」 |
| 结论回写失败进待写队列 | `npm run check:consult-note-live` | 五组端到端全绿：成功落台账 / 2xx 但回执缺 `consult_note_id` 进队列 / 500 进队列 / 409 幂等不产生第二条 / 受信根外不带令牌且**一次请求都不发**；失败时 `blocks_confirmation=false`，**不阻断方案确认** |
| 令牌不落日志 | `npm test` | 请求日志里不出现令牌，只出现 `"authorized":true`；住院号不落日志 |
| 认不出的字段不静默丢 | `npm test` | 方案里出现未登记的字段时报 `WRITEBACK_FIELD_UNKNOWN` 并点名该字段，请求根本没发出去 |
| 幂等键不接受自由指定 | `npm test` | 请求体自带 `plan/TK20261124001/9` 而方案是第 1 版时报 `WRITEBACK_IDEMPOTENCY_KEY`，写明应为哪个键，请求没发出去 |
| 方案卡每行带出处 | `npm run plan-card` | 退出码 0，落 `reports/plan-card.html` 与 `reports/plan-card.json`：7 条条目，每行带证据粒度标签与「序列 · 层」引用，抬头含台次/部位/级别/术者，签字区含术者、器械护士、巡回护士三处 |
| 跳转接口 | `npm start` 后 `curl "http://127.0.0.1:8787/api/v1/measurements/M003/jump?body_part=FEMUR_NECK&level=3&dept=ORTHO"` | 返回 200 与 `granularity` / `viewport` / `archive_ready` / `issues` 四段结论；测量不存在回 404 与 `MEASUREMENT_NOT_FOUND` |
| 链路耗时 | `npm run bench` | 落 `reports/bench-slice.json`，含中位耗时与 Node 版本 |
| 真实规模压测 | `npm run perf:scale` | 退出码 0，落 `reports/perf-dicomweb.json` / `reports/perf-measurements.json` / `reports/perf-summary.md`：2000 条实例解析、5000 条批量写入、5000 条按序列筛选、100 方案 × 50 条序列化逐项在门槛内；任一门槛不达标退出码 1 |
| 按序列筛不是全表扫描 | `npm run perf:scale` | 命中 30 行不变、表 500 行 → ~4900 行时索引路径增长约 0.94×（门槛 ≤ 2×），同表强制全表扫描增长约 5.36×；查询计划含 `USING INDEX idx_measurements_series` |
| 写入失败不静默改数据 | `npm run perf:scale` | 含脏记录的第 2501 条被拒收后，报 `MEASUREMENT_INVALID` 且库内残留 0 行 |
| 界面令牌与视觉 | `python3 ../cf_ui_ref.py --audit .` | 0 error（界面阶段完成后适用） |
| 测量导出 CSV（Excel 直接打开） | `npm run export` | 退出码 0，落 `out/measurements-export.csv`：台次 6 条测量 → 7 行（ROI 拆长径 / 短径两行），文件头三字节 `EF BB BF`（UTF-8 BOM），列序固定 12 列，`reports/measurement-export.json` 记 `utf8_bom=true` 与 `forbidden_fields_found=[]` |
| 导出不乱码、不丢信息 | `xxd -l 3 out/measurements-export.csv` | 输出 `efbb bf` 开头三字节；表格软件直接打开中文正常（核对步骤见 `docs/examples.md`） |
| 导出与界面同口径 | `npm test` | 导出的测量集合与 `filterByCase` 筛选结果一一对应；单位口径冲突两条各留原单位原测值；缺层号写序列级、缺绑定键写待补，均不静默丢行 |
| 四级绑定链逐级可查 | `npm run binding` | 退出码 0，落 `reports/binding-chain.json`：台次 / 检查 / 序列 / 实例四级逐条给出状态（已绑定 / 缺失 / 歧义）与中文说明，身份锚点逐字列出 |
| 身份查对不通过转人工指定 | `npm run binding` | 归档 PatientID 与台次身份锚点不一致时，序列级判「歧义」并产出候选序列与「待人工指定」清单；测值不落盘，他人影像的 UID 不留在方案条目上 |
| 台次状态可查可推 | `npm run case-state -- --case-id TK20261124001` | 退出码 0，落 `reports/case-state.json`：当前状态、现在还能推进到哪（每个目标带触发条件与允许角色）、状态历史逐行（谁在何时把它推到哪一步） |
| 非法跳转不落库 | `npm run case-state -- --case-id TK20261124001 --to scheduled --actor D0017` | 退出码 1，报 `CASE_INVALID_TRANSITION`「不得回退到「待开始」：台次状态只能前进」；台次状态与历史行数均不变 |
| 「已确认」只认真实回执 | `npm run case-state -- --case-id TK20261124001 --to confirmed --role surgeon --actor D0017` | 退出码 1，报 `CASE_ROLE_NOT_ALLOWED`「「术者」无权把台次推进到「已确认」；该状态只允许：系统（写回队列）」；不带回执时报 `CASE_RECEIPT_MISSING` |
| 迁移表穷举无遗漏 | `npm test` | 台次 4 个状态 × from/to 共 16 种组合，合法 5 条 + 非法 11 条恰好覆盖；11 条非法迁移逐条断言错误码与拒绝理由，且原状态不变 |
| 台次状态接口 | `npm start` 后 `curl "http://127.0.0.1:8787/api/v1/cases/TK20261124001/state"` | 返回 200 与 `status` / `status_label` / `allowed_transitions` / `history_count`；台次不存在回 404 与 `CASE_NOT_FOUND`；`/state/history` 给出逐条历史 |
| 方案状态可查可推 | `npm run plan-state -- --case-id TK20261124001 --plan-version 1` | 退出码 0，落 `reports/plan-state.json`：当前状态、现在还能推进到哪（每个目标带触发条件、允许角色、回执性质）、状态历史逐行（谁在何时推的、带回执码与幂等键） |
| 写回失败是常态分支 | `npm run plan-state -- --case-id TK20261124001 --plan-version 1 --to write_failed --role system --actor writeback-queue --receipt-code RC-500 --http-status 500` | 退出码 0，状态落「写回失败」，历史行带回执码与响应码 500；本版条目保留不丢，可重投回「待确认」 |
| 失败后重试回待确认 | `npm run plan-state -- --case-id TK20261124001 --plan-version 1 --to pending_confirm --role system --actor writeback-queue --attempt 2` | 退出码 0，状态由「写回失败」回「待确认」，历史追加一行并记 `attempt=2`（重试次数只记录，上限由队列任务控制） |
| 「已写回」只认真实回执 | `npm run plan-state -- --case-id TK20261124001 --plan-version 1 --to written_back --role system --actor writeback-queue --confirmed-by D0017` | 退出码 1，报 `PLAN_RECEIPT_MISSING`「未携带回执，不接受本地置位」；改带 500 回执报 `PLAN_RECEIPT_REJECTED`；角色换成术者报 `PLAN_ROLE_NOT_ALLOWED`；三次均**状态与历史一行不动** |
| 方案迁移表穷举无遗漏 | `npm test` | 方案 5 个状态 × from/to 共 25 种组合，合法 8 条 + 非法 17 条恰好覆盖；17 条非法迁移逐条断言错误码与拒绝理由，且原状态不变 |
| 方案状态接口只读 | `npm start` 后 `curl "http://127.0.0.1:8787/api/v1/cases/TK20261124001/plans/1/state"` | 返回 200 与 `status` / `status_label` / `idempotency_key` / `allowed_transitions` / `history_count`；版本不存在回 404 与 `PLAN_NOT_FOUND`；`POST` 回 405 与 `PLAN_STATE_ROUTE_READ_ONLY`，状态与历史一行不动 |
| 版本链可查 | `npm run plan-version -- --case-id TK20261124001` | 退出码 0，落 `reports/plan-version.json`：每版的状态 / 条目数 / 提交人 / 备注 + 当前版本指针 + 链完整性（连续 · 版本号唯一） |
| 两版差异逐条列出 | `npm run plan-version -- --case-id TK20261124001 --from 1 --to 2` | 退出码 0，输出「新增 / 删除 / 修改 / 未变」四类计数与逐条中文说明（改值、改层号、改引用都进列表），数值按 0.01 容差比较 |
| 跳号提交当场拒 | `npm run plan-version -- --case-id TK20261124001 --submit --plan-version 9` | 退出码 1，报 `PLAN_VERSION_NOT_CONTIGUOUS`「当前最大版本是第几版、下一版应为第几版」；版本表、条目表、指针表一行不动 |
| 撤销保留旧版 | `npm run plan-version -- --case-id TK20261124001 --cancel --cancel-target 2 --actor D0031` | 退出码 0：第 3 版撤销第 2 版，第 3 版状态落「已作废」并留一行审计；第 1、2 版的条目与状态一行不物理删除 |
| 重复提交不产生第二份 | `npm run plan-version -- --case-id TK20261124001 --submit`（内容与当前版相同） | 退出码 0，提示「重复提交：第 N 版已存在且内容一致，返回首次那一版（未新建第二份）」，版本数不变 |
| 版本链接口只读 | `npm start` 后 `curl "http://127.0.0.1:8787/api/v1/cases/TK20261124001/plans/versions"` | 返回 200 与 `versions` / `current_version` / `chain_integrity`；`POST` 回 405 与 `PLAN_VERSION_ROUTE_READ_ONLY`，版本链不变；单版明细与两版差异分别走 `/plans/versions/{版本号}` 与 `/plans/versions/diff?from=1&to=2` |
| 幂等去重可核对 | `npm run idempotency -- --case-id TK20261124001` | 退出码 0，落 `reports/idempotency.json`：第 1 次提交建一份方案，第 2 次原样重投回放首次结果（`duplicate=true`），台次上仍是**版本 1 份 · 幂等台账 1 行** |
| 键不接受自由指定 | `npm run idempotency -- --case-id TK20261124001 --key plan/TK20261124001/9` | 退出码 1，报 `PLAN_IDEMPOTENCY_KEY_MISMATCH`「幂等键必须由台次与版本共同决定」；方案与台账一行不动 |
| 并发同键只留一份 | `npm test` | 两个真实子进程同时提交同一键：一个写入、一个回放首次结果；台次上版本 1 份、条目 7 条、幂等台账 1 行 |
| 幂等台账接口只读 | `npm start` 后 `curl "http://127.0.0.1:8787/api/v1/cases/TK20261124001/plans/idempotency"` | 返回 200 与 `ledger`（每个键的投递次数、首次结果、首次回执码与确认时间）；`POST` 回 405 与 `PLAN_IDEMPOTENCY_ROUTE_READ_ONLY`，台账不变 |
| 队列退避与终态可核对 | `npm test`（`server/src/writeback/queue.test.ts`） | 5xx 连着来时退避依次为 1000 / 4000 / 16000 毫秒，三次退避后本版进 `dead`、方案落「写回失败」；网络中断走同一套退避；重投后成功则队列 `succeeded`、方案「已写回」 |
| 重投不产生第二份方案 | `npm run check:writeback-queue-live` | 端到端演练（本地排台替身真实 HTTP）：排台侧收到 2 次 `POST /api/v1/surgery-plans`，两次 `Idempotency-Key` 同为 `plan/TK20261124001/1`、请求体逐字相同；队列里仍只有 1 行 |
| 退避时长可配置 | `npm test` | 默认第 1 次 1000 毫秒、第 2 次 4000 毫秒、第 3 次 16000 毫秒；`WRITEBACK_RETRY_BASE_MS` / `WRITEBACK_RETRY_FACTOR` / `WRITEBACK_MAX_RETRIES` 可覆盖（配错退回默认值并写明用了哪份口径） |
| 超次进死信条目不丢 | `npm test`（`server/src/writeback/replay.test.ts`） | 退避三次用尽后本版进 `dead`，条目数不变；死信视图按台次可查，给出台次 / 版本 / 最后错误码 / 重试次数 / 进死信时间 |
| 重放前按条款复检 | `npm test` | R1（条目未绑序列或实例）、R3（确认人不是本台次术者）、R5（取不到第二种身份标识）、R7（写回体夹带患者可识别明细）四类复检各自拒判，**一次请求都不发出**，队列行仍在死信里 |
| 人工重放不产生第二份 | `npm run check:writeback-replay-live` | 端到端演练（本地排台替身真实 HTTP）：排台侧收到 5 次 `POST /api/v1/surgery-plans`，5 次 `Idempotency-Key` 同为 `plan/TK20261124001/1`、请求体逐字相同；第 5 次（人工重放）拿到 201 后方案由「写回失败」推进到「已写回」 |
| 重放留痕说得清 | `npm test` | 重放落一行 `writeback_replayed` 审计：谁重放、何时、原错误码、新结果、带 R1/R3/R5/R7 依据指针；被复检拦下时同样留痕（写明缺什么） |
| 死信与重放报告可核对 | `npm run replay-writeback -- --list` 与 `npm run replay-writeback -- --case TK20261124001 --actor D0099 --patient-id P0001` | 前者退出码 0，落 `reports/writeback-dead-letter.json`（死信 1 条：台次 / 版本 / 最后错误 `WRITEBACK_UPSTREAM`（HTTP 503）/ 已重试 3 次 / 进死信时间 / 条目 3 条未丢）；后者退出码 0，落 `reports/writeback-replay.json`（复检四条逐条给结论 + 回执号 `RC-20261125-0233` + 方案状态 `write_failed → written_back`）；两份报告**都不含令牌** |
| 三路取数口径一致 | `npm run test:conformance` | 退出码 0，落 `reports/adapter-conformance.json`：3 条台次经只读视图 / 文件投递 / 排台接口读进来逐字段相等（差异 0 处），并与手写标准答案一致；六条取数失败路径的错误码两两可区分 |
| 判定判得对 | `npm run test:gold` | 退出码 0，落 `reports/gold-matrix.json`：precision / recall / 拒判率三个数齐全且与 spec.md §7 门槛（0.90 / 0.85）比对通过；样本 68 例、负样本占比 55.9%；压力集不参与判分 |
| 出事时还站得住 | `npm run test:failures` | 退出码 0，落 `reports/failure-regression.json`：27 条用例全绿（归档读 7 / 台次取数 11 / 写回 5 / 幂等 1 / 保存草稿 1 / 服务整体 1 / 数据不被静默改写 1）；归档 401/403/404/500/超时五种失败下预检接口一律 200、`/healthz` 200，**服务不 500**；四条写回失败路径前后方案状态 / 条目数 / 台账行数**不变**；保存草稿六条路径都不回 5xx，三次失败后版本链仍是 1 版 |
| 三套回归一起绿 | `npm run test:regression` | 退出码 0，落 `reports/regression.md`：三套回归的通过情况 + 三个判定指标 + 失败路径覆盖清单（逐条期望 / 实际 / 徽标） |
| 产品侧耗时测得出来 | `npm run bench:e2e` | 退出码 0，落 `reports/benchmark.json`：5 例台次 × 多轮取中位，五段（检索 / 排版 / 测量 / 确认 / 写回）各有毫秒数，每台都拿到写回回执码；口径写明「只量机器处理耗时，不含术者操作节拍」 |
| 人工基线不许硬凑 | `npm run bench:baseline` | 退出码 0，落 `reports/baseline-summary.json`：采集包口径写全、5 例台次样本、3 名采集者记录行**无数字**（未采集）；**未达统计量**时明写「已采集 0 名 / 0 例」；往未采集行里塞一个数字 → 退出码 1 `BASELINE_ROW_NOT_HUMAN` |
| 对拍只给测到的结论 | `npm run bench:compare` | 退出码 0，落 `reports/benchmark.md` 与 `docs/benchmark.md`：口径分栏写、估算与实测分栏写、**人工侧未达统计量时不给倍数**、两侧口径不同明写「不可直接相减」；`npm test` 里另有两组用例守住「人工侧达标才给倍数」这条分支 |

---

## 项目结构

```
preop-imaging-plan/
├── LICENSE  # MIT 许可全文（README「## License」一节对应本文件）
├── Dockerfile  # 容器镜像：Node 22 基线（node:sqlite 需 ≥22.5，Node 18 起不来）、非 root 用户、健康检查端点
├── docker-compose.yml  # 院内单机部署：端口只发布到 127.0.0.1（外网访问不到）、库文件在卷里、凭据由 .env 注入
├── deploy/  # 院内机部署件：systemd unit（非 root 运行、环境变量文件、库目录属主）
│   └── preop-imaging-plan.service  # systemd 单元：非 root 用户、凭据走 EnvironmentFile、失败自动重启、日志进 journald
└── server/src/  # 服务端全部实现：领域模型、取数适配、规则引擎、存储、事件、接口与命令行
    ├── adapters/  # 三路取数适配层：只读 SQL 视图 / xlsx 文件投递 / 排台正式接口，归一成同一份 CaseRecord
    │   ├── __tests__/  # 几何算子边界用例集（点重合 / 零长度 / 退化 ROI / 坐标越界）
    │   │   ├── conformanceHarness.ts  # conformance 合验台：同一批台次事实走三路，逐字段比对并跑失败路径
    │   │   ├── mysqlServerStub.ts  # 本地院内只读视图替身（真实 MySQL 协议，独立实现封包与认证串；只出现在测试数据层）
    │   │   └── xlsxWriter.ts  # 真 xlsx 夹具写出器（ZIP + OOXML 部件），支持合并区域 / 隐藏行 / 共享字符串 / GB18030 与 UTF-16LE 整包编码
    │   ├── caseAdapter.test.ts  # 适配层单测：两种列名写法逐字段相等 / 坏行降级留行号与原因 / 缺关键列整批拒收
    │   ├── caseAdapter.ts  # 字段别名表（中英两套列名）+ 统一归一化管线（时间 / 编码 / 空串）+ 必填校验 + 去重
    │   ├── caseSources.test.ts  # 来源顺序可配置、逐路降级接力与「来源受限」口径的断言
    │   ├── caseSources.ts  # 台次取数来源解析与降级接力：接口 → 视图 → 文件投递，逐路记录尝试结果
    │   ├── charset.ts  # 字符集嗅探：BOM → 文件声明 → 内容特征三段判定，认不出时回报第几个字节解不开
    │   ├── fileAdapter.test.ts  # 文件投递单测：合并单元格 / 编码嗅探三条 / 脏行 / 隐藏行 / 重复投递 / 缺关键列
    │   ├── fileAdapter.ts  # 文件投递适配器：文件名约定 → 认表头 → 合并单元格下填 → 剔脏行 / 跳隐藏行 → 字符集嗅探 → 走同一条归一化管线 → 重复投递去重
    │   ├── mysqlProtocol.ts  # MySQL / MariaDB 线上协议客户端：握手 v10、native_password 与 caching_sha2 认证、COM_QUERY 文本协议、错误包原文
    │   ├── restAdapter.test.ts  # 排台正式接口适配器单测：两种响应形状、分页、错误码与字段别名
    │   ├── restAdapter.ts  # 排台正式接口适配器：Bearer 出站调用、分页拉取、错误码与降级说明
    │   ├── sqlAdapter.test.ts  # 只读视图单测：正常读入 + 连不上 / 关键列改名 / 权限不足 / 编码非 UTF-8 四条失败路径
    │   ├── sqlAdapter.ts  # 只读视图适配器：探视图结构 → 别名表映射 → 按排台日取数 → 按库字符集逐格解码 → 走同一条归一化管线
    │   ├── types.ts  # 台次取数适配层的公共类型与失败契约：适配器接口、错误码、行级降级与批级拒收、来源受限说明
    │   ├── xlsxReader.ts  # xlsx（OOXML）读取器：工作簿 / 共享字符串 / 样式 / 工作表 / 合并区域 / 隐藏行 / 日期序列号
    │   └── zip.ts  # ZIP（PKZIP）最小读取器：中央目录 + deflate 解压，零第三方依赖
    ├── dicomweb/  # 归档侧：DICOMweb 出站客户端、受信根鉴权、元数据解析、检索编排与缓存
    │   ├── auth.ts  # 归档凭据挂载：令牌只发往受信归档根（同源）内的地址，不随 URL 外泄
    │   ├── cache.ts  # study 元数据缓存：键 name:StudyInstanceUID，值为 Promise；同键二次请求复用同一 Promise
    │   ├── client.test.ts  # 归档出站客户端单测：受信根带 Bearer / 非受信不带凭据 / 超时抛 DICOMWEB_TIMEOUT
    │   ├── client.ts  # 归档出站客户端：QIDO 检索 / WADO 元数据 / rendered 与 frames 像素
    │   ├── degradation.ts  # 失败路径 → 界面可见状态、归档未就绪判定、rendered 退回 frames
    │   ├── errors.ts  # 归档错误码表与中文降级说明
    │   ├── failures.test.ts  # 401/403/404/超时/rendered 缺失/实例数不足的逐条失败路径测试
    │   ├── metadata.test.ts  # 两种形状逐字段相等等断言
    │   ├── metadata.ts  # 归档元数据解析：两种 JSON 形状、GB18030 解码、检索索引
    │   ├── patientId.ts  # 住院号 → 归档 PatientID 的映射与归一（去空格、大小写归一），映射结果写结构化日志
    │   ├── query.test.ts  # 检索编排单测：同键二次装载只发一次出站请求 / 缓存失效后重发 / 并发装载不重复打归档
    │   └── query.ts  # 检索编排：study 缓存、序列并发聚合、序列整理与归档就绪判定
    ├── confirm/  # 确认层：这一版能不能确认（条款复检、红黄分流、身份查对）
    │   ├── panel.test.ts  # 确认层判定单测：术者本人 / 非术者置灰 / 缺身份标识入口不出现 / 拒判卡片四要素 / 提示不阻断 / 写回三态 / 绑定序列归并
    │   └── panel.ts  # 确认层纯判定：身份校验（R3 双路径 / R5 第二种标识）、红黄分列的条款卡装配、绑定序列清单、写回态映射（只由真实回执驱动）
    ├── domain/  # 领域层：台次与方案模型、状态机、版本链、幂等、徽标与依据登记表
    │   ├── audit.ts  # 审计 store：只追加的 audit_log 表 + 不可改不可删触发器 + 三维度查询 + 台次可读视图；状态机在同一事务里调它写审计行；新增动作类别时自动换表迁移（行数逐行核对）
    │   ├── binding.test.ts  # 绑定链判定与身份查对的单元测试（四级全通 / 缺一级 / PatientID 不匹配 / 含床号键）
    │   ├── binding.ts  # 四级实体绑定链（台次→检查→序列→实例）+ 患者标识精确比对 + 绑定键集合构造（拒床号）
    │   ├── caseBadge.test.ts  # 徽标口径断言：六种取值、中文标签与色调逐个写死
    │   ├── caseBadge.ts  # 台次状态徽标唯一真源：五态 + 已取消，只由状态机与真实写回回执驱动
    │   ├── caseState.test.ts  # 状态机单元测试：合法迁移逐条、非法迁移逐条拒绝、触发/角色/回执三道闸口
    │   ├── caseState.ts  # 台次状态机：合法迁移表 5 条 + 非法迁移表 11 条（16 种组合穷举）、触发条件与角色闸口、真实回执闸口
    │   ├── idempotency.test.ts  # 幂等键口径单测（键形态、解析还原、自由指定即拒、指纹一致）
    │   ├── idempotency.ts  # 幂等键口径（唯一真源）：plan/{台次号}/{版本号} 的生成 / 解析 / 形态校验 / 与台次版本对不上即拒 / 内容指纹
    │   ├── planCard.test.ts  # 方案卡单测：三方签名字段位齐备 / 每行带证据粒度 / 缺依据的条目照样出卡
    │   ├── planCard.ts  # 术前影像方案卡：抬头 + 条目表（含证据粒度列、几何快照列、依据列）+ 三方签名字段位 + 最小 HTML 骨架
    │   ├── planEntry.serialize.test.ts  # 方案条目序列化的逐字段契约（实例级 / 序列级 / 带依据条目）
    │   ├── planEntry.test.ts  # 方案条目构建与降级路径的单元测试
    │   ├── planEntry.ts  # 测量记录 → 方案条目的转换、绑定链解析、几何快照、依据挂载、CSV 序列化
    │   ├── planState.test.ts  # 方案状态单测：合法迁移逐条、非法迁移逐条拒绝、触发 / 角色 / 回执三道闸口
    │   ├── planState.ts  # 方案状态查询与状态机口径：合法迁移表 + 触发条件与角色闸口 + 真实回执闸口
    │   ├── planVersion.test.ts  # 版本链规则单测：跳号与重复版本号被点名 / 撤销四类越界被拒 / 差异三类分得清 / 容差不误报
    │   ├── planVersion.ts  # 方案版本链规则：链完整性（连续 + 唯一 + 撤销指向合法）、撤销语义（以更高版本表达）、两版条目差异对比（浮点容差 0.01）、内容指纹
    │   ├── ruleBasis.test.ts  # 依据登记表与人工标注金标准的逐字对照（正向 + 反向覆盖）
    │   ├── ruleBasis.ts  # 条款依据登记表：R1–R9 与工程不变量的依据文件、文号、条款与原文摘录
    │   └── types.ts  # 领域类型：台次、序列元数据、测量记录、方案条目、方案对象、依据指针与几何快照
    ├── events/  # 实时事件层：事件词表、SSE 推送、入站回调与轮询、落库与断线补拉
    │   ├── bus.ts  # 事件总线：五类事件的发布与订阅（订阅方只读，不改事件）
    │   ├── events.test.ts  # 事件层断言：词表唯一性、指纹算法、入站去重、模式互斥与推送
    │   ├── inbound.ts  # 入站双模式服务：回调受理与轮询拉取互斥；拉取失败报 INBOUND_POLL_FAILED
    │   ├── realtimeClient.test.ts  # 浏览器端实时客户端断言：SSE 连接、断线重连与快照补拉
    │   ├── routes.ts  # 四条实时路由：SSE 推送、入站回调、轮询自检、断线补拉快照
    │   ├── sse.ts  # SSE 推送端：心跳帧、retry 重连帧、按事件序号增量推送
    │   ├── store.ts  # 事件落库与指纹占用：同指纹只受理一次，事件表供断线补拉
    │   ├── tailer.ts  # 事件尾随器：按固定间隔盯住新增事件推给 SSE 连接
    │   └── types.ts  # 事件词表唯一真源：五类事件、中文标签、色调与事件指纹算法
    ├── export/  # 产物出口：测量 CSV、方案卡、归档包、审计包、逐行对账与脱敏兜底
    │   ├── archive.test.ts  # 归档包单测：目录与文件名 / 清单与指纹 / 逐行对账 / CSV 解析 / 审计包四段 / 脱敏兜底 / 事后复核判 tampered / 打印样式定稿
    │   ├── archive.ts  # 归档目录口径：按台次与版本分目录、文件名必含台次号与版本号、清单模型（含核对面）、产物指纹
    │   ├── archiveBundle.ts  # 归档编排：方案卡 + 条目 CSV + 审计包 + 清单落盘，逐行对账与脱敏扫描各挡一道；事后复核（只看目录即可核对）
    │   ├── auditExport.ts  # 审计导出（CSV + 清单）：倒序列出动作、触发人、状态变化、序列引用、条款依据、回执
    │   ├── auditPackage.ts  # 证据包（四段）：方案条目 + 写回回执 + 审计流水 + 归档元数据快照；缺什么写什么不静默省略
    │   ├── consistency.ts  # 产物可核对性自检：CSV 解析（BOM / 引号 / 字段内换行）+ 方案卡与 CSV 逐行对账
    │   ├── gate.test.ts  # 导出闸门单测：三处导出面共用同一张登记表 / 默认脱敏 / 勾选含明细留审计 / 授权过期不放行
    │   ├── gate.ts  # **导出闸门（R7）· 白名单的唯一生效点**：方案卡 / 测量 CSV / 审计导出三处共用，违规项结构化返回
    │   ├── measurements.test.ts  # 导出单测：BOM 落盘 / 转义回读 / 行数与筛选一致 / 列序固定 / 白名单 / 不静默换算
    │   ├── measurements.ts  # 测量导出 CSV：UTF-8 BOM、列序由闸门给、按台次筛选、字段转义、ROI 拆长径短径、R7 白名单
    │   ├── planCardExport.test.ts  # 导出页单测：渲染四要素 / 默认脱敏 / 勾选含明细要留痕 / R6 缺位提示 / 打印样式 / 文件名 / HTML 转义 / 路由级真请求
    │   ├── planCardExport.ts  # 方案卡导出页模型与渲染：脱敏策略（R7，闸门放行）、R6 字段位校验（复用 rules/hints.ts）、抬头与条目表、三方签字位、存 PDF 路径、文件名含台次号与版本号
    │   ├── privacy.ts  # 脱敏兜底扫描：值级（住院号 / 姓名出现在正文里）+ 列级（CSV 表头多出敏感列名），命中项结构化返回
    │   └── whitelist.ts  # 导出字段登记表（唯一真源）：字段 key / 中文名 / 分组 / 是否可识别 / 适用导出面 + 白名单解析
    ├── hanging/  # 科室入路模板：模板解析、布局、降级匹配、工具矩阵与三步回放
    │   ├── layout.test.ts  # 排版解析与铺格的单测
    │   ├── layout.ts  # 视口排版解析：1×1 / 1×2 / 1×3 与视口职责铺格
    │   ├── match.test.ts  # 匹配三态与「不匹配不禁用量测」的单测
    │   ├── match.ts  # 模板匹配结果对象：命中 / 未配置 / 不匹配 三态与建议动作
    │   ├── protocol.test.ts  # 模板命中 / 未配置 / 部位不匹配 / 级别不覆盖的单测
    │   ├── protocol.ts  # 科室入路模板 → stage → step 三层结构与模板匹配降级
    │   ├── replay.test.ts  # 三类标注与「切步骤不丢测量」的单测
    │   ├── replay.ts  # 三步引导回放：本步新增 / 其他步骤产生 / 待核对 三类标注
    │   ├── steps.test.ts  # 步骤切换、测量标注与回放的单测
    │   ├── steps.ts  # 步骤切换与进入时刻记录
    │   ├── toolMatrix.test.ts  # 工具可用性矩阵与反查的单测
    │   └── toolMatrix.ts  # 工具可用性矩阵：每步 × 每种测量工具的可用性与原因
    ├── measurements/  # 测量域：schema 与几何算子、边界用例、证据粒度、跳转定位、筛选与落库
    │   ├── __tests__/  # 几何算子边界用例集（点重合 / 零长度 / 退化 ROI / 坐标越界）
    │   │   └── geometry.boundary.test.ts  # 几何边界用例集单测：21 条边界逐条断言期望值或期望错误码
    │   ├── boundaryCases.ts  # 几何边界用例表的唯一真源：点重合 / 零长度 / 单点 / 负坐标 / 共线 / 退化 ROI / 越界七类
    │   ├── filters.test.ts  # 筛选算子与组合器边界的单元测试
    │   ├── filters.ts  # 测量筛选算子（界面 / 导出 / 审计共用同一口径）
    │   ├── geometry.test.ts  # 几何算子单元测试
    │   ├── geometry.ts  # 几何算子：长度 / 双向夹角 / 椭圆 ROI / 单位口径判定
    │   ├── granularity.test.ts  # 粒度判定与版本演进的单元测试
    │   ├── granularity.ts  # 证据粒度判定（唯一真源）：实例级 / 序列级 / 待补 + 标签与色调 + 版本演进
    │   ├── jump.test.ts  # 跳转四类结论（实例级 / 序列级 / 跨模板 / 层号越界）的单元测试
    │   ├── jump.ts  # 跳转定位：切片区间交叉校验、层号越界判归档未就绪、跨模板序列明确说明
    │   ├── schema.test.ts  # schema 单元测试：三类算子 / 单位冲突 / 换算路径 / 点数不足
    │   ├── schema.ts  # 测量记录 schema：字段口径、逐条校验、单位冲突显式失败、版本间显式换算
    │   ├── store.test.ts  # store 单测：增删改 / 事务回滚 / 版本递增 / 跳转三档 / 软删除 / 批量写入整批拒收 / 按序列走索引
    │   └── store.ts  # 测量记录 store（SQLite）：增删改查 + 增删改事件同事务 + 版本链 + 跳转定位 + 批量写入与按序列索引查询
    ├── observability/  # 结构化日志：字段化事件、令牌脱敏、请求串可复制
    │   └── logger.ts  # 结构化日志：每行一条 JSON，凭据字段自动脱敏、患者标识只落掩码形态
    ├── ops/  # 运维面：部署自检与健康检查的公开口径
    │   ├── cli-surface.test.ts  # 命令行边界断言：运维子命令齐备 + 日常业务动作没有 CLI 入口 + 部署四件齐备
    │   ├── doctor.test.ts  # 自检单测：缺环境变量不抛异常 / 401 与 404 分类 / 库缺表 / 队列死信 / 报告不含令牌值
    │   ├── doctor.ts  # 部署自检：环境变量齐备性 / 归档与排台连通性 / 库结构与写权限 / 队列积压 / 入站通道 / 端口 / 磁盘，逐项给结论与「怎么办」
    │   ├── health.test.ts  # 健康检查载荷单测：四段事实齐 / 库坏了标 degraded / 队列读不出不抛异常
    │   └── health.ts  # 健康检查载荷：进程存活 + 库可写 + 队列状态 + 最近一次成功取数（端点恒回 200）
    ├── rules/  # 条款规则引擎：硬拒判闸口、提示分流、规则矩阵、依据登记与判据版本回看
    │   ├── attribution.test.ts  # 归因单测：四类分类各一条 / 零误判口径 / 探针非空转 / 归因不改判据与不改金标准
    │   ├── attribution.ts  # 误判归因：按规则号归因 + 四类误判分类 + 最小修正方案（文件 / 函数 / 行号）+ 判据代码指纹
    │   ├── basis.ts  # 条款依据常量的唯一出口（转发 domain/ruleBasis.ts）+ 硬拒判组清单 + 依据文件定位与逐字自检
    │   ├── engine.test.ts  # 引擎单测：五条各一条正例与反例 + 拒判不篡改状态 + 闸口不发请求（真实本地 HTTP 替身）
    │   ├── engine.ts  # 条款硬拒判引擎：R1 / R3 / R5 / R7 / R9 五个算子，拒判是数据不抛异常，只挡写回不挡现场
    │   ├── evaluate.test.ts  # 对拍单测：三个数达标 / 门槛比对不空转 / 压力集不参与判分 / 评估不改金标准夹具
    │   ├── evaluate.ts  # 判定内核的批量评估入口：把金标准逐条送进产品真实判定模块，归并成四档判定并对拍出三个数
    │   ├── hints.test.ts  # 提示组单测：四条各一条命中一条未命中 + R8 目录未配置既不提示也不报错 + 分流两档分开
    │   ├── hints.ts  # 条款提示组：R2 / R4 / R6 / R8 四个比对式算子（一条都不阻断）+ 红底/黄底分流器
    │   ├── matrix.test.ts  # 矩阵单测：每行都能在依据登记表里找到定义 / 九列固定 / 命中与误判口径 / 生效状态诚实
    │   ├── matrix.ts  # 规则矩阵：规则号 / 依据文件 / 文号 / 条款 / 判定算子 / 可判定性 / 命中数 / 误判数 / 生效状态；孤儿行直接报错
    │   ├── probes.ts  # 受控回归探针：判据失效 / 判据过宽 / 依据分流三类，只动输入与判定结果的组装
    │   ├── sources.ts  # 判据代码位置登记：规则号 → 文件 + 函数 + 这段判据管什么
    │   ├── version.test.ts  # 判据版本单测：规则改动版本递增 / 同一判据版本号稳定 / 条目与判定结果带版本号 / 按台次+版本回看
    │   ├── version.ts  # 判据版本追踪：依据文件内容哈希 + 规则定义哈希 + 判据代码哈希 = 判据版本号；版本登记表只增不改
    │   └── writebackGate.ts  # 写回闸口：先判后发，判不过时排台系统一次请求都收不到，R9 重复提交回放首次结果/ audit（状态迁移审计：谁 / 何时 / 依据哪条序列 / 哪一版）
    ├── store/  # 存储层：schema 唯一真源、版本化迁移、基础读写、台账与年度分区保留
    │   ├── audit.test.ts  # 审计 store 单测：一次确认一条 / 三维度查询 / 不可更新不可删除 / 状态机每次推进留一行 / 审计写失败整体回滚
    │   ├── audit.ts  # 审计 store：只追加的 audit_log 表 + 不可改不可删触发器 + 三维度查询 + 台次可读视图
    │   ├── caseStates.test.ts  # 状态 store 单测：非法迁移库一行不动 / 历史写失败整体回滚 / 三维度历史查询 / 查询接口
    │   ├── caseStates.ts  # 台次状态 store：当前状态一行 + 状态历史只追加；判定通过才落库，状态与历史同事务
    │   ├── consultNotes.ts  # 结论台账与待写队列 store（consult_notes / consult_note_queue 两张表）：台账主键 = 回执里的病历号，队列主键 = 幂等键；台账行与队列行均与审计行同事务
    │   ├── db.ts  # SQLite 连接helper：库路径解析（显式参数 > PREOP_DB_PATH > 内存库）与通用 PRAGMA
    │   ├── migrate.ts  # 版本化迁移：启动即跑、幂等，老库按版本号逐步补结构
    │   ├── planIdempotency.test.ts  # 幂等台账查询接口断言（只读路由）
    │   ├── planIdempotency.ts  # 幂等台账查询接口：这一台次有几份方案、投递几次、首次回执
    │   ├── planStates.test.ts  # 方案状态 store 单测：非法迁移库一行不动 / 历史写失败整体回滚 / 三维度历史查询
    │   ├── planStates.ts  # 台次状态 store：当前状态一行 + 状态历史只追加；判定通过才落库，状态与历史同事务
    │   ├── planVersionFlow.test.ts  # 提交一版业务流单测：每版独立状态 / 撤销留审计行 / 重复提交不重复推进
    │   ├── planVersionFlow.ts  # 提交一版的业务流：版本链 + 方案状态机 + 幂等台账同事务推进
    │   ├── planVersions.test.ts  # 版本链接口的单测（只读、405、404 / 400 口径、逐版差异摘要）
    │   ├── planVersions.ts  # 方案版本链查询接口：GET /api/v1/cases/{id}/plans/versions、/versions/{版本号}、/versions/diff（只读，写方法回 405）
    │   ├── repository.ts  # 基础读写：台次快照 upsert、方案版本追加、队列入队、审计追加
    │   ├── retention.test.ts  # 存储演进断言：按年分区、保留期清理与清理日志
    │   ├── retention.ts  # 保留期与年度分区归档：旧年表转存、过期数据清理并留痕
    │   ├── ruleSetRecall.ts  # 判据版本回看：按台次 + 方案版本取出那一版记的判据版本号，再从判据版本登记表还原当时的判据集合快照；查不到如实说查不到
    │   ├── schema.ts  # 全库 schema 唯一真源：表与索引只在这里定义
    │   ├── store.test.ts  # 存储层断言：迁移幂等、基础读写与 schema 单一来源
    │   └── writebackQueue.ts  # 写回队列 store（writeback_queue 表）：主键即幂等键（同键不新建第二份）、退避时刻落库、队列行与审计行同事务
    ├── web/  # HTTP 接口层：路由分发、请求体读取、只读查询面与静态资源
    │   ├── archive.test.ts  # 归档预检接口单测：五种归档失败下服务整体不 5xx，载荷带错误码与徽标
    │   ├── archive.ts  # 归档影像预检接口：降级载荷，不让归档故障长成 5xx
    │   ├── audit.test.ts  # 审计接口的单测（台次可读视图、三维度查询、序列引用解析、只读闸口、400 / 404 口径）
    │   ├── audit.ts  # 审计查询接口：GET /api/v1/cases/{id}/audit（倒序时间线 + 方案版本链）、/api/v1/audit、/api/v1/audit/series-ref（只读，写方法回 405）
    │   ├── exportConsent.ts  # 导出授权接口：POST /api/v1/cases/{id}/export-consents（落一次勾选并写审计）+ GET（查这个台次上勾过几次）
    │   ├── body.ts  # 请求体读取：把请求体读成 JSON，超限与非法体各给错误码
    │   ├── caseBoard.test.ts  # 台次板服务端单测：徽标六态 / 来源标注 / 不可达降级 / 三路接力
    │   ├── caseBoard.ts  # 台次板接口：台次 + 徽标 + 来源标注 + 来源不可达降级（保留上一份快照）
    │   ├── caseState.ts  # 台次状态查询接口：GET /api/v1/cases/{id}/state 与 /state/history（只读）
    │   ├── frame.test.ts  # 视口取帧接口单测：真本地 HTTP 归档替身下取序列清单与像素，401 / rendered 缺失 / 缺参数三条路径各自落地
    │   ├── frame.ts  # 视口取数接口：序列清单（GET /api/v1/archive/series）+ 取一层像素与几何事实（GET /api/v1/archive/frame）
    │   ├── handler.ts  # HTTP 路由：健康检查 / 竖切预览 / 预检 / 台次板 / 视口取帧 / 测量写入 / 方案条目 / 挂片模板 / 跳转 / 台次状态 / 方案状态 / 保存草稿 / 界面静态资源
    │   ├── hanging.test.ts  # 挂片模板接口的单测（三态与降级不 500）
    │   ├── confirmPanel.test.ts  # 确认层接口单测：术者本人 / 非术者 403 / 缺身份标识 400 / 条款拒判 409（一次出站都不发）/ 写回失败态
    │   ├── confirmPanel.ts  # 确认层接口：GET /api/v1/cases/{id}/plans/{v}/confirm（查看确认条件）+ POST（术者本人确认并触发写回）
    │   ├── hanging.ts  # 挂片模板查询接口：匹配三态 + 工具矩阵 + 三步回放
    │   ├── jump.ts  # 测量跳转接口：GET /api/v1/measurements/{id}/jump
    │   ├── measurements.test.ts  # 测量写接口单测：新建 / 重画版本递增且旧版可回查 / 几何不可判定拒判 / 重复标识 409
    │   ├── measurements.ts  # 测量写接口：POST 新建 / PUT 重画（版本链）/ GET 版本回查 / 按台次列表
    │   ├── planEntries.test.ts  # 方案条目列接口单测：三种筛选 / 粒度与 CSV 逐字一致 / 序列级标注 / 修改次数 / 只读 / 405
    │   ├── planEntries.ts  # 方案条目列接口：GET /api/v1/plan-entries（按台次 / 序列 / 工具筛选，筛选口径复用 measurements/filters.ts）
    │   ├── planDraft.test.ts  # 保存草稿接口单测：真落库且状态为「草稿」/ 同内容重投幂等 / 缺工号 400 / 台次不存在 404 / 无测量 400 / 非 POST 405 / 草稿不写回
    │   ├── planDraft.ts  # 保存草稿接口：POST /api/v1/cases/{id}/plans/draft（把本台次当前测量登记成一版草稿方案；草稿不写回排台，同内容重投幂等）
    │   ├── planCardExport.ts  # 方案卡导出页接口：GET /api/v1/cases/{id}/plans/{v}/plan-card（浏览器里看的那一版）与 …/plan-card/file（自带样式的文件导出）；默认脱敏，含明细必留审计
    │   ├── planIdempotency.test.ts  # 幂等台账查询接口断言（只读路由）
    │   ├── planIdempotency.ts  # 幂等台账查询接口：这一台次有几份方案、投递几次、首次回执
    │   ├── planState.test.ts  # 方案状态接口的单测（只读、405、404 / 400 口径）
    │   ├── planState.ts  # 方案状态查询接口：GET /api/v1/cases/{id}/plans/{version}/state 与 /state/history（只读，写方法回 405）
    │   ├── planVersions.test.ts  # 版本链查询接口断言（只读路由、链完整性）
    │   ├── planVersions.ts  # 版本链查询接口：版本列表、当前指针、单版明细与两版差异
    │   ├── static.test.ts  # 界面静态资源单测：路径越界不命中 web/ 之外 / .ts 送出前擦除类型
    │   ├── static.ts  # 界面静态资源送出（.ts 送出前擦除类型）
    │   ├── storage.test.ts  # 存储用量接口断言：用量说得清，路由不改数据
    │   └── storage.ts  # 存储用量查询接口：逐表行数与占用字节、分区表清单与保留策略
    ├── writeback/  # 写回侧：请求装配、受信根鉴权、出站客户端、回执分类、队列与人工重放
    │   ├── auth.ts  # 写回凭据挂载：令牌只发往受信排台根（同源）内的地址，不随 URL 外泄
    │   ├── body.ts  # 写回契约：顶层 7 字段 + 条目 7 字段，幂等键由台次与版本派生（版本取自方案对象）
    │   ├── client.test.ts  # 写回单测：URL / 头 / 体逐字段断言、中文与英文列名写出去逐字段相等、幂等键、凭据、脱敏、失败路径
    │   ├── client.ts  # 写回客户端：POST /api/v1/surgery-plans（Bearer + Idempotency-Key + JSON 体）、超时 / 401 / 403 / 4xx 逐字段驳回 / 409 幂等冲突 / 5xx 与网络中断
    │   ├── consultNote.ts  # 结论回写出站客户端：POST /api/v1/consult-notes（Bearer + 幂等键 + 受信根）+ 回执契约校验
    │   ├── consultNoteFlow.ts  # 结论回写编排：出站 → 回执契约校验 → 落本地台账 / 进待写队列（失败不阻断确认）
    │   ├── errors.ts  # 写回错误码表与降级说明（含「条目去哪了」）
    │   ├── fieldAliases.ts  # 字段别名表：排台侧中文列名与英文列名先归一再序列化；认不出的字段当场拒不静默丢
    │   ├── ingress.ts  # 台次投递唯一收敛入口（台次 / 方案 / 队列三层幂等）
    │   ├── queue.test.ts  # 队列单测：5xx 三次退避后进死信 / 网络中断同口径 / 重投后成功 / 队列状态迁移逐次落审计 / 入队幂等与闸口 / 4xx 直接进死信 / 退避口径可配置
    │   ├── queue.ts  # 写回重投队列：四态队列状态机 + 指数退避（1s/4s/16s，最多 3 次）+ 每次重投带同一把幂等键 + 终态回写方案状态（已挂回 → written_back / 超次 → write_failed）+ 每次迁移落审计
    │   ├── receipts.test.ts  # 回执分类单测：表驱动逐码断言分类与后续动作、4xx 逐字段回报、8 类逐一走真实状态机迁移验「没落库绝不显示已写回」、端到端经真实写回客户端
    │   ├── receipts.ts  # 写回回执分类：8 类（2xx 带回执码 / 2xx 无回执码 / 409 / 4xx / 5xx / 网络中断 / 意料之外 / 未发出）逐类定徽标 + 队列去向 + 方案状态目标；「已挂回」只认真回执
    │   ├── replay.test.ts  # 重放单测：超次进死信条目不丢 / 重放成功挂回台次 / R1·R3·R5·R7 四类复检拒判（不发出请求）/ 重放留痕 / 重放仍失败留在死信
    │   ├── replay.ts  # 写回死信与人工重放：死信视图（按台次可查）+ 重放前条款复检（R1/R3/R5/R7）+ 同一把幂等键重投 + 重放留痕（谁 / 何时 / 原错误码 / 新结果）
    │   └── safety.test.ts  # 写回安全回归四类事故（16 项断言）
    ├── cli.ts  # 命令行入口：slice（竖切）/ bench（耗时基准）/ serve（常驻服务）/ hanging（入路模板解析）/ measure（测量 schema 自检）/ store（测量落库与事件流）/ jump（跳转定位）/ plan-card（方案卡）/ export（测量导出 CSV）/ binding（四级绑定链）/ case-state（台次状态机）/ plan-state（方案状态机）/ plan-version（方案版本链：提交 / 撤销 / 差异）/ idempotency（幂等键与重复提交去重）/ audit（状态迁移审计：谁 / 何时 / 依据哪条序列 / 哪一版）/ writeback（写回院内排台）/ writeback-queue（写回重投队列）/ replay-writeback（死信与人工重放）/ rules（条款硬拒判闸口，只判不发）/ rules-hints（条款提示组 + 红底黄底分流）/ consult-note（术前讨论结论回写：记入病历）/ case-adapter（台次取数归一：别名表 + 两种列名写法逐字段比对 + 缺关键列整批拒收）/ sql-adapter（院内只读视图取数：探列名 + 按排台日取数 + 按库字符集解码）
    └── config.ts  # 运行期配置默认值：写回队列的退避时长与重试上限（唯一真源，可环境变量覆盖，配错退回默认值）
└── scripts/  # 命令行与演练脚本：真实路径演练、取证截图、数据生成与回归报告
    ├── lib/  # 脚本共用件：失败路径夹具、GB18030 编解码与确定性随机数
    │   ├── failureHarness.ts  # 失败路径回归台：27 条用例把现场的坏情况钉成断言（归档 401/403/404/超时、视图连不上、投递件编码错、排台 5xx、写回 4xx/409/网络中断、同键重投、保存草稿六路径、服务不 500、失败不静默改写）
    │   ├── failureHarness.test.ts  # 回归台自身单测：断言机制会拦、替身真扮演它声称的故障、分类对真实响应敏感、回归不是空转
    │   ├── gb18030.ts  # GB18030 双字节反查表：把生僻字翻成真实 GB 系字节（Node 只有解码器）
    │   └── rng.ts  # 确定性随机源（线性同余发生器）：同种子逐字节可复现，不用 Math.random
    ├── archive-live-check.test.ts  # 归档命令端到端演练：真起进程跑真命令，四样产物落盘 + 逐行对上 + 默认脱敏 + 事后复核；缺台次号与非法版本号两条反向断言
    ├── archive-render-check.test.ts  # 归档方案卡真浏览器渲染核对：相对样式加载上了 / 中文系统字体栈生效 / 字号取自令牌层 / 默认脱敏查不到姓名与住院号 / A4 打印通道走通
    ├── capture-archive.mjs  # 归档方案卡截图采集：真归档 + 真浏览器渲染，逐项核对后再截图；另真打一份 A4 打印 PDF
    ├── cache-report.ts  # 缓存命中率报告：命中率与省下的出站请求数，落 reports/cache-hit-rate.json
    ├── bench-baseline.ts  # 人工基线采集包校验与汇总：口径 / 台次样本 / 采集者记录行逐项校验（来源不明或缺采集时间的数字当场拒），采够了才给均值，落 reports/baseline-summary.json
    ├── bench-baseline.test.ts  # 基线守门用例：现状自洽 + 六条反向验证（校验器不是摆设）+ 采集完成后自动汇总 + 产品侧基准真跑一遍 + 对拍两种分支
    ├── bench-compare.ts  # 人工基线 × 本产品同口径对拍：口径分栏、估算与实测分栏、人工侧未达统计量时不给倍数，落 reports/benchmark.md 与 docs/benchmark.md
    ├── bench-e2e.ts  # 产品侧端到端基准：5 例台次真跑「检索→排版→测量→确认→写回」五段分段计时（检索与写回走真实 HTTP），落 reports/benchmark.json
    ├── capture-ui-states.mjs  # 界面三态实测截图：加载态（断言有可复制请求串）/ 错态（断言三段齐全）/ 保存草稿反馈（断言徽标切换），对不上直接报错不截图
    ├── capture-screenshots.mjs  # 真实运行截图采集：起服务后按 1440 / 1024 / 768 / 390 四档宽度截主屏与七态页
    ├── capture-plan-entries.mjs  # 方案条目列截图采集：真起服务 + 真浏览器渲染，行数与接口对不上就不截图；另截三档宽度与按工具筛选态
    ├── capture-confirm-panel.mjs  # 确认层截图采集：真起服务 + 真浏览器渲染，逐态核对入口该出现时出现、该置灰时置灰、该不出现时不出现，对不上就不截图
    ├── capture-plan-card-export.mjs  # 方案卡导出页截图采集：真起服务 + 真浏览器渲染，默认脱敏那一版必须查不到姓名与住院号、勾选含明细那一版必须查得到、缺签字位时必须有 R6 提示，对不上就不截图；另真打一份 A4 打印 PDF
    ├── capture-release-evidence.mjs  # 发布取证截图采集：主屏满数据 / 空态 / 错态（归档真回 401）/ 加载态（归档真挂住）/ 四档宽度 / 方案卡 / CSV 共 10 张，每张先断言后截图，对不上直接报错不截图
    ├── capture-viewport.mjs  # 视口量测截图采集：真浏览器里在画布上点两下量一条长度，确认落库后才截图
    ├── check-gold-fixtures.mjs  # 金标准夹具检查器：例数、负样本占比、字段齐全、判定词表合法、依据原文逐字命中
    ├── confirm-panel-live-check.ts  # 确认层端到端真实路径演练：本地排台替身 + 环境变量凭据；术者本人确认出站 1 次，非术者 / 缺身份标识 / 条款拒判一律 0 次
    ├── seed-confirm-demo.ts  # 确认层演示数据播种：真测量记录 + 两版方案（第 1 版含待补条目 / 第 2 版只含已绑定条目），状态机照常推进到「待确认」
    ├── check-tokens.mjs  # 令牌纪律检查器：令牌文件之外不得出现裸色值与裸字号，违规退出码非 0
    ├── conformance.ts  # 回归一：三路取数逐字段比对 + 与手写标准答案对拍
    ├── dev-archive-stub.mjs  # 本机演示用归档替身（dev only）：按 WADO-RS 路径供合成影像，不是产品的对接面
    ├── consult-note-live-check.test.ts  # 结论回写端到端单测：真实本地 HTTP 院内接口替身，五组（成功落台账 / 回执缺凭据进队列 / 500 进队列 / 409 幂等不产生第二条 / 受信根外不发请求）
    ├── eval-gold.ts  # 判定内核 × 金标准对拍脚本：落三个数 + 混淆矩阵 + 误判清单（门槛不达标退出码 1）；--set stress 只跑鲁棒性不判分；--attribute 追加误判归因报告
    ├── file-adapter-live-check.test.ts  # 文件投递端到端单测：正常读入（含合并单元格 / 隐藏行 / 脏行 / 重复投递）/ GB18030 / UTF-16LE / 缺关键列 / 当天没有投递文件五条路径断言
    ├── file-adapter-live-check.ts  # 文件投递端到端演练：造真的投递目录与真 xlsx 文件，目录只经环境变量传入，真跑一次 file-adapter 命令行
    ├── gen-conformance-fixtures.ts  # 生成 conformance 的真 xlsx 投递载体（另两份载体是手写的）
    ├── gen-dataset.test.ts  # 生成器自检：逐字节一致 / 断网守卫 / 脏点齐备 / 不承载真值 / 拒绝写金标准目录
    ├── gen-dataset.ts  # 规模压测集生成器：归档实例元数据（两种 JSON 形状）+ 测量记录，网络全程被拦
    ├── gen-sample-delivery.ts  # 样例投递文件生成器：把带现场毛病的真 xlsx 落到 tests/samples/delivery/，供 README 快速开始一条命令读出来
    ├── gen-stress.ts  # 脏数据压力集生成器：600 条脏行变体，真值不落盘
    ├── idempotency-race-worker.ts  # 并发幂等演练的子进程工作脚本（占键 → 写内容 → 落首次结果），供两个进程真并发提交同一键
    ├── perf-dicomweb.ts  # 归档元数据解析压测：500 条实例元数据的耗时与内存，落 reports/perf-dicomweb.json
    ├── perf-scale.test.ts  # 压测器自检：门槛比对不空转 / 脏记录修复确定性 / 修复不改几何 / 门槛与 spec 一致
    ├── perf-scale.ts  # 真实规模压测：写入 / 筛选 / 序列化的耗时与内存，逐项比对门槛（不达标退出码 1）
    ├── report-dicomweb-failures.ts  # 由降级表生成失败路径对照表（reports/dicomweb-failures.md）
    ├── report-geometry-cases.ts  # 几何边界用例报告：用例数 / 通过 / 失败，落 reports/geometry-cases.json
    ├── report-storage-capacity.ts  # 存储容量测算：按实测行数推一年攒多少、留多久
    ├── report-writeback-safety.ts  # 写回安全回归报告：四类事故逐条断言与实测结果，落 reports/writeback-safety.md
    ├── regression-report.ts  # 回归总表：三套回归一起跑并落人读结论 reports/regression.md（通过情况 + 三个判定指标 + 失败路径覆盖清单）
    ├── test-failures.ts  # 回归三 · 失败路径回归入口：跑失败路径回归台，落 reports/failure-regression.json（任一条不站住退出码 1）
    ├── test-gold.ts  # 回归二 · 金标准回归闸门：跑产品真实判定入口全量评估 tests/gold/，把 precision / recall / 拒判率三个数写进 reports/gold-matrix.json，并与 spec.md §7 门槛比对、核对压力集隔离
    ├── rest-adapter-live-check.test.ts  # 排台接口端到端演练的断言（真 HTTP）
    ├── rest-adapter-live-check.ts  # 排台接口端到端演练：起真 HTTP 服务，按厂商形状应答并核对请求
    ├── rules-gate-live-check.test.ts  # 闸口端到端单测：放行与拒判两条路径各断言一次（含依据指针打印与令牌不出现在输出与报告里）
    ├── rules-gate-live-check.ts  # 条款闸口端到端演练：起本地排台替身（真实 HTTP），真跑写回命令行，验「合规放行收到 1 次请求 / 不合规拒判收到 0 次请求」
    ├── sql-adapter-live-check.test.ts  # 只读视图端到端单测：正常读入 / 权限不足 / 关键列改名 / 编码非 UTF-8 四条路径断言 + 口令不出现在输出与报告里
    ├── sql-adapter-live-check.ts  # 只读视图端到端演练：起本地院内 HIS 视图替身（真实 MySQL 协议）+ 环境变量凭据，真跑一次 sql-adapter 命令行
    ├── verify-gold.mjs  # 金标准复核检查器：条数与负样本占比、manifest 逐项比对、复核表与夹具同步、压力集真值扫描
    ├── writeback-live-check.test.ts  # 写回端到端单测：请求逐字段断言 + 中文与英文列名两次写回请求体逐字段相等
    ├── writeback-live-check.ts  # 写回端到端演练：起本地排台替身（真实 HTTP）+ 环境变量凭据，真跑一次写回命令行并核对排台侧收到的请求
    ├── writeback-queue-live-check.test.ts  # 队列端到端单测：两次请求带同一把幂等键且请求体逐字相同、终态与方案状态断言、令牌不出现在输出与报告里
    ├── writeback-queue-live-check.ts  # 队列端到端演练：本地排台替身先回 503 再回 201，真跑两轮队列命令行，验「退避 → 重投 → 挂回台次」
    ├── writeback-race-worker.ts  # 写回并发竞态演练的子进程：两进程同时写同一把幂等键
    ├── writeback-replay-live-check.test.ts  # 死信与重放端到端单测：5 次请求带同一把幂等键且请求体逐字相同、死信视图字段齐全、复检四条逐条给结论、令牌不出现在输出与报告里
    ├── writeback-replay-live-check.ts  # 死信与人工重放端到端演练：本地排台替身前 4 次回 503、第 5 次回 201，真跑队列命令行与重放命令行，验「退避用尽 → 进死信 → 人工重放 → 挂回台次」
    ├── writeback-safety-live-check.test.ts  # 写回安全端到端单测：四类事故逐条断言 + 凭据不出现在输出与报告里
    └── writeback-safety-live-check.ts  # 写回安全端到端演练：四类事故各跑一遍真实链路
└── tests/  # 测试数据层：金标准、压力集、样例与对照基准（与源码分离）
    ├── conformance/  # 三路取数对照夹具：同一批台次事实的三种载体 + 手写标准答案
    │   ├── README.md  # 夹具说明：三种载体的对应关系与比对口径
    │   ├── case-facts.json  # 手写标准答案：独立基准，三路一起错也能被判出来
    │   ├── case-sample.api.json  # 排台接口载体样例（JSON）
    │   ├── case-sample.sql.json  # 只读视图载体样例（JSON）
    │   ├── conformance.test.ts  # 一致性断言：三路逐字段相等、失败码两两可区分
    │   └── 排台_2026-11-25_东院区.xlsx  # 文件投递载体样例（真 xlsx，含合并单元格）
    ├── gold/  # 金标准夹具：逐条手写的人工标注，判定内核据此对拍（负样本 ≥50%）
    │   ├── README.md  # 金标准标注规范：字段释义、判定口径、负样本定义、标注人角色与争议裁定流程
    │   ├── cases-negative.jsonl  # 金标准负例（人工标注，参与通过判定）
    │   ├── cases-positive.jsonl  # 金标准正例（人工标注，参与通过判定）
    │   ├── manifest.json  # 金标准清单：例数、正负例与占比、判定分布、来源分布、标注角色、复核状态
    │   └── review-log.md  # 金标准逐条复核签署表与口径分歧裁定记录
    ├── bench/  # 人工基线采集包：口径与台次样本，供同口径对拍
    │   ├── baseline.json  # 人工基线采集包：口径（五步计时起止点 + 三类出错口径）、5 例台次样本、3 名采集者记录行（未采集 = 留空）、立项估算与覆盖度限制
    │   └── case-set.json  # 基准台次样本集：5 例匿名化骨科台次（股骨颈 ×2 / 腰椎 / 胫骨平台 / 肩），含归档序列与测量点，人工侧与产品侧跑同一批
    ├── samples/  # 样例：带脏数据的台次与归档样例、方案样例与投递样例
    │   ├── delivery/  # 排台每日导出样例（xlsx 投递形态）
    │   │   └── 排台_2026-11-25_东院区.xlsx  # 样例投递文件：排台系统每日导出的那个 xlsx（带合并单元格 / 隐藏行 / 脏行 / 重复投递）
    │   ├── case-rows-cn.json  # 台次样例（中文列名写法）：含缺手术部位、排台时间不可解析两行脏数据
    │   ├── case-rows-en.json  # 同一批台次事实的英文列名写法：用于验证两种写法归一后逐字段相等
    │   ├── case-rows-missing-critical.json  # 缺关键列的台次源（台次号与排台时间两列不在）：验证整批拒收
    │   ├── case-sample.json  # 台次样例：脏行（非法状态值、缺层号、厘米与毫米混用）
    │   ├── dicom-series-sample.json  # 归档样例：两种 JSON 形状并存、缺 UID 的不可调起序列
    │   ├── plan-sample-cn.json  # 同一份方案的排台侧中文列名写法（字段别名表覆盖）
    │   └── plan-sample.json  # 待写回方案样例（英文列名）
    ├── snapshots/  # 界面 golden 快照：徽标与来源标注逐字比对，防止悄悄改文案
    │   ├── case-board.snapshot.txt  # 台次板快照基准：六态徽标与来源标注的逐字文本
    │   └── plan-entries.snapshot.txt  # 方案条目列渲染快照（golden）：列头、粒度徽标、序列引用写法逐字比对
    ├── stress/  # 压力集：生成器造数，只跑性能与鲁棒性，不参与判定
    │   ├── dicom/  # 合成归档实例元数据（两种 JSON 形状并存）
    │   │   ├── dataset-manifest.json  # 规模集清单：条数与数据集指纹
    │   │   ├── instances.jsonl  # 规模集：归档实例元数据 2000 条（两种 JSON 形状并存）
    │   │   └── series.jsonl  # 规模集：序列清单 80 条（含内嵌实例清单）
    │   ├── dirty/  # 脏记录集：十种脏点变体，用于失败路径
    │   │   ├── dirty-records.jsonl  # 脏数据压力集：600 条脏行变体，真值不落盘
    │   │   └── stress-manifest.json  # 脏数据压力集清单：条数与脏点分布
    │   ├── measurements/  # 合成测量记录（含缺层号 / 单位冲突 / 越界坐标等脏点）
    │   │   ├── dataset-manifest.json  # 测量规模集清单：条数与数据集指纹
    │   │   └── measurements.jsonl  # 规模集：测量记录 5000 条（含缺层号 / 单位冲突 / 越界坐标 / 重复 ID）
    │   └── README.md  # 压力集说明：只跑性能与鲁棒性，结论不得写入 precision / recall
    └── rules-basis.test.ts  # 依据自检：每条规则的依据指针能在 domain/corpus/records/ 下定位到文件，原文摘录逐字命中；R9 如实标经验推断
└── docs/  # 开发文档：视觉目标卡、实测截图、部署手册与存储说明
    ├── concepts/  # 视觉目标：结构化视觉目标卡（本环境无图像生成能力，不放概念图）
    │   └── visual-target.md  # 结构化视觉目标卡（起始态 / 首个可用瞬间 / 成形态）
    ├── screenshots/  # 实测证据：真实运行截图（主屏 / 四态 / 四档宽度 / 导出产物）
    │   ├── 00-case-board-main-1024.png  # 骨架期主屏截图（1024px）
    │   ├── 00-case-board-main-1440.png  # 骨架期主屏截图（1440px）
    │   ├── 00-case-board-main-390.png  # 骨架期主屏截图（390px）
    │   ├── 00-case-board-main-768.png  # 骨架期主屏截图（768px）
    │   ├── 00-case-board-states.png  # 骨架期七态样例页截图
    │   ├── 47-plan-entries-1024.png  # 主屏三栏（1024px）：条目列落到下一行，不横向溢出
    │   ├── 47-plan-entries-1440.png  # 主屏三栏（1440px）：台次板 / 视口 / 方案条目列
    │   ├── 47-plan-entries-768.png  # 主屏单栏（768px）
    │   ├── 47-plan-entries-column.png  # 方案条目列：四列密排，序列级条目单独标注
    │   ├── 47-plan-entries-filtered.png  # 方案条目列（按工具筛选后）
    │   └── 47-plan-entries-jump.png  # 点条目行：跳不动时列下方写清原因与建议动作
    │   ├── 50-ui-error.png  # 错态三段：错误码 + 降级说明 + 已发生的动作 + 下一步
    │   ├── 50-ui-loading.png  # 加载态：视口区骨架屏 + 「正在检索归档序列…」+ 一行可复制的请求串
    │   ├── 50-ui-save-draft.png  # 操作反馈：保存草稿后提示条出现，草稿徽标从「未保存」切到「草稿 vN」
    │   ├── 55-archive-plan-card.png  # 归档方案卡：真归档 + 真浏览器渲染，抬头与条目表带证据粒度与序列·层引用，三方签字位在页脚
    │   └── 55-archive-plan-card.pdf  # 同一页用浏览器 A4 打印通道真打的 PDF（打印口径的证据）
    ├── audit.md  # 审计链与导出白名单调阅手册：四问对应哪些字段、动作类别、怎么查（界面 / 接口 / 命令行）、导出白名单与三条硬纪律
    ├── bench-collection.md  # 人工基线采集规程（给科室）：采集对象与条件、计时口径、三类出错口径、填写示范与四条硬规矩、采完怎么跑
    ├── benchmark.md  # 人工基线 × 本产品同口径对拍（由 npm run bench:compare 生成）：口径、两组数字、每台省多少分钟、与立项估算的差距
    ├── DESIGN.md  # 设计规范：色板与语义色对照、字号阶梯、控件四态与焦点轮廓、动效降级、令牌名与用途对照
    ├── data-contract.md  # 台次取数数据契约：字段来源列候选、类型、必填性、时间归一、失败契约与 conformance 口径
    ├── deploy.md  # 部署说明：部署位置与前提 / 三种部署方式（systemd·PM2·Docker Compose）/ 环境变量清单与来源 / 首次部署流程 / 备份与升级 / 排障手册
    ├── examples.md  # 输出样例与核对方法：各产物怎么打开、Excel 不乱码怎么核对、归档包三段脱敏样例
    └── storage.md  # 存储结构、容量与保留策略说明
└── web/  # 浏览器界面：主屏三栏 + 七态样例页 + 令牌层与样式
    ├── src/  # 界面逻辑与视图模型（原生 DOM，无第三方框架）
    │   ├── styles/  # 样式层：设计令牌入口与各面样式（只用 var(--…) 取值）
    │   │   ├── app.css  # 主屏样式：一切取值走 tokens.css 的令牌，不写裸色值与裸字号
    │   │   ├── plan-card-export.css  # 方案卡导出页样式：浅色纸面 + @media print（A4 版心、去工具条、条目行不跨页断开、表头每页重复）
    │   │   └── tokens.css  # 设计令牌唯一入口：主色、语义四色、8px 栅格、字号阶梯、圆角、阴影、四档动效时长
    │   ├── app.ts  # 主屏逻辑：台次板接真实数据（GET /api/v1/cases），点台次联动视口区、方案条目列与确认层；顶栏页签切换「量测台次 / 审计调阅」
    │   ├── audit-tab.test.ts  # 审计调阅页签测试：倒序不重排 / 版本链五列 / 四问可答 / 加载·空·错三态
    │   ├── audit-tab.ts  # 审计调阅页签：视图模型 / 渲染 / 装配（倒序审计时间线 + 方案版本链，两张表一屏看完）
    │   ├── confirm-panel.test.ts  # 确认层测试：三种确认入口口径 + 红黄分列 + 写回三态 + 渲染快照逐字比对
    │   ├── confirm-panel.ts  # 确认层：视图模型 / 渲染 / 装配（身份行、红底拒判卡、黄底提示卡、确认按钮与写回重试入口）
    │   ├── case-board.test.ts  # 台次板快照测试：徽标六态与来源标注逐字比对（golden 快照）
    │   ├── case-board.ts  # 台次板视图模型与渲染：徽标与来源标注原样渲染服务端判定结果
    │   ├── dom.ts  # 极小 DOM 构建助手：建元素、挂属性、挂子节点
    │   ├── icons.ts  # 图标集：内联 SVG（Lucide 风格），emoji 不得作图标
    │   ├── plan-entries.test.ts  # 方案条目列测试：渲染快照逐字比对 + 三种筛选 + 序列级标注 + 四种跳转结论
    │   ├── plan-entries.ts  # 方案条目列：视图模型 / 渲染 / 装配（三个筛选下拉、序列 UID 复制、点行定位跳转）
    │   ├── plan-card-export.ts  # 导出页交互：打印 / 存 PDF、序列 UID 点击复制、显式勾选含明细（回服务端重取，离线快照里置灰）
    │   ├── realtime.ts  # 浏览器端实时客户端：接 SSE、自动重连、重连后补拉快照
    │   ├── state-dom.ts  # 状态区块的 DOM 渲染：加载态（骨架 + 一句说明 + 一行可复制请求串）/ 空态（标题 + 说明 + 下一步动作）/ 错态三段
    │   ├── ui-states.test.ts  # 状态词表测试：四类空态齐全且各有说法 / 错态三段齐全 / 影响范围决定说法 / 加载文案说明在做什么
    │   ├── ui-states.ts  # 界面状态词表（唯一真源）：四类空态、各上下文加载文案、错态三段、影响范围对应的「已发生的动作」
    │   ├── states-page.ts  # 七态样例页逻辑：台次板行 / 方案条目列行 / 按钮三组各七态
    │   ├── vdom.ts  # 极小虚拟节点层：同一棵树既挂进 DOM 也进快照测试
    │   ├── viewport-model.ts  # 视口纯模型：影像像素 ↔ 画布坐标变换（缩放平移往返一致）+ 三种工具状态机 + 像素→毫米读数换算
    │   ├── viewport-render.ts  # 视口绘制：对最小 2D 上下文接口编程，同一份代码既能在浏览器跑也能在 Node 里用记录桩测
    │   ├── viewport.test.ts  # 视口测试：三种工具各一条交互用例 + 缩放平移对齐用例 + 读数与服务端几何算子逐值相等
    │   ├── viewport.ts  # 视口区装配：取序列与像素、工具条、缩放平移、层号角标（常驻、可复制）、实时读数、落库与重画
    │   └── viewport-placeholder.ts  # 视口占位：影像未接入时的灰度骨架与加载态
    ├── index.html  # 主屏骨架页：左侧台次板 / 中间视口区 / 右侧方案条目列 / 底部确认层
    └── states.html  # 七态样例页：默认 / 悬停 / 按下 / 焦点可见 / 禁用 / 加载 / 空与错
```

---

## License

MIT

---

## 关注我们

欢迎扫码关注公众号，获取项目更新与交流加群：

![关注我们](qrcode.jpg)