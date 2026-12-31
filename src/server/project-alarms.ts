import { q, type ProjectAlarmRow, type ProjectMemberRow, type ProjectRow, type SessionRow, type UserRow } from './db.js';
import { getHost } from './host.js';
import { HttpError } from './http.js';
import { dispatch, send as sendMail } from './mail.js';
import { push } from './notify.js';
import { memberStatus, patrolNote, projectFor, requireSenderProject, resolveMemberRef } from './projects.js';
import { leadOf } from './project-roles.js';
import { quotaLeft, type QuotaAgent, type QuotaLeft, type QuotaWindow } from './quota.js';
import { getLive, hub } from './sessions.js';
import { hostStats, type HostStats } from './stats.js';
import { holdOf, readHost, readTeam, restOf, WATCHES, watchKind, watchText, type Reading, type WatchKey, type WatchKind } from './watch.js';

// The timed tasks of a project: at a time of day, or every so often, a member gets a message with
// something to do. A patrol is one that brings the state of the team and its open tasks. Set by the
// members with `tw alarm` or in the page. The time is the one of the clock on the project's machine.
// Some wait for something to happen instead (AlarmCond).

/** Sent when this begins to be so. */
export type AlarmCond =
  /**
   * a member stopped at an API error; memberId 0: whichever. `every`: minutes between the messages
   * until it has recovered (0: just one); `self`: they go to that member, not to the alarm's
   */
  | { kind: 'error'; memberId: number; every: number; self: boolean }
  /** what is left of the plan: under so many percent, or back to that */
  | { kind: 'quota'; agent: QuotaAgent; window: QuotaWindow | ''; op: 'below' | 'above'; pct: number }
  /** one of watch.ts; memberId 0: whichever */
  | { kind: 'watch'; what: WatchKey; value: number; memberId: number };

export interface ProjectAlarm {
  id: number;
  memberId: number;
  /** whom it goes to now: the lead once that member has left */
  to: string;
  text: string;
  /** HH:MM on the machine's clock; empty with `every` */
  time: string;
  /** weekdays it repeats on, 1 = Monday; empty: once */
  days: string;
  /** minutes from one to the next, instead of a time of day; 0: at `time` */
  every: number;
  /** with the state of the team and what it is working on; not sent while that is nothing */
  patrol: boolean;
  /** null: at a time */
  cond: AlarmCond | null;
  /** what it waits for, in words */
  waits: string;
  /** how often at most, 0: no limit; how often it was */
  max: number;
  sent: number;
  /** how it stands with that, when last looked at */
  now: string;
  /** the next time it goes off; 0: it won't */
  nextAt: number;
  on: boolean;
  by: string;
  lastAt: number;
  /** why the last one did not arrive */
  lastErr: string;
}
export interface ProjectAlarms {
  /** the machine's clock, in minutes ahead of UTC */
  offset: number;
  alarms: ProjectAlarm[];
  /** the ready-made conditions there are */
  watches: WatchKind[];
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const MAX_ALARMS = 50;
const MIN_EVERY = 5;
/** set by the members, in a day and project: one that sets the next at each alarm stops somewhere */
const SETS_A_DAY = 40;
/** later than this (the server was off, the project paused) it has been missed */
const TOO_LATE = 12 * 60 * MINUTE;
/** those that went off once stay on the board for this long */
const KEPT = 3 * DAY;

const own = (at: number) => -new Date(at).getTimezoneOffset();
const pad = (n: number) => String(n).padStart(2, '0');

/** `offset` null: this server's own zone, whatever it is by then (summer time). */
const ahead = (offset: number | null, at: number) => offset ?? own(at);
const shifted = (at: number, offset: number | null) => new Date(at + ahead(offset, at) * MINUTE);
const clock = (at: number, offset: number | null) => {
  const d = shifted(at, offset);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};
const dayAndClock = (at: number, offset: number | null) => {
  const d = shifted(at, offset);
  return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${clock(at, offset)}`;
};
/** The moment the clock there shows this. */
function moment(y: number, m: number, d: number, hh: number, mm: number, offset: number | null): number {
  const as = Date.UTC(y, m, d, hh, mm);
  return as - ahead(offset, as - ahead(offset, as) * MINUTE) * MINUTE;
}

/** The next time after `from` that the clock shows `time`, on one of `days` if any. */
export function nextTime(time: string, days: string, offset: number | null, from: number): number {
  const [hh, mm] = time.split(':').map(Number);
  const now = shifted(from, offset);
  for (let i = 0; i <= 8; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + i));
    if (days && !days.includes(String(d.getUTCDay() || 7))) continue;
    const at = moment(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hh, mm, offset);
    if (at > from) return at;
  }
  return 0;
}

/** `07:00`, `7:00`, `2026-12-31 07:00`, `12-31 07:00`, `+30m`, `+2h`. */
export function parseWhen(input: string, days: string, offset: number | null, now: number): { time: string; at: number } {
  const s = input.trim().replace(/：/g, ':').replace(/T(?=\d)/, ' ');
  const rel = /^\+\s*(\d{1,4})\s*(m|min|分钟?|h|小时)$/i.exec(s);
  if (rel) {
    if (days) throw new HttpError(400, '重复的要写几点几分，如 07:00');
    const min = Number(rel[1]) * (/^(h|小时)/i.test(rel[2]) ? 60 : 1);
    if (min < 1 || min > 60 * 24 * 60) throw new HttpError(400, '时间要在 1 分钟到 60 天之间');
    const at = now + min * MINUTE;
    return { time: clock(at, offset), at };
  }
  const m = /^(?:(?:(\d{4})[-/])?(\d{1,2})[-/](\d{1,2})\s+)?(\d{1,2}):(\d{2})$/.exec(s);
  const [hh, mm] = m ? [Number(m[4]), Number(m[5])] : [99, 99];
  if (!m || hh > 23 || mm > 59) throw new HttpError(400, `看不懂时间「${input}」。写成 07:00、12-31 07:00、2026-12-31 07:00、+30m 或 +2h`);
  const time = `${pad(hh)}:${pad(mm)}`;
  if (!m[2]) return { time, at: nextTime(time, days, offset, now) };
  if (days) throw new HttpError(400, '重复的不用写日期');
  const today = shifted(now, offset);
  const [mon, day] = [Number(m[2]) - 1, Number(m[3])];
  const on = (y: number) => {
    const d = new Date(Date.UTC(y, mon, day));
    if (d.getUTCMonth() !== mon || d.getUTCDate() !== day) throw new HttpError(400, `没有 ${m[2]} 月 ${m[3]} 日这一天`);
    return moment(y, mon, day, hh, mm, offset);
  };
  let at = on(m[1] ? Number(m[1]) : today.getUTCFullYear());
  // without a year: 01-02 said in December is next year's
  if (!m[1] && at < now - 180 * DAY) at = on(today.getUTCFullYear() + 1);
  if (at <= now) throw new HttpError(400, `${dayAndClock(at, offset)} 已经过了，这台机器现在是 ${dayAndClock(now, offset)}`);
  if (at > now + 366 * DAY) throw new HttpError(400, '最远只能定一年内的');
  return { time, at };
}

/** `daily`, `weekdays`, `1,3,5` or `135` → the digits, sorted. */
export function parseDays(v: unknown): string {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s || s === 'once') return '';
  if (s === 'daily') return '1234567';
  if (s === 'weekdays') return '12345';
  if (!/^[1-7](,?[1-7])*$/.test(s)) throw new HttpError(400, '星期用 1 到 7 写，1 是周一，如 --days 1,3,5');
  return [...new Set(s.replace(/,/g, ''))].sort().join('');
}

/** `30m`, `2h` or just minutes; empty or 0: not every so often. */
export function parseEvery(v: unknown): number {
  const s = String(v ?? '').trim();
  if (!s || s === '0') return 0;
  const m = /^(\d{1,4})\s*(m|min|分钟?|h|小时)?$/i.exec(s);
  const min = m ? Number(m[1]) * (/^(h|小时)/i.test(m[2] ?? '') ? 60 : 1) : 0;
  if (min < MIN_EVERY || min > 1440) throw new HttpError(400, `间隔写成 30m 或 2h，${MIN_EVERY} 分钟到 24 小时之间`);
  return min;
}

const AGENTS: Record<QuotaAgent, string> = { claude: 'Claude', codex: 'Codex', agy: 'AGY' };
const condOf = (a: ProjectAlarmRow): AlarmCond | null => {
  const c = a.cond ? JSON.parse(a.cond) : null;
  return c?.kind === 'error' ? { every: 0, self: false, ...c } : c;
};

function parseCond(v: unknown, members: ProjectMemberRow[]): AlarmCond | null {
  const c = v as Partial<Record<string, unknown>> | null | undefined;
  if (!c) return null;
  if (c.kind === 'error') {
    const memberId = Number(c.memberId) || 0;
    if (memberId && !members.some((m) => m.id === memberId)) throw new HttpError(400, '这个成员不在团队里了');
    return { kind: 'error', memberId, every: c.every === undefined ? 30 : parseEvery(c.every), self: c.self === true };
  }
  if (c.kind === 'watch') {
    const k = watchKind(c.what);
    if (!k) throw new HttpError(400, `没有「${c.what ?? ''}」这种条件，可以用 ${WATCHES.map((w) => `${w.what}（${w.label}）`).join('、')}`);
    const value = !k.ask ? 0 : c.value === undefined || c.value === '' ? k.def : Number(String(c.value).replace(/[^\d.]+$/, ''));
    if (k.ask && !(Number.isInteger(value) && value >= k.min && value <= k.max)) throw new HttpError(400, `${k.label}：写 ${k.min} 到 ${k.max} 的整数，单位是${k.unit}`);
    const memberId = k.member ? Number(c.memberId) || 0 : 0;
    if (memberId && !members.some((m) => m.id === memberId)) throw new HttpError(400, '这个成员不在团队里了');
    return { kind: 'watch', what: k.what, value, memberId };
  }
  if (c.kind !== 'quota') throw new HttpError(400, '不支持的条件');
  const agent = String(c.agent ?? '').toLowerCase() as QuotaAgent;
  if (!AGENTS[agent]) throw new HttpError(400, '额度只能看 claude、codex、agy 的');
  const window = String(c.window ?? '') as QuotaWindow | '';
  if (!['', '5h', 'week'].includes(window)) throw new HttpError(400, '额度的周期写 5h 或 week，不写就是哪个先到算哪个');
  const pct = Number(String(c.pct ?? '').replace(/%$/, '') || NaN);
  if (!Number.isInteger(pct) || pct < 1 || pct > 100) throw new HttpError(400, '剩余百分比写 1 到 100 的整数');
  return { kind: 'quota', agent, window, op: c.op === 'above' ? 'above' : 'below', pct };
}

function condText(c: AlarmCond, members: ProjectMemberRow[]): string {
  if (c.kind === 'watch') return watchText(c.what, c.value, c.memberId ? `「${members.find((m) => m.id === c.memberId)?.role_title ?? '已离队的成员'}」` : '');
  if (c.kind === 'error') return `${c.memberId ? `「${members.find((m) => m.id === c.memberId)?.role_title ?? '已离队的成员'}」` : '有成员'}遇到 API 错误时${c.every ? `${everyText(c.every)}一次，直到恢复` : ''}`;
  return `${AGENTS[c.agent]} ${c.window === '5h' ? '5 小时' : c.window === 'week' ? '本周' : ''}额度${c.op === 'below' ? '剩余低于' : '恢复到'} ${c.pct}% 时`;
}

/** How often at most; empty or 0: no limit. */
function parseTimes(v: unknown): number {
  const n = Number(v || 0);
  if (!Number.isInteger(n) || n < 0 || n > 10_000) throw new HttpError(400, '次数写 1 到 10000 的整数，不写就是不限');
  return n;
}
/** Only those that go on by themselves are counted. */
const loops = (a: { days: string; every: number; cond: AlarmCond | null }) => !!(a.days || a.every || (a.cond?.kind === 'error' && a.cond.every));

const everyText = (min: number) => (min % 60 ? `每 ${min} 分钟` : `每 ${min / 60} 小时`);
/** When: 每天 07:00, 每 30 分钟, 07:00 */
const whenText = (a: ProjectAlarmRow) => (a.every_min ? everyText(a.every_min) : `${a.days ? `${daysText(a.days)} ` : ''}${a.time}`);
const repeats = (a: ProjectAlarmRow) => !!(a.days || a.every_min || a.cond);
const following = (a: ProjectAlarmRow, from: number) => (a.cond ? 0 : a.every_min ? from + a.every_min * MINUTE : nextTime(a.time, a.days, a.utc_offset, from));

export function daysText(days: string): string {
  if (!days) return '一次';
  if (days === '1234567') return '每天';
  if (days === '12345') return '工作日';
  if (days === '67') return '周末';
  return `每周${[...days].map((d) => '一二三四五六日'[Number(d) - 1]).join('、')}`;
}

// ---------- the clock of a project's machine ----------

const clocks = new Map<number, { offset: number; at: number }>();
/** null: the same as here, or it can't be asked */
async function offsetOf(proj: ProjectRow): Promise<number | null> {
  let got = clocks.get(proj.host_id);
  if (!got || Date.now() - got.at > 60 * MINUTE) {
    try {
      const m = /^([+-])(\d\d)(\d\d)/.exec((await getHost(proj.host_id)!.shText('date +%z', [])).trim());
      if (!m) throw new Error('no zone');
      got = { offset: (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])), at: Date.now() };
      clocks.set(proj.host_id, got);
    } catch {
      if (!got) return null;
    }
  }
  return got.offset === own(Date.now()) ? null : got.offset;
}

// ---------- set, change, take off ----------

const target = (members: ProjectMemberRow[], a: ProjectAlarmRow) => members.find((m) => m.id === a.member_id && m.session_id !== null) ?? leadOf(members);

/** of the conditions, by alarm: what was seen last, in words */
const seenNow = new Map<number, string>();

const selfOf = (a: ProjectAlarmRow) => {
  const c = condOf(a);
  return c?.kind === 'error' && c.self;
};

function info(a: ProjectAlarmRow, members: ProjectMemberRow[]): ProjectAlarm {
  return {
    id: a.id,
    memberId: a.member_id,
    to: selfOf(a) ? '出错的成员' : (target(members, a)?.role_title ?? ''),
    text: a.text,
    time: a.time,
    days: a.days,
    every: a.every_min,
    patrol: !!a.patrol,
    cond: condOf(a),
    waits: a.cond ? condText(condOf(a)!, members) : '',
    max: a.max_n,
    sent: a.sent_n,
    now: a.is_on ? (seenNow.get(a.id) ?? '') : '',
    nextAt: a.is_on ? a.next_at : 0,
    on: !!a.is_on,
    by: a.set_by,
    lastAt: a.last_at,
    lastErr: a.last_err,
  };
}
/** The next to go off first, then those that are off. */
const sorted = (rows: ProjectAlarmRow[]) => [...rows].sort((a, b) => b.is_on - a.is_on || (a.is_on ? Number(!!a.cond) - Number(!!b.cond) || a.next_at - b.next_at : b.last_at - a.last_at) || a.id - b.id);

async function board(proj: ProjectRow): Promise<ProjectAlarms> {
  const members = q.projectMembers.all(proj.id);
  return { offset: (await offsetOf(proj)) ?? own(Date.now()), alarms: sorted(q.projectAlarms.all(proj.id)).map((a) => info(a, members)), watches: WATCHES };
}
export const listProjectAlarms = async (user: UserRow, projectId: number) => board(projectFor(user, projectId));

const changed = (proj: ProjectRow) => {
  q.touchProject.run(Date.now(), proj.id);
  for (const m of q.projectMembers.all(proj.id)) if (m.session_id) getLive(m.session_id)?.alarmsChanged();
  hub.emit('list');
};
const textOf = (v: unknown, patrol: boolean) => {
  const s = String(v ?? '').trim();
  if (!s && !patrol) throw new HttpError(400, '写上到时间要做什么');
  if (s.length > 4000) throw new HttpError(400, '内容太长，最多 4000 字；长的写进文件，这里写文件路径');
  return s;
};

const setLately = new Map<number, number[]>();

function add(proj: ProjectRow, to: ProjectMemberRow, by: string, input: { when: string; days: string; every: number; patrol: boolean; text: string; cond: AlarmCond | null; times: number }, offset: number | null): ProjectAlarmRow {
  if (q.projectAlarms.all(proj.id).filter((a) => a.is_on).length >= MAX_ALARMS) throw new HttpError(400, `定时任务最多 ${MAX_ALARMS} 个，先删掉一些`);
  if (input.cond && (input.every || input.when || input.days)) throw new HttpError(400, '按条件触发的，不用再写时间');
  if (input.every && (input.when || input.days)) throw new HttpError(400, '每隔一段时间的，不用再写几点或星期几');
  if (input.times && !loops(input)) throw new HttpError(400, '只发一次的不用写次数');
  const { time, at } = input.cond ? { time: '', at: 0 } : input.every ? { time: '', at: Date.now() + input.every * MINUTE } : parseWhen(input.when, input.days, offset, Date.now());
  const id = Number(
    q.insertProjectAlarm.run({ project_id: proj.id, member_id: to.id, text: input.text, time, days: input.days, every_min: input.every, patrol: Number(input.patrol), cond: input.cond ? JSON.stringify(input.cond) : '', max_n: input.times, utc_offset: offset, next_at: at, set_by: by, created_at: Date.now() }).lastInsertRowid,
  );
  seenNow.delete(id); // numbers are used again
  changed(proj);
  if (input.cond) lookSoon();
  return q.projectAlarmById.get(id, proj.id)!;
}

export interface AlarmInput {
  when?: unknown;
  days?: unknown;
  every?: unknown;
  patrol?: unknown;
  cond?: unknown;
  times?: unknown;
  text?: unknown;
  memberId?: unknown;
  on?: unknown;
}

function memberIn(proj: ProjectRow, id: unknown): ProjectMemberRow {
  const members = q.projectMembers.all(proj.id);
  const m = id ? members.find((x) => x.id === Number(id)) : leadOf(members);
  if (!m) throw new HttpError(400, id ? '这个成员不在团队里了' : '团队里还没有成员');
  return m;
}

export async function addProjectAlarm(user: UserRow, projectId: number, input: AlarmInput): Promise<ProjectAlarms> {
  const proj = projectFor(user, projectId);
  const patrol = input.patrol === true;
  add(proj, memberIn(proj, input.memberId), '用户', { when: String(input.when ?? ''), days: parseDays(input.days), every: parseEvery(input.every), patrol, cond: parseCond(input.cond, q.projectMembers.all(proj.id)), times: parseTimes(input.times), text: textOf(input.text, patrol) }, await offsetOf(proj));
  return board(proj);
}

export async function updateProjectAlarm(user: UserRow, projectId: number, alarmId: number, input: AlarmInput): Promise<ProjectAlarms> {
  const proj = projectFor(user, projectId);
  const offset = await offsetOf(proj);
  const a = q.projectAlarmById.get(alarmId, proj.id);
  if (!a) throw new HttpError(404, '这条定时任务不在了');
  const next = { ...a };
  if (input.patrol !== undefined) next.patrol = Number(input.patrol === true);
  if (input.text !== undefined || input.patrol !== undefined) next.text = textOf(input.text ?? a.text, !!next.patrol);
  if (input.memberId !== undefined) next.member_id = memberIn(proj, input.memberId).id;
  const cond = input.cond ? JSON.stringify(parseCond(input.cond, q.projectMembers.all(proj.id))) : '';
  const every = cond ? 0 : input.every !== undefined ? parseEvery(input.every) : input.when !== undefined || input.days !== undefined ? 0 : a.every_min;
  if (cond) {
    // the same as it was: it does not go off again for what it said already
    if (cond !== a.cond || !a.is_on) Object.assign(next, { time: '', days: '', every_min: 0, next_at: 0, cond, cond_state: '', is_on: 1, last_err: '' });
  } else if (every) {
    // the same as it was: it keeps its pace
    if (every !== a.every_min || !a.is_on) Object.assign(next, { time: '', days: '', cond: '', every_min: every, next_at: Date.now() + every * MINUTE, is_on: 1, last_err: '' });
  } else if (input.when !== undefined || input.days !== undefined || a.every_min) {
    next.days = input.days !== undefined ? parseDays(input.days) : a.days;
    const w = parseWhen(input.when !== undefined ? String(input.when) : a.time, next.days, offset, Date.now());
    Object.assign(next, { time: w.time, cond: '', every_min: 0, next_at: w.at, utc_offset: offset, is_on: 1, last_err: '' });
  }
  if (input.times !== undefined) next.max_n = loops({ days: next.days, every: next.every_min, cond: condOf(next) }) ? parseTimes(input.times) : 0;
  // set up anew: counted from the start
  if (next.is_on && !a.is_on) next.sent_n = 0;
  if (input.on !== undefined) switchTo(next, !!input.on);
  q.updateProjectAlarm.run(next);
  if (next.cond !== a.cond) seenNow.delete(a.id);
  changed(proj);
  if (next.cond) lookSoon();
  return board(proj);
}

/** On again: from now on, not what it would have been meanwhile. */
function switchTo(a: ProjectAlarmRow, on: boolean) {
  if (on && !a.is_on) {
    a.cond_state = '';
    a.sent_n = 0;
  }
  a.is_on = on ? 1 : 0;
  if (on && (repeats(a) || a.next_at <= Date.now())) a.next_at = following(a, Date.now());
}

export async function removeProjectAlarm(user: UserRow, projectId: number, alarmId: number): Promise<ProjectAlarms> {
  const proj = projectFor(user, projectId);
  if (!q.deleteProjectAlarm.run(alarmId, proj.id).changes) throw new HttpError(404, '这条定时任务不在了');
  changed(proj);
  return board(proj);
}

const usedUp = (a: ProjectAlarmRow) => a.max_n > 0 && a.sent_n >= a.max_n;
const line = (a: ProjectAlarmRow, members: ProjectMemberRow[]) =>
  `#${a.id}\t${a.cond ? condText(condOf(a)!, members) : repeats(a) ? whenText(a) : dayAndClock(a.next_at || a.last_at, a.utc_offset)}\t给 ${selfOf(a) ? '出错的成员' : (target(members, a)?.role_title ?? '-')}\t${a.is_on ? (a.cond ? seenNow.get(a.id) || '等条件发生' : repeats(a) ? `下次 ${dayAndClock(a.next_at, a.utc_offset)}` : '只发一次') : usedUp(a) ? `已发完 ${a.max_n} 次` : a.last_err || (repeats(a) || !a.last_at ? '已停用' : '已发过')}\t${a.patrol ? `巡查进度${a.text ? '：' : ''}` : ''}${a.text.replace(/\s+/g, ' ').slice(0, 120)}`;

/** `tw alarm` */
export async function agentAlarm(sender: SessionRow, action: string, b: Record<string, unknown> = {}): Promise<{ text: string }> {
  const { proj, me } = requireSenderProject(sender);
  const members = q.projectMembers.all(proj.id);
  const manages = leadOf(members)?.id === me.id || !!me.can_staff;
  const offset = await offsetOf(proj);
  if (action === 'list') {
    const rows = sorted(q.projectAlarms.all(proj.id));
    const now = `这台机器现在是 ${dayAndClock(Date.now(), offset)}`;
    return { text: rows.length ? [...rows.map((a) => line(a, members)), now].join('\n') : `还没有定时任务。用 tw alarm add 07:00 "到时间要做什么" 定一个，加 --daily 每天发，--every 30m 每隔一段时间发；也可以按条件触发，见 tw help。${now}` };
  }
  if (action === 'add') {
    const ref = String(b.to ?? '').trim();
    const to = ref ? resolveMemberRef(members, ref) : me;
    if (!to) throw new HttpError(404, `没有叫「${ref}」的成员，用 tw team 看有谁`);
    if (to.id !== me.id && !manages) throw new HttpError(403, `你只能给自己定；给别人定，请告诉主联系人「${leadOf(members)?.role_title}」`);
    const patrol = !!b.patrol && b.patrol !== '0';
    const text = textOf(b.text || (b.onError ? '继续' : ''), patrol);
    const days = parseDays(b.days);
    const every = b.onError ? 0 : parseEvery(b.every);
    let cond: AlarmCond | null = null;
    if ([b.onError, b.quota, b.what].filter(Boolean).length > 1) throw new HttpError(400, '--on-error、--quota、--when 一次只能用一个');
    if (b.onError) {
      const who = String(b.onError);
      const m = /^(any|all|任何|所有)$/i.test(who) ? null : resolveMemberRef(members, who);
      if (m?.id !== me.id && !manages) throw new HttpError(403, `你只能给自己定；给别人定，请告诉主联系人「${leadOf(members)?.role_title}」`);
      cond = { kind: 'error', memberId: m?.id ?? 0, every: b.every ? parseEvery(b.every) : 30, self: !ref };
    } else if (b.quota) {
      if (!b.below === !b.above) throw new HttpError(400, '写上 --below 或 --above 其中一个，如 --quota claude --below 20');
      cond = parseCond({ kind: 'quota', agent: b.quota, window: b.window, op: b.above ? 'above' : 'below', pct: b.above || b.below }, members);
    }
    if (b.what) cond = parseCond({ kind: 'watch', what: b.what, value: b.value, memberId: b.who && !/^(any|all)$/i.test(String(b.who)) ? resolveMemberRef(members, String(b.who))?.id : 0 }, members);
    const recent = (setLately.get(proj.id) ?? []).filter((t) => t > Date.now() - DAY);
    if (recent.length >= SETS_A_DAY) throw new HttpError(429, `这个项目一天内已经定了 ${SETS_A_DAY} 次，明天再定；要反复做的事用一个 --daily 或 --every 的`);
    const a = add(proj, to, me.role_title, { when: String(b.when ?? ''), days, every, patrol, cond, times: parseTimes(b.times), text }, offset);
    setLately.set(proj.id, [...recent, Date.now()]);
    if (cond) return { text: `已定 #${a.id}：${condText(cond, members)}，发给${cond.kind === 'error' && cond.self ? '出错的成员自己' : `「${to.role_title}」`}${a.max_n ? `，最多 ${a.max_n} 次` : ''}${patrol ? '，巡查进度' : ''}` };
    return { text: `已定 #${a.id}：${repeats(a) ? `${whenText(a)}，下次 ` : ''}${dayAndClock(a.next_at, a.utc_offset)}（这台机器的时间）发给「${to.role_title}」${a.max_n ? `，共 ${a.max_n} 次` : ''}${patrol ? '，巡查进度' : ''}` };
  }
  if (['del', 'on', 'off'].includes(action)) {
    const id = Number(String(b.id ?? '').replace(/^#/, ''));
    const a = q.projectAlarmById.get(id, proj.id);
    if (!a) throw new HttpError(404, `没有定时任务 #${b.id ?? ''}，用 tw alarm 查看`);
    if (!manages && a.member_id !== me.id) throw new HttpError(403, '你只能改自己的');
    if (action === 'del') q.deleteProjectAlarm.run(a.id, proj.id);
    else {
      switchTo(a, action === 'on');
      q.updateProjectAlarm.run(a);
    }
    changed(proj);
    return { text: action === 'del' ? `已删掉 #${a.id}` : action === 'on' ? `#${a.id} 已启用${a.cond ? '' : `，下次 ${dayAndClock(a.next_at, a.utc_offset)}`}` : `#${a.id} 已停用` };
  }
  throw new HttpError(400, '不支持的 alarm 操作，请使用 list / add / del / on / off');
}

// ---------- going off ----------

const NO_TASKS = '没有任务在进行，没有发';

/**
 * Sends what is due. One that comes every so often, or a patrol, waits until its member is idle:
 * otherwise they pile up behind long work.
 */
export function runAlarms(now = Date.now(), statusOf = memberStatus): number {
  let rang = 0;
  q.dropOldAlarms.run(now - KEPT);
  for (const a of q.dueAlarms.all(now)) {
    const proj = q.projectById.get(a.project_id);
    if (!proj || proj.status !== 'active') continue; // when it goes on again, if that isn't too late
    const late = a.every_min ? 0 : now - a.next_at;
    const members = q.projectMembers.all(proj.id);
    const to = target(members, a);
    const sess = to?.session_id ? q.sessionById.get(to.session_id) : undefined;
    const note = a.patrol && to ? patrolNote(proj, to, members) : '';
    // one that has ended won't get idle: said once, instead of waiting for it
    const ended = (a.every_min || a.patrol) && sess && statusOf(sess.id) === 'dead';
    if (!ended && (a.every_min || a.patrol) && sess && note !== null && late <= TOO_LATE && statusOf(sess.id) !== 'idle') continue;
    // noted before it is sent: whatever happens, it does not go off twice
    const before = a.last_err;
    a.last_err = '';
    a.next_at = repeats(a) ? following(a, now) : 0;
    if (!a.next_at) a.is_on = 0;
    if (late > TOO_LATE) a.last_err = '错过了';
    else if (!to || !sess) a.last_err = '没有人可以收';
    else if (note === null) a.last_err = NO_TASKS;
    else if (ended) a.last_err = `「${to.role_title}」已退出，没有发`;
    a.last_at = now;
    q.updateProjectAlarm.run(a);
    if (!a.last_err) {
      const left = to!.id !== a.member_id;
      const why = a.patrol ? '当时你在忙，或项目暂停、服务没开' : '当时项目暂停或服务没开';
      const text = [
        `【定时任务】${whenText(a)}${a.every_min ? '一次' : ' 到了'}${late > 5 * MINUTE ? `（晚了 ${Math.round(late / MINUTE)} 分钟，${why}）` : ''}，${a.patrol ? '巡查进度' : '请现在做'}：`,
        ...(a.text ? [a.text] : []),
        ...(note ? [note] : []),
        ...(left ? ['', '（原来要发给的成员已离队，所以发给你，由你做或安排别人）'] : []),
        ...(a.max_n ? ['', `（第 ${a.sent_n + 1} 次，共 ${a.max_n} 次）`] : []),
        ...(repeats(a) && a.sent_n + 1 !== a.max_n ? ['', `不再需要就 \`~/.local/bin/tw alarm del ${a.id}\`。`] : []),
      ].join('\n');
      try {
        void dispatch(sendMail({ ownerId: proj.owner_id, row: null, label: `项目定时「${proj.name}」` }, sess!.name, text));
        rang++;
        a.sent_n++;
        if (usedUp(a)) Object.assign(a, { is_on: 0, next_at: 0 });
        q.updateProjectAlarm.run(a);
      } catch (e: any) {
        a.last_err = `没送到：${String(e?.message || e).slice(0, 120)}`;
        q.updateProjectAlarm.run(a);
      }
    }
    // the same trouble every half hour is said once
    if (a.last_err && a.last_err !== NO_TASKS && a.last_err !== before && sess)
      push({ sessionId: sess.id, projectId: proj.id, kind: 'waiting', title: `项目「${proj.name}」的定时任务没有送到`, text: `${whenText(a)} ${a.patrol ? '巡查进度 ' : ''}${a.text.slice(0, 80)}：${a.last_err}` });
    changed(proj);
  }
  return rang;
}

// ---------- when something happens ----------

/** What the conditions look at; the tests bring their own. */
const real = {
  statusOf: memberStatus,
  errorOf: (sessionId: number) => getLive(sessionId)?.apiError ?? '',
  quota: (agent: QuotaAgent, sessionIds: number[]): Promise<QuotaLeft[]> => quotaLeft(agent, sessionIds),
  stats: (hostId: number): Promise<HostStats> => {
    const host = getHost(hostId);
    return host ? hostStats(host, hostId) : Promise.reject(new Error('机器不在了'));
  },
};

/** Of a member at an API error: how many were sent, and when the next is. */
type Trouble = Record<string, { n: number; at: number }>;

const mailLabel = (proj: ProjectRow) => `项目定时「${proj.name}」`;
/** Why it could not be sent, or ''. */
function tell(proj: ProjectRow, sess: SessionRow | undefined, text: string): string {
  if (!sess) return '没有人可以收';
  try {
    void dispatch(sendMail({ ownerId: proj.owner_id, row: null, label: mailLabel(proj) }, sess.name, text));
    return '';
  } catch (e: any) {
    return `没送到：${String(e?.message || e).slice(0, 120)}`;
  }
}
const sessionOf = (m: ProjectMemberRow | null | undefined) => (m?.session_id ? q.sessionById.get(m.session_id) : undefined);
const offText = (a: ProjectAlarmRow) => ['', `不再需要就 \`~/.local/bin/tw alarm del ${a.id}\`。`];
const LEFT = ['', '（原来要发给的成员已离队，所以发给你，由你做或安排别人）'];
const noticeOf = (proj: ProjectRow, sessionId: number, what: string, text: string) =>
  push({ sessionId, projectId: proj.id, kind: 'waiting', title: `项目「${proj.name}」：${what}`.slice(0, 160), text: text.slice(0, 160) });

/** A plan got low or is back, or one of the ready-made conditions came true: to the member, and a notice for the person, as the member may not get to it. */
function began(a: ProjectAlarmRow, proj: ProjectRow, members: ProjectMemberRow[], what: string) {
  const to = target(members, a);
  const sess = sessionOf(to);
  const note = a.patrol && to ? patrolNote(proj, to, members, true) : ''; // it happens once: "blocked" with nothing else going on too
  a.last_at = Date.now();
  a.last_err =
    note === null
      ? NO_TASKS
      : tell(proj, sess, [`【条件触发】${what}。${a.patrol ? '巡查进度' : '请现在做'}：`, ...(a.text ? [a.text] : []), ...(note ? [note] : []), ...(to && to.id !== a.member_id ? LEFT : []), ...offText(a)].join('\n'));
  q.updateProjectAlarm.run(a);
  if (sess) noticeOf(proj, sess.id, what, a.last_err || `已发给「${to!.role_title}」：${a.text || '巡查进度'}`);
  changed(proj);
}

const toItself = (a: ProjectAlarmRow, c: AlarmCond, m: ProjectMemberRow, members: ProjectMemberRow[]) => c.kind === 'error' && (c.self || target(members, a)?.id === m.id);
/** Which one tells a member that stopped to go on: just one of them, so that it isn't told twice. One that names it before one for all, one to whoever stopped before one to the lead, else the older. */
function tellsIt(proj: ProjectRow, m: ProjectMemberRow, members: ProjectMemberRow[]): number {
  const all = q.projectAlarms.all(proj.id).flatMap((a) => {
    const c = a.is_on ? condOf(a) : null;
    return c?.kind === 'error' && (!c.memberId || c.memberId === m.id) && toItself(a, c, m, members) ? [{ id: a.id, rank: Number(!c.memberId) * 2 + Number(!c.self) }] : [];
  });
  return all.sort((x, y) => x.rank - y.rank || x.id - y.id)[0]?.id ?? 0;
}

/** Members at an API error: the message goes out every so often until each has recovered. How many were sent. */
function lookAtErrors(a: ProjectAlarmRow, c: Extract<AlarmCond, { kind: 'error' }>, proj: ProjectRow, members: ProjectMemberRow[], now: number, look: typeof real): number {
  const was: Trouble = a.cond_state.startsWith('{') ? JSON.parse(a.cond_state) : {};
  const is: Trouble = {};
  const lines: string[] = [];
  let n = 0;
  for (const m of members) {
    if (!m.session_id || (c.memberId && c.memberId !== m.id)) continue;
    if (toItself(a, c, m, members) && tellsIt(proj, m, members) !== a.id) continue;
    const error = look.errorOf(m.session_id);
    const had = was[m.id];
    // over only once it has finished something: while it tries again it's still the same trouble
    if (!error && !(had && !['idle', 'dead'].includes(look.statusOf(m.session_id)))) continue;
    const t = (is[m.id] = had ? { ...had } : { n: 0, at: now + c.every * MINUTE });
    const to = c.self ? m : target(members, a);
    const sess = sessionOf(to);
    if (!had) noticeOf(proj, m.session_id, `「${m.role_title}」遇到 API 错误`, `${error.slice(0, 90)}。${c.every ? `${everyText(c.every)}发一次「${a.text.slice(0, 40)}」，直到恢复` : `已发给「${to?.role_title ?? ''}」`}`);
    lines.push(`${m.role_title}正出错${t.n ? `，已发 ${t.n}${a.max_n ? `/${a.max_n}` : ''} 次` : ''}`);
    if (!error || now < t.at || (!c.every && t.n) || (a.max_n && t.n > a.max_n)) continue;
    if (a.max_n && t.n === a.max_n) {
      t.n++;
      noticeOf(proj, m.session_id, `「${m.role_title}」还没恢复`, `已经发了 ${a.max_n} 次，先停了。它恢复以后再出错会重新开始`);
      continue;
    }
    // the last one still waits to be delivered: not another behind it
    if (sess && q.mailWaiting.get(sess.id, mailLabel(proj))) continue;
    const text = to?.id === m.id ? a.text : [`【条件触发】「${m.role_title}」遇到 API 错误（${error.slice(0, 120)}）${c.every ? `，还没恢复，第 ${t.n + 1} 次提醒` : ''}：`, a.text, ...(!c.self && to && to.id !== a.member_id ? LEFT : []), ...offText(a)].join('\n');
    a.last_err = tell(proj, sess, text);
    a.last_at = now;
    q.updateProjectAlarm.run(a);
    t.n++;
    t.at = now + c.every * MINUTE;
    n++;
    lines[lines.length - 1] = `${m.role_title}正出错，已发 ${t.n}${a.max_n ? `/${a.max_n}` : ''} 次`;
  }
  const state = Object.keys(is).length ? JSON.stringify(is) : '{}';
  if (state !== a.cond_state) q.setCondState.run(state, a.id);
  const seen = lines.join('；');
  if ((seenNow.get(a.id) ?? '') !== seen) {
    seenNow.set(a.id, seen);
    changed(proj);
  }
  return n;
}

/** One of watch.ts: what came true and lasted. How many were sent. */
function lookAtWatch(a: ProjectAlarmRow, c: Extract<AlarmCond, { kind: 'watch' }>, proj: ProjectRow, r: Reading, now: number): number {
  type Seen = Record<string, { since: number; sent?: boolean; gone?: number }>;
  const first = !a.cond_state;
  const was: Seen = first ? {} : JSON.parse(a.cond_state);
  const is: Seen = {};
  const fresh: string[] = [];
  for (const h of r.hits) {
    const t = (is[h.key] = { since: was[h.key]?.since ?? now, sent: was[h.key]?.sent });
    // all done from the start: that is not news
    if (first && c.what === 'alldone') t.sent = true;
    if (t.sent || now - t.since < holdOf(c.what, c.value)) continue;
    t.sent = true;
    fresh.push(h.what);
  }
  for (const [k, t] of Object.entries(was)) {
    if (is[k] || !t.sent) continue;
    const gone = t.gone ?? now;
    if (now - gone < restOf(c.what)) is[k] = { ...t, gone };
  }
  const state = JSON.stringify(is);
  if (state !== a.cond_state) q.setCondState.run((a.cond_state = state), a.id);
  if (fresh.length) began(a, proj, q.projectMembers.all(proj.id), fresh.slice(0, 5).join('；') + (fresh.length > 5 ? `，等 ${fresh.length} 项` : ''));
  return fresh.length ? 1 : 0;
}

/** For the form: how it is on the project's machine now, and what can't be read there. */
export async function alarmReadings(user: UserRow, projectId: number): Promise<Record<string, { now: string; ok: boolean }>> {
  const proj = projectFor(user, projectId);
  const st = await real.stats(proj.host_id);
  return Object.fromEntries(
    WATCHES.filter((w) => w.group === 'host').map((w) => {
      try {
        return [w.what, { now: readHost(w.what, w.def, st, proj.cwd).now, ok: true }];
      } catch (e: any) {
        return [w.what, { now: e.message, ok: false }];
      }
    }),
  );
}

/** `read`: also what is left of the plans, which takes a while. How many were sent. */
export async function runConditions(read: boolean, look: typeof real = real, now = Date.now()): Promise<number> {
  let n = 0;
  for (const { id, project_id } of q.condAlarms.all()) {
    const proj = q.projectById.get(project_id);
    let a = q.projectAlarmById.get(id, project_id);
    const c = a && condOf(a);
    if (!proj || proj.status !== 'active' || !a?.is_on || !c) continue;
    let members = q.projectMembers.all(proj.id);
    if (c.kind === 'error') {
      n += lookAtErrors(a, c, proj, members, now, look);
      continue;
    }
    if (c.kind === 'watch') {
      const onHost = watchKind(c.what)?.group === 'host';
      if (onHost && !read) continue;
      let r: Reading | null = null;
      let seen = '';
      try {
        const who = members.filter((m) => !c.memberId || m.id === c.memberId);
        r = onHost ? readHost(c.what, c.value, await look.stats(proj.host_id), proj.cwd) : readTeam(c.what, c.value, who, q.projectTasks.all(proj.id), look.statusOf, (sid) => !!look.errorOf(sid));
        seen = r.now;
      } catch (e: any) {
        seen = String(e?.message || e).slice(0, 60);
      }
      const cond = a.cond;
      a = q.projectAlarmById.get(id, project_id);
      if (!a?.is_on || a.cond !== cond) continue;
      if ((seenNow.get(a.id) ?? '') !== seen) seenNow.set(a.id, seen); // (goes up and down all the time: shown with the next look at the page)
      if (r) n += lookAtWatch(a, c, proj, r, now);
      continue;
    }
    if (!read) continue;
    let low: QuotaLeft | undefined;
    let why = '';
    try {
      const on = members.filter((m) => m.session_id && m.agent === c.agent).map((m) => m.session_id!);
      if (!on.length) throw new Error(`团队里没有用 ${AGENTS[c.agent]} 的成员`);
      const all = (await look.quota(c.agent, on)).filter((l) => !c.window || l.window === c.window);
      low = all.sort((x, y) => x.left - y.left)[0];
      if (!low) why = '没有这个周期的额度';
    } catch (e: any) {
      why = String(e?.message || e).replace(/（.*/, '').slice(0, 60); // (the member board has it in full)
    }
    // it may have been changed meanwhile
    const cond = a.cond;
    a = q.projectAlarmById.get(id, project_id);
    if (!a?.is_on || a.cond !== cond) continue;
    const seen = low ? `现在剩 ${low.left}%` : why;
    if (seenNow.get(a.id) !== seen) {
      seenNow.set(a.id, seen);
      changed(proj);
    }
    if (!low) continue; // not known: as it was
    const met = c.op === 'below' ? low.left < c.pct : low.left >= c.pct;
    // coming back means it was gone before: one that is full at the start waits for that
    const before = a.cond_state ? a.cond_state === '1' : c.op === 'above';
    if (String(Number(met)) !== a.cond_state) q.setCondState.run((a.cond_state = String(Number(met))), a.id);
    if (!met || before) continue;
    members = q.projectMembers.all(proj.id);
    const reset = c.op === 'below' && low.resetsAt ? Date.parse(low.resetsAt) : 0;
    began(a, proj, members, `${AGENTS[c.agent]} 的额度（${low.label}）${c.op === 'below' ? `只剩 ${low.left}%` : `恢复到 ${low.left}%`}${reset ? `，${dayAndClock(reset, a.utc_offset)} 重置` : ''}`);
    n++;
  }
  return n;
}

let looking = false;
let readAt = 0;
/** One that was just set is looked at with the next round. */
const lookSoon = () => void (readAt = 0);
async function lookRound() {
  if (looking) return;
  looking = true;
  const read = Date.now() - readAt >= MINUTE; // the figures themselves are kept for a while (quota.ts)
  if (read) readAt = Date.now();
  try {
    await runConditions(read);
  } catch (e: any) {
    console.error('project alarms:', e?.message || e);
  } finally {
    looking = false;
  }
}

let timer: NodeJS.Timeout | null = null;
export function startAlarms() {
  timer ??= setInterval(() => {
    void lookRound();
    try {
      runAlarms();
    } catch (e: any) {
      console.error('project alarms:', e?.message || e);
    }
  }, 5_000).unref();
}
