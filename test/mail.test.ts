import { cc, writeLines } from './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { db, freeName, q } from '../src/server/db.js';
import { separateNames } from '../src/server/db-upgrade.js';
import { Host } from '../src/server/host.js';
import { answer, awaitAnswer, envelope, inLog, findSession, repliesTo, DEFAULT_ROUNDS, holdUp, markMail, nextBatch, send, sessionOfToken, sessionToken } from '../src/server/mail.js';
import { TW_SCRIPT } from '../src/server/mail-cli.js';
import { Screen } from '../src/server/screen.js';
import { contactText } from '../src/web/contact.js';

let n = 0;
function user() {
  return Number(db.prepare("insert into users (username, password_hash, created_at) values (?, 'x', 1)").run(`mail${++n}`).lastInsertRowid);
}
const host = Number(db.prepare("insert into hosts (name, kind, address, ssh_user, created_at) values ('mail-host', 'local', 'localhost', '', 1)").run().lastInsertRowid);
function session(owner: number, name: string, agent = 'claude') {
  const id = Number(db.prepare("insert into sessions (name, owner_id, share, agent, cwd, args, host_id, created_at) values (?, ?, 'none', ?, '/', '', ?, ?)").run(name, owner, agent, host, Date.now()).lastInsertRowid);
  return q.sessionById.get(id)!;
}
const SEP = '─'.repeat(40);
async function screen(lines: string[]) {
  const s = new Screen(80, 24);
  s.write(Buffer.from(lines.join('\r\n')));
  await s.flush();
  return s;
}

test('names: the oldest keeps its name, the others get -1, -2; other users are not affected', () => {
  const [a, b] = [user(), user()];
  const rows = [session(a, '前端'), session(a, '前端'), session(a, '前端-1'), session(a, ' 前端 '), session(b, '前端')];
  separateNames(db);
  const names = rows.map((r) => q.sessionById.get(r.id)!.name);
  assert.equal(names[0], '前端');
  assert.equal(names[2], '前端-1');
  assert.equal(names[4], '前端');
  assert.equal(new Set(names.slice(0, 4)).size, 4);
  assert.equal(freeName(b, '前端'), '前端-1');
  assert.equal(freeName(b, '前端', rows[4].id), '前端');
});

test('a session token names its session and cannot be made up', () => {
  const s = session(user(), 'tok');
  const t = sessionToken(s);
  assert.equal(sessionOfToken(t)?.id, s.id);
  assert.equal(sessionOfToken(t.replace(/^\d+/, String(s.id + 1))), null);
  assert.equal(sessionOfToken(`${s.id}.`), null);
  assert.equal(sessionOfToken('x'), null);
});

test('who can be written to', () => {
  const [a, b] = [user(), user()];
  const [me, other, sh, foreign] = [session(a, 'me'), session(a, 'Other'), session(a, 'sh', 'bash'), session(b, 'foreign')];
  const from = { ownerId: a, row: me, label: 'me' };
  assert.equal(send(from, 'other', 'hi').to_id, other.id);
  assert.throws(() => send(from, 'me', 'hi'), /自己/);
  assert.throws(() => send(from, 'sh', 'hi'), /普通终端/);
  assert.throws(() => send(from, 'foreign', 'hi'), /没有叫/);
  assert.throws(() => send(from, `#${foreign.id}`, 'hi'), /没有叫/);
  assert.throws(() => send(from, 'other', ' \n'), /空/);
  q.setAgentMail.run(0, other.id);
  assert.throws(() => send(from, 'other', 'hi'), /不接收/);
  assert.equal(findSession(b, 'foreign')?.id, foreign.id);
});

test('only what the server recorded is shown as from an agent', () => {
  const a = user();
  const [me, other] = [session(a, "it's"), session(a, 'other')];
  const m = send({ ownerId: a, row: me, label: '' }, 'other', '第一行\n\x1b[201~第二行');
  assert.ok(!m.text.includes('\x1b'));
  const text = envelope(m);
  const item = { id: '1:0', role: 'user' as const, text };
  assert.deepEqual(markMail(other.id, [item])[0], { ...item, text: m.text, from: { name: "it's", id: me.id } });
  // the same text in another conversation, or one that only looks like it
  assert.equal(markMail(me.id, [item])[0].from, undefined);
  assert.equal(markMail(other.id, [{ ...item, text: text.replace(m.uid, 'aaaaaaaa') }])[0].from, undefined);
  assert.equal(markMail(other.id, [{ ...item, role: 'assistant' as const }])[0].from, undefined);
});

test('input box: empty, a draft on any line, or not there', async () => {
  const box = async (l: string[]) => (await screen(l)).promptBox();
  assert.equal(await box([SEP, '❯ ', SEP, '  ? for shortcuts']), 'empty');
  assert.equal(await box([SEP, '❯ \x1b[2mTry "x"\x1b[0m', SEP]), 'empty');
  assert.equal(await box([SEP, '\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m', SEP, '  model']), 'empty');
  assert.equal(await box([SEP, '› half a', SEP, '  model']), 'draft');
  assert.equal(await box([SEP, '❯ ', '  second line', SEP]), 'draft');
  // Codex before it drew lines around the box
  assert.equal(await box(['  Worked for 2m', '', '\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m', '', '  model high · ~/workspace']), 'empty');
  assert.equal(await box(['  Worked for 2m', '', '› ab', '  cd', '', '  model high · ~/workspace']), 'draft');
  assert.equal(await box(['› an old message', '', 'done · bye', 'me@host:~$ ']), 'none');
  assert.equal(await box(['› 1. Yes', '  2. No', '', '  a · b']), 'none');
  assert.equal(await box(['$ ls', 'a b', '$ ']), 'none');
  assert.equal(await box(['Do you want to proceed?', '❯ 1. Yes', '  2. No']), 'none');
});

test('nothing is typed while a menu is up, a draft is there, or the person is typing', async () => {
  const a = user();
  const [me, other] = [session(a, 'me'), session(a, 'other')];
  const from = { ownerId: a, row: me, label: '' };
  const m = send(from, 'other', 'hi');
  const urgent = send(from, 'other', 'hi', { urgent: true });
  const live = async (status: string, lines = [SEP, '❯ ', SEP], typedAt = 0) => ({ row: other, alive: true, status: status as any, typedAt, screen: await screen(lines) });
  assert.match(await holdUp(await live('waiting'), m), /确认/);
  assert.match(await holdUp(await live('waiting'), urgent), /确认/);
  assert.equal(await holdUp(await live('busy'), m), '');
  assert.equal(await holdUp(await live('busy'), urgent), '');
  assert.match(await holdUp(await live('busy', [SEP, '❯ abc', SEP]), urgent), /没发完/);
  assert.match(await holdUp(await live('busy', ['$ ']), urgent), /输入框/);
  assert.match(await holdUp(await live('busy', undefined, Date.now()), urgent), /正在输入/);
  assert.match(await holdUp(await live('offline'), urgent), /没有连上/);
});

test('two agents stop after many messages until the person is back', async () => {
  const a = user();
  const [me, other] = [session(a, 'me'), session(a, 'other')];
  for (let i = 0; i < DEFAULT_ROUNDS * 2; i++) {
    const [x, y] = i % 2 ? [me, other] : [other, me];
    const m = send({ ownerId: a, row: x, label: '' }, y.name, `${i}`);
    q.mailSent.run(Date.now() - 1000, m.uid);
  }
  const m = send({ ownerId: a, row: me, label: '' }, 'other', 'one more', { urgent: true });
  const live = { row: other, alive: true, status: 'busy' as const, typedAt: 0, screen: await screen([SEP, '❯ ', SEP]) };
  assert.match(await holdUp(live, m), /同意/);
  // the user's own limit, 0 for none
  q.setPrefs.run('{"mailRounds":11}', a);
  assert.equal(await holdUp(live, m), '');
  q.setPrefs.run('{"mailRounds":3}', a);
  assert.match(await holdUp(live, m), /来回 3 轮/);
  q.setPrefs.run('{"mailRounds":0}', a);
  assert.equal(await holdUp(live, m), '');
  q.setPrefs.run('{}', a);
  assert.match(await holdUp(live, m), /来回 10 轮/);
  q.setHuman.run(Date.now(), me.id);
  assert.equal(await holdUp(live, m), '');
});

test('members of one project have only the limit of the project; everybody else the person\'s own', async () => {
  const a = user();
  const [me, other, out] = [session(a, 'me'), session(a, 'other'), session(a, 'out')];
  q.setPrefs.run('{"mailRounds":1}', a);
  const insert = { owner_id: a, goal: '', host_id: host, cwd: '/', base_branch: '', folder_id: null, status: 'active', dev_limit: 0, created_at: 1, updated_at: 1 };
  const proj = (name: string, max_rounds: number) => Number(q.insertProject.run({ ...insert, name, max_rounds }).lastInsertRowid);
  const join = (p: number, s: { id: number }) => db.prepare("insert into project_members (project_id, session_id, role_key, role_title, agent, created_at) values (?, ?, 'dev', ?, 'claude', 1)").run(p, s.id, `成员${s.id}`);
  const [p, elsewhere] = [proj('一起', 30), proj('别处', 0)];
  join(p, me);
  join(p, other);
  join(elsewhere, out);
  const talk = (x: typeof me, y: typeof me, times: number) => {
    for (let i = 0; i < times; i++) q.mailSent.run(Date.now() - 1000, send({ ownerId: a, row: i % 2 ? y : x, label: '' }, (i % 2 ? x : y).name, `${i}`).uid);
  };
  const live = async (row: typeof me) => ({ row, alive: true, status: 'busy' as const, typedAt: 0, screen: await screen([SEP, '❯ ', SEP]) });
  talk(me, other, 29);
  const m = send({ ownerId: a, row: me, label: '' }, 'other', 'more');
  assert.equal(await holdUp(await live(other), m), '');
  assert.ok(nextBatch(other.id, true).some((x) => x.uid === m.uid));
  talk(me, other, 1);
  assert.match(await holdUp(await live(other), m), /30 条上限/);
  db.prepare('update projects set max_rounds = 0 where id = ?').run(p);
  talk(me, other, 10);
  assert.equal(await holdUp(await live(other), m), '', '0：不会停');
  // in another project, or in none: the person's own
  talk(me, out, 2);
  assert.match(await holdUp(await live(out), send({ ownerId: a, row: me, label: '' }, 'out', 'more')), /来回 1 轮/);
});

test('what waits goes in as one prompt and is shown one by one', () => {
  const a = user();
  const [x, y, z] = [session(a, 'x'), session(a, 'y'), session(a, 'z')];
  const say = (row: typeof x, text: string, o = {}) => send({ ownerId: a, row, label: '' }, 'z', text, o);
  const ms = [say(x, 'one'), say(y, 'two', { ask: true }), say(x, 'three')];
  const ask2 = say(x, 'four', { ask: true });
  assert.deepEqual(nextBatch(z.id, false).map((m) => m.uid), ms.map((m) => m.uid));
  assert.equal(nextBatch(z.id, true).length, 3);
  for (const m of ms) {
    q.mailSent.run(1, m.uid);
    q.mailBatched.run(ms[0].uid, m.uid);
  }
  assert.deepEqual(nextBatch(z.id, false).map((m) => m.uid), [ask2.uid]);
  // busy with a question: only urgent ones come in between
  q.mailSent.run(Date.now(), ms[1].uid);
  assert.deepEqual(nextBatch(z.id, true), []);
  const now = say(y, 'now', { urgent: true });
  assert.deepEqual(nextBatch(z.id, true).map((m) => m.uid), [now.uid]);
  const text = ms.map(envelope).join('\n\n');
  const shown = markMail(z.id, [{ id: '7:0', role: 'user', text: text.slice(0, 200), truncated: true }]);
  assert.deepEqual(shown.map((i) => [i.id, i.text, i.from?.name, i.truncated]), [['7:0', 'one', 'x', undefined], ['7:0.1', 'two', 'y', undefined], ['7:0.2', 'three', 'x', undefined]]);
  // not cut, merged by the agent with the person's own words
  const mixed = markMail(z.id, [{ id: '8:0', role: 'user', text: `mine\n${text}\nmine too` }]);
  assert.deepEqual(mixed.map((i) => [i.text, i.from?.name]), [['mine', undefined], ['one', 'x'], ['two', 'y'], ['three', 'x'], ['mine too', undefined]]);
  assert.match(envelope({ ...now, created_at: Date.now() - 5 * 60_000 }), /5 分钟前写的/);
  assert.ok(!envelope(now).includes('分钟前'));
  // two that have gone on for too long don't hold up the others
  q.setPrefs.run('{"mailRounds":1}', a);
  assert.deepEqual(nextBatch(z.id, false).map((m) => m.uid), [now.uid]);
});

test('the tw command is valid shell and says so outside a session', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-cli-')), 'tw');
  fs.writeFileSync(f, TW_SCRIPT);
  assert.equal(spawnSync('bash', ['-n', f]).status, 0);
  const r = spawnSync('bash', [f, 'list'], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /会话里使用/);
  assert.match(spawnSync('bash', [f], { encoding: 'utf8' }).stdout, /tw send/);
  fs.rmSync(path.dirname(f), { recursive: true });
});

test('the text to give another agent holds a command its shell takes as it is', () => {
  const t = contactText({ name: "it's 前端", agent: 'codex', host: '本机', cwd: '/w', note: '' });
  const cmd = /运行：\S+ (.*)/.exec(t)![1];
  assert.equal(spawnSync('bash', ['-c', `printf '%s|' ${cmd}`], { encoding: 'utf8' }).stdout, "send|it's 前端|内容|");
});

test('a question: the answer reaches the asker, by command or as a message', async () => {
  const a = user();
  const [me, other] = [session(a, 'asker'), session(a, 'expert')];
  const ask = send({ ownerId: a, row: me, label: '' }, 'expert', '几点了', { ask: true });
  assert.match(envelope(ask), /直接回答就行/);
  assert.equal(markMail(other.id, [{ id: '1:0', role: 'user', text: envelope(ask) }])[0].text, '几点了');
  q.mailSent.run(Date.now(), ask.uid);
  // it has done: what it said last is the answer
  const waiting = awaitAnswer(ask.uid, 2000, new AbortController().signal);
  answer(ask, '三点');
  assert.equal(await waiting, '三点');
  const back = q.mailHistory.all(a, Date.now() + 1, 1)[0];
  assert.deepEqual([back.answers, back.status], [ask.uid, 'sent']); // not typed in as well
  // nobody waiting any more: it stays queued to be typed in
  const late = send({ ownerId: a, row: me, label: '' }, 'expert', '几号了', { ask: true });
  q.mailSent.run(Date.now(), late.uid);
  assert.equal(await awaitAnswer(late.uid, 10, AbortSignal.abort()), null);
  answer(late, '23 号');
  const said = q.mailHistory.all(a, Date.now() + 1, 1)[0];
  assert.equal(said.status, 'queued');
  assert.match(envelope(said), /回答你问的「几号了」/);
  assert.doesNotMatch(envelope(said), /回复请运行/);
});

test('sent with `tw send` while a question is open: a message like any other, not the answer; neither is lost', () => {
  const a = user();
  const [me, other] = [session(a, '问的人'), session(a, '被问的')];
  const ask = send({ ownerId: a, row: me, label: '' }, '被问的', '接口改好了吗', { ask: true });
  q.mailSent.run(Date.now() - 1000, ask.uid);
  const aside = send({ ownerId: a, row: other, label: '' }, '问的人', '顺便说一下：构建机要重启');
  assert.equal(aside.answers, null);
  assert.equal(q.mailByUid.get(ask.uid)!.answer, null, '问题还开着');
  assert.equal(aside.status, 'queued');
  // the asker is told what it is not
  assert.match(envelope(aside), /你问它的「接口改好了吗」还没答完，答案会另外送来/);
  assert.match(envelope(aside), /构建机要重启/);
  answer(ask, '改好了');
  const got = q.mailHistory.all(a, Date.now() + 1, 1)[0];
  assert.equal(got.answers, ask.uid);
  // it may have answered by that message, and ended with "told it": so the asker is pointed there
  assert.ok(got.text.startsWith('改好了') && got.text.includes(`#${aside.uid}`), got.text);
  assert.doesNotMatch(envelope(aside), /还没答完/);
  // nothing sent on the side: only the answer
  const next = send({ ownerId: a, row: me, label: '' }, '被问的', '还有吗', { ask: true });
  q.mailSent.run(Date.now() + 1000, next.uid);
  answer(q.mailByUid.get(next.uid)!, '没有了');
  assert.equal(q.mailByUid.get(next.uid)!.answer, '没有了');
});

test('other devices: addressed by name, a repeated message counts once', () => {
  const a = user();
  const [me] = [session(a, 'here'), session(a, 'there')];
  q.insertPeer.run({ owner_id: a, name: '4090', my_name: 'pc', url: 'http://127.0.0.1:1', token: 'x', own_token_id: null, instance: 'other', created_at: 1 });
  const peer = q.peersOf.all(a)[0];
  const out = send({ ownerId: a, row: me, label: '' }, '4090/训练', 'hi', { ask: true });
  assert.deepEqual([out.to_id, out.to_peer, out.to_name], [null, peer.id, '4090/训练']);
  const from = { ownerId: a, row: null, label: '训练', peer };
  const back = send(from, 'whatever it was called', '好', { uid: 'abcdefgh', answers: out.uid });
  assert.deepEqual([back.to_id, back.from_name, back.answers], [me.id, '4090/训练', out.uid]);
  assert.equal(q.mailByUid.get(out.uid)!.answer, '好');
  assert.equal(send(from, 'here', '好', { uid: 'abcdefgh' }).uid, back.uid);
  assert.throws(() => send(from, 'nobody', '好', { uid: 'abcdefgi' }), /没有叫/);
  // no passing on to a third device
  assert.throws(() => send(from, '4090/训练', '好', { uid: 'abcdefgj' }), /没有叫/);
});

test('taken in: only once the log has it as a prompt, not while it is queued or quoted', async () => {
  const a = user();
  const [me, other] = [session(a, 'me'), session(a, 'other')];
  const m = send({ ownerId: a, row: me, label: 'me' }, 'other', '看看 "这个"\n第二行');
  const text = `<pasted_content id="1">\n${envelope(q.mailByUid.get(m.uid)!)}\n</pasted_content>`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-mail-'));
  const file = path.join(dir, 'log.jsonl');
  const local = new Host({ id: 1, name: 'l', kind: 'local', address: '', port: 22, ssh_user: '' } as any);
  const put = (o: object) => fs.appendFileSync(file, JSON.stringify(o) + '\n');
  put({ type: 'queue-operation', operation: 'enqueue', content: text });
  put({ type: 'last-prompt', lastPrompt: text });
  put({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `收到 [Banyan 消息 #${m.uid} 来自…` }] } });
  assert.deepEqual(await inLog(other.agent, local, file, [m.uid]), []);
  put({ type: 'attachment', attachment: { type: 'queued_command', prompt: text } });
  assert.deepEqual(await inLog(other.agent, local, file, [m.uid, 'aaaaaaaa']), [m.uid]);
  fs.rmSync(dir, { recursive: true });
});

test('the head with the old name is still recognized, in the page and in the log', async () => {
  const a = user();
  const [me, other] = [session(a, 'me'), session(a, 'other')];
  const m = q.mailByUid.get(send({ ownerId: a, row: me, label: 'me' }, 'other', '改名前发的').uid)!;
  const now = envelope(m);
  assert.match(now, /^\[Banyan 消息 #/);
  const old = now.replace('[Banyan 消息', '[tmux-web 消息');
  for (const text of [now, old]) {
    const [it, ...more] = markMail(other.id, [{ id: '1', role: 'user', text } as any]);
    assert.deepEqual([it.text, it.from?.name, more.length], ['改名前发的', 'me', 0]);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-mail-'));
  const file = path.join(dir, 'log.jsonl');
  const local = new Host({ id: 1, name: 'l', kind: 'local', address: '', port: 22, ssh_user: '' } as any);
  const put = (text: string) => fs.writeFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
  put(`消息 #${m.uid} 是什么`);
  assert.deepEqual(await inLog(other.agent, local, file, [m.uid]), []);
  for (const text of [now, old]) {
    put(text);
    assert.deepEqual(await inLog(other.agent, local, file, [m.uid]), [m.uid]);
  }
  fs.rmSync(dir, { recursive: true });
});

test('an answer is found however much was done before it', async () => {
  const a = user();
  const [me, other] = [session(a, '问的'), session(a, '答的')];
  const ask = (text: string) => send({ ownerId: a, row: me, label: '' }, '答的', text, { ask: true });
  const local = new Host({ id: 1, name: '本机', kind: 'local', address: 'localhost', port: 0, ssh_user: '', created_at: 1 } as any);
  const work = (n: number, pad = '') =>
    Array.from({ length: n }, (_, i) => [
      cc.assistant([{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: `echo ${i}` } }]),
      cc.user([{ type: 'tool_result', tool_use_id: `t${i}`, content: `${i}${pad}` }]),
    ]).flat();
  for (const [times, pad] of [[20, ''], [150, ''], [3000, ''], [40, 'x'.repeat(200_000)]] as const) {
    const [one, two, none] = [ask('第一个'), ask('第二个'), ask('还没打进去')];
    const file = writeLines(`ask-${times}.jsonl`, [
      cc.user('以前的话'),
      cc.assistant([{ type: 'text', text: '以前的回答' }]),
      cc.user(envelope(one)),
      cc.assistant([{ type: 'text', text: '我先看看' }]),
      ...work(times, pad),
      cc.assistant([{ type: 'text', text: '答案一' }]),
      cc.user(envelope(two)),
      ...work(times, pad),
    ]);
    const got = await repliesTo('claude', local, file, [one, two, none]);
    assert.equal(got.get(one.uid)?.text, '答案一', `${times} 次工具`);
    assert.ok(got.has(two.uid) && got.get(two.uid) === undefined, '在记录里，但还没回答');
    assert.ok(!got.has(none.uid));
    db.prepare('delete from agent_mail where owner_id = ?').run(a);
  }
});

test('no input box for a minute: the message says what is wrong and what to do; before and after it does not', async (t) => {
  const u = user();
  const from = session(u, 'boxless-a');
  const to = session(u, 'boxless-b');
  const m = send({ ownerId: u, row: from, label: '' }, to.name, '你好');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 });
  const live = async (lines: string[]) => ({ row: to, alive: true, status: 'idle' as const, typedAt: 0, screen: await screen(lines) });
  const gone = await live(['$ ']);
  assert.equal(await holdUp(gone, m), '没有看到输入框');
  t.mock.timers.tick(50_000);
  assert.equal(await holdUp(gone, m), '没有看到输入框');
  t.mock.timers.tick(15_000);
  assert.match(await holdUp(gone, m), /菜单.*退出.*「终端」.*自动送达/);
  assert.equal(await holdUp(await live(['─'.repeat(69) + ' 某某应用 ─', '❯ ', '─'.repeat(80)]), m), '', '标题在边线里也能送');
  assert.equal(await holdUp(gone, m), '没有看到输入框', '重新算');
});
