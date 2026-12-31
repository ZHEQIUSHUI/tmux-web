import './helpers.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { build } from 'esbuild';
import { tmp } from './helpers.js';

/** The last version without sent_msgs and session_deletes. */
const OLD = 'f1e34c5';
const git = (...args: string[]) => spawnSync('git', args, { encoding: 'utf8' });
const haveOld = git('cat-file', '-e', `${OLD}^{commit}`).status === 0;
const NEW_TABLES = ['sent_msgs', 'session_deletes'];

/** Opens the database in `dir` as that version of the program does, runs `then` with its `db` and `q`, and prints what that returns. */
async function open(version: 'old' | 'new', dir: string, then: string): Promise<any> {
  const src = path.join(tmp, `src-${version}`);
  // in the project, so that its packages are found
  const out = path.resolve('.test-out', `db-${version}-${process.pid}.mjs`);
  if (!fs.existsSync(out)) {
    fs.mkdirSync(src, { recursive: true });
    for (const f of ['db.ts', 'config.ts']) fs.writeFileSync(path.join(src, f), version === 'old' ? git('show', `${OLD}:src/server/${f}`).stdout : fs.readFileSync(`src/server/${f}`));
    await build({ entryPoints: [path.join(src, 'db.ts')], outfile: out, bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'error' });
  }
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const { db, q } = await import(${JSON.stringify(out)}); console.log(JSON.stringify((() => { ${then} })() ?? null))`], {
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, DATA_DIR: dir },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').at(-1)!);
}

/** Every row of every table, and how each table is made. */
function contents(dir: string) {
  const d = new Database(path.join(dir, 'tmux-web.db'), { readonly: true });
  const tables = d.prepare("select name, sql from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name").all() as { name: string; sql: string }[];
  const all = Object.fromEntries(tables.map((t) => [t.name, { sql: t.sql, rows: d.prepare(`select * from "${t.name}"`).all() }]));
  d.close();
  return all;
}

/** A row in every table: whatever its columns take, parents first. */
const FILL = `
  db.pragma('foreign_keys = off');
  const names = db.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'").all().map((t) => t.name);
  for (const t of names) for (let i = 1; i <= 2; i++) {
    const cols = db.pragma('table_info("' + t + '")');
    const refs = new Set(db.pragma('foreign_key_list("' + t + '")').map((f) => f.from));
    const v = cols.map((c) => c.pk && /int/i.test(c.type) ? i : refs.has(c.name) ? i : /int|real/i.test(c.type) ? 0 : t + '-' + c.name + '-' + i);
    db.prepare('insert or ignore into "' + t + '" (' + cols.map((c) => '"' + c.name + '"') + ') values (' + cols.map(() => '?') + ')').run(...v);
  }
  return [names.length, names.filter((t) => !db.prepare('select 1 from "' + t + '"').get()), db.pragma('foreign_key_check').length];`;

test('a database from before: opened by this version, every table there is as it was, row by row', { skip: !haveOld }, async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'was-'));
  const [n, empty, broken] = await open('old', dir, FILL);
  assert.ok(n > 15);
  assert.deepEqual([empty, broken], [[], 0], '每张表都有数据，而且引用都对');
  // opening tidies up some made-up values: the old version does it too, so that is what to compare with
  await open('old', dir, '');
  const before = contents(dir);
  await open('new', dir, '');
  const { sent_msgs, session_deletes, ...rest } = contents(dir);
  // columns that came later: empty, and the rest as it was
  for (const r of rest.projects.rows as { doc_dir?: string }[]) {
    assert.equal(r.doc_dir, '');
    delete r.doc_dir;
  }
  rest.projects.sql = rest.projects.sql.replace(/, doc_dir text not null default ''/, '');
  assert.deepEqual(rest, before);
  assert.deepEqual([sent_msgs.rows, session_deletes.rows], [[], []]);
});

test('back to the version before: it opens and uses a database this one has worked with', { skip: !haveOld }, async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'back-'));
  await open('old', dir, FILL);
  await open('new', dir, `
    q.noteSentMsg.run(1, 'a', 'typing', Date.now()); q.noteSentMsg.run(2, 'b', 'sent', Date.now());
    q.notePendingDelete.run(1, 'clean', '连不上', 1); q.notePendingDelete.run(2, '', '连不上', 1); q.setDocDir.run('.tw-project-1', 1);`);
  const left = await open('old', dir, `
    const had = q.sessions.all().length;
    q.deleteSession.run(1);
    q.setNote.run('改过', 2);
    return [had, q.sessions.all().map((s) => [s.id, s.note]), db.pragma('integrity_check', { simple: true }), db.pragma('foreign_key_check').length];`);
  assert.deepEqual(left, [2, [[2, '改过']], 'ok', 0]);
  assert.equal((contents(dir).projects.rows[0] as any).doc_dir, '.tw-project-1', '旧程序不认识它，也不动它');
  // what the old one deleted took its entries along
  assert.deepEqual(NEW_TABLES.map((t) => contents(dir)[t].rows.map((r: any) => r.session_id)), [[2], [2]]);
  // and they can be dropped, and come back empty
  await open('old', dir, NEW_TABLES.map((t) => `db.exec('drop table ${t}');`).join(' '));
  assert.deepEqual(await open('new', dir, 'return [q.pendingDeletes.all().length, q.sessions.all().length]'), [0, 1]);
});
