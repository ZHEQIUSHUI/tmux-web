import { q, type ProjectAlarmRow, type ProjectMemberRow, type ProjectRow, type SessionRow, type UserRow } from './db.js';
import { getHost } from './host.js';
import { HttpError } from './http.js';
import { dispatch, send as sendMail } from './mail.js';
import { push } from './notify.js';
import { leadOf, memberStatus, patrolNote, projectFor, requireSenderProject, resolveMemberRef } from './projects.js';
import { hub } from './sessions.js';

// The timed tasks of a project: at a time of day, or every so often, a member gets a message with
// something to do. A patrol is one that brings the state of the team and its open tasks. Set by the
// members with `tw alarm` or in the page. The time is the one of the clock on the project's machine.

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
  /** with the state of the team and its open tasks; not sent while there are none */
  patrol: boolean;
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

const everyText = (min: number) => (min % 60 ? `每 ${min} 分钟` : `每 ${min / 60} 小时`);
/** When: 每天 07:00, 每 30 分钟, 07:00 */
const whenText = (a: ProjectAlarmRow) => (a.every_min ? everyText(a.every_min) : `${a.days ? `${daysText(a.days)} ` : ''}${a.time}`);
const repeats = (a: ProjectAlarmRow) => !!(a.days || a.every_min);
const following = (a: ProjectAlarmRow, from: number) => (a.every_min ? from + a.every_min * MINUTE : nextTime(a.time, a.days, a.utc_offset, from));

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

function info(a: ProjectAlarmRow, members: ProjectMemberRow[]): ProjectAlarm {
  return {
    id: a.id,
    memberId: a.member_id,
    to: target(members, a)?.role_title ?? '',
    text: a.text,
    time: a.time,
    days: a.days,
    every: a.every_min,
    patrol: !!a.patrol,
    nextAt: a.is_on ? a.next_at : 0,
    on: !!a.is_on,
    by: a.set_by,
    lastAt: a.last_at,
    lastErr: a.last_err,
  };
}
/** The next to go off first, then those that are off. */
const sorted = (rows: ProjectAlarmRow[]) => [...rows].sort((a, b) => b.is_on - a.is_on || (a.is_on ? a.next_at - b.next_at : b.last_at - a.last_at) || a.id - b.id);

async function board(proj: ProjectRow): Promise<ProjectAlarms> {
  const members = q.projectMembers.all(proj.id);
  return { offset: (await offsetOf(proj)) ?? own(Date.now()), alarms: sorted(q.projectAlarms.all(proj.id)).map((a) => info(a, members)) };
}
export const listProjectAlarms = async (user: UserRow, projectId: number) => board(projectFor(user, projectId));

const changed = (proj: ProjectRow) => {
  q.touchProject.run(Date.now(), proj.id);
  hub.emit('list');
};
const textOf = (v: unknown, patrol: boolean) => {
  const s = String(v ?? '').trim();
  if (!s && !patrol) throw new HttpError(400, '写上到时间要做什么');
  if (s.length > 4000) throw new HttpError(400, '内容太长，最多 4000 字；长的写进文件，这里写文件路径');
  return s;
};

const setLately = new Map<number, number[]>();

function add(proj: ProjectRow, to: ProjectMemberRow, by: string, input: { when: string; days: string; every: number; patrol: boolean; text: string }, offset: number | null): ProjectAlarmRow {
  if (q.projectAlarms.all(proj.id).filter((a) => a.is_on).length >= MAX_ALARMS) throw new HttpError(400, `定时任务最多 ${MAX_ALARMS} 个，先删掉一些`);
  if (input.every && (input.when || input.days)) throw new HttpError(400, '每隔一段时间的，不用再写几点或星期几');
  const { time, at } = input.every ? { time: '', at: Date.now() + input.every * MINUTE } : parseWhen(input.when, input.days, offset, Date.now());
  const id = Number(
    q.insertProjectAlarm.run({ project_id: proj.id, member_id: to.id, text: input.text, time, days: input.days, every_min: input.every, patrol: Number(input.patrol), utc_offset: offset, next_at: at, set_by: by, created_at: Date.now() }).lastInsertRowid,
  );
  changed(proj);
  return q.projectAlarmById.get(id, proj.id)!;
}

export interface AlarmInput {
  when?: unknown;
  days?: unknown;
  every?: unknown;
  patrol?: unknown;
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
  add(proj, memberIn(proj, input.memberId), '用户', { when: String(input.when ?? ''), days: parseDays(input.days), every: parseEvery(input.every), patrol, text: textOf(input.text, patrol) }, await offsetOf(proj));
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
  const every = input.every !== undefined ? parseEvery(input.every) : input.when !== undefined || input.days !== undefined ? 0 : a.every_min;
  if (every) {
    // the same as it was: it keeps its pace
    if (every !== a.every_min || !a.is_on) Object.assign(next, { time: '', days: '', every_min: every, next_at: Date.now() + every * MINUTE, is_on: 1, last_err: '' });
  } else if (input.when !== undefined || input.days !== undefined || a.every_min) {
    next.days = input.days !== undefined ? parseDays(input.days) : a.days;
    const w = parseWhen(input.when !== undefined ? String(input.when) : a.time, next.days, offset, Date.now());
    Object.assign(next, { time: w.time, every_min: 0, next_at: w.at, utc_offset: offset, is_on: 1, last_err: '' });
  }
  if (input.on !== undefined) switchTo(next, !!input.on);
  q.updateProjectAlarm.run(next);
  changed(proj);
  return board(proj);
}

/** On again: from now on, not what it would have been meanwhile. */
function switchTo(a: ProjectAlarmRow, on: boolean) {
  a.is_on = on ? 1 : 0;
  if (on && (repeats(a) || a.next_at <= Date.now())) a.next_at = following(a, Date.now());
}

export async function removeProjectAlarm(user: UserRow, projectId: number, alarmId: number): Promise<ProjectAlarms> {
  const proj = projectFor(user, projectId);
  if (!q.deleteProjectAlarm.run(alarmId, proj.id).changes) throw new HttpError(404, '这条定时任务不在了');
  changed(proj);
  return board(proj);
}

const line = (a: ProjectAlarmRow, members: ProjectMemberRow[]) =>
  `#${a.id}\t${repeats(a) ? whenText(a) : dayAndClock(a.next_at || a.last_at, a.utc_offset)}\t给 ${target(members, a)?.role_title ?? '-'}\t${a.is_on ? (repeats(a) ? `下次 ${dayAndClock(a.next_at, a.utc_offset)}` : '只发一次') : a.last_err || (repeats(a) || !a.last_at ? '已停用' : '已发过')}\t${a.patrol ? `巡查进度${a.text ? '：' : ''}` : ''}${a.text.replace(/\s+/g, ' ').slice(0, 120)}`;

/** `tw alarm` */
export async function agentAlarm(sender: SessionRow, action: string, b: Record<string, unknown> = {}): Promise<{ text: string }> {
  const { proj, me } = requireSenderProject(sender);
  const members = q.projectMembers.all(proj.id);
  const manages = leadOf(members)?.id === me.id || !!me.can_staff;
  const offset = await offsetOf(proj);
  if (action === 'list') {
    const rows = sorted(q.projectAlarms.all(proj.id));
    const now = `这台机器现在是 ${dayAndClock(Date.now(), offset)}`;
    return { text: rows.length ? [...rows.map((a) => line(a, members)), now].join('\n') : `还没有定时任务。用 tw alarm add 07:00 "到时间要做什么" 定一个，加 --daily 每天发，--every 30m 每隔一段时间发。${now}` };
  }
  if (action === 'add') {
    const ref = String(b.to ?? '').trim();
    const to = ref ? resolveMemberRef(members, ref) : me;
    if (!to) throw new HttpError(404, `没有叫「${ref}」的成员，用 tw team 看有谁`);
    if (to.id !== me.id && !manages) throw new HttpError(403, `你只能给自己定；给别人定，请告诉主联系人「${leadOf(members)?.role_title}」`);
    const patrol = !!b.patrol && b.patrol !== '0';
    const text = textOf(b.text, patrol);
    const days = parseDays(b.days);
    const every = parseEvery(b.every);
    const recent = (setLately.get(proj.id) ?? []).filter((t) => t > Date.now() - DAY);
    if (recent.length >= SETS_A_DAY) throw new HttpError(429, `这个项目一天内已经定了 ${SETS_A_DAY} 次，明天再定；要反复做的事用一个 --daily 或 --every 的`);
    const a = add(proj, to, me.role_title, { when: String(b.when ?? ''), days, every, patrol, text }, offset);
    setLately.set(proj.id, [...recent, Date.now()]);
    return { text: `已定 #${a.id}：${repeats(a) ? `${whenText(a)}，下次 ` : ''}${dayAndClock(a.next_at, a.utc_offset)}（这台机器的时间）发给「${to.role_title}」${patrol ? '，巡查进度' : ''}` };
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
    return { text: action === 'del' ? `已删掉 #${a.id}` : action === 'on' ? `#${a.id} 已启用，下次 ${dayAndClock(a.next_at, a.utc_offset)}` : `#${a.id} 已停用` };
  }
  throw new HttpError(400, '不支持的 alarm 操作，请使用 list / add / del / on / off');
}

// ---------- going off ----------

const NO_TASKS = '没有未完成的任务，没有发';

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
    if ((a.every_min || a.patrol) && sess && note !== null && late <= TOO_LATE && statusOf(sess.id) !== 'idle') continue;
    // noted before it is sent: whatever happens, it does not go off twice
    const before = a.last_err;
    a.last_err = '';
    a.next_at = repeats(a) ? following(a, now) : 0;
    if (!a.next_at) a.is_on = 0;
    if (late > TOO_LATE) a.last_err = '错过了';
    else if (!to || !sess) a.last_err = '没有人可以收';
    else if (note === null) a.last_err = NO_TASKS;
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
        ...(repeats(a) ? ['', `不再需要就 \`~/.local/bin/tw alarm del ${a.id}\`。`] : []),
      ].join('\n');
      try {
        void dispatch(sendMail({ ownerId: proj.owner_id, row: null, label: `项目定时「${proj.name}」` }, sess!.name, text));
        rang++;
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

let timer: NodeJS.Timeout | null = null;
export function startAlarms() {
  timer ??= setInterval(() => {
    try {
      runAlarms();
    } catch (e: any) {
      console.error('project alarms:', e?.message || e);
    }
  }, 5_000).unref();
}
