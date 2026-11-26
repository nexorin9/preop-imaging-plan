/**
 * 运维自检的实跑校验（M10-c）。
 *
 * 这一组**不是 mock**：起一个本机 HTTP 服务扮演归档与排台，
 * 让 doctor 用产品自己的出站客户端（真实 fetch、真实 Bearer 头）去探测，
 * 再把服务停掉、看 doctor 是否如实报「连不上」。
 *
 * 校验三件事：
 * 1. 替身在线时，归档与排台两项判为正常，且探测真的带上了 Authorization 头；
 * 2. 替身回 401 时，结论说清是凭据问题；
 * 3. 替身停掉后，两项判为失败（连不上），而不是「正常」或抛异常。
 *
 * 另有一条走**真实命令行**：起服务 → 跑 `node server/src/cli.ts doctor` →
 * 断言退出码、报告落盘与报告内容。
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { runDoctor } from '../server/src/ops/doctor.ts';

const PROJECT_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');

interface StandIn {
  baseUrl: string;
  authHeaders: string[];
  close(): Promise<void>;
}

/** 起一个扮演归档 + 排台的替身服务（真实 HTTP）。 */
async function startStandIn(status = 200): Promise<StandIn> {
  const authHeaders: string[] = [];
  const server = createServer((req, res) => {
    authHeaders.push(String(req.headers.authorization ?? ''));
    if (status === 401) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"token expired"}');
      return;
    }
    if (req.url?.startsWith('/studies')) {
      res.writeHead(200, { 'content-type': 'application/dicom+json' });
      res.end('[]');
      return;
    }
    if (req.url?.startsWith('/api/v1/surgery-cases')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"cases":[]}');
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    authHeaders,
    close: () =>
      new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
      }),
  };
}

test('M10-c · 替身在线时 doctor 判归档与排台为正常，且探测带上了 Bearer 头', async () => {
  const standIn = await startStandIn(200);
  try {
    const report = await runDoctor({
      env: {
        DICOMWEB_BASE_URL: standIn.baseUrl,
        DICOMWEB_TOKEN: 'live-archive-token',
        OR_SCHEDULING_BASE_URL: standIn.baseUrl,
        OR_SCHEDULING_TOKEN: 'live-scheduling-token',
      },
      databasePath: join(tmpdir(), 'preop-doctor-live.db'),
      port: 0,
    });

    const archive = report.checks.find((item) => item.id === 'dicomweb');
    const scheduling = report.checks.find((item) => item.id === 'scheduling');
    assert.equal(archive?.status, 'ok', `归档结论：${archive?.conclusion}`);
    assert.equal(scheduling?.status, 'ok', `排台结论：${scheduling?.conclusion}`);
    assert.equal(archive?.evidence.http_status, 200);
    assert.equal(
      standIn.authHeaders.some((value) => value === 'Bearer live-archive-token'),
      true,
      '归档探测必须带上 Bearer 头',
    );
    assert.equal(
      standIn.authHeaders.some((value) => value === 'Bearer live-scheduling-token'),
      true,
      '排台探测必须带上 Bearer 头',
    );
  } finally {
    await standIn.close();
  }
});

test('M10-c · 替身回 401 时 doctor 判为凭据问题并给修复建议', async () => {
  const standIn = await startStandIn(401);
  try {
    const report = await runDoctor({
      env: {
        DICOMWEB_BASE_URL: standIn.baseUrl,
        DICOMWEB_TOKEN: 'expired-token',
        OR_SCHEDULING_BASE_URL: standIn.baseUrl,
        OR_SCHEDULING_TOKEN: 'expired-token',
      },
      databasePath: join(tmpdir(), 'preop-doctor-live-401.db'),
      port: 0,
    });
    const archive = report.checks.find((item) => item.id === 'dicomweb');
    assert.equal(archive?.status, 'fail');
    assert.equal(archive?.evidence.http_status, 401);
    assert.match(archive?.suggestion ?? '', /令牌/);
  } finally {
    await standIn.close();
  }
});

test('M10-c · 替身停掉后 doctor 判为连不上，且不抛异常', async () => {
  const standIn = await startStandIn(200);
  const baseUrl = standIn.baseUrl;
  await standIn.close();

  const report = await runDoctor({
    env: {
      DICOMWEB_BASE_URL: baseUrl,
      DICOMWEB_TOKEN: 'live-archive-token',
      OR_SCHEDULING_BASE_URL: baseUrl,
      OR_SCHEDULING_TOKEN: 'live-scheduling-token',
    },
    databasePath: join(tmpdir(), 'preop-doctor-live-down.db'),
    port: 0,
  });
  const archive = report.checks.find((item) => item.id === 'dicomweb');
  assert.equal(archive?.status, 'fail');
  assert.equal(archive?.evidence.http_status, null);
  assert.ok(archive?.conclusion.includes('连不上') || archive?.conclusion.includes('不可用'));
  assert.equal(report.summary.verdict, 'blocked');
});

test('M10-c · 真实命令行 doctor 跑通：退出码、报告落盘与内容', async () => {
  const standIn = await startStandIn(200);
  const dir = mkdtempSync(join(tmpdir(), 'preop-doctor-cli-'));
  try {
    const outPath = join(dir, 'doctor.json');
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
      (resolvePromise) => {
        const child = spawn(
          process.execPath,
          ['server/src/cli.ts', 'doctor', '--out', outPath, '--port', '0'],
          {
            cwd: PROJECT_ROOT,
            env: {
              ...process.env,
              DICOMWEB_BASE_URL: standIn.baseUrl,
              DICOMWEB_TOKEN: 'live-archive-token',
              OR_SCHEDULING_BASE_URL: standIn.baseUrl,
              OR_SCHEDULING_TOKEN: 'live-scheduling-token',
              PREOP_DB_PATH: join(dir, 'live.db'),
            },
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += String(chunk);
        });
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.on('close', (code) => resolvePromise({ code: code ?? -1, stdout, stderr }));
      },
    );

    assert.equal(result.code, 0, `doctor 应当退出码 0；stderr=${result.stderr}`);
    assert.match(result.stdout, /部署自检/);
    assert.match(result.stdout, /归档影像服务连通性/);
    assert.match(result.stdout, /总判定/);
    assert.match(result.stdout, /命令行只负责自检与排障/);

    const report = JSON.parse(readFileSync(outPath, 'utf8')) as {
      checks: Array<{ id: string; status: string }>;
      summary: { fail: number };
    };
    assert.equal(report.summary.fail, 0, '替身在线时不应有阻断项');
    const archive = report.checks.find((item) => item.id === 'dicomweb');
    assert.equal(archive?.status, 'ok');
  } finally {
    await standIn.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M10-c · 命令行 doctor 在缺环境变量时退出码 1，且报告写明缺什么', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'preop-doctor-cli2-'));
  try {
    const outPath = join(dir, 'doctor.json');
    const env = { ...process.env } as Record<string, string | undefined>;
    delete env.DICOMWEB_BASE_URL;
    delete env.DICOMWEB_TOKEN;
    delete env.OR_SCHEDULING_BASE_URL;
    delete env.OR_SCHEDULING_TOKEN;
    env.PREOP_DB_PATH = join(dir, 'live.db');

    const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
      (resolvePromise) => {
        const child = spawn(
          process.execPath,
          ['server/src/cli.ts', 'doctor', '--out', outPath, '--skip-network'],
          { cwd: PROJECT_ROOT, env: env as NodeJS.ProcessEnv },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += String(chunk);
        });
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.on('close', (code) => resolvePromise({ code: code ?? -1, stdout, stderr }));
      },
    );

    assert.equal(result.code, 1, '有阻断项时退出码应为 1');
    assert.match(result.stdout, /DICOMWEB_BASE_URL/);
    assert.match(result.stdout, /怎么办/);
    const report = JSON.parse(readFileSync(outPath, 'utf8')) as {
      checks: Array<{ id: string; status: string }>;
      summary: { fail: number };
    };
    assert.equal(report.summary.fail >= 1, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
