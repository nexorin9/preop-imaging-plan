/**
 * 挂片模板查询接口：把三态匹配结果、工具可用性矩阵与三步回放交给界面渲染。
 *
 * 为什么要走接口而不是把判断写进 DOM：
 * 工具能不能按、这一步该回看哪些测量，都是**服务端规则**；
 * 界面只负责按 `(step_id, tool_name)` 取一格可用性与原因，
 * 以及按测量 id 取一格标注。规则一旦写进 DOM，就没人能保证它跟服务端一致——
 * 而术前方案里「在核对步顺手量出一条」正是要靠这条一致性拦住的。
 *
 * 端点：`GET /api/v1/hanging/template?body_part=…&level=…&dept=…`
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import type { MeasurementRecord } from '../domain/types.ts';
import { flattenSteps } from '../hanging/protocol.ts';
import { matchTemplate, matchSummary } from '../hanging/match.ts';
import { replayWorkflow } from '../hanging/replay.ts';
import type { StepActivation } from '../hanging/steps.ts';
import { buildToolAvailabilityMatrix } from '../hanging/toolMatrix.ts';

/** 挂片模板查询路径。 */
export const HANGING_TEMPLATE_PATH = '/api/v1/hanging/template';

/** 挂片模板接口的依赖。 */
export interface HangingTemplateOptions {
  /** 台次测量记录提供者（回放用；缺省则回放不带测量条目）。 */
  getMeasurements?: () => MeasurementRecord[];
  /** 步骤进入记录提供者（回放用；运行期由步骤服务记录）。 */
  getActivations?: () => StepActivation[];
}

/** 读查询参数。 */
function readParam(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name);
  return value === null || value.trim() === '' ? undefined : value.trim();
}

/**
 * 生成挂片模板路由处理器（返回 true 表示已处理该请求）。
 *
 * 失败口径：本接口不因查询失败回 500——模板没配、部位没对上都是**正常业务结果**，
 * 写在载荷里（outcome=mismatch / not_configured），界面照常渲染降级说明。
 */
export function createHangingTemplateHandler(
  options: HangingTemplateOptions = {},
): (req: IncomingMessage, res: ServerResponse) => boolean {
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const rawUrl = req.url ?? '/';
    if (!rawUrl.startsWith(HANGING_TEMPLATE_PATH)) {
      return false;
    }

    const url = new URL(rawUrl, 'http://127.0.0.1');
    const bodyPart = readParam(url, 'body_part');
    const operationLevel = readParam(url, 'level');
    const deptCode = readParam(url, 'dept');

    const match = matchTemplate(bodyPart, operationLevel, { deptCode });
    const steps = flattenSteps(match.protocol);
    const matrix = buildToolAvailabilityMatrix(steps);
    const measurements = options.getMeasurements?.() ?? [];
    const activations = options.getActivations?.() ?? [];
    const frames = replayWorkflow(steps, measurements, { activations });

    const body = JSON.stringify(
      {
        query: { body_part: bodyPart ?? null, operation_level: operationLevel ?? null, dept_code: deptCode ?? null },
        match: matchSummary(match),
        tool_matrix: matrix,
        replay: {
          step_count: frames.length,
          frames,
        },
      },
      null,
      2,
    );

    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(body);
    return true;
  };
}
