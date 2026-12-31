import './helpers.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { db, q } from '../src/server/db.js';
import { projectTalk } from '../src/server/project-talk.js';
import { joinLog } from '../src/web/join-log.js';

const id = (r: { lastInsertRowid: number | bigint }) => Number(r.lastInsertRowid);
const user = id(db.prepare("insert into users (username, password_hash, created_at) values ('pt', 'x', 1)").run());
const host = id(db.prepare("insert into hosts (name, kind, address, ssh_user, created_at) values ('h', 'local', 'localhost', '', 1)").run());
const session = (name: string) => id(db.prepare("insert into sessions (owner_id, host_id, name, agent, cwd, created_at) values (?, ?, ?, 'claude', '/', 1)").run(user, host, name));
const project = (name: string, ...of: number[]) => {
  const p = id(db.prepare("insert into projects (owner_id, name, host_id, cwd, created_at, updated_at) values (?, ?, ?, '/', 1, 1)").run(user, name, host));
  for (const s of of) db.prepare("insert into project_members (project_id, session_id, role_key, role_title, duty, agent, created_at) values (?, ?, 'dev', ?, '', 'claude', 1)").run(p, s, `m${s}`);
  return p;
};
let n = 0;
const mail = (from: number | null, to: number, at: number, name = 'x') =>
  db.prepare("insert into agent_mail (uid, owner_id, from_id, from_name, to_id, to_name, text, created_at, status) values (?, ?, ?, ?, ?, 'y', 't', ?, 'sent')").run(`u${++n}`, user, from, name, to, at) && `u${n}`;

test('all that was said, page by page: nothing twice, nothing left out, also of one moment', () => {
  const [a, b] = [session('a'), session('b')];
  const p = project('P', a, b);
  for (let i = 0; i < 90; i++) mail(a, b, 1000 + Math.floor(i / 25)); // many at once
  for (let i = 0; i < 40; i++) db.prepare("insert into project_events (project_id, kind, title, content, from_name, targets, created_at) values (?, 'report', '', '', 'x', '[]', ?)").run(p, 1000 + Math.floor(i / 11));
  const whole = projectTalk(p, [a, b], null, 1000);
  assert.deepEqual([whole.items.length, whole.more], [130, false]);
  let page = projectTalk(p, [a, b], null, 7);
  let got = page.items;
  while (page.more) {
    page = projectTalk(p, [a, b], got[0], 7);
    got = [...page.items, ...got];
  }
  assert.deepEqual(got.map((e) => e.key), whole.items.map((e) => e.key));
  // exactly to the end: no button for a page with nothing on it
  assert.equal(projectTalk(p, [a, b], null, 130).more, false);
  assert.equal(projectTalk(p, [a, b], null, 129).more, true);
});

test('the other record has only what is outside of projects', () => {
  const [a, b, c, out] = ['a2', 'b2', 'c2', 'out'].map(session);
  project('P2', a, b);
  project('P3', c);
  const T = 9000;
  mail(a, b, T); // within
  mail(null, a, T, '项目「P2」');
  mail(null, a, T, '项目定时「P2」');
  const keep = [mail(a, out, T), mail(out, b, T), mail(a, c, T), mail(null, a, T, '删掉的会话'), mail(null, out, T, '项目「以前的」')];
  const list = q.mailHistory.all(user, T + 1, 50).filter((m) => m.created_at === T);
  assert.deepEqual(list.map((m) => m.uid).sort(), keep.sort());
});

test('new messages join on to older ones read before; after a gap only the new are shown', () => {
  const e = (k: number, text = '') => ({ key: `k${k}`, source: 'mail', kind: 'mail', title: '', from: '', text, at: k }) as any;
  const keys = (l: { items: any[] }) => l.items.map((x) => x.at);
  const old = { items: [e(1), e(2), e(3, 'cut')], more: false };
  const both = joinLog(old, [e(3, 'whole'), e(4)], true);
  assert.deepEqual([keys(both), both.more, both.items[2].text], [[1, 2, 3, 4], false, 'whole']);
  assert.deepEqual(joinLog(old, [e(8), e(9)], true), { items: [e(8), e(9)], more: true });
  // what the browser remembered was only the end of it
  assert.deepEqual(keys(joinLog({ items: [e(3)], more: true }, [e(1), e(2), e(3)], false)), [1, 2, 3]);
});
