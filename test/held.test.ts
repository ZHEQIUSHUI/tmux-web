import './helpers.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { db, q } from '../src/server/db.js';
import { tellHeld } from '../src/server/held.js';
import { envelope, nextBatch, pump, send, takeBack } from '../src/server/mail.js';
import { notices, type Notice } from '../src/server/notify.js';
import { fakeLive as live, SEP, typed } from './fake-live.js';

const MIN = 60_000;
const SURVEY = ["How's the CLI experience so far? Help us improve:", ' [1] Good  [2] Fine  [3] Bad  [0] Skip', '? for shortcuts'];
const owner = Number(db.prepare("insert into users (username, password_hash, created_at) values ('held', 'x', 1)").run().lastInsertRowid);
const host = Number(db.prepare("insert into hosts (name, kind, address, ssh_user, created_at) values ('h', 'local', 'localhost', '', 1)").run().lastInsertRowid);
const session = (name: string, agent = 'claude') =>
  q.sessionById.get(Number(db.prepare("insert into sessions (name, owner_id, share, agent, cwd, args, host_id, created_at) values (?, ?, 'none', ?, '/', '', ?, 1)").run(name, owner, agent, host).lastInsertRowid))!;
type Row = ReturnType<typeof session>;

const seen: Notice[] = [];
notices.on('notice', (n: Notice) => void seen.push(n));

function team(name: string, rows: Row[]) {
  const pid = Number(db.prepare("insert into projects (owner_id, name, goal, cwd, host_id, status, created_at, updated_at) values (?, ?, '', '/', ?, 'active', 1, 1)").run(owner, name, host).lastInsertRowid);
  rows.forEach((r, i) => db.prepare("insert into project_members (project_id, session_id, role_key, role_title, duty, is_lead, created_at) values (?, ?, ?, ?, '', ?, 1)").run(pid, r.id, i ? 'dev' : 'pm', r.name, i ? 0 : 1));
  return pid;
}
const told = (to: Row) => (db.prepare("select text from agent_mail where to_id = ? and text like '%送不进去%' order by rowid").all(to.id) as { text: string }[]).map((x) => x.text);

test('held for another reason than work: the lead hears once, about all together, and the person where it takes them', async () => {
  const [lead, a, b, c, d, me] = ['长', '甲', '乙', '丙', '丁', '外人'].map((n) => session(n));
  const pid = team('压着', [lead, a, b, c, d]);
  await live(lead, 'busy');
  await live(a, 'waiting');
  await live(b, 'waiting', SURVEY);
  await live(c, 'busy'); // at work: goes in, so nothing to say
  await live(d, 'dead'); // said by exits.ts
  const from = { ownerId: owner, row: me, label: '外人' };
  const old = [a, a, b, c, d].map((r) => send(from, r.name, 'x').uid);
  const t0 = Date.now();
  await tellHeld(t0);
  await tellHeld(t0 + 2 * MIN);
  assert.deepEqual([told(lead), seen], [[], []], '还不到 3 分钟');
  await tellHeld(t0 + 3.1 * MIN);
  assert.equal(told(lead).length, 1);
  const [text] = told(lead);
  for (const re of [/有 2 名成员/, /甲：2 条，最久 3 分钟。它停在一个菜单上/, /乙：1 条.*问卷/, /已经提醒用户/, /tw task update/]) assert.match(text, re);
  assert.doesNotMatch(text, /丙|丁/);
  assert.equal(seen.length, 1, '用户的也合成一条');
  assert.deepEqual([seen[0].kind, seen[0].projectId, seen[0].title], ['waiting', pid, '2 个会话有消息送不进去']);
  assert.match(seen[0].text, /甲：它停在一个菜单上，等你选；乙：.*等你跳过/);

  // once: not again later, nor with more messages, nor (it is kept) after a restart of the service
  send(from, '甲', 'y');
  await tellHeld(t0 + 30 * MIN);
  assert.ok(q.getMeta.get('mail_held_told'));
  assert.deepEqual([told(lead).length, seen.length], [1, 1]);

  // all that waited has gone: the next time is another
  for (const m of q.mailQueued.all(a.id)) q.mailSent.run(Date.now(), m.uid);
  const later = send(from, '甲', 'z');
  db.prepare('update agent_mail set created_at = ? where uid = ?').run(t0 + 40 * MIN, later.uid);
  await live(a, 'idle');
  await tellHeld(t0 + 41 * MIN);
  await live(a, 'waiting');
  await tellHeld(t0 + 42 * MIN);
  await tellHeld(t0 + 46 * MIN);
  assert.equal(told(lead).length, 2);
  assert.doesNotMatch(told(lead)[1], /乙/);

  // paused by the person: they know
  db.prepare("update projects set status = 'paused' where id = ?").run(pid);
  db.prepare("delete from meta where key = 'mail_held_told'").run();
  const n = seen.length;
  await tellHeld(t0 + 60 * MIN);
  assert.deepEqual([told(lead).length, seen.length], [2, n]);
  for (const uid of old) q.takeBack.run(uid);
  for (const r of [a, b, c, d, lead]) for (const m of q.mailQueued.all(r.id)) q.takeBack.run(m.uid);
});

test('no lead to tell: the person hears; old ones from before a restart are for the lead to decide', async () => {
  const [lead, a, me] = ['头', '子', '旁人'].map((n) => session(n));
  team('没人管', [lead, a]);
  const from = { ownerId: owner, row: me, label: '旁人' };
  const none = async (go: () => Promise<void>) => { const n = seen.length; await go(); return seen.slice(n); };
  // the lead stands before a menu itself
  await live(lead, 'waiting');
  await live(a, 'idle');
  send(from, '头', '1');
  const t0 = Date.now();
  const got = await none(async () => (await tellHeld(t0), await tellHeld(t0 + 4 * MIN)));
  assert.deepEqual(got.map((x) => [x.sessionId, x.title]), [[lead.id, '有 1 条消息送不进去']]);
  assert.equal(told(lead).length, 0);
  // parked
  await live(lead, 'idle');
  for (const m of q.mailQueued.all(lead.id)) q.takeBack.run(m.uid);
  const m = send(from, '子', '旧的');
  q.parkMail.run(a.id, Date.now() + 1);
  assert.deepEqual(await none(async () => (await tellHeld(t0 + 10 * MIN), await tellHeld(t0 + 14 * MIN))), []);
  assert.match(told(lead)[0], /子：1 条.*旧消息[^]*tw held "子"，加 --send 送出，加 --drop 撤回/);
  q.takeBack.run(m.uid);
});

test('a message says how old it is when it gets there late', () => {
  const [a, b] = [session('写的'), session('收的')];
  const m = send({ ownerId: owner, row: a, label: '写的' }, '收的', '做这个');
  const at = (min: number) => envelope({ ...m, created_at: Date.now() - min * MIN }).split('\n')[0];
  assert.doesNotMatch(at(1), /前/);
  assert.match(at(5), /5 分钟前写的/);
  assert.match(at(25), /这条是 25 分钟前发的，先核对最新安排/);
  assert.match(at(5 * 60), /5 小时前发的/);
  assert.match(at(3 * 24 * 60), /3 天前发的/);
  assert.ok(b);
});

test('the sender takes back or replaces its own, what has not got there and no answers', async () => {
  const [a, b, other] = ['发方', '收方', '第三方'].map((n) => session(n));
  await live(b, 'waiting');
  const from = { ownerId: owner, row: a, label: a.name };
  const [m1, m2, sent] = ['一', '二', '三'].map((t) => send(from, '收方', t));
  q.mailSent.run(Date.now(), sent.uid);
  const theirs = send({ ownerId: owner, row: other, label: '' }, '收方', '别人的');
  const asked = send({ ownerId: owner, row: b, label: '' }, '发方', '问题', { ask: true });
  const answer = send(from, '收方', '答案', { answers: asked.uid });
  const state = (m: { uid: string }) => q.mailByUid.get(m.uid)!.status;
  const fresh = send(from, '收方', '新的');
  assert.deepEqual(takeBack(a, '', fresh).map((m) => m.uid), [m1.uid, m2.uid]);
  assert.deepEqual([m1, m2, sent, theirs, answer, fresh].map(state), ['cancelled', 'cancelled', 'sent', 'queued', 'queued', 'queued']);
  assert.deepEqual(takeBack(a, '收方').map((m) => m.uid), [fresh.uid]);
  assert.deepEqual(takeBack(a, '收方'), []);
  assert.throws(() => takeBack(a, '没这个人'), /没有叫/);
  // taken back while it was about to be typed in: the agent never sees it
  const s = await live(b, 'busy');
  const [x, y] = [send(from, '收方', '不要了'), send(from, '收方', '要的')];
  s.isGone = async () => (q.takeBack.run(x.uid), false);
  await pump(b.id);
  assert.deepEqual([state(x), state(y)], ['cancelled', 'sent']);
  assert.doesNotMatch(typed.at(-1)!.text, /不要了/);
  assert.match(typed.at(-1)!.text, /要的/);
  assert.deepEqual(nextBatch(b.id, true), []);
});
