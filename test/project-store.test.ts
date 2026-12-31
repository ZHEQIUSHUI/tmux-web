import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { shape } from '../scripts/shape.mjs';
import { forStorage, parseProjects, VERSION } from '../src/web/project-store';
import { ANSWERS } from './shots/data';

const answer = (name: string) => structuredClone(ANSWERS.find(([re]) => re.test(name))![1]) as any;
const detail = (o: any = {}) => ({ ...answer('projects/1'), ...o });
const kvEntry = { projectId: 1, category: '', note: '', updatedBy: '', updatedAt: 1 };
const said = { source: 'mail', kind: 'mail', title: '', from: '', at: 1 };

test('remembered projects: no secrets, no long texts, nothing old or broken', () => {
  const d = detail({
    kv: [{ id: 1, key: '密码', value: 'hunter2', sensitive: true, ...kvEntry }, { id: 2, key: '地址', value: '10.0.0.1', sensitive: false, ...kvEntry }],
    timeline: Array.from({ length: 50 }, (_, i) => ({ ...said, key: String(i), text: 'x'.repeat(i === 49 ? 5000 : 3) })),
  });
  const s = forStorage(d);
  assert.ok(!JSON.stringify(s).includes('hunter2'));
  assert.deepEqual([s.kv[0].unread, s.kv[1].unread, s.kv[1].value], [true, undefined, '10.0.0.1']);
  assert.equal(s.timeline.length, 30);
  assert.ok(s.timeline[29].text.length < 700);
  assert.equal(d.kv[0].value, 'hunter2'); // the one in use is left alone

  const raw = (o: any) => JSON.stringify({ v: VERSION, at: 1000, list: [], details: [s], ...o });
  assert.equal(parseProjects(raw({}), 2000).details.length, 1);
  assert.equal(parseProjects(raw({}), 1000 + 8 * 86_400_000).details.length, 0);
  assert.equal(parseProjects(raw({ v: 1 }), 2000).details.length, 0);
  assert.equal(parseProjects(raw({ details: [{ id: 1 }, null], list: [{ id: 1 }] }), 2000).details.length, 0);
  assert.deepEqual(parseProjects('{'), { list: [], details: [] });
  assert.deepEqual(parseProjects(null), { list: [], details: [] });
});

/** every field in it, those of lists taken from their first */
function fields(o: any, at: string[] = []): string[][] {
  return Object.keys(o).flatMap((k) => {
    const v = Array.isArray(o[k]) ? o[k][0] : o[k];
    return [[...at, k], ...(v && typeof v === 'object' ? fields(v, [...at, k]) : [])];
  });
}
const without = (o: any, [k, ...rest]: string[]): any =>
  Array.isArray(o) ? o.map((x) => without(x, [k, ...rest])) : rest.length ? { ...o, [k]: without(o[k], rest) } : Object.fromEntries(Object.entries(o).filter(([x]) => x !== k));

test('a remembered project that lacks something it is drawn from is not used', () => {
  const kept = (d: any, list: any[] = []) => parseProjects(JSON.stringify({ v: VERSION, at: 1000, list, details: [d] }), 2000);
  const whole = detail();
  assert.equal(kept(whole, answer('projects')).details.length, 1);
  assert.equal(kept(whole, answer('projects')).list.length, 1);
  assert.equal(kept(detail({ board: null })).details.length, 1);
  // those that need not be there
  const free = new Set(['timelineMore', 'kv.unread', 'timeline.targets', 'timeline.fromId', 'timeline.to', 'timeline.toId', 'timeline.status', 'timeline.system', 'timeline.ask']);
  const all = fields(whole).filter((f) => !/^(taskCounts|members\.roleKeys|board\.show|timeline\.targets)\./.test(f.join('.')));
  assert.ok(all.length > 60);
  assert.deepEqual(all.filter((f) => kept(without(whole, f)).details.length).map((f) => f.join('.')).filter((f) => !free.has(f)), []);
  assert.deepEqual(fields(answer('projects')[0]).filter((f) => f[0] !== 'taskCounts' || !f[1]).filter((f) => kept(whole, [without(answer('projects')[0], f)]).list.length), []);
});

test('what is remembered goes with the version of api.ts it was made with', () => {
  const was = shape();
  const other = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-shape-')), 'api.ts');
  fs.writeFileSync(other, `${fs.readFileSync('src/web/api.ts', 'utf8')}\nexport interface More { more: string }\n`);
  assert.equal(shape(), was);
  assert.notEqual(shape(other), was);
  assert.match(fs.readFileSync('build.mjs', 'utf8'), /__SHAPE__: JSON\.stringify\(shape\(\)\)/);
});
