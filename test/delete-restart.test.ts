import './helpers.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, test } from 'node:test';
import { config } from '../src/server/config.js';
import { db, q } from '../src/server/db.js';
import { backend, createSession, deleteSession, getLive, restartSession } from '../src/server/sessions.js';

const tmux = (...args: string[]) => spawnSync('tmux', ['-L', config.tmuxSocket, ...args], { encoding: 'utf8' });
after(() => void tmux('kill-server'));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('deleted while it is being restarted: nothing of it is left running', { skip: spawnSync('tmux', ['-V']).status !== 0 }, async () => {
  const hostId = Number(db.prepare("insert into hosts (name, kind, address, ssh_user, created_at) values ('本机', 'local', 'localhost', '', 1)").run().lastInsertRowid);
  const owner = q.userById.get(Number(db.prepare("insert into users (username, password_hash, created_at) values ('dr', 'x', 1)").run().lastInsertRowid))!;
  const input = { agent: 'bash' as const, hostId, cwd: process.env.HOME!, args: '', groupId: null, share: 'none' as const };
  const left: string[] = [];
  // the moment of the delete moves through the restart, whose slow part is made slower
  const create = backend.create.bind(backend);
  const moments = [0, 20, 40, 60, 90, 120, 160, 200, 250];
  const made = [];
  for (const ms of moments) made.push({ ms, row: await createSession(owner, { ...input, name: `r${ms}` }) });
  backend.create = async (...a) => (await wait(150), create(...a));
  try {
    await Promise.all(
      made.map(async ({ ms, row }) => {
        const restart = restartSession(row.id).catch(() => {});
        await wait(ms);
        await deleteSession(row.id);
        await restart;
        await wait(400);
        assert.ok(!q.sessionById.get(row.id) && !getLive(row.id));
        if (tmux('has-session', '-t', `=tw-${row.id}`).status === 0) left.push(`${ms}ms`);
      }),
    );
  } finally {
    backend.create = create;
  }
  assert.deepEqual(left, []);
});
