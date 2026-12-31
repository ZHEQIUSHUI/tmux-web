import { EventEmitter } from 'node:events';
import { q, type SessionRow, type UserRow } from './db.js';
import { accessOf, getLive, hub } from './sessions.js';
import { readPage } from './transcript.js';
import type { AgentStatus } from './screen.js';

/**
 * Things worth telling someone who isn't looking at the page: an agent waiting for a decision,
 * a task finished, a host gone. Derived from session status changes; the last ones are kept so
 * a client (e.g. the phone app) that was away can catch up from the last id it saw.
 */
export interface Notice {
  /** increasing across restarts (starts from the boot time) */
  id: number;
  at: number;
  sessionId: number;
  session: string;
  kind: 'waiting' | 'done' | 'offline' | 'ended' | 'auto' | 'report';
  title: string;
  text: string;
  /** Project ID when this notice is a team report or project alert (clicks straight into ProjectView). */
  projectId?: number;
  /** Exact ChatItem id (e.g. "12345:0") to jump to when clicked, if known. */
  messageId?: string;
  /** Transcript byte offset fallback for jumping when messageId is not yet resolved. */
  offset?: number;
  /** whose session it was, of one that is gone */
  ownerId?: number;
}

const KEEP = 400;
/** a task counts as finished only once the agent stays idle this long (it pauses between tool calls) */
const DONE_AFTER_MS = 3000;

const ring: Notice[] = [];
let seq = Date.now();
export const notices = new EventEmitter();
notices.setMaxListeners(1000);

const last = new Map<number, AgentStatus>();
const doneTimers = new Map<number, NodeJS.Timeout>();

export function push(n: Omit<Notice, 'id' | 'at' | 'session'>): Notice | null {
  const row = q.sessionById.get(n.sessionId);
  if (!row) return null;
  const notice: Notice = { id: ++seq, at: Date.now(), session: row.name, ...n };
  ring.push(notice);
  if (ring.length > KEEP) ring.shift();
  notices.emit('notice', notice);
  return notice;
}

/** Find the newly written user prompt message ID in the transcript at or after `afterOffset`. */
async function findUserMessage(sessionId: number, prompt: string, afterOffset: number): Promise<{ messageId?: string; offset?: number }> {
  const live = getLive(sessionId);
  if (!live?.host || live.row.agent === 'bash') return {};
  const file = await live.transcriptPath().catch(() => null);
  if (!file) return {};
  const page = await readPage(live.row.agent, live.host, file, null, 16).catch(() => null);
  if (!page) return {};
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  const target = norm(prompt);
  const candidates = page.items.filter((it) => {
    if (it.role !== 'user') return false;
    const off = Number(it.id.split(':')[0]);
    return Number.isFinite(off) && off >= afterOffset;
  });
  const exact = [...candidates].reverse().find((it) => norm(it.text) === target || norm(it.text).includes(target));
  const hit = exact ?? candidates[candidates.length - 1];
  if (!hit) return {};
  const off = Number(hit.id.split(':')[0]);
  return { messageId: hit.id, offset: Number.isFinite(off) ? off : afterOffset };
}

/** The beginning of the agent's latest reply, for the "finished" notice. */
async function lastReply(sessionId: number): Promise<string> {
  const live = getLive(sessionId);
  if (!live?.host || live.row.agent === 'bash') return '';
  try {
    const file = await live.transcriptPath();
    if (!file) return '';
    const page = await readPage(live.row.agent, live.host, file, null, 8);
    const reply = [...page.items].reverse().find((i) => i.role === 'assistant');
    return reply ? reply.text.replace(/\s+/g, ' ').slice(0, 160) : '';
  } catch {
    return '';
  }
}

hub.on('status', (id: number, status: AgentStatus) => {
  const prev = last.get(id);
  last.set(id, status);
  clearTimeout(doneTimers.get(id));
  doneTimers.delete(id);
  // the first status after (re)start is not news
  if (prev === undefined || prev === 'starting') return;
  if (status === 'waiting' && prev !== 'waiting') {
    // the question itself when there is a menu, else the last lines on screen
    const live = getLive(id);
    const c = live?.choices;
    const text = c ? `${c.question}${c.question ? '：' : ''}${c.options.map((o) => `${o.n}. ${o.label}`).join('  ')}` : (live?.preview.split('\n').filter(Boolean).slice(-3).join(' ') ?? '');
    push({ sessionId: id, kind: 'waiting', title: '需要你确认', text: text.slice(0, 160) });
  } else if (status === 'idle' && (prev === 'busy' || prev === 'waiting')) {
    doneTimers.set(
      id,
      setTimeout(async () => {
        doneTimers.delete(id);
        const live = getLive(id);
        if (live?.status !== 'idle') return;
        // stopped by an error, not done; a project's own alarm for that has told already
        if (live.apiError) {
          if (!live.autoContinueState().alarmSet) push({ sessionId: id, kind: 'waiting', title: '出错停下了', text: live.apiError });
          return;
        }
        push({ sessionId: id, kind: 'done', title: '任务完成', text: await lastReply(id) });
      }, DONE_AFTER_MS),
    );
  } else if (status === 'offline' && prev !== 'offline') {
    push({ sessionId: id, kind: 'offline', title: '主机离线', text: getLive(id)?.error ?? '' });
  } else if (status === 'dead' && prev !== 'dead' && prev !== 'offline') {
    // (agents: exits.ts)
    if (getLive(id)?.row.agent === 'bash') push({ sessionId: id, kind: 'ended', title: '会话已结束', text: '' });
  }
});

hub.on('deletedLater', (row: SessionRow, kept?: string) => {
  const text = `机器恢复了，已接着删完${kept ? `。工作目录里有没提交的改动，或别的会话在用（也可能没能确认），已保留：${kept}` : ''}`;
  console.log(`session ${row.id}: ${text}`);
  push({ sessionId: row.id, ownerId: row.owner_id, kind: 'ended', title: '会话已删除', text });
});

hub.on('autoContinue', async (id: number, info: { prompt: string; attempt: number; maxRetries: number; apiError: string; beforeOffset?: number }) => {
  const count = info.maxRetries > 0 ? `第 ${info.attempt}/${info.maxRetries} 次` : `第 ${info.attempt} 次`;
  const afterOffset = typeof info.beforeOffset === 'number' ? info.beforeOffset : 0;
  // Brief wait so the agent's transcript records the injected prompt and we get its exact messageId.
  let loc: { messageId?: string; offset?: number } = {};
  for (const wait of [600, 1400]) {
    await new Promise((r) => setTimeout(r, wait));
    loc = await findUserMessage(id, info.prompt, afterOffset);
    if (loc.messageId) break;
  }
  const notice = push({
    sessionId: id,
    kind: 'auto',
    title: 'API 错误自动重试',
    text: `已自动发送「${info.prompt.slice(0, 40)}」（${count}）· ${info.apiError.slice(0, 90)}`,
    ...(loc.messageId ? { messageId: loc.messageId } : {}),
    offset: loc.offset ?? afterOffset,
  });
  // If the agent writes the prompt to its log slightly later, backfill messageId in-place for Feed jumps.
  if (notice && !notice.messageId) {
    setTimeout(async () => {
      const late = await findUserMessage(id, info.prompt, afterOffset);
      if (late.messageId) {
        notice.messageId = late.messageId;
        if (late.offset !== undefined) notice.offset = late.offset;
      }
    }, 5000).unref();
  }
});

/** Notices after `after` that this user may see (sessions they can open). */
export function noticesFor(user: UserRow, after = 0, limit = KEEP): Notice[] {
  return ring.filter((n) => n.id > after && visible(user, n)).slice(-limit);
}

export function visible(user: UserRow, n: Notice): boolean {
  const row = q.sessionById.get(n.sessionId);
  return row ? accessOf(user, row) !== 'none' : n.ownerId === user.id;
}
