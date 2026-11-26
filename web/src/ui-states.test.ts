/**
 * 界面状态词表测试（T50）。
 *
 * 这一组测试盯四件事：
 *
 * 1. **各类空态齐全且各有说法**：未选台次 / 该台次无归档序列 /
 *    未测量任何条目 / 该方案无待处理提示 / 该台次还没留痕。
 *    少一类，面板就会退回空白页。
 * 2. **每类空态都带下一步动作**：空态不给动作等于把活推回给术者。
 * 3. **错态三段齐全**：错误码 + 降级说明 + 已发生的动作。少一段会让人
 *    以为整机坏了，而不是「这一台取不到」。
 * 4. **影响范围决定说法**：一个台次挂掉与全部台次挂掉，说法不能一样。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  EMPTY_STATES,
  buildErrorBlock,
  emptyState,
  feedback,
  happenedText,
  loadingCaption,
  type EmptyStateKind,
  type LoadingContext,
} from './ui-states.ts';

const ALL_EMPTY_KINDS: EmptyStateKind[] = [
  'no_case_selected',
  'no_archive_series',
  'no_measurement_entries',
  'no_pending_notice',
  // T54：审计调阅页签新增的空态（这一台还没留痕）。
  'no_audit_records',
];

test('各类空态齐全，每一类都有标题、说明与下一步动作', () => {
  assert.deepEqual(Object.keys(EMPTY_STATES).sort(), [...ALL_EMPTY_KINDS].sort());
  for (const kind of ALL_EMPTY_KINDS) {
    const copy = emptyState(kind);
    assert.ok(copy.title.length > 0, `${kind} 缺标题`);
    assert.ok(copy.hint.length > 0, `${kind} 缺说明`);
    assert.ok(copy.action.length > 0, `${kind} 缺下一步动作`);
  }
});

test('四类空态的标题互不相同（同一句话不能套四种状态）', () => {
  const titles = ALL_EMPTY_KINDS.map((kind) => emptyState(kind).title);
  assert.equal(new Set(titles).size, titles.length, `标题撞了：${titles.join(' / ')}`);
});

test('未知的空态键退回「未选中台次」那一套，不给空白页', () => {
  const fallback = emptyState('不存在的状态' as EmptyStateKind);
  assert.equal(fallback.title, emptyState('no_case_selected').title);
  assert.ok(fallback.action.length > 0);
});

test('错态三段：错误码、降级说明、已发生的动作都在', () => {
  const block = buildErrorBlock({
    code: 'DICOMWEB_UNAUTHORIZED',
    degradation: '归档服务未授权。',
    happened: '只有本台次的影像检索失败；其余台次不受影响。',
    next: '重新授权后点刷新台次。',
  });
  assert.equal(block.code, 'DICOMWEB_UNAUTHORIZED');
  assert.equal(block.degradation, '归档服务未授权。');
  assert.equal(block.happened, '只有本台次的影像检索失败；其余台次不受影响。');
  assert.equal(block.next, '重新授权后点刷新台次。');
  assert.equal(block.labels.degradation, '降级说明');
  assert.equal(block.labels.happened, '已发生的动作');
});

test('错态缺错误码时给一个占位码，不留空标签行', () => {
  const block = buildErrorBlock({ code: '   ', degradation: '取数失败。', happened: '没改动数据。' });
  assert.equal(block.code, 'UNKNOWN_ERROR');
  assert.equal(block.next, '');
});

test('影响范围决定「已发生的动作」的说法', () => {
  const one = happenedText('this_case');
  const all = happenedText('all_cases');
  assert.notEqual(one, all);
  assert.ok(one.includes('其余台次不受影响'), '单台次失败要说清其余台次不受影响');
  assert.ok(all.includes('全部台次'), '全部失败要说清是全部台次');
  assert.ok(happenedText(null).includes('没有改动'), '范围未知时说清没改动数据');
});

test('加载文案说明此刻在做什么（不是一个转圈）', () => {
  const contexts: LoadingContext[] = [
    'case_board',
    'archive_series',
    'archive_frame',
    'plan_entries',
    'confirm_panel',
    'plan_draft',
  ];
  const captions = contexts.map((context) => loadingCaption(context));
  for (const caption of captions) {
    assert.ok(caption.length > 0);
    assert.ok(caption.includes('正在'), `加载文案要说明在做什么：${caption}`);
  }
  assert.equal(new Set(captions).size, captions.length, '加载文案不能重样');
});

test('操作反馈写结果不写过程', () => {
  const ok = feedback('草稿已保存：第 2 版（6 条条目）');
  assert.equal(ok.tone, 'ok');
  assert.ok(ok.text.includes('已保存'));
  const bad = feedback('保存草稿失败：连接被拒', 'error');
  assert.equal(bad.tone, 'error');
});
