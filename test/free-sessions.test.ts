import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freeSessions } from '../src/web/free-sessions';

test('which sessions can join a new project, and why there are none', () => {
  const s = (id: number, more: object = {}) => ({ id, agent: 'claude', access: 'control', hostId: 1, activityAt: id, ...more }) as any;
  const projects = [{ members: [{ sessionId: 2 }, { sessionId: null }] }];
  const all = [s(1), s(2), s(3, { agent: 'bash' }), s(4, { access: 'view' }), s(5, { deleting: { error: '', at: 1 } }), s(6, { hostId: 2 }), s(7)];
  const got = freeSessions(all, projects, 1);
  assert.deepEqual([got.list.map((x) => x.id), got.none], [[7, 1, 6], '']);
  assert.match(freeSessions([all[1], all[4]], projects, 1).none, /1 个已在别的项目里，1 个在等待删除/);
  assert.match(freeSessions([all[1]], projects, 1).none, /：1 个已在别的项目里$/);
  assert.match(freeSessions([all[2], all[3]], projects, 1).none, /普通终端和只能查看/);
});
