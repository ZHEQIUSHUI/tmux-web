import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { config } from './config.js';

export type Role = 'admin' | 'member';
export type Agent = 'claude' | 'codex' | 'agy' | 'bash';
export type Share = 'none' | 'view' | 'control';

export interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  role: Role;
  disabled: number;
  /** admin only: explicitly opt in to seeing and operating other accounts' sessions and hosts */
  see_all_sessions: number;
  created_at: number;
  /** the account's view settings (JSON), the same on every device */
  prefs: string;
}

export interface GroupRow {
  id: number;
  name: string;
}

/** A user's own grouping of sessions in the sidebar. */
export interface FolderRow {
  id: number;
  owner_id: number;
  name: string;
  note: string;
  position: number;
  created_at: number;
}

export interface HostRow {
  id: number;
  name: string;
  /** 'ssh': reached over SSH; 'local': commands run directly by this process (development) */
  kind: 'ssh' | 'local';
  address: string;
  port: number;
  ssh_user: string;
  /** null: every account may use it; otherwise only this account (admins: always) */
  owner_id: number | null;
  created_at: number;
}

export interface SessionRow {
  id: number;
  name: string;
  owner_id: number;
  group_id: number | null;
  share: Share;
  agent: Agent;
  agent_session_id: string | null;
  transcript_path: string | null;
  cwd: string;
  args: string;
  host_id: number;
  /** tmux server (-L) and session name; null = ours (config socket, tw-<id>) */
  tmux_socket: string | null;
  tmux_name: string | null;
  /** 1 = an existing tmux session we attached to: never resized or killed by us */
  adopted: number;
  /** free-form note shown under the name */
  note: string;
  /** JSON-encoded AutoContinueConfig (API-error overnight watchdog) */
  auto_continue: string;
  /** 1 = other agents may send it messages, and it may send them */
  agent_mail: number;
  /** when the person last typed here (ms) */
  human_at: number;
  created_at: number;
}

/** A message from one agent's session to another (src/server/mail.ts). */
export interface MailRow {
  uid: string;
  owner_id: number;
  /** null: from a script with an API token, from another device, or the session is gone */
  from_id: number | null;
  /** as this server's agents address it: a session's name, or device/name */
  from_name: string;
  from_peer: number | null;
  /** null: to another device (to_peer) */
  to_id: number | null;
  to_name: string;
  to_peer: number | null;
  text: string;
  urgent: number;
  /** 1 = the sender wants the answer back */
  ask: number;
  answer: string | null;
  /** the question (uid) this is the answer to */
  answers: string | null;
  status: 'queued' | 'sent' | 'failed' | 'cancelled';
  error: string;
  created_at: number;
  sent_at: number | null;
  /** typed in together with others, as one prompt: the first one's uid */
  batch: string | null;
}

/** Another tmux-web, paired so that the agents of one account on both can write to each other. */
export interface PeerRow {
  id: number;
  owner_id: number;
  name: string;
  /** what it calls this one */
  my_name: string;
  url: string;
  token: string;
  /** the API token it uses here, revoked along with the pairing */
  own_token_id: number | null;
  instance: string;
  created_at: number;
}

export type ProjectStatus = 'active' | 'paused' | 'archived';
export type ProjectRoleKey = 'pm' | 'architect' | 'dev' | 'qa' | 'ui' | 'ops' | 'research' | 'info' | 'release' | 'custom' | (string & {}); // else one the person added, by its name
export type ProjectTaskStatus = 'todo' | 'doing' | 'review' | 'blocked' | 'done';
export type ProjectTaskPriority = 'high' | 'medium' | 'low';
export type ProjectEventKind = 'meeting' | 'broadcast' | 'report' | 'decision' | 'system';

export interface ProjectRow {
  id: number;
  owner_id: number;
  name: string;
  goal: string;
  host_id: number;
  cwd: string;
  base_branch: string;
  folder_id: number | null;
  status: ProjectStatus;
  max_rounds: number;
  pm_heartbeat_min: number;
  /** how many members those with can_staff may have taken on at a time; 0: the default */
  dev_limit: number;
  /** what the lead says of the state of the project (ProjectBoard as JSON), '' before it has */
  board: string;
  pm_last_ping_at: number;
  /** the folder in its directory with its files (project-folder.ts); '' not decided yet */
  doc_dir: string;
  created_at: number;
  updated_at: number;
}

export interface ProjectMemberRow {
  id: number;
  project_id: number;
  session_id: number | null;
  role_key: ProjectRoleKey;
  role_title: string;
  duty: string;
  agent: 'agy' | 'claude' | 'codex';
  args: string;
  worktree_branch: string;
  /** 0: must not start subagents */
  subagents: number;
  /** 1: taken on by a member that may do so, which may also let it go; which one: hired_by */
  by_pm: number;
  hired_by: number;
  /** all its duties, comma separated; role_key is the first. Empty: just that one */
  role_keys: string;
  /** 1: the one the person talks to by default and hears from; one per project */
  is_lead: number;
  can_staff: number;
  can_broadcast: number;
  /** names of the sessions that had this place before, one per line */
  was: string;
  /** what its session was last told of the goal, its duty and its rules (JSON: part -> text); '' if not noted */
  told: string;
  position: number;
  created_at: number;
}

export interface ProjectTaskRow {
  id: number;
  project_id: number;
  title: string;
  description: string;
  status: ProjectTaskStatus;
  priority: ProjectTaskPriority;
  assignee_member_id: number | null;
  branch: string;
  created_by: string;
  created_at: number;
  updated_at: number;
  /** the plan, as YYYY-MM-DD ('' = none) */
  start_on: string;
  due_on: string;
  /** when it was last set to done (0: it isn't) */
  done_at: number;
}

export interface ProjectEventRow {
  id: number;
  project_id: number;
  kind: ProjectEventKind;
  title: string;
  content: string;
  from_name: string;
  targets: string;
  created_at: number;
}

export interface ProjectAlarmRow {
  id: number;
  project_id: number;
  member_id: number;
  text: string;
  /** HH:MM */
  time: string;
  /** weekdays, 1 = Monday; empty: once, or every so often */
  days: string;
  /** minutes between two of them, instead of a time of day; 0: at `time` */
  every_min: number;
  /** 1: with the state of the team and its open tasks; not sent while there are none */
  patrol: number;
  /** when something happens instead of at a time (JSON, AlarmCond in project-alarms.ts); empty: at a time */
  cond: string;
  /** how often at most, 0: no limit (at an API error: each time there is one); and how often it was */
  max_n: number;
  sent_n: number;
  /** what of it is so already, for it to go off only when it begins; '' not looked at yet */
  cond_state: string;
  /** minutes ahead of UTC of the clock that is meant; null: this server's */
  utc_offset: number | null;
  next_at: number;
  is_on: number;
  set_by: string;
  last_at: number;
  last_err: string;
  created_at: number;
}

export interface ProjectDocRow {
  id: number;
  project_id: number;
  /** absolute, on the project's machine */
  path: string;
  title: string;
  note: string;
  added_by: string;
  created_at: number;
}

export interface ProjectKvRow {
  id: number;
  project_id: number;
  key: string;
  value: string;
  category: string;
  note: string;
  sensitive: number;
  updated_by: string;
  updated_at: number;
}

fs.mkdirSync(config.dataDir, { recursive: true });
export const db = new Database(path.join(config.dataDir, 'tmux-web.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
create table if not exists users (
  id integer primary key,
  username text unique not null,
  password_hash text not null,
  role text not null default 'member',
  disabled integer not null default 0,
  see_all_sessions integer not null default 0,
  created_at integer not null
);
create table if not exists groups (
  id integer primary key,
  name text unique not null
);
create table if not exists user_groups (
  user_id integer not null references users(id) on delete cascade,
  group_id integer not null references groups(id) on delete cascade,
  primary key (user_id, group_id)
);
create table if not exists hosts (
  id integer primary key,
  name text not null,
  kind text not null default 'ssh',
  address text not null,
  port integer not null default 22,
  ssh_user text not null,
  owner_id integer references users(id) on delete cascade,
  created_at integer not null
);
create table if not exists sessions (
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
  created_at integer not null
);
create table if not exists folders (
  id integer primary key,
  owner_id integer not null references users(id) on delete cascade,
  name text not null,
  note text not null default '',
  position integer not null default 0,
  created_at integer not null
);
-- which folder a session is in, per user (sessions can be shared; folders are personal)
create table if not exists session_folders (
  user_id integer not null references users(id) on delete cascade,
  session_id integer not null references sessions(id) on delete cascade,
  folder_id integer not null references folders(id) on delete cascade,
  primary key (user_id, session_id)
);
-- taken out of 最近 by a user, until the session's activity passes activity_at (personal, like folders)
create table if not exists recent_hidden (
  user_id integer not null references users(id) on delete cascade,
  session_id integer not null references sessions(id) on delete cascade,
  activity_at integer not null,
  primary key (user_id, session_id)
);
-- long-lived tokens for apps and scripts (Authorization: Bearer ...)
create table if not exists api_tokens (
  id integer primary key,
  user_id integer not null references users(id) on delete cascade,
  name text not null,
  token_hash text unique not null,
  created_at integer not null,
  last_used_at integer
);
create table if not exists auth_tokens (
  token_hash text primary key,
  user_id integer not null references users(id) on delete cascade,
  expires_at integer not null
);
create table if not exists meta (key text primary key, value text not null);
-- messages between agents, as the server delivered them
create table if not exists peers (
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
create table if not exists projects (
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
  updated_at integer not null
);
create index if not exists projects_owner on projects (owner_id, updated_at);
create table if not exists project_members (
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
  created_at integer not null
);
create index if not exists project_members_proj on project_members (project_id, position, id);
create index if not exists project_members_sess on project_members (session_id);
create table if not exists project_tasks (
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
  updated_at integer not null
);
create index if not exists project_tasks_proj on project_tasks (project_id, status, updated_at);
create table if not exists project_events (
  id integer primary key,
  project_id integer not null references projects(id) on delete cascade,
  kind text not null default 'broadcast',
  title text not null default '',
  content text not null,
  from_name text not null default '用户',
  targets text not null default '[]',
  created_at integer not null
);
create index if not exists project_events_proj on project_events (project_id, created_at);
create table if not exists project_kv (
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
create index if not exists project_kv_proj on project_kv (project_id, category, key);
create table if not exists project_docs (
  id integer primary key,
  project_id integer not null references projects(id) on delete cascade,
  path text not null,
  title text not null default '',
  note text not null default '',
  added_by text not null default '用户',
  created_at integer not null,
  unique (project_id, path)
);
create table if not exists project_alarms (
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
  created_at integer not null
);
create table if not exists project_former (
  session_id integer primary key references sessions(id) on delete cascade,
  project_id integer not null references projects(id) on delete cascade,
  member text not null,
  left_at integer not null
);
`);

/** Tells this tmux-web apart from any other one; made up once, kept in the database. */
export const instanceId: string = (() => {
  db.prepare("insert or ignore into meta (key, value) values ('instance', ?)").run(crypto.randomBytes(4).toString('hex'));
  return (db.prepare("select value from meta where key = 'instance'").get() as { value: string }).value;
})();

function addColumn(table: string, col: string, ddl: string) {
  const cols = (db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  if (cols.includes(col)) return;
  try {
    db.exec(ddl);
  } catch (e: any) {
    // two processes may start together (the service and a test): the column still ends up present
    if (!String(e?.message).includes('duplicate column name')) throw e;
  }
}

// columns added after the first release
for (const [col, ddl] of [
  ['tmux_socket', 'alter table sessions add column tmux_socket text'],
  ['tmux_name', 'alter table sessions add column tmux_name text'],
  ['adopted', 'alter table sessions add column adopted integer not null default 0'],
  ['note', "alter table sessions add column note text not null default ''"],
  ['auto_continue', "alter table sessions add column auto_continue text not null default ''"],
  ['agent_mail', 'alter table sessions add column agent_mail integer not null default 1'],
  ['human_at', 'alter table sessions add column human_at integer not null default 0'],
]) {
  addColumn('sessions', col, ddl);
}

addColumn('users', 'see_all_sessions', 'alter table users add column see_all_sessions integer not null default 0');
addColumn('users', 'prefs', "alter table users add column prefs text not null default '{}'");

const MAIL_TABLE = `
create table if not exists agent_mail (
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
  sent_at integer
);
create index if not exists agent_mail_to on agent_mail (to_id, status);
create index if not exists agent_mail_owner on agent_mail (owner_id, created_at);
`;
db.transaction(() => {
  const cols = (db.prepare('pragma table_info(agent_mail)').all() as { name: string }[]).map((c) => c.name);
  const old = cols.length > 0 && !cols.includes('to_peer');
  // its first form had no other devices: to_id could not be empty
  if (old) db.exec('drop index if exists agent_mail_to; alter table agent_mail rename to agent_mail_1');
  db.exec(MAIL_TABLE);
  if (old)
    db.exec(`insert into agent_mail (uid, owner_id, from_id, from_name, to_id, to_name, text, urgent, status, error, created_at, sent_at)
      select uid, owner_id, from_id, from_name, to_id, to_name, text, urgent, status, error, created_at, sent_at from agent_mail_1; drop table agent_mail_1`);
})();
// Sessions that could not be deleted because their machine was away: still to be done.
// worktree: '' leaves its directory, anything else removes it if nothing would be lost by then
db.exec(`create table if not exists session_deletes (
  session_id integer primary key references sessions(id) on delete cascade,
  worktree text not null default '',
  error text not null default '',
  at integer not null
)`);
// What the page sent, by the id it gave it, so that a retry after a restart isn't typed in twice.
// typing: begun, and unknown whether it got there (the server went away, or the machine did)
db.exec(`create table if not exists sent_msgs (
  session_id integer not null references sessions(id) on delete cascade,
  client_id text not null,
  state text not null,
  at integer not null,
  primary key (session_id, client_id)
)`);
addColumn('agent_mail', 'batch', 'alter table agent_mail add column batch text');
addColumn('project_members', 'subagents', 'alter table project_members add column subagents integer not null default 1');
addColumn('project_members', 'by_pm', 'alter table project_members add column by_pm integer not null default 0');
addColumn('project_members', 'was', "alter table project_members add column was text not null default ''");
addColumn('project_tasks', 'start_on', "alter table project_tasks add column start_on text not null default ''");
addColumn('project_tasks', 'due_on', "alter table project_tasks add column due_on text not null default ''");
addColumn('project_tasks', 'done_at', 'alter table project_tasks add column done_at integer not null default 0');
db.exec("update project_tasks set done_at = updated_at where status = 'done' and done_at = 0");
addColumn('projects', 'dev_limit', 'alter table projects add column dev_limit integer not null default 0');
addColumn('projects', 'doc_dir', "alter table projects add column doc_dir text not null default ''");
addColumn('projects', 'board', "alter table projects add column board text not null default ''");
addColumn('project_members', 'role_keys', "alter table project_members add column role_keys text not null default ''");
addColumn('project_members', 'hired_by', 'alter table project_members add column hired_by integer not null default 0');
addColumn('project_members', 'patrol_min', 'alter table project_members add column patrol_min integer not null default 0');
addColumn('project_members', 'patrol_at', 'alter table project_members add column patrol_at integer not null default 0');
addColumn('project_members', 'can_staff', 'alter table project_members add column can_staff integer not null default 0');
addColumn('project_members', 'can_broadcast', 'alter table project_members add column can_broadcast integer not null default 0');
addColumn('project_members', 'told', "alter table project_members add column told text not null default ''");
addColumn('project_members', 'is_lead', 'alter table project_members add column is_lead integer not null default 0');
// what came with the role "pm" is now set per member: teams from before keep what they had
db.transaction(() => {
  const old = db.prepare('select id, pm_heartbeat_min, pm_last_ping_at, dev_limit from projects where id not in (select project_id from project_members where is_lead = 1)').all() as { id: number; pm_heartbeat_min: number; pm_last_ping_at: number; dev_limit: number }[];
  for (const p of old) {
    const lead = db.prepare("select id, role_key from project_members where project_id = ? order by role_key = 'pm' and session_id is not null desc, role_key = 'pm' desc, position, id limit 1").get(p.id) as { id: number; role_key: string } | undefined;
    if (!lead) continue;
    db.prepare('update project_members set is_lead = 1 where id = ?').run(lead.id);
    if (lead.role_key === 'pm') db.prepare('update project_members set patrol_min = ?, patrol_at = ? where id = ?').run(p.pm_heartbeat_min, p.pm_last_ping_at, lead.id);
    if (p.dev_limit > 0) db.prepare("update project_members set can_staff = 1 where project_id = ? and role_key = 'pm'").run(p.id);
    db.prepare("update project_members set can_broadcast = 1 where project_id = ? and role_key in ('pm', 'architect')").run(p.id);
    db.prepare('update project_members set hired_by = ? where project_id = ? and by_pm = 1 and hired_by = 0').run(lead.id, p.id);
  }
})();
addColumn('project_alarms', 'every_min', 'alter table project_alarms add column every_min integer not null default 0');
addColumn('project_alarms', 'patrol', 'alter table project_alarms add column patrol integer not null default 0');
addColumn('project_alarms', 'cond', "alter table project_alarms add column cond text not null default ''");
addColumn('project_alarms', 'cond_state', "alter table project_alarms add column cond_state text not null default ''");
addColumn('project_alarms', 'max_n', 'alter table project_alarms add column max_n integer not null default 0');
addColumn('project_alarms', 'sent_n', 'alter table project_alarms add column sent_n integer not null default 0');
// patrols were a setting of the member (patrol_min, no longer used): now they are on the board with the alarms
db.transaction(() => {
  db.prepare(
    `insert into project_alarms (project_id, member_id, text, time, every_min, patrol, next_at, created_at)
     select project_id, id, '', '', patrol_min, 1, max(case when patrol_at > 0 then patrol_at else created_at end + patrol_min * 60000, ?), ? from project_members where patrol_min > 0`,
  ).run(Date.now(), Date.now());
  db.exec('update project_members set patrol_min = 0 where patrol_min > 0');
})();

/** `wanted`, or with -1, -2 … if the user has a session of that name already (names are addresses for agents). */
export function freeName(ownerId: number, wanted: string, exceptId = 0): string {
  const taken = new Set(
    (db.prepare('select name from sessions where owner_id = ? and id <> ?').all(ownerId, exceptId) as { name: string }[]).map((r) => nameKey(r.name)),
  );
  const name = wanted.replace(/\s+/g, ' ').trim();
  if (!taken.has(nameKey(name))) return name;
  for (let n = 1; ; n++) if (!taken.has(nameKey(`${name}-${n}`))) return `${name}-${n}`;
}
export const nameKey = (name: string) => name.replace(/\s+/g, ' ').trim().toLowerCase();

/** From before names had to differ: the oldest keeps its name, the others get -1, -2 … */
export function separateNames() {
  db.transaction(() => {
    const seen = new Set<string>();
    for (const r of db.prepare('select id, owner_id, name from sessions order by id').all() as { id: number; owner_id: number; name: string }[]) {
      const key = `${r.owner_id}/${nameKey(r.name)}`;
      if (!seen.has(key)) {
        seen.add(key);
        continue;
      }
      const name = freeName(r.owner_id, r.name, r.id);
      db.prepare('update sessions set name = ? where id = ?').run(name, r.id);
      seen.add(`${r.owner_id}/${nameKey(name)}`);
    }
  })();
}
separateNames();

export interface PendingDelete {
  session_id: number;
  worktree: string;
  error: string;
  at: number;
}

export const q = {
  userById: db.prepare<[number], UserRow>('select * from users where id = ?'),
  setPrefs: db.prepare<[string, number]>('update users set prefs = ? where id = ?'),
  userByName: db.prepare<[string], UserRow>('select * from users where username = ?'),
  users: db.prepare<[], UserRow>('select * from users order by id'),
  userCount: db.prepare<[], { n: number }>('select count(*) as n from users'),
  insertUser: db.prepare(
    'insert into users (username, password_hash, role, created_at) values (?, ?, ?, ?)',
  ),
  deleteUser: db.prepare('delete from users where id = ?'),

  groups: db.prepare<[], GroupRow>('select * from groups order by name'),
  insertGroup: db.prepare('insert into groups (name) values (?)'),
  deleteGroup: db.prepare('delete from groups where id = ?'),
  groupIdsOf: db.prepare<[number], { group_id: number }>('select group_id from user_groups where user_id = ?'),
  clearUserGroups: db.prepare('delete from user_groups where user_id = ?'),
  addUserGroup: db.prepare('insert or ignore into user_groups (user_id, group_id) values (?, ?)'),

  hosts: db.prepare<[], HostRow>('select * from hosts order by id'),
  hostById: db.prepare<[number], HostRow>('select * from hosts where id = ?'),
  insertHost: db.prepare('insert into hosts (name, kind, address, port, ssh_user, owner_id, created_at) values (?, ?, ?, ?, ?, ?, ?)'),
  deleteHost: db.prepare('delete from hosts where id = ?'),
  hostSessionCount: db.prepare<[number], { n: number }>('select count(*) as n from sessions where host_id = ?'),

  sessions: db.prepare<[], SessionRow>('select * from sessions order by id'),
  sessionById: db.prepare<[number], SessionRow>('select * from sessions where id = ?'),
  insertSession: db.prepare(
    `insert into sessions (name, owner_id, group_id, share, agent, agent_session_id, cwd, args, host_id, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ),
  deleteSession: db.prepare('delete from sessions where id = ?'),
  pendingDeletes: db.prepare<[], PendingDelete>('select * from session_deletes order by at'),
  pendingDelete: db.prepare<[number], PendingDelete>('select * from session_deletes where session_id = ?'),
  notePendingDelete: db.prepare('insert into session_deletes (session_id, worktree, error, at) values (?, ?, ?, ?) on conflict (session_id) do update set worktree = excluded.worktree, error = excluded.error'),
  dropPendingDelete: db.prepare('delete from session_deletes where session_id = ?'),
  sentMsg: db.prepare<[number, string, number], { state: 'typing' | 'sent' }>('select state from sent_msgs where session_id = ? and client_id = ? and at > ?'),
  noteSentMsg: db.prepare('insert into sent_msgs (session_id, client_id, state, at) values (?, ?, ?, ?) on conflict (session_id, client_id) do update set state = excluded.state, at = excluded.at'),
  dropSentMsg: db.prepare('delete from sent_msgs where session_id = ? and client_id = ?'),
  purgeSentMsgs: db.prepare('delete from sent_msgs where at <= ?'),
  insertAdopted: db.prepare(
    `insert into sessions (name, owner_id, group_id, share, agent, agent_session_id, cwd, args, host_id, tmux_socket, tmux_name, adopted, created_at)
     values (?, ?, null, 'none', ?, ?, ?, '', ?, ?, ?, 1, ?)`,
  ),
  setNote: db.prepare('update sessions set note = ? where id = ?'),
  setAutoContinue: db.prepare('update sessions set auto_continue = ? where id = ?'),

  setAgentMail: db.prepare('update sessions set agent_mail = ? where id = ?'),
  setHuman: db.prepare('update sessions set human_at = ? where id = ?'),
  insertMail: db.prepare(
    `insert into agent_mail (uid, owner_id, from_id, from_name, from_peer, to_id, to_name, to_peer, text, urgent, ask, answers, created_at)
     values (@uid, @owner_id, @from_id, @from_name, @from_peer, @to_id, @to_name, @to_peer, @text, @urgent, @ask, @answers, @created_at)`,
  ),
  mailByUid: db.prepare<[string], MailRow>('select * from agent_mail where uid = ?'),
  mailQueued: db.prepare<[number], MailRow>("select * from agent_mail where to_id = ? and status = 'queued' order by created_at, rowid"),
  mailForPeer: db.prepare<[number], MailRow>("select * from agent_mail where to_peer = ? and status = 'queued' order by created_at, rowid"),
  mailPending: db.prepare<[], MailRow>("select * from agent_mail where status = 'queued'"),
  /** between a session and another, or one on another device (by name), since a time */
  mailBetween: db.prepare<[{ me: number; other: number | null; name: string; since: number }], { n: number }>(
    `select count(*) as n from agent_mail where status = 'sent' and sent_at > @since and (
       (to_id = @me and ((@other is not null and from_id = @other) or (@other is null and from_peer is not null and from_name = @name)))
       or (from_id = @me and ((@other is not null and to_id = @other) or (@other is null and to_peer is not null and to_name = @name))))`,
  ),
  openAsks: db.prepare<[number], MailRow>("select * from agent_mail where to_id = ? and ask = 1 and answer is null and status = 'sent' order by sent_at"),
  /** what `from` has asked `to` and got no answer to yet */
  askedOpen: db.prepare<[number, number, number], MailRow>("select * from agent_mail where from_id = ? and to_id = ? and ask = 1 and answer is null and status = 'sent' and sent_at > ? order by created_at limit 1"),
  /** what was sent to the asker besides, while the question was open */
  mailAside: db.prepare<[number, number | null, number | null, string, number], { uid: string }>(
    'select uid from agent_mail where from_id = ? and to_id is ? and to_peer is ? and (to_id is not null or to_name = ?) and ask = 0 and answers is null and created_at >= ? order by created_at',
  ),
  setAnswer: db.prepare('update agent_mail set answer = ? where uid = ? and answer is null'),
  mailHistory: db.prepare<[number, number, number], MailRow>('select * from agent_mail where owner_id = ? and created_at < ? order by created_at desc, rowid desc limit ?'),
  peersOf: db.prepare<[number], PeerRow>('select * from peers where owner_id = ? order by name'),
  peerById: db.prepare<[number], PeerRow>('select * from peers where id = ?'),
  insertPeer: db.prepare(
    `insert into peers (owner_id, name, my_name, url, token, own_token_id, instance, created_at) values (@owner_id, @name, @my_name, @url, @token, @own_token_id, @instance, @created_at)
     on conflict (owner_id, instance) do update set name = excluded.name, my_name = excluded.my_name, url = excluded.url, token = excluded.token, own_token_id = excluded.own_token_id`,
  ),
  deletePeer: db.prepare('delete from peers where id = ? and owner_id = ?'),
  mailSent: db.prepare("update agent_mail set status = 'sent', sent_at = ? where uid = ?"),
  /** the person wants it in now; uid '' = all that wait for the session */
  mailUrgent: db.prepare<[{ id: number; uid: string }]>("update agent_mail set urgent = 1 where to_id = @id and status = 'queued' and (@uid = '' or uid = @uid)"),
  mailBatched: db.prepare('update agent_mail set batch = ? where uid = ?'),
  mailBatch: db.prepare<[string, number], MailRow>('select * from agent_mail where batch = ? and to_id = ? order by urgent desc, created_at, rowid'),
  mailFailed: db.prepare("update agent_mail set status = 'failed', error = ? where uid = ?"),
  cancelMail: db.prepare("update agent_mail set status = 'cancelled' where uid = ? and to_id = ? and status = 'queued'"),

  foldersOf: db.prepare<[number], FolderRow>('select * from folders where owner_id = ? order by position, id'),
  folderById: db.prepare<[number], FolderRow>('select * from folders where id = ?'),
  insertFolder: db.prepare('insert into folders (owner_id, name, note, position, created_at) values (?, ?, ?, ?, ?)'),
  updateFolder: db.prepare('update folders set name = ?, note = ?, position = ? where id = ?'),
  deleteFolder: db.prepare('delete from folders where id = ?'),
  folderAssignments: db.prepare<[number], { session_id: number; folder_id: number }>('select session_id, folder_id from session_folders where user_id = ?'),
  assignFolder: db.prepare('insert into session_folders (user_id, session_id, folder_id) values (?, ?, ?) on conflict (user_id, session_id) do update set folder_id = excluded.folder_id'),
  unassignFolder: db.prepare('delete from session_folders where user_id = ? and session_id = ?'),
  recentHidden: db.prepare<[number], { session_id: number; activity_at: number }>('select session_id, activity_at from recent_hidden where user_id = ?'),
  hideRecent: db.prepare('insert into recent_hidden (user_id, session_id, activity_at) values (?, ?, ?) on conflict (user_id, session_id) do update set activity_at = excluded.activity_at'),
  unhideRecent: db.prepare('delete from recent_hidden where user_id = ? and session_id = ?'),

  /** an adopted session whose tmux is gone becomes one of ours */
  unadopt: db.prepare('update sessions set tmux_socket = null, tmux_name = null, adopted = 0 where id = ?'),
  setTranscript: db.prepare('update sessions set agent_session_id = ?, transcript_path = ? where id = ?'),

  apiTokenUser: db.prepare<[string], UserRow & { token_id: number }>(
    `select u.*, t.id as token_id from api_tokens t join users u on u.id = t.user_id where t.token_hash = ? and u.disabled = 0`,
  ),
  touchApiToken: db.prepare('update api_tokens set last_used_at = ? where id = ?'),
  apiTokensOf: db.prepare<[number], { id: number; name: string; created_at: number; last_used_at: number | null }>(
    'select id, name, created_at, last_used_at from api_tokens where user_id = ? order by id',
  ),
  insertApiToken: db.prepare('insert into api_tokens (user_id, name, token_hash, created_at) values (?, ?, ?, ?)'),
  deleteApiToken: db.prepare('delete from api_tokens where id = ? and user_id = ?'),
  tokenUser: db.prepare<[string, number], UserRow>(
    `select u.* from auth_tokens t join users u on u.id = t.user_id
     where t.token_hash = ? and t.expires_at > ? and u.disabled = 0`,
  ),
  insertToken: db.prepare('insert into auth_tokens (token_hash, user_id, expires_at) values (?, ?, ?)'),
  renewToken: db.prepare('update auth_tokens set expires_at = ? where token_hash = ?'),
  deleteToken: db.prepare('delete from auth_tokens where token_hash = ?'),
  deleteUserTokens: db.prepare('delete from auth_tokens where user_id = ?'),
  purgeTokens: db.prepare('delete from auth_tokens where expires_at <= ?'),

  // projects & team collaboration
  projectsOf: db.prepare<[number], ProjectRow>('select * from projects where owner_id = ? order by updated_at desc, id desc'),
  projectsAll: db.prepare<[], ProjectRow>('select * from projects order by updated_at desc, id desc'),
  projectById: db.prepare<[number], ProjectRow>('select * from projects where id = ?'),
  setDocDir: db.prepare("update projects set doc_dir = ? where id = ? and doc_dir = ''"),
  insertProject: db.prepare(
    `insert into projects (owner_id, name, goal, host_id, cwd, base_branch, folder_id, status, max_rounds, dev_limit, created_at, updated_at)
     values (@owner_id, @name, @goal, @host_id, @cwd, @base_branch, @folder_id, @status, @max_rounds, @dev_limit, @created_at, @updated_at)`,
  ),
  updateProject: db.prepare(
    `update projects set name = @name, goal = @goal, base_branch = @base_branch, status = @status, max_rounds = @max_rounds, dev_limit = @dev_limit, updated_at = @updated_at where id = @id`,
  ),
  setMemberTold: db.prepare('update project_members set told = ? where id = ?'),
  setProjectBoard: db.prepare('update projects set board = ?, updated_at = ? where id = ?'),
  setProjectStatus: db.prepare('update projects set status = ?, updated_at = ? where id = ?'),
  touchProject: db.prepare('update projects set updated_at = ? where id = ?'),
  deleteProject: db.prepare('delete from projects where id = ?'),

  projectMembers: db.prepare<[number], ProjectMemberRow>('select * from project_members where project_id = ? order by position, id'),
  projectMemberById: db.prepare<[number], ProjectMemberRow>('select * from project_members where id = ?'),
  projectMemberBySession: db.prepare<[number], ProjectMemberRow>('select * from project_members where session_id = ?'),
  insertProjectMember: db.prepare(
    `insert into project_members (project_id, session_id, role_key, role_title, duty, agent, args, worktree_branch, subagents, position, created_at, role_keys, is_lead, can_staff, can_broadcast)
     values (@project_id, @session_id, @role_key, @role_title, @duty, @agent, @args, @worktree_branch, @subagents, @position, @created_at, @role_keys, @is_lead, @can_staff, @can_broadcast)`,
  ),
  updateProjectMember: db.prepare(
    `update project_members set role_key = @role_key, role_title = @role_title, duty = @duty, worktree_branch = @worktree_branch, role_keys = @role_keys,
     can_staff = @can_staff, can_broadcast = @can_broadcast where id = @id`,
  ),
  replaceMember: db.prepare('update project_members set session_id = @session_id, agent = @agent, args = @args, worktree_branch = @worktree_branch, was = @was where id = @id'),
  setMemberHiredBy: db.prepare('update project_members set by_pm = 1, hired_by = ? where id = ?'),
  setProjectLead: db.prepare('update project_members set is_lead = (id = ?) where project_id = ?'),
  setMemberSubagents: db.prepare('update project_members set subagents = ?, args = ? where id = ?'),
  /** what it was in the team, for when it is called back */
  saveFormer: db.prepare('insert or replace into project_former (session_id, project_id, member, left_at) values (?, ?, ?, ?)'),
  formerBySession: db.prepare<[number, number], { member: string; left_at: number }>('select member, left_at from project_former where session_id = ? and project_id = ?'),
  /** sessions still in the project's folder that are in no team */
  formerSessions: db.prepare<[number, number], SessionRow>(
    `select s.* from sessions s join session_folders f on f.session_id = s.id
     where f.user_id = ? and f.folder_id = ? and s.agent != 'bash' and s.id not in (select session_id from project_members where session_id is not null) order by s.id`,
  ),
  deleteProjectMember: db.prepare('delete from project_members where id = ?'),

  projectTasks: db.prepare<[number], ProjectTaskRow>('select * from project_tasks where project_id = ? order by updated_at desc, id desc'),
  projectTaskById: db.prepare<[number], ProjectTaskRow>('select * from project_tasks where id = ?'),
  insertProjectTask: db.prepare(
    `insert into project_tasks (project_id, title, description, status, priority, assignee_member_id, branch, created_by, created_at, updated_at, start_on, due_on, done_at)
     values (@project_id, @title, @description, @status, @priority, @assignee_member_id, @branch, @created_by, @created_at, @updated_at, @start_on, @due_on, @done_at)`,
  ),
  updateProjectTask: db.prepare(
    `update project_tasks set title = @title, description = @description, status = @status, priority = @priority, assignee_member_id = @assignee_member_id, branch = @branch, updated_at = @updated_at, start_on = @start_on, due_on = @due_on, done_at = @done_at where id = @id`,
  ),
  deleteProjectTask: db.prepare('delete from project_tasks where id = ?'),

  projectEvents: db.prepare<[number, number], ProjectEventRow>('select * from project_events where project_id = ? order by created_at desc, id desc limit ?'),
  insertProjectEvent: db.prepare(
    `insert into project_events (project_id, kind, title, content, from_name, targets, created_at)
     values (@project_id, @kind, @title, @content, @from_name, @targets, @created_at)`,
  ),

  projectDocs: db.prepare<[number], ProjectDocRow>('select * from project_docs where project_id = ? order by id'),
  saveProjectDoc: db.prepare(
    `insert into project_docs (project_id, path, title, note, added_by, created_at) values (@project_id, @path, @title, @note, @added_by, @created_at)
     on conflict (project_id, path) do update set title = excluded.title, note = excluded.note`,
  ),
  deleteProjectDoc: db.prepare('delete from project_docs where id = ? and project_id = ?'),
  projectAlarms: db.prepare<[number], ProjectAlarmRow>('select * from project_alarms where project_id = ? order by id'),
  projectAlarmById: db.prepare<[number, number], ProjectAlarmRow>('select * from project_alarms where id = ? and project_id = ?'),
  dueAlarms: db.prepare<[number], ProjectAlarmRow>('select * from project_alarms where is_on = 1 and cond = \'\' and next_at <= ? order by next_at'),
  condAlarms: db.prepare<[], ProjectAlarmRow>("select * from project_alarms where is_on = 1 and cond <> '' order by id"),
  mailWaiting: db.prepare<[number, string], { uid: string }>("select uid from agent_mail where to_id = ? and from_name = ? and status = 'queued' limit 1"),
  setCondState: db.prepare('update project_alarms set cond_state = ? where id = ?'),
  insertProjectAlarm: db.prepare(
    `insert into project_alarms (project_id, member_id, text, time, days, every_min, patrol, cond, max_n, utc_offset, next_at, set_by, created_at)
     values (@project_id, @member_id, @text, @time, @days, @every_min, @patrol, @cond, @max_n, @utc_offset, @next_at, @set_by, @created_at)`,
  ),
  updateProjectAlarm: db.prepare(
    `update project_alarms set member_id = @member_id, text = @text, time = @time, days = @days, every_min = @every_min, patrol = @patrol, cond = @cond, cond_state = @cond_state, max_n = @max_n, sent_n = @sent_n, utc_offset = @utc_offset, next_at = @next_at,
     is_on = @is_on, last_at = @last_at, last_err = @last_err where id = @id`,
  ),
  deleteProjectAlarm: db.prepare('delete from project_alarms where id = ? and project_id = ?'),
  /** once, and went off long ago */
  dropOldAlarms: db.prepare("delete from project_alarms where is_on = 0 and days = '' and every_min = 0 and cond = '' and last_at > 0 and last_at < ?"),
  projectKv: db.prepare<[number], ProjectKvRow>('select * from project_kv where project_id = ? order by category, key'),
  projectKvByKey: db.prepare<[number, string], ProjectKvRow>('select * from project_kv where project_id = ? and lower(key) = lower(?)'),
  projectKvById: db.prepare<[number], ProjectKvRow>('select * from project_kv where id = ?'),
  upsertProjectKv: db.prepare(
    `insert into project_kv (project_id, key, value, category, note, sensitive, updated_by, updated_at)
     values (@project_id, @key, @value, @category, @note, @sensitive, @updated_by, @updated_at)
     on conflict (project_id, key) do update set
       value = excluded.value,
       category = excluded.category,
       note = excluded.note,
       sensitive = excluded.sensitive,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
  ),
  deleteProjectKv: db.prepare('delete from project_kv where id = ? and project_id = ?'),
  deleteProjectKvByKey: db.prepare('delete from project_kv where project_id = ? and lower(key) = lower(?)'),
};

export function groupIdsOf(userId: number): number[] {
  return q.groupIdsOf.all(userId).map((r) => r.group_id);
}
