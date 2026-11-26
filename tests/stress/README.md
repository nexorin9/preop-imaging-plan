# 压力集（`tests/stress/`）

本目录是**合成数据**，与 `tests/gold/`（人工标注金标准）**物理分开**，两者用途互不重叠。

| 目录 | 内容 | 谁生成 | 是否参与通过判定 | 能否用于声明准确率 |
|---|---|---|---|---|
| `tests/gold/` | 68 例人工标注金标准 | 人工标注（见 `tests/gold/README.md`） | **是** | **是** |
| `tests/stress/`（本目录） | 合成脏数据与规模数据 | 脚本 `scripts/gen-stress.ts`（脏数据）与 `scripts/gen-dataset.ts`（规模数据），均用确定性种子 | **否** | **否** |

## 硬约束

1. **压力集文件内不得出现 `expected_verdict` / `expected_basis` 字段**——生成器内置断言，命中即抛错退出。
2. **压力集绝不写入 `tests/gold/`**——生成器检查输出路径，命中金标准目录直接拒绝执行。
3. **压力集结果不得写入 precision / recall / 拒判率**。评估脚本（`npm run eval:gold`）只读 `tests/gold/`；
   压测结果只进 `reports/perf-*.json`。
4. 压力集**不是**「更难的考试题」，它是**鲁棒性与性能样本**：目的���验证脏输入不会让服务崩、
   不会静默改数据、不会把错误悄悄吞掉。

## 目录内容

| 路径 | 内容 | 生成方式 |
|---|---|---|
| `dirty/dirty-records.jsonl` | 边界脏数据样本（默认 600 条） | `node scripts/gen-stress.ts` |
| `dirty/stress-manifest.json` | 生成参数、条数、变体分布 | 同上（随生成落盘） |
| `dicom/instances.jsonl` | 归档实例元数据（默认 2000 条，**两种 JSON 形状并存**） | `node scripts/gen-dataset.ts` |
| `dicom/series.jsonl` | 序列清单（QIDO-RS 形态，序列内嵌实例清单） | 同上 |
| `dicom/dataset-manifest.json` | 生成参数、条数、形状分布、脏点分布、文件指纹 | 同上（随生成落盘） |
| `measurements/measurements.jsonl` | 测量记录（默认 5000 条，含缺层号 / 单位冲突 / 越界坐标 / 重复 ID） | 同上 |
| `measurements/dataset-manifest.json` | 生成参数、条数、脏点分布 | 同上（随生成落盘） |

### 规模集的两处口径说明

1. **两种 JSON 形状**：`dicom/instances.jsonl` 里同时存在
   `application/dicom+json` 的标签形态（`{"0020000E":{"vr":"UI","Value":["…"]}}`）
   与院内扁平导出形态（`{"seriesInstanceUid":"…"}`）。产品侧
   `server/src/dicomweb/metadata.ts` 对两种形态必须解析出**逐字段相等**的结果，
   `scripts/gen-dataset.test.ts` 对生成数据做了这条对照断言。
2. **`dirty_variant` 字段**：只标记「注入了哪一种脏点」，**不是判定结论**。
   本目录的任何文件都不含判定结论字段与依据字段（见上节硬约束 1）。

## 脏数据变体（每条记录带一种脏点）

| 变体 | 脏点 | 要守住的行为 |
|---|---|---|
| `missing_frame_number` | 缺层号 | 粒度降为序列级并显式标注，不假装实例级 |
| `unit_conflict` | mm / cm 混用 | 单位口径冲突显式失败，不静默换算 |
| `out_of_range_point` | 坐标越界（负值 / 超出行列） | 拒绝并给出可读原因，不产出 NaN 测值 |
| `duplicate_measurement_id` | 重复 measurement_id | 幂等去重，不产生第二条方案条目 |
| `oversized_field` | 超长描述字段（2000 字） | 不截断关键引用，不因超长崩溃 |
| `rare_char_description` | 生僻字（GB18030 投递形态） | UTF-8 解码不乱码；解码失败保留十六进制前缀 |
| `missing_binding_key` | 缺绑定键 | 落「待补」条目并写明缺什么，不静默丢弃 |
| `orphan_sop_uid` | 引用不存在的实例 UID | 绑定失败可观测，回报缺失的 UID |
| `empty_unit` | 单位为空串 | 明确拒绝或明确标注，不默认猜单位 |
| `non_finite_point` | 非有限坐标（NaN） | 拒绝该测量，不把 NaN 写进方案条目 |

## 重跑

```bash
# 脏数据批次：默认 600 条、种子 20261124
node scripts/gen-stress.ts

# 放大规模 / 换种子
node scripts/gen-stress.ts --count 5000 --seed 42

# 同种子两次运行必须逐字节一致（可用 diff 核对）
node scripts/gen-stress.ts --out /tmp/stress-a && node scripts/gen-stress.ts --out /tmp/stress-b
diff /tmp/stress-a/dirty-records.jsonl /tmp/stress-b/dirty-records.jsonl && echo "字节一致"
```

生成器**不访问任何外部资源**，断网环境同样可跑（`--offline` 参数被显式忽略，因为没有网络依赖可关）。

### 规模集（`scripts/gen-dataset.ts`）

```bash
# 默认 2000 条实例元数据 + 5000 条测量记录，种子 20261124
npm run gen:dataset

# 断网模式：先自证网络已被拦下（探针请求必须被守卫拦下），再照常生成
npm run gen:dataset -- --offline

# 放大规模 / 换种子 / 调脏数据比例
npm run gen:dataset -- --instances 5000 --measurements 12000 --series 200 --dirty-ratio 0.25
```

规模集与脏数据批次同守上面的全部硬约束，另加三条：

| 约束 | 实现 |
|---|---|
| **网络全程被拦** | 生成期间 `fetch` / `http.request` / `https.request` 全部被守卫接管，任何一次访问都抛错中断；`--offline` 会先故意发一次探针请求，**必须被拦下**才继续生成 |
| **输出不得越出压力集目录** | 输出路径落在 `tests/stress/` 之外直接拒绝执行；落进 `tests/gold/` 直接抛错 |
| **同种子逐字节一致** | 线性同余发生器（`scripts/lib/rng.ts`），不用 `Math.random`；两个数据清单与两个 manifest 在同种子下 sha256 相同 |

产物落 `reports/dataset-gen.json`：条数、脏点分布、各文件 sha256、数据集指纹、生成耗时、断网守卫状态。

## 与后续任务的关系

- 本目录的 `dirty/` 批次是**脏数据与边界样本**；`dicom/` 与 `measurements/` 两个批次是**规模数据**
  （归档实例元数据 + 测量记录，默认 2000 + 5000 条），供规模压测任务消费。
- 两个批次同在本目录，沿用本 README 的全部硬约束；`npm run verify-gold` 一次扫全目录。
- `reports/perf-*.json` 里的耗时与内存数字全部来自本目录，**不与准确率混写**。

## 分离校验（机器守，不靠人记得）

`npm run verify-gold` 每次都会扫本目录的数据文件（`.jsonl` / `.json` / `.csv`），命中以下任一即退出码非 0：

| 命中项 | 报错文案 |
|---|---|
| 数据文件里出现 `expected_verdict` 或 `expected_basis` | 压力集数据文件出现真值字段或金标准编号 N 处（须与金标准物理分开） |
| 数据文件里出现 `GOLD-Pxxx` / `GOLD-Nxxx` 编号 | 同上 |
| 压力集目录落在 `tests/gold/` 内部 | 压力集目录落在 tests/gold/ 内部，未与金标准物理分开 |
| 本目录没有数据文件 | 压力集目录下没有数据文件 |

> 本目录的 `README.md` 里**出现** `expected_verdict` / `expected_basis` 这两个词是正常的——
> 那是在声明「禁止出现这些字段」。校验器只扫数据文件，不扫 `.md` 文档。
>
> 压力集的评估入口与金标准严格分开：判定内核只读 `tests/gold/`，本目录只进
> `reports/perf-*.json` 与鲁棒性报告，**任何情况下都不得**把本目录的结果写进
> precision / recall / 拒判率。

