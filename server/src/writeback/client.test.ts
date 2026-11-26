import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { buildSchedulingAuthHeaders, isTrustedSchedulingUrl } from './auth.ts';
import { WRITEBACK_BODY_FIELDS, WRITEBACK_ENTRY_FIELDS, buildWritebackRequestPlan } from './body.ts';
import { WritebackClient } from './client.ts';
import { WritebackError, describeWritebackError } from './errors.ts';
import { normalizePlanPayload } from './fieldAliases.ts';
import { createJsonLogger } from '../observability/logger.ts';

const TOKEN = 'scheduling-token-do-not-log';

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** 起一个本地排台替身：真实 HTTP，验证真实请求头、真实请求体与真实状态码处理。 */
async function startScheduling(
  handler: (
    req: { url: string; method: string },
    res: Parameters<Parameters<typeof createServer>[0]>[1],
  ) => void,
): Promise<{
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        url: req.url ?? '',
        method: req.method ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      handler(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function jsonHandler(payload: unknown, status = 200) {
  return (
    _req: { url: string; method: string },
    res: Parameters<Parameters<typeof createServer>[0]>[1],
  ): void => {
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  };
}

/** 英文列名的方案对象（院内接口给的样子）。 */
const ENGLISH_PLAN = {
  case_id: 'TK20261124001',
  encounter_no: 'ZY20261124001',
  plan_version: 1,
  status: 'pending_confirm',
  confirmed_by: 'D0017',
  confirmed_at: '2026-11-24T09:00:00+08:00',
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
    {
      param_name: '病灶短径',
      value: 60,
      unit: 'mm',
      tool_name: 'elliptical_roi',
      study_instance_uid: '1.2.840.1',
      series_instance_uid: '1.2.840.2',
      sop_instance_uid: null,
      frame_number: null,
      granularity: 'series',
      note: '缺层号',
    },
  ],
};

/** 中文列名的同一份方案（院内排台导出模板给的样子）。 */
const CHINESE_PLAN = {
  病例号: 'TK20261124001',
  住院号: 'ZY20261124001',
  方案版本: 1,
  方案状态: 'pending_confirm',
  确认人: 'D0017',
  确认时间: '2026-11-24T09:00:00+08:00',
  方案条目: [
    {
      参数名: '病灶长径',
      数值: 88,
      单位: 'mm',
      测量方式: 'length',
      检查UID: '1.2.840.1',
      序列UID: '1.2.840.2',
      实例UID: '1.2.840.3',
      层号: 12,
      证据粒度: 'instance',
      备注: '',
    },
    {
      参数名: '病灶短径',
      数值: 60,
      单位: 'mm',
      测量方式: 'elliptical_roi',
      检查UID: '1.2.840.1',
      序列UID: '1.2.840.2',
      实例UID: null,
      层号: null,
      证据粒度: 'series',
      备注: '缺层号',
    },
  ],
};

test('写回请求的 URL、请求头与请求体逐字段对齐写回契约', async () => {
  const scheduling = await startScheduling(
    jsonHandler({ receipt_code: 'RC-20261125-0011', accepted_at: '2026-11-25T10:00:00+08:00' }),
  );
  try {
    const client = new WritebackClient({ baseUrl: scheduling.baseUrl, token: TOKEN });
    const result = await client.postSurgeryPlan(ENGLISH_PLAN);

    assert.equal(scheduling.requests.length, 1);
    const request = scheduling.requests[0];
    assert.ok(request);
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/api/v1/surgery-plans');
    assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(request.headers['idempotency-key'], 'plan/TK20261124001/1');
    assert.equal(request.headers['content-type'], 'application/json');

    const body = JSON.parse(request.body) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), [...WRITEBACK_BODY_FIELDS].sort());
    assert.equal(body.case_id, 'TK20261124001');
    assert.equal(body.encounter_no, 'ZY20261124001');
    assert.equal(body.plan_version, 1);
    assert.equal(body.status, 'pending_confirm');
    assert.equal(body.confirmed_by, 'D0017');
    assert.equal(body.confirmed_at, '2026-11-24T09:00:00+08:00');

    const entries = body.entries as Array<Record<string, unknown>>;
    assert.equal(entries.length, 2);
    assert.deepEqual(Object.keys(entries[0] ?? {}).sort(), [...WRITEBACK_ENTRY_FIELDS].sort());
    assert.deepEqual(entries[0], {
      param_name: '病灶长径',
      value: 88,
      unit: 'mm',
      series_instance_uid: '1.2.840.2',
      sop_instance_uid: '1.2.840.3',
      frame_number: 12,
      granularity: 'instance',
    });
    assert.deepEqual(entries[1], {
      param_name: '病灶短径',
      value: 60,
      unit: 'mm',
      series_instance_uid: '1.2.840.2',
      sop_instance_uid: null,
      frame_number: null,
      granularity: 'series',
    });

    assert.equal(result.ok, true);
    assert.equal(result.duplicate, false);
    assert.equal(result.http_status, 200);
    assert.equal(result.receipt_code, 'RC-20261125-0011');
    assert.equal(result.accepted_at, '2026-11-25T10:00:00+08:00');
    assert.equal(result.idempotency_key, 'plan/TK20261124001/1');
  } finally {
    await scheduling.close();
  }
});

test('中文列名与英文列名归一后逐字段相等（写回结果完全一致）', () => {
  const english = buildWritebackRequestPlan(normalizePlanPayload(ENGLISH_PLAN));
  const chinese = buildWritebackRequestPlan(normalizePlanPayload(CHINESE_PLAN));
  assert.deepEqual(chinese.body, english.body);
  assert.equal(chinese.idempotency_key, english.idempotency_key);
  assert.deepEqual(chinese, english);

  // 归一后两端字段名都落到英文规范名。
  const normalized = normalizePlanPayload(CHINESE_PLAN);
  assert.equal(normalized.case_id, 'TK20261124001');
  assert.equal(normalized.encounter_no, 'ZY20261124001');
  assert.equal(normalized.plan_version, 1);
  assert.equal(normalized.entries.length, 2);
  assert.equal(normalized.entries[0]?.frame_number, 12);
  assert.equal(normalized.entries[1]?.frame_number, null);
});

test('中文列名写出去的请求体与英文列名写出去的请求体逐字段相等', async () => {
  const scheduling = await startScheduling(jsonHandler({ receipt_code: 'RC-CN-0001' }));
  try {
    const client = new WritebackClient({ baseUrl: scheduling.baseUrl, token: TOKEN });
    await client.postSurgeryPlan(CHINESE_PLAN);
    await client.postSurgeryPlan(ENGLISH_PLAN);
    assert.equal(scheduling.requests.length, 2);
    const first = scheduling.requests[0];
    const second = scheduling.requests[1];
    assert.ok(first && second);
    assert.equal(first.url, second.url);
    assert.equal(first.headers['idempotency-key'], second.headers['idempotency-key']);
    assert.deepEqual(JSON.parse(first.body), JSON.parse(second.body));
  } finally {
    await scheduling.close();
  }
});

test('幂等键取自方案对象的版本；请求体自带错键当场拒且不发请求', async () => {
  const scheduling = await startScheduling(jsonHandler({ receipt_code: 'RC-0001' }));
  try {
    const client = new WritebackClient({ baseUrl: scheduling.baseUrl, token: TOKEN });
    const wrongKey = { ...ENGLISH_PLAN, idempotency_key: 'plan/TK20261124001/9' };
    await assert.rejects(
      () => client.postSurgeryPlan(wrongKey),
      (error: unknown) => {
        assert.ok(error instanceof WritebackError);
        assert.equal(error.code, 'WRITEBACK_IDEMPOTENCY_KEY');
        assert.match(error.message, /plan\/TK20261124001\/1/);
        return true;
      },
    );
    assert.equal(scheduling.requests.length, 0);

    // 带对的键照常放行，且请求头用的就是它。
    const rightKey = { ...ENGLISH_PLAN, idempotency_key: 'plan/TK20261124001/1' };
    const result = await client.postSurgeryPlan(rightKey);
    assert.equal(result.idempotency_key, 'plan/TK20261124001/1');
    assert.equal(scheduling.requests[0]?.headers['idempotency-key'], 'plan/TK20261124001/1');
  } finally {
    await scheduling.close();
  }
});

test('认不出的字段当场拒，不静默丢字段', async () => {
  const scheduling = await startScheduling(jsonHandler({ receipt_code: 'RC-0001' }));
  try {
    const client = new WritebackClient({ baseUrl: scheduling.baseUrl, token: TOKEN });
    await assert.rejects(
      () => client.postSurgeryPlan({ ...ENGLISH_PLAN, 床位号: '12床' }),
      (error: unknown) => {
        assert.ok(error instanceof WritebackError);
        assert.equal(error.code, 'WRITEBACK_FIELD_UNKNOWN');
        assert.match(error.message, /床位号/);
        return true;
      },
    );
    assert.equal(scheduling.requests.length, 0);
  } finally {
    await scheduling.close();
  }
});

test('凭据只从环境变量读：未配置地址或令牌时不发请求', async () => {
  const previousBase = process.env.OR_SCHEDULING_BASE_URL;
  const previousToken = process.env.OR_SCHEDULING_TOKEN;
  delete process.env.OR_SCHEDULING_BASE_URL;
  delete process.env.OR_SCHEDULING_TOKEN;
  try {
    const client = new WritebackClient();
    await assert.rejects(
      () => client.postSurgeryPlan(ENGLISH_PLAN),
      (error: unknown) => {
        assert.ok(error instanceof WritebackError);
        assert.equal(error.code, 'WRITEBACK_CONFIG');
        assert.match(error.message, /OR_SCHEDULING_BASE_URL/);
        return true;
      },
    );

    process.env.OR_SCHEDULING_BASE_URL = 'http://127.0.0.1:9';
    const noTokenClient = new WritebackClient();
    await assert.rejects(
      () => noTokenClient.postSurgeryPlan(ENGLISH_PLAN),
      (error: unknown) => {
        assert.ok(error instanceof WritebackError);
        assert.equal(error.code, 'WRITEBACK_CONFIG');
        assert.match(error.message, /OR_SCHEDULING_TOKEN/);
        return true;
      },
    );
  } finally {
    if (previousBase === undefined) delete process.env.OR_SCHEDULING_BASE_URL;
    else process.env.OR_SCHEDULING_BASE_URL = previousBase;
    if (previousToken === undefined) delete process.env.OR_SCHEDULING_TOKEN;
    else process.env.OR_SCHEDULING_TOKEN = previousToken;
  }
});

test('请求日志里不出现令牌，只出现是否带凭据的布尔位', async () => {
  const scheduling = await startScheduling(jsonHandler({ receipt_code: 'RC-0001' }));
  const lines: string[] = [];
  const logger = createJsonLogger({
    stream: { write: (chunk: string) => lines.push(chunk) },
    level: 'debug',
  });
  try {
    const client = new WritebackClient({ baseUrl: scheduling.baseUrl, token: TOKEN, logger });
    await client.postSurgeryPlan(ENGLISH_PLAN);
    const text = lines.join('');
    assert.ok(!text.includes(TOKEN), '日志里不应出现令牌');
    assert.match(text, /writeback_request/);
    assert.match(text, /"authorized":true/);
    // 住院号（患者侧标识）不落日志；台次号是手术台次标识，幂等键里本就要带它。
    assert.ok(!text.includes('ZY20261124001'), '日志里不应出现住院号');
  } finally {
    await scheduling.close();
  }
});

test('401 / 403 / 4xx 逐字段驳回 / 5xx 各自映射到错误码', async () => {
  const unauthorized = await startScheduling(jsonHandler({ message: 'token expired' }, 401));
  try {
    const client = new WritebackClient({ baseUrl: unauthorized.baseUrl, token: TOKEN });
    await assert.rejects(
      () => client.postSurgeryPlan(ENGLISH_PLAN),
      (error: unknown) => {
        assert.ok(error instanceof WritebackError);
        assert.equal(error.code, 'WRITEBACK_UNAUTHORIZED');
        assert.equal(error.httpStatus, 401);
        assert.equal(describeWritebackError(error).degradation.scope, 'this_case');
        assert.match(describeWritebackError(error).degradation.entries_disposition, /保留/);
        return true;
      },
    );
  } finally {
    await unauthorized.close();
  }

  const forbidden = await startScheduling(jsonHandler({ message: 'no permission' }, 403));
  try {
    const client = new WritebackClient({ baseUrl: forbidden.baseUrl, token: TOKEN });
    await assert.rejects(
      () => client.postSurgeryPlan(ENGLISH_PLAN),
      (error: unknown) => {
        assert.ok(error instanceof WritebackError);
        assert.equal(error.code, 'WRITEBACK_FORBIDDEN');
        return true;
      },
    );
  } finally {
    await forbidden.close();
  }

  const rejected = await startScheduling(
    jsonHandler(
      { errors: [{ field: 'entries[0].frame_number', reason: '层号超出序列声明的切片数' }] },
      422,
    ),
  );
  try {
    const client = new WritebackClient({ baseUrl: rejected.baseUrl, token: TOKEN });
    await assert.rejects(
      () => client.postSurgeryPlan(ENGLISH_PLAN),
      (error: unknown) => {
        assert.ok(error instanceof WritebackError);
        assert.equal(error.code, 'WRITEBACK_REJECTED');
        assert.equal(error.fieldErrors.length, 1);
        assert.equal(error.fieldErrors[0]?.field, 'entries[0].frame_number');
        assert.match(error.fieldErrors[0]?.reason ?? '', /切片数/);
        return true;
      },
    );
  } finally {
    await rejected.close();
  }

  const upstream = await startScheduling(jsonHandler({ message: 'boom' }, 500));
  try {
    const client = new WritebackClient({ baseUrl: upstream.baseUrl, token: TOKEN });
    await assert.rejects(
      () => client.postSurgeryPlan(ENGLISH_PLAN),
      (error: unknown) => {
        assert.ok(error instanceof WritebackError);
        assert.equal(error.code, 'WRITEBACK_UPSTREAM');
        assert.equal(describeWritebackError(error).degradation.retryable, true);
        return true;
      },
    );
  } finally {
    await upstream.close();
  }
});

test('409 幂等冲突按「已写回」处理：不新建、不报错', async () => {
  const scheduling = await startScheduling(jsonHandler({ receipt_code: 'RC-FIRST-0001' }, 409));
  try {
    const client = new WritebackClient({ baseUrl: scheduling.baseUrl, token: TOKEN });
    const result = await client.postSurgeryPlan(ENGLISH_PLAN);
    assert.equal(result.ok, true);
    assert.equal(result.duplicate, true);
    assert.equal(result.http_status, 409);
    assert.equal(result.receipt_code, 'RC-FIRST-0001');
    assert.equal(result.idempotency_key, 'plan/TK20261124001/1');
  } finally {
    await scheduling.close();
  }
});

test('排台侧响应超时抛 WRITEBACK_TIMEOUT 而不是挂起', async () => {
  const slow = await startScheduling((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ receipt_code: 'RC-LATE' }));
    }, 2000);
  });
  try {
    const client = new WritebackClient({ baseUrl: slow.baseUrl, token: TOKEN, timeoutMs: 150 });
    await assert.rejects(
      () => client.postSurgeryPlan(ENGLISH_PLAN),
      (error: unknown) => {
        assert.ok(error instanceof WritebackError);
        assert.equal(error.code, 'WRITEBACK_TIMEOUT');
        assert.equal(describeWritebackError(error).degradation.retryable, true);
        return true;
      },
    );
  } finally {
    await slow.close();
  }
});

test('连不上排台侧归 WRITEBACK_NETWORK，条目保留不丢', async () => {
  const client = new WritebackClient({
    baseUrl: 'http://127.0.0.1:1',
    token: TOKEN,
    timeoutMs: 500,
  });
  await assert.rejects(
    () => client.postSurgeryPlan(ENGLISH_PLAN),
    (error: unknown) => {
      assert.ok(error instanceof WritebackError);
      assert.equal(error.code, 'WRITEBACK_NETWORK');
      assert.match(describeWritebackError(error).degradation.entries_disposition, /保留/);
      return true;
    },
  );
});

test('令牌只发给受信排台根内的地址', () => {
  assert.equal(isTrustedSchedulingUrl('http://127.0.0.1:9000/api/v1/surgery-plans', 'http://127.0.0.1:9000'), true);
  assert.equal(isTrustedSchedulingUrl('http://127.0.0.1:9000/api/v1/surgery-plans', 'http://127.0.0.1:9001'), false);
  assert.equal(isTrustedSchedulingUrl('http://127.0.0.1:9000/api/v1/surgery-plans', undefined), false);
  assert.equal(isTrustedSchedulingUrl('file:///etc/passwd', 'http://127.0.0.1:9000'), false);

  const trusted = buildSchedulingAuthHeaders('http://127.0.0.1:9000/api/v1/surgery-plans', {
    trustedRoot: 'http://127.0.0.1:9000',
    token: TOKEN,
  });
  assert.equal(trusted.Authorization, `Bearer ${TOKEN}`);

  const untrusted = buildSchedulingAuthHeaders('http://127.0.0.1:9001/api/v1/surgery-plans', {
    trustedRoot: 'http://127.0.0.1:9000',
    token: TOKEN,
  });
  assert.equal(untrusted.Authorization, undefined);
});

test('方案缺台次号 / 版本号非法时当场拒，不向排台侧发请求', () => {
  assert.throws(
    () => normalizePlanPayload({ ...ENGLISH_PLAN, case_id: '' }),
    (error: unknown) => {
      assert.ok(error instanceof WritebackError);
      assert.equal(error.code, 'WRITEBACK_PAYLOAD_INVALID');
      return true;
    },
  );
  assert.throws(
    () => normalizePlanPayload({ ...ENGLISH_PLAN, plan_version: 0 }),
    (error: unknown) => {
      assert.ok(error instanceof WritebackError);
      assert.equal(error.code, 'WRITEBACK_PAYLOAD_INVALID');
      return true;
    },
  );
  assert.throws(
    () => normalizePlanPayload({ ...ENGLISH_PLAN, entries: 'not-an-array' }),
    (error: unknown) => {
      assert.ok(error instanceof WritebackError);
      assert.equal(error.code, 'WRITEBACK_PAYLOAD_INVALID');
      return true;
    },
  );
});
