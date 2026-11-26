# 存储结构、容量与保留策略

> 这份文档回答三件事：**库里有哪些表、各表干什么、一年攒多少、留多久、谁来删**。
> 数字来自 `npm run report:storage-capacity` 的实测产物（`reports/storage-capacity.json`），
> 不是拍脑袋估的。

## 1. 为什么事件与审计要按年分区

台次量小——一台手术一行快照，一年也就几千行。真正会长的是**事件流**与**审计流水**：

- 每台手术会走一遍完整的术前流程（排台快照 → 台次状态推进 → 方案状态推进 → 术者确认 →
  写回尝试与回执 → 队列状态 → 两次导出 → 术前讨论结论 → 测量批次落库），
  这些每一步都要留痕；
- 审计行是**只追加**的（表上挂了触发器，裸 SQL 的 `UPDATE` / `DELETE` 都会被挡下），
  一年只增不减。

按年分区表（`events_2026` / `audit_2026`）解决三件事：

| 诉求 | 按年分区怎么解决 |
|------|------------------|
| 内审要「2026 年的审计」 | 拷走 `audit_2026` 一张表即可，不用导出整库 |
| 库文件不能无限长 | 保留期外的**整表**删除，不做行级清理（行级删审计会踩不可删纪律） |
| 删除动作要能回答 | 逐表写进 `archive_cleanup_log`：哪张表、哪年、几行、为什么 |

## 2. 表清单与字段用途

### 2.1 实时表（查询面）

| 表 | 用途 | 关键字段 | 归属 |
|----|------|----------|------|
| `cases` | 台次快照：排台那边此刻长什么样 | `case_id`（主键）、`encounter_no`、`scheduled_at`、`status`（排台原样词表） | `store/repository.ts` |
| `plans` | 方案主表，一版一行 | `idempotency_key`（主键）、唯一键 `(case_id, plan_version)` | `store/planIdempotency.ts` |
| `plan_versions` / `plan_entries` / `plan_version_pointer` | 版本链、方案条目、当前版本指针 | 条目带 `series_instance_uid` / `frame_number` / `granularity` | `store/planVersions.ts` |
| `writeback_queue` | 待写队列（重试与死信） | 唯一键 `idempotency_key`、`queue_state`、`attempt_count` | `store/writebackQueue.ts` |
| `audit_log` | 审计流水（只追加） | `audit_id`、`action` / `event`、`actor`、`created_at` | `store/audit.ts` |
| `events` | 事件流（实时推送的数据源） | `event_id`（单调递增）、`event_type`、`payload_json`、`occurred_at` | `store/repository.ts` |
| `measurements` / `measurement_revisions` / `measurement_events` | 测量记录、版本快照、增删改事件 | `reference_series_uid`、`frame_number`、`revision` | `measurements/store.ts` |
| `case_states` / `case_state_history` | 台次状态机当前态与历史 | 状态 CHECK 四值；历史只追加 | `store/caseStates.ts` |
| `plan_states` / `plan_state_history` | 方案状态机当前态与历史 | 状态 CHECK 五值；历史只追加 | `store/planStates.ts` |
| `consult_notes` / `consult_note_queue` | 术前讨论结论与它的写回队列 | 幂等键唯一 | `store/consultNotes.ts` |
| `archive_cleanup_log` | 归档清理日志（只追加） | `action`（`move` / `drop`）、`target_table`、`rows`、`occurred_at` | `store/retention.ts` |
| `schema_migrations` | 迁移台账 | 主键 `version` + 指纹 | `store/migrate.ts` |

### 2.2 年度分区表（归档面）

| 表 | 何时建 | 里面是什么 | 什么时候删 |
|----|--------|------------|------------|
| `events_YYYY` | 写入带 `YYYY` 年份的事件时自动建（跨年自动落新表） | 该年全部事件行，`event_id` 与实时表一致 | 该年超出保留窗口时整表删 |
| `audit_YYYY` | 写入带 `YYYY` 年份的审计时自动建 | 该年全部审计行，`audit_id` 与实时表一致 | 该年超出保留窗口时整表删 |

两条纪律：

- **分区表与实时表用同一份 DDL**（`server/src/store/schema.ts`），
  所以分区表**同样带不可改不可删触发器**——不存在「正式表不可改、分区表可改」这条绕路；
- **`event_id` / `audit_id` 全局唯一**：分区表里的 id 与实时表里的同一行相同，
  实时表重建（换表）时 id 不重排，所以「这一行在哪张表」永远不是查证时的难题。

## 3. 容量估算（实测）

口径：用**真实 DDL**（含索引与触发器）灌入 200 台模拟台次的数据，
用 SQLite 的 `dbstat` 量实际占用字节，再按日均 10–20 台折算。

| 项 | 实测值 |
|----|--------|
| 每台手术的事件条数 | 12 条（按上文 §2.2 的真实动作流逐条列出） |
| 每台手术的审计行数 | 10 行（与 `store/audit.ts` 的写入点一一对应） |
| 单条事件占用 | 186 B（实时表）/ 179 B（年度分区表） |
| 单行审计占用 | 299 B / 299 B |
| 年事件量 | 43,800 – 87,600 条 |
| 年审计行量 | 36,500 – 73,000 行 |
| **年增量** | **36 – 72 MB** |
| **保留 3 年的峰值** | **108 – 216 MB** |

结论：**这个量级不需要分库分表，也不需要外部存储**——单文件 SQLite 到 200 MB 量级仍然
是毫秒级查询。真正要做的是**到期整表删**，否则三年后它会变成排台室的负担。

复算：`npm run report:storage-capacity`（产物 `reports/storage-capacity.json`）。

## 4. 保留策略

| 项 | 口径 |
|----|------|
| 保留窗口 | 最近 **3** 年（含当年），可配：`--retain-years N` |
| 判定窗口 | `current_year - N + 1`；比它早的年度分区表整表删除 |
| 实时表 | 只留「当年 + 未来 + 年份解析不出来的行」；跨年的行搬进自己的年度分区表 |
| 删除粒度 | **整表**（不做行级删——审计表只追加，行级删会踩纪律） |
| 留痕 | 逐表写 `archive_cleanup_log`：动作、表名、行数、年份、保留年数、原因 |
| 可重入 | 重复执行不报错、不重复删表、不重复写清理日志 |
| 触发方式 | 定时作业 / 命令行 `npm run retention`；**不开放 HTTP 删表接口** |

### 归档任务跑一遍会发生什么

```
npm run retention -- --retain-years 3
```

1. **搬**：实时表里年份已过去的行，搬进自己的年度分区表（跨年自动建表）；
   当年与未来年份的行留在实时表工作集里，但分区表会**补齐**（分区写失败漏掉的行在这里补上）；
2. **剪**：实时表只保留「当年 + 未来 + 年份解析不出来的行」（审计表用换表实现，不删行）；
3. **删**：超出保留窗口的年度分区表整表删除，逐表写清理日志。

搬行**先对账再剪**：分区表里该年的行数与实时表对不上就当场中止并报错
（错误码 `RETENTION_ROW_COUNT_MISMATCH`），宁可停下来也不丢行。

## 5. 判定证据不受归档影响

`tests/gold/`（人工标注金标准）与 `reports/gold-matrix.*`（混淆矩阵报告）
是「判得对」的唯一证据——删了就再也答不出「这条判得准不准」。

归档任务只动数据库里的表，**绝不删这两处**，而且这条纪律是**可核对的**：

- 代码层：`assertNotProtectedEvidence()`（`server/src/store/retention.ts`）拦下任何
  落在 `tests/gold` / `reports/gold-matrix` 下的删除目标，命中即抛
  `RETENTION_PROTECTED_TARGET`；
- 报告层：`npm run retention` 在跑前跑后各算一遍这些文件的 sha256，
  连同 `protected_evidence.unchanged` 一起写进 `reports/storage-retention.json`，
  为 false 时命令以退出码 1 结束。

## 6. 存储用量怎么看

| 方式 | 命令 / 路径 | 用途 |
|------|-------------|------|
| 命令行 | `npm run storage-usage` | 逐表行数与占用字节 → `reports/storage-usage.json` |
| HTTP | `GET /api/v1/storage/usage` | 只读接口：逐表用量、分区表清单、清理日志尾部 |
| 归档报告 | `reports/storage-retention.json` | 本次搬了什么、删了什么、判定证据是否被触碰 |

字节数取自 SQLite 的 `dbstat`（索引页已按 `sqlite_master.tbl_name` 归并回所属表），
所以「一张小表带了几个索引」不会让它在统计里显得虚胖。

## 7. 失败与降级

| 场景 | 表现 | 处理 |
|------|------|------|
| 年度分区表写入失败 | 业务写**照常成功**（行已在实时表里），失败被记进失败桶 | `storage-usage` 与 `retention` 会读出失败条数；滚动归档时补搬 |
| 搬行对不上账 | 抛 `RETENTION_ROW_COUNT_MISMATCH`，**不剪实时表** | 人工查那几张分区表；库里一行没动 |
| 保留年数配错 | 抛 `RETENTION_RETAIN_YEARS_INVALID` | `--retain-years` 必须是正整数 |
| 待删目标落在判定证据路径 | 抛 `RETENTION_PROTECTED_TARGET` | 归档任务当场中止 |
| `dbstat` 不可用（个别 SQLite 编译裁掉了） | 字节数退化为 0，行数照常 | 行数口径不受影响 |
