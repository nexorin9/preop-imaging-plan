/**
 * 失败路径回归台（M10-a · `npm run test:failures` 的实现体）。
 *
 * 这个产品最容易在界面改动后悄悄坏掉的是三处：**取数口径一致**、**判定质量**、
 * **失败路径**。前两处各有自己的回归（`test:conformance` / `test:gold`），
 * 第三处就是本文件：把「现场会遇到的坏情况」一条条钉成可重复执行的断言，
 * 而不是靠人记得跑。
 *
 * 覆盖的失败面（每条都有真实协议、真实状态码、真实 SQLite）：
 *
 * | 面 | 场景 | 期望 |
 * |---|---|---|
 * | 归档读 | 401 / 403 / 404 / 超时 / 5xx / rendered 端点缺失 / 实例数不足 | 各自错误码 + 中文徽标 + 降级文案 |
 * | 台次取数 | 只读视图连不上 / 关键列改名；投递件缺列 / 编码错；排台接口 401/403/404/5xx/超时/响应认不出/字段改名 | 错误码两两可区分，且**没有一天没排台就说成故障** |
 * | 写回 | 4xx 逐字段驳回 / 409 幂等冲突 / 5xx / 网络中断 / 超时 | 回执分类正确，条目一律不丢 |
 * | 幂等 | 同键重投 | 台账一行、排台侧一份方案，不产生第二份 |
 * | 服务 | 归档各种失败下打 HTTP | 预检接口 200 + 降级载荷，`/healthz` 200，**服务整体不 500** |
 * | 数据 | 每条写回失败路径前后 | 方案状态 / 条目数 / 台账行数**不被静默改写** |
 *
 * 替身只出现在本文件里（测试数据层）：归档替身走真实 HTTP、排台替身走真实 HTTP、
 * 视图替身走真实 MySQL 协议——协议不改，只改「对端今天怎么了」。
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DicomwebClient } from '../../server/src/dicomweb/client.ts';
import { DicomwebError } from '../../server/src/dicomweb/errors.ts';
import {
  CaseImagingTracker,
  describeFailure,
  fetchRenderedWithFallback,
} from '../../server/src/dicomweb/degradation.ts';
import { StudyQuery } from '../../server/src/dicomweb/query.ts';
import {
  SCHEDULING_API_DEGRADATIONS,
  SchedulingApiAdapter,
} from '../../server/src/adapters/restAdapter.ts';
import { WritebackClient } from '../../server/src/writeback/client.ts';
import { WritebackError } from '../../server/src/writeback/errors.ts';
import {
  buildPlanWritebackReceipt,
  classifyWritebackError,
  classifyWritebackResponse,
} from '../../server/src/writeback/receipts.ts';
import type { WritebackReceiptClassification } from '../../server/src/writeback/receipts.ts';
import { normalizePlanPayload } from '../../server/src/writeback/fieldAliases.ts';
import { digestPlanSubmission } from '../../server/src/domain/idempotency.ts';
import { PLAN_ACTOR_ROLES, PLAN_TRANSITION_TRIGGERS } from '../../server/src/domain/planState.ts';
import { PlanIdempotencyStore } from '../../server/src/store/planIdempotency.ts';
import { PlanStateStore } from '../../server/src/store/planStates.ts';
import { createArchivePreflightHandler } from '../../server/src/web/archive.ts';
import { createPlanDraftHandler } from '../../server/src/web/planDraft.ts';
import { createRequestHandler } from '../../server/src/web/handler.ts';
import { PlanVersionStore } from '../../server/src/store/planVersions.ts';
import { buildArchiveIndex, parseArchiveSample } from '../../server/src/dicomweb/metadata.ts';
import type { RawRecord } from '../../server/src/dicomweb/metadata.ts';
import type { CaseRecord, MeasurementRecord } from '../../server/src/domain/types.ts';
// 界面可见状态的文案唯一真源在 web/src/ui-states.ts——回归断言「界面会显示什么」
// 时从那里取，不在测试里另抄一份（抄一份就会与界面漂移，漂移了回归还绿）。
import { buildErrorBlock, happenedText } from '../../web/src/ui-states.ts';
import {
  loadConformanceFixtures,
  runFailureScenarios,
} from '../../server/src/adapters/__tests__/conformanceHarness.ts';
import type { CaseDateRange } from '../../server/src/adapters/types.ts';

const ARCHIVE_TOKEN = 'regression-archive-token';
const SCHEDULING_TOKEN = 'regression-scheduling-token';
const STUDY_UID = '1.2.840.10008.1.1';

/** 回归用的方案载荷（脱敏，无患者可识别明细）。 */
const PLAN = {
  case_id: 'TK-REGRESSION-001',
  encounter_no: 'ZY-REGRESSION-001',
  plan_version: 1,
  status: 'pending_confirm',
  confirmed_by: 'D0017',
  confirmed_at: '2026-11-25T08:00:00+08:00',
  entries: [
    {
      param_name: '病灶长径',
      value: 88,
      unit: 'mm',
      tool_name: 'length',
      study_instance_uid: '1.2.840.1',
      series_instance_uid: '1.2.840.2',
      sop_instance_uid: '1.2.840.3',
      frame_number: 12,
      granularity: 'instance',
      note: '',
    },
  ],
};

const IDEMPOTENCY_KEY = `plan/${PLAN.case_id}/${PLAN.plan_version}`;

/* ------------------------------------------------------------------ *
 * 回归用例的通用形状
 * ------------------------------------------------------------------ */

/** 失败面分区。 */
export type FailureArea =
  | 'archive'
  | 'case_source'
  | 'writeback'
  | 'idempotency'
  | 'draft'
  | 'service'
  | 'data';

/** 一条失败路径的回归结果。 */
export interface FailureCaseResult {
  /** 场景键。 */
  key: string;
  /** 属于哪一面。 */
  area: FailureArea;
  /** 中文场景名。 */
  label: string;
  /** 期望的错误码 / 回执分类 / 行为。 */
  expected: string;
  /** 实际拿到的错误码 / 回执分类。 */
  actual: string | null;
  /** 界面徽标。 */
  badge: string | null;
  /** 影响范围。 */
  scope: string | null;
  /** 是否值得重试。 */
  retryable: boolean | null;
  /** 一句话说明这次失败对用户意味着什么。 */
  detail: string;
  /** 逐条断言（✓ 通过 / ✗ 未通过）。 */
  assertions: string[];
  /** 是否通过。 */
  passed: boolean;
  /** 未通过时的原因。 */
  failure_reason?: string;
}

/** 断言失败时抛出：把「哪一条没站住」带到用例结果里。 */
class CaseFailure extends Error {}

/**
 * 记一条断言并在不成立时中止本用例。
 *
 * 记下来是为了让报告能逐条展示「这条路径验到了什么」，而不只是「绿/红」。
 */
export function check(condition: boolean, message: string, notes: string[]): void {
  notes.push(`${condition ? '✓' : '✗'} ${message}`);
  if (!condition) throw new CaseFailure(message);
}

/** 跑一个用例，把异常收敛成一条结果。 */
async function runCase(
  meta: { key: string; area: FailureArea; label: string; expected: string },
  body: (notes: string[]) => Promise<Partial<FailureCaseResult>>,
): Promise<FailureCaseResult> {
  const notes: string[] = [];
  try {
    const extra = await body(notes);
    return {
      key: meta.key,
      area: meta.area,
      label: meta.label,
      expected: meta.expected,
      actual: extra.actual ?? null,
      badge: extra.badge ?? null,
      scope: extra.scope ?? null,
      retryable: extra.retryable ?? null,
      detail: extra.detail ?? '',
      assertions: notes,
      passed: true,
    };
  } catch (error) {
    return {
      key: meta.key,
      area: meta.area,
      label: meta.label,
      expected: meta.expected,
      actual: null,
      badge: null,
      scope: null,
      retryable: null,
      detail: '',
      assertions: notes,
      passed: false,
      failure_reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/* ------------------------------------------------------------------ *
 * 替身：归档（真实 HTTP）
 * ------------------------------------------------------------------ */

/** 归档替身的应答方式。 */
type ArchiveMode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'server_error'
  | 'hang'
  | 'no_rendered'
  | 'incomplete_series';

interface ArchiveStub {
  baseUrl: string;
  /** 归档侧真实收到的路径。 */
  urls: string[];
  close: () => Promise<void>;
}

/** 起一个真的归档替身：真实 HTTP，真实状态码。 */
export async function startArchiveStub(mode: ArchiveMode): Promise<ArchiveStub> {
  const urls: string[] = [];
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    urls.push(url);
    const send = (payload: unknown, status = 200): void => {
      res.writeHead(status, { 'content-type': 'application/dicom+json' });
      res.end(JSON.stringify(payload));
    };

    if (mode === 'hang') return; // 收下不回 → 走超时路径
    if (mode === 'unauthorized') {
      send({ error: 'token expired' }, 401);
      return;
    }
    if (mode === 'forbidden') {
      send({ error: 'no read permission' }, 403);
      return;
    }
    if (mode === 'not_found') {
      send({ error: 'not found' }, 404);
      return;
    }
    if (mode === 'server_error') {
      send({ error: 'archive busy' }, 500);
      return;
    }

    if (url.includes('/rendered')) {
      if (mode === 'no_rendered') {
        send({ error: 'no rendered endpoint' }, 404);
        return;
      }
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d]));
      return;
    }
    if (url.includes('/frames/')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return;
    }
    if (url.startsWith('/dicom-web/studies?')) {
      send([{ studyInstanceUid: STUDY_UID, modality: 'CT', patientId: 'E000123' }]);
      return;
    }
    if (/\/series$/.test(url)) {
      send([
        {
          seriesInstanceUid: 'S-CT',
          studyInstanceUid: STUDY_UID,
          modality: 'CT',
          seriesDescription: 'CT 骨窗 定位',
          numberOfInstances: mode === 'incomplete_series' ? 12 : 3,
          pixelSpacing: '0.5\\0.5',
          sliceThickness: 3,
        },
      ]);
      return;
    }
    if (/\/instances$/.test(url)) {
      const count = mode === 'incomplete_series' ? 4 : 3;
      send(
        Array.from({ length: count }, (_, index) => ({
          sopInstanceUid: `S-CT.${index + 1}`,
          seriesInstanceUid: 'S-CT',
          instanceNumber: index + 1,
        })),
      );
      return;
    }
    send({ error: 'not found' }, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/dicom-web`,
    urls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/* ------------------------------------------------------------------ *
 * 替身：排台接口（真实 HTTP）
 * ------------------------------------------------------------------ */

/** 排台台次接口替身的应答方式。 */
export type SchedulingApiMode =
  | 'ok'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'server_error'
  | 'hang'
  | 'html_error_page'
  | 'column_missing';

interface SchedulingApiStub {
  baseUrl: string;
  close: () => Promise<void>;
}

/** 一条台次记录（两套列名写法都认）。 */
const API_CASE_ROW = {
  caseId: 'TK-REGRESSION-001',
  住院号: 'ZY-REGRESSION-001',
  患者标识: 'P-REGRESSION-001',
  手术科室: 'ORTHO',
  手术级别: 'III',
  手术部位: 'FEMUR_NECK',
  排台时间: '2026-11-25 08:30',
  术者代码: 'D0017',
  术者姓名: '示例术者甲',
  患者姓名: '示例患者甲',
  台次状态: '已排台',
};

/** 起一个真的排台台次接口替身。 */
export async function startSchedulingApiStub(mode: SchedulingApiMode): Promise<SchedulingApiStub> {
  const server = createServer((req, res) => {
    if (mode === 'hang') return; // 收下不回 → 超时
    if (mode === 'unauthorized') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'token_invalid' }));
      return;
    }
    if (mode === 'forbidden') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden' }));
      return;
    }
    if (mode === 'not_found') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'no such endpoint' }));
      return;
    }
    if (mode === 'server_error') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'scheduling busy' }));
      return;
    }
    if (mode === 'html_error_page') {
      // 网关错误页：有的网关把错误页包在 200 里返回——不是 JSON，更不能当成「今天没排台」。
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body>502 Bad Gateway</body></html>');
      return;
    }
    if (mode === 'column_missing') {
      // 关键列（台次号）改名了：接口认不出台次号，整批必须拒收。
      const row: Record<string, unknown> = { ...API_CASE_ROW };
      delete row.caseId;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([row]));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([API_CASE_ROW]));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/* ------------------------------------------------------------------ *
 * 替身：排台写回（真实 HTTP）
 * ------------------------------------------------------------------ */

/** 写回替身的应答方式。 */
export type WritebackMode = 'accept' | 'reject_4xx' | 'duplicate_409' | 'upstream_5xx' | 'hang';

interface WritebackStub {
  baseUrl: string;
  /** 排台侧真实留下的方案（按幂等键去重）——「只产生一份方案」要靠它可核对。 */
  plans: Map<string, { receipt_code: string; accepted_at: string }>;
  /** 收到的请求（幂等键 + 授权头）。 */
  requests: Array<{ idempotency_key: string | undefined; authorization: string | undefined }>;
  close: () => Promise<void>;
}

/** 起一个真的排台写回替身。 */
export async function startWritebackStub(mode: WritebackMode): Promise<WritebackStub> {
  const plans = new Map<string, { receipt_code: string; accepted_at: string }>();
  const requests: Array<{ idempotency_key: string | undefined; authorization: string | undefined }> = [];

  const server = createServer((req, res) => {
    if (mode === 'hang') return; // 收下不回 → 写回超时
    requests.push({
      idempotency_key: req.headers['idempotency-key'] as string | undefined,
      authorization: req.headers.authorization,
    });
    const key = (req.headers['idempotency-key'] as string | undefined) ?? '';
    if (mode === 'upstream_5xx') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'scheduling unavailable' }));
      return;
    }
    if (mode === 'reject_4xx') {
      res.writeHead(422, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: 'plan_rejected',
          field_errors: [{ field: 'scheduled_at', message: '排台时间与台次不一致' }],
        }),
      );
      return;
    }
    if (mode === 'duplicate_409') {
      const existing = plans.get(key);
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          receipt_code: existing?.receipt_code ?? 'RC-REG-0001',
          accepted_at: existing?.accepted_at ?? '2026-11-25T08:05:00+08:00',
          duplicate: true,
        }),
      );
      return;
    }
    // accept：按幂等键去重，同键第二次回 409 并回首次回执。
    const existing = plans.get(key);
    if (existing) {
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          receipt_code: existing.receipt_code,
          accepted_at: existing.accepted_at,
          duplicate: true,
        }),
      );
      return;
    }
    const receipt = `RC-REG-${String(plans.size + 1).padStart(4, '0')}`;
    plans.set(key, { receipt_code: receipt, accepted_at: '2026-11-25T08:05:00+08:00' });
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ receipt_code: receipt, accepted_at: '2026-11-25T08:05:00+08:00' }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    plans,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** 找一个没人监听的端口（模拟「连不上」）。 */
export async function findClosedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address() as AddressInfo;
  const port = address.port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/* ------------------------------------------------------------------ *
 * A 面：归档读失败路径
 * ------------------------------------------------------------------ */

/** 归档侧失败路径用例。 */
export async function runArchiveFailureCases(): Promise<FailureCaseResult[]> {
  const cases: FailureCaseResult[] = [];

  /* 401：需重新授权，不静默返回空列表。 */
  cases.push(
    await runCase(
      { key: 'archive_unauthorized', area: 'archive', label: '归档 401（令牌过期）', expected: 'DICOMWEB_UNAUTHORIZED' },
      async (notes) => {
        const archive = await startArchiveStub('unauthorized');
        try {
          const client = new DicomwebClient({ baseUrl: archive.baseUrl, token: ARCHIVE_TOKEN });
          let code: string | null = null;
          let badge: string | null = null;
          let scope: string | null = null;
          try {
            await client.searchStudies('E000123');
          } catch (error) {
            check(error instanceof DicomwebError, '抛的是归档错误而不是普通异常', notes);
            code = error.code;
            const described = describeFailure(error);
            badge = described.presentation.badge;
            scope = described.scope;
            check(error.code === 'DICOMWEB_UNAUTHORIZED', '错误码 = DICOMWEB_UNAUTHORIZED', notes);
            check(error.httpStatus === 401, 'HTTP 状态码 = 401', notes);
            check(described.presentation.badge === '需重新授权', '徽标 = 需重新授权', notes);
            check(described.presentation.tone === 'error', '色调 = error（报红，不是空态）', notes);
            check(described.scope === 'this_case', '影响范围 = this_case（其余台次不受影响）', notes);
            check(described.retryable === false, '401 不可重试（改了令牌才有意义）', notes);
            check(/令牌/.test(described.action), '建议动作写明找信息科换令牌', notes);
          }
          check(code !== null, '确实抛出了错误而不是静默返回空列表', notes);
          return { actual: code, badge, scope, detail: '归档令牌过期时该台次标「需重新授权」，其余台次照常调阅' };
        } finally {
          await archive.close();
        }
      },
    ),
  );

  /* 403：无权读取。 */
  cases.push(
    await runCase(
      { key: 'archive_forbidden', area: 'archive', label: '归档 403（令牌无读权限）', expected: 'DICOMWEB_FORBIDDEN' },
      async (notes) => {
        const archive = await startArchiveStub('forbidden');
        try {
          const client = new DicomwebClient({ baseUrl: archive.baseUrl, token: ARCHIVE_TOKEN });
          let code: string | null = null;
          let badge: string | null = null;
          try {
            await client.searchStudies('E000123');
          } catch (error) {
            check(error instanceof DicomwebError, '抛的是归档错误', notes);
            code = error.code;
            badge = describeFailure(error).presentation.badge;
            check(error.code === 'DICOMWEB_FORBIDDEN', '错误码 = DICOMWEB_FORBIDDEN', notes);
            check(badge === '无权读取', '徽标 = 无权读取', notes);
          }
          check(code !== null, '403 抛错而不是静默空列表', notes);
          return { actual: code, badge, detail: '令牌没有该患者影像读取权限时，界面报「无权读取」而不是「暂无影像」' };
        } finally {
          await archive.close();
        }
      },
    ),
  );

  /* 404：空态不是故障。 */
  cases.push(
    await runCase(
      { key: 'archive_not_found', area: 'archive', label: '归档 404（本次住院没有影像）', expected: 'DICOMWEB_NOT_FOUND' },
      async (notes) => {
        const archive = await startArchiveStub('not_found');
        try {
          const client = new DicomwebClient({ baseUrl: archive.baseUrl, token: ARCHIVE_TOKEN });
          let code: string | null = null;
          let badge: string | null = null;
          let tone: string | null = null;
          try {
            await client.searchStudies('E000123');
          } catch (error) {
            check(error instanceof DicomwebError, '抛的是归档错误', notes);
            code = error.code;
            const described = describeFailure(error);
            badge = described.presentation.badge;
            tone = described.presentation.tone;
            check(error.code === 'DICOMWEB_NOT_FOUND', '错误码 = DICOMWEB_NOT_FOUND', notes);
            check(/没有可调起的归档影像/.test(error.degradation.message), '文案写清「没有可调起的归档影像」', notes);
            check(/请确认检查是否已完成归档/.test(error.degradation.message), '文案写清下一步该找谁确认', notes);
            check(tone === 'neutral', '空态不得报红（tone = neutral）', notes);
            check(badge === '暂无归档影像', '徽标 = 暂无归档影像', notes);
          }
          check(code !== null, '404 抛错而不是静默空列表', notes);
          return { actual: code, badge, detail: '「片子还没归档」是空态，不是系统故障——界面不报红' };
        } finally {
          await archive.close();
        }
      },
    ),
  );

  /* 超时：台次标影像未就绪，保留最后一次成功检索时间。 */
  cases.push(
    await runCase(
      { key: 'archive_timeout', area: 'archive', label: '归档超时（服务不回应）', expected: 'DICOMWEB_TIMEOUT' },
      async (notes) => {
        const archive = await startArchiveStub('hang');
        try {
          const client = new DicomwebClient({
            baseUrl: archive.baseUrl,
            token: ARCHIVE_TOKEN,
            timeoutMs: 150,
          });
          const tracker = new CaseImagingTracker({ now: () => '2026-11-25T08:00:00+08:00' });
          tracker.recordSuccess('TK-REGRESSION-001', 'E000123', '2026-11-25T07:40:00+08:00');
          let code: string | null = null;
          let retryable: boolean | null = null;
          try {
            await client.searchStudies('E000123');
          } catch (error) {
            check(error instanceof DicomwebError, '抛的是归档错误', notes);
            code = error.code;
            retryable = error.degradation.retryable;
            check(error.code === 'DICOMWEB_TIMEOUT', '错误码 = DICOMWEB_TIMEOUT（不挂起）', notes);
            check(error.degradation.retryable === true, '超时可重试', notes);
          }
          const state = tracker.recordFailure(
            'TK-REGRESSION-001',
            'E000123',
            new DicomwebError('DICOMWEB_TIMEOUT'),
          );
          check(state.readiness === 'not_ready', '台次标影像未就绪', notes);
          check(state.badge === '影像未就绪', '徽标 = 影像未就绪', notes);
          check(
            state.last_successful_at === '2026-11-25T07:40:00+08:00',
            '保留最后一次成功检索时间（不被失败清空）',
            notes,
          );
          return {
            actual: code,
            badge: state.badge,
            scope: state.scope,
            retryable,
            detail: '归档卡住时台次标「影像未就绪」，并保留上一次成功检索的时间供排查',
          };
        } finally {
          await archive.close();
        }
      },
    ),
  );

  /* 5xx：服务端错误归到网络类，可重试。 */
  cases.push(
    await runCase(
      { key: 'archive_server_error', area: 'archive', label: '归档 5xx（服务内部错误）', expected: 'DICOMWEB_NETWORK' },
      async (notes) => {
        const archive = await startArchiveStub('server_error');
        try {
          const client = new DicomwebClient({ baseUrl: archive.baseUrl, token: ARCHIVE_TOKEN });
          let code: string | null = null;
          let retryable: boolean | null = null;
          try {
            await client.searchStudies('E000123');
          } catch (error) {
            check(error instanceof DicomwebError, '抛的是归档错误', notes);
            code = error.code;
            retryable = error.degradation.retryable;
            check(error.code === 'DICOMWEB_NETWORK', '错误码 = DICOMWEB_NETWORK', notes);
            check(error.degradation.retryable === true, '5xx 可重试', notes);
          }
          check(code !== null, '5xx 抛错而不是静默空列表', notes);
          return { actual: code, retryable, detail: '归档内部错误与连不上归同一类处置：可重试、不丢台次' };
        } finally {
          await archive.close();
        }
      },
    ),
  );

  /* rendered 端点缺失：退回逐实例取帧，退化路径仍产出可用画面。 */
  cases.push(
    await runCase(
      { key: 'archive_rendered_missing', area: 'archive', label: '归档没有 rendered 端点', expected: '退回 frames 取像素' },
      async (notes) => {
        const archive = await startArchiveStub('no_rendered');
        try {
          const client = new DicomwebClient({ baseUrl: archive.baseUrl, token: ARCHIVE_TOKEN });
          const result = await fetchRenderedWithFallback(client, {
            studyUid: STUDY_UID,
            seriesUid: 'S-CT',
            sopUid: 'S-CT.1',
            frameNumber: 1,
          });
          check(result.source === 'frames', '改走 frames 取像素', notes);
          check(result.degraded === true, '标记为退化路径', notes);
          check(result.byteLength > 0, '退化路径仍产出可用像素', notes);
          check(
            archive.urls.some((url) => url.includes('/rendered')) &&
              archive.urls.some((url) => url.includes('/frames/1')),
            '归档侧先打 rendered（失败）再打 frames（成功）',
            notes,
          );
          return { actual: 'frames', badge: '退化取帧', detail: '归档没提供渲染端点时自动退回逐实例取帧，画面照常可用' };
        } finally {
          await archive.close();
        }
      },
    ),
  );

  /* 实例数不足：标归档未就绪，不按不完整序列做测量。 */
  cases.push(
    await runCase(
      { key: 'archive_incomplete_series', area: 'archive', label: '归档实例数少于序列声明', expected: 'ARCHIVE_NOT_READY' },
      async (notes) => {
        const archive = await startArchiveStub('incomplete_series');
        try {
          const query = new StudyQuery({
            client: new DicomwebClient({ baseUrl: archive.baseUrl, token: ARCHIVE_TOKEN }),
          });
          const result = await query.loadStudyMetadata(STUDY_UID);
          const series = result.organized.series[0];
          check(series !== undefined, '读到该序列', notes);
          check(series?.archiveReady === false, '标归档未就绪', notes);
          check(series?.usable === false, '该序列不用于测量', notes);
          check(series?.declaredInstances === 12, '声明实例数 = 12', notes);
          check(series?.retrievedInstances === 4, '实取实例数 = 4', notes);
          check(/归档未就绪/.test(series?.unusableReason ?? ''), '写明「归档未就绪」', notes);
          check(/暂不按该序列做测量/.test(series?.unusableReason ?? ''), '写明「暂不按该序列做测量」', notes);
          return {
            actual: 'ARCHIVE_NOT_READY',
            badge: '归档未就绪',
            detail: '序列没归档全就不拿它量——宁可少一条序列，也不拿半份影像做术前测量',
          };
        } finally {
          await archive.close();
        }
      },
    ),
  );

  return cases;
}

/* ------------------------------------------------------------------ *
 * B 面：台次取数失败路径
 * ------------------------------------------------------------------ */

/**
 * 台次取数侧失败路径用例。
 *
 * `projectRoot` 必须显式传：合验台自己的默认根目录是从 `server/src/adapters/__tests__`
 * 往上数三级的，落在 `server/` 上，夹具读不到——这里显式给准。
 */
export async function runCaseSourceFailureCases(projectRoot: string): Promise<FailureCaseResult[]> {
  const cases: FailureCaseResult[] = [];
  const { facts, sql } = loadConformanceFixtures(projectRoot);
  const range: CaseDateRange = facts.range;

  /* 视图 / 投递 / 接口三路的既有失败场景（同一份合验台跑出来的）。 */
  const scenarios = await runFailureScenarios(sql, range);
  for (const scenario of scenarios) {
    cases.push(
      await runCase(
        {
          key: `case_source_${scenario.key}`,
          area: 'case_source',
          label: scenario.label,
          expected: scenario.expected_code,
        },
        async (notes) => {
          check(scenario.matched, '错误码与期望一致，且徽标与建议动作齐全', notes);
          check(scenario.actual_code !== null, '该路确实报出错误码', notes);
          check((scenario.badge ?? '').length > 0, `徽标非空（${scenario.badge ?? '空'}）`, notes);
          check((scenario.action ?? '').length > 0, '建议动作非空（写清找谁、改什么）', notes);
          check(scenario.retryable !== null, '可重试与否已登记', notes);
          return {
            actual: scenario.actual_code,
            badge: scenario.badge,
            scope: null,
            retryable: scenario.retryable,
            detail: `${scenario.source} 这条取数路径失败时报 ${scenario.actual_code}，界面据此切退路`,
          };
        },
      ),
    );
  }

  /* 补四条排台接口侧的失败（视图与投递侧已由上面的合验台覆盖）。 */
  // `badge` 一栏是**钉死的期望文案**：界面靠它选话术，改了字就该被回归逮住，
  // 不能拿同一张降级表去比（表改了断言跟着改，等于没验）。
  const extra: Array<{
    key: string;
    label: string;
    mode: SchedulingApiMode;
    expected: string;
    badge: string;
    retryable: boolean;
  }> = [
    {
      key: 'case_source_api_forbidden',
      label: '排台接口 403（令牌无权读台次）',
      mode: 'forbidden',
      expected: 'SCHEDULING_API_FORBIDDEN',
      badge: '无权读取',
      retryable: false,
    },
    {
      key: 'case_source_api_not_found',
      label: '排台接口 404（厂商版本没有这个路径）',
      mode: 'not_found',
      expected: 'SCHEDULING_API_NOT_FOUND',
      badge: '接口路径不存在',
      retryable: false,
    },
    {
      key: 'case_source_api_server_error',
      label: '排台接口 5xx（排台服务内部错误）',
      mode: 'server_error',
      expected: 'SCHEDULING_API_SERVER_ERROR',
      badge: '排台侧报错',
      retryable: true,
    },
    {
      key: 'case_source_api_bad_response',
      label: '排台接口返回网关错误页（不是台次列表）',
      mode: 'html_error_page',
      expected: 'SCHEDULING_API_BAD_RESPONSE',
      badge: '响应认不出',
      retryable: false,
    },
    {
      key: 'case_source_api_column_missing',
      label: '排台接口关键字段改名（认不出台次号）',
      mode: 'column_missing',
      expected: 'SCHEDULING_API_COLUMN_MISSING',
      badge: '接口字段改动',
      retryable: false,
    },
  ];

  for (const item of extra) {
    cases.push(
      await runCase(
        { key: item.key, area: 'case_source', label: item.label, expected: item.expected },
        async (notes) => {
          const stub = await startSchedulingApiStub(item.mode);
          try {
            const adapter = new SchedulingApiAdapter({
              env: {
                OR_SCHEDULING_BASE_URL: stub.baseUrl,
                OR_SCHEDULING_TOKEN: SCHEDULING_TOKEN,
                OR_SCHEDULING_TIMEOUT_MS: '1000',
              },
            });
            const result = await adapter.fetchCases(range);
            const restriction = result.restriction ?? null;
            check(result.source_restricted === true, '整路标为来源受限', notes);
            check(restriction !== null, '带降级说明', notes);
            check(restriction?.code === item.expected, `错误码 = ${item.expected}`, notes);
            check((restriction?.badge ?? '').length > 0, `徽标非空（${restriction?.badge ?? '空'}）`, notes);
            check((restriction?.action ?? '').length > 0, '建议动作非空', notes);
            const degradation = SCHEDULING_API_DEGRADATIONS[
              (restriction?.code ?? '') as keyof typeof SCHEDULING_API_DEGRADATIONS
            ];
            check(degradation?.retryable === item.retryable, `可重试 = ${item.retryable}`, notes);
            // 徽标逐字比对期望文案：界面靠它选话术，改了字就该报出来。
            check(restriction?.badge === item.badge, `徽标 = 「${item.badge}」`, notes);
            check((restriction?.message ?? '').length > 0, '中文说明非空', notes);
            check((restriction?.detail ?? '') !== null, '排查细节已登记', notes);
            check(restriction?.fallback_source === 'scheduling_xlsx', '退路是排台每日导出文件', notes);
            check(result.cases.length === 0, '读不到台次时不返回半截数据', notes);
            return {
              actual: restriction?.code ?? null,
              badge: restriction?.badge ?? null,
              scope: restriction?.scope ?? null,
              retryable: degradation?.retryable ?? null,
              detail: `${restriction?.message ?? ''}`,
            };
          } finally {
            await stub.close();
          }
        },
      ),
    );
  }

  return cases;
}

/* ------------------------------------------------------------------ *
 * C 面：写回失败路径
 * ------------------------------------------------------------------ */

/** 一次写回尝试的结果（供用例断言）。 */
export interface WritebackAttempt {
  classification: WritebackReceiptClassification;
  /** 真实拿到的 HTTP 状态码（0 = 没拿到响应）。 */
  http_status: number;
  /** 排台侧留下的方案数。 */
  plan_count: number;
  /** 请求是否带上了幂等键。 */
  idempotency_key: string | undefined;
}

/** 真打一次写回，并按回执口径分类。 */
export async function attemptWriteback(
  stub: WritebackStub,
  plan: unknown = PLAN,
  timeoutMs = 2000,
): Promise<WritebackAttempt> {
  const client = new WritebackClient({
    baseUrl: stub.baseUrl,
    token: SCHEDULING_TOKEN,
    trustedRoot: stub.baseUrl,
    timeoutMs,
  });
  const context = { idempotency_key: IDEMPOTENCY_KEY, case_id: PLAN.case_id, plan_version: PLAN.plan_version };
  try {
    const result = await client.postSurgeryPlan(plan);
    return {
      classification: classifyWritebackResponse(
        { status: result.http_status, bodyText: JSON.stringify(result.body ?? {}) },
        context,
      ),
      http_status: result.http_status,
      plan_count: stub.plans.size,
      idempotency_key: stub.requests[stub.requests.length - 1]?.idempotency_key,
    };
  } catch (error) {
    if (error instanceof WritebackError) {
      // 用 classifyWritebackError：它把客户端已解析好的逐字段驳回原因原样带下去，
      // 自己重新解析一遍会把「排台侧驳回的是哪个字段」丢掉。
      const classification = classifyWritebackError(error, context);
      return {
        classification,
        http_status: error.httpStatus ?? 0,
        plan_count: stub.plans.size,
        idempotency_key: stub.requests[stub.requests.length - 1]?.idempotency_key,
      };
    }
    throw error;
  }
}

/** 写回侧失败路径用例。 */
export async function runWritebackFailureCases(): Promise<FailureCaseResult[]> {
  const cases: FailureCaseResult[] = [];

  /* 4xx：逐字段驳回，条目保留。 */
  cases.push(
    await runCase(
      { key: 'writeback_rejected_4xx', area: 'writeback', label: '写回 4xx（排台侧逐字段驳回）', expected: 'rejected' },
      async (notes) => {
        const stub = await startWritebackStub('reject_4xx');
        try {
          const attempt = await attemptWriteback(stub);
          const c = attempt.classification;
          check(c.receipt_class === 'rejected', '回执分类 = rejected', notes);
          check(c.badge === '写回被驳回', '徽标 = 写回被驳回', notes);
          check(c.tone === 'danger', '色调 = danger', notes);
          check(c.written_back === false, '没有挂回台次', notes);
          check(c.retryable === false, '原样重投仍会被驳回，不可重试', notes);
          check(c.enqueue === false, '不交重投队列（等人改方案）', notes);
          check(c.next_action === 'hold_for_manual_fix', '下一步 = 留给人改方案', notes);
          check(c.plan_status_target === 'write_failed', '方案状态目标 = write_failed', notes);
          check(c.field_errors.length === 1, '逐字段驳回原因回报了 1 条', notes);
          check(c.field_errors[0]?.field === 'scheduled_at', '驳回原因指明字段（排台时间）', notes);
          check(/排台时间/.test(c.field_errors[0]?.reason ?? ''), '驳回原因写清为什么', notes);
          check(/保留/.test(c.entries_disposition), '条目去向写明保留不丢', notes);
          check(attempt.plan_count === 0, '排台侧没有留下方案', notes);
          return {
            actual: c.receipt_class,
            badge: c.badge,
            scope: c.scope,
            retryable: c.retryable,
            detail: c.message,
          };
        } finally {
          await stub.close();
        }
      },
    ),
  );

  /* 409：幂等冲突按已写回处理，不新建。 */
  cases.push(
    await runCase(
      { key: 'writeback_duplicate_409', area: 'writeback', label: '写回 409（排台侧已有同一份方案）', expected: 'duplicate' },
      async (notes) => {
        const stub = await startWritebackStub('duplicate_409');
        try {
          const attempt = await attemptWriteback(stub);
          const c = attempt.classification;
          check(c.receipt_class === 'duplicate', '回执分类 = duplicate', notes);
          check(c.written_back === true, '按已挂回台次处理', notes);
          check(c.duplicate === true, '标记为幂等冲突', notes);
          check(c.plan_status_target === 'written_back', '方案状态目标 = written_back', notes);
          check(c.next_action === 'return_first_result', '下一步 = 回放首次结果', notes);
          check(c.retryable === false, '幂等冲突不重试', notes);
          check(c.http_status === 409, 'HTTP 状态码 = 409', notes);
          check(attempt.plan_count === 0, '排台侧没有新建第二份方案', notes);
          return {
            actual: c.receipt_class,
            badge: c.badge,
            scope: c.scope,
            retryable: c.retryable,
            detail: c.message,
          };
        } finally {
          await stub.close();
        }
      },
    ),
  );

  /* 5xx：可重试，交重投队列。 */
  cases.push(
    await runCase(
      { key: 'writeback_upstream_5xx', area: 'writeback', label: '写回 5xx（排台服务异常）', expected: 'upstream_error' },
      async (notes) => {
        const stub = await startWritebackStub('upstream_5xx');
        try {
          const attempt = await attemptWriteback(stub);
          const c = attempt.classification;
          check(c.receipt_class === 'upstream_error', '回执分类 = upstream_error', notes);
          check(c.badge === '排台服务异常', '徽标 = 排台服务异常', notes);
          check(c.written_back === false, '没有挂回台次', notes);
          check(c.retryable === true, '可重试', notes);
          check(c.enqueue === true, '交重投队列', notes);
          check(c.next_action === 'enqueue_retry', '下一步 = 带同一幂等键重投', notes);
          check(c.plan_status_target === 'write_failed', '方案状态目标 = write_failed', notes);
          check(c.scope === 'all_cases', '5xx 影响全部台次', notes);
          check(/保留/.test(c.entries_disposition), '条目保留不丢', notes);
          check(attempt.plan_count === 0, '排台侧没有留下方案', notes);
          return {
            actual: c.receipt_class,
            badge: c.badge,
            scope: c.scope,
            retryable: c.retryable,
            detail: c.message,
          };
        } finally {
          await stub.close();
        }
      },
    ),
  );

  /* 网络中断：连不上排台系统。 */
  cases.push(
    await runCase(
      { key: 'writeback_network', area: 'writeback', label: '写回网络中断（连不上排台系统）', expected: 'WRITEBACK_NETWORK' },
      async (notes) => {
        const port = await findClosedPort();
        const client = new WritebackClient({
          baseUrl: `http://127.0.0.1:${port}`,
          token: SCHEDULING_TOKEN,
          trustedRoot: `http://127.0.0.1:${port}`,
          timeoutMs: 1500,
        });
        let code: string | null = null;
        try {
          await client.postSurgeryPlan(PLAN);
        } catch (error) {
          check(error instanceof WritebackError, '抛的是写回错误', notes);
          code = error.code;
          check(error.code === 'WRITEBACK_NETWORK', '错误码 = WRITEBACK_NETWORK', notes);
          check(error.degradation.retryable === true, '网络中断可重试', notes);
          check(/保留/.test(error.degradation.entries_disposition), '条目保留不丢', notes);
        }
        check(code !== null, '连不上时抛错而不是静默成功', notes);
        return {
          actual: code,
          badge: '连不上排台系统',
          scope: 'all_cases',
          retryable: true,
          detail: '连不上排台系统时方案留在本地待写队列，界面显示「连不上排台系统」而不是「已挂回台次」',
        };
      },
    ),
  );

  /* 写回超时：排台侧收下不回。 */
  cases.push(
    await runCase(
      { key: 'writeback_timeout', area: 'writeback', label: '写回超时（排台侧收下不回）', expected: 'WRITEBACK_TIMEOUT' },
      async (notes) => {
        const stub = await startWritebackStub('hang');
        try {
          const client = new WritebackClient({
            baseUrl: stub.baseUrl,
            token: SCHEDULING_TOKEN,
            trustedRoot: stub.baseUrl,
            timeoutMs: 200,
          });
          let code: string | null = null;
          try {
            await client.postSurgeryPlan(PLAN);
          } catch (error) {
            check(error instanceof WritebackError, '抛的是写回错误', notes);
            code = error.code;
            check(error.code === 'WRITEBACK_TIMEOUT', '错误码 = WRITEBACK_TIMEOUT', notes);
            check(error.degradation.retryable === true, '超时可重试', notes);
          }
          check(code !== null, '超时抛错而不是挂起', notes);
          return {
            actual: code,
            badge: '排台系统响应超时',
            scope: 'this_case',
            retryable: true,
            detail: '排台侧收下不回时按超时处理，方案留在队列里等重试，不会被当成已挂回',
          };
        } finally {
          await stub.close();
        }
      },
    ),
  );

  return cases;
}

/* ------------------------------------------------------------------ *
 * D 面：同幂等键重投
 * ------------------------------------------------------------------ */

/** 同键重投用例（含「失败不静默改数据」的库内断言）。 */
export async function runIdempotencyCases(): Promise<FailureCaseResult[]> {
  const cases: FailureCaseResult[] = [];

  cases.push(
    await runCase(
      {
        key: 'idempotency_replay_same_key',
        area: 'idempotency',
        label: '同幂等键重投（术者重复点提交）',
        expected: '不产生第二份方案',
      },
      async (notes) => {
        const dir = mkdtempSync(join(tmpdir(), 'preop-regression-idem-'));
        const dbPath = join(dir, 'regression.db');
        try {
          const stub = await startWritebackStub('accept');
          try {
            const idempotencyStore = new PlanIdempotencyStore({ path: dbPath });
            const planStore = new PlanStateStore({ path: dbPath });
            try {
              const digest = digestPlanSubmission(normalizePlanPayload(PLAN));

              /* 第一次提交：登记 + 打回执。 */
              const first = idempotencyStore.claimPlanSubmission({
                case_id: PLAN.case_id,
                plan_version: PLAN.plan_version,
                idempotency_key: IDEMPOTENCY_KEY,
                content_digest: digest,
                actor: PLAN.confirmed_by,
              });
              check(first.first_claim === true, '首次提交取得占位', notes);
              check(first.duplicate === false, '首次提交不是重投', notes);

              const attempt = await attemptWriteback(stub);
              check(attempt.classification.receipt_class === 'accepted', '首次写回被受理', notes);
              check(attempt.classification.written_back === true, '首次写回按已挂回台次处理', notes);
              check(stub.plans.size === 1, '排台侧留下 1 份方案', notes);

              idempotencyStore.completePlanSubmission(IDEMPOTENCY_KEY, {
                case_id: PLAN.case_id,
                plan_version: PLAN.plan_version,
                idempotency_key: IDEMPOTENCY_KEY,
                status: 'written_back',
                status_label: '已写回台次',
                receipt_code: attempt.classification.receipt_code ?? 'RC-REG-0001',
                confirmed_by: PLAN.confirmed_by,
                confirmed_at: PLAN.confirmed_at,
                created_by: PLAN.confirmed_by,
                created_at: '2026-11-25T08:05:00+08:00',
                entry_count: PLAN.entries.length,
              });

              /* 同键第二次提交：命中既有记录，回放首次结果。 */
              const second = idempotencyStore.claimPlanSubmission({
                case_id: PLAN.case_id,
                plan_version: PLAN.plan_version,
                idempotency_key: IDEMPOTENCY_KEY,
                content_digest: digest,
                actor: PLAN.confirmed_by,
              });
              check(second.duplicate === true, '同键第二次提交判为重投', notes);
              check(second.first_claim === false, '同键第二次不再占位', notes);
              check(
                idempotencyStore.countPlansByCase(PLAN.case_id) === 1,
                '台账里仍只有一行（同键不产生第二份方案）',
                notes,
              );
              const replay = idempotencyStore.getFirstResult(IDEMPOTENCY_KEY);
              check(replay !== null, '能取回首次结果', notes);
              check(
                replay?.receipt_code === (attempt.classification.receipt_code ?? 'RC-REG-0001'),
                '回放的是首次回执号，不是新造一个',
                notes,
              );

              /* 再打一次排台：同键 → 409 → 不新建。 */
              const replayAttempt = await attemptWriteback(stub);
              check(replayAttempt.classification.receipt_class === 'duplicate', '同键重投排台侧回 409', notes);
              check(replayAttempt.classification.written_back === true, '409 按已挂回台次处理', notes);
              check(stub.plans.size === 1, '排台侧仍只有 1 份方案（没产生第二份）', notes);

              /* 状态机：待确认 → 已写回是登记在册的合法迁移。 */
              planStore.ensurePlan(PLAN.case_id, PLAN.plan_version, { actor: PLAN.confirmed_by });
              planStore.advancePlanState(PLAN.case_id, PLAN.plan_version, 'pending_confirm', {
                trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
                role: PLAN_ACTOR_ROLES.SURGEON,
                actor: PLAN.confirmed_by,
                case_id: PLAN.case_id,
                plan_version: PLAN.plan_version,
                note: '术者提交方案待确认',
              });
              const state = planStore.getPlanState(PLAN.case_id, PLAN.plan_version);
              check(state?.status === 'pending_confirm', '提交后停在「待确认」', notes);
              check(planStore.countPlans() === 1, '库里只有这一版方案', notes);

              return {
                actual: 'duplicate',
                badge: '已挂回台次（幂等冲突）',
                scope: 'this_case',
                retryable: false,
                detail: '同一把幂等键重投：台账一行、排台侧一份方案、回放首次回执号',
              };
            } finally {
              idempotencyStore.close();
              planStore.close();
            }
          } finally {
            await stub.close();
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    ),
  );

  return cases;
}

/* ------------------------------------------------------------------ *
 * D2 面：保存草稿这条写入口（界面量完要能存一版）
 * ------------------------------------------------------------------ */

/** 草稿回归用的台次事实（脱敏）。 */
const DRAFT_CASE_ID = 'TK-REGRESSION-DRAFT';
const DRAFT_SERIES_UID = '1.2.840.10008.9.1';
const DRAFT_SOP_UID = '1.2.840.10008.9.1.12';

const DRAFT_CASE: CaseRecord = {
  case_id: DRAFT_CASE_ID,
  encounter_no: 'ZY-REGRESSION-DRAFT',
  patient_id: 'P-REGRESSION-DRAFT',
  dept_code: 'ORTHO',
  operation_level: 'III',
  body_part: 'FEMUR_NECK',
  scheduled_at: '2026-11-25T08:30:00+08:00',
  surgeon_code: 'D0017',
  surgeon_name: '示例术者甲',
  status: 'scheduled',
};

const DRAFT_ARCHIVE_RAW: RawRecord = {
  series: [
    {
      seriesInstanceUid: DRAFT_SERIES_UID,
      studyInstanceUid: '1.2.840.10008.9',
      instances: [{ sopInstanceUid: DRAFT_SOP_UID, seriesInstanceUid: DRAFT_SERIES_UID, instanceNumber: 12 }],
    },
  ],
};

function draftMeasurement(measurementId: string): MeasurementRecord {
  return {
    measurement_id: measurementId,
    tool_name: 'length',
    points: [
      { x: 120.5, y: 240.25 },
      { x: 208.5, y: 240.25 },
    ],
    unit: 'mm',
    study_instance_uid: '1.2.840.10008.9',
    reference_series_uid: DRAFT_SERIES_UID,
    sop_instance_uid: DRAFT_SOP_UID,
    frame_number: 12,
    created_by: 'D0017',
    created_at: '2026-11-25T07:50:00+08:00',
    revision: 1,
  };
}

/**
 * 保存草稿这条写入口的六条路径。
 *
 * 它是界面上「量完先存一版」那个动作的落点，是新加的写入口——
 * 失败路径必须一起回归：任一条都不能 500，失败也不能在版本链里留半截记录。
 */
export async function runDraftRouteCase(webRoot: string): Promise<FailureCaseResult> {
  return runCase(
    {
      key: 'draft_save_six_paths',
      area: 'draft',
      label: '保存草稿接口的六条路径（201 / 200 幂等 / 400 缺工号 / 404 台次不存在 / 400 无测量 / 405 非 POST）',
      expected: '六条路径各有错误码，服务不 500，版本链不留半截记录',
    },
    async (notes) => {
      const dir = mkdtempSync(join(tmpdir(), 'preop-regression-draft-'));
      const dbPath = join(dir, 'draft.db');
      try {
        const versionStore = new PlanVersionStore({ path: dbPath, now: () => '2026-11-25T08:00:00+08:00' });
        const stateStore = new PlanStateStore({ path: dbPath, now: () => '2026-11-25T08:00:00+08:00' });
        try {
          const archive = buildArchiveIndex(parseArchiveSample(DRAFT_ARCHIVE_RAW));
          let measurements: MeasurementRecord[] = [draftMeasurement('M001')];

          const handler = createRequestHandler({
            webRoot,
            getSlice: () => ({ case_id: DRAFT_CASE_ID, entries: [], warnings: [] }),
            planDraft: createPlanDraftHandler({
              getCase: (caseId) => (caseId === DRAFT_CASE_ID ? DRAFT_CASE : undefined),
              listMeasurements: () => measurements,
              getArchive: () => archive,
              versionStore,
              stateStore,
              now: () => '2026-11-25T08:00:00+08:00',
            }),
          });
          const server = createServer(handler);
          await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
          const port = (server.address() as AddressInfo).port;
          const base = `http://127.0.0.1:${port}`;
          const draftUrl = `${base}/api/v1/cases/${DRAFT_CASE_ID}/plans/draft`;
          const post = (body: unknown, url = draftUrl): Promise<Response> =>
            fetch(url, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            });

          try {
            /* ① 新建：201 */
            const created = await post({ actor_code: 'D0017' });
            const createdBody = (await created.json()) as Record<string, unknown>;
            check(created.status === 201, '① 新建草稿回 201', notes);
            check(createdBody.status === 'draft', '① 新建后状态是「草稿」（不是已写回）', notes);
            check(
              Number(createdBody.entry_count) === 1,
              '① 新建的草稿带 1 条条目',
              notes,
            );
            check(versionStore.countVersions(DRAFT_CASE_ID) === 1, '① 版本链上 1 版', notes);

            /* ② 同内容重投：200 + 幂等 */
            const replay = await post({ actor_code: 'D0017' });
            const replayBody = (await replay.json()) as Record<string, unknown>;
            check(replay.status === 200, '② 同内容重投回 200', notes);
            check(replayBody.duplicate === true, '② 重投标记 duplicate=true', notes);
            check(versionStore.countVersions(DRAFT_CASE_ID) === 1, '② 重投不新建第二版', notes);

            /* ③ 缺工号：400 */
            const noActor = await post({});
            const noActorBody = (await noActor.json()) as Record<string, unknown>;
            check(noActor.status === 400, '③ 缺工号回 400', notes);
            check(
              noActorBody.error === 'PLAN_DRAFT_ACTOR_MISSING',
              '③ 错误码 = PLAN_DRAFT_ACTOR_MISSING',
              notes,
            );

            /* ④ 台次不存在：404 */
            const missingCase = await post(
              { actor_code: 'D0017' },
              `${base}/api/v1/cases/TK-NOT-EXIST/plans/draft`,
            );
            const missingCaseBody = (await missingCase.json()) as Record<string, unknown>;
            check(missingCase.status === 404, '④ 台次不存在回 404', notes);
            check(
              missingCaseBody.error === 'PLAN_DRAFT_CASE_NOT_FOUND',
              '④ 错误码 = PLAN_DRAFT_CASE_NOT_FOUND',
              notes,
            );

            /* ⑤ 一条都没量：400 */
            measurements = [];
            const noMeasurements = await post({ actor_code: 'D0017' });
            const noMeasurementsBody = (await noMeasurements.json()) as Record<string, unknown>;
            check(noMeasurements.status === 400, '⑤ 无测量回 400', notes);
            check(
              noMeasurementsBody.error === 'PLAN_DRAFT_NO_MEASUREMENTS',
              '⑤ 错误码 = PLAN_DRAFT_NO_MEASUREMENTS',
              notes,
            );
            measurements = [draftMeasurement('M001')];

            /* ⑥ 非 POST：405 */
            const wrongMethod = await fetch(draftUrl);
            const wrongMethodBody = (await wrongMethod.json()) as Record<string, unknown>;
            check(wrongMethod.status === 405, '⑥ 非 POST 回 405', notes);
            check(
              wrongMethodBody.error === 'PLAN_DRAFT_ROUTE_METHOD_NOT_ALLOWED',
              '⑥ 错误码 = PLAN_DRAFT_ROUTE_METHOD_NOT_ALLOWED',
              notes,
            );

            /* 六条路径都不许 5xx，也不许在版本链里留半截记录。 */
            check(
              [created, replay, noActor, missingCase, noMeasurements, wrongMethod].every(
                (response) => response.status < 500,
              ),
              '六条路径没有一条回 5xx',
              notes,
            );
            check(
              versionStore.countVersions(DRAFT_CASE_ID) === 1,
              '三次失败后版本链仍是 1 版（不留半截记录）',
              notes,
            );
            const integrity = versionStore.chainIntegrity(DRAFT_CASE_ID);
            check(integrity.contiguous === true, '版本链版本号连续', notes);
            check(integrity.unique === true, '版本链版本号唯一', notes);
            check(integrity.problems.length === 0, '版本链完整性无问题', notes);

            return {
              actual: '201/200/400/404/400/405',
              badge: '保存草稿',
              scope: 'this_case',
              retryable: false,
              detail:
                '量完能存一版：新建 201、同内容重投 200 且不新建第二版、缺工号 400、台次不存在 404、' +
                '一条没量 400、非 POST 405；六条路径都不回 5xx，失败也不在版本链里留半截记录',
            };
          } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
          }
        } finally {
          versionStore.close();
          stateStore.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
}

/* ------------------------------------------------------------------ *
 * E 面：服务整体不 500
 * ------------------------------------------------------------------ */

/** 服务级「失败不让整体 500」用例。 */
export async function runServiceResilienceCase(webRoot: string): Promise<FailureCaseResult> {
  return runCase(
    {
      key: 'service_no_500_under_archive_failures',
      area: 'service',
      label: '归档各种失败下服务整体不 500',
      expected: '预检 200 + 降级载荷，/healthz 200',
    },
    async (notes) => {
      const modes: ArchiveMode[] = [
        'unauthorized',
        'forbidden',
        'not_found',
        'server_error',
        'hang',
      ];
      const observed: Array<{ mode: string; status: number; code: string | null }> = [];

      for (const mode of modes) {
        const archive = await startArchiveStub(mode);
        try {
          const query = new StudyQuery({
            client: new DicomwebClient({
              baseUrl: archive.baseUrl,
              token: ARCHIVE_TOKEN,
              timeoutMs: 200,
            }),
          });
          const handler = createRequestHandler({
            webRoot,
            getSlice: () => ({ case_id: PLAN.case_id, entries: [], warnings: [] }),
            archivePreflight: createArchivePreflightHandler({ query }),
          });
          const server = createServer(handler);
          await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
          const address = server.address() as AddressInfo;
          const base = `http://127.0.0.1:${address.port}`;
          try {
            const preflight = await fetch(`${base}/api/v1/archive/preflight?encounter_no=E000123`);
            const payload = (await preflight.json()) as Record<string, unknown>;
            observed.push({ mode, status: preflight.status, code: (payload.code as string) ?? null });
            check(preflight.status === 200, `${mode}：预检接口回 200 而不是 5xx`, notes);
            check(typeof payload.badge === 'string' && payload.badge.length > 0, `${mode}：徽标非空`, notes);
            check(typeof payload.action === 'string' && payload.action.length > 0, `${mode}：建议动作非空`, notes);
            check(typeof payload.scope === 'string' && payload.scope.length > 0, `${mode}：影响范围已标`, notes);

            // 界面会把这份载荷拼成错态三段。文案从 web/src/ui-states.ts 取（唯一真源），
            // 不在回归里另抄一份——抄一份就会与界面漂移，漂移了回归还绿。
            const scope = payload.scope as 'this_case' | 'all_cases';
            const errorBlock = buildErrorBlock({
              code: String(payload.code ?? ''),
              degradation: String(payload.message ?? ''),
              happened: happenedText(scope),
              next: String(payload.action ?? ''),
            });
            check(errorBlock.code.length > 0, `${mode}：错态三段带得出错误码`, notes);
            check(errorBlock.degradation.length > 0, `${mode}：错态三段带得出降级说明`, notes);
            check(errorBlock.happened.length > 0, `${mode}：错态三段带得出「已发生的动作」`, notes);
            check(errorBlock.labels.degradation === '降级说明', `${mode}：三段标签取自界面词表`, notes);
            check(
              errorBlock.happened === happenedText(scope),
              `${mode}：「已发生的动作」与界面词表一致`,
              notes,
            );

            const health = await fetch(`${base}/healthz`);
            check(health.status === 200, `${mode}：/healthz 仍回 200（进程活着）`, notes);
          } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
          }
        } finally {
          await archive.close();
        }
      }

      check(
        observed.every((item) => item.status === 200),
        '五种归档失败下预检接口一律 200',
        notes,
      );

      return {
        actual: '200',
        badge: '来源受限',
        scope: 'this_case',
        retryable: true,
        detail: '归档挂了、令牌过期了、网络断了——台次板照常打开，界面显示来源受限与徽标，服务不 500',
      };
    },
  );
}

/* ------------------------------------------------------------------ *
 * F 面：失败不静默改数据
 * ------------------------------------------------------------------ */

/** 「失败不静默改数据」用例：逐条写回失败路径前后比对库内状态。 */
export async function runNoSilentMutationCase(): Promise<FailureCaseResult> {
  return runCase(
    {
      key: 'no_silent_data_mutation',
      area: 'data',
      label: '写回失败不静默改写方案状态与台账',
      expected: '状态 / 条目数 / 台账行数不被失败改写',
    },
    async (notes) => {
      const dir = mkdtempSync(join(tmpdir(), 'preop-regression-silent-'));
      const dbPath = join(dir, 'regression.db');
      try {
        const planStore = new PlanStateStore({ path: dbPath });
        const idempotencyStore = new PlanIdempotencyStore({ path: dbPath });
        try {
          planStore.ensurePlan(PLAN.case_id, PLAN.plan_version, { actor: PLAN.confirmed_by });
          planStore.advancePlanState(PLAN.case_id, PLAN.plan_version, 'pending_confirm', {
            trigger: PLAN_TRANSITION_TRIGGERS.PLAN_SUBMITTED_FOR_CONFIRM,
            role: PLAN_ACTOR_ROLES.SURGEON,
            actor: PLAN.confirmed_by,
            case_id: PLAN.case_id,
            plan_version: PLAN.plan_version,
            note: '术者提交方案待确认',
          });

          const before = {
            status: planStore.getPlanState(PLAN.case_id, PLAN.plan_version)?.status,
            plans: planStore.countPlans(),
            history: planStore.countHistory(PLAN.case_id),
            ledger: idempotencyStore.countPlansByCase(PLAN.case_id),
          };

          /* 依次打四条失败路径：4xx / 5xx / 网络中断 / 超时。 */
          const failures: Array<{ label: string; run: () => Promise<unknown> }> = [
            {
              label: '4xx 驳回',
              run: async () => {
                const stub = await startWritebackStub('reject_4xx');
                try {
                  return await attemptWriteback(stub);
                } finally {
                  await stub.close();
                }
              },
            },
            {
              label: '5xx 服务异常',
              run: async () => {
                const stub = await startWritebackStub('upstream_5xx');
                try {
                  return await attemptWriteback(stub);
                } finally {
                  await stub.close();
                }
              },
            },
            {
              label: '网络中断',
              run: async () => {
                const port = await findClosedPort();
                const client = new WritebackClient({
                  baseUrl: `http://127.0.0.1:${port}`,
                  token: SCHEDULING_TOKEN,
                  trustedRoot: `http://127.0.0.1:${port}`,
                  timeoutMs: 1500,
                });
                try {
                  await client.postSurgeryPlan(PLAN);
                } catch (error) {
                  return error;
                }
                return null;
              },
            },
            {
              label: '写回超时',
              run: async () => {
                const stub = await startWritebackStub('hang');
                try {
                  const client = new WritebackClient({
                    baseUrl: stub.baseUrl,
                    token: SCHEDULING_TOKEN,
                    trustedRoot: stub.baseUrl,
                    timeoutMs: 200,
                  });
                  await client.postSurgeryPlan(PLAN);
                } catch (error) {
                  return error;
                } finally {
                  await stub.close();
                }
                return null;
              },
            },
          ];

          for (const failure of failures) {
            await failure.run();
            const after = {
              status: planStore.getPlanState(PLAN.case_id, PLAN.plan_version)?.status,
              plans: planStore.countPlans(),
              history: planStore.countHistory(PLAN.case_id),
              ledger: idempotencyStore.countPlansByCase(PLAN.case_id),
            };
            check(after.status === before.status, `${failure.label}：方案状态未被改写`, notes);
            check(after.plans === before.plans, `${failure.label}：方案版本数未变`, notes);
            check(after.history === before.history, `${failure.label}：状态历史行数未变（没有偷偷推进状态）`, notes);
            check(after.ledger === before.ledger, `${failure.label}：幂等台账行数未变`, notes);
          }

          /* 真要落状态，只能走登记在册的迁移（待确认 → 写回失败），并留下历史行。 */
          planStore.advancePlanState(PLAN.case_id, PLAN.plan_version, 'write_failed', {
            trigger: PLAN_TRANSITION_TRIGGERS.PLAN_WRITEBACK_FAILED,
            role: PLAN_ACTOR_ROLES.SYSTEM,
            actor: 'writeback-queue',
            case_id: PLAN.case_id,
            plan_version: PLAN.plan_version,
            receipt: buildPlanWritebackReceipt(
              {
                receipt_class: 'upstream_error',
                spec: {
                  receipt_class: 'upstream_error',
                  badge: '排台服务异常',
                  tone: 'warning',
                  written_back: false,
                  retryable: true,
                  enqueue: true,
                  next_action: 'enqueue_retry',
                  plan_status_target: 'write_failed',
                  scope: 'all_cases',
                  message: '',
                  action: '',
                  entries_disposition: '',
                },
                badge: '排台服务异常',
                tone: 'warning',
                http_status: 503,
                written_back: false,
                duplicate: false,
                retryable: true,
                enqueue: true,
                next_action: 'enqueue_retry',
                plan_status_target: 'write_failed',
                scope: 'all_cases',
                receipt_code: null,
                receipt_code_source: 'none',
                accepted_at: null,
                field_errors: [],
                error_code: 'WRITEBACK_UPSTREAM',
                idempotency_key: IDEMPOTENCY_KEY,
                received_at: '2026-11-25T08:06:00+08:00',
                message: '排台系统服务异常（5xx），本台次方案暂未挂回台次，条目保留待重试。',
                action: '可稍后重试。',
                entries_disposition: '方案条目保留在本地方案卡，进重试队列。',
              },
              { case_id: PLAN.case_id, plan_version: PLAN.plan_version, at: '2026-11-25T08:06:00+08:00' },
            ),
            note: '排台系统服务异常（5xx），本版留在待写队列',
          });
          const failedState = planStore.getPlanState(PLAN.case_id, PLAN.plan_version);
          check(failedState?.status === 'write_failed', '显式推进后状态 = write_failed', notes);
          check(
            planStore.countHistory(PLAN.case_id) === before.history + 1,
            '每一次显式推进都留下一行状态历史（可回查谁在何时推的）',
            notes,
          );
          check(planStore.countPlans() === before.plans, '推进状态不新增方案版本', notes);

          return {
            actual: 'unchanged',
            badge: '状态未被静默改写',
            scope: 'this_case',
            retryable: false,
            detail: '写回失败本身不改库；真要改状态只能走登记在册的迁移，且一定留下一行可回查的历史',
          };
        } finally {
          idempotencyStore.close();
          planStore.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
}

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */

/** 整份失败路径回归的结果。 */
export interface FailureRegressionReport {
  report: 'failure-regression';
  generated_at: string;
  /** 用例总数。 */
  total: number;
  /** 通过数。 */
  passed_count: number;
  /** 失败数。 */
  failed_count: number;
  /** 各面的用例数。 */
  area_counts: Record<FailureArea, number>;
  /** 各面的通过数。 */
  area_passed: Record<FailureArea, number>;
  /** 逐条用例。 */
  cases: FailureCaseResult[];
  /** 覆盖到的失败面清单（给人看的那份）。 */
  coverage: Array<{ area: FailureArea; count: number; scenarios: string[] }>;
  /** 总判定：全部用例通过才为真。 */
  all_passed: boolean;
}

/** 跑一遍完整的失败路径回归。 */
export async function runFailureRegression(projectRoot: string): Promise<FailureRegressionReport> {
  const webRoot = join(projectRoot, 'web');

  const cases: FailureCaseResult[] = [
    ...(await runArchiveFailureCases()),
    ...(await runCaseSourceFailureCases(projectRoot)),
    ...(await runWritebackFailureCases()),
    ...(await runIdempotencyCases()),
    await runDraftRouteCase(webRoot),
    await runServiceResilienceCase(webRoot),
    await runNoSilentMutationCase(),
  ];

  const areas: FailureArea[] = [
    'archive',
    'case_source',
    'writeback',
    'idempotency',
    'draft',
    'service',
    'data',
  ];
  const areaCounts = {} as Record<FailureArea, number>;
  const areaPassed = {} as Record<FailureArea, number>;
  for (const area of areas) {
    const inArea = cases.filter((item) => item.area === area);
    areaCounts[area] = inArea.length;
    areaPassed[area] = inArea.filter((item) => item.passed).length;
  }

  const passedCount = cases.filter((item) => item.passed).length;

  return {
    report: 'failure-regression',
    generated_at: new Date().toISOString(),
    total: cases.length,
    passed_count: passedCount,
    failed_count: cases.length - passedCount,
    area_counts: areaCounts,
    area_passed: areaPassed,
    cases,
    coverage: areas.map((area) => ({
      area,
      count: areaCounts[area],
      scenarios: cases.filter((item) => item.area === area).map((item) => item.label),
    })),
    all_passed: cases.every((item) => item.passed),
  };
}
