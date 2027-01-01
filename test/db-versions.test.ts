import './helpers.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { build } from 'esbuild';
import { upgrade } from '../src/server/db-upgrade.js';
import { tmp } from './helpers.js';

/** Programs from before, as they were: what they make of a database, and whether they can go on with ours. */
const COMMITS = {
  /** the last that did not count versions: with the tables its other files made */
  uncounted: '3aa207e',
  /** the first that did: version 1 */
  one: '905b3e9',
  /** the last that took on those without a version: the one people are sent to */
  bridge: '75cbb72',
};
type Version = keyof typeof COMMITS | 'new';
const git = (...args: string[]) => spawnSync('git', args, { encoding: 'utf8' });
const have = Object.values(COMMITS).every((c) => git('cat-file', '-e', `${c}^{commit}`).status === 0);

/** Opens the database in `dir` as that version of the program does, runs `then` with its `db` and `q`, and prints what that returns. */
async function open(version: Version, dir: string, then: string): Promise<any> {
  const out = await program(version);
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const { db, q } = await import(${JSON.stringify(out)}); console.log(JSON.stringify((() => { ${then} })() ?? null))`], {
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, DATA_DIR: dir },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').at(-1)!);
}

/** That version's database code, built. */
async function program(version: Version): Promise<string> {
  const src = path.join(tmp, `src-${version}`);
  // in the project, so that its packages are found
  const out = path.resolve('.test-out', `db-${version}-${process.pid}.mjs`);
  if (!fs.existsSync(out)) {
    fs.mkdirSync(src, { recursive: true });
    for (const f of version === 'uncounted' ? ['db.ts', 'config.ts', 'docs.ts', 'roles.ts'] : ['db.ts', 'db-upgrade.ts', 'config.ts'])
      fs.writeFileSync(path.join(src, f), version === 'new' ? fs.readFileSync(`src/server/${f}`) : git('show', `${COMMITS[version]}:src/server/${f}`).stdout);
    let entry = 'db.ts';
    if (version === 'uncounted') {
      fs.writeFileSync(path.join(src, 'http.ts'), 'export class HttpError extends Error {}');
      fs.writeFileSync(path.join(src, (entry = 'all.ts')), "export * from './db.js'; import './docs.js'; import './roles.js';");
    }
    await build({ entryPoints: [path.join(src, entry)], outfile: out, bundle: true, platform: 'node', format: 'esm', target: 'node20', packages: 'external', logLevel: 'error' });
  }
  return out;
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

/** the version this program makes of it */
const NOW = 2;
const place = (name: string) => fs.mkdtempSync(path.join(tmp, name));
const copies = (dir: string) => (fs.existsSync(path.join(dir, 'backups')) ? fs.readdirSync(path.join(dir, 'backups')).sort() : []);
const version = (file: string) => {
  const d = new Database(file, { readonly: true });
  try {
    return d.pragma('user_version', { simple: true });
  } finally {
    d.close();
  }
};
const dbIn = (dir: string) => path.join(dir, 'tmux-web.db');
/** A small one of version 1, not with any table of ours, for the steps of a test. */
function small(dir: string, n = 3) {
  const d = new Database(dbIn(dir));
  d.pragma('journal_mode = WAL');
  d.exec('create table t (id integer primary key, a text)');
  for (let i = 1; i <= n; i++) d.prepare('insert into t (a) values (?)').run(`行${i}`);
  d.pragma('user_version = 1');
  return d;
}
const one = (d: Database.Database) => void d.exec('create table if not exists t (id integer primary key, a text)');
const two = (d: Database.Database) => void d.exec("alter table t add column b text not null default ''");

/** Starts it where it is not to start: what it says. It waits a while before it goes, which isn't waited for. */
async function refused(dir: string): Promise<string> {
  const p = spawn(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(await program('new'))}); console.log('started')`], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, DATA_DIR: dir } });
  let said = '';
  p.stdout.on('data', (b) => (said += b));
  await new Promise<void>((done) => (p.on('exit', () => done()), p.stderr.on('data', (b) => ((said += b), said.includes('\n') && done()))));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(p.exitCode, null, '先等着，不马上退出');
  p.kill();
  assert.ok(!said.includes('started'));
  return said;
}

test('a new database: made at the current version, and nothing to copy', async () => {
  const dir = place('new-');
  assert.equal(await open('new', dir, "return db.pragma('user_version', { simple: true })"), NOW);
  assert.deepEqual(copies(dir), []);
  assert.equal(await open('new', dir, "return db.pragma('user_version', { simple: true })"), NOW);
});

test('a new database is the same as one that came all the way, and the program before can use it', { skip: !have }, async () => {
  const [ours, came] = [place('ours-'), place('came-')];
  await Promise.all([open('new', ours, FILL), open('uncounted', came, '')]);
  await open('bridge', came, '');
  const shape = (dir: string) => {
    const d = new Database(dbIn(dir), { readonly: true });
    const all = (d.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name").all() as { name: string }[]).map(({ name: t }) => [
      t,
      (d.pragma(`table_info("${t}")`) as any[]).map(({ cid, ...c }) => c).sort((a, b) => a.name.localeCompare(b.name)),
      d.pragma(`foreign_key_list("${t}")`),
      (d.pragma(`index_list("${t}")`) as any[]).map((i) => [i.name, i.unique, i.origin, (d.pragma(`index_info("${i.name}")`) as any[]).map((c) => c.name)]).sort(),
    ]);
    d.close();
    return all;
  };
  assert.ok(shape(ours).length > 20);
  assert.deepEqual(shape(ours), shape(came));
  const was = contents(ours);
  assert.deepEqual(await open('bridge', ours, "q.setNote.run('旧程序写的', 2); return [q.sessions.all().length, db.pragma('integrity_check', { simple: true }), db.pragma('foreign_key_check').length]"), [2, 'ok', 0]);
  (was.sessions.rows[1] as any).note = '旧程序写的';
  assert.deepEqual(contents(ours), was);
});

test('without a version: it does not start, says what to do, and nothing is touched; done as it says, all is there', { skip: !have }, async () => {
  const dir = place('unversioned-');
  const [n, empty, broken] = await open('uncounted', dir, FILL);
  assert.ok(n > 20);
  assert.deepEqual([empty, broken], [[], 0]);
  await open('uncounted', dir, ''); // tidies up made-up values, as every start did
  const before = contents(dir);
  const said = await refused(dir);
  assert.match(said, /数据库没有升级，服务没有启动：.*没有版本号.*数据没有改动.*git checkout 75cbb72/);
  assert.deepEqual([contents(dir), version(dbIn(dir)), copies(dir)], [before, 0, []]);

  await open('bridge', dir, '');
  assert.equal(version(dbIn(dir)), 2);
  await open('new', dir, '');
  assert.deepEqual(contents(dir), before);
});

test('without a version, whatever is in it: not taken for a new one', async () => {
  const dir = place('foreign-');
  const d = small(dir);
  d.pragma('user_version = 0');
  const was = contents(dir);
  let ran = 0;
  await assert.rejects(() => upgrade(d, [() => void ran++]), /没有版本号/);
  assert.deepEqual([ran, d.inTransaction, contents(dir), version(dbIn(dir)), copies(dir)], [0, false, was, 0, []]);
  d.close();
});

test('version 2, as it is in use: opened, nothing in it changes, no copy; back to the program before and here again', { skip: !have }, async () => {
  const dir = place('two-');
  await open('bridge', dir, FILL);
  assert.equal(version(dbIn(dir)), 2);
  const before = contents(dir);
  await open('new', dir, '');
  assert.deepEqual(contents(dir), before);
  await open('new', dir, "q.setNote.run('新程序写的', 1)");
  assert.equal(await open('bridge', dir, "q.setNote.run('旧程序写的', 2); return q.sessionById.get(1).note"), '新程序写的');
  assert.deepEqual(await open('new', dir, "return [q.sessionById.get(2).note, db.pragma('integrity_check', { simple: true }), db.pragma('foreign_key_check').length]"), ['旧程序写的', 'ok', 0]);
  assert.deepEqual([version(dbIn(dir)), copies(dir)], [2, []]);
});

test('of a later version: it starts, says so, and leaves it at that', async () => {
  const dir = place('later-');
  await open('new', dir, `${FILL.replace(/return [^]*$/, '')} db.exec('create table later (id integer primary key, a text)'); db.exec("insert into later (a) values ('新的')"); db.exec("alter table sessions add column later text not null default 'x'"); db.pragma('user_version = ${NOW + 5}');`);
  const before = contents(dir);
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const { q } = await import(${JSON.stringify(await program('new'))}); console.log(q.sessions.all().length)`], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, DATA_DIR: dir }, encoding: 'utf8' });
  assert.deepEqual([r.status, r.stdout.trim()], [0, '2']);
  assert.match(r.stderr, /更新的版本用过的（7，这一版是 2），照常启动/);
  assert.deepEqual([contents(dir), version(dbIn(dir)), copies(dir)], [before, NOW + 5, []]);
});

test('steps: each once, in order, only those that are missing', async () => {
  const dir = place('steps-');
  const d = small(dir);
  const ran: string[] = [];
  const s2 = (x: Database.Database) => (x.memory || ran.push('二'), two(x));
  const s3 = (x: Database.Database) => (x.memory || ran.push('三'), x.exec('create table u (id integer)'), undefined);
  await upgrade(d, [one, s2]);
  await upgrade(d, [one, s2, s3]);
  await upgrade(d, [one, s2, s3]);
  assert.deepEqual(ran, ['二', '三']);
  assert.equal(d.pragma('user_version', { simple: true }), 3);
  assert.deepEqual(copies(dir).map((f) => f.slice(0, 11)), ['tmux-web-v1', 'tmux-web-v2']);
  // used by a later version: left alone
  await upgrade(d, [one]);
  assert.equal(d.pragma('user_version', { simple: true }), 3);
  d.close();
});

test('a step that fails, or leaves something out: the database is as it was, and no copy stays behind', async () => {
  const dir = place('fails-');
  const d = small(dir);
  const was = contents(dir);
  const half = (x: Database.Database) => {
    two(x);
    if (x.memory) return;
    x.exec("delete from t; insert into t (a) values ('坏')");
    throw new Error('做到一半');
  };
  const lacking = (x: Database.Database) => void (x.memory && x.exec('create table u (id integer)'));
  for (let i = 0; i < 4; i++) {
    await assert.rejects(() => upgrade(d, [one, half]), /做到一半/);
    await assert.rejects(() => upgrade(d, [one, lacking]), /升级后还缺：u\.id/);
  }
  assert.equal(d.inTransaction, false);
  assert.deepEqual(contents(dir), was);
  assert.equal(version(dbIn(dir)), 1);
  assert.deepEqual(copies(dir), []);
  d.close();
});

test('no copy, no upgrade: what is there stays, and a failed one leaves nothing, however often it is tried', async (t) => {
  const dir = place('nocopy-');
  const d = small(dir);
  const was = contents(dir);
  const none = () => assert.deepEqual([contents(dir), version(dbIn(dir)), copies(dir)], [was, 1, []]);
  const full = t.mock.method(fs, 'statfsSync', () => ({ bavail: 1, bsize: 4096 }));
  for (let i = 0; i < 3; i++) await assert.rejects(() => upgrade(d, [one, two]), /升级前的备份没有做成.*磁盘空间不够/);
  full.mock.restore();
  none();
  // it goes wrong with the copy written already
  const stuck = t.mock.method(fs, 'renameSync', () => { throw new Error('写不进去'); });
  for (let i = 0; i < 3; i++) await assert.rejects(() => upgrade(d, [one, two]), /写不进去/);
  stuck.mock.restore();
  none();
  await upgrade(d, [one, two]);
  assert.equal(copies(dir).length, 1);
  d.close();
});

test('a damaged database is not upgraded', async () => {
  const dir = place('damaged-');
  small(dir, 5000).close();
  const f = fs.openSync(dbIn(dir), 'r+');
  fs.writeSync(f, Buffer.alloc(4096, 0x5a), 0, 4096, 4096 * 5);
  fs.closeSync(f);
  const d = new Database(dbIn(dir));
  await assert.rejects(() => upgrade(d, [one, two]), /升级前的备份没有做成/);
  assert.equal(d.pragma('user_version', { simple: true }), 1);
  assert.deepEqual(copies(dir), []);
  d.close();
});

test('the last three copies stay, those cut off go, and what is not ours is not touched', async () => {
  const dir = place('keep-');
  const b = path.join(dir, 'backups');
  fs.mkdirSync(b);
  const mine = ['tmux-web-v0-20260101-000000.db', 'tmux-web-v2-20260102-000000.db', 'tmux-web-v1-20260103-000000.db'];
  const others = ['tmux-web.db', 'tmux-web-v0-手动.db', '说明.txt'];
  for (const f of [...mine, ...others, 'tmux-web-v0-20260104-000000.db.part', 'tmux-web-v0-20260104-000000.db.part-journal']) fs.writeFileSync(path.join(b, f), 'x');
  const d = small(dir);
  await upgrade(d, [one, two]);
  d.close();
  const left = copies(dir);
  assert.equal(left.length, 6);
  for (const f of [...others, mine[1], mine[2]]) assert.ok(left.includes(f), f);
});

test('two that start at once: the second waits, and one copy is made', { skip: !have }, async () => {
  const dir = place('both-');
  await open('one', dir, FILL);
  const out = await program('new');
  const run = () =>
    new Promise<number | null>((done) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(out)})`], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, DATA_DIR: dir }, stdio: 'ignore' });
      p.on('exit', done);
    });
  assert.deepEqual(await Promise.all([run(), run(), run()]), [0, 0, 0]);
  assert.equal(copies(dir).length, 1);
  assert.equal(version(dbIn(dir)), NOW);
});

test('killed in the middle: the next start goes on from what was there', { skip: !have }, async () => {
  const dir = place('killed-');
  await open('one', dir, FILL);
  await open('one', dir, '');
  const was = contents(dir);
  // gone at the last moment, with everything done but not yet kept
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import Database from 'better-sqlite3';
    const exec = Database.prototype.exec;
    Database.prototype.exec = function (sql) { if (sql === 'commit') process.kill(process.pid, 'SIGKILL'); return exec.call(this, sql); };
    await import(${JSON.stringify(await program('new'))});`], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, DATA_DIR: dir }, encoding: 'utf8' });
  assert.equal(r.signal, 'SIGKILL', r.stderr);
  assert.deepEqual(contents(dir), was);
  assert.equal(version(dbIn(dir)), 1);
  await open('new', dir, '');
  assert.deepEqual(contents(dir), was);
  assert.equal(version(dbIn(dir)), NOW);
});

test('it does not start without its upgrade, says why, and does not hurry to try again', { skip: !have }, async () => {
  const dir = place('stops-');
  await open('one', dir, '');
  fs.writeFileSync(path.join(dir, 'backups'), '挡住备份目录');
  assert.match(await refused(dir), /数据库没有升级，服务没有启动：升级前的备份没有做成/);
  assert.equal(version(dbIn(dir)), 1);
});

test("the lead's 总体方向 becomes the goal where there is none; nothing the person wrote changes, and the old words stay", { skip: !have }, async () => {
  const dir = place('aim-');
  const rows: [string, string][] = [
    ['', '{"aim":" 先稳后快 ","stage":"开发"}'],
    ['  ', '{"aim":"方向二"}'],
    ['用户写的\n第二行', '{"aim":"负责人写的"}'],
    ['', '{"stage":"没有方向"}'],
    ['', ''],
    ['', '坏的{'],
    ['只有目标', ''],
  ];
  await open('one', dir, `db.pragma('foreign_keys = off'); for (const [g, b] of ${JSON.stringify(rows)}) db.prepare('insert into projects (owner_id, name, host_id, cwd, goal, board, created_at, updated_at) values (1, ?, 1, ?, ?, ?, 5, 6)').run('p', '/', g, b);`);
  const was = contents(dir).projects.rows as any[];
  await open('new', dir, '');
  const is = contents(dir).projects.rows as any[];
  assert.deepEqual(is.map((r) => r.goal), ['先稳后快', '方向二', '用户写的\n第二行', '', '', '', '只有目标']);
  assert.deepEqual(is.map((r, i) => ({ ...r, goal: was[i].goal })), was, '其余一样不变');
  // once only: emptied later, it stays empty
  await open('new', dir, "db.prepare(\"update projects set goal = '' where id = 1\").run()");
  await open('new', dir, '');
  assert.equal((contents(dir).projects.rows as any[])[0].goal, '');
});
