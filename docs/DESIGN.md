# 设计规范 · 术前影像测量方案系统

> 唯一令牌入口：**`web/src/styles/tokens.css`**
> 硬约束：`uis/UI_BASELINE.md`（冲突时以基线为准）
> 选型决策：`docs/ui-stack.md`（渲染栈、组件方案、图标字体、动效、可视化、验收方式）
> 视觉目标：`docs/concepts/visual-target.md`（三状态画面描述与信息层级）
> 自查命令：`npm run lint:tokens` 与 `python3 ../cf_ui_ref.py --audit .`

本文件是**实现约束**，不是风格随笔：后续每个界面任务（T3 骨架、T45–T49 核心界面、T50 打磨）都按本文件的令牌名与控件口径写，不临场发挥。

---

## 一、令牌层结构

| 分区 | 内容 | 谁在用 |
|------|------|--------|
| 1. 原始色板 Primitives | 具体色值（`--c-blue-500`、`--c-ink-800`、`--c-success` 等） | 只在本文件内出现，组件禁止直接引用 |
| 2. 语义色 Semantic | 表面、文字、主色、语义四色、焦点环 | 全部组件 |
| 3. 字体与排版 | 中文字体栈、等宽栈、字号阶梯、行高、字重 | 全部组件 |
| 4. 间距与布局 | 4/8 栅格、版式骨架尺寸 | 全部组件 |
| 5. 圆角阴影层级 | 圆角三级、阴影三级、z-index 六级 | 卡片、浮层、弹层、toast |
| 6. 动效 | 四档时长、三条缓动、按下位移、淡入淡出 | 仅三处使用（见 §五） |
| 7. 控件与表格尺寸 | 控件高度四档、表头表行高、焦点环宽 | 表单、表格、按钮 |
| 8. 浅色主题 | `:root[data-theme="light"]` 覆盖取值 | 报表、方案卡、打印页 |
| 9. 全局基线规则 | 焦点可见、数字等宽、reduced-motion 降级 | 全局 |

**纪律**：令牌文件之外只允许出现 `0`、`1px`、`100%`；其余色值、字号、间距、圆角、时长一律走 `var(--token)`。`npm run lint:tokens` 会在每次界面改动后复核这条纪律（裸色值 / 裸字号两类违规，退出码非 0）。

---

## 二、色板与语义色对照

### 2.1 主色（机构识别色 · 操作蓝）

| 令牌 | 深底取值 | 用途 |
|------|----------|------|
| `--color-primary` | `#1668DC` | 主按钮填充、测量线、当前选中行、进度条 |
| `--color-primary-hover` | `#3B82E8` | 主按钮悬停（浅色主题下降为 `#1257BA`） |
| `--color-primary-active` | `#1257BA` | 主按钮按下 |
| `--color-primary-text` | `#FFFFFF` | 主色填充上的文字（对比度 5.19:1） |
| `--color-primary-fg` | `#6BA8F0` | 深底上的主色文字与图标（对比度 7.6:1）；浅色主题为 `#1257BA` |
| `--color-primary-subtle` | `rgba(22,104,220,.18)` | 选中行底、标签底；浅色主题降到 `.10` |
| `--color-primary-border` | `rgba(59,130,232,.45)` | 主色描边 |

主色**只用于主操作与关键数据**，不给主色配大面积背景。

### 2.2 表面与文字（深底主屏 / 浅底报表两套取值）

| 令牌 | 深底 | 浅底 | 用途 |
|------|------|------|------|
| `--color-canvas` | `#05070A` | `#05070A`（恒定） | 影像视口画布底：看片永远深底，两套主题同值 |
| `--color-background` | `#0F1115` | `#F7F8F8` | 页面底 |
| `--color-surface` | `#171A21` | `#FFFFFF` | 面板：台次板、方案条目列 |
| `--color-surface-raised` | `#1D222B` | `#FFFFFF` | 卡片、表格行 |
| `--color-surface-sunken` | `#05070A` | `#F7F8F8` | 凹陷区：空态底、表格内嵌区 |
| `--color-text` | `#E8ECF2` | `#1A1F24` | 主文字 |
| `--color-text-secondary` | `#A8B2C1` | `#5B6670` | 说明、时间、来源 |
| `--color-text-muted` | `#6B7684` | `#98A2AC` | 占位与禁用文字 |
| `--color-border` | `#2A313C` | `#E3E7EA` | 1px 分隔线 |
| `--color-border-strong` | `#39414F` | `#C9D0D6` | 输入框描边、徽标描边 |

### 2.3 语义四色（专用于状态，不得挪作装饰）

每个语义色四个出口：`--color-X` 填充 / `--color-X-text` 文字与图标 / `--color-X-surface` 淡底 / `--color-X-border` 描边。

| 语义 | 深底填充 | 深底文字 | 浅底填充与文字 | 场景 |
|------|----------|----------|----------------|------|
| success | `#1F9254` | `#4FC58C` | `#067647` | 已写回、已闭环、校验通过 |
| warning | `#B7791F` | `#E0A94A` | `#B54708` | 待确认、临界、条目待补 |
| danger | `#C53030` | `#F2726F` | `#B42318` | 拒判、失败、必须处理 |
| info | `#2C7A9C` | `#5FB6D9` | `#175CD3` | 降级说明、来源标注、提示 |

**状态不得只靠颜色**：徽标同时带图标与文字（红绿在色盲视角不可分，WCAG 1.4.1）。拒判为红底 + 图标 + 规则号；提示为黄底 + 图标 + 条款原文。

---

## 三、字体层级

| 令牌 | 值 | 用途 | 行高 |
|------|-----|------|------|
| `--text-2xs` | 0.6875rem（11px） | 辅助标记、单位、坐标轴标签 | `--leading-tight` |
| `--text-xs` | 0.75rem（12px） | 表头、标签、辅助说明 | `--leading-normal` |
| `--text-sm` | 0.8125rem（13px） | 表格正文、紧凑列表 | `--leading-table` |
| `--text-base` | 0.875rem（14px） | 正文、表单、按钮 | `--leading-normal` |
| `--text-lg` | 1rem（16px） | 区块标题、强调正文 | `--leading-tight` |
| `--text-xl` | 1.25rem（20px） | 小节标题 | `--leading-tight` |
| `--text-2xl` | 1.625rem（26px） | 页面主标题 | `--leading-tight` |
| `--text-3xl` | 2rem（32px） | 概览数字 | `--leading-figure` |

- 字号一律 **rem**，正文不小于 12px（表头允许 12px）。
- 字重只用 `--weight-regular 400` / `--weight-medium 500` / `--weight-semibold 600`；700 以上中文会糊。
- 中文不加字距：`--tracking-normal 0`，仅页面大标题用 `--tracking-tight`。
- **等宽栈** `--font-mono` 用于测量值、层号、UID、幂等键、版本号、时间戳。

### 图标与字体方案（写死，不得改）

| 项 | 方案 |
|----|------|
| 图标库 | **Lucide**（`lucide` npm 包，按需 import 单个图标为内联 SVG，MIT） |
| **emoji 不得作图标** | 任何界面位置、按钮、徽标、表格单元格都不得出现 emoji 当图标；这是「像 demo」的最强信号。图标尺寸随字号走：14 / 16 / 20 三档 |
| 中文正文 | `--font-sans`：`-apple-system, BlinkMacSystemFont, "PingFang SC", "HarmonyOS Sans SC", "Source Han Sans SC", "Microsoft YaHei", system-ui, sans-serif` |
| 等宽 | `--font-mono`：`ui-monospace, "SF Mono", Menlo, Consolas, "Cascadia Mono", monospace` |
| 联网字体 | **不引入**。院内网通常出不去，任何 `@import url('https://fonts.googleapis.com/...')` 属不合格 |

---

## 四、控件四态 + 焦点可见轮廓

每个可交互元素必须有 **默认 / 悬停 / 按下 / 焦点可见 / 禁用 / 加载 / 空与错** 七态（UI_BASELINE 三）。本节把前四态写成令牌口径，后三态在 T50 落实。

### 4.1 按钮

| 态 | 令牌口径 |
|----|----------|
| 默认 | `--color-primary` 填充 + `--color-primary-text` 文字；`--radius-md`（6px）；高 `--control-height-lg`（36px） |
| 悬停 | 填充换 `--color-primary-hover`，过渡 `--dur-1`（120ms） |
| 按下 | 填充换 `--color-primary-active`，`transform: translateY(var(--press-shift))`（1px），阴影收紧（`--shadow-card` → 无） |
| 禁用 | 文字 `--color-text-muted`，填充 `--color-surface-raised`，`cursor: not-allowed`，**仍要有焦点轮廓**（键盘可达） |
| 加载 | 文字换 `--color-text-secondary`，加 `aria-busy="true"`，不换布局尺寸 |

次级按钮用 `--color-surface-raised` 填充 + `--color-border-strong` 描边 + `--color-text` 文字。**每屏只允许一个 primary 按钮**。

### 4.2 输入框

| 态 | 令牌口径 |
|----|----------|
| 默认 | `--color-surface-sunken` 底 + `--color-border-strong` 描边 + `--radius-sm`（4px） |
| 聚焦 | 描边换 `--color-primary`，**必须**有焦点轮廓（见下） |
| 错误 | 描边换 `--color-danger`，下方就近给出「错在哪、怎么改」的文案（不只标红） |
| 禁用 | 底 `--color-surface`，文字 `--color-text-muted` |

label 常驻输入框上方，不拿 placeholder 当 label。

### 4.3 焦点可见轮廓（全局统一，不逐组件另写）

```css
:where(a, button, input, select, textarea, summary, [tabindex]):focus-visible {
  outline: var(--focus-ring-width) solid var(--color-ring);
  outline-offset: var(--focus-ring-offset);
}
```

- `--focus-ring-width: 2px`，`--focus-ring-offset: 2px`，焦点环与相邻色对比度 ≥ 3:1（WCAG 1.4.11）。
- **禁止 `outline: none`**；不要用自定义 box-shadow 代替焦点轮廓（会漏掉键盘可见性）。
- 焦点环颜色：深底 `--color-ring #6BA8F0`，浅底 `#1257BA`。

### 4.4 表格（核查类产品的主界面）

| 项 | 口径 |
|----|------|
| 表头 | 粘性固定（`position: sticky`，`--z-sticky`），高 `--table-header-height`（40px），字号 `--text-xs` |
| 行高 | `--table-row-height`（32px）；可点击行 `--table-row-height-clickable`（44px） |
| 悬停 | 行底换 `--color-surface-raised`，**只换底色、不做位移**（`--dur-2` 过渡） |
| 选中 | 行底 `--color-primary-subtle`，与悬停态可区分 |
| 数值列 | 右对齐 + `font-variant-numeric: tabular-nums`（`--font-mono` 用于 UID 与证据串） |
| 长文本 | 截断 + `title` 提示，不换行撑破行高 |
| 空态 | 图标 + 说明 + 下一步动作按钮，不给一张空白页 |
| 行数 | 单屏 12–15 行；超 200 行走服务端分页（不做虚拟滚动，保粘性表头与打印友好） |

### 4.5 徽标（状态）

圆角 `--radius-sm`，高 `--control-height-sm`，字号 `--text-xs`；底 `--color-X-surface`，描边 `--color-X-border`，文字 `--color-X-text`，**必须同时带图标与文字**。

| 徽标 | 语义色 | 文案 |
|------|--------|------|
| 未开始 | info | 未开始 |
| 测量中 | info | 测量中 |
| 待确认 | warning | 待确认 |
| 已写回 | success | 已写回 |
| 写回失败 | danger | 写回失败 |

---

## 五、动效四档与降级

| 令牌 | 值 | 用途 |
|------|-----|------|
| `--dur-1` | 120ms | 按钮按下、开关、勾选 |
| `--dur-2` | 180ms | 悬停、展开、tooltip |
| `--dur-3` | 240ms | 面板、抽屉、弹窗、徽标状态切换 |
| `--dur-4` | 320ms | 视口切换、台次切换、路由过渡 |

缓动：入场 `--ease-enter`（`cubic-bezier(.2,.8,.2,1)`）、出场 `--ease-exit`（`cubic-bezier(.4,0,1,1)`）、位移 `--ease-move`。

**只用三处**（超过三处即装饰）：
1. 按钮按下位移 1px（`--dur-1` + `--press-shift`）；
2. 面板 / 徽标状态进出（`--dur-3`）；
3. 视口切换交叉淡入（`--dur-4`，旧帧保留到新帧首帧就绪，避免黑屏闪烁）。

其余一律静态。**禁止**无限循环装饰动效、动 `width/height/top/left`（改 `transform` 与 `opacity`）。

### 降级规则（`prefers-reduced-motion: reduce`）

令牌层已内置降级：

```css
@media (prefers-reduced-motion: reduce) {
  :root { --dur-1: 0.01ms; --dur-2: 0.01ms; --dur-3: 0.01ms; --dur-4: 0.01ms; --press-shift: 0px; }
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
```

降级后**保留状态变化本身**（徽标换字换色照常发生），只去掉位移与淡入淡出——信息不靠动效传达。

---

## 六、令牌名与用途对照表

| 令牌 | 用途 |
|------|------|
| `--c-blue-300/400/500/600/700` | 主色原始色阶（仅令牌层内部引用） |
| `--c-ink-900/850/800/750/700/600/400/300/100` | 深底中性灰阶（画布→主文字） |
| `--c-paper-50/100/200/300/400/500/700` | 浅底中性灰阶（卡片→主文字） |
| `--c-success/warning/danger/info` | 语义四色原始值 |
| `--color-canvas` | 影像视口画布底（恒深底） |
| `--color-background` / `--color-surface` / `--color-surface-raised` / `--color-surface-sunken` | 页面底 / 面板 / 卡片行 / 凹陷区 |
| `--color-overlay` / `--color-scrim` | 模态遮罩 / 浮层遮罩 |
| `--color-text` / `--color-text-secondary` / `--color-text-muted` / `--color-text-inverse` / `--color-text-link` | 主文字 / 次要 / 占位禁用 / 反白 / 主色文字 |
| `--color-border` / `--color-border-strong` / `--color-divider` | 分隔线 / 描边 / 分隔块 |
| `--color-primary{,-hover,-active,-text,-fg,-subtle,-border}` | 主色七出口 |
| `--color-{success,warning,danger,info}{,-text,-surface,-border}` | 语义四色各四出口 |
| `--color-ring` / `--color-ring-offset` | 焦点环色 / 焦点环衬底 |
| `--font-sans` / `--font-mono` | 中文正文栈 / 等宽栈 |
| `--text-2xs … --text-3xl` | 字号阶梯八档 |
| `--leading-tight/normal/table/figure` | 行高四档 |
| `--weight-regular/medium/semibold` | 字重三档 |
| `--tracking-normal/tracking-tight` | 字距两档 |
| `--space-1 … --space-10` | 4/8 栅格九档 |
| `--layout-sidebar-width` / `--layout-entries-width` | 台次板 300px / 条目列 360px（T3 实测渲染后由 280/320 调整：台次号与「序列 UID · 层号」两行要在窄栏里不截断） |
| `--layout-content-max` / `--layout-viewport-min-height` / `--layout-confirm-bar-height` / `--layout-page-pad` | 内容最大宽 1280 / 视口最小高 480 / 确认层高 64 / 页面边距 |
| `--radius-xs/sm/md/lg/xl/pill` | 圆角六级（3/4/6/8/12/999） |
| `--shadow-card/overlay/modal` | 阴影三级（卡片 / 浮层 / 弹层） |
| `--z-base/sticky/dropdown/overlay/modal/toast` | 层级六级 |
| `--dur-1 … --dur-4` / `--dur-reduced` | 动效四档 + 降级占位 |
| `--ease-enter/exit/move` | 缓动三条 |
| `--press-shift` / `--fade-in` / `--fade-out` | 按下位移 1px / 淡入淡出透明度 |
| `--control-height-sm/md/lg/xl` | 控件高度 28/32/36/44 |
| `--table-row-height` / `--table-row-height-clickable` / `--table-header-height` | 行高 32 / 可点击行 44 / 表头 40 |
| `--table-cell-padding-x` / `--table-cell-padding-y` | 表格单元格内边距 |
| `--focus-ring-width` / `--focus-ring-offset` / `--min-touch-target` | 焦点环 2px / 偏移 2px / 最小触达 24px |

---

## 七、生成稿与改写对照

Phase 2 用 `python3 ../cf_ui_ref.py --design-system -p '术前影像测量方案系统' --query 'surgical planning workbench' --stack web --out .` 生成了初稿（留档在 `design-system/default/tokens.css` 与 `MASTER.md`）。初稿按 `uis/UI_BASELINE.md` 逐条改写后才成为本文件描述的令牌层：

| 生成稿取值 | 处置 | 理由 |
|------------|------|------|
| 主色 `#DB2777`（粉） | 改为 `#1668DC` 操作蓝 | 生成器按「婚庆活动」类目取色，与医院场景无关；主色须是机构识别色 |
| 强调色 `#A16207` 金 | 改为语义四色 | 金色不承载状态语义 |
| 标题字体 `Great Vibes`、正文 `Cormorant Infant` | 改为中文系统字体栈 | 手写体与衬线体在中文界面不可读；且属联网字体，院内网取不到 |
| `@import url('https://fonts.googleapis.com/...')` | **整条删除** | 院内网通常出不去，字体加载失败会拖垮首屏 |
| 间距 6 档（4/8/16/24/32/48/64） | 改为 9 档（4 基数 8 主格） | 基线要求的完整栅格 |
| 无字号阶梯、无圆角阴影动效令牌 | 补齐 8 档字号 + 6 档圆角 + 3 档阴影 + 4 档时长 | 基线「令牌先行」 |
| 无焦点可见、无降级、无等宽数字 | 补齐 §4.3、§5、§4.4 | 七态齐备与 WCAG 2.4.7 要求 |
| 仅浅色一套取值 | 补深色主屏 + 浅色报表两套独立令牌 | 主屏与影像工作站背景一致；深色不是反相推导，是独立取值（基线四） |

`design-system/default/tokens.css` **仅作生成器留档，不参与构建**；构建与运行只认 `web/src/styles/tokens.css`。

---

## 八、验收方式

| 验收项 | 命令 | 期望结果 |
|--------|------|----------|
| 令牌文件存在且被引用 | `ls web/src/styles/tokens.css` | 唯一令牌入口存在 |
| 令牌层之外无裸色值与裸字号 | `npm run lint:tokens` | 输出「通过」，退出码 0 |
| 检查器本身有效 | 临时放一个含裸色值的样式文件后重跑 `npm run lint:tokens` | 报出该文件的行号与违规类型，退出码 1 |
| 焦点可见存在 | `grep -n "focus-visible" web/src/styles/tokens.css` | 命中 |
| 降级块存在 | `grep -n "prefers-reduced-motion" web/src/styles/tokens.css` | 命中 |
| 数字等宽存在 | `grep -n "tabular-nums" web/src/styles/tokens.css` | 命中 |
| 无 emoji 图标 | `grep -rnP "[\x{1F300}-\x{1FAFF}\x{2600}-\x{27BF}]" web/ \|\| echo 无` | 无 emoji |
| 体检 | `python3 ../cf_ui_ref.py --audit .` | 0 error（`docs/screenshots/` 真实截图在 T56 补齐，届时转绿） |

> 备注：体检中的 `NO_VISUAL_EVIDENCE`（需 ≥2 张真实截图）在 T56 采集 `docs/screenshots/` 后才会消失；在此之前该项报错属预期，不得用设计稿或概念图充数。
