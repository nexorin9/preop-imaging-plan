/**
 * 命令行「只做运维」的边界断言（M10-c）。
 *
 * 产品形态是**浏览器工作台**：术者在浏览器里量测、确认、挂回台次。
 * 命令行是**运维与排障通道**：自检、看状态、导出、跑基准。
 *
 * 这条边界如果不守住，现场会退化成「让信息科替术者点命令」——
 * 那是把一条本该在浏览器里闭环的流程搬到没有留痕的地方。
 *
 * 因此这里断言两件事：
 * 1. **运维子命令齐备**：doctor / replay-writeback / export / bench 都在，
 *    且 doctor / bench 走的是运维通道的语义；
 * 2. **日常业务动作没有 CLI 入口**：量测与确认只有 HTTP 路由，
 *    命令行里没有对应的「代术者操作」子命令。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const PROJECT_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
const CLI_PATH = resolve(PROJECT_ROOT, 'server', 'src', 'cli.ts');
const cliSource = readFileSync(CLI_PATH, 'utf8');

/** 从 `case 'xxx':` 里抽出所有子命令名。 */
function extractSubcommands(source: string): string[] {
  const matches = source.matchAll(/^\s{4}case '([a-z0-9-]+)':/gm);
  return [...matches].map((match) => match[1] as string);
}

test('M10-c · 运维子命令齐备：doctor / replay-writeback / export / bench', () => {
  const subcommands = extractSubcommands(cliSource);
  for (const name of ['doctor', 'replay-writeback', 'export', 'bench']) {
    assert.equal(subcommands.includes(name), true, `缺少运维子命令 ${name}`);
  }
  // 运维通道的其它常用动作也在：迁移、看用量、清理归档。
  for (const name of ['migrate', 'storage-usage', 'retention', 'serve']) {
    assert.equal(subcommands.includes(name), true, `缺少子命令 ${name}`);
  }
});

test('M10-c · 日常业务动作没有 CLI 入口，只有浏览器路由', () => {
  const subcommands = extractSubcommands(cliSource);
  // 量测与确认是「术者在浏览器里做」的动作：命令行不得提供代劳入口。
  for (const forbidden of ['measure-add', 'add-measurement', 'confirm', 'confirm-plan', 'save-draft']) {
    assert.equal(
      subcommands.includes(forbidden),
      false,
      `命令行不应有日常业务子命令 ${forbidden}（日常入口是浏览器）`,
    );
  }
  // 现存的 measure 子命令是「schema 自检」，不是录测量；名字必须在，
  // 但它必须自证只做自检。
  assert.equal(subcommands.includes('measure'), true);
  assert.match(
    cliSource,
    /测量记录 schema 自检/,
    'measure 子命令必须写明它是自检而不是录测量',
  );
});

test('M10-c · doctor 自述「不承担日常业务操作」', () => {
  assert.match(cliSource, /运维与排障通道/);
  assert.match(cliSource, /不承担任何日常业务操作/);
});

test('M10-c · 部署文件齐备：Dockerfile / compose / systemd 单元 / 部署说明', () => {
  for (const relative of [
    'Dockerfile',
    'docker-compose.yml',
    'deploy/preop-imaging-plan.service',
    'docs/deploy.md',
  ]) {
    const content = readFileSync(resolve(PROJECT_ROOT, relative), 'utf8');
    assert.ok(content.length > 0, `${relative} 不应为空`);
  }

  const dockerfile = readFileSync(resolve(PROJECT_ROOT, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /^FROM node:22/m, '镜像基线必须是 Node 22');
  assert.match(dockerfile, /^USER preop/m, '容器必须以非 root 用户运行');
  assert.match(dockerfile, /HEALTHCHECK/, '容器必须配健康检查');
  assert.equal(/token/i.test(dockerfile.replace(/TOKEN|令牌/g, '')), false, '镜像文件里不得出现凭据值');

  const compose = readFileSync(resolve(PROJECT_ROOT, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /127\.0\.0\.1:8787:8787/, '端口发布必须绑在回环地址上');
  assert.match(compose, /healthcheck:/);
  assert.match(compose, /no-new-privileges:true/);
  assert.match(compose, /PREOP_HOST: "0\.0\.0\.0"/);

  const unit = readFileSync(resolve(PROJECT_ROOT, 'deploy/preop-imaging-plan.service'), 'utf8');
  assert.match(unit, /User=preop/, 'systemd 必须以非 root 用户运行');
  assert.match(unit, /EnvironmentFile=/, '凭据必须来自环境变量文件');
  assert.match(unit, /Restart=on-failure/);
});
