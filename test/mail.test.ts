import './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { db, freeName, q, separateNames } from '../src/server/db.js';
import { awaitAnswer, envelope, findSession, holdUp, markMail, MAX_EXCHANGE, send, sessionOfToken, sessionToken } from '../src/server/mail.js';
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
  separateNames();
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
  assert.match(await holdUp(await live('busy'), m), /忙/);
  assert.equal(await holdUp(await live('busy'), urgent), '');
  assert.match(await holdUp(await live('busy', [SEP, '❯ abc', SEP]), urgent), /没发完/);
  assert.match(await holdUp(await live('busy', ['$ ']), urgent), /输入框/);
  assert.match(await holdUp(await live('busy', undefined, Date.now()), urgent), /正在输入/);
  assert.match(await holdUp(await live('offline'), urgent), /没有连上/);
});

test('two agents stop after many messages until the person is back', async () => {
  const a = user();
  const [me, other] = [session(a, 'me'), session(a, 'other')];
  for (let i = 0; i < MAX_EXCHANGE; i++) {
    const [x, y] = i % 2 ? [me, other] : [other, me];
    const m = send({ ownerId: a, row: x, label: '' }, y.name, `${i}`);
    q.mailSent.run(Date.now() - 1000, m.uid);
  }
  const m = send({ ownerId: a, row: me, label: '' }, 'other', 'one more', { urgent: true });
  const live = { row: other, alive: true, status: 'busy' as const, typedAt: 0, screen: await screen([SEP, '❯ ', SEP]) };
  assert.match(await holdUp(live, m), /同意/);
  q.setHuman.run(Date.now(), me.id);
  assert.equal(await holdUp(live, m), '');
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
  // it used `tw send` instead of just answering: counts as the answer
  const waiting = awaitAnswer(ask.uid, 2000, new AbortController().signal);
  const back = send({ ownerId: a, row: other, label: '' }, 'asker', '三点');
  assert.equal(back.answers, ask.uid);
  assert.equal(await waiting, '三点');
  assert.equal(q.mailByUid.get(back.uid)!.status, 'sent'); // not typed in as well
  // nobody waiting any more: it stays queued to be typed in
  const late = send({ ownerId: a, row: me, label: '' }, 'expert', '几号了', { ask: true });
  q.mailSent.run(Date.now(), late.uid);
  assert.equal(await awaitAnswer(late.uid, 10, AbortSignal.abort()), null);
  const said = send({ ownerId: a, row: other, label: '' }, 'asker', '23 号');
  assert.equal(q.mailByUid.get(said.uid)!.status, 'queued');
  assert.match(envelope(said), /回答你问的「几号了」/);
  assert.doesNotMatch(envelope(said), /回复请运行/);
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
