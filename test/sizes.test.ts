import assert from 'node:assert/strict';
import { test } from 'node:test';
import { docName, followSize, keepSize, keptSize, parseSizes, sizeFor, withSize, type Sizes } from '../src/web/sizes';

test('sizes: what is broken or out of range counts as the normal size', () => {
  for (const raw of [null, '', '{', 'null', '7', '{"chat":0.5}', '[["chat"]]', '[["chat","0.5"]]', '[["chat",null]]', '[["chat",-1]]']) assert.equal(sizeFor(parseSizes(raw), 'chat', 0.35, 2.5), 1, String(raw));
  const list = parseSizes('[7,["chat",0.6],["board",9],["term",0.1]]');
  assert.deepEqual(['chat', 'board', 'term', 'other'].map((k) => sizeFor(list, k, 0.35, 2.5)), [0.6, 1, 1, 1]);
});

test('sizes: the last 40 documents, and always the conversations, the board and the terminal', () => {
  let list: Sizes = [];
  for (const k of ['chat', 'board', 'term']) list = withSize(list, k, 0.5);
  for (let i = 0; i < 60; i++) list = withSize(list, `doc:1:/${i}`, 0.7);
  assert.equal(list.length, 43);
  assert.deepEqual([sizeFor(list, 'chat', 0.35, 2.5), sizeFor(list, 'doc:1:/19', 0.35, 2.5), sizeFor(list, 'doc:1:/20', 0.35, 2.5)], [0.5, 1, 0.7]);
  // back to normal: gone from the list
  list = withSize(list, 'doc:1:/20', 1);
  assert.equal(list.length, 42);
});

test('sizes: one document is one, however it was opened', () => {
  const name = docName(1, '/home/demo/shop', 'docs/plan.md');
  assert.equal(name, docName(1, '/home/demo', '/home/demo/shop/docs/plan.md'));
  assert.equal(name, docName(1, '/home/demo/shop/', './docs//plan.md'));
  assert.notEqual(name, docName(2, '/home/demo/shop', 'docs/plan.md'));
  assert.notEqual(name, docName(1, '/home/demo/shop', 'docs/plan.md', 'diff'));
  assert.deepEqual([docName(1, '', 'plan.md'), docName(undefined, '/home', 'plan.md')], [null, null]);
});

test('sizes: looking at a document again keeps it from being forgotten; others with the same one follow', () => {
  const was = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const kept = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) } });
  try {
    for (let i = 0; i < 40; i++) keepSize(`doc:1:/${i}`, 0.7);
    assert.equal(keptSize('doc:1:/0', 0.35, 2.5), 0.7);
    keepSize('doc:1:/40', 0.7);
    assert.deepEqual([keptSize('doc:1:/0', 0.35, 2.5), keptSize('doc:1:/1', 0.35, 2.5)], [0.7, 1]);
    const told: number[] = [];
    const [me, other] = [{}, {}];
    const stop = [followSize('chat', me, (z) => told.push(z)), followSize('chat', other, (z) => told.push(-z)), followSize('board', other, () => told.push(0))];
    keepSize('chat', 0.6, me);
    assert.deepEqual(told, [-0.6]);
    stop.forEach((f) => f());
    keepSize('chat', 1);
    assert.deepEqual(told, [-0.6]);
    assert.equal(keptSize('chat', 0.35, 2.5), 1);
  } finally {
    if (was) Object.defineProperty(globalThis, 'localStorage', was);
    else delete (globalThis as any).localStorage;
  }
});
