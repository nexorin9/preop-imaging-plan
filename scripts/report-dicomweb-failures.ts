/**
 * 生成 reports/dicomweb-failures.md：失败路径 → 错误码 → 界面可见状态 的对照表。
 *
 * 表里的错误码、徽标、影响范围、可重试、建议动作全部从代码里的降级表取，
 * 脚本只负责排版——这样对照表不会和实现走散。
 *
 * 用法：npm run report:failures
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ARCHIVE_NOT_READY_CODE,
  FAILURE_PRESENTATIONS,
  NO_ARCHIVE_MESSAGE,
  READY_PRESENTATION,
} from '../server/src/dicomweb/degradation.ts';
import { DICOMWEB_DEGRADATIONS } from '../server/src/dicomweb/errors.ts';
import type { DicomwebErrorCode } from '../server/src/dicomweb/errors.ts';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 一条失败路径的场景描述（代码与界面字段从降级表取）。 */
interface Scenario {
  path: string;
  code: DicomwebErrorCode | typeof ARCHIVE_NOT_READY_CODE;
  /** 该场景在界面上的额外说明（不重复降级表里的文案）。 */
  note: string;
  /** 验收该路径的测试名。 */
  test: string;
  /** 覆盖降级表里的建议动作（当默认文案与场景不符时）。 */
  actionOverride?: string;
}

const SCENARIOS: Scenario[] = [
  {
    path: '归档返回 401（令牌过期或无效）',
    code: 'DICOMWEB_UNAUTHORIZED',
    note: '触发重新授权回调；本次台次标「影像未就绪」，其余台次照常',
    test: 'failures.test.ts · 401 给出未授权错误码与「需重新授权」徽标',
  },
  {
    path: '归档返回 403（令牌无该患者读取权限）',
    code: 'DICOMWEB_FORBIDDEN',
    note: '本次台次标「影像未就绪」，其余台次照常',
    test: 'failures.test.ts · 403 给出禁止访问错误码与「无权读取」徽标',
  },
  {
    path: '归档查无此片（404）',
    code: 'DICOMWEB_NOT_FOUND',
    note: `空态而非故障：${NO_ARCHIVE_MESSAGE}`,
    test: 'failures.test.ts · 404 是空态不是故障',
  },
  {
    path: '归档响应超时（AbortSignal 触发）',
    code: 'DICOMWEB_TIMEOUT',
    note: '台次标「影像未就绪」，并保留最后一次成功检索的时间',
    test: 'failures.test.ts · 超时抛 DICOMWEB_TIMEOUT，台次标影像未就绪并保留最后成功检索时间',
  },
  {
    path: '连不上归档（网络中断或服务端 5xx）',
    code: 'DICOMWEB_NETWORK',
    note: '影响范围为全部台次（scope=all_cases）',
    test: 'client.test.ts · 服务端 5xx 与网络中断都归到归档不可达',
  },
  {
    path: '归档返回非 JSON（网关拦截页）',
    code: 'DICOMWEB_BAD_RESPONSE',
    note: '不静默当成空列表',
    test: 'client.test.ts · 非 JSON 响应报 DICOMWEB_BAD_RESPONSE',
  },
  {
    path: '归档未提供 rendered 端点（404 / 405 / 501）',
    code: 'DICOMWEB_NOT_FOUND',
    note: '退化路径：退回逐实例 frames 取像素，画面照样可用，只标注退化说明',
    test: 'failures.test.ts · rendered 端点缺失时退回逐实例 frames，退化路径同样产出可用画面',
    actionOverride:
      '系统已自动退回 frames 取像素，不影响测量；如需归档侧统一渲染，请信息科在归档服务开启 rendered 端点',
  },
  {
    path: '序列声明 12 个实例、实际只取回 4 个',
    code: ARCHIVE_NOT_READY_CODE,
    note: '标「归档未就绪」，该序列不参与测量，其余序列照常可用',
    test: 'failures.test.ts · 实例数少于序列声明时标归档未就绪，不按不完整序列做测量',
  },
  {
    path: '归档地址或访问令牌未配置',
    code: 'DICOMWEB_CONFIG',
    note: '影响范围为全部台次；提示信息科补齐 DICOMWEB_BASE_URL 与 DICOMWEB_TOKEN',
    test: 'client.test.ts · 未配置归档地址时给出配置类错误码，不发请求',
  },
  {
    path: '请求被上层取消（切换台次）',
    code: 'DICOMWEB_ABORTED',
    note: '中性呈现，重新选择台次即可重新发起',
    test: 'errors.ts · DICOMWEB_ABORTED 降级说明',
  },
];

function escapeCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

/** 取某错误码在界面上的徽标与基调。 */
function presentationOf(code: Scenario['code']): { badge: string; tone: string } {
  if (code === ARCHIVE_NOT_READY_CODE) {
    return { badge: '归档未就绪', tone: 'warning' };
  }
  const presentation = FAILURE_PRESENTATIONS[code];
  return { badge: presentation.badge, tone: presentation.tone };
}

const lines: string[] = [];

lines.push('# 影像侧失败路径 → 错误码 → 界面可见状态');
lines.push('');
lines.push('> 本表由 `npm run report:failures` 从代码里的降级表生成，错误码、徽标、影响范围与建议动作与实现同源。');
lines.push('> 纪律：**归档故障不得长成 5xx**——归档不可达是业务状态（这台手术的影像没就绪），不是本服务的程序错误。');
lines.push('> 界面按「徽标 + 色调」渲染：红底=要人处理，黄底=可重试，中性=空态。');
lines.push('');
lines.push('## 对照表');
lines.push('');
lines.push('| 失败路径 | 错误码 | 界面徽标 | 色调 | 影响范围 | 可重试 | 建议动作 | 界面额外说明 | 验收测试 |');
lines.push('|---|---|---|---|---|---|---|---|---|');

for (const scenario of SCENARIOS) {
  const presentation = presentationOf(scenario.code);
  let scope = 'this_case';
  let retryable = '否';
  let action = '—';
  if (scenario.code !== ARCHIVE_NOT_READY_CODE) {
    const degradation = DICOMWEB_DEGRADATIONS[scenario.code];
    scope = degradation.scope;
    retryable = degradation.retryable ? '是' : '否';
    action = scenario.actionOverride ?? degradation.action;
  } else {
    action = '请稍后重试；连续出现请信息科确认归档任务是否已完成写入';
  }
  lines.push(
    `| ${escapeCell(scenario.path)} | \`${scenario.code}\` | ${presentation.badge} | ${presentation.tone} | ${scope === 'all_cases' ? '全部台次' : '当前台次'} | ${retryable} | ${escapeCell(action)} | ${escapeCell(scenario.note)} | ${escapeCell(scenario.test)} |`,
  );
}

lines.push('');
lines.push('## 就绪侧');
lines.push('');
lines.push('| 状态 | 徽标 | 色调 | 说明 |');
lines.push('|---|---|---|---|');
lines.push(`| 归档正常 | ${READY_PRESENTATION.badge} | ${READY_PRESENTATION.tone} | ${READY_PRESENTATION.detail} |`);
lines.push('| 归档里没有这次住院的影像 | 暂无归档影像 | neutral | 空态，不是故障 |');
lines.push('| 部分序列归档未就绪 | 归档未就绪 | warning | 该序列不参与测量，其余序列照常可用 |');
lines.push('');
lines.push('## 降级链路');
lines.push('');
lines.push('```');
lines.push('归档出站调用');
lines.push('  ├─ 成功 ──────────────► 台次标「影像就绪」，记录最后一次成功检索时间');
lines.push('  ├─ 401 / 403 ────────► 触发重新授权回调；台次标「需重新授权 / 无权读取」（红底）');
lines.push('  ├─ 404 ──────────────► 空态「暂无归档影像」（中性），不是「系统坏了」');
lines.push('  ├─ 超时 ─────────────► 台次标「影像未就绪」（黄底），保留最后一次成功检索时间');
lines.push('  ├─ 网络 / 5xx ───────► 全部台次标「归档不可达」（红底）');
lines.push('  ├─ rendered 缺失 ────► 退回逐实例 frames 取像素，画面可用，标注退化');
lines.push('  └─ 实例数不足 ───────► 该序列标「归档未就绪」，不按不完整序列做测量');
lines.push('```');
lines.push('');
lines.push('## 服务级口径');
lines.push('');
lines.push('- `GET /api/v1/archive/preflight?encounter_no=<住院号>`：归档类失败一律回 **200 + 降级载荷**（`ok=false` 带错误码、徽标、建议动作、影响范围、最后一次成功检索时间）；');
lines.push('- 只有请求本身不合法（缺住院号）才回 **400**；');
lines.push('- `GET /healthz` 在任何归档故障下都回 **200**（进程活着就是活着）。');
lines.push('');

const outPath = join(PROJECT_ROOT, 'reports', 'dicomweb-failures.md');
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
console.log(`失败路径对照表已生成：${outPath}`);
console.log(`场景数：${SCENARIOS.length}；错误码覆盖：${SCENARIOS.length} 条`);
