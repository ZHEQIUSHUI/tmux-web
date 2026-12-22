import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers.js';
import { currentUser, endSession, renewSession, startSession } from '../src/server/auth.js';
import { db, instanceId, q } from '../src/server/db.js';

const req = (cookie: string) => ({ headers: { cookie }, socket: {} }) as any;
const reply = () => {
  const r = { cookie: '', setHeader: (_: string, v: string) => void (r.cookie = v) };
  return r as any;
};
const NAME = `tw_sid_${instanceId}`;

test('login: another tmux-web on the same address does not push it out', () => {
  db.prepare("insert into users (username, password_hash, role, disabled, created_at) values ('cookie-user', '', 'admin', 0, 0)").run();
  const user = q.userByName.get('cookie-user')!;
  const res = reply();
  startSession(req(''), res, user);
  assert.ok(res.cookie.startsWith(NAME + '='));
  const mine = res.cookie.split(';')[0];
  const token = mine.slice(NAME.length + 1);
  assert.equal(currentUser(req(`tw_sid=other; tw_sid_ffffffff=x; bad=%E0%A4%A; ${mine}`))?.id, user.id);
  assert.equal(currentUser(req('tw_sid=other; tw_sid_ffffffff=x')), null);

  // a login from before the rename still counts, and moves to the new name
  assert.equal(currentUser(req(`tw_sid=${token}`))?.id, user.id);
  const moved = reply();
  renewSession(req(`tw_sid=${token}`), moved);
  assert.ok(moved.cookie.startsWith(mine + ';'));

  endSession(req(`tw_sid=other; ${mine}`), reply());
  assert.equal(currentUser(req(mine)), null);
  assert.equal(currentUser(req(`tw_sid=${token}`)), null);
});
