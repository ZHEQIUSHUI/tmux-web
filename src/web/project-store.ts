import { api, type ProjectDetail, type ProjectSummary } from './api';
import { store } from './storage';

// The team projects as last seen: shown at once when one is opened, while the server is asked again.
// Kept in memory, and in the browser without what is secret or long.

const VERSION = 1;
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const MAX_KEPT = 12;
const key = (userId: number) => `tw:projects:${userId}`;

interface Snapshot {
  v: number;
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
      list: (s.list ?? []).filter((p) => typeof p?.id === 'number' && Array.isArray(p.members) && !!p.taskCounts),
      details: (s.details ?? []).filter((d) => typeof d?.id === 'number' && [d.members, d.tasks, d.kv, d.timeline].every(Array.isArray)),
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
