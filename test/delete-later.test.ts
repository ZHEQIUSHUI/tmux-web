import './helpers.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { config } from '../src/server/config.js';
import { db, q, type SessionRow } from '../src/server/db.js';
import { forgetHost } from '../src/server/host.js';
import { send, sessionToken } from '../src/server/mail.js';
import { noticesFor } from '../src/server/notify.js';
import { backend, deleteSession, deleteSessionsOf, dropRecord, finishDeletes, keepSession, LiveSession, sessionView } from '../src/server/sessions.js';

const owner = Number(db.prepare("insert into users (username, password_hash, created_at) values ('del', 'x', 1)").run().lastInsertRowid);
let n = 0;
/** A machine nobody answers on: port 9 of this one. */
const farHost = () => Number(db.prepare("insert into hosts (name, kind, address, port, ssh_user, created_at) values (?, 'ssh', '127.0.0.1', 9, 'nobody', 1)").run(`远处${++n}`).lastInsertRowid);
const session = (hostId: number, name = `会话${++n}`, cwd = '/tmp') =>
  q.sessionById.get(Number(db.prepare("insert into sessions (name, owner_id, share, agent, cwd, args, host_id, created_at) values (?, ?, 'none', 'claude', ?, '', ?, ?)").run(name, owner, cwd, hostId, Date.now()).lastInsertRowid))!;

test('the machine cannot be reached: deleting says so, and the session stays in the list', async () => {
  const row = session(farHost());
  await assert.rejects(() => deleteSession(row.id), /没删掉.*agent 可能还在跑/s);
  assert.ok(q.sessionById.get(row.id));
});

const tmuxName = (id: number) => `tw-${id}`;
const sh = (cmd: string, ...args: string[]) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  assert.equal(r.status, 0, `${cmd} ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const tmux = (...args: string[]) => spawnSync('tmux', ['-L', config.tmuxSocket, ...args], { encoding: 'utf8' });
const running = (row: SessionRow) => tmux('has-session', '-t', `=${tmuxName(row.id)}`).status === 0;
/** Its program, as if started before the machine went away. */
const program = (row: SessionRow, token = sessionToken(row)) => {
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', tmuxName(row.id), 'sleep 600');
  if (token) tmux('set-option', '-t', `=${tmuxName(row.id)}:`, '@tw_session', token);
  assert.ok(running(row));
};
/** The machine is there again. */
const back = (row: SessionRow) => {
  db.prepare("update hosts set kind = 'local' where id = ?").run(row.host_id);
  forgetHost(row.host_id);
};
const stuck = async (row: SessionRow, removeWorktree?: true | 'clean') => {
  await assert.rejects(() => deleteSession(row.id, { removeWorktree }), { status: 409, code: 'delete-pending' });
  return row;
};
after(() => void tmux('kill-server'));

test('back again: the delete is finished, and said', async () => {
  const row = session(farHost());
  program(row);
  await stuck(row);
  await finishDeletes();
  assert.ok(q.sessionById.get(row.id) && running(row), '还是连不上：什么都没变');
  const me = q.userById.get(owner)!;
  assert.match(sessionView(me).find((s) => s.id === row.id)!.deleting!.error, /没删掉/);
  back(row);
  await finishDeletes();
  assert.ok(!q.sessionById.get(row.id) && !q.pendingDelete.get(row.id) && !running(row));
  const said = noticesFor(me).at(-1)!;
  assert.deepEqual([said.sessionId, said.title], [row.id, '会话已删除']);
  assert.ok(!noticesFor({ ...me, id: 999 }).some((x) => x.sessionId === row.id), '别人看不到');
});

test('another session that has the name by now is left alone; one that cannot be told apart too', async () => {
  const [a, b] = [session(farHost()), session(farHost())];
  await stuck(a);
  await stuck(b);
  program(a, `${a.id}.somebodyelse`);
  program(b, '');
  back(a);
  back(b);
  await finishDeletes();
  assert.ok(!q.sessionById.get(a.id) && running(a), '不是它：没有动，记录删掉');
  assert.ok(q.sessionById.get(b.id) && running(b));
  assert.match(q.pendingDelete.get(b.id)!.error, /认不出/);
});

test('while it waits: no messages, no restart, and opening it does not start it', async () => {
  const [row, me] = [session(farHost(), '等删的'), session(farHost(), '发的')];
  const live = new LiveSession(row);
  await stuck(row);
  back(row);
  assert.throws(() => send({ ownerId: owner, row: me, label: '' }, '等删的', '在吗'), /等待删除/);
  await assert.rejects(() => live.start(true), { status: 409 });
  assert.ok(!running(row));
});

test('cancelled: an ordinary session again', async () => {
  const row = session(farHost(), '不删了');
  program(row);
  await stuck(row);
  await keepSession(row.id);
  back(row);
  await finishDeletes();
  assert.ok(q.sessionById.get(row.id) && running(row));
  assert.ok(send({ ownerId: owner, row: null, label: '' }, '不删了', '在吗'));
  await assert.rejects(() => keepSession(row.id), { status: 409 });
});

test('only the record: of one that waits, and what runs is left', async () => {
  const row = session(farHost());
  program(row);
  await assert.rejects(() => dropRecord(row.id), { status: 409 });
  await stuck(row);
  await dropRecord(row.id);
  assert.ok(!q.sessionById.get(row.id) && !q.pendingDelete.get(row.id) && running(row));
});

test('its directory is looked at when it is really deleted: changed or in use by then, it stays', async () => {
  const root = fs.mkdtempSync(path.join(process.env.HOME!, 'repo-'));
  const git = (...args: string[]) => sh('git', '-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args);
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', '1');
  const tree = (name: string) => (git('worktree', 'add', '-q', '-b', name, `${root}-${name}`), `${root}-${name}`);
  const [clean, changed, shared] = [tree('clean'), tree('changed'), tree('shared')];
  const rows = [clean, changed, shared].map((d) => session(farHost(), undefined, d));
  for (const r of rows) await stuck(r, true);
  fs.writeFileSync(path.join(changed, 'new.txt'), '后来写的');
  for (const r of rows) back(r);
  session(rows[2].host_id, '也在这里', shared);
  await finishDeletes();
  assert.deepEqual([clean, changed, shared].map((d) => fs.existsSync(d)), [false, true, true]);
  assert.ok(rows.every((r) => !q.sessionById.get(r.id)));
  const said = noticesFor(q.userById.get(owner)!).map((x) => x.text).join('\n');
  assert.ok(said.includes(changed) && said.includes(shared) && !said.includes(clean));
});

test('a user whose sessions could not be deleted stays too; with the machine there, one delete is enough', async () => {
  const other = Number(db.prepare("insert into users (username, password_hash, created_at) values ('del2', 'x', 1)").run().lastInsertRowid);
  const row = session(farHost(), '他的');
  db.prepare('update sessions set owner_id = ? where id = ?').run(other, row.id);
  await assert.rejects(() => deleteSessionsOf(other), /他的/);
  back(row);
  await deleteSessionsOf(other);
  assert.ok(!q.sessionById.get(row.id));
});

test('the terminal server is just going, its last session having ended: asked again, not taken for a failure', async () => {
  const answers = ['server exited unexpectedly', 'lost server', 'no server running on /tmp/x'];
  let asked = 0;
  const host = { exec: async () => Promise.reject(Object.assign(new Error(answers[Math.min(asked++, 2)]), { code: 1 })) };
  assert.equal(await backend.end({ name: 'tw-1', socket: 'x', host: host as any }, 't', true), 'gone');
  assert.equal(asked, 3);
  // it keeps saying so: then it is not known
  answers[2] = answers[0];
  asked = 0;
  await assert.rejects(() => backend.end({ name: 'tw-1', socket: 'x', host: host as any }, 't', true), /server exited/);
});
