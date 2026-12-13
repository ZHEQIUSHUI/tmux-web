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
