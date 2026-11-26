# 部署说明（排台室 / 信息科内网 PC）

面向接手的**信息科同事**：从零把这套东西装到一台院内机器上，并保证它常驻、看得见、出问题能查。

- 产品形态：**常驻 Node 服务 + 浏览器工作台**（术者在浏览器里量测、确认、挂回台次）。
- 命令行的定位：**运维与排障通道**，不承担日常业务操作（量测、确认、挂回台次都在浏览器里做）。
- 数据落地：**单个 SQLite 库文件**（测量记录、台次状态、方案版本链、待写队列、审计台账、事件流）。

---

## 1. 部署位置与前提

| 项 | 要求 |
|---|---|
| 机器 | 院内内网 PC 或排台室工位机，Windows / Linux 均可；**不能关机的常驻机器**（关机期间新台次不会进方案） |
| 运行时 | **Node ≥ 22.6**（本产品用 Node 内置的 `node:sqlite` 存库，不装任何第三方运行时依赖；Node 18 没有 `node:sqlite`，起不来） |
| 内存 | 常驻约 120–200 MB；浏览器标签页另计 |
| 磁盘 | 数据目录建议留 5 GB 以上（库文件 + 导出产物；审计与事件按年分表，逐年清理） |
| 网络 | 能访问归档 DICOMweb、排台接口、病历/术前讨论接口；**不对外网开放** |
| 浏览器 | 院内常用的 Chrome / Edge 均可；界面是本机 Web 工作台 |

> **为什么是 Node 22 而不是 Node 18**：库里用的是 Node 自带的 `node:sqlite`（少一个要编译的原生依赖，院内离线环境最省事）。该模块自 Node 22.5 起提供，所以镜像基线与 `package.json` 的 `engines` 都是 `>=22.6`。用 Node 18 部署会在打开库时直接报错。

---

## 2. 三种部署方式

### 2.1 systemd（Linux，推荐）

```bash
# 1) 放代码（假设装在 /opt/preop-imaging-plan）
sudo mkdir -p /opt/preop-imaging-plan && sudo chown -R preop:preop /opt/preop-imaging-plan
sudo -u preop cp -r <解压目录>/. /opt/preop-imaging-plan/

# 2) 放环境变量（凭据只在这份文件里，权限 600）
sudo install -o preop -g preop -m 600 /dev/null /etc/preop-imaging-plan.env
sudo -u preop vi /etc/preop-imaging-plan.env      # 照 .env.example 填

# 3) 装服务单元
sudo cp deploy/preop-imaging-plan.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now preop-imaging-plan
systemctl status preop-imaging-plan
```

服务单元 `deploy/preop-imaging-plan.service` 的要点：非 root 用户 `preop` 运行、`EnvironmentFile` 读凭据、失败自动重启、日志进 journald。

### 2.2 PM2（Windows 或已用 PM2 的机器）

```bash
npm install -g pm2
setx PREOP_DB_PATH "D:\preop-data\preop-imaging-plan.db"
pm2 start server/src/cli.ts --name preop-imaging-plan --interpreter node -- serve
pm2 save
pm2 startup          # 按提示执行一次开机自启
pm2 logs preop-imaging-plan
```

### 2.3 Docker Compose

```bash
cp .env.example .env && vi .env          # 填归档与排台的地址与令牌
docker compose up -d --build
docker compose ps                           # 看 healthcheck 是否 healthy
docker compose exec preop-imaging-plan node server/src/cli.ts doctor
```

- 容器内 `PREOP_HOST=0.0.0.0`（否则 docker-proxy 连不上），宿主机侧端口发布绑在 `127.0.0.1`：**外网访问不到**。
- 库文件在卷 `preop-data`；导出产物与报告挂到宿主机的 `./out` 与 `./reports`。
- 镜像里**没有任何凭据**，全部由 `.env` 注入（`.env` 已被 `.gitignore` 排除）。
- 容器以非 root 用户（uid 10001）运行，`cap_drop: ALL`、`no-new-privileges`。

---

## 3. 环境变量清单与来源

| 变量 | 必需 | 来源 | 缺了会怎样 |
|---|---|---|---|
| `DICOMWEB_BASE_URL` | 是 | 归档（PACS）信息科给的 DICOMweb 根地址 | 点开台次看不到影像 |
| `DICOMWEB_TOKEN` | 是 | 归档信息科发的只读 Bearer 令牌 | 同上 |
| `OR_SCHEDULING_BASE_URL` | 是 | 排台系统厂商给的接口根地址 | 取不到台次、挂不回方案 |
| `OR_SCHEDULING_TOKEN` | 是 | 排台系统只读 + 写方案所需的 Bearer 令牌 | 同上 |
| `DICOMWEB_TRUSTED_ROOT` | 否 | 默认取 `DICOMWEB_BASE_URL` 的 origin | —— |
| `OR_SCHEDULING_TRUSTED_ROOT` | 否 | 默认取 `OR_SCHEDULING_BASE_URL` 的 origin | —— |
| `DICOMWEB_PATIENT_ID_MAP` | 否 | 住院号 → 归档 PatientID 对照表（JSON） | 回退到前缀/直连策略 |
| `DICOMWEB_PATIENT_ID_PREFIX` | 否 | 归档 PatientID 统一前缀 | 回退到直连住院号 |
| `CONSULT_NOTES_BASE_URL` / `CONSULT_NOTES_TOKEN` | 否 | 病历 / 术前讨论接口 | 术前讨论结论回写病历（R2）不生效，界面给提示 |
| `HIS_DB_HOST` / `HIS_DB_USER` / `HIS_DB_PASSWORD` 等 | 否 | HIS / 手麻只读视图 `v_or_case` | 台次取数少一种形态（其余形态仍可用） |
| `SCHEDULING_FILE_DIR` | 否 | 排台每日导出 xlsx 的共享目录 | 同上 |
| `PREOP_DB_PATH` | 否 | 库文件路径，默认 `data/preop-imaging-plan.db` | —— |
| `PREOP_HOST` | 否 | 监听地址，默认 `127.0.0.1`（容器内为 `0.0.0.0`） | —— |
| `PORT` | 否 | 监听端口，默认 `8787` | —— |
| `PREOP_INBOUND_MODE` | 否 | `callback`（默认，排台回调）或 `poll`（本服务轮询） | 配错值启动时会退回 `callback` 并在日志里说明 |
| `WRITEBACK_RETRY_BASE_MS` / `WRITEBACK_RETRY_FACTOR` / `WRITEBACK_MAX_RETRIES` / `WRITEBACK_STUCK_AFTER_MS` | 否 | 写回重投退避口径，默认 1000 / 4 / 3 / 60000 | —— |

完整清单与逐条说明见 `.env.example`（只有变量名与说明，**没有值**）。

> **凭据纪律**：令牌只出现在服务进程的环境变量里；不写进代码、不写进库、不进日志、不进报告。`npm run doctor` 的报告也只写「已配置 / 未配置」。

---

## 4. 首次部署流程

```bash
cd /opt/preop-imaging-plan

# ① 建库并迁移（幂等；服务启动时也会自己跑一次）
npm run migrate

# ② 自检：环境变量 / 归档与排台连通性 / 库结构 / 队列积压
npm run doctor                 # 有阻断项时退出码为 1，先按「怎么办」处理

# ③ 起服务
npm start                      # 或 systemctl start / pm2 start / docker compose up -d

# ④ 核对健康检查
curl -s http://127.0.0.1:8787/healthz
```

`/healthz` 恒回 **200**（进程活着就是活着），载荷里给出四段事实：

| 字段 | 含义 | 怎么看 |
|---|---|---|
| `database.writable` | 库能不能写 | `false` → 测量、台次状态、审计都写不进去，先修权限 |
| `database.pending_migrations` | 还差几版迁移 | `>0` → 服务启动时会自动补；补不上看 `database.error` |
| `queue.backlog` / `queue.dead` | 待投递 / 死信条数 | `dead > 0` → 跑 `npm run replay-writeback --list` 人工重放 |
| `last_pull.at` | 最近一次**成功**取数时刻 | 为 `null` 说明还没取过台次（刚启动或来源不可达） |

下游（归档 / 排台）故障时这个端点仍是 200 —— **别用它判断归档是否正常**，用 `npm run doctor`。

---

## 5. 备份与升级

### 备份

```bash
# 库文件热备（WAL 模式下用 .backup，不会拷到半个事务）
sqlite3 "$PREOP_DB_PATH" ".backup '/backup/preop-$(date +%F).db'"

# 导出产物（方案卡 / CSV）与自检报告一并归档
tar czf /backup/preop-exports-$(date +%F).tar.gz out/ reports/
```

- 备份频率建议：**每天一次**，保留 30 天；审计与内审调阅要看得到「谁、何时、依据哪条序列、哪一版」。
- 审计台账与事件流按年分表（`audit_YYYY` / `events_YYYY`），清理由 `npm run retention -- --retain-years N` 执行，**先备份再清**。

### 升级

```bash
# ① 备份（见上）
# ② 停服务
sudo systemctl stop preop-imaging-plan        # 或 pm2 stop / docker compose down
# ③ 换代码（保留 data/ 与 .env）
sudo -u preop cp -r <新版本>/. /opt/preop-imaging-plan/
# ④ 迁移（幂等：新版本会补新表新索引）
cd /opt/preop-imaging-plan && sudo -u preop npm run migrate
# ⑤ 自检 + 起服务
sudo -u preop npm run doctor
sudo systemctl start preop-imaging-plan
```

迁移是**版本化 + 幂等**的：同一版重复跑不会重复建表；改了旧版迁移的 SQL 会被识别为「漂移」，此时应补一版新迁移而不是改旧的。

---

## 6. 排障手册

| doctor 结论 | 意思 | 怎么办 |
|---|---|---|
| `缺 N 个必需环境变量` | 服务起不来或功能缺失 | 按报告里的「怎么办」逐条补；令牌只写进环境变量文件 |
| `台次取数可用形态 0 种` | 台次板取不到台次 | 配排台接口；排台没开放接口就改用文件投递形态 |
| `归档不可用：对方认得这个地址，但拒绝了当前凭据（401）` | 令牌过期或没配 | 找归档信息科重发只读令牌，更新环境变量后重启 |
| `归档不可用：地址路径不对（404）` | 根地址填错或厂商路径不同 | 核对 DICOMweb 根地址（常见带 `/dicom-web` 后缀） |
| `归档不可用：连不上对方` | 网络 / 防火墙 / 服务未起 | 先在浏览器打开归档地址；再找归档信息科 |
| `库结构不全：缺 N 张表` | 代码与库版本不匹配 | `npm run migrate`；仍报缺表则回退版本或补迁移 |
| `库文件只读，写不进去` | 权限或属主不对 | `chown` 到运行服务的账号（systemd 下是 `preop`） |
| `有 N 条死信` | 写回重试用尽仍没成功 | `npm run replay-writeback --list` 看明细；重放仍带同一把幂等键，**不会产生第二份方案** |
| `队列里有 N 条待投递` | 写回没推出去 | 看「排台系统连通性」是否正常；必要时人工重放 |
| `端口 8787 已被占用` | 可能本服务在跑，也可能是别的程序 | 浏览器打开界面核对；否则改 `PORT` |

排障时的常用命令：

```bash
npm run doctor                     # 一次看全部
npm run replay-writeback --list    # 死信与待投递明细
npm run storage-usage              # 库有多大、哪些表在长
npm run retention -- --retain-years 3   # 按年归档清理（先备份）
journalctl -u preop-imaging-plan -n 200 --no-pager   # systemd 日志
```

---

## 7. 安全边界

- 进程**只监听内网地址**（默认 `127.0.0.1`；容器内 `0.0.0.0` 但宿主机发布绑 `127.0.0.1`）；跨机访问需由信息科显式放开并配防火墙。
- 容器与 systemd 均以**非 root** 运行；容器 `cap_drop: ALL` + `no-new-privileges`。
- 归档与排台的令牌**只从环境变量读**：不入库、不进日志、不进 `doctor` 报告、不进镜像。
- 导出产物默认脱敏：方案卡与 CSV 不带术者姓名与住院号；确需带明细时要显式勾选，**勾选动作本身写审计**（R7）。
- 本产品**只读**归档影像、**只写**排台系统方案，**不改病历**（术前讨论结论回写是院内病历接口自己的权限与审计口径）。
