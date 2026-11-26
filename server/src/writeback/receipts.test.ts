/**
 * 写回回执分类的表驱动测试。
 *
 * 这个模块的验收标准只有一条：**分类错了，界面就会显示「已挂回台次」而排台上没有这份方案**。
 * 所以测试不只测「分得对不对」，还测「分完之后状态机会不会照着动」——
 * 每一条分类都要走一遍 `domain/planState.ts` 的真实迁移，断言：
 * 只有真正落库的那两类能推到「已写回」，其余每一类都推不动。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { WritebackClient } from './client.ts';
import { WritebackError } from './errors.ts';
import {
  WRITEBACK_RECEIPT_CLASSES,
  WRITEBACK_RECEIPT_CLASS_SPECS,
  buildPlanWritebackReceipt,
  classifyWritebackError,
  classifyWritebackResponse,
  classifyWritebackResult,
  classifyWritebackTransport,
  describeWritebackReceiptTable,
  formatFieldErrorsForDisplay,
  readFieldErrorsFromBody,
  readFieldErrorsFromText,
} from './receipts.ts';
import type { WritebackReceiptClass } from './receipts.ts';
import { PlanStateError, transitionPlan } from '../domain/planState.ts';

const CASE_ID = 'TK20261124001';
const PLAN_VERSION = 1;
const IDEMPOTENCY_KEY = `plan/${CASE_ID}/${PLAN_VERSION}`;
const RECEIVED_AT = '2026-11-24T09:12:00+08:00';

const CONTEXT = { case_id: CASE_ID, plan_version: PLAN_VERSION, idempotency_key: IDEMPOTENCY_KEY };

/** 排台侧受理成功的响应体。 */
const ACCEPTED_BODY = JSON.stringify({
  receipt_code: 'RC-20261124-0073',
  accepted_at: '2026-11-24T09:11:58+08:00',
});

/** 排台侧逐字段驳回的响应体。 */
const REJECTED_BODY = JSON.stringify({
  errors: [
    { field: 'entries[0].frame_number', reason: '层号超出序列声明的切片数' },
    { field: 'entries[1].value', reason: '数值必须大于 0' },
  ],
});

interface ClassificationCase {
  /** 用例名。 */
  name: string;
  /** 原始结果。 */
  outcome: Parameters<typeof classifyWritebackResponse>[0];
  /** 期望的回执分类。 */
  expected_class: WritebackReceiptClass;
  /** 期望的下一步动作。 */
  expected_next_action: string;
  /** 期望是否已挂回台次。 */
  expected_written_back: boolean;
  /** 期望是否可重试。 */
  expected_retryable: boolean;
  /** 期望是否进重试队列。 */
  expected_enqueue: boolean;
  /** 期望的方案状态推进目标。 */
  expected_plan_status_target: string | null;
  /** 期望的徽标（子串）。 */
  expected_badge: string;
}

/**
 * 表驱动用例：每个响应码一条，断言分类结果与后续动作。
 *
 * 「后续动作」在这里指三件事：界面徽标、队列去向、方案状态推进目标。
 */
const CLASSIFICATION_CASES: ClassificationCase[] = [
  {
    name: '2xx 且带回执号 → 已挂回台次',
    outcome: { status: 201, bodyText: ACCEPTED_BODY, received_at: RECEIVED_AT },
    expected_class: 'accepted',
    expected_next_action: 'mark_written_back',
    expected_written_back: true,
    expected_retryable: false,
    expected_enqueue: false,
    expected_plan_status_target: 'written_back',
    expected_badge: '已挂回台次',
  },
  {
    name: '2xx 但没有回执号 → 不算已挂回，进队列重投',
    outcome: { status: 200, bodyText: JSON.stringify({ accepted_at: '2026-11-24T09:11:58+08:00' }), received_at: RECEIVED_AT },
    expected_class: 'accepted_without_receipt',
    expected_next_action: 'enqueue_retry',
    expected_written_back: false,
    expected_retryable: true,
    expected_enqueue: true,
    expected_plan_status_target: null,
    expected_badge: '回执缺失',
  },
  {
    name: '409 幂等冲突 → 视为已写回，返回首次结果',
    outcome: { status: 409, bodyText: ACCEPTED_BODY, received_at: RECEIVED_AT },
    expected_class: 'duplicate',
    expected_next_action: 'return_first_result',
    expected_written_back: true,
    expected_retryable: false,
    expected_enqueue: false,
    expected_plan_status_target: 'written_back',
    expected_badge: '幂等冲突',
  },
  {
    name: '422 逐字段驳回 → 条目保留等人改',
    outcome: { status: 422, bodyText: REJECTED_BODY, received_at: RECEIVED_AT },
    expected_class: 'rejected',
    expected_next_action: 'hold_for_manual_fix',
    expected_written_back: false,
    expected_retryable: false,
    expected_enqueue: false,
    expected_plan_status_target: 'write_failed',
    expected_badge: '写回被驳回',
  },
  {
    name: '401 认证失败 → 4xx 分类但不进队列',
    outcome: { status: 401, bodyText: JSON.stringify({ message: '令牌已过期' }), received_at: RECEIVED_AT },
    expected_class: 'rejected',
    expected_next_action: 'hold_for_manual_fix',
    expected_written_back: false,
    expected_retryable: false,
    expected_enqueue: false,
    expected_plan_status_target: 'write_failed',
    expected_badge: '写回被驳回',
  },
  {
    name: '5xx 排台服务异常 → 进重试队列',
    outcome: { status: 503, bodyText: JSON.stringify({ message: '排台服务维护中' }), received_at: RECEIVED_AT },
    expected_class: 'upstream_error',
    expected_next_action: 'enqueue_retry',
    expected_written_back: false,
    expected_retryable: true,
    expected_enqueue: true,
    expected_plan_status_target: 'write_failed',
    expected_badge: '排台服务异常',
  },
  {
    name: '302 意料之外的响应码 → 不进队列',
    outcome: { status: 302, bodyText: '', received_at: RECEIVED_AT },
    expected_class: 'unknown_response',
    expected_next_action: 'hold_for_manual_fix',
    expected_written_back: false,
    expected_retryable: false,
    expected_enqueue: false,
    expected_plan_status_target: 'write_failed',
    expected_badge: '回执异常',
  },
];

test('表驱动：每个响应码分到正确的回执分类与后续动作', () => {
  for (const item of CLASSIFICATION_CASES) {
    const result = classifyWritebackResponse(item.outcome, CONTEXT);

    assert.equal(result.receipt_class, item.expected_class, `${item.name}：分类不符`);
    assert.equal(result.next_action, item.expected_next_action, `${item.name}：后续动作不符`);
    assert.equal(result.written_back, item.expected_written_back, `${item.name}：已挂回标志不符`);
    assert.equal(result.retryable, item.expected_retryable, `${item.name}：可重试标志不符`);
    assert.equal(result.enqueue, item.expected_enqueue, `${item.name}：队列去向不符`);
    assert.equal(result.plan_status_target, item.expected_plan_status_target, `${item.name}：状态目标不符`);
    assert.ok(
      result.badge.includes(item.expected_badge),
      `${item.name}：徽标「${result.badge}」未包含「${item.expected_badge}」`,
    );
    assert.equal(result.http_status, item.outcome.status, `${item.name}：状态码未透传`);
    assert.equal(result.idempotency_key, IDEMPOTENCY_KEY, `${item.name}：幂等键未透传`);
  }
});

test('网络中断与超时归到 network_interrupted，可重试且进队列', () => {
  for (const code of ['WRITEBACK_TIMEOUT', 'WRITEBACK_NETWORK', 'WRITEBACK_ABORTED'] as const) {
    const result = classifyWritebackTransport({ code, received_at: RECEIVED_AT }, CONTEXT);
    assert.equal(result.receipt_class, 'network_interrupted', `${code}：分类不符`);
    assert.equal(result.http_status, 0, `${code}：网络中断没有状态码，应记 0`);
    assert.equal(result.written_back, false, `${code}：没拿到回执不得算已挂回`);
    assert.equal(result.retryable, true, `${code}：网络中断应可重试`);
    assert.equal(result.enqueue, true, `${code}：网络中断应进重试队列`);
    assert.equal(result.next_action, 'enqueue_retry', `${code}：后续动作不符`);
    assert.equal(result.plan_status_target, 'write_failed', `${code}：状态目标不符`);
    assert.equal(result.error_code, code, `${code}：错误码未透传`);
  }
});

test('4xx 逐字段回报：字段名与原因逐条解析，不做笼统提示', () => {
  const result = classifyWritebackResponse({ status: 422, bodyText: REJECTED_BODY, received_at: RECEIVED_AT }, CONTEXT);

  assert.equal(result.receipt_class, 'rejected');
  assert.equal(result.field_errors.length, 2, '两条驳回原因应逐条回报');
  assert.equal(result.field_errors[0]?.field, 'entries[0].frame_number');
  assert.match(result.field_errors[0]?.reason ?? '', /切片数/);
  assert.equal(result.field_errors[1]?.field, 'entries[1].value');
  assert.match(result.field_errors[1]?.reason ?? '', /大于 0/);

  const lines = formatFieldErrorsForDisplay(result.field_errors);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], 'entries[0].frame_number：层号超出序列声明的切片数');
});

test('4xx 响应体不是 JSON：退一档回报「请求整体」，不装作没有问题', () => {
  const result = classifyWritebackResponse(
    { status: 400, bodyText: '<html><body>Bad Request</body></html>', received_at: RECEIVED_AT },
    CONTEXT,
  );
  assert.equal(result.receipt_class, 'rejected');
  assert.equal(result.field_errors.length, 1);
  assert.equal(result.field_errors[0]?.field, '');
  assert.match(result.field_errors[0]?.reason ?? '', /Bad Request/);
  assert.deepEqual(formatFieldErrorsForDisplay(result.field_errors), [
    '请求整体：<html><body>Bad Request</body></html>',
  ]);
});

test('4xx 报错体的三种写法都能解析出字段级原因', () => {
  // 列表写法
  assert.deepEqual(
    readFieldErrorsFromBody({ errors: [{ field: 'a', reason: '甲' }] }),
    [{ field: 'a', reason: '甲' }],
  );
  // 映射写法
  assert.deepEqual(
    readFieldErrorsFromBody({ errors: { 'entries[0].value': '数值必须大于 0' } }),
    [{ field: 'entries[0].value', reason: '数值必须大于 0' }],
  );
  // 单条写法
  assert.deepEqual(
    readFieldErrorsFromBody({ error: { field: 'case_id', message: '台次号缺失' } }),
    [{ field: 'case_id', reason: '台次号缺失' }],
  );
  // 整体写法
  assert.deepEqual(readFieldErrorsFromBody({ message: '方案缺台次号' }), [
    { field: '', reason: '方案缺台次号' },
  ]);
  // 中文列名写法
  assert.deepEqual(readFieldErrorsFromBody({ 错误: [{ 字段: '病例号', 原因: '台次号缺失' }] }), [
    { field: '病例号', reason: '台次号缺失' },
  ]);
  // 不是 JSON 的响应体
  assert.equal(readFieldErrorsFromText('boom').length, 1);
  // 空响应体
  assert.deepEqual(readFieldErrorsFromText(''), []);
});

test('409：视为已写回、不新建、不报错，台次徽标转「已挂回」', () => {
  const result = classifyWritebackResponse({ status: 409, bodyText: ACCEPTED_BODY, received_at: RECEIVED_AT }, CONTEXT);

  assert.equal(result.receipt_class, 'duplicate');
  assert.equal(result.written_back, true);
  assert.equal(result.duplicate, true);
  assert.equal(result.next_action, 'return_first_result');
  assert.equal(result.tone, 'success');
  assert.match(result.badge, /已挂回台次/);
  assert.equal(result.plan_status_target, 'written_back');
  assert.equal(result.receipt_code, 'RC-20261124-0073');
  assert.equal(result.receipt_code_source, 'scheduling');
  assert.equal(result.error_code, null, '409 是幂等冲突不是错误，不该带错误码');
});

test('409 排台侧没带回执号：按幂等键合成一个，并标明是本地合成的', () => {
  const result = classifyWritebackResponse({ status: 409, bodyText: '{}', received_at: RECEIVED_AT }, CONTEXT);

  assert.equal(result.receipt_class, 'duplicate');
  assert.equal(result.written_back, true);
  assert.equal(result.receipt_code, `DUP-${IDEMPOTENCY_KEY}`);
  assert.equal(result.receipt_code_source, 'synthesized');
});

test('2xx 没有回执号：不算已挂回，条目保留并按同一幂等键重投', () => {
  const result = classifyWritebackResponse(
    { status: 200, bodyText: JSON.stringify({ ok: true }), received_at: RECEIVED_AT },
    CONTEXT,
  );

  assert.equal(result.receipt_class, 'accepted_without_receipt');
  assert.equal(result.written_back, false);
  assert.equal(result.receipt_code, null);
  assert.equal(result.receipt_code_source, 'none');
  assert.equal(result.plan_status_target, null, '没有回执码时不得推进方案状态');
  assert.equal(result.enqueue, true);
  assert.equal(result.retryable, true);
  assert.match(result.entries_disposition, /保留/);
  assert.match(result.action, /同一幂等键/);
});

test('不变量：任何分支都不会把没落库的方案置为「已写回」', () => {
  for (const receiptClass of WRITEBACK_RECEIPT_CLASSES) {
    const spec = WRITEBACK_RECEIPT_CLASS_SPECS[receiptClass];

    // 分类口径自洽：没写成已挂回，就不许把状态目标指向 written_back。
    if (!spec.written_back) {
      assert.notEqual(
        spec.plan_status_target,
        'written_back',
        `${receiptClass}：未标已挂回却把状态目标指向 written_back`,
      );
    }

    // 逐类走一遍真实的状态机迁移：只有真落库的那两类能推到「已写回」。
    const classification = buildClassificationFor(receiptClass);
    const receipt = buildPlanWritebackReceipt(classification, {
      case_id: CASE_ID,
      plan_version: PLAN_VERSION,
    });

    if (spec.written_back) {
      assert.ok(receipt, `${receiptClass}：已挂回分类必须产出回执`);
      const moved = transitionPlan('pending_confirm', 'written_back', {
        trigger: 'plan_writeback_succeeded',
        role: 'system',
        actor: 'WB-QUEUE',
        case_id: CASE_ID,
        plan_version: PLAN_VERSION,
        receipt,
        confirmed_by: 'D0017',
        confirmed_at: RECEIVED_AT,
      });
      assert.equal(moved.to, 'written_back', `${receiptClass}：应当能推到「已写回」`);
      continue;
    }

    // 没落库的分类：一律推不到「已写回」。
    if (receipt === null) {
      // 没有回执 → 状态机拿不到凭据，方案只能留在「待确认」。
      assert.equal(classification.plan_status_target, null, `${receiptClass}：无回执时不得推进状态`);
      continue;
    }
    assert.throws(
      () =>
        transitionPlan('pending_confirm', 'written_back', {
          trigger: 'plan_writeback_succeeded',
          role: 'system',
          actor: 'WB-QUEUE',
          case_id: CASE_ID,
          plan_version: PLAN_VERSION,
          receipt,
          confirmed_by: 'D0017',
          confirmed_at: RECEIVED_AT,
        }),
      (error: unknown) => {
        assert.ok(error instanceof PlanStateError, `${receiptClass}：应抛 PlanStateError`);
        assert.ok(
          error.code === 'PLAN_RECEIPT_REJECTED' || error.code === 'PLAN_RECEIPT_MISSING',
          `${receiptClass}：拒绝原因应是回执闸口，实际是 ${error.code}`,
        );
        return true;
      },
      `${receiptClass}：不得推到「已写回」`,
    );
  }
});

test('失败分类能推到「写回失败」，条目保留不丢', () => {
  for (const receiptClass of ['rejected', 'upstream_error', 'network_interrupted', 'unknown_response', 'not_sent'] as const) {
    const classification = buildClassificationFor(receiptClass);
    const receipt = buildPlanWritebackReceipt(classification, {
      case_id: CASE_ID,
      plan_version: PLAN_VERSION,
    });
    assert.ok(receipt, `${receiptClass}：失败分类应产出失败回执`);
    assert.ok(receipt.receipt_code.startsWith('ERR-'), `${receiptClass}：失败回执号口径应为 ERR-*`);

    const moved = transitionPlan('pending_confirm', 'write_failed', {
      trigger: 'plan_writeback_failed',
      role: 'system',
      actor: 'WB-QUEUE',
      case_id: CASE_ID,
      plan_version: PLAN_VERSION,
      receipt,
    });
    assert.equal(moved.to, 'write_failed', `${receiptClass}：应当落到「写回失败」`);
    assert.match(
      WRITEBACK_RECEIPT_CLASS_SPECS[receiptClass].entries_disposition,
      /保留/,
      `${receiptClass}：条目去向必须写明保留`,
    );
  }
});

test('成功回执不得被记成失败回执（状态机闸口）', () => {
  const classification = buildClassificationFor('accepted');
  const receipt = buildPlanWritebackReceipt(classification, {
    case_id: CASE_ID,
    plan_version: PLAN_VERSION,
  });
  assert.ok(receipt);
  assert.throws(
    () =>
      transitionPlan('pending_confirm', 'write_failed', {
        trigger: 'plan_writeback_failed',
        role: 'system',
        actor: 'WB-QUEUE',
        case_id: CASE_ID,
        plan_version: PLAN_VERSION,
        receipt,
      }),
    (error: unknown) => {
      assert.ok(error instanceof PlanStateError);
      assert.equal(error.code, 'PLAN_RECEIPT_REJECTED');
      return true;
    },
  );
});

test('请求没发出去的写回：归到 not_sent，不进队列，等人先修配置', () => {
  const classification = classifyWritebackError(
    new WritebackError('WRITEBACK_CONFIG', { message: '未配置 OR_SCHEDULING_BASE_URL' }),
    CONTEXT,
  );
  assert.equal(classification.receipt_class, 'not_sent');
  assert.equal(classification.written_back, false);
  assert.equal(classification.enqueue, false);
  assert.equal(classification.retryable, false);
  assert.equal(classification.next_action, 'hold_for_manual_fix');
  assert.equal(classification.http_status, 0);
  assert.match(classification.entries_disposition, /保留/);
});

test('写回客户端的真实结果经分类后与直接分类一致', () => {
  const fromResponse = classifyWritebackResponse(
    { status: 201, bodyText: ACCEPTED_BODY, received_at: RECEIVED_AT },
    CONTEXT,
  );
  const fromResult = classifyWritebackResult(
    {
      http_status: 201,
      receipt_code: 'RC-20261124-0073',
      accepted_at: '2026-11-24T09:11:58+08:00',
      body: JSON.parse(ACCEPTED_BODY),
    },
    CONTEXT,
  );
  assert.equal(fromResult.receipt_class, fromResponse.receipt_class);
  assert.equal(fromResult.receipt_code, fromResponse.receipt_code);
  assert.equal(fromResult.written_back, true);
});

test('分类口径表完整：8 类逐条登记，徽标与动作不许留空', () => {
  const table = describeWritebackReceiptTable();
  assert.equal(table.classes.length, 8);
  assert.equal(table.triggers.length, 8);

  const writtenBackClasses = table.classes.filter((item) => item.written_back).map((item) => item.receipt_class);
  assert.deepEqual(writtenBackClasses.sort(), ['accepted', 'duplicate'], '只有真落库的两类可标已挂回');

  for (const item of table.classes) {
    assert.ok(item.badge.trim() !== '', `${item.receipt_class}：徽标不许为空`);
    assert.ok(item.message.trim() !== '', `${item.receipt_class}：说明不许为空`);
    assert.ok(item.action.trim() !== '', `${item.receipt_class}：建议动作不许为空`);
    assert.ok(item.entries_disposition.trim() !== '', `${item.receipt_class}：条目去向不许为空`);
    assert.ok(
      item.entries_disposition.includes('保留') || item.written_back,
      `${item.receipt_class}：条目去向必须写明保留`,
    );
  }
});

test('端到端：经真实写回客户端打到本地排台替身，分类结果逐码断言', async () => {
  const scenarios: Array<{
    name: string;
    status: number;
    body: unknown;
    expected_class: WritebackReceiptClass;
    expected_written_back: boolean;
  }> = [
    { name: '201 已受理', status: 201, body: JSON.parse(ACCEPTED_BODY), expected_class: 'accepted', expected_written_back: true },
    { name: '409 幂等冲突', status: 409, body: JSON.parse(ACCEPTED_BODY), expected_class: 'duplicate', expected_written_back: true },
    { name: '422 逐字段驳回', status: 422, body: JSON.parse(REJECTED_BODY), expected_class: 'rejected', expected_written_back: false },
    { name: '503 排台服务异常', status: 503, body: { message: '维护中' }, expected_class: 'upstream_error', expected_written_back: false },
  ];

  for (const scenario of scenarios) {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        res.writeHead(scenario.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(scenario.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const client = new WritebackClient({ baseUrl, token: 'token-for-test' });
      const plan = {
        case_id: CASE_ID,
        encounter_no: 'ZY20261124001',
        plan_version: PLAN_VERSION,
        status: 'pending_confirm',
        confirmed_by: 'D0017',
        confirmed_at: RECEIVED_AT,
        entries: [
          {
            param_name: '病灶长径',
            value: 88,
            unit: 'mm',
            tool_name: 'length',
            series_instance_uid: '1.2.840.2',
            sop_instance_uid: '1.2.840.3',
            frame_number: 12,
            granularity: 'instance',
          },
        ],
      };

      let classification = null as ReturnType<typeof classifyWritebackResult> | null;
      try {
        const result = await client.postSurgeryPlan(plan);
        classification = classifyWritebackResult(result, CONTEXT);
      } catch (error) {
        classification = classifyWritebackError(error, CONTEXT);
      }

      assert.ok(classification, `${scenario.name}：应得出分类`);
      assert.equal(classification.receipt_class, scenario.expected_class, `${scenario.name}：分类不符`);
      assert.equal(classification.written_back, scenario.expected_written_back, `${scenario.name}：已挂回标志不符`);
      assert.equal(classification.http_status, scenario.status, `${scenario.name}：状态码未透传`);
      if (scenario.status === 422) {
        assert.equal(classification.field_errors.length, 2, `${scenario.name}：驳回原因应逐条回报`);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

test('端到端：连不上排台系统归到 network_interrupted，不得显示已挂回', async () => {
  // 先占一个端口再立刻释放，用它当「连不上的地址」。
  const probe = createServer(() => {});
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address() as AddressInfo;
  const deadUrl = `http://127.0.0.1:${address.port}`;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const client = new WritebackClient({ baseUrl: deadUrl, token: 'token-for-test', timeoutMs: 2000 });
  let classification = null as ReturnType<typeof classifyWritebackError> | null;
  try {
    await client.postSurgeryPlan({
      case_id: CASE_ID,
      encounter_no: 'ZY20261124001',
      plan_version: PLAN_VERSION,
      status: 'pending_confirm',
      confirmed_by: 'D0017',
      confirmed_at: RECEIVED_AT,
      entries: [
        {
          param_name: '病灶长径',
          value: 88,
          unit: 'mm',
          tool_name: 'length',
          series_instance_uid: '1.2.840.2',
          sop_instance_uid: '1.2.840.3',
          frame_number: 12,
          granularity: 'instance',
        },
      ],
    });
  } catch (error) {
    classification = classifyWritebackError(error, CONTEXT);
  }

  assert.ok(classification, '连不上时应得出分类');
  assert.equal(classification.receipt_class, 'network_interrupted');
  assert.equal(classification.written_back, false);
  assert.equal(classification.retryable, true);
  assert.equal(classification.enqueue, true);
  assert.equal(classification.http_status, 0);
});

/** 造一个指定分类的分类结果（用于不变量测试逐类走一遍）。 */
function buildClassificationFor(receiptClass: WritebackReceiptClass) {
  switch (receiptClass) {
    case 'accepted':
      return classifyWritebackResponse({ status: 201, bodyText: ACCEPTED_BODY, received_at: RECEIVED_AT }, CONTEXT);
    case 'accepted_without_receipt':
      return classifyWritebackResponse({ status: 200, bodyText: '{}', received_at: RECEIVED_AT }, CONTEXT);
    case 'duplicate':
      return classifyWritebackResponse({ status: 409, bodyText: ACCEPTED_BODY, received_at: RECEIVED_AT }, CONTEXT);
    case 'rejected':
      return classifyWritebackResponse({ status: 422, bodyText: REJECTED_BODY, received_at: RECEIVED_AT }, CONTEXT);
    case 'upstream_error':
      return classifyWritebackResponse({ status: 503, bodyText: '{}', received_at: RECEIVED_AT }, CONTEXT);
    case 'network_interrupted':
      return classifyWritebackTransport({ code: 'WRITEBACK_NETWORK', received_at: RECEIVED_AT }, CONTEXT);
    case 'unknown_response':
      return classifyWritebackResponse({ status: 302, bodyText: '', received_at: RECEIVED_AT }, CONTEXT);
    case 'not_sent':
      return classifyWritebackError(new WritebackError('WRITEBACK_CONFIG'), CONTEXT);
    default: {
      const exhaustive: never = receiptClass;
      throw new Error(`未知回执分类：${String(exhaustive)}`);
    }
  }
}
