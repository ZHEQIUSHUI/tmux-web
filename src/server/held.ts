import { q, type ProjectMemberRow, type ProjectRow } from './db.js';
import { dispatch, HOLD_SAY, holdOf, send as sendMail, type Hold } from './mail.js';
import { push } from './notify.js';
import { getLive, hub, type LiveSession } from './sessions.js';

/**
 * Messages that don't get in, for another reason than that the agent is at work: the lead of the project hears of
 * it, once, about all its members together, and the person where it takes the person. Not here: agents that have
 * ended (exits.ts), a project the person has paused, and two that have to wait for the person's word (mail.ts says).
 */
const AFTER_MS = 3 * 60_000;
/** nearly due: said together with one that is */
const NEARLY_MS = 60_000;
const EVERY_MS = 15_000;

type Stuck = Exclude<Hold, 'soon' | 'paused' | 'rounds' | 'dead'>;
const FOR_PERSON = new Set<Stuck>(['menu', 'survey', 'draft', 'covered']);

/** since when each has been blocked, as far as was seen */
const since = new Map<number, number>();

/** When it was last said of a session, kept so that a restart of this service doesn't say it again. */
const KEY = 'mail_held_told';
function readTold(): Record<string, number> {
  try {
    return JSON.parse(q.getMeta.get(KEY)?.value ?? '{}');
  } catch {
    return {};
  }
}

interface Held {
  live: LiveSession;
  hold: Stuck;
  n: number;
  oldest: number;
  age: number;
}

async function look(live: LiveSession, now: number): Promise<Held | null> {
  let hold: Stuck | undefined;
  let n = 0;
  let oldest = now;
  for (const m of q.mailQueued.all(live.row.id)) {
    const h = (await holdOf(live, m))?.hold;
    // (its survey can only be skipped once it is done)
    if (!h || h === 'soon' || h === 'paused' || h === 'rounds' || h === 'dead' || (h === 'survey' && live.status === 'busy')) continue;
    // what keeps all of them out goes before what is about some old ones
    if (!hold || hold === 'parked') hold = h;
    n++;
    oldest = Math.min(oldest, m.created_at);
  }
  if (!hold) {
    since.delete(live.row.id);
    return null;
  }
  if (!since.has(live.row.id)) since.set(live.row.id, now);
  return { live, hold, n, oldest, age: now - Math.max(oldest, since.get(live.row.id)!) };
}

const nameOf = (h: Held) => q.projectMemberBySession.get(h.live.row.id)?.role_title ?? h.live.row.name;
const lineOf = (h: Held, now: number) => `${h.n} 条，最久 ${Math.floor((now - h.oldest) / 60_000)} 分钟。${HOLD_SAY[h.hold]}`;

/** The person, for those only the person can set free. */
function tellPerson(list: Held[], projectId?: number) {
  if (!list.length) return;
  const one = list.length === 1;
  push({
    sessionId: list[0].live.row.id,
    ...(projectId && { projectId }),
    kind: 'waiting',
    title: one ? `有 ${list[0].n} 条消息送不进去` : `${list.length} 个会话有消息送不进去`,
    text: `${list.map((h) => `${one ? '' : `${nameOf(h)}：`}${HOLD_SAY[h.hold].replace('等用户', '等你')}`).join('；')}。处理后会自动送达`,
  });
}

function tellLead(proj: ProjectRow, boss: LiveSession, list: Held[], members: ProjectMemberRow[], now: number) {
  const place = (h: Held) => members.findIndex((m) => m.session_id === h.live.row.id);
  list.sort((a, b) => place(a) - place(b));
  const has = (f: (h: Held) => boolean) => list.some(f);
  const old = list.filter((h) => h.hold === 'parked').map((h) => `tw held "${nameOf(h)}"`);
  const text = [
    `有 ${list.length} 名成员的消息送不进去，不是因为在忙：`,
    ...list.map((h) => `- ${nameOf(h)}：${lineOf(h, now)}`),
    '怎么办：',
    ...(has((h) => FOR_PERSON.has(h.hold)) ? ['- 要用户动手的，已经提醒用户；处理后自动送达，不用重发'] : []),
    ...(has((h) => h.hold === 'offline') ? ['- 没有连上的，恢复后自动送达'] : []),
    ...(old.length ? [`- 重启前的旧消息由你决定：${old.join('、')}，加 --send 送出，加 --drop 撤回`] : []),
    '- 着急的活可以换人：tw task update <编号> --to <成员>',
  ].join('\n');
  void dispatch(sendMail({ ownerId: proj.owner_id, row: null, label: `项目「${proj.name}」` }, boss.row.name, text));
}

let running = false;
export async function tellHeld(now = Date.now()) {
  if (running) return;
  running = true;
  try {
    const before = readTold();
    // over once all that waited then has gone, whatever stood in the way meanwhile
    const told = Object.fromEntries(Object.entries(before).filter(([id, at]) => q.mailQueued.all(Number(id)).some((m) => m.created_at <= at)));
    const ids = new Set(q.mailPending.all().flatMap((m) => m.to_id ?? []));
    for (const id of since.keys()) if (!ids.has(id)) since.delete(id);
    const byProject = new Map<number, Held[]>();
    const blocked = new Set<number>();
    for (const id of ids) {
      const live = getLive(id);
      const h = live && (await look(live, now));
      if (!h) continue;
      blocked.add(id);
      if (told[id]) continue;
      const pid = q.projectMemberBySession.get(id)?.project_id ?? 0;
      byProject.set(pid, [...(byProject.get(pid) ?? []), h]);
    }
    for (const [pid, all] of byProject) {
      if (!all.some((h) => h.age >= AFTER_MS)) continue;
      const list = all.filter((h) => h.age >= AFTER_MS - NEARLY_MS);
      const proj = q.projectById.get(pid);
      if (proj && proj.status !== 'active') continue;
      const members = proj ? q.projectMembers.all(pid) : [];
      const lead = members.find((m) => m.is_lead)?.session_id;
      const boss = lead ? getLive(lead) : undefined;
      const reach = !!boss && (boss.status === 'idle' || boss.status === 'busy') && !blocked.has(boss.row.id);
      try {
        if (proj && reach) tellLead(proj, boss, list, members, now);
      } catch (e: any) {
        console.warn(`held mail of project ${pid}: ${e.message}`); // it takes no messages: the person hears of it
      }
      const person = list.filter((h) => FOR_PERSON.has(h.hold) || (h.hold === 'parked' && !reach));
      if (proj) tellPerson(person, pid);
      else for (const h of person) tellPerson([h]);
      for (const h of list) told[h.live.row.id] = now;
    }
    if (JSON.stringify(told) !== JSON.stringify(before)) q.setMeta.run(KEY, JSON.stringify(told));
  } finally {
    running = false;
  }
}

export function watchHeld() {
  setInterval(() => void tellHeld().catch((e) => console.error(`held mail: ${e.message}`)), EVERY_MS).unref();
}
