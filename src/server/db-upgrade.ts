import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

type Db = Database.Database;

/**
 * What makes the database what the program needs, in order. How many of them it has had is its user_version:
 * each runs once, and what one makes is never changed, only added to by the next.
 * The program before must still be able to open the result: columns and tables are added, not renamed or dropped.
 */
const STEPS: ((db: Db) => void)[] = [first, aimToGoal];

/** The last program that could take on a database without a version. */
const BRIDGE = '75cbb72';

/** Its own copies, and one that was not finished. */
const COPY = /^tmux-web-v\d+-\d{8}-\d{6}\.db$/;
const PART = /^tmux-web-v\d+-\d{8}-\d{6}\.db\.part(-journal|-wal|-shm)?$/;
const KEEP = 3;

const versionOf = (db: Db) => Number(db.pragma('user_version', { simple: true }));
const tablesOf = (db: Db) => (db.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name").all() as { name: string }[]).map((t) => t.name);
const rowsOf = (db: Db) => Object.fromEntries(tablesOf(db).map((t) => [t, (db.prepare(`select count(*) n from "${t}"`).get() as { n: number }).n]));

/**
 * Brings the database up to this program's version, all of it or nothing. One that has something in it is copied
 * to backups/ next to it first. Throws, with the database as it was, if either can't be done, or if it is from
 * before versions were counted: what is in such a one is not guessed at.
 */
export async function upgrade(db: Db, steps = STEPS): Promise<void> {
  const was = versionOf(db);
  if (was > steps.length) console.warn(`数据库是更新的版本用过的（${was}，这一版是 ${steps.length}），照常启动`);
  if (was >= steps.length) return;
  // another process may be doing the same: wait for it. Nobody else writes from here to the end.
  db.pragma('busy_timeout = 60000');
  let copy = '';
  try {
    db.exec('begin immediate');
    try {
      const from = versionOf(db);
      if (from < steps.length) {
        const used = tablesOf(db).length > 0;
        if (used && !from) throw new Error(`这个数据库来自很早的版本（没有版本号），这一版不能直接升级，数据没有改动。请先换到过渡版再换回来：git checkout ${BRIDGE}，构建并启动一次，日志里出现「数据库已升级」后，再换回这一版`);
        if (used) copy = await backUp(db, from);
        for (const step of steps.slice(from)) step(db);
        checkShape(db, steps);
        db.pragma(`user_version = ${steps.length}`);
      }
      db.exec('commit');
    } catch (e) {
      if (db.inTransaction) db.exec('rollback');
      // it is as it was, so the copy is of no use; kept, there would be one more with every start
      if (copy) fs.rmSync(copy, { force: true });
      throw e;
    }
  } finally {
    db.pragma('busy_timeout = 5000');
  }
  if (!copy) return;
  console.log(`数据库已升级到版本 ${steps.length}，升级前的备份：${copy}`);
  try {
    prune(path.dirname(copy));
  } catch (e: any) {
    console.warn(`旧的数据库备份没有清理掉：${e?.message || e}`);
  }
}

/** A copy of the database as it is, looked over. The caller holds the write lock. */
async function backUp(db: Db, version: number): Promise<string> {
  const dir = path.join(path.dirname(db.name), 'backups');
  const d = new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  const at = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
  const file = path.join(dir, `tmux-web-v${version}-${at}.db`);
  const part = `${file}.part`;
  const clean = () => {
    for (const f of fs.readdirSync(dir)) if (PART.test(f)) fs.rmSync(path.join(dir, f), { force: true });
  };
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    clean(); // of one that was cut off
    const size = [db.name, `${db.name}-wal`].reduce((n, f) => n + (fs.statSync(f, { throwIfNoEntry: false })?.size ?? 0), 0);
    const disk = fs.statfsSync(dir);
    const mb = (n: number) => `${Math.ceil(n / 1024 / 1024)} MB`;
    // the copy, and as much again for the upgrade itself
    const need = size * 2 + 16 * 1024 * 1024;
    if (disk.bavail * disk.bsize < need) throw new Error(`磁盘空间不够，要 ${mb(need)}，只剩 ${mb(disk.bavail * disk.bsize)}`);

    fs.closeSync(fs.openSync(part, 'wx', 0o600));
    // (this connection is in a transaction, which can't be copied from)
    const source = new Database(db.name, { readonly: true });
    try {
      await source.backup(part);
    } finally {
      source.close();
    }
    const copy = new Database(part);
    try {
      copy.pragma('journal_mode = DELETE'); // one file, with nothing beside it
      const said = String(copy.pragma('integrity_check', { simple: true }));
      if (said !== 'ok') throw new Error(`完整性检查没有通过，数据库可能已经损坏：${said.slice(0, 200)}`);
      if (versionOf(copy) !== version || JSON.stringify(rowsOf(copy)) !== JSON.stringify(rowsOf(db))) throw new Error('备份和数据库对不上');
    } finally {
      copy.close();
    }
    const fd = fs.openSync(part, 'r');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.renameSync(part, file);
    return file;
  } catch (e: any) {
    try {
      clean();
    } catch {
      /* the reason is the first one */
    }
    throw new Error(`升级前的备份没有做成（${dir}）：${e?.message || e}`);
  }
}

function prune(dir: string) {
  const when = (f: string) => f.replace(/^tmux-web-v\d+-/, '');
  const old = fs.readdirSync(dir).filter((f) => COPY.test(f)).sort((a, b) => when(b).localeCompare(when(a))).slice(KEEP);
  for (const f of old) fs.rmSync(path.join(dir, f));
}

/** Has it everything a new one has? */
function checkShape(db: Db, steps: typeof STEPS) {
  const shape = (d: Db) => [
    ...tablesOf(d).flatMap((t) => (d.pragma(`table_info("${t}")`) as { name: string }[]).map((c) => `${t}.${c.name}`)),
    ...(d.prepare("select name from sqlite_master where type = 'index' and sql is not null").all() as { name: string }[]).map((i) => `索引 ${i.name}`),
  ];
  const fresh = new Database(':memory:');
  try {
    for (const step of steps) step(fresh);
    const has = new Set(shape(db));
    const lacks = shape(fresh).filter((x) => !has.has(x));
    if (lacks.length) throw new Error(`升级后还缺：${lacks.slice(0, 5).join('、')}`);
  } finally {
    fresh.close();
  }
}

/** `wanted`, or with -1, -2 … if the user has a session of that name already (names are addresses for agents). */
export function freeNameIn(db: Db, ownerId: number, wanted: string, exceptId = 0): string {
  const taken = new Set(
    (db.prepare('select name from sessions where owner_id = ? and id <> ?').all(ownerId, exceptId) as { name: string }[]).map((r) => nameKey(r.name)),
  );
  const name = wanted.replace(/\s+/g, ' ').trim();
  if (!taken.has(nameKey(name))) return name;
  for (let n = 1; ; n++) if (!taken.has(nameKey(`${name}-${n}`))) return `${name}-${n}`;
}
export const nameKey = (name: string) => name.replace(/\s+/g, ' ').trim().toLowerCase();

/** Version 1: the tables, for a new database. Those from before versions were counted do not get here (`upgrade`). */
function first(db: Db) {
  db.exec(`
create table users (
  id integer primary key,
  username text unique not null,
  password_hash text not null,
  role text not null default 'member',
  disabled integer not null default 0,
  see_all_sessions integer not null default 0,
  created_at integer not null,
  prefs text not null default '{}'
);
create table groups (
  id integer primary key,
  name text unique not null
);
create table user_groups (
  user_id integer not null references users(id) on delete cascade,
  group_id integer not null references groups(id) on delete cascade,
  primary key (user_id, group_id)
);
create table hosts (
  id integer primary key,
  name text not null,
  kind text not null default 'ssh',
  address text not null,
  port integer not null default 22,
  ssh_user text not null,
  owner_id integer references users(id) on delete cascade,
  created_at integer not null
);
create table sessions (
  id integer primary key,
  name text not null,
  owner_id integer not null references users(id) on delete cascade,
  group_id integer references groups(id) on delete set null,
  share text not null default 'none',
  agent text not null,
  agent_session_id text,
  transcript_path text,
  cwd text not null,
  args text not null default '',
  host_id integer not null references hosts(id),
  created_at integer not null,
  tmux_socket text,
  tmux_name text,
  adopted integer not null default 0,
  note text not null default '',
  auto_continue text not null default '',
  agent_mail integer not null default 1,
  human_at integer not null default 0
);
create table folders (
  id integer primary key,
  owner_id integer not null references users(id) on delete cascade,
  name text not null,
  note text not null default '',
  position integer not null default 0,
  created_at integer not null
);
-- which folder a session is in, per user (sessions can be shared; folders are personal)
create table session_folders (
  user_id integer not null references users(id) on delete cascade,
  session_id integer not null references sessions(id) on delete cascade,
  folder_id integer not null references folders(id) on delete cascade,
  primary key (user_id, session_id)
);
-- taken out of 最近 by a user, until the session's activity passes activity_at (personal, like folders)
create table recent_hidden (
  user_id integer not null references users(id) on delete cascade,
  session_id integer not null references sessions(id) on delete cascade,
  activity_at integer not null,
  primary key (user_id, session_id)
);
-- long-lived tokens for apps and scripts (Authorization: Bearer ...)
create table api_tokens (
  id integer primary key,
  user_id integer not null references users(id) on delete cascade,
  name text not null,
  token_hash text unique not null,
  created_at integer not null,
  last_used_at integer
);
create table auth_tokens (
  token_hash text primary key,
  user_id integer not null references users(id) on delete cascade,
  expires_at integer not null
);
create table meta (key text primary key, value text not null);
-- messages between agents, as the server delivered them
create table peers (
  id integer primary key,
  owner_id integer not null references users(id) on delete cascade,
  name text not null,
  my_name text not null,
  url text not null,
  token text not null,
  own_token_id integer,
  instance text not null,
  created_at integer not null,
  unique (owner_id, instance)
);
-- multi-agent team collaboration projects
create table projects (
  id integer primary key,
  owner_id integer not null references users(id) on delete cascade,
  name text not null,
  goal text not null default '',
  host_id integer not null references hosts(id) on delete cascade,
  cwd text not null,
  base_branch text not null default '',
  folder_id integer references folders(id) on delete set null,
  status text not null default 'active',
  max_rounds integer not null default 30,
  pm_heartbeat_min integer not null default 0,
  pm_last_ping_at integer not null default 0,
  created_at integer not null,
  updated_at integer not null,
  dev_limit integer not null default 0,
  doc_dir text not null default '',
  board text not null default ''
);
create index projects_owner on projects (owner_id, updated_at);
create table project_members (
  id integer primary key,
  project_id integer not null references projects(id) on delete cascade,
  session_id integer references sessions(id) on delete set null,
  role_key text not null default 'dev',
  role_title text not null,
  duty text not null default '',
  agent text not null default 'agy',
  args text not null default '',
  worktree_branch text not null default '',
  position integer not null default 0,
  created_at integer not null,
  subagents integer not null default 1,
  by_pm integer not null default 0,
  was text not null default '',
  role_keys text not null default '',
  hired_by integer not null default 0,
  patrol_min integer not null default 0,
  patrol_at integer not null default 0,
  can_staff integer not null default 0,
  can_broadcast integer not null default 0,
  told text not null default '',
  is_lead integer not null default 0
);
create index project_members_proj on project_members (project_id, position, id);
create index project_members_sess on project_members (session_id);
create table project_tasks (
  id integer primary key,
  project_id integer not null references projects(id) on delete cascade,
  title text not null,
  description text not null default '',
  status text not null default 'todo',
  priority text not null default 'medium',
  assignee_member_id integer references project_members(id) on delete set null,
  branch text not null default '',
  created_by text not null default 'user',
  created_at integer not null,
  updated_at integer not null,
  start_on text not null default '',
  due_on text not null default '',
  done_at integer not null default 0
);
create index project_tasks_proj on project_tasks (project_id, status, updated_at);
create table project_events (
  id integer primary key,
  project_id integer not null references projects(id) on delete cascade,
  kind text not null default 'broadcast',
  title text not null default '',
  content text not null,
  from_name text not null default '用户',
  targets text not null default '[]',
  created_at integer not null
);
create index project_events_proj on project_events (project_id, created_at);
create table project_kv (
  id integer primary key,
  project_id integer not null references projects(id) on delete cascade,
  key text not null,
  value text not null default '',
  category text not null default '通用',
  note text not null default '',
  sensitive integer not null default 0,
  updated_by text not null default '用户',
  updated_at integer not null,
  unique (project_id, key)
);
create index project_kv_proj on project_kv (project_id, category, key);
create table project_docs (
  id integer primary key,
  project_id integer not null references projects(id) on delete cascade,
  path text not null,
  title text not null default '',
  note text not null default '',
  added_by text not null default '用户',
  created_at integer not null,
  unique (project_id, path)
);
create table project_alarms (
  id integer primary key,
  project_id integer not null references projects(id) on delete cascade,
  member_id integer not null,
  text text not null,
  time text not null,
  days text not null default '',
  utc_offset integer,
  next_at integer not null,
  is_on integer not null default 1,
  set_by text not null default '用户',
  last_at integer not null default 0,
  last_err text not null default '',
  created_at integer not null,
  every_min integer not null default 0,
  patrol integer not null default 0,
  cond text not null default '',
  cond_state text not null default '',
  max_n integer not null default 0,
  sent_n integer not null default 0
);
create table project_former (
  session_id integer primary key references sessions(id) on delete cascade,
  project_id integer not null references projects(id) on delete cascade,
  member text not null,
  left_at integer not null
);
create table agent_mail (
  uid text primary key,
  owner_id integer not null references users(id) on delete cascade,
  from_id integer references sessions(id) on delete set null,
  from_name text not null,
  from_peer integer references peers(id) on delete set null,
  to_id integer references sessions(id) on delete cascade,
  to_name text not null,
  to_peer integer references peers(id) on delete cascade,
  text text not null,
  urgent integer not null default 0,
  ask integer not null default 0,
  answer text,
  answers text,
  status text not null default 'queued',
  error text not null default '',
  created_at integer not null,
  sent_at integer,
  batch text
);
create index agent_mail_to on agent_mail (to_id, status);
create index agent_mail_owner on agent_mail (owner_id, created_at);
create table session_deletes (
  session_id integer primary key references sessions(id) on delete cascade,
  worktree text not null default '',
  error text not null default '',
  at integer not null
);
create table sent_msgs (
  session_id integer not null references sessions(id) on delete cascade,
  client_id text not null,
  state text not null,
  at integer not null,
  primary key (session_id, client_id)
);
create table docs (
  id integer primary key,
  owner_id integer not null references users(id) on delete cascade,
  title text not null,
  category text not null default '',
  content text not null,
  secret integer not null default 0,
  pinned integer not null default 0,
  used_at integer not null default 0,
  created_at integer not null,
  updated_at integer not null
);
create index docs_owner on docs (owner_id);
create table project_roles (
  id integer primary key,
  owner_id integer not null references users(id) on delete cascade,
  name text not null,
  duty text not null,
  agent text not null,
  worktree integer not null default 0,
  subagents integer not null default 1,
  created_at integer not null
);
create index project_roles_owner on project_roles (owner_id);
`);
}

/**
 * The lead's 总体方向 and the person's goal were two of the same: the goal stays, and where there was none it is
 * what the lead wrote. The old words stay on the board's record, though nothing shows them any more.
 */
function aimToGoal(db: Db) {
  for (const p of db.prepare("select id, board from projects where trim(goal) = '' and board <> ''").all() as { id: number; board: string }[]) {
    let aim: unknown;
    try {
      aim = JSON.parse(p.board)?.aim;
    } catch {
      continue;
    }
    if (typeof aim === 'string' && aim.trim()) db.prepare('update projects set goal = ? where id = ?').run(aim.trim(), p.id);
  }
}
