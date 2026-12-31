export type Status = 'starting' | 'idle' | 'busy' | 'waiting' | 'offline' | 'dead';

export interface Me {
  id: number;
  username: string;
  role: 'admin' | 'member';
  disabled: boolean;
  /** admin only: explicitly enabled cross-account session/host access */
  seeAllSessions: boolean;
  groups: number[];
  /** server-side launch defaults, shown in the new-session dialog */
  defaults?: { codexArgs?: string; agyArgs?: string };
  /** view settings kept on the server for the account, the same on every device */
  prefs?: { recentMin?: number; recentOff?: boolean; mailRounds?: number };
}

export interface AutoContinueConfig {
  enabled: boolean;
  intervalMin: number;
  prompt: string;
  maxRetries: number;
}

export interface AutoContinueState extends AutoContinueConfig {
  apiError: string;
  nextAt: number | null;
  attempts: number;
  lastSentAt: number | null;
  paused: boolean;
  /** a project's member: nothing is sent from here */
  inProject?: boolean;
  /** one that stopped in a project: is there an alarm for it? */
  alarmSet?: boolean;
}

export interface AgySubagentStep {
  role: 'tool' | 'assistant' | 'error';
  tool?: string;
  text: string;
  at?: number;
}

export interface AgySubagent {
  id: string;
  role: string;
  type: string;
  model?: string;
  workspace?: string;
  status: 'running' | 'idle' | 'done' | 'error' | 'killed';
  prompt?: string;
  activity?: string;
  steps?: number;
  lastMessage?: string;
  startedAt?: number;
  updatedAt?: number;
  recent?: AgySubagentStep[];
}

export interface SessionInfo {
  id: number;
  name: string;
  agent: 'claude' | 'codex' | 'agy' | 'bash';
  cwd: string;
  hostId: number;
  host: string;
  owner: string;
  groupId: number | null;
  share: 'none' | 'view' | 'control';
  adopted: boolean;
  /** launch options passed to claude / codex / agy */
  args?: string;
  /** API-error overnight auto-continue settings */
  /** not of a project's member: the project's 定时看板 does it there */
  autoContinue?: AutoContinueConfig;
  inProject?: boolean;
  /** what it is called in its project */
  member?: { title: string; project: string };
  note: string;
  /** exchanges messages with your other agents (`tw send`); how many wait to be typed in here */
  agentMail?: boolean;
  mailWaiting?: number;
  /** your folder for it (folders are personal) */
  folderId: number | null;
  /** taken out of 最近 at this activity time; back once there is newer activity */
  recentHiddenAt: number | null;
  /** creator, or an admin who explicitly enabled cross-account access */
  canManage: boolean;
  /** for adopted sessions: the user's tmux session (and -L socket if not default) */
  tmux: string | null;
  access: 'view' | 'control';
  status: Status;
  /** could not be deleted, its machine is away: tried again until it works */
  deleting?: { error: string; at: number };
  /** when the session last did something (ms) */
  activityAt: number;
  /** the conversation's title (Claude Code), '' if none */
  title: string;
}

/** Server-side notification (see docs/API.md) */
export interface Notice {
  id: number;
  at: number;
  sessionId: number;
  session: string;
  kind: 'waiting' | 'done' | 'offline' | 'ended' | 'auto' | 'report';
  title: string;
  text: string;
  /** Project ID when this notice is a team report or project alert. */
  projectId?: number;
  /** Exact ChatItem id (e.g. "12345:0") to jump to when available. */
  messageId?: string;
  /** Transcript byte offset fallback when messageId is not yet known. */
  offset?: number;
}

export type ProjectStatus = 'active' | 'paused' | 'archived';
export type ProjectRoleKey = 'pm' | 'architect' | 'dev' | 'qa' | 'ui' | 'ops' | 'research' | 'info' | 'release' | 'custom' | (string & {}); // else one the person added, by its name
export type ProjectTaskStatus = 'todo' | 'doing' | 'review' | 'blocked' | 'done';
export type ProjectTaskPriority = 'high' | 'medium' | 'low';
export type ProjectEventKind = 'meeting' | 'broadcast' | 'report' | 'decision' | 'system';

export interface ProjectRolePreset {
  key: ProjectRoleKey;
  title: string;
  badge: string;
  defaultAgent: 'agy' | 'claude' | 'codex';
  defaultWorktree: boolean;
  duty: string;
  /** one the person added */
  own?: { id: number; subagents: boolean };
}

export interface ProjectTemplate {
  id: string;
  name: string;
  desc: string;
  members: {
    roleKey: ProjectRoleKey;
    roleTitle: string;
    agent: 'agy' | 'claude' | 'codex';
    useWorktree: boolean;
    /** left out: as the role has it */
    subagents?: boolean;
    worktreeBranch?: string;
    duty: string;
  }[];
}

export interface ProjectMemberInfo {
  id: number;
  projectId: number;
  sessionId: number | null;
  sessionName: string;
  roleKey: ProjectRoleKey;
  roleTitle: string;
  duty: string;
  agent: 'agy' | 'claude' | 'codex';
  args: string;
  worktreeBranch: string;
  /** may start subagents */
  subagents: boolean;
  /** all its duties, roleKey being the first */
  roleKeys: ProjectRoleKey[];
  /** the name of the member that took it on; '' if the person did */
  hiredBy: string;
  /** the one the person talks to by default; one per project */
  lead: boolean;
  /** minutes between reminders to look after open tasks; 0: none */
  canStaff: boolean;
  canBroadcast: boolean;
  agentMail: boolean;
  status: Status;
  activityAt: number;
  position: number;
}

export interface ProjectTask {
  id: number;
  projectId: number;
  title: string;
  description: string;
  status: ProjectTaskStatus;
  priority: ProjectTaskPriority;
  assigneeMemberId: number | null;
  assigneeTitle: string;
  branch: string;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  /** the plan, as YYYY-MM-DD ('' = none) */
  startOn: string;
  dueOn: string;
  /** 0: not done */
  doneAt: number;
}

export interface ProjectEvent {
  id: number;
  projectId: number;
  kind: ProjectEventKind;
  title: string;
  content: string;
  fromName: string;
  targets: string[];
  createdAt: number;
}

export interface ProjectTimelineEntry {
  key: string;
  source: 'event' | 'mail';
  kind: ProjectEventKind | 'mail';
  title: string;
  from: string;
  fromId?: number | null;
  /** sent by tmux-web itself, not by a member */
  system?: boolean;
  to?: string;
  toId?: number | null;
  targets?: string[];
  text: string;
  status?: string;
  ask?: boolean;
  at: number;
}

export interface ProjectSummary {
  id: number;
  name: string;
  goal: string;
  hostId: number;
  hostName: string;
  cwd: string;
  /** the folder in it with the project's files */
  docDir: string;
  baseBranch: string;
  folderId: number | null;
  status: ProjectStatus;
  /** how many members those with canStaff may have taken on at a time */
  devLimit: number;
  createdAt: number;
  updatedAt: number;
  memberCount: number;
  busyCount: number;
  waitingCount: number;
  openTasks: number;
  doneTasks: number;
  taskCounts: Record<ProjectTaskStatus, number>;
  /** where it stands, in the lead's words */
  stage: string;
  members: { id: number; sessionId: number | null; roleKey: ProjectRoleKey; roleTitle: string; lead: boolean; status: Status; agent: 'agy' | 'claude' | 'codex'; task: string }[];
}

export interface ProjectKvEntry {
  id: number;
  projectId: number;
  key: string;
  value: string;
  category: string;
  note: string;
  sensitive: boolean;
  /** remembered without its value, which only the server has */
  unread?: boolean;
  updatedBy: string;
  updatedAt: number;
}

export interface ProjectDetail extends Omit<ProjectSummary, 'members'> {
  members: ProjectMemberInfo[];
  tasks: ProjectTask[];
  kv: ProjectKvEntry[];
  timeline: ProjectTimelineEntry[];
  /** there are messages before these: projects/:id/timeline */
  timelineMore?: boolean;
  /** how the project stands, kept by its lead */
  board: { aim: string; show: string[]; blocks: { name: string; text: string }[]; stage: string; now: string; next: string; risk: string; by: string; at: number } | null;
}

export interface JumpTarget {
  sessionId: number;
  messageId?: string;
  offset?: number;
  nonce: number;
}

export type AlarmCond =
  | { kind: 'error'; memberId: number; every: number; self: boolean }
  | { kind: 'quota'; agent: 'claude' | 'codex' | 'agy'; window: '' | '5h' | 'week'; op: 'below' | 'above'; pct: number }
  | { kind: 'watch'; what: string; value: number; memberId: number };
/** A ready-made condition; as in src/server/watch.ts. */
export interface WatchKind {
  what: string;
  group: 'team' | 'host';
  label: string;
  ask: string;
  unit: string;
  def: number;
  min: number;
  max: number;
  member: boolean;
}
/** Sends a member something to do at a time of day or every so often; as in src/server/project-alarms.ts. */
export interface ProjectAlarm {
  id: number;
  memberId: number;
  to: string;
  text: string;
  time: string;
  days: string;
  every: number;
  patrol: boolean;
  cond: AlarmCond | null;
  waits: string;
  max: number;
  sent: number;
  now: string;
  nextAt: number;
  on: boolean;
  by: string;
  lastAt: number;
  lastErr: string;
}
export interface ProjectAlarms {
  /** the clock of the project's machine, in minutes ahead of UTC */
  offset: number;
  alarms: ProjectAlarm[];
  watches: WatchKind[];
}

/** A message from another agent that waits to be typed into a session. */
/** A document on a project's board. id null: found in the project's folder, not put there by anyone. */
export interface ProjectDoc {
  id: number | null;
  path: string;
  where: string;
  title: string;
  note: string;
  by: string;
  size: number;
  updatedAt: number;
  missing: boolean;
  /** uploaded in the page: may be deleted there, file and all */
  uploaded: boolean;
}

export interface WaitingMail {
  uid: string;
  from: string;
  text: string;
  at: number;
  why: string;
  /** won't go by itself: you have to look at its terminal */
  stuck?: boolean;
  /** the two have gone back and forth for long: needs your go-ahead */
  paused: boolean;
  /** typed in already, but the agent is still at its current step */
  sent: boolean;
}

export interface ChatItem {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'meta';
  text: string;
  tool?: string;
  truncated?: boolean;
  /** when it was written (ms since epoch) */
  at?: number;
  /** sent by another agent, not typed by you (the server's record, not the text's claim) */
  from?: { name: string; id: number | null };
}

export interface Page {
  items: ChatItem[];
  start: number;
  end: number;
  hasMore: boolean;
  pending?: boolean;
  /** the log file was deleted (Claude Code cleans up logs unused for 30 days) */
  gone?: boolean;
  /** which conversation log (changes on /clear) */
  log?: string;
}

export interface HostInfo {
  id: number;
  name: string;
  kind: 'ssh' | 'local';
  address: string;
  port: number;
  user: string;
  ownerId: number | null;
  ok?: boolean;
  error?: string;
  tmux?: string;
  home?: string;
}

export interface CodexProfile {
  name: string;
  mtime: number;
  size: number;
}

export interface Folder {
  id: number;
  name: string;
  note: string;
  position: number;
}

export interface Group {
  id: number;
  name: string;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

export async function api<T = any>(
  method: string,
  url: string,
  body?: unknown,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<T> {
  let ctrl: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let signal = opts?.signal;
  if (opts?.timeoutMs && opts.timeoutMs > 0) {
    ctrl = new AbortController();
    if (signal) {
      if (signal.aborted) ctrl.abort(signal.reason);
      else signal.addEventListener('abort', () => ctrl!.abort(signal!.reason), { once: true });
    }
    signal = ctrl.signal;
    timer = setTimeout(() => ctrl!.abort(new DOMException('请求超时', 'TimeoutError')), opts.timeoutMs);
  }
  try {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
      signal,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      if (res.status === 401 && url !== '/_tw/api/login') window.dispatchEvent(new Event('tw:logout'));
      throw new ApiError(res.status, data.error || `HTTP ${res.status}`, data.code);
    }
    try {
      return (await res.json()) as T;
    } catch (e) {
      if (signal?.aborted) throw e;
      // The line broke off midway (the app was put away, a poor connection). Not an answer: nothing may be drawn from it.
      // Status 0, as when there was no connection at all: what is safe to ask again is asked again.
      throw new ApiError(0, method === 'GET' ? '连接中断，内容没有收全' : '已经办好了，但结果没有收全。请先看看再决定要不要重做', 'cut');
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Find the best matching rendered message id (`user` or `assistant`) for a notification jump target. */
export function resolveJumpItemId(
  items: ChatItem[],
  target: { messageId?: string; offset?: number },
  opts?: { pageStart?: number; hasMore?: boolean },
): string | null {
  const renderable = (it: ChatItem) => it.role === 'user' || it.role === 'assistant';
  if (target.messageId) {
    const exact = items.find((it) => it.id === target.messageId && renderable(it));
    if (exact) return exact.id;
  }
  const off = target.messageId ? Number(target.messageId.split(':')[0]) : target.offset;
  if (off === undefined || !Number.isFinite(off)) return null;
  if (opts?.hasMore && opts.pageStart !== undefined && off < opts.pageStart) return null;
  let firstAny: string | null = null;
  for (const it of items) {
    if (!renderable(it)) continue;
    const itOff = Number(it.id.split(':')[0]);
    if (!Number.isFinite(itOff) || itOff < off) continue;
    if (it.role === 'user') return it.id;
    if (!firstAny) firstAny = it.id;
  }
  return firstAny;
}
