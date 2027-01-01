// What each conversation had when it was last seen, and fetching those that are likely to be opened next.
import { api, type ChatItem, type Page, type SessionInfo } from './api';
import { MAX_SESSIONS, saveChat } from './chat-store';
import { type ClaudeState } from './agent-state';

/** What a chat view had, so coming back to a session shows it at once (and where you were). */
export interface ChatCache {
  items: ChatItem[];
  page: { start: number; hasMore: boolean; pending: boolean; gone?: boolean };
  /** log offset the live stream continues from */
  end: number;
  at: number;
  /** null = was pinned to the bottom */
  scrollTop: number | null;
  /** the message at the top then, how far into it, and at what size: at another one everything lies elsewhere */
  topAt?: { id: string; part: number; z: number };
  claude: ClaudeState | null;
  /** the session's activity time when this was taken: unchanged activity = still current */
  activityAt: number;
  /** which conversation log the offsets belong to (a /clear starts a new one) */
  log?: string;
}
export const chatCache = new Map<number, ChatCache>();

/** Remember a chat view, in memory and in this browser's storage. */
export function putCache(id: number, c: ChatCache) {
  chatCache.delete(id); // most recently used last
  chatCache.set(id, c);
  if (chatCache.size > MAX_SESSIONS) chatCache.delete(chatCache.keys().next().value!);
  saveChat(id, c);
}
export function dropCache(id: number) {
  chatCache.delete(id);
  saveChat(id, null);
}

export const offsetOf = (it: ChatItem) => Number(it.id.split(':')[0]);
/**
 * A cached view brought up to date with a fresh tail page: the new items appended when the page
 * reaches back to where the cache ended (same conversation), else just the page.
 */
export function joinTail(c: ChatCache | undefined, pg: Page): Pick<ChatCache, 'items' | 'page'> {
  if (c && c.log && pg.log === c.log && pg.start <= c.end && c.items.length)
    return { items: [...c.items, ...pg.items.filter((i) => offsetOf(i) >= c.end)], page: c.page };
  return { items: pg.items, page: { start: pg.start, hasMore: pg.hasMore, pending: !!pg.pending, gone: pg.gone } };
}
export const CACHE_FRESH_MS = 30 * 60 * 1000;

/** A cached view can be shown as is: recent, or nothing happened in the session since. */
export function cacheUsable(c: ChatCache | undefined, activityAt: number): c is ChatCache {
  return !!c && (Date.now() - c.at < CACHE_FRESH_MS || c.activityAt >= activityAt);
}

const prefetching = new Map<number, Promise<void>>();
/**
 * Load a session's latest messages ahead of opening it (the list does this in the background
 * for every session, and again on touch-down), so the chat shows at once instead of "加载中…".
 * Sessions that did nothing since their cached page are skipped.
 */
export function prefetchChat(s: SessionInfo): Promise<void> {
  if (s.agent === 'bash') return Promise.resolve();
  const c = chatCache.get(s.id);
  if (c && c.activityAt >= s.activityAt) return Promise.resolve();
  let p = prefetching.get(s.id);
  if (!p) {
    p = api<Page>('GET', `/_tw/api/sessions/${s.id}/messages?limit=20`)
      .then((pg) => {
        const now = chatCache.get(s.id);
        if (now && now.activityAt >= s.activityAt) return; // the chat view itself got there first
        putCache(s.id, { ...joinTail(now, pg), end: pg.end, at: Date.now(), scrollTop: null, claude: now?.claude ?? null, activityAt: s.activityAt, log: pg.log });
      })
      .catch(() => {})
      .finally(() => prefetching.delete(s.id));
    prefetching.set(s.id, p);
  }
  return p;
}

/** Prefetch sessions a few at a time in the background. Returns a cancel. */
export function prefetchAll(list: SessionInfo[]): () => void {
  let cancelled = false;
  let i = 0;
  // A few at a time: on a fresh page this gets a clicked session warm much sooner than a long
  // serial queue, while still not opening every transcript at once.
  const next = async (): Promise<void> => {
    while (!cancelled) {
      const s = list[i++];
      if (!s) return;
      await prefetchChat(s);
    }
  };
  for (let n = 0; n < Math.min(4, list.length); n++) void next();
  return () => {
    cancelled = true;
  };
}
