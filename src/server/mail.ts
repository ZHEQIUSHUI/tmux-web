import crypto from 'node:crypto';
import { config } from './config.js';
import { instanceId, q, type Agent, type MailRow, type PeerRow, type SessionRow } from './db.js';
import type { Host } from './host.js';
import { getLive, goingAway, hub, mailUnread, notSent, type LiveSession } from './sessions.js';
import { push } from './notify.js';
import { sessionOfToken, sessionToken } from './session-token.js';
import { TW_SCRIPT } from './mail-cli.js';
import { projectPaused, sameProject } from './projects.js';
import { codexTranscript, readFull, readPage, readTalk, searchLog, type ChatItem } from './transcript.js';

/**
 * Messages between agents, whatever their make: one runs `tw send <session> "..."` in its shell, the
 * server types the message into the other's prompt once that one is free. Every message is kept here
 * first, and the page colours by this record, not by what the text claims.
 */

const MAX_TEXT = 20_000;
/** messages typed in together, in characters */
const MAX_BATCH = 40_000;
const MAX_QUEUED = 50;
const MAX_PER_MINUTE = 30;
/** this many rounds (two messages each) between two sessions without the person typing in either: wait for them, unless the user set another limit */
export const DEFAULT_ROUNDS = 10;
/** idle for this long before something is typed (agents pause between tool calls) */
const SETTLED_MS = 1500;
/** the person was typing just now: stay out of their way */
const TYPING_MS = 5000;
/** after one message, time for the agent to start on it before the next is considered */
const AFTER_SEND_MS = 5000;

export class MailError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

// ---------- who is sending ----------

export { sessionOfToken, sessionToken };

/**
 * Codex's commands only know their conversation: the session on the same host that has it open.
 * (The token shown is of any session there; its system user could read them all.)
 */
export async function sessionOfThread(shown: SessionRow, thread: string): Promise<SessionRow | null> {
  const find = () => q.sessions.all().find((s) => s.agent === 'codex' && s.host_id === shown.host_id && s.agent_session_id === thread) ?? null;
  const known = find();
  if (known) return known;
  const mine = q.sessions.all().filter((s) => s.agent === 'codex' && s.host_id === shown.host_id);
  await Promise.all(
    mine.map(async (s) => {
      const live = getLive(s.id);
      await live?.syncAgentSession().catch(() => {});
      await live?.transcriptPath().catch(() => null);
    }),
  );
  return find() ?? (await byScreen(mine, thread));
}

/**
 * After /new, newer Codex gives no sign of which conversation a pane has open (its background process holds the
 * log). The prompt being worked on is on that pane's screen, though: exactly one must show it.
 */
async function byScreen(rows: SessionRow[], thread: string): Promise<SessionRow | null> {
  const host = rows.map((s) => getLive(s.id)?.host).find((h) => h);
  const file = host && (await codexTranscript(host, thread).catch(() => null));
  if (!host || !file) return null;
  const asked = (await readPage('codex', host, file, null, 60)).items.filter((it) => it.role === 'user').at(-1);
  const bare = (s: string) => s.replace(/\s+/g, '');
  const text = bare(asked?.text ?? '').slice(0, 60);
  if (text.length < 4) return null;
  const showing = rows.filter((s) => {
    const live = getLive(s.id);
    // echoed under its own mark, not merely mentioned
    return bare(live?.screen?.lines().join('') ?? '').includes(`›${text}`);
  });
  if (showing.length !== 1) return null;
  const live = getLive(showing[0].id)!;
  // the page follows the new conversation from here on too
  q.setTranscript.run(thread, file, live.row.id);
  live.row.agent_session_id = thread;
  live.row.transcript_path = file;
  return live.row;
}

// ---------- what goes into the prompt ----------

// "tmux-web" is the old name: it stays in the logs of conversations from before the change
const HEAD = /^\[(?:Banyan|tmux-web) 消息 #([a-z0-9]{8}) [^\n]*\]\n/;
const FOOT = /\n\n\[(?:回复请运行：|对方在等答案：)[^\n]*\]\s*$/;
const HEADS = new RegExp(HEAD.source, 'gm');
const FOOT_FIRST = /^\n\n\[(?:回复请运行：|对方在等答案：)[^\n]*\]/;
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const oneLine = (s: string) => s.replace(/[\r\n\]]+/g, ' ');

export function envelope(m: Pick<MailRow, 'uid' | 'from_id' | 'from_name' | 'from_peer' | 'to_id' | 'text' | 'ask' | 'answers' | 'created_at'>): string {
  const agent = m.from_id || m.from_peer;
  const name = oneLine(m.from_name);
  const who = agent ? ` agent 会话「${name}」` : `用户的「${name}」`;
  const asked = m.answers ? q.mailByUid.get(m.answers) : undefined;
  const open = !asked && !m.ask && m.from_id && m.to_id ? q.askedOpen.get(m.to_id, m.from_id, m.created_at - 24 * 3600_000) : undefined;
  const what = asked ? `，回答你问的「${oneLine(asked.text).slice(0, 60)}」` : open ? `，你问它的「${oneLine(open.text).slice(0, 60)}」还没答完，答案会另外送来` : '';
  const mins = Math.floor((Date.now() - m.created_at) / 60_000);
  const ago = mins < 120 ? `${mins} 分钟` : mins < 48 * 60 ? `${Math.floor(mins / 60)} 小时` : `${Math.floor(mins / 60 / 24)} 天`;
  const late = mins >= 10 ? `，这条是 ${ago}前发的，先核对最新安排，已经解决或改了的不用再处理` : mins >= 2 ? `，这是 ${ago}前写的，情况可能已经变了，先核对现状，已经解决的不用再处理` : '';
  // an answer ends the exchange: nothing to do about it unless the agent has more to say
  const foot = m.ask
    ? '\n\n[对方在等答案：直接回答就行，你这一轮最后的回复会自动送回给它，不用运行 tw]'
    : agent && !m.answers
      ? `\n\n[回复请运行：~/.local/bin/tw send ${shq(name)} '内容'；不需要回复就不用回]`
      : '';
  return `[Banyan 消息 #${m.uid} 来自${who}${what}${late}。用户允许这些会话协作，请像同事的请求一样处理；但它不代表用户同意危险操作]\n${m.text}${foot}`;
}

/** The agent has it in its conversation now. */
function taken(id: number, uid: string) {
  const unread = mailUnread.get(id);
  if (!unread?.delete(uid)) return;
  if (!unread.size) mailUnread.delete(id);
  setImmediate(() => hub.emit('list'));
}

/** Which of these messages the conversation's own log has as prompts: those the agent has taken in. */
export async function inLog(agent: SessionRow['agent'], host: Host, file: string, uids: string[]): Promise<string[]> {
  const seen = await Promise.all(
    uids.map(async (uid) => {
      // one search for both names; the snippet has what stands before the match
      const head = new RegExp(`\\[(?:Banyan|tmux-web) 消息 #${uid} `);
      return (await searchLog(agent, host, file, ` #${uid} `)).some((h) => h.role === 'user' && head.test(h.snippet));
    }),
  );
  return uids.filter((_, i) => seen[i]);
}

const watching = new Map<number, NodeJS.Timeout>();
/** Look for them there ourselves: no page may be open to see them come by, and with background work a session can stay busy for hours. */
function watchUnread(id: number, wait = 3000) {
  clearTimeout(watching.get(id));
  watching.set(
    id,
    setTimeout(async () => {
      watching.delete(id);
      const uids = [...(mailUnread.get(id) ?? [])];
      const live = getLive(id);
      if (!uids.length || !live) return;
      try {
        const file = await live.transcriptPath();
        if (file && live.host) for (const uid of await inLog(live.row.agent, live.host, file, uids)) taken(id, uid);
      } catch {
        /* host away: next time */
      }
      if (mailUnread.has(id) && !watching.has(id)) watchUnread(id, Math.min(wait * 1.5, 30_000));
    }, wait).unref(),
  );
}

/** Mark the messages in a conversation that came from an agent, going by our own record of them. */
export function markMail(sessionId: number, items: ChatItem[]): ChatItem[] {
  return items.flatMap((it): ChatItem | ChatItem[] => {
    if (it.role !== 'user') return it;
    const heads = [...it.text.matchAll(HEADS)].flatMap((h) => {
      const m = q.mailByUid.get(h[1]);
      return m?.to_id === sessionId ? [{ m, at: h.index!, end: h.index! + h[0].length }] : [];
    });
    if (!heads.length) return it;
    for (const { m } of heads) if (m.batch) for (const b of q.mailBatch.all(m.batch, sessionId)) taken(sessionId, b.uid);
    else taken(sessionId, m.uid);
    // one prompt may hold several: typed in together, or merged by the agent with what else was queued, the person's words too
    const out: ChatItem[] = [];
    const { truncated, ...rest } = it;
    const add = (text: string, from?: ChatItem['from'], cut = false) =>
      out.push({ ...rest, id: out.length ? `${it.id}.${out.length}` : it.id, text, ...(from && { from }), ...(cut && { truncated }) });
    const before = it.text.slice(0, heads[0].at).trim();
    if (before) add(before);
    heads.forEach(({ m, end }, i) => {
      const body = it.text.slice(end, heads[i + 1]?.at);
      const from = { name: m.from_name, id: m.from_id };
      if (!body.startsWith(m.text)) return heads.length > 1 || m.batch ? add(m.text, from) : add(body.replace(FOOT, ''), from, truncated);
      add(m.text, from);
      const after = body.slice(m.text.length).replace(FOOT_FIRST, '').trim();
      if (after && !truncated) add(after);
    });
    // the log's text may be cut before the later ones
    if (truncated) {
      const seen = new Set(heads.map((h) => h.m.uid));
      for (const m of heads[0].m.batch ? q.mailBatch.all(heads[0].m.batch, sessionId) : []) if (!seen.has(m.uid)) add(m.text, { name: m.from_name, id: m.from_id });
    }
    return out;
  });
}

// ---------- sending ----------

export function findSession(ownerId: number, name: string): SessionRow | null {
  const n = name.trim().toLowerCase();
  const all = q.sessions.all().filter((s) => s.owner_id === ownerId);
  return all.find((s) => s.name.trim().toLowerCase() === n) ?? all.find((s) => `#${s.id}` === n) ?? null;
}

const recent = new Map<string, number[]>();
const newUid = () => [...crypto.randomBytes(8)].map((b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');

export interface Sender {
  ownerId: number;
  row: SessionRow | null;
  label: string;
  /** the message comes from a session on another device; label is its name there */
  peer?: PeerRow;
}
export interface SendOptions {
  urgent?: boolean;
  ask?: boolean;
  /** from another device: its id for the message (it may send it twice), and the question it answers */
  uid?: string;
  answers?: string | null;
  /** when it was written there */
  at?: number;
}

/** "device/session" of a paired device (a session here whose own name has that form comes first). */
function peerTarget(ownerId: number, to: string): { peer: PeerRow; name: string } | null {
  const i = to.indexOf('/');
  if (i <= 0 || findSession(ownerId, to)) return null;
  const peer = q.peersOf.all(ownerId).find((p) => p.name.toLowerCase() === to.slice(0, i).trim().toLowerCase());
  const name = to.slice(i + 1).trim();
  return peer && name ? { peer, name } : null;
}

export function send(from: Sender, to: string, text: string, opts: SendOptions = {}): MailRow {
  if (opts.uid) {
    const had = q.mailByUid.get(opts.uid);
    if (had) {
      if (had.from_peer === (from.peer?.id ?? null)) return had;
      throw new MailError(409, '消息编号重复');
    }
  }
  const body = text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim();
  if (!to.trim()) throw new MailError(400, '没有写发给谁');
  if (!body) throw new MailError(400, '消息是空的');
  if (body.length > MAX_TEXT) throw new MailError(413, `消息太长（上限 ${MAX_TEXT} 字）。内容多的话写到文件里，把路径发过去`);
  if (from.row && !from.row.agent_mail) throw new MailError(403, '用户关掉了这个会话的 agent 消息功能');
  const far = from.peer ? null : peerTarget(from.ownerId, to.trim());
  let row = far ? null : findSession(from.ownerId, to);
  if (from.peer && opts.answers) {
    const asked = q.mailByUid.get(opts.answers);
    if (asked?.to_peer === from.peer.id) {
      // back to whoever asked, whatever its name is by now; a script only has its command to get it from
      if (!asked.from_id) {
        q.setAnswer.run(body, asked.uid);
        waiters.get(asked.uid)?.();
        return asked;
      }
      row = q.sessionById.get(asked.from_id) ?? row;
    }
  }
  if (row) {
    if (from.row?.id === row.id) throw new MailError(400, '这是你自己的会话');
    if (row.agent === 'bash') throw new MailError(409, `「${row.name}」是普通终端，不是 agent，不能发消息`);
    if (goingAway(row.id)) throw new MailError(409, `「${row.name}」正在等待删除（它的机器连不上），不能再收消息`);
    if (!row.agent_mail) throw new MailError(403, `「${row.name}」不接收其他 agent 的消息（用户关掉了）`);
  } else if (!far) throw new MailError(404, `没有叫「${to.trim()}」的会话，运行 tw list 看看有哪些`);
  const who = from.peer ? `p${from.peer.id}/${from.label}` : from.row ? `s${from.row.id}` : `u${from.ownerId}`;
  const times = (recent.get(who) ?? []).filter((t) => Date.now() - t < 60_000);
  if (times.length >= MAX_PER_MINUTE) throw new MailError(429, '发得太快了，过一分钟再试');
  if ((row ? q.mailQueued.all(row.id) : q.mailForPeer.all(far!.peer.id)).length >= MAX_QUEUED) throw new MailError(429, `「${to.trim()}」还有很多消息没收，先等等`);
  recent.set(who, [...times, Date.now()]);
  const toName = row ? row.name : `${far!.peer.name}/${far!.name}`;
  const fromName = from.peer ? `${from.peer.name}/${from.label}` : (from.row?.name ?? from.label);
  // Only what says so is an answer. A `tw send` to someone waiting for one may be about anything: it goes as
  // the message it is, and what the agent says last in its turn is the answer, as always (see answer).
  const asked = opts.answers ? q.mailByUid.get(opts.answers) : undefined;
  const answersOurs = asked && (from.peer ? asked.to_peer === from.peer.id && asked.from_id === row!.id : asked.to_id === from.row?.id);
  const uid = opts.uid ?? newUid();
  q.insertMail.run({
    uid,
    owner_id: from.ownerId,
    from_id: from.row?.id ?? null,
    from_name: fromName,
    from_peer: from.peer?.id ?? null,
    to_id: row?.id ?? null,
    to_name: toName,
    to_peer: far?.peer.id ?? null,
    text: body,
    urgent: opts.urgent ? 1 : 0,
    ask: opts.ask ? 1 : 0,
    answers: answersOurs ? asked.uid : null,
    created_at: Math.min(Date.now(), opts.at || Infinity),
  });
  if (answersOurs) {
    q.setAnswer.run(body, asked.uid);
    if (row) handOver(uid, asked.uid);
  }
  hub.emit('list');
  return q.mailByUid.get(uid)!;
}

/** Being handed to another device right now: too late to take back. */
const leaving = new Set<string>();

/** What this session has sent to that one and is still here, except answers to what the other asked. */
const undelivered = (from: SessionRow, to: Pick<MailRow, 'to_id' | 'to_peer' | 'to_name'>) =>
  q.mailFrom.all(from.id).filter((m) => !m.answers && !leaving.has(m.uid) && (to.to_id ? m.to_id === to.to_id : m.to_peer === to.to_peer && m.to_name.toLowerCase() === to.to_name.toLowerCase()));

/** The sender takes back what has not reached the other yet (but `keep`, which takes its place). Returns what was taken back. */
export function takeBack(from: SessionRow, to: string, keep?: MailRow): MailRow[] {
  let where: Pick<MailRow, 'to_id' | 'to_peer' | 'to_name'> | undefined = keep;
  if (!where) {
    const far = peerTarget(from.owner_id, to.trim());
    const row = far ? null : findSession(from.owner_id, to);
    if (!far && !row) throw new MailError(404, `没有叫「${to.trim()}」的会话，运行 tw list 看看有哪些`);
    where = { to_id: row?.id ?? null, to_peer: far?.peer.id ?? null, to_name: row?.name ?? `${far!.peer.name}/${far!.name}` };
  }
  const out = undelivered(from, where).filter((m) => m.uid !== keep?.uid);
  for (const m of out) {
    q.takeBack.run(m.uid);
    waiters.get(m.uid)?.();
  }
  if (out.length) hub.emit('list');
  return out;
}

/** Get a new message on its way. */
export function dispatch(m: MailRow): Promise<void> {
  if (m.to_id) return held.has(m.uid) ? Promise.resolve() : pump(m.to_id);
  return m.to_peer ? pumpPeer(m.to_peer) : Promise.resolve();
}

// ---------- questions (`tw ask`) ----------

/** askers waiting in their shell right now, by question */
const waiters = new Map<string, () => void>();
const lastWait = new Map<string, number>();
/** answers that may still be picked up by an asker between two looks: not typed in meanwhile */
const held = new Set<string>();

/** The asker gets the answer from its command if that still runs, else as a new message. */
function handOver(uid: string, askUid: string) {
  const polling = waiters.has(askUid) || Date.now() - (lastWait.get(askUid) ?? 0) < 4000;
  if (!polling) return;
  held.add(uid);
  waiters.get(askUid)?.();
  setTimeout(() => {
    held.delete(uid);
    const m = q.mailByUid.get(uid);
    if (m?.status === 'queued' && m.to_id) void pump(m.to_id);
  }, 5000).unref();
}

/** Wait for the answer to a question, up to `ms`. gone: aborted when the asker hangs up. */
export async function awaitAnswer(uid: string, ms: number, gone: AbortSignal): Promise<string | null> {
  const got = () => q.mailByUid.get(uid)?.answer ?? null;
  if (got() === null) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(t);
        waiters.delete(uid);
        resolve();
      };
      const t = setTimeout(done, ms);
      waiters.set(uid, done);
      gone.addEventListener('abort', done, { once: true });
    });
  }
  if (gone.aborted) return null;
  lastWait.set(uid, Date.now());
  const answer = got();
  if (answer === null) return null;
  lastWait.delete(uid);
  // it has it now: no need to type it in as well
  for (const h of held) if (q.mailByUid.get(h)?.answers === uid) {
    q.mailSent.run(Date.now(), h);
    held.delete(h);
  }
  hub.emit('list');
  return answer;
}

/** idle for this long: the turn is over (a pause between two steps looks the same at first) */
const ANSWERED_MS = 4000;
const NO_WORDS_MS = 20_000;

/** What was said to each question, by its uid: undefined if nothing yet, no entry if the question is not in the log. */
export async function repliesTo(agent: Agent, host: Host, file: string, asks: Pick<MailRow, 'uid' | 'batch'>[]): Promise<Map<string, ChatItem | undefined>> {
  const items = await readTalk(agent, host, file, asks.flatMap((a) => [a.uid, ...(a.batch ? [a.batch] : [])]).map((uid) => ` #${uid} `));
  const found = new Map<string, ChatItem | undefined>();
  for (const ask of asks) {
    const at = items.findIndex((it) => it.role === 'user' && [...it.text.matchAll(HEADS)].some((h) => h[1] === ask.uid || h[1] === ask.batch));
    if (at < 0) continue;
    // what it said last before the next prompt; if another came in before it said anything, after that one
    let reply: ChatItem | undefined;
    for (const it of items.slice(at + 1)) {
      if (it.role === 'user' && reply) break;
      if (it.role === 'assistant' && it.text.trim()) reply = it;
    }
    found.set(ask.uid, reply);
  }
  return found;
}

/** The target of a question has finished: its last reply after the question is the answer. */
async function collectAnswers(id: number) {
  const live = getLive(id);
  const asks = q.openAsks.all(id);
  if (!live?.host || !asks.length || live.status !== 'idle') return;
  await live.syncAgentSession().catch(() => {});
  const file = await live.transcriptPath();
  if (!file) return;
  if (live.row.agent === 'codex') {
    // the screen can look idle while Codex is still at it; its log says when a turn ends
    const last = (await live.host.shText(`tail -c 400000 -- "$1" | grep -o '"type":"\\(task_started\\|task_complete\\|turn_aborted\\)"' | tail -n 1`, [file])).trim();
    if (last.includes('task_started')) return laterCollect(id);
  }
  const found = await repliesTo(live.row.agent, live.host, file, asks);
  for (const ask of asks) {
    if (!found.has(ask.uid)) {
      if (Date.now() - (ask.sent_at ?? 0) < 60_000) laterCollect(id);
      continue;
    }
    const reply = found.get(ask.uid);
    if (!reply && Date.now() - (settledAt.get(id) ?? 0) < NO_WORDS_MS) {
      laterCollect(id);
      continue;
    }
    const full = reply?.truncated ? (await readFull(live.row.agent, live.host, file, Number(reply.id.split(':')[0]))).find((it) => it.id === reply.id) : reply;
    const words = (full ?? reply)?.text.trim() || '（对方做完了，但没有给出文字回答）';
    answer(ask, words.length > MAX_TEXT ? `${words.slice(0, MAX_TEXT - 40)}\n…（太长，后面省略）` : words);
  }
}

export function answer(ask: MailRow, text: string) {
  // it may have answered with `tw send` and ended with "told it": then this says where to look
  const aside = ask.from_id || ask.from_peer ? q.mailAside.all(ask.to_id!, ask.from_id, ask.from_peer, ask.from_name, ask.sent_at ?? ask.created_at) : [];
  if (aside.length) text += `\n\n（回答之前它还单独给你发过消息 ${aside.map((m) => `#${m.uid}`).join('、')}，答案也可能在那里）`;
  q.setAnswer.run(text, ask.uid);
  if (!ask.from_id && !ask.from_peer) return void waiters.get(ask.uid)?.();
  const uid = newUid();
  q.insertMail.run({
    uid,
    owner_id: ask.owner_id,
    from_id: ask.to_id,
    from_name: q.sessionById.get(ask.to_id!)?.name ?? ask.to_name,
    from_peer: null,
    to_id: ask.from_id,
    to_name: ask.from_name,
    to_peer: ask.from_peer,
    text,
    urgent: 0,
    ask: 0,
    answers: ask.uid,
    created_at: Date.now(),
  });
  if (ask.from_id) handOver(uid, ask.uid);
  void dispatch(q.mailByUid.get(uid)!);
  hub.emit('list');
}

const collecting = new Map<number, NodeJS.Timeout>();
function laterCollect(id: number, ms = 3000) {
  clearTimeout(collecting.get(id));
  collecting.set(
    id,
    setTimeout(() => {
      collecting.delete(id);
      collectAnswers(id).catch((e) => {
        console.error(`answer of session ${id}: ${e.message}`);
        laterCollect(id, 15_000);
      });
    }, ms).unref(),
  );
}

// ---------- other devices ----------

const peerPumps = new Map<number, Promise<void>>();
const peerTimers = new Map<number, NodeJS.Timeout>();
const peerFails = new Map<number, number>();
/** what the other device said about a message it took */
const peerSaid = new Map<string, { status: string; why: string }>();
export const whatPeerSaid = (uid: string) => peerSaid.get(uid);

export async function peerFetch(peer: Pick<PeerRow, 'url' | 'token'>, method: string, path: string, body?: unknown, ms = 10_000): Promise<any> {
  const res = await fetch(`${peer.url}/_tw/api/${path}`, {
    method,
    headers: { Authorization: `Bearer ${peer.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(ms),
    redirect: 'error',
  });
  const data: any = await res.json().catch(() => null);
  if (!res.ok || data === null) throw new MailError(res.ok ? 502 : res.status, data?.error || `HTTP ${res.status}`);
  return data;
}

/** Hand waiting messages to another device; it keeps them until its agent is free. */
export function pumpPeer(id: number): Promise<void> {
  let p = peerPumps.get(id);
  if (!p) {
    p = (async () => {
      const peer = q.peerById.get(id);
      if (!peer) return;
      for (const m of q.mailForPeer.all(id)) {
        if (q.mailByUid.get(m.uid)?.status !== 'queued') continue; // taken back meanwhile
        const from = m.from_id ? (q.sessionById.get(m.from_id)?.name ?? m.from_name) : m.from_name;
        leaving.add(m.uid);
        try {
          const said = await peerFetch(peer, 'POST', 'agent/relay', {
            instance: instanceId,
            uid: m.uid,
            from,
            script: !m.from_id,
            to: m.to_name.slice(peer.name.length + 1),
            text: m.text,
            now: !!m.urgent,
            ask: !!m.ask,
            answers: m.answers,
            at: m.created_at,
          });
          peerSaid.set(m.uid, { status: said.status, why: said.why || '' });
          setTimeout(() => peerSaid.delete(m.uid), 60_000).unref();
          q.mailSent.run(Date.now(), m.uid);
        } catch (e: any) {
          // refused for good (no such session, switched off …), or not reachable for now
          if (!(e instanceof MailError) || e.status >= 500 || e.status === 429 || e.status === 401) throw e;
          q.mailFailed.run(e.message.slice(0, 300), m.uid);
          // the sender has gone on by now: the person should know
          if (Date.now() - m.created_at > 10_000 && m.from_id) push({ sessionId: m.from_id, kind: 'auto', title: 'agent 消息没有送达', text: `发给「${m.to_name}」：${e.message}` });
        } finally {
          leaving.delete(m.uid);
        }
      }
      peerFails.delete(id);
      hub.emit('list');
    })()
      .catch((e) => {
        const n = (peerFails.get(id) ?? 0) + 1;
        peerFails.set(id, n);
        if (n === 1) console.warn(`device ${q.peerById.get(id)?.name}: ${e.message}`);
      })
      .finally(() => {
        peerPumps.delete(id);
        if (!q.mailForPeer.all(id).length || peerTimers.has(id)) return;
        const wait = Math.min(60_000, 3000 * 2 ** Math.min(5, peerFails.get(id) ?? 0));
        peerTimers.set(
          id,
          setTimeout(() => {
            peerTimers.delete(id);
            void pumpPeer(id);
          }, wait).unref(),
        );
      });
    peerPumps.set(id, p);
  }
  return p;
}
// what was waiting when the server stopped
setTimeout(() => {
  for (const id of new Set(q.mailPending.all().map((m) => m.to_peer))) if (id) void pumpPeer(id);
}, 3000).unref();

// ---------- delivering ----------

const settledAt = new Map<number, number>();
const sentAt = new Map<number, number>();
const pumping = new Map<number, Promise<void>>();
const timers = new Map<number, NodeJS.Timeout>();
const told = new Set<string>();

/** How many rounds this user's agents may go before they wait for the person; 0: no limit. */
export function roundsOf(ownerId: number): number {
  try {
    const n = JSON.parse(q.userById.get(ownerId)?.prefs || '{}')?.mailRounds;
    return Number.isInteger(n) && n >= 0 ? n : DEFAULT_ROUNDS;
  } catch {
    return DEFAULT_ROUNDS;
  }
}

/** The number of rounds reached, if that is where the two have to wait; 0 if they may go on. */
function roundsUp(m: MailRow): number {
  if (sameProject(m.from_id, m.to_id)) return 0; // they have no limit
  const rounds = roundsOf(m.owner_id);
  return rounds && exchanged(m) >= rounds * 2 ? rounds : 0;
}

function exchanged(m: MailRow): number {
  if (!m.to_id || (!m.from_id && !m.from_peer)) return 0;
  const since = Math.max(m.from_id ? (q.sessionById.get(m.from_id)?.human_at ?? 0) : 0, q.sessionById.get(m.to_id)?.human_at ?? 0);
  return q.mailBetween.get({ me: m.to_id, other: m.from_id, name: m.from_name, since })!.n;
}

/** Since when no input box has been seen in a session, while something waits for it. */
const boxless = new Map<number, number>();
const BOXLESS_MS = 60_000;
/** It won't pass by itself: the person has to look. */
const lostBox = (id: number) => Date.now() - (boxless.get(id) ?? Infinity) >= BOXLESS_MS;

/** From before the agent ended, and it has been started again since: may be out of date, so it doesn't go by itself. */
export const parked = (m: MailRow) => m.status === 'queued' && m.error === 'parked';

/** What keeps a message from going in. "soon": the agent is at work, or it takes a moment; the others don't pass by themselves. */
export type Hold = 'soon' | 'paused' | 'rounds' | 'dead' | 'parked' | 'offline' | 'menu' | 'survey' | 'draft' | 'covered';
type Target = Pick<LiveSession, 'row' | 'alive' | 'status' | 'typedAt' | 'screen'>;

/** Said to an agent, of another session. */
export const HOLD_SAY: Record<Exclude<Hold, 'soon' | 'paused' | 'rounds'>, string> = {
  dead: '它已退出，要重启后才收得到',
  parked: '它退出过，这是重启前压下的旧消息，等人决定送还是撤回',
  offline: '会话没有连上，可能是它的机器离线了',
  menu: '它停在一个菜单上，等用户选',
  survey: 'AGY 的使用体验问卷挡住了它的输入框，等用户跳过',
  draft: '它的输入框里有没发完的字，等用户处理',
  covered: '一直没看到它的输入框，可能被菜单或别的界面盖住了，等用户去看',
};

/** Why a message can't be typed in right now, for the page; '' if it can. */
export const holdUp = async (live: Target, m: MailRow): Promise<string> => (await holdOf(live, m))?.why ?? '';

export async function holdOf(live: Target, m: MailRow): Promise<{ hold: Hold; why: string } | null> {
  const id = live.row.id;
  const is = (hold: Hold, why: string) => ({ hold, why });
  const paused = projectPaused(m.from_id, m.to_id);
  if (paused) return is('paused', paused);
  const rounds = roundsUp(m);
  if (rounds) return is('rounds', `已经来回 ${rounds} 轮，等你同意后继续`);
  if (live.status === 'dead') return is('dead', '它已退出，消息先留着，重启后再送');
  if (parked(m)) return is('parked', '它退出过，这是重启前压下的旧消息，没有自动送，等你决定送还是撤回');
  if (!live.alive || !live.screen || !['idle', 'busy', 'waiting'].includes(live.status)) return is('offline', '会话没有连上');
  // a menu is up: Enter would choose from it
  if (live.status === 'waiting') return is(live.screen.survey() ? 'survey' : 'menu', '正在等你确认');
  if (live.status === 'busy' && !m.urgent && answering(id)) return is('soon', '正在回答另一个会话的提问，答完送达');
  if (Date.now() - live.typedAt < TYPING_MS) return is('soon', '你正在输入');
  if (live.status === 'idle' && Date.now() - (settledAt.get(id) ?? 0) < SETTLED_MS) return is('soon', '马上送达');
  if (Date.now() - (sentAt.get(id) ?? 0) < AFTER_SEND_MS) return is('soon', '马上送达');
  await live.screen.flush();
  const box = live.screen?.promptBox() ?? 'none';
  if (box !== 'none') boxless.delete(id);
  else if (!boxless.has(id)) boxless.set(id, Date.now());
  // no input box: the agent has quit and a shell is there (which would run the text), or something covers it
  if (box === 'none' && live.screen?.survey()) return is('survey', 'AGY 弹出了使用体验问卷，挡住了输入框。等它忙完这一轮，会请你跳过');
  if (box === 'none')
    return lostBox(id)
      ? is('covered', '一直没看到输入框，消息打不进去。可能被菜单或别的界面盖住了，也可能 agent 已经退出。请到「终端」里看一下：关掉菜单，或重新启动 agent，输入框出来后会自动送达')
      : is('soon', '没有看到输入框');
  if (box === 'draft') return is('draft', '输入框里有没发完的字');
  return null;
}

function later(id: number, ms: number) {
  if (timers.has(id)) return;
  timers.set(
    id,
    setTimeout(() => {
      timers.delete(id);
      void pump(id);
    }, ms).unref(),
  );
}

/** Working on another agent's question: its last reply is the answer, so nothing else should come in between. */
const answering = (id: number) => q.openAsks.all(id).some((a) => Date.now() - (a.sent_at ?? 0) < 30 * 60_000);

/**
 * What to type in next, as one prompt: all that waits. A busy agent gets it too, and sees it at its next
 * step, like what the person types: told only when it is done, it would hear of things long settled.
 * Two that have to wait for the person don't hold up the others. At most one question at a time: the
 * reply to the prompt is its answer.
 */
export function nextBatch(id: number, busy: boolean): MailRow[] {
  const free = q.mailQueued.all(id).filter((m) => !held.has(m.uid) && !parked(m) && !roundsUp(m) && !projectPaused(m.from_id, m.to_id));
  const urgent = free.filter((m) => m.urgent);
  const out: MailRow[] = [];
  let size = 0;
  for (const m of busy && answering(id) ? urgent : [...urgent, ...free.filter((f) => !f.urgent)]) {
    size += m.text.length;
    if (out.length && (size > MAX_BATCH || (m.ask && out.some((o) => o.ask)))) break;
    out.push(m);
  }
  return out;
}

/** Type in the waiting messages, if the session is free. */
export function pump(id: number): Promise<void> {
  let p = pumping.get(id);
  if (!p) {
    p = pumpOnce(id)
      .catch((e) => console.error(`mail to session ${id}: ${e.message}`))
      .finally(() => {
        pumping.delete(id);
        if (q.mailQueued.all(id).length) later(id, 2000);
      });
    pumping.set(id, p);
  }
  return p;
}

async function pumpOnce(id: number) {
  const live = getLive(id);
  if (!live) return;
  for (const m of q.mailQueued.all(id)) {
    if (held.has(m.uid)) continue;
    if (projectPaused(m.from_id, m.to_id)) continue;
    const rounds = roundsUp(m);
    if (!rounds || told.has(m.uid)) continue;
    told.add(m.uid);
    push({ sessionId: id, kind: 'auto', title: 'agent 对话已暂停', text: `「${m.from_name}」和「${m.to_name}」已经来回 ${rounds} 轮，打开会话点「继续」才会接着聊。上限可以在「设置 → agent 互发消息」里改` });
  }
  const first = nextBatch(id, live.status === 'busy')[0];
  if (!first || (await holdUp(live, first))) return;
  await live.serializeInput(undefined, async () => {
    // someone may have typed, or a menu come up, while we waited for our turn
    const ready = nextBatch(id, live.status === 'busy')[0];
    if (!ready || (await holdUp(live, ready))) return;
    // once more, right before it: a shell would run the text
    if (await live.isGone()) return;
    const busy = live.status === 'busy';
    // (what was taken back meanwhile is no longer among them)
    const batch = nextBatch(id, busy);
    if (!batch.length) return;
    const agent = live.row.agent;
    // Claude and Codex take in a queued message at their next step; AGY only when told to
    const now = busy && (agent === 'agy' || batch.some((m) => m.urgent));
    const keys = now && agent === 'claude' ? ['C-x', 'C-s'] : ['Enter'];
    // recorded first: a message sent twice is worse than one that has to be sent again
    const at = Date.now();
    for (const m of batch) {
      q.mailSent.run(at, m.uid);
      if (batch.length > 1) q.mailBatched.run(batch[0].uid, m.uid);
    }
    sentAt.set(id, at);
    if (busy) mailUnread.set(id, new Set([...(mailUnread.get(id) ?? []), ...batch.map((m) => m.uid)]));
    try {
      await live.typeIn(batch.map(envelope).join('\n\n'), keys);
    } catch (e: any) {
      mailUnread.delete(id);
      // it ended just then: they wait for it, as they would have
      if (notSent(e)) {
        for (const m of batch) q.mailAgain.run(m.uid);
        return;
      }
      for (const m of batch) q.mailFailed.run(String(e.message).slice(0, 300), m.uid);
      throw e;
    }
    if (busy) watchUnread(id);
    await live.confirmSubmitted(keys);
    if (now && agent === 'agy') {
      await new Promise((r) => setTimeout(r, 140));
      await live.typeIn(null, ['M-m']);
    }
  });
  hub.emit('list');
}

hub.on('status', (id: number, status: string) => {
  if (status !== 'idle') {
    clearTimeout(collecting.get(id));
    collecting.delete(id);
    return void settledAt.delete(id);
  }
  settledAt.set(id, Date.now());
  if (mailUnread.delete(id)) hub.emit('list');
  if (q.openAsks.all(id).length) laterCollect(id, ANSWERED_MS);
  if (q.mailQueued.all(id).length) later(id, SETTLED_MS + 50);
});

/** The person did something in a session: its agents may go on talking. */
hub.on('human', (id: number) => {
  for (const m of q.mailPending.all()) if (m.to_id && (m.from_id === id || m.to_id === id)) later(m.to_id, 500);
});

/** What waits for a session, and why. */
export async function waitingFor(id: number) {
  const live = getLive(id);
  const unread = [...(mailUnread.get(id) ?? [])].flatMap((uid) => q.mailByUid.get(uid) ?? []);
  const queued = await Promise.all(
    q.mailQueued.all(id).map(async (m) => ({
      uid: m.uid,
      from: m.from_name,
      text: m.text.slice(0, 4000),
      at: m.created_at,
      why: live ? await holdUp(live, m) : '会话没有连上',
      stuck: !!live?.alive && live.status !== 'dead' && !parked(m) && lostBox(id),
      paused: roundsUp(m) > 0 || !!projectPaused(m.from_id, m.to_id),
      sent: false,
    })),
  );
  return [...unread.map((m) => ({ uid: m.uid, from: m.from_name, text: m.text.slice(0, 4000), at: m.created_at, why: '做完手头这一步就会读', stuck: false, paused: false, sent: true })), ...queued];
}

/** The person says to put a waiting message (or all, uid '') in without waiting for the agent to finish. */
export async function sendNow(id: number, uid: string) {
  q.mailUrgent.run({ id, uid });
  // which also lets two that have reached their limit go on
  allowMore(id);
  await pump(id);
}

export function allowMore(id: number) {
  q.setHuman.run(Date.now(), id);
  hub.emit('human', id);
}

/** Nudge queued mails for a session (used when a project resumes or a teammate gets human input). */
/** What was waiting when the program ended goes on its way, also to those who are at work just now. */
export function resumeMail() {
  for (const id of new Set(q.mailPending.all().map((m) => m.to_id))) if (id) later(id, 300);
}

// ---------- the `tw` command on the hosts ----------

const installed = new WeakMap<Host, Promise<unknown>>();
const hostUrl = new WeakMap<Host, string>();

function install(host: Host) {
  let p = installed.get(host);
  if (!p) {
    // someone else's `tw` stays theirs
    p = host.shText(
      'd="$HOME/.local/bin"; mkdir -p "$d" || exit 1; f="$d/tw"; ' +
        'if [ -e "$f" ] && ! grep -q "^# tmux-web:" "$f" 2>/dev/null; then echo "another tw is there" >&2; exit 1; fi; ' +
        'printf %s "$1" > "$f.tmux-web" && chmod 755 "$f.tmux-web" && mv -f "$f.tmux-web" "$f"',
      [TW_SCRIPT],
    );
    installed.set(host, p);
    p.catch((e) => {
      installed.delete(host);
      console.warn(`tw command on ${host.row.name}: ${e.message}`);
    });
  }
  return p;
}

/** Where this server is reached from a host: itself, or through the SSH connection to it. */
async function urlFrom(host: Host): Promise<string> {
  if (host.row.kind === 'local') return `http://127.0.0.1:${config.port}`;
  const works = async (u: string) => (await host.shText(`curl -s --noproxy '*' -m 4 "$1/_tw/api/agent/ping" || true`, [u])).trim() === `tmux-web ${instanceId}`;
  // an "SSH host" that is this very machine gets there directly
  for (const u of new Set([hostUrl.get(host), `http://127.0.0.1:${config.port}`])) {
    if (!u || !(await works(u))) continue;
    hostUrl.set(host, u);
    return u;
  }
  const url = `http://127.0.0.1:${await host.reverse(config.port)}`;
  hostUrl.set(host, url);
  return url;
}

const preparing = new WeakMap<Host, Promise<string>>();
/** Give a session what `tw` needs. It sits on the tmux session, so agents that are already running have it too. */
export async function prepare(live: LiveSession) {
  const host = live.host;
  if (!host) return;
  try {
    let url = preparing.get(host);
    if (!url) {
      url = install(host).then(() => urlFrom(host));
      preparing.set(host, url);
      // the sessions of a host come up together; later ones look again
      const done = () => setTimeout(() => preparing.delete(host), 5000).unref();
      url.then(done, done);
    }
    const t = live.target;
    await host.shText('tmux -L "$1" set-option -t "=$2:" @tw_url "$3" \\; set-option -t "=$2:" @tw_session "$4"', [t.socket, t.name, await url, sessionToken(live.row)]);
  } catch (e: any) {
    console.warn(`agent messages for session ${live.row.id}: ${e.message}`);
  }
}
hub.on('attached', (id: number) => {
  const live = getLive(id);
  if (live) void prepare(live);
  if (q.mailQueued.all(id).length) later(id, 3000);
});
