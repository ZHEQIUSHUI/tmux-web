import './helpers.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { db, q } from '../src/server/db.js';
import { Screen } from '../src/server/screen.js';
import { LiveSession } from '../src/server/sessions.js';

const host = Number(db.prepare("insert into hosts (name, kind, address, ssh_user, created_at) values ('h', 'local', 'localhost', '', 1)").run().lastInsertRowid);
const owner = Number(db.prepare("insert into users (username, password_hash, created_at) values ('once', 'x', 1)").run().lastInsertRowid);
const session = (name: string) =>
  q.sessionById.get(Number(db.prepare("insert into sessions (name, owner_id, share, agent, cwd, args, host_id, created_at) values (?, ?, 'none', 'claude', '/', '', ?, 1)").run(name, owner, host).lastInsertRowid))!;

test('a message typed in before the server restarted is not typed again when the page retries', async () => {
  const row = session('重启');
  const typed: string[] = [];
  const send = (live: LiveSession) => live.serializeInput('m-1', async (markSent) => (typed.push('只该到一次'), markSent()));
  assert.deepEqual(await send(new LiveSession(row)), { dedup: false });
  assert.deepEqual(await send(new LiveSession(row)), { dedup: true });
  assert.deepEqual(typed, ['只该到一次']);
});

const never = () => new Promise<void>(() => {});
const fail = (o: object) => () => Promise.reject(Object.assign(new Error(), o));

test('cut off while typing: not typed again, the page is told it is not certain; with a new id it goes', async () => {
  const row = session('断了');
  void new LiveSession(row).serializeInput('m', (_, typing) => typing(never)); // the server goes away here
  await new Promise((r) => setTimeout(r, 10));
  const typed: string[] = [];
  const again = (id: string) => new LiveSession(row).serializeInput(id, (_, typing) => typing(async () => void typed.push(id)));
  for (let i = 0; i < 2; i++) await assert.rejects(() => again('m'), (e: any) => e.status === 409 && e.code === 'unsure' && /不确定有没有发出/.test(e.message));
  assert.deepEqual(typed, []);
  await again('m2');
  assert.deepEqual(typed, ['m2']);
});

test('certain that nothing got there: a retry types it; the connection lost midway: it does not', async () => {
  const live = new LiveSession(session('连不上'));
  const typed: string[] = [];
  const send = (id: string, op: () => Promise<void>) => live.serializeInput(id, (_, typing) => typing(op));
  const ok = (id: string) => async () => void typed.push(id);
  const clean = [
    { ssh: true, code: 255, message: 'ssh: connect to host 10.0.0.1 port 22: Connection refused' },
    { ssh: true, code: 255, message: 'Connection timed out during banner exchange' },
    { code: 1, message: "tmux load-buffer: can't find session: tw-1" },
    { code: 'ENOENT', message: 'spawn tmux ENOENT' },
  ];
  for (const [i, e] of clean.entries()) {
    await assert.rejects(() => send(`c${i}`, fail(e)), (x: any) => x.message === e.message);
    assert.deepEqual(await send(`c${i}`, ok(`c${i}`)), { dedup: false });
  }
  for (const [i, e] of [{ ssh: true, code: 255, message: 'client_loop: send disconnect: Broken pipe' }, { code: -1, message: 'exit null' }].entries()) {
    await assert.rejects(() => send(`u${i}`, fail(e)), { code: 'unsure' });
    await assert.rejects(() => send(`u${i}`, ok(`u${i}`)), { code: 'unsure' });
  }
  assert.deepEqual(typed, ['c0', 'c1', 'c2', 'c3']);
  // something else goes wrong before any typing: nothing noted
  await assert.rejects(() => live.serializeInput('early', () => Promise.reject(new Error('在等确认'))), /在等确认/);
  assert.deepEqual(await send('early', ok('early')), { dedup: false });
});

test('the same id while the first is still being typed waits for how that goes', async () => {
  const live = new LiveSession(session('同时'));
  let let_go!: () => void;
  const first = live.serializeInput('x', (_, typing) => typing(() => new Promise((r) => (let_go = r))));
  let typed = 0;
  const second = live.serializeInput('x', (_, typing) => typing(async () => void typed++));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await Promise.race([second, 'waiting']), 'waiting');
  let_go();
  assert.deepEqual([await first, await second, typed], [{ dedup: false }, { dedup: true }, 0]);
});

test('ids count within their session, for a week, and go with it', async () => {
  const [a, b] = [session('甲'), session('乙')];
  const send = async (row: typeof a) => (await new LiveSession(row).serializeInput('same', async () => {})).dedup;
  assert.deepEqual([await send(a), await send(b), await send(a)], [false, false, true]);
  const age = (days: number) => db.prepare('update sent_msgs set at = ? where session_id = ?').run(Date.now() - days * 86400_000, a.id);
  age(6);
  assert.equal(await send(a), true);
  age(8);
  assert.equal(await send(a), false);
  q.deleteSession.run(a.id);
  assert.equal((db.prepare('select count(*) n from sent_msgs where session_id = ?').get(a.id) as { n: number }).n, 0);
});

test("a bare Enter never sends the agent's dimmed suggestion unseen", async () => {
  const sep = '─'.repeat(60);
  const at = async (...lines: string[]) => {
    const live = new LiveSession(session('回车'));
    const s = (live.screen = new Screen(80, 20));
    s.write(Buffer.from('\x1b[H\x1b[2J' + lines.join('\r\n')));
    return live;
  };
  const box = (text: string) => at('● 做完了', sep, `❯ ${text}`, sep);
  await assert.rejects(async () => (await box('\x1b[2m/auto-mode-setup\x1b[0m')).refuseHint(), (e: any) => e.status === 409 && e.message.includes('「/auto-mode-setup」'));
  // something typed, nothing there, or a menu: Enter is what it always was
  await (await box('写好的话')).refuseHint();
  await (await box('')).refuseHint();
  await (await at('Do you want to proceed?', '❯ 1. Yes', '  2. No', '', 'Esc to cancel')).refuseHint();
});
