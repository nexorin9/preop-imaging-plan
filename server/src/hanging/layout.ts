/**
 * 视口布局解析：把「排版怎么摆」变成可核对的结构。
 *
 * 源产品对应实现：
 * - `github_ref/viewers/modes/preclinical-4d/src/getWorkflowSettings.ts`
 *   每一步带 `layout`（面板布局）与 `hangingProtocol{protocolId, stageId}`，
 *   步骤之间的排版差异就体现在 layout 上。
 *
 * 本产品保留「每步一份 layout + 每步挂一个 stage」的语义，但把布局收敛成三种
 * 院内排版口径（单视口 / 双视口左右 / 三视口横向）：
 *
 * 为什么要收敛：本产品的视口区是**一屏一个主角**（uis/UI_BASELINE.md），
 * 术者在术前讨论现场不会去拖面板。布局口径越少，界面渲染越确定，
 * 「这台手术该怎么看」越说得清。
 *
 * 纪律：布局写死为一行的 1×1 / 1×2 / 1×3 三种；其余形态一律显式报错，
 * 不静默兜底成某种形状——排错了还看不出来，比报错更糟。
 */

/** 视口角色：正位 / 侧位 / 关键切面 / 对照 / 单视口。 */
export type ViewportRoleId = 'ap' | 'lateral' | 'key_slice' | 'comparison' | 'single';

/** 视口角色的默认中文名（科室模板可覆盖）。 */
export const VIEWPORT_ROLE_LABELS: Record<ViewportRoleId, string> = {
  ap: '正位',
  lateral: '侧位',
  key_slice: '关键切面',
  comparison: '对照',
  single: '单视口',
};

/** 一个视口在排版中的职责：看哪类影像、缺了能不能跳过。 */
export interface ViewportRole {
  role: ViewportRoleId;
  /** 中文视口名（正位 / 侧位 / 关键切面 / 冠状位 …）。 */
  label: string;
  /** 期望的影像类型（CT / MR …）；缺省表示不限定。 */
  modality?: string;
  /** 序列描述关键词（大小写不敏感，命中任一即视为候选序列）。 */
  descriptionKeywords?: string[];
  /** 该视口是否为必需：缺对应序列时可否跳过这个视口。 */
  required: boolean;
}

/** 布局形状。 */
export type LayoutShape = 'single' | 'dual' | 'triple';

/** 视口布局。 */
export interface ViewportLayout {
  rows: number;
  columns: number;
  shape: LayoutShape;
  /** 中文说明（单视口 / 双视口（左右并排）…）。 */
  label: string;
}

/** 布局解析与网格构建的显式失败。 */
export class LayoutError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'LayoutError';
    this.code = code;
  }
}

/** 支持的三种排版口径。 */
const SUPPORTED_LAYOUTS: Record<LayoutShape, { rows: number; columns: number; label: string }> = {
  single: { rows: 1, columns: 1, label: '单视口' },
  dual: { rows: 1, columns: 2, label: '双视口（左右并排）' },
  triple: { rows: 1, columns: 3, label: '三视口（横向并排）' },
};

/** 形状 → 规格（供反查与报错文案使用）。 */
const SHAPE_BY_SPEC: Record<string, LayoutShape> = {
  '1x1': 'single',
  '1x2': 'dual',
  '1x3': 'triple',
};

/**
 * 解析布局规格。
 *
 * 接受三种写法：
 * - 紧凑串：`'1x2'` / `'1×2'` / `'1X2'`；
 * - 数字对：`{ rows: 1, columns: 2 }`；
 * - 已解析对象：`ViewportLayout`。
 *
 * 不支持的形状一律抛 `LAYOUT_UNSUPPORTED`，不做兜底。
 */
export function parseLayout(spec: string | { rows: number; columns: number } | ViewportLayout): ViewportLayout {
  if (typeof spec === 'string') {
    const normalized = spec.trim().toLowerCase().replace(/[×✕x]/g, 'x');
    const shape = SHAPE_BY_SPEC[normalized];
    if (!shape) {
      throw new LayoutError(
        'LAYOUT_UNSUPPORTED',
        `不支持的视口排版「${spec}」，本产品只支持单行排版：1×1（单视口）/ 1×2（双视口）/ 1×3（三视口）`,
      );
    }
    const layout = SUPPORTED_LAYOUTS[shape];
    return { rows: layout.rows, columns: layout.columns, shape, label: layout.label };
  }

  const rows = Number(spec.rows);
  const columns = Number(spec.columns);
  if (!Number.isInteger(rows) || !Number.isInteger(columns)) {
    throw new LayoutError('LAYOUT_INVALID_SPEC', `视口排版的行列数必须是整数，收到 rows=${spec.rows} columns=${spec.columns}`);
  }
  const shape = SHAPE_BY_SPEC[`${rows}x${columns}`];
  if (!shape) {
    throw new LayoutError(
      'LAYOUT_UNSUPPORTED',
      `不支持的视口排版 ${rows}×${columns}，本产品只支持单行排版：1×1（单视口）/ 1×2（双视口）/ 1×3（三视口）`,
    );
  }
  const layout = SUPPORTED_LAYOUTS[shape];
  return { rows: layout.rows, columns: layout.columns, shape, label: layout.label };
}

/** 网格里的一个视口格。 */
export interface ViewportCell {
  /** 格序号（0 起，左到右）。 */
  index: number;
  row: number;
  column: number;
  role: ViewportRoleId;
  label: string;
  /** 该格是否由真实视口职责占用（false = 备用格）。 */
  assigned: boolean;
}

/** 视口网格。 */
export interface ViewportGrid {
  layout: ViewportLayout;
  cells: ViewportCell[];
  rows: number;
  columns: number;
  /** 已占用的视口数（不含备用格）。 */
  assignedCount: number;
}

/**
 * 按布局把视口职责铺到网格上。
 *
 * 角色多于格子 → 抛 `LAYOUT_ROLE_OVERFLOW`（排版写错了要报错，不是少画一个视口）。
 * 角色少于格子 → 剩余格子标为备用格（role=single，assigned=false）。
 */
export function buildViewportGrid(layout: ViewportLayout, roles: ViewportRole[]): ViewportGrid {
  const cellCount = layout.rows * layout.columns;
  if (roles.length > cellCount) {
    throw new LayoutError(
      'LAYOUT_ROLE_OVERFLOW',
      `排版「${layout.label}」只有 ${cellCount} 个视口位，模板却声明了 ${roles.length} 个视口职责`,
    );
  }

  const cells: ViewportCell[] = [];
  for (let index = 0; index < cellCount; index += 1) {
    const role = roles[index];
    cells.push({
      index,
      row: Math.floor(index / layout.columns),
      column: index % layout.columns,
      role: role?.role ?? 'single',
      label: role?.label ?? '备用视口',
      assigned: role !== undefined,
    });
  }

  return {
    layout,
    cells,
    rows: layout.rows,
    columns: layout.columns,
    assignedCount: roles.length,
  };
}

/** 网格里已占用的视口角色（按格序）。 */
export function assignedRoles(grid: ViewportGrid): ViewportRoleId[] {
  return grid.cells.filter((cell) => cell.assigned).map((cell) => cell.role);
}
