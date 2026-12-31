import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { TmuxBackend } from '../src/server/backend/tmux.js';
import { config, OWN_VARS } from '../src/server/config.js';
import { Host } from '../src/server/host.js';
import { tmp } from './helpers.js';

// nothing here opens the database: that is what the guard is asked about
const GUARD = path.resolve('scripts/test-guard.mjs');
const guard = (env: Record<string, string>) => spawnSync(process.execPath, [GUARD], { env: { PATH: process.env.PATH!, ...env }, encoding: 'utf8' });

test('tests only run in a temporary directory of their own', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'g-'));
  const ok = { DATA_DIR: path.join(root, 'data'), HOME: path.join(root, 'home'), TMUX_TMPDIR: root, TMUX_SOCKET_NAME: 'tw-test-x' };
  assert.equal(guard(ok).status, 0);
  const before = fs.readdirSync(root);

  const refused = (env: Record<string, string>, why: RegExp) => {
    const r = guard(env);
    assert.equal(r.status, 1);
    assert.match(r.stderr, why);
  };
  // stands for the running server's: empty, and it stays so
  const live = fs.mkdtempSync(path.join(os.tmpdir(), 'pretend-live-'));
  try {
    refused({ ...ok, DATA_DIR: live }, /DATA_DIR 不在/);
    refused({ ...ok, DATA_DIR: path.join(live, 'data') }, /DATA_DIR 不在/);
    refused({ ...ok, DATA_DIR: '' }, /没有设置/);
    refused({ ...ok, HOME: live }, /HOME 不在/);
    refused({ ...ok, TMUX_SOCKET_NAME: 'tw' }, /TMUX_SOCKET_NAME/);
    fs.symlinkSync(live, path.join(root, 'link'));
    refused({ ...ok, DATA_DIR: path.join(root, 'link', 'data') }, /DATA_DIR 不在/);
    assert.deepEqual(fs.readdirSync(live), []);
  } finally {
    fs.rmSync(live, { recursive: true, force: true });
  }
  const used = path.join(root, 'used');
  fs.mkdirSync(used);
  fs.writeFileSync(path.join(used, 'tmux-web.db'), 'x');
  refused({ ...ok, DATA_DIR: used }, /已经有数据库/);
  assert.deepEqual(fs.readdirSync(root).sort(), [...before, 'link', 'used'].sort(), 'refused: nothing made');
});

test('a session gets none of the server\'s own settings, also from a tmux server that has them', { skip: spawnSync('tmux', ['-V']).status !== 0 }, async () => {
  const keep = { ...process.env };
  const host = new Host({ id: 1, name: '本机', kind: 'local', address: 'localhost', port: 0, ssh_user: '', created_at: 1 } as any);
  const socket = config.tmuxSocket;
  assert.match(socket, /^tw-test-/);
  const tmux = (...a: string[]) => spawnSync('tmux', ['-L', socket, '-f', '/dev/null', ...a], { encoding: 'utf8' });
  try {
    for (const name of OWN_VARS) process.env[name] = 'server';
    process.env.KEPT = 'yes';
    // as an earlier version started it
    assert.equal(tmux('new-session', '-d', '-s', 'old', 'sleep 60').status, 0);
    assert.match(tmux('show-environment', '-g', 'DATA_DIR').stdout, /server/);
    const out = path.join(tmp, 'env.txt');
    await new TmuxBackend().create({ name: 'new', socket, host }, { cwd: tmp, command: `env > ${out}.part; mv ${out}.part ${out}; sleep 60`, cols: 80, rows: 24, term: 'screen-256color' });
    for (let i = 0; i < 100 && !fs.existsSync(out); i++) await new Promise((r) => setTimeout(r, 50));
    const got = fs.readFileSync(out, 'utf8').split('\n').map((l) => l.split('=')[0]);
    assert.deepEqual(OWN_VARS.filter((name) => got.includes(name)), []);
    assert.ok(got.includes('KEPT') && got.includes('HOME') && got.includes('PATH'));
    // and what runs for the server itself, such as a check of the machine
    const direct = (await host.shText('env')).split('\n').map((l) => l.split('=')[0]);
    assert.deepEqual(OWN_VARS.filter((name) => direct.includes(name)), []);
    assert.equal(tmux('has-session', '-t', '=old').status, 0, 'the one already open is left alone');
  } finally {
    tmux('kill-server');
    for (const name of [...OWN_VARS, 'KEPT']) if (keep[name] === undefined) delete process.env[name]; else process.env[name] = keep[name];
  }
});
