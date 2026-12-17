import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PENDING_MS, parsePending, reconcilePending, type Pending } from '../src/web/pending.js';
import type { ChatItem } from '../src/web/api.js';

const userItem = (id: string, text: string, extra: Partial<ChatItem> = {}): ChatItem => ({
  id,
  role: 'user',
  text,
  ...extra,
});

test('pending: clears all coalesced queued messages merged into one USER_INPUT', () => {
  const ps: Pending[] = [
    { key: 1, text: '你记得用neusight工具来进行性能分析', sent: true, at: 1000, afterOffset: 500, log: 'a.jsonl' },
    { key: 2, text: '/data/xigua/hole 有必要的话 这里也有参考代码可以学习', sent: true, at: 2000, afterOffset: 500, log: 'a.jsonl' },
  ];
  const merged = userItem(
    '600:0',
    '你记得用neusight工具来进行性能分析\n/data/xigua/hole 有必要的话 这里也有参考代码可以学习',
    { at: 3000 },
  );
  assert.deepEqual(reconcilePending(ps, [merged], { log: 'a.jsonl', allowFallback: true }), []);
  assert.deepEqual(reconcilePending(ps, [merged], { log: 'a.jsonl', allowFallback: false }), []);
});

test('pending: clears queued message merged after a message sent from another device/terminal', () => {
  const ps: Pending[] = [
    { key: 2, text: '/data/xigua/hole 有必要的话 这里也有参考代码可以学习', sent: true, at: 2000, afterOffset: 500, log: 'a.jsonl' },
  ];
  const merged = userItem(
    '600:0',
    '你记得用neusight工具来进行性能分析\n\n/data/xigua/hole 有必要的话 这里也有参考代码可以学习',
    { at: 3000 },
  );
  assert.deepEqual(reconcilePending(ps, [merged], { log: 'a.jsonl', allowFallback: false }), []);
});

test('pending: afterOffset prevents earlier identical messages from falsely clearing a new repeated send', () => {
  const ps: Pending[] = [{ key: 1, text: '继续', sent: true, at: 5000, afterOffset: 1000, log: 'a.jsonl' }];
  const earlier = userItem('400:0', '继续', { at: 1000 });
  const unrelated = userItem('1100:0', '请继续处理这个文件', { at: 6000 });
  assert.equal(reconcilePending(ps, [earlier, unrelated], { log: 'a.jsonl', allowFallback: false }).length, 1);

  const arrived = userItem('1200:0', '继续', { at: 7000 });
  assert.deepEqual(reconcilePending(ps, [earlier, arrived], { log: 'a.jsonl', allowFallback: false }), []);
});

test('pending: handles Claude Code [Image #1] rewrite on reload and live fallback', () => {
  const ps: Pending[] = [{ key: 1, text: '[IMG_1.png](.tmux-web/uploads/1-IMG_1.png) 看下这个', sent: true, at: 1000, afterOffset: 100, log: 'c.jsonl' }];
  const rewritten = userItem('200:0', '[Image #1] 看下这个', { at: 2000 });
  assert.deepEqual(reconcilePending(ps, [rewritten], { log: 'c.jsonl', allowFallback: false }), []);
});

test('pending: parsePending persists across refresh, drops expired entries, and promotes in-flight sends', () => {
  const now = 100_000_000;
  const raw = JSON.stringify([
    { key: 1, text: 'still queued', sent: false, at: now - 5_000, afterOffset: 420, log: 'x.jsonl' },
    { key: 2, text: 'too old', sent: true, at: now - PENDING_MS - 1 },
    { bad: true },
  ]);
  assert.deepEqual(parsePending(raw, now), [
    { key: 1, text: 'still queued', sent: true, at: now - 5_000, afterOffset: 420, log: 'x.jsonl' },
  ]);
  assert.deepEqual(parsePending('not-json', now), []);
});

test('pending: clears messages concatenated without a newline (even out of order) without false positives', () => {
  const ps: Pending[] = [
    { key: 1, text: '对了我看ggml好几个代码文件都巨大无比 要设计一下进行解耦', sent: true, at: 1000, afterOffset: 500, log: 'a.jsonl' },
    { key: 2, text: '好好设计一下吧', sent: true, at: 2000, afterOffset: 500, log: 'a.jsonl' },
  ];
  const mergedNoNl = userItem('600:0', '好好设计一下吧对了我看ggml好几个代码文件都巨大无比 要设计一下进行解耦', { at: 3000 });
  assert.deepEqual(reconcilePending(ps, [mergedNoNl], { log: 'a.jsonl', allowFallback: true }), []);

  // Must NOT falsely clear an unrelated message that only contains a short pending substring
  const psShort: Pending[] = [
    { key: 1, text: '好', sent: true, at: 1000, afterOffset: 500, log: 'a.jsonl' },
    { key: 2, text: '设计', sent: true, at: 2000, afterOffset: 500, log: 'a.jsonl' },
  ];
  const unrelated = userItem('600:0', '好吧我们重新设计一下整个架构方案', { at: 3000 });
  assert.equal(reconcilePending(psShort, [unrelated], { log: 'a.jsonl', allowFallback: false }).length, 2);
});

test('pending: parsePending marks queued/retrying entries as lost and preserves clientMsgId', () => {
  const now = 100_000_000;
  const raw = JSON.stringify([
    { key: 1, text: 'waiting behind #0', sent: false, queued: true, clientMsgId: 'm-1', at: now - 2_000 },
  ]);
  assert.deepEqual(parsePending(raw, now), [
    { key: 1, text: 'waiting behind #0', sent: false, lost: true, clientMsgId: 'm-1', error: '页面刷新前尚未发出', at: now - 2_000 },
  ]);
});
