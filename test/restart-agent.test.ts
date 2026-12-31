import './helpers.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { config } from '../src/server/config.js';
import { db, q } from '../src/server/db.js';
import { resumeMail, send } from '../src/server/mail.js';
import { createSession, getLive } from '../src/server/sessions.js';

const tmux = (...args: string[]) => spawnSync('tmux', ['-L', config.tmuxSocket, ...args], { encoding: 'utf8' }).stdout.trim();
after(() => void tmux('kill-server'));
const HOME = process.env.HOME!;
async function until(what: string, ok: () => boolean) {
  for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (ok()) return;
  assert.fail(`没有等到${what}`);
}

test('only the agent is restarted: same tmux session and conversation, with the new options; where it is not running, nothing changes', { skip: spawnSync('tmux', ['-V']).status !== 0 }, async () => {
  const bin = path.join(HOME, 'bin');
  const log = path.join(HOME, 'runs');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(HOME, '.bash_profile'), `export PATH="${bin}:$PATH"\n`);
  // it says how it was started, draws the input box, and stays
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/bash\necho "$*" >> "${log}"\nprintf '%s\\n' '────────────────────' '❯ ' '────────────────────'\ntrap 'exit 0' TERM\nwhile :; do read -r -t 0.1 _; done\n`, { mode: 0o755 });
  const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);

  const hostId = Number(db.prepare("insert into hosts (name, kind, address, ssh_user, created_at) values ('本机', 'local', 'localhost', '', 1)").run().lastInsertRowid);
  const owner = q.userById.get(Number(db.prepare("insert into users (username, password_hash, created_at) values ('ra', 'x', 1)").run().lastInsertRowid))!;
  const row = await createSession(owner, { agent: 'claude', name: 'ra', hostId, cwd: HOME, args: '--model opus', groupId: null, share: 'none' });
  await until('第一次启动', () => runs().length === 1);
  const id = q.sessionById.get(row.id)!.agent_session_id!;
  const pane = () => tmux('display-message', '-p', '-t', `=tw-${row.id}:`, '#{session_created} #{pane_id} #{pane_pid}');
  const before = pane();
  assert.ok(before);

  await getLive(row.id)!.restartAgent(false, '--model sonnet');
  assert.deepEqual(runs(), [`--session-id ${id} --model opus`, `--session-id ${id} --model sonnet`]);
  assert.equal(pane(), before, '还是原来的 tmux 窗格');
  assert.equal(q.sessionById.get(row.id)!.args, '--model sonnet');

  // it has ended by itself: a 404, by which the page knows to start the whole session again
  const child = spawnSync('pgrep', ['-P', before.split(' ')[2], 'claude'], { encoding: 'utf8' }).stdout.trim();
  process.kill(Number(child), 'SIGTERM');
  await until('它结束', () => spawnSync('pgrep', ['-P', before.split(' ')[2], 'claude']).status !== 0);
  await assert.rejects(getLive(row.id)!.restartAgent(false, '--model fable'), (e: any) => e.status === 404 && /没有在运行的 claude/.test(e.message));
  assert.equal(q.sessionById.get(row.id)!.args, '--model sonnet', '没重启成，参数也不变');
  assert.equal(runs().length, 2);
});

test('what was waiting when the program ended goes in after the start, also to one that is at work', { skip: spawnSync('tmux', ['-V']).status !== 0 }, async () => {
  const owner = Number(db.prepare("insert into users (username, password_hash, created_at) values ('rm', 'x', 1)").run().lastInsertRowid);
  const hostId = Number(db.prepare("insert into hosts (name, kind, address, ssh_user, created_at) values ('本机2', 'local', 'localhost', '', 1)").run().lastInsertRowid);
  const row = await createSession(q.userById.get(owner)!, { agent: 'claude', name: 'rm', hostId, cwd: HOME, args: '', groupId: null, share: 'none' });
  const live = getLive(row.id)!;
  await until('输入框', () => !!live.screen?.claudeReady());
  await until('连上后空闲', () => live.status === 'idle');
  await new Promise((r) => setTimeout(r, 3000)); // nothing else is about to look for messages
  const m = send({ ownerId: owner, row: null, label: '脚本' }, 'rm', '压着的消息'); // recorded, and not sent on its way
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(q.mailByUid.get(m.uid)!.status, 'queued');
  resumeMail();
  await until('送达', () => q.mailByUid.get(m.uid)!.status === 'sent');
});
