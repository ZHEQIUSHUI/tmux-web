import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { config } from './config.js';
import { freeNameIn, upgrade } from './db-upgrade.js';
export { nameKey } from './db-upgrade.js';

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

/** Brought up to this version first, with a copy put by; if that can't be done, the program doesn't start. */
await upgrade(db).catch(async (e) => {
  console.error(`数据库没有升级，服务没有启动：${e?.message || e}`);
  // whatever keeps the service up starts it again at once: not so often
  await new Promise((r) => setTimeout(r, 60_000));
  process.exit(1);
});

/** Tells this tmux-web apart from any other one; made up once, kept in the database. */
export const instanceId: string = (() => {
  db.prepare("insert or ignore into meta (key, value) values ('instance', ?)").run(crypto.randomBytes(4).toString('hex'));
  return (db.prepare("select value from meta where key = 'instance'").get() as { value: string }).value;
})();

/** `wanted`, or with -1, -2 … if the user has a session of that name already (names are addresses for agents). */
export const freeName = (ownerId: number, wanted: string, exceptId = 0) => freeNameIn(db, ownerId, wanted, exceptId);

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
  mailFrom: db.prepare<[number], MailRow>("select * from agent_mail where from_id = ? and status = 'queued' order by created_at, rowid"),
  takeBack: db.prepare("update agent_mail set status = 'cancelled' where uid = ? and status = 'queued'"),
  getMeta: db.prepare<[string], { value: string }>('select value from meta where key = ?'),
  setMeta: db.prepare('insert into meta (key, value) values (?, ?) on conflict (key) do update set value = excluded.value'),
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
  /** but for what is said within a project, between its members or by the project to one: that is in its own record */
  mailHistory: db.prepare<[number, number, number], MailRow>(
    `select * from agent_mail m where owner_id = ? and created_at < ?
     and not exists (select 1 from project_members a join project_members b on b.project_id = a.project_id where a.session_id = m.from_id and b.session_id = m.to_id)
     and not (from_id is null and from_peer is null and from_name like '项目%「%」' and exists (select 1 from project_members where session_id = m.to_id))
     order by created_at desc, rowid desc limit ?`,
  ),
  peersOf: db.prepare<[number], PeerRow>('select * from peers where owner_id = ? order by name'),
  peerById: db.prepare<[number], PeerRow>('select * from peers where id = ?'),
  insertPeer: db.prepare(
    `insert into peers (owner_id, name, my_name, url, token, own_token_id, instance, created_at) values (@owner_id, @name, @my_name, @url, @token, @own_token_id, @instance, @created_at)
     on conflict (owner_id, instance) do update set name = excluded.name, my_name = excluded.my_name, url = excluded.url, token = excluded.token, own_token_id = excluded.own_token_id`,
  ),
  deletePeer: db.prepare('delete from peers where id = ? and owner_id = ?'),
  mailSent: db.prepare("update agent_mail set status = 'sent', sent_at = ? where uid = ?"),
  /** the person wants it in now; uid '' = all that wait for the session */
  mailUrgent: db.prepare<[{ id: number; uid: string }]>("update agent_mail set urgent = 1, error = '' where to_id = @id and status = 'queued' and (@uid = '' or uid = @uid)"),
  // still 'queued', and `error` says why it isn't sent by itself
  parkMail: db.prepare("update agent_mail set error = 'parked' where to_id = ? and status = 'queued' and created_at < ?"),
  unparkMail: db.prepare("update agent_mail set error = '' where to_id = ? and status = 'queued' and error = 'parked'"),
  mailAgain: db.prepare("update agent_mail set status = 'queued', sent_at = null, batch = null where uid = ? and status = 'sent'"),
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
    `insert into projects (owner_id, name, goal, host_id, cwd, base_branch, folder_id, status, dev_limit, created_at, updated_at)
     values (@owner_id, @name, @goal, @host_id, @cwd, @base_branch, @folder_id, @status, @dev_limit, @created_at, @updated_at)`,
  ),
  updateProject: db.prepare(
    `update projects set name = @name, goal = @goal, base_branch = @base_branch, status = @status, dev_limit = @dev_limit, updated_at = @updated_at where id = @id`,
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
