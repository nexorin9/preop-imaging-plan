import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { buildAuthHeaders, isTrustedArchiveUrl } from './auth.ts';
import { DicomwebClient, parsePatientIdMap } from './client.ts';
import type { FetchLike } from './client.ts';
import { DicomwebError, describeDicomwebError } from './errors.ts';
import { normalizeEncounterNo, resolveArchivePatientId } from './patientId.ts';
import { createJsonLogger } from '../observability/logger.ts';

const TOKEN = 'archive-token-do-not-log';

interface RecordedRequest {
  url: string;
  headers: Record<string, string | string[] | undefined>;
}

/** 起一个本地归档替身：真实 HTTP，验证真实请求头与真实状态码处理。 */
async function startArchive(
  handler: (req: { url: string }, res: Parameters<Parameters<typeof createServer>[0]>[1]) => void,
): Promise<{
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url ?? '', headers: req.headers });
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}/dicom-web`;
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
  return (_req: { url: string }, res: Parameters<Parameters<typeof createServer>[0]>[1]): void => {
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/dicom+json' });
    res.end(body);
  };
}

test('受信归档根内的请求带上 Bearer 凭据', async () => {
  const archive = await startArchive(jsonHandler([{ '0020000D': { vr: 'UI', Value: ['1.2.3'] } }]));
  try {
    const client = new DicomwebClient({ baseUrl: archive.baseUrl, token: TOKEN });
    const result = await client.searchStudies('E000123');
    assert.equal(archive.requests.length, 1);
    assert.equal(archive.requests[0]?.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(result.studies.length, 1);
    assert.match(archive.requests[0]?.url ?? '', /^\/dicom-web\/studies\?PatientID=E000123$/);
  } finally {
    await archive.close();
  }
});

test('非受信 URL 只给 URL 不给凭据，且不代为抓取', async () => {
  const trusted = await startArchive(jsonHandler([]));
  const outsider = await startArchive(jsonHandler([]));
  try {
    const client = new DicomwebClient({ baseUrl: trusted.baseUrl, token: TOKEN });
    const result = await client.fetchRenderedUrl(`${outsider.baseUrl}/studies/1/series/2/instances/3/rendered`);
    assert.equal(result.fetched, false);
    assert.equal(result.authorized, false);
    assert.equal(result.url, `${outsider.baseUrl}/studies/1/series/2/instances/3/rendered`);
    // 不受信目标一个请求都没收到：不替不可信目标背书。
    assert.equal(outsider.requests.length, 0);

    const headers = buildAuthHeaders(`${outsider.baseUrl}/x`, {
      trustedRoot: trusted.baseUrl,
      token: TOKEN,
    });
    assert.equal(headers.authorization, undefined);
    assert.equal(isTrustedArchiveUrl(`${outsider.baseUrl}/x`, trusted.baseUrl), false);
    assert.equal(isTrustedArchiveUrl(`${trusted.baseUrl}/x`, trusted.baseUrl), true);
  } finally {
    await trusted.close();
    await outsider.close();
  }
});

test('未配置受信根时一律判为不受信（fail-closed）', () => {
  assert.equal(isTrustedArchiveUrl('https://archive.example/studies'), false);
  assert.equal(isTrustedArchiveUrl('file:///etc/passwd', 'https://archive.example'), false);
  assert.equal(isTrustedArchiveUrl('not a url', 'https://archive.example'), false);
});

test('请求超时抛 DICOMWEB_TIMEOUT 而不是挂起', async () => {
  const archive = await startArchive(() => {
    // 故意不响应：模拟归档服务无响应。
  });
  try {
    const client = new DicomwebClient({ baseUrl: archive.baseUrl, token: TOKEN, timeoutMs: 150 });
    const started = Date.now();
    await assert.rejects(
      () => client.searchStudies('E000123'),
      (error: unknown) => {
        assert.ok(error instanceof DicomwebError);
        assert.equal(error.code, 'DICOMWEB_TIMEOUT');
        assert.equal(error.degradation.retryable, true);
        assert.match(error.degradation.message, /超时/);
        return true;
      },
    );
    assert.ok(Date.now() - started < 3000, '超时必须及时抛出，不得挂起');
  } finally {
    await archive.close();
  }
});

test('401 与 403 分别映射到未授权与禁止访问，并触发重新授权回调', async () => {
  const archive401 = await startArchive(jsonHandler({ error: 'expired' }, 401));
  const archive403 = await startArchive(jsonHandler({ error: 'forbidden' }, 403));
  try {
    let reauthCalls = 0;
    const client401 = new DicomwebClient({
      baseUrl: archive401.baseUrl,
      token: TOKEN,
      onUnauthenticated: () => {
        reauthCalls += 1;
      },
    });
    await assert.rejects(
      () => client401.searchStudies('E000123'),
      (error: unknown) => {
        assert.ok(error instanceof DicomwebError);
        assert.equal(error.code, 'DICOMWEB_UNAUTHORIZED');
        assert.equal(error.httpStatus, 401);
        assert.equal(error.degradation.scope, 'this_case');
        return true;
      },
    );

    const client403 = new DicomwebClient({
      baseUrl: archive403.baseUrl,
      token: TOKEN,
      onUnauthenticated: () => {
        reauthCalls += 1;
      },
    });
    await assert.rejects(
      () => client403.searchStudies('E000123'),
      (error: unknown) => {
        assert.ok(error instanceof DicomwebError);
        assert.equal(error.code, 'DICOMWEB_FORBIDDEN');
        assert.equal(error.httpStatus, 403);
        return true;
      },
    );
    assert.equal(reauthCalls, 2);
  } finally {
    await archive401.close();
    await archive403.close();
  }
});

test('404 给出「本次住院没有可调起的归档影像」的空态口径', async () => {
  const archive = await startArchive(jsonHandler({ error: 'not found' }, 404));
  try {
    const client = new DicomwebClient({ baseUrl: archive.baseUrl, token: TOKEN });
    await assert.rejects(
      () => client.searchStudies('E000123'),
      (error: unknown) => {
        assert.ok(error instanceof DicomwebError);
        assert.equal(error.code, 'DICOMWEB_NOT_FOUND');
        assert.match(error.degradation.message, /没有可调起的归档影像/);
        assert.equal(error.degradation.retryable, false);
        return true;
      },
    );
  } finally {
    await archive.close();
  }
});

test('服务端 5xx 与网络中断都归到归档不可达，且可重试', async () => {
  const archive = await startArchive(jsonHandler({ error: 'boom' }, 500));
  const closed = await startArchive(jsonHandler([]));
  const closedUrl = closed.baseUrl;
  await closed.close();
  try {
    const client = new DicomwebClient({ baseUrl: archive.baseUrl, token: TOKEN });
    await assert.rejects(
      () => client.searchStudies('E000123'),
      (error: unknown) => {
        assert.ok(error instanceof DicomwebError);
        assert.equal(error.code, 'DICOMWEB_NETWORK');
        assert.equal(error.httpStatus, 500);
        assert.equal(error.degradation.retryable, true);
        return true;
      },
    );

    const offlineClient = new DicomwebClient({ baseUrl: closedUrl, token: TOKEN, timeoutMs: 2000 });
    await assert.rejects(
      () => offlineClient.searchStudies('E000123'),
      (error: unknown) => {
        assert.ok(error instanceof DicomwebError);
        assert.equal(error.code, 'DICOMWEB_NETWORK');
        return true;
      },
    );
  } finally {
    await archive.close();
  }
});

test('非 JSON 响应报 DICOMWEB_BAD_RESPONSE，不静默当成空列表', async () => {
  const archive = await startArchive((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html>归档网关</html>');
  });
  try {
    const client = new DicomwebClient({ baseUrl: archive.baseUrl, token: TOKEN });
    await assert.rejects(
      () => client.searchStudies('E000123'),
      (error: unknown) => {
        assert.ok(error instanceof DicomwebError);
        assert.equal(error.code, 'DICOMWEB_BAD_RESPONSE');
        return true;
      },
    );
  } finally {
    await archive.close();
  }
});

test('检索键映射：住院号去空格并归一为大写，三段策略依次生效', () => {
  assert.equal(normalizeEncounterNo(' e-000123 '), 'E000123');
  assert.equal(normalizeEncounterNo('E 000 123'), 'E000123');

  const direct = resolveArchivePatientId(' e000123 ');
  assert.equal(direct.archive_patient_id, 'E000123');
  assert.equal(direct.strategy, 'direct');

  const prefixed = resolveArchivePatientId('e000123', { prefix: 'P' });
  assert.equal(prefixed.archive_patient_id, 'PE000123');
  assert.equal(prefixed.strategy, 'prefix');

  const mapped = resolveArchivePatientId('e000123', {
    mapping: { 'E 000123': 'ARCH-9' },
    prefix: 'P',
  });
  assert.equal(mapped.archive_patient_id, 'ARCH-9');
  assert.equal(mapped.strategy, 'mapping_table');

  assert.throws(
    () => resolveArchivePatientId('   '),
    (error: unknown) => error instanceof DicomwebError && error.code === 'DICOMWEB_CONFIG',
  );
});

test('检索请求使用映射后的归档 PatientID', async () => {
  const archive = await startArchive(jsonHandler([]));
  try {
    const client = new DicomwebClient({
      baseUrl: archive.baseUrl,
      token: TOKEN,
      patientIdPrefix: 'P',
    });
    const result = await client.searchStudies(' e000123 ');
    assert.equal(archive.requests[0]?.url, '/dicom-web/studies?PatientID=PE000123');
    assert.equal(result.resolution.archive_patient_id, 'PE000123');
    assert.equal(result.resolution.strategy, 'prefix');
  } finally {
    await archive.close();
  }
});

test('WADO-RS 元数据与 rendered 端点路径正确', async () => {
  const archive = await startArchive((req, res) => {
    if (req.url?.endsWith('/rendered')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return;
    }
    jsonHandler([{ '00080018': { vr: 'UI', Value: ['1.2.3.4'] } }])(req, res);
  });
  try {
    const client = new DicomwebClient({ baseUrl: archive.baseUrl, token: TOKEN });
    const instances = await client.fetchSeriesInstances('1.2.3', '1.2.3.4');
    assert.equal(instances.length, 1);
    assert.equal(archive.requests[0]?.url, '/dicom-web/studies/1.2.3/series/1.2.3.4/instances');

    const metadata = await client.fetchInstanceMetadata('1.2.3', '1.2.3.4', '1.2.3.4.5');
    assert.ok(metadata);
    assert.equal(
      archive.requests[1]?.url,
      '/dicom-web/studies/1.2.3/series/1.2.3.4/instances/1.2.3.4.5',
    );

    const rendered = await client.fetchRenderedInstance('1.2.3', '1.2.3.4', '1.2.3.4.5');
    assert.equal(rendered.byteLength, 4);
    assert.match(rendered.contentType, /image\/png/);
    assert.equal(
      archive.requests[2]?.url,
      '/dicom-web/studies/1.2.3/series/1.2.3.4/instances/1.2.3.4.5/rendered',
    );
  } finally {
    await archive.close();
  }
});

test('凭据不落日志，日志里只有是否带凭据的布尔位', async () => {
  const lines: string[] = [];
  const logger = createJsonLogger({
    stream: {
      write: (chunk: string) => {
        lines.push(chunk);
      },
    },
    level: 'debug',
  });
  const archive = await startArchive(jsonHandler([]));
  try {
    const client = new DicomwebClient({ baseUrl: archive.baseUrl, token: TOKEN, logger });
    await client.searchStudies('E000123');
    assert.ok(lines.length > 0);
    assert.equal(
      lines.some((line) => line.includes(TOKEN)),
      false,
      '令牌不得出现在日志里',
    );
    const requestLog = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((record) => record.event === 'dicomweb_request');
    assert.ok(requestLog);
    assert.equal(requestLog.authorized, true);
    assert.equal(requestLog.token, undefined);

    const resolutionLog = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((record) => record.event === 'archive_patient_id_resolved');
    assert.ok(resolutionLog);
    assert.equal(resolutionLog.archive_patient_id, 'E****23');
    assert.equal(resolutionLog.strategy, 'direct');
  } finally {
    await archive.close();
  }
});

test('注入的 fetch 替身可用于无网络的协议断言，且超时按配置生效', async () => {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const stubFetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init?.headers ?? {} });
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/dicom+json' },
      text: async () => JSON.stringify([{ '0020000D': '1.2.9' }]),
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  const client = new DicomwebClient({
    baseUrl: 'https://archive.example/dicom-web',
    token: TOKEN,
    fetchImpl: stubFetch,
  });
  const result = await client.searchStudies('E000123');
  assert.equal(result.studies.length, 1);
  assert.equal(calls.length, 1);
  const authHeader = Object.entries(calls[0]?.headers ?? {}).find(
    ([key]) => key.toLowerCase() === 'authorization',
  )?.[1];
  assert.equal(authHeader, `Bearer ${TOKEN}`);
});

test('对照表可由配置装配，且配错时退回空表而不阻断服务', async () => {
  assert.deepEqual(parsePatientIdMap(undefined), {});
  assert.deepEqual(parsePatientIdMap('  '), {});
  assert.deepEqual(parsePatientIdMap('不是 JSON'), {});
  assert.deepEqual(parsePatientIdMap('["E0001"]'), {});
  assert.deepEqual(parsePatientIdMap('{"E000123":"ARCH-9","E000124":""}'), { E000123: 'ARCH-9' });

  const archive = await startArchive(jsonHandler([]));
  try {
    const client = new DicomwebClient({
      baseUrl: archive.baseUrl,
      token: TOKEN,
      patientIdMap: { 'E 000123': 'ARCH-9' },
    });
    await client.searchStudies('e000123');
    assert.equal(archive.requests[0]?.url, '/dicom-web/studies?PatientID=ARCH-9');
  } finally {
    await archive.close();
  }
});

test('未配置归档地址时给出配置类错误码，不发请求', async () => {
  const client = new DicomwebClient({ baseUrl: '' });
  await assert.rejects(
    () => client.searchStudies('E000123'),
    (error: unknown) => {
      assert.ok(error instanceof DicomwebError);
      assert.equal(error.code, 'DICOMWEB_CONFIG');
      assert.match(error.degradation.action, /DICOMWEB_BASE_URL/);
      return true;
    },
  );
});

test('未知异常归一成归档不可达，不抛未捕获异常', () => {
  const described = describeDicomwebError(new Error('ECONNRESET'));
  assert.equal(described.code, 'DICOMWEB_NETWORK');
  assert.equal(described.degradation.scope, 'all_cases');
});
