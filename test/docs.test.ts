import './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, q } from '../src/server/db.js';
import { deleteDoc, listDocs, readDoc, saveDoc } from '../src/server/docs.js';
import { docText } from '../src/web/doc-text.js';

let n = 0;
const user = () => q.userById.get(Number(db.prepare("insert into users (username, password_hash, created_at) values (?, 'x', 1)").run(`docs${++n}`).lastInsertRowid))!;

test('library: saved per account, searched in the text, pinned and last used first', async () => {
  const me = user();
  const a = saveDoc(me, { title: ' 测试机\n登录 ', content: '\nssh me@10.0.0.9\r\n端口 22\n', category: '机器' });
  assert.equal(a.title, '测试机 登录');
  assert.equal(a.content, 'ssh me@10.0.0.9\n端口 22');
  const b = saveDoc(me, { title: '密钥', content: 'top-secret', secret: true });
  const c = saveDoc(me, { title: '规范', content: '提交说明用中文', pinned: true });
  assert.equal(listDocs(me)[0].id, c.id);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(readDoc(me, a.id, true).content, a.content);
  assert.deepEqual(listDocs(me).map((d) => d.id), [c.id, a.id, b.id]);
  // the list gives nothing of a secret one away
  assert.ok(!JSON.stringify(listDocs(me)).includes('top-secret'));
  assert.deepEqual(listDocs(me, '10.0.0.9 机器').map((d) => d.id), [a.id]);
  assert.deepEqual(listDocs(me, '没有这个'), []);

  // changing one field keeps the others
  assert.equal(saveDoc(me, { pinned: true }, a.id).content, a.content);
  assert.throws(() => saveDoc(me, { title: '', content: 'x' }), /标题/);
  assert.throws(() => saveDoc(me, { title: 'x', content: '  \n' }), /内容/);
  assert.throws(() => saveDoc(me, { title: 'x', content: 'x'.repeat(200_001) }), /太长/);

  // somebody else's
  const other = user();
  assert.deepEqual(listDocs(other), []);
  for (const f of [() => readDoc(other, a.id), () => saveDoc(other, { title: 'y' }, a.id), () => deleteDoc(other, a.id)]) assert.throws(f, /没有这份资料/);
  deleteDoc(me, a.id);
  assert.equal(listDocs(me).length, 2);
});

test('library: a document says what it is when it goes into a message', () => {
  assert.equal(docText({ title: '测试机', content: '10.0.0.9' }), '测试机：10.0.0.9');
  assert.equal(docText({ title: '步骤', content: 'a\nb' }), '【步骤】\na\nb\n');
});
