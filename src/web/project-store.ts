import { api, type ProjectDetail, type ProjectKvEntry, type ProjectMemberInfo, type ProjectSummary, type ProjectTask, type ProjectTimelineEntry } from './api';
import { store } from './storage';

// The team projects as last seen: shown at once when one is opened, while the server is asked again.
// Kept in memory, and in the browser without what is secret or long.

/** Another one with every change of api.ts (see scripts/shape.mjs): what an older version has kept is then not used. */
declare const __SHAPE__: string;
export const VERSION = `2-${typeof __SHAPE__ === 'string' ? __SHAPE__ : ''}`;
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const MAX_KEPT = 12;
const key = (userId: number) => `tw:projects:${userId}`;

interface Snapshot {
  v: string;
  at: number;
  list: ProjectSummary[];
  details: ProjectDetail[];
}

const details = new Map<number, ProjectDetail>();
/** fetched since the page was opened, not only remembered */
const fresh = new Set<number>();
let list: ProjectSummary[] = [];
let user = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

// What each thing must have to be drawn. A field that is added in api.ts and not here is an error for tsc.
type Kind = 'number' | 'string' | 'boolean' | 'object' | 'array' | 'number|null' | 'object|null';
type Must<T> = { [K in keyof T as undefined extends T[K] ? never : K]: Kind };
const SUMMARY: Must<ProjectSummary> = {
  id: 'number', name: 'string', goal: 'string', hostId: 'number', hostName: 'string', cwd: 'string', docDir: 'string', baseBranch: 'string', folderId: 'number|null', status: 'string', devLimit: 'number',
  createdAt: 'number', updatedAt: 'number', memberCount: 'number', busyCount: 'number', waitingCount: 'number', openTasks: 'number', doneTasks: 'number', taskCounts: 'object', stage: 'string', members: 'array',
};
const LISTED: Must<ProjectSummary['members'][number]> = { id: 'number', sessionId: 'number|null', roleKey: 'string', roleTitle: 'string', lead: 'boolean', status: 'string', agent: 'string', task: 'string' };
const DETAIL: Must<ProjectDetail> = { ...SUMMARY, tasks: 'array', kv: 'array', timeline: 'array', board: 'object|null' };
const MEMBER: Must<ProjectMemberInfo> = {
  id: 'number', projectId: 'number', sessionId: 'number|null', sessionName: 'string', roleKey: 'string', roleTitle: 'string', duty: 'string', agent: 'string', args: 'string', worktreeBranch: 'string', subagents: 'boolean',
  roleKeys: 'array', hiredBy: 'string', lead: 'boolean', canStaff: 'boolean', canBroadcast: 'boolean', agentMail: 'boolean', status: 'string', activityAt: 'number', position: 'number',
};
const TASK: Must<ProjectTask> = {
  id: 'number', projectId: 'number', title: 'string', description: 'string', status: 'string', priority: 'string', assigneeMemberId: 'number|null', assigneeTitle: 'string', branch: 'string', createdBy: 'string',
  createdAt: 'number', updatedAt: 'number', startOn: 'string', dueOn: 'string', doneAt: 'number',
};
const KV: Must<ProjectKvEntry> = { id: 'number', projectId: 'number', key: 'string', value: 'string', category: 'string', note: 'string', sensitive: 'boolean', updatedBy: 'string', updatedAt: 'number' };
const ENTRY: Must<ProjectTimelineEntry> = { key: 'string', source: 'string', kind: 'string', title: 'string', from: 'string', text: 'string', at: 'number' };
type Board = NonNullable<ProjectDetail['board']>;
const BOARD: Must<Board> = { aim: 'string', show: 'array', blocks: 'array', stage: 'string', now: 'string', next: 'string', risk: 'string', by: 'string', at: 'number' };
const BLOCK: Must<Board['blocks'][number]> = { name: 'string', text: 'string' };

const kindOf = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const has = (o: any, must: Record<string, Kind>) => kindOf(o) === 'object' && Object.entries(must).every(([k, kind]) => kind.split('|').includes(kindOf(o[k])));
const all = (list: any[], must: Record<string, Kind>) => list.every((x) => has(x, must));
const wholeSummary = (p: any): p is ProjectSummary => has(p, SUMMARY) && all(p.members, LISTED);
const wholeDetail = (d: any): d is ProjectDetail =>
  has(d, DETAIL) && all(d.members, MEMBER) && all(d.tasks, TASK) && all(d.kv, KV) && all(d.timeline, ENTRY) && (d.board === null || (has(d.board, BOARD) && all(d.board.blocks, BLOCK)));

/** What goes into the browser's storage: no secret values, the last messages only, long ones cut. */
export function forStorage(d: ProjectDetail): ProjectDetail {
  return {
    ...d,
    kv: d.kv.map((e) => (e.sensitive ? { ...e, value: '', unread: true } : e)),
    timeline: d.timeline.slice(-30).map((e) => (e.text.length > 600 ? { ...e, text: `${e.text.slice(0, 600)}…` } : e)),
    timelineMore: d.timelineMore || d.timeline.length > 30,
  };
}

export function parseProjects(raw: string | null, now = Date.now()): Pick<Snapshot, 'list' | 'details'> {
  try {
    const s = JSON.parse(raw || '') as Partial<Snapshot>;
    if (s.v !== VERSION || typeof s.at !== 'number' || now - s.at > MAX_AGE) return { list: [], details: [] };
    return {
      list: (s.list ?? []).filter(wholeSummary),
      details: (s.details ?? []).filter(wholeDetail),
    };
  } catch {
    return { list: [], details: [] };
  }
}

/** The list as it was, for this account; what another account saw is dropped. */
export function openProjects(userId: number): ProjectSummary[] {
  if (user !== userId) {
    details.clear();
    fresh.clear();
    user = userId;
    const saved = parseProjects(store.get(key(userId)));
    list = saved.list;
    for (const d of saved.details) details.set(d.id, d);
  }
  return list;
}

function save() {
  if (timer) return;
  const whose = user;
  timer = setTimeout(() => {
    timer = undefined;
    if (!whose || whose !== user) return;
    const kept = [...details.values()].slice(-MAX_KEPT).map(forStorage);
    store.set(key(whose), JSON.stringify({ v: VERSION, at: Date.now(), list, details: kept } satisfies Snapshot));
  }, 1500);
}

export const peekProject = (id: number): ProjectDetail | null => details.get(id) ?? null;

export function keepProject(d: ProjectDetail) {
  if (!user) return;
  details.delete(d.id); // last used, last in line to go
  details.set(d.id, d);
  fresh.add(d.id);
  save();
}

/** It could not be drawn from what is known of it: that is dropped, and the server asked. */
export async function renewProject(id: number) {
  details.delete(id);
  fresh.delete(id);
  const whose = user;
  const d = await api<ProjectDetail>('GET', `/_tw/api/projects/${id}`, undefined, { timeoutMs: 20_000 });
  if (whose === user) keepProject(d);
}

let fetching = false;
/** Has the list; gets, one by one, what each project's page shows, where it changed. */
export async function keepList(next: ProjectSummary[]) {
  list = next;
  for (const id of [...details.keys()]) if (!next.some((p) => p.id === id)) details.delete(id);
  save();
  if (fetching) return;
  fetching = true;
  const whose = user;
  try {
    for (const p of next.slice(0, MAX_KEPT)) {
      if (fresh.has(p.id) && details.get(p.id)?.updatedAt === p.updatedAt) continue;
      const d = await api<ProjectDetail>('GET', `/_tw/api/projects/${p.id}`);
      if (whose !== user) return;
      keepProject(d);
    }
  } catch {
    /* opening it asks again */
  } finally {
    fetching = false;
  }
}

export function forgetProjects() {
  store.drop('tw:projects:'); // whoever they belong to: a login can have ended while no page was open
  clearTimeout(timer);
  timer = undefined;
  user = 0;
  list = [];
  details.clear();
  fresh.clear();
}
