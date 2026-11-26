/**
 * 术前影像测量方案系统 · 界面状态词表（加载 / 空 / 错 / 反馈）。
 *
 * 为什么单独一个模块：界面里的「加载中」「没有数据」「出错了」以前各写各的，
 * 同一个意思在台次板、视口、条目列、确认层里有四种说法。术者一天看几十次这些字，
 * 说法不统一就会被当成四种不同的故障。所以这里的四类状态各有一套**固定文案**，
 * 各面板都从这里取，不再各写各的。
 *
 * 三条纪律：
 *
 * 1. **空态必须给下一步动作**：只写「暂无数据」等于把活推回给术者。
 *    每一类空态都带一句「现在该做什么」，按钮上的字就是那个动作。
 * 2. **错态必须三段**：错误码（能拿去问信息科）+ 降级说明（这一台还能不能用）
 *    + 已发生的动作（系统已经做了什么、没做什么）。少一段就会让人以为整台机器坏了。
 * 3. **加载态必须说明在做什么**：骨架屏 + 一行可复制的请求串，
 *    让卡住的时候能直接把请求串发给信息科定位，而不是干等一个转圈。
 */

/** 四类空态的键。 */
export type EmptyStateKind =
  | 'no_case_selected'
  | 'no_archive_series'
  | 'no_measurement_entries'
  | 'no_pending_notice'
  | 'no_audit_records';

/** 一段状态文案（标题 + 说明 + 下一步动作）。 */
export interface StateCopy {
  /** 标题：一句话说清此刻是什么状态。 */
  title: string;
  /** 说明：为什么是这个状态、接下来怎么走。 */
  hint: string;
  /** 下一步动作：按钮上的字。 */
  action: string;
}

/**
 * 四类空态的固定文案。
 *
 * - `no_case_selected`：还没点开台次（台次板 / 视口 / 条目列 / 确认层共用）。
 * - `no_archive_series`：台次选了，但这次住院没有可调起的归档序列。
 * - `no_measurement_entries`：台次选了，也读到序列了，但一条尺寸都还没量。
 * - `no_pending_notice`：这一版方案条款复检全过，没有待处理项。
 */
export const EMPTY_STATES: Record<EmptyStateKind, StateCopy> = {
  no_case_selected: {
    title: '还没有选中台次',
    hint: '在左侧台次板点开一台手术，这里会显示这台手术的归档影像与方案条目。',
    action: '在台次板选一台手术',
  },
  no_archive_series: {
    title: '该台次没有可调起的归档序列',
    hint: '这次住院的检查可能还没归档，或归档里的序列不可用。先确认检查是否已完成归档，再刷新台次。',
    action: '刷新台次重新检索',
  },
  no_measurement_entries: {
    title: '本台次还没有量过任何尺寸',
    hint: '在中间的影像上量出的每一处尺寸都会出现在这里，并带上可点回的序列 UID 与层号。',
    action: '去影像上量第一处',
  },
  no_pending_notice: {
    title: '这一版方案没有待处理提示',
    hint: '条款复检全过：没有需要补齐的拒判，也没有需要留意的提示。本版方案可以直接确认。',
    action: '确认这一版',
  },
  no_audit_records: {
    title: '这台手术还没有留痕',
    hint: '方案条目提交、术者确认、挂回台次、导出产物——每一步都会在这里留下一行。这里空着，说明这一台还没走到那一步。',
    action: '回到量测台次先提交一版方案',
  },
};

/** 取一类空态的文案（未知键退回「未选中台次」那一套，不给空白页）。 */
export function emptyState(kind: EmptyStateKind): StateCopy {
  return EMPTY_STATES[kind] ?? EMPTY_STATES.no_case_selected;
}

/** 加载态的上下文。 */
export type LoadingContext =
  | 'case_board'
  | 'archive_series'
  | 'archive_frame'
  | 'plan_entries'
  | 'confirm_panel'
  | 'plan_draft'
  | 'audit_trail';

/** 各上下文的加载文案：一句话说清此刻在做什么。 */
export const LOADING_CAPTIONS: Record<LoadingContext, string> = {
  case_board: '正在读取排台台次…',
  archive_series: '正在检索归档序列…',
  archive_frame: '正在取回归档像素…',
  plan_entries: '正在读取方案条目…',
  confirm_panel: '正在核对确认条件…',
  plan_draft: '正在保存方案草稿…',
  audit_trail: '正在调阅审计链…',
};

/** 取加载文案（未知上下文退回台次板那一条）。 */
export function loadingCaption(context: LoadingContext): string {
  return LOADING_CAPTIONS[context] ?? LOADING_CAPTIONS.case_board;
}

/** 错态三段的输入。 */
export interface ErrorBlockInput {
  /** 错误码：能直接贴进工单问信息科。 */
  code: string;
  /** 降级说明：这一台现在还能不能用。 */
  degradation: string;
  /** 已发生的动作：系统已经做了什么、没做什么。 */
  happened: string;
  /** 下一步动作（可空）。 */
  next?: string;
}

/** 错态三段（错误码 + 降级说明 + 已发生的动作 + 下一步）。 */
export interface ErrorBlock extends ErrorBlockInput {
  /** 三段的标签（界面上分行显示，标签固定，术者能扫一眼看懂结构）。 */
  labels: {
    degradation: string;
    happened: string;
    next: string;
  };
}

/**
 * 装配错态三段。
 *
 * 缺哪一段都不补空字符串——宁可少一段，也不要出现一个空的标签行。
 */
export function buildErrorBlock(input: ErrorBlockInput): ErrorBlock {
  return {
    code: input.code.trim() === '' ? 'UNKNOWN_ERROR' : input.code.trim(),
    degradation: input.degradation.trim(),
    happened: input.happened.trim(),
    next: input.next?.trim() ?? '',
    labels: {
      degradation: '降级说明',
      happened: '已发生的动作',
      next: '下一步',
    },
  };
}

/**
 * 按影响范围拼「已发生的动作」。
 *
 * 范围来自服务端载荷的 `scope`：一个台次挂掉与全部台次挂掉，说法不能一样。
 */
export function happenedText(scope: 'this_case' | 'all_cases' | null | undefined): string {
  if (scope === 'all_cases') {
    return '全部台次的影像检索都已停下；本台次未生成方案条目，其余台次暂不可用。';
  }
  if (scope === 'this_case') {
    return '只有本台次的影像检索失败；其余台次不受影响，本台次未生成方案条目。';
  }
  return '本次没有生成方案条目，也没有改动已量过的测量。';
}

/** 操作反馈（写动作的结果提示）的语气。 */
export type FeedbackTone = 'ok' | 'warning' | 'error';

/** 一条操作反馈。 */
export interface Feedback {
  /** 提示文案（写结果，不写过程）。 */
  text: string;
  /** 语气：ok=成功、warning=有保留、error=失败。 */
  tone: FeedbackTone;
}

/** 装配一条操作反馈。 */
export function feedback(text: string, tone: FeedbackTone = 'ok'): Feedback {
  return { text, tone };
}
