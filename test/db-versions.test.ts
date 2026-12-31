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

/** The last version without sent_msgs and session_deletes. */
const OLD = 'f1e34c5';
const git = (...args: string[]) => spawnSync('git', args, { encoding: 'utf8' });
const haveOld = git('cat-file', '-e', `${OLD}^{commit}`).status === 0;
const NEW_TABLES = ['sent_msgs', 'session_deletes'];
/** The last version that did not count versions: with the tables its other files made. */
const UNCOUNTED = '3aa207e';
const haveUncounted = git('cat-file', '-e', `${UNCOUNTED}^{commit}`).status === 0;

/** Opens the database in `dir` as that version of the program does, runs `then` with its `db` and `q`, and prints what that returns. */
async function open(version: 'old' | 'uncounted' | 'new', dir: string, then: string): Promise<any> {
  const out = await program(version);
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const { db, q } = await import(${JSON.stringify(out)}); console.log(JSON.stringify((() => { ${then} })() ?? null))`], {
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, DATA_DIR: dir },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').at(-1)!);
}

/** That version's database code, built. */
async function program(version: 'old' | 'uncounted' | 'new'): Promise<string> {
  const src = path.join(tmp, `src-${version}`);
  // in the project, so that its packages are found
  const out = path.resolve('.test-out', `db-${version}-${process.pid}.mjs`);
  if (!fs.existsSync(out)) {
    fs.mkdirSync(src, { recursive: true });
    const commit = version === 'old' ? OLD : UNCOUNTED;
    for (const f of version === 'old' ? ['db.ts', 'config.ts'] : version === 'new' ? ['db.ts', 'db-upgrade.ts', 'config.ts'] : ['db.ts', 'config.ts', 'docs.ts', 'roles.ts'])
      fs.writeFileSync(path.join(src, f), version === 'new' ? fs.readFileSync(`src/server/${f}`) : git('show', `${commit}:src/server/${f}`).stdout);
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

test('a database from before: opened by this version, every table there is as it was, row by row', { skip: !haveOld }, async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'was-'));
  const [n, empty, broken] = await open('old', dir, FILL);
  assert.ok(n > 15);
  assert.deepEqual([empty, broken], [[], 0], '每张表都有数据，而且引用都对');
  // opening tidies up some made-up values: the old version does it too, so that is what to compare with
  await open('old', dir, '');
  const before = contents(dir);
  await open('new', dir, '');
  const { sent_msgs, session_deletes, docs, project_roles, ...rest } = contents(dir);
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
  // and they can be dropped, and come back empty: with the version taken back too, or the new one takes them for there
  await open('old', dir, NEW_TABLES.map((t) => `db.exec('drop table ${t}');`).join(' ') + " db.pragma('user_version = 0');");
  assert.deepEqual(await open('new', dir, 'return [q.pendingDeletes.all().length, q.sessions.all().length]'), [0, 1]);
});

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
/** A small one, not of any version of ours, for the steps of a test. */
function small(dir: string, n = 3) {
  const d = new Database(dbIn(dir));
  d.pragma('journal_mode = WAL');
  d.exec('create table t (id integer primary key, a text)');
  for (let i = 1; i <= n; i++) d.prepare('insert into t (a) values (?)').run(`行${i}`);
  return d;
}
const one = (d: Database.Database) => void d.exec('create table if not exists t (id integer primary key, a text)');
const two = (d: Database.Database) => void d.exec("alter table t add column b text not null default ''");

test('a new database: made at the current version, and nothing to copy', async () => {
  const dir = place('new-');
  assert.equal(await open('new', dir, "return db.pragma('user_version', { simple: true })"), NOW);
  assert.deepEqual(copies(dir), []);
});

test('there and back: upgraded, used, the program before, upgraded again, and once from the copy', { skip: !haveUncounted }, async () => {
  const dir = place('rehearsal-');
  const [n, empty, broken] = await open('uncounted', dir, FILL);
  assert.ok(n > 20);
  assert.deepEqual([empty, broken], [[], 0]);
  await open('uncounted', dir, ''); // tidies up made-up values, as every start did
  const before = contents(dir);
  assert.equal(version(dbIn(dir)), 0);

  // up: nothing in it changes, and the copy is the same, whole, and nobody else's to read
  await open('new', dir, '');
  assert.deepEqual(contents(dir), before);
  assert.equal(version(dbIn(dir)), NOW);
  const [copy, ...more] = copies(dir);
  assert.match(copy, /^tmux-web-v0-\d{8}-\d{6}\.db$/);
  assert.deepEqual(more, []);
  const kept = path.join(dir, 'backups', copy);
  assert.deepEqual([fs.statSync(kept).mode & 0o777, fs.statSync(path.dirname(kept)).mode & 0o777], [0o600, 0o700]);
  const other = place('restored-');
  fs.copyFileSync(kept, dbIn(other));
  assert.deepEqual(contents(other), before);
  assert.equal(version(dbIn(other)), 0);

  // used by the new one, then by the one before: each finds what the other wrote
  await open('new', dir, "q.setNote.run('新程序写的', 1); q.noteSentMsg.run(1, 'x', 'sent', 1);");
  const seen = await open('uncounted', dir, "const was = q.sessionById.get(1).note; q.setNote.run('旧程序写的', 2); return [was, db.pragma('user_version', { simple: true }), db.pragma('integrity_check', { simple: true }), db.pragma('foreign_key_check').length]");
  assert.deepEqual(seen, ['新程序写的', NOW, 'ok', 0]);
  const used = contents(dir);
  assert.deepEqual(await open('new', dir, 'return [q.sessionById.get(1).note, q.sessionById.get(2).note]'), ['新程序写的', '旧程序写的']);
  assert.deepEqual(contents(dir), used, '再升级：什么都没变');
  assert.equal(copies(dir).length, 1, '没有升级就不备份');

  // from the copy: the broken one put aside with what belongs to it, the copy in its place
  for (const f of ['', '-wal', '-shm']) fs.rmSync(dbIn(dir) + f, { force: true });
  fs.copyFileSync(kept, dbIn(dir));
  await open('uncounted', dir, '');
  assert.deepEqual(contents(dir), before, '恢复后旧程序能用');
  await open('new', dir, '');
  assert.deepEqual(contents(dir), before, '恢复后新程序也能用');
});

test('steps: each once, in order, only those that are missing', async () => {
  const dir = place('steps-');
  const d = small(dir);
  const ran: string[] = [];
  const s1 = (x: Database.Database) => (x.memory || ran.push('一'), one(x));
  const s2 = (x: Database.Database) => (x.memory || ran.push('二'), two(x));
  await upgrade(d, [s1]);
  await upgrade(d, [s1, s2]);
  await upgrade(d, [s1, s2]);
  assert.deepEqual(ran, ['一', '二']);
  assert.equal(d.pragma('user_version', { simple: true }), 2);
  assert.deepEqual(copies(dir).map((f) => f.slice(0, 11)), ['tmux-web-v0', 'tmux-web-v1']);
  // used by a later version: left alone
  await upgrade(d, [s1]);
  assert.equal(d.pragma('user_version', { simple: true }), 2);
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
  assert.equal(version(dbIn(dir)), 0);
  assert.deepEqual(copies(dir), []);
  d.close();
});

test('no copy, no upgrade: what is there stays, and a failed one leaves nothing, however often it is tried', async (t) => {
  const dir = place('nocopy-');
  const d = small(dir);
  const was = contents(dir);
  const none = () => assert.deepEqual([contents(dir), version(dbIn(dir)), copies(dir)], [was, 0, []]);
  const full = t.mock.method(fs, 'statfsSync', () => ({ bavail: 1, bsize: 4096 }));
  for (let i = 0; i < 3; i++) await assert.rejects(() => upgrade(d, [one]), /升级前的备份没有做成.*磁盘空间不够/);
  full.mock.restore();
  none();
  // it goes wrong with the copy written already
  const stuck = t.mock.method(fs, 'renameSync', () => { throw new Error('写不进去'); });
  for (let i = 0; i < 3; i++) await assert.rejects(() => upgrade(d, [one]), /写不进去/);
  stuck.mock.restore();
  none();
  await upgrade(d, [one]);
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
  await assert.rejects(() => upgrade(d, [one]), /升级前的备份没有做成/);
  assert.equal(d.pragma('user_version', { simple: true }), 0);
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
  await upgrade(d, [one]);
  d.close();
  const left = copies(dir);
  assert.equal(left.length, 6);
  for (const f of [...others, mine[1], mine[2]]) assert.ok(left.includes(f), f);
});

test('two that start at once: the second waits, and one copy is made', { skip: !haveUncounted }, async () => {
  const dir = place('both-');
  await open('uncounted', dir, FILL);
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

test('killed in the middle: the next start goes on from what was there', { skip: !haveUncounted }, async () => {
  const dir = place('killed-');
  await open('uncounted', dir, FILL);
  await open('uncounted', dir, '');
  const was = contents(dir);
  // gone at the last moment, with everything done but not yet kept
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import Database from 'better-sqlite3';
    const exec = Database.prototype.exec;
    Database.prototype.exec = function (sql) { if (sql === 'commit') process.kill(process.pid, 'SIGKILL'); return exec.call(this, sql); };
    await import(${JSON.stringify(await program('new'))});`], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, DATA_DIR: dir }, encoding: 'utf8' });
  assert.equal(r.signal, 'SIGKILL', r.stderr);
  assert.deepEqual(contents(dir), was);
  assert.equal(version(dbIn(dir)), 0);
  await open('new', dir, '');
  assert.deepEqual(contents(dir), was);
  assert.equal(version(dbIn(dir)), NOW);
});

test('it does not start without its upgrade, says why, and does not hurry to try again', { skip: !haveUncounted }, async () => {
  const dir = place('stops-');
  await open('uncounted', dir, '');
  fs.writeFileSync(path.join(dir, 'backups'), '挡住备份目录');
  const p = spawn(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(await program('new'))}); console.log('started')`], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, DATA_DIR: dir } });
  let said = '';
  p.stdout.on('data', (b) => (said += b));
  await new Promise<void>((done) => p.stderr.on('data', (b) => ((said += b), said.includes('\n') && done())));
  assert.match(said, /数据库没有升级，服务没有启动：升级前的备份没有做成/);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(p.exitCode, null, '先等着，不马上退出');
  assert.ok(!said.includes('started'));
  p.kill();
  assert.equal(version(dbIn(dir)), 0);
});

test("the lead's 总体方向 becomes the goal where there is none; nothing the person wrote changes, and the old words stay", { skip: !haveUncounted }, async () => {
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
  await open('uncounted', dir, `db.pragma('foreign_keys = off'); for (const [g, b] of ${JSON.stringify(rows)}) db.prepare('insert into projects (owner_id, name, host_id, cwd, goal, board, created_at, updated_at) values (1, ?, 1, ?, ?, ?, 5, 6)').run('p', '/', g, b);`);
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
