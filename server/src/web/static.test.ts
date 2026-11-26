import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { renderWebAsset, resolveWebAsset } from './static.ts';

const WEB_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', 'web');

test('根路径解析到主屏骨架 index.html', () => {
  const asset = resolveWebAsset(WEB_ROOT, '/');
  assert.ok(asset, '根路径应解析到 web/index.html');
  assert.match(asset.absPath, /web[/\\]index\.html$/);
  assert.equal(asset.contentType, 'text/html; charset=utf-8');
  assert.equal(asset.needsStrip, false);
});

test('样式文件按 text/css 送出，且指向唯一令牌入口', () => {
  const asset = resolveWebAsset(WEB_ROOT, '/src/styles/tokens.css');
  assert.ok(asset);
  assert.equal(asset.contentType, 'text/css; charset=utf-8');
  const body = renderWebAsset(asset);
  assert.match(body, /--color-primary/);
  assert.match(body, /prefers-reduced-motion/);
});

test('界面模块 .ts 送出前擦除类型，浏览器拿到的是可执行 JavaScript', () => {
  const asset = resolveWebAsset(WEB_ROOT, '/src/app.ts');
  assert.ok(asset);
  assert.equal(asset.contentType, 'application/javascript; charset=utf-8');
  assert.equal(asset.needsStrip, true);

  const body = renderWebAsset(asset);
  assert.match(body, /mountMainScreen/);
  assert.doesNotMatch(body, /:\s*HTMLElementTagNameMap/, '类型标注应被擦除');
  assert.doesNotMatch(body, /\bimport type\b/, '类型导入应被擦除');
});

test('七态样例页可解析', () => {
  const asset = resolveWebAsset(WEB_ROOT, '/states.html');
  assert.ok(asset);
  assert.match(asset.absPath, /states\.html$/);
});

test('不存在的路径与越界路径一律拒绝，不落到 web/ 之外', () => {
  assert.equal(resolveWebAsset(WEB_ROOT, '/src/does-not-exist.ts'), null);
  const traversal = resolveWebAsset(WEB_ROOT, '/../package.json');
  assert.equal(traversal, null, '越界路径不得命中 web/ 之外的文件');
});
