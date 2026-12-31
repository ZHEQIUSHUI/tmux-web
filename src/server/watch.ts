import type { ProjectMemberRow, ProjectTaskRow } from './db.js';
import type { HostStats } from './stats.js';

// The ready-made conditions of a project's timed tasks (project-alarms.ts), beside API errors and
// quotas: about the team, and about the machine it works on.

export type WatchKey = 'idle' | 'dead' | 'blocked' | 'alldone' | 'disk' | 'mem' | 'cpu' | 'gpuidle' | 'gpufree' | 'cputemp' | 'gputemp' | 'disktemp' | 'ddrtemp';
const MINUTE = 60_000;

export interface WatchKind {
  what: WatchKey;
  group: 'team' | 'host';
  /** in the list to choose from */
  label: string;
  /** before the number; '' : there is no number */
  ask: string;
  unit: string;
  def: number;
  min: number;
  max: number;
  /** may be about one member only */
  member: boolean;
}
const kind = (what: WatchKey, group: 'team' | 'host', label: string, ask = '', unit = '', def = 0, min = 0, max = 0, member = false): WatchKind => ({ what, group, label, ask, unit, def, min, max, member });
export const WATCHES: WatchKind[] = [
  kind('idle', 'team', '成员空闲太久', '超过', '分钟', 30, 5, 1440, true),
  kind('dead', 'team', '成员会话退出', '', '', 0, 0, 0, true),
  kind('blocked', 'team', '有任务受阻'),
  kind('alldone', 'team', '任务全部完成'),
  kind('disk', 'host', '硬盘快满', '剩余低于', 'GB', 50, 1, 100_000),
  kind('mem', 'host', '内存快满', '已用超过', '%', 90, 1, 99),
  kind('cpu', 'host', 'CPU 占用过高', '超过', '%', 95, 1, 99),
  kind('gpuidle', 'host', '显卡空闲', '超过', '分钟', 10, 1, 1440),
  kind('gpufree', 'host', '显存空出来', '空闲超过', 'GB', 20, 1, 1000),
  kind('cputemp', 'host', 'CPU 温度过高', '超过', '°C', 85, 30, 120),
  kind('gputemp', 'host', '显卡温度过高', '超过', '°C', 85, 30, 120),
  kind('disktemp', 'host', '硬盘温度过高', '超过', '°C', 65, 30, 120),
  kind('ddrtemp', 'host', '内存条温度过高', '超过', '°C', 80, 30, 120),
];
export const watchKind = (what: unknown) => WATCHES.find((w) => w.what === what);

export function watchText(what: WatchKey, value: number, who: string): string {
  switch (what) {
    case 'idle':
      return `${who || '有成员'}空闲超过 ${value} 分钟、还有任务没做完时`;
    case 'dead':
      return `${who || '有成员'}的会话退出时`;
    case 'blocked':
      return '有任务受阻时';
    case 'alldone':
      return '任务全部完成时';
    case 'disk':
      return `硬盘剩余低于 ${value} GB 时`;
    case 'mem':
      return `内存已用超过 ${value}% 时`;
    case 'cpu':
      return `CPU 占用超过 ${value}% 达 5 分钟时`;
    case 'gpuidle':
      return `显卡全部空闲超过 ${value} 分钟时`;
    case 'gpufree':
      return `有一张显卡空闲显存超过 ${value} GB 时`;
    default:
      return `${TEMPS[what]}超过 ${value}°C 时`;
  }
}
const TEMPS = { cputemp: 'CPU 温度', gputemp: '显卡温度', disktemp: '硬盘温度', ddrtemp: '内存条温度' };

/** How long it has to be so before it counts, and how long not before it can count again. */
export const holdOf = (what: WatchKey, value: number) => (what === 'idle' || what === 'gpuidle' ? value * MINUTE : what === 'cpu' ? 5 * MINUTE : what === 'dead' || what.endsWith('temp') ? MINUTE : 0);
/** figures of a machine go up and down around the limit */
export const restOf = (what: WatchKey) => (watchKind(what)!.group === 'host' ? 10 * MINUTE : 0);

export interface Hit {
  /** which of them: a member, a task, a disk */
  key: string;
  what: string;
}
export interface Reading {
  hits: Hit[];
  /** how it is now, in words */
  now: string;
}

const GB = 1024 ** 3;
const gb = (n: number) => (n / GB >= 10 ? String(Math.round(n / GB)) : (n / GB).toFixed(1));
const one = (hit: boolean, what: string): Hit[] => (hit ? [{ key: '-', what }] : []);

/** The disks that matter to a project: the one it is on, and the system's. */
function disksOf(st: HostStats, cwd: string) {
  const on = (path: string) => [...st.disks].sort((a, b) => b.mount.length - a.mount.length).find((d) => d.mount === '/' || path === d.mount || path.startsWith(`${d.mount}/`));
  return [...new Set([on(cwd), on('/')].filter((d) => !!d))];
}

/** Throws with the reason when that machine doesn't tell. */
export function readHost(what: WatchKey, value: number, st: HostStats, cwd: string): Reading {
  const gpu = () => {
    if (!st.gpus.length) throw new Error('没有读到显卡');
    return st.gpus;
  };
  switch (what) {
    case 'disk': {
      const disks = disksOf(st, cwd);
      if (!disks.length) throw new Error('读不到硬盘');
      return { hits: disks.filter((d) => d.avail < value * GB).map((d) => ({ key: d.mount, what: `硬盘 ${d.mount} 只剩 ${gb(d.avail)} GB` })), now: disks.map((d) => `${d.mount} 剩 ${gb(d.avail)} GB`).join('，') };
    }
    case 'mem': {
      if (!st.mem.total) throw new Error('读不到内存');
      const used = Math.round((1 - st.mem.available / st.mem.total) * 100);
      return { hits: one(used > value, `内存已用 ${used}%，只剩 ${gb(st.mem.available)} GB`), now: `现在 ${used}%` };
    }
    case 'cpu': {
      if (!st.cpu.cores) throw new Error('读不到 CPU');
      const used = Math.round(st.cpu.usage);
      return { hits: one(used > value, `CPU 占用 ${used}%，已经 5 分钟以上`), now: `现在 ${used}%` };
    }
    case 'gpuidle': {
      const busy = Math.max(...gpu().map((g) => g.util));
      return { hits: one(busy <= 5, `显卡全部空闲超过 ${value} 分钟`), now: busy <= 5 ? '现在空闲' : `现在在用，占用 ${busy}%` };
    }
    case 'gpufree': {
      const best = gpu().reduce((a, b) => (b.memTotal - b.memUsed > a.memTotal - a.memUsed ? b : a));
      const free = best.memTotal - best.memUsed;
      return { hits: one(free > value * GB, `显卡 ${best.index} 空出 ${gb(free)} GB 显存`), now: `现在最多空 ${gb(free)} GB` };
    }
    default: {
      const t = what === 'gputemp' ? Math.max(...gpu().map((g) => g.temp)) : st.temps?.[what === 'cputemp' ? 'cpu' : what === 'disktemp' ? 'disk' : 'ddr'];
      const name = TEMPS[what as keyof typeof TEMPS];
      if (!t) throw new Error(`读不到${name}`);
      return { hits: one(t > value, `${name} ${Math.round(t)}°C`), now: `现在 ${Math.round(t)}°C` };
    }
  }
}

/** `statusOf` of a member's session; `stuck`: at an API error, which has a condition of its own. */
export function readTeam(what: WatchKey, value: number, members: ProjectMemberRow[], tasks: ProjectTaskRow[], statusOf: (id: number) => string, stuck: (id: number) => boolean): Reading {
  if (what === 'blocked') {
    const list = tasks.filter((t) => t.status === 'blocked');
    return { hits: list.map((t) => ({ key: String(t.id), what: `任务 #${t.id}「${t.title.slice(0, 60)}」受阻` })), now: list.length ? `现在 ${list.length} 项受阻` : '' };
  }
  if (what === 'alldone') {
    const open = tasks.filter((t) => t.status !== 'done').length;
    return { hits: one(!!tasks.length && !open, `${tasks.length} 项任务全部完成`), now: open ? `还有 ${open} 项` : '' };
  }
  const hits: Hit[] = [];
  for (const m of members) {
    if (!m.session_id) continue;
    const status = statusOf(m.session_id);
    if (what === 'dead') {
      if (status === 'dead') hits.push({ key: String(m.id), what: `「${m.role_title}」的会话退出了` });
      continue;
    }
    const mine = tasks.filter((t) => t.assignee_member_id === m.id && (t.status === 'todo' || t.status === 'doing')).length;
    if (mine && status === 'idle' && !stuck(m.session_id)) hits.push({ key: String(m.id), what: `「${m.role_title}」空闲超过 ${value} 分钟，还有 ${mine} 项任务没做完` });
  }
  return { hits, now: '' };
}
