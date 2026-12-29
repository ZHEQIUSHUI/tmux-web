import assert from 'node:assert/strict';
import test from 'node:test';
import { forStorage, parseProjects } from '../src/web/project-store';

const detail = (o: any = {}) => ({ id: 1, members: [], tasks: [], kv: [], timeline: [], ...o }) as any;

test('remembered projects: no secrets, no long texts, nothing old or broken', () => {
  const d = detail({
    kv: [{ id: 1, key: '密码', value: 'hunter2', sensitive: true }, { id: 2, key: '地址', value: '10.0.0.1', sensitive: false }],
    timeline: Array.from({ length: 50 }, (_, i) => ({ key: String(i), text: 'x'.repeat(i === 49 ? 5000 : 3) })),
  });
  const s = forStorage(d);
  assert.ok(!JSON.stringify(s).includes('hunter2'));
  assert.deepEqual([s.kv[0].unread, s.kv[1].unread, s.kv[1].value], [true, undefined, '10.0.0.1']);
  assert.equal(s.timeline.length, 30);
  assert.ok(s.timeline[29].text.length < 700);
  assert.equal(d.kv[0].value, 'hunter2'); // the one in use is left alone

  const raw = (o: any) => JSON.stringify({ v: 1, at: 1000, list: [], details: [s], ...o });
  assert.equal(parseProjects(raw({}), 2000).details.length, 1);
  assert.equal(parseProjects(raw({}), 1000 + 8 * 86_400_000).details.length, 0);
  assert.equal(parseProjects(raw({ v: 0 }), 2000).details.length, 0);
  assert.equal(parseProjects(raw({ details: [{ id: 1 }, null], list: [{ id: 1 }] }), 2000).details.length, 0);
  assert.deepEqual(parseProjects('{'), { list: [], details: [] });
  assert.deepEqual(parseProjects(null), { list: [], details: [] });
});
