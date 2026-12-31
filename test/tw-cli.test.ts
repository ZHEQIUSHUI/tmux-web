import './helpers.js';
import './own-port.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { config } from '../src/server/config.js';
import { db, q } from '../src/server/db.js';
import '../src/server/index.js';
import { TW_SCRIPT } from '../src/server/mail-cli.js';
import { sessionToken } from '../src/server/session-token.js';
import { fakeLive as live } from './fake-live.js';

const owner = Number(db.prepare("insert into users (username, password_hash, created_at) values ('cli', 'x', 1)").run().lastInsertRowid);
const host = Number(db.prepare("insert into hosts (name, kind, address, ssh_user, created_at) values ('h', 'local', 'localhost', '', 1)").run().lastInsertRowid);
const session = (name: string, agent = 'claude') =>
  q.sessionById.get(Number(db.prepare("insert into sessions (name, owner_id, share, agent, cwd, args, host_id, created_at) values (?, ?, 'none', ?, '/', '', ?, 1)").run(name, owner, agent, host).lastInsertRowid))!;

test('`tw` itself: says at once why the other gets nothing, does not wait for an answer then, takes back and replaces', { skip: spawnSync('tmux', ['-V']).status !== 0 || spawnSync('curl', ['-V']).status !== 0 }, async () => {
  const [a, menu, dead, work] = ['叫的', '菜单', '没了', '在忙'].map((n) => session(n));
  await live(a, 'busy');
  await live(menu, 'waiting');
  await live(dead, 'dead');
  await live(work, 'busy');
  const HOME = process.env.HOME!;
  const tw = path.join(HOME, 'tw');
  fs.writeFileSync(tw, TW_SCRIPT);
  const tmux = (...args: string[]) => spawnSync('tmux', ['-L', config.tmuxSocket, '-f', '/dev/null', ...args], { encoding: 'utf8' }).stdout.trim();
  tmux('new-session', '-d', '-s', 'cli', 'bash --norc');
  tmux('set-option', '-t', 'cli', '@tw_url', `http://127.0.0.1:${config.port}`, ';', 'set-option', '-t', 'cli', '@tw_session', sessionToken(a));
  let n = 0;
  const run = async (args: string) => {
    const out = path.join(HOME, `out${++n}`);
    tmux('send-keys', '-t', 'cli', '-l', `bash ${tw} ${args} > ${out} 2>&1; echo $? > ${out}.done`);
    tmux('send-keys', '-t', 'cli', 'Enter');
    for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (fs.existsSync(`${out}.done`)) return fs.readFileSync(out, 'utf8').trim();
    assert.fail(`tw ${args} 没有结束`);
  };
  try {
    assert.match(await run(`send 菜单 第一条`), /^「菜单」现在收不到：它停在一个菜单上，等用户选。消息在等，能收时自动送达，不用重发；不想送了就 tw unsend "菜单"$/);
    assert.match(await run(`send 没了 第一条`), /现在收不到：它已退出，要重启后才收得到/);
    assert.equal(await run(`send 在忙 第一条`), '已送达「在忙」');
    const t = Date.now();
    assert.match(await run(`ask 菜单 在吗`), /^「菜单」现在收不到[^]*答案会作为新消息发给你/);
    assert.ok(Date.now() - t < 10_000, '不空等');
    assert.match(await run(`send --replace --now 菜单 换成这条`), /之前没送到的 2 条已换成这一条/);
    assert.deepEqual(q.mailQueued.all(menu.id).map((m) => [m.text, m.urgent]), [['换成这条', 1]]);
    assert.match(await run(`unsend 菜单`), /已撤回发给「菜单」、还没送到的 1 条：\n- 换成这条/);
    assert.match(await run(`unsend 菜单`), /没有还没送到的消息/);
    assert.match(await run(`unsend 没这个`), /没有叫/);
    assert.equal(q.mailQueued.all(menu.id).length, 0);
  } finally {
    tmux('kill-server');
  }
});
