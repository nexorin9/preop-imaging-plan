/**
 * 幂等键：`plan/{case_id}/{plan_version}` —— R9「同台次同版本重复提交不得产生第二份方案」的**键口径**。
 *
 * 为什么单独立一个模块：幂等键有三条纪律，散在别处就会各写各的。
 *
 * 1. **键由台次与版本共同决定，不接受请求体自由指定**。
 *    客户端可以把键带上来（写回时排台侧要回显它），但带了就得**对得上**：
 *    对不上当场拒（`PLAN_IDEMPOTENCY_KEY_MISMATCH`），不静默改写。
 *    这一条挡住的是「同一个键被拿去提交另一个台次的方案」这类串台。
 * 2. **键格式固定**：`plan/{台次号}/{正整数版本号}`。台次号允许字母数字与
 *    `-` `_` `.`（院内台次号常见 `TK20261124001` 这类形态），版本号必须是正整数。
 *    格式不合的一律拒（`PLAN_IDEMPOTENCY_KEY_INVALID`），不做「尽力解析」。
 * 3. **同键 = 同一份方案**：键相同即视为同一次提交的重复投递，
 *    返回**首次**的结果（首次的回执码、首次的确认时间），不新建第二份。
 *    键相同但**内容指纹不同**是另一回事——那是有人拿同一个键提交了不同的方案，
 *    按冲突处理（`PLAN_IDEMPOTENCY_CONTENT_MISMATCH`），不静默覆盖首次那份。
 *
 * 与 `domain/planState.ts` 的分工：状态机管「这一版走到哪一步」，
 * 幂等键管「同一次提交只算一次」；状态机校验键的**形态**（`PLAN_IDEMPOTENCY_KEY_MISMATCH`），
 * 本模块是键口径的**唯一真源**（`buildPlanIdempotencyKey` 由这里出，
 * `planState.ts` 与 `domain/planVersion.ts` 都从这里取，避免三处各拼一次字符串）。
 *
 * 与源产品的关系：源产品（`github_ref/viewers/platform/core/src/services/index.ts`
 * 注册的 `MeasurementService`）**没有幂等键**——它管的是同一浏览器会话里的测量记录增删改，
 * 写回终点是自依赖的 PACS 归档，不认台次、不认版本、不认 Idempotency-Key。
 * 本模块把「同一动作重复到达只算一次」这条工程不变量抬到**方案**一级：
 * 键、唯一索引、首次结果回放三件套在 `store/planIdempotency.ts` 落地。
 */

import { createHash } from 'node:crypto';

/** 幂等键形态：`plan/{台次号}/{正整数版本号}`。 */
export const PLAN_IDEMPOTENCY_KEY_PATTERN = /^plan\/([A-Za-z0-9][A-Za-z0-9_.-]{0,63})\/([1-9][0-9]{0,8})$/;

/** 幂等键错误码。 */
export const PLAN_IDEMPOTENCY_ERROR_CODES = [
  /** 键格式不合（不是 `plan/{台次}/{正整数}` 这个形态）。 */
  'PLAN_IDEMPOTENCY_KEY_INVALID',
  /** 键与台次 / 版本对不上（含「请求体自由指定了别的键」）。 */
  'PLAN_IDEMPOTENCY_KEY_MISMATCH',
  /** 同键但内容指纹不同——有人拿同一个键提交了另一份方案。 */
  'PLAN_IDEMPOTENCY_CONTENT_MISMATCH',
  /** 台次号缺失。 */
  'PLAN_IDEMPOTENCY_CASE_ID_MISSING',
  /** 版本号非法。 */
  'PLAN_IDEMPOTENCY_VERSION_INVALID',
  /** 键的占用始终没完成（首次提交仍在进行中 / 已卡住）。 */
  'PLAN_IDEMPOTENCY_CLAIM_PENDING',
] as const;

export type PlanIdempotencyErrorCode = (typeof PLAN_IDEMPOTENCY_ERROR_CODES)[number];

/** 幂等键错误：带错误码，命令行与界面直接显示。 */
export class PlanIdempotencyError extends Error {
  readonly code: PlanIdempotencyErrorCode;
  readonly idempotency_key: string | null;
  readonly case_id: string | null;
  readonly plan_version: number | null;

  constructor(
    code: PlanIdempotencyErrorCode,
    message: string,
    details: {
      idempotency_key?: string | null;
      case_id?: string | null;
      plan_version?: number | null;
    } = {},
  ) {
    super(message);
    this.name = 'PlanIdempotencyError';
    this.code = code;
    this.idempotency_key = details.idempotency_key ?? null;
    this.case_id = details.case_id ?? null;
    this.plan_version = details.plan_version ?? null;
  }
}

/**
 * 生成幂等键：`plan/{case_id}/{plan_version}`。
 *
 * **键口径的唯一真源**——`domain/planState.ts` 与 `domain/planVersion.ts` 都从这里取。
 * 台次号去首尾空白；版本号必须是正整数（否则当场抛错，不拼出一个废键）。
 */
export function buildPlanIdempotencyKey(caseId: string, planVersion: number): string {
  const id = (caseId ?? '').trim();
  if (id === '') {
    throw new PlanIdempotencyError('PLAN_IDEMPOTENCY_CASE_ID_MISSING', '幂等键必须带台次标识（case_id）');
  }
  if (!Number.isInteger(planVersion) || planVersion <= 0) {
    throw new PlanIdempotencyError(
      'PLAN_IDEMPOTENCY_VERSION_INVALID',
      `幂等键里的方案版本号必须是正整数，收到的是「${String(planVersion)}」`,
      { case_id: id },
    );
  }
  return `plan/${id}/${planVersion}`;
}

/**
 * 解析幂等键；不合形态返回 null（调用方自行决定是拒还是忽略）。
 */
export function parsePlanIdempotencyKey(
  key: string,
): { case_id: string; plan_version: number } | null {
  const matched = PLAN_IDEMPOTENCY_KEY_PATTERN.exec((key ?? '').trim());
  if (!matched) return null;
  return { case_id: matched[1] as string, plan_version: Number.parseInt(matched[2] as string, 10) };
}

/**
 * 校验「请求体带来的幂等键」与「由台次与版本派生出来的键」是否一致。
 *
 * 口径：
 * - **不带**（空串 / undefined）→ 用派生键，放行（键由服务端算，不信任客户端）；
 * - 带了但**格式就不合** → `PLAN_IDEMPOTENCY_KEY_INVALID`；
 * - 带了、格式对、但**与派生键不一致** → `PLAN_IDEMPOTENCY_KEY_MISMATCH`。
 *
 * 返回派生键（调用方拿它去占位与落库）。
 */
export function assertIdempotencyKeyMatches(input: {
  case_id: string;
  plan_version: number;
  /** 请求体 / 回执带来的键；空串或 undefined 表示未带。 */
  provided_key?: string | null;
}): string {
  const expected = buildPlanIdempotencyKey(input.case_id, input.plan_version);
  const provided = (input.provided_key ?? '').trim();
  if (provided === '') {
    return expected;
  }
  if (!PLAN_IDEMPOTENCY_KEY_PATTERN.test(provided)) {
    throw new PlanIdempotencyError(
      'PLAN_IDEMPOTENCY_KEY_INVALID',
      `幂等键格式必须是「plan/{台次号}/{正整数版本号}」，收到的是「${provided}」`,
      { idempotency_key: provided, case_id: input.case_id.trim(), plan_version: input.plan_version },
    );
  }
  if (provided !== expected) {
    throw new PlanIdempotencyError(
      'PLAN_IDEMPOTENCY_KEY_MISMATCH',
      `幂等键必须由台次与版本共同决定，应为「${expected}」，收到的是「${provided}」`,
      { idempotency_key: provided, case_id: input.case_id.trim(), plan_version: input.plan_version },
    );
  }
  return expected;
}

/**
 * 键的中文说明（写日志与界面提示用）。
 */
export function describeIdempotencyKey(key: string): string {
  const parsed = parsePlanIdempotencyKey(key);
  if (!parsed) return `无法解析的幂等键「${key}」`;
  return `台次 ${parsed.case_id} 第 ${parsed.plan_version} 版的幂等键`;
}

/**
 * 方案内容指纹（幂等判重用）。
 *
 * 用**规范化 JSON**（键排序后序列化）而不是对象引用比较：
 * 同一份内容从库里读出来再提交一次，指纹必须一样，
 * 否则「同键重复提交返回首次结果」这条会形同虚设。
 */
export function digestPlanSubmission(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(payload))).digest('hex');
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      if (source[key] === undefined) continue;
      result[key] = canonicalize(source[key]);
    }
    return result;
  }
  return value;
}
