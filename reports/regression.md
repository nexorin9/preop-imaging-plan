# 回归总表

> 三套回归各管一件事：取数口径一致（conformance）、判定判得对（金标准）、出事时还站得住（失败路径）。本次结论：**三套全绿**。

生成时间：2026-11-25T21:49:05.915Z

## 1. 三套回归的通过情况

| 回归 | 命令 | 管什么 | 结论 | 产物 |
|---|---|---|---|---|
| 三路 conformance | `npm run test:conformance` | 同一份台次事实经只读视图 / 文件投递 / 排台接口读进来是不是同一个台次 | ✅ 通过 | `reports/adapter-conformance.json` |
| 金标准回归 | `npm run test:gold` | 判定内核判得对不对（precision / recall / 拒判率） | ✅ 通过 | `reports/gold-matrix.json`、`reports/gold-regression.json` |
| 失败路径回归 | `npm run test:failures` | 出事的时候产品还站不站得住（不 500、不静默改数据） | ✅ 通过 | `reports/failure-regression.json` |

## 2. 三个判定指标

| 指标 | 数值 | 门槛 | 口径 |
|---|---|---|---|
| precision | 1.0000 | ≥ 0.9000 | 期望通过且判通过 / 期望通过且判通过 + 期望负例却放过 |
| recall | 1.0000 | ≥ 0.8500 | 期望通过且判通过 / 期望通过且判通过 + 期望通过却没通过 |
| 拒判率 | 0.0000 | 单独统计 | 期望 pass 却输出 reject / degrade 的样例数 / 正例总数 |

样本：68 例金标准（负样本 38 例，占比 0.5588）。压力集 40 例只跑性能与鲁棒性，**不进入上面三个数**。

## 3. 取数口径一致（三路 conformance）

参与比对的台次 3 条，逐字段相等 3 条，差异字段 0 处。

| 取数形态 | 读到台次 | 降级行 | 整路受限 | 源列数 |
|---|---|---|---|---|
| his_sql_view | 3 | 0 | 否 | 11 |
| scheduling_xlsx | 3 | 0 | 否 | 11 |
| scheduling_api | 3 | 0 | 否 | 10 |

失败路径错误码两两可区分：是（6 条：HIS_SQL_UNAVAILABLE、HIS_SQL_COLUMN_MISSING、FILE_SOURCE_COLUMN_MISSING、FILE_SOURCE_BAD_CHARSET、SCHEDULING_API_TIMEOUT、SCHEDULING_API_UNAUTHORIZED）。

## 4. 失败路径覆盖清单

失败路径回归共 27 条用例，通过 27 条，未通过 0 条。

| 面 | 条数 | 场景 |
|---|---|---|
| archive | 7 | 归档 401（令牌过期）、归档 403（令牌无读权限）、归档 404（本次住院没有影像）、归档超时（服务不回应）、归档 5xx（服务内部错误）、归档没有 rendered 端点、归档实例数少于序列声明 |
| case_source | 11 | 只读视图连不上（服务不可达）、只读视图关键列改名（表头少了台次号）、投递件缺关键列（表头少了台次号）、投递件字符集认不出（既不是 UTF-8 也不是 GB18030）、排台接口超时（服务收下请求不回）、排台接口令牌未通过校验（401）、排台接口 403（令牌无权读台次）、排台接口 404（厂商版本没有这个路径）、排台接口 5xx（排台服务内部错误）、排台接口返回网关错误页（不是台次列表）、排台接口关键字段改名（认不出台次号） |
| writeback | 5 | 写回 4xx（排台侧逐字段驳回）、写回 409（排台侧已有同一份方案）、写回 5xx（排台服务异常）、写回网络中断（连不上排台系统）、写回超时（排台侧收下不回） |
| idempotency | 1 | 同幂等键重投（术者重复点提交） |
| draft | 1 | 保存草稿接口的六条路径（201 / 200 幂等 / 400 缺工号 / 404 台次不存在 / 400 无测量 / 405 非 POST） |
| service | 1 | 归档各种失败下服务整体不 500 |
| data | 1 | 写回失败不静默改写方案状态与台账 |

| 用例 | 期望 | 实际 | 徽标 | 结论 |
|---|---|---|---|---|
| 归档 401（令牌过期） | DICOMWEB_UNAUTHORIZED | DICOMWEB_UNAUTHORIZED | 需重新授权 | ✅ |
| 归档 403（令牌无读权限） | DICOMWEB_FORBIDDEN | DICOMWEB_FORBIDDEN | 无权读取 | ✅ |
| 归档 404（本次住院没有影像） | DICOMWEB_NOT_FOUND | DICOMWEB_NOT_FOUND | 暂无归档影像 | ✅ |
| 归档超时（服务不回应） | DICOMWEB_TIMEOUT | DICOMWEB_TIMEOUT | 影像未就绪 | ✅ |
| 归档 5xx（服务内部错误） | DICOMWEB_NETWORK | DICOMWEB_NETWORK |  | ✅ |
| 归档没有 rendered 端点 | 退回 frames 取像素 | frames | 退化取帧 | ✅ |
| 归档实例数少于序列声明 | ARCHIVE_NOT_READY | ARCHIVE_NOT_READY | 归档未就绪 | ✅ |
| 只读视图连不上（服务不可达） | HIS_SQL_UNAVAILABLE | HIS_SQL_UNAVAILABLE | 来源受限 | ✅ |
| 只读视图关键列改名（表头少了台次号） | HIS_SQL_COLUMN_MISSING | HIS_SQL_COLUMN_MISSING | 视图字段改动 | ✅ |
| 投递件缺关键列（表头少了台次号） | FILE_SOURCE_COLUMN_MISSING | FILE_SOURCE_COLUMN_MISSING | 导出表头改动 | ✅ |
| 投递件字符集认不出（既不是 UTF-8 也不是 GB18030） | FILE_SOURCE_BAD_CHARSET | FILE_SOURCE_BAD_CHARSET | 编码认不出 | ✅ |
| 排台接口超时（服务收下请求不回） | SCHEDULING_API_TIMEOUT | SCHEDULING_API_TIMEOUT | 来源超时 | ✅ |
| 排台接口令牌未通过校验（401） | SCHEDULING_API_UNAUTHORIZED | SCHEDULING_API_UNAUTHORIZED | 需重新授权 | ✅ |
| 排台接口 403（令牌无权读台次） | SCHEDULING_API_FORBIDDEN | SCHEDULING_API_FORBIDDEN | 无权读取 | ✅ |
| 排台接口 404（厂商版本没有这个路径） | SCHEDULING_API_NOT_FOUND | SCHEDULING_API_NOT_FOUND | 接口路径不存在 | ✅ |
| 排台接口 5xx（排台服务内部错误） | SCHEDULING_API_SERVER_ERROR | SCHEDULING_API_SERVER_ERROR | 排台侧报错 | ✅ |
| 排台接口返回网关错误页（不是台次列表） | SCHEDULING_API_BAD_RESPONSE | SCHEDULING_API_BAD_RESPONSE | 响应认不出 | ✅ |
| 排台接口关键字段改名（认不出台次号） | SCHEDULING_API_COLUMN_MISSING | SCHEDULING_API_COLUMN_MISSING | 接口字段改动 | ✅ |
| 写回 4xx（排台侧逐字段驳回） | rejected | rejected | 写回被驳回 | ✅ |
| 写回 409（排台侧已有同一份方案） | duplicate | duplicate | 已挂回台次（幂等冲突） | ✅ |
| 写回 5xx（排台服务异常） | upstream_error | upstream_error | 排台服务异常 | ✅ |
| 写回网络中断（连不上排台系统） | WRITEBACK_NETWORK | WRITEBACK_NETWORK | 连不上排台系统 | ✅ |
| 写回超时（排台侧收下不回） | WRITEBACK_TIMEOUT | WRITEBACK_TIMEOUT | 排台系统响应超时 | ✅ |
| 同幂等键重投（术者重复点提交） | 不产生第二份方案 | duplicate | 已挂回台次（幂等冲突） | ✅ |
| 保存草稿接口的六条路径（201 / 200 幂等 / 400 缺工号 / 404 台次不存在 / 400 无测量 / 405 非 POST） | 六条路径各有错误码，服务不 500，版本链不留半截记录 | 201/200/400/404/400/405 | 保存草稿 | ✅ |
| 归档各种失败下服务整体不 500 | 预检 200 + 降级载荷，/healthz 200 | 200 | 来源受限 | ✅ |
| 写回失败不静默改写方案状态与台账 | 状态 / 条目数 / 台账行数不被失败改写 | unchanged | 状态未被静默改写 | ✅ |

## 5. 怎么复跑

```bash
npm run test:conformance   # 三路取数口径一致
npm run test:gold          # 金标准对拍（三个数写进 reports/gold-matrix.json）
npm run test:failures      # 失败路径回归
npm run test:regression    # 三套一起跑，落本表
```

> 三套回归都用**真协议**跑：只读视图那路起真的 MySQL 协议替身，文件投递那路读真的 xlsx，排台接口与写回那两路起真的 HTTP 服务，方案状态那几路用真的 SQLite 文件。替身只出现在测试数据层，不冒充最终对接方式。

## 6. 总判定

三套回归全部通过：三路取数口径一致、判定门槛达标、失败路径不 500 且不静默改数据。

