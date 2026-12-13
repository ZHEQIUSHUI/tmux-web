import type { ChatItem } from './api';
import { store } from './storage';

/** A message sent from this page that hasn't shown up in the agent's log yet. */
export interface Pending {
  key: number;
  text: string;
  sent: boolean;
  at: number;
  /** Transcript byte offset when sent; log items before this offset cannot match this message. */
  afterOffset?: number;
  /** Transcript file identity when sent, so afterOffset is only compared within the same log. */
  log?: string;
  /** Sent, but the agent went quiet without it ever reaching the log: shown with 重发 instead of dropped. */
  lost?: boolean;
}

export const PENDING_MS = 30 * 60 * 1000;

const storageKey = (id: number) => `tw:pending:${id}`;
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
const cleanLines = (s: string) =>
  s
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/^\n+|\n+$/g, '');

const offsetOf = (it: Pick<ChatItem, 'id'>): number => {
  const n = Number(it.id.split(':')[0]);
  return Number.isFinite(n) ? n : 0;
};

/** Parse persisted pending messages for one session, dropping expired or malformed entries. */
export function parsePending(raw: string | null, now = Date.now()): Pending[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    const out: Pending[] = [];
    for (const p of arr) {
      if (!p || typeof p.key !== 'number' || typeof p.text !== 'string' || typeof p.at !== 'number') continue;
      if (now - p.at >= PENDING_MS) continue;
      out.push({
        key: p.key,
        text: p.text,
        // After a reload, an in-flight POST either finished on the server or was aborted; mark as
        // sent so the idle-timeout detector can offer 重发 instead of sticking on "发送中…".
        sent: true,
        at: p.at,
        ...(typeof p.afterOffset === 'number' ? { afterOffset: p.afterOffset } : {}),
        ...(typeof p.log === 'string' ? { log: p.log } : {}),
        ...(p.lost ? { lost: true } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function readPending(id: number, now = Date.now()): Pending[] {
  const list = parsePending(store.get(storageKey(id)), now);
  if (!list.length) store.set(storageKey(id), null);
  return list;
}

export function writePending(id: number, list: Pending[]) {
  store.set(storageKey(id), list.length ? JSON.stringify(list) : null);
}

/** Find needle inside haystack on line boundaries (handles agents merging queued messages with \n). */
function findLineBounded(haystack: string, needle: string, from: number): number {
  if (!needle) return -1;
  let pos = haystack.indexOf(needle, from);
  while (pos !== -1) {
    const beforeOk = pos === 0 || haystack[pos - 1] === '\n';
    const afterPos = pos + needle.length;
    const afterOk = afterPos === haystack.length || haystack[afterPos] === '\n';
    if (beforeOk && afterOk) return pos;
    pos = haystack.indexOf(needle, pos + 1);
  }
  return -1;
}

/** Whether a persisted/pending item could correspond to this transcript user item. */
function eligible(p: Pending, it: ChatItem, log?: string): boolean {
  if (p.afterOffset !== undefined && (!p.log || !log || p.log === log)) {
    return offsetOf(it) >= p.afterOffset;
  }
  if (it.at && it.at < p.at - 60_000) return false;
  return true;
}

const HAS_IMAGE_REF = /\.(png|jpe?g|gif|webp|bmp|svg|avif)\b|!\[/i;

/**
 * Remove pending placeholders whose text has now appeared in arrived user log items.
 * Handles agents (AGY, Claude Code) coalescing multiple queued messages into a single USER_INPUT
 * entry separated by newlines, so every merged message is cleared at once.
 */
export function reconcilePending(
  ps: Pending[],
  items: ChatItem[],
  opts: { log?: string; allowFallback?: boolean } = {},
): Pending[] {
  const users = items.filter((i) => i.role === 'user');
  if (!users.length || !ps.length) return ps;
  let left = [...ps];
  for (const it of users) {
    if (!left.length) break;
    const rawA = cleanLines(it.text);
    const normA = norm(it.text);
    if (!normA) continue;
    let rawCursor = 0;
    const matched = new Set<number>();

    for (let idx = 0; idx < left.length; idx++) {
      const p = left[idx];
      if (!eligible(p, it, opts.log)) continue;
      const rawP = cleanLines(p.text);
      const normP = norm(p.text);
      if (!normP) continue;

      // 1. Complete line-bounded segment (covers both exact single messages and merged queued messages)
      const pos = findLineBounded(rawA, rawP, rawCursor);
      if (pos !== -1) {
        matched.add(idx);
        rawCursor = pos + rawP.length;
        continue;
      }

      // 2. Exact normalized match (whitespace collapsed) or long prefix match (e.g. truncated log entry)
      if (normA === normP) {
        matched.add(idx);
        rawCursor = rawA.length;
        continue;
      }
      if ((it.truncated && normP.length >= 20 && normP.startsWith(normA.slice(0, 200))) || (normP.length >= 200 && normA.startsWith(normP.slice(0, 200)))) {
        matched.add(idx);
        rawCursor = Math.min(rawA.length, rawCursor + rawP.length);
        continue;
      }

      // 3. Truncated merged entry: head of pending message appears at a line boundary
      if (it.truncated && rawP.length >= 40) {
        const head = rawP.slice(0, 120);
        const hpos = rawA.indexOf(head, rawCursor);
        if (hpos !== -1 && (hpos === 0 || rawA[hpos - 1] === '\n')) {
          matched.add(idx);
          rawCursor = hpos + head.length;
          continue;
        }
      }

      // 4. Image attachment rewritten by Claude Code (e.g. path -> "[Image #1]")
      if (/\[Image #\d+\]/.test(it.text) && HAS_IMAGE_REF.test(p.text)) {
        matched.add(idx);
        continue;
      }
    }

    if (matched.size) {
      left = left.filter((_, k) => !matched.has(k));
    } else if (opts.allowFallback) {
      // Live SSE event that matched nothing by text (agent rewrote the prompt): drop oldest eligible sent item.
      const j = left.findIndex((p) => p.sent && eligible(p, it, opts.log));
      if (j >= 0) left = left.filter((_, k) => k !== j);
    }
  }
  return left;
}
