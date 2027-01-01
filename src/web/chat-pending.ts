// Messages on their way: shown as soon as they are sent, gone once the agent's log has them.
import { useEffect, useState } from 'preact/hooks';
import { type ChatItem } from './api';
import { PENDING_MS, readPending, reconcilePending, writePending, type Pending } from './pending';
import { type SendPhase } from './send-queue';

// Messages you sent that the agent's log doesn't show yet (Claude/AGY queue them while working),
// kept per session outside the view and persisted in localStorage so refreshing doesn't lose them.
const pendingStore = new Map<number, Pending[]>();
const pendingSubs = new Map<number, Set<(ps: Pending[]) => void>>();
function freshPending(id: number): Pending[] {
  const cached = pendingStore.get(id);
  const raw = cached ?? readPending(id);
  const list = raw.filter((p) => Date.now() - p.at < PENDING_MS);
  if (list.length) pendingStore.set(id, list);
  else pendingStore.delete(id);
  if (!cached || list.length !== raw.length) writePending(id, list);
  return list;
}

export function updatePending(id: number, f: (ps: Pending[]) => Pending[]) {
  const prev = freshPending(id);
  const next = f(prev);
  if (next === prev) return;
  if (next.length) pendingStore.set(id, next);
  else pendingStore.delete(id);
  writePending(id, next);
  pendingSubs.get(id)?.forEach((fn) => fn(next));
}

export function clearPending(id: number) {
  updatePending(id, (ps) => (ps.length ? [] : ps));
}

export function applySendPhase(sessionId: number, key: number, phase: SendPhase, error?: string, unsure?: boolean) {
  updatePending(sessionId, (ps) =>
    ps.map((p) => {
      if (p.key !== key) return p;
      if (phase === 'queued') return { ...p, queued: true, retrying: false, sent: false, lost: false, error: undefined };
      if (phase === 'sending') return { ...p, queued: false, retrying: false, sent: false, lost: false, error: undefined };
      if (phase === 'retrying') return { ...p, queued: false, retrying: true, sent: false, lost: false, error };
      if (phase === 'sent') return { ...p, queued: false, retrying: false, sent: true, lost: false, error: undefined, at: Date.now() };
      return { ...p, queued: false, retrying: false, sent: false, lost: true, error, unsure };
    }),
  );
}

/**
 * Drop the placeholders of messages that have now shown up in the log. Handles both single and
 * merged multi-message USER_INPUT entries, as well as reload/reconnect reconciliation.
 */
export function arrived(id: number, items: ChatItem[], log?: string, allowFallback = true) {
  if (!items.some((i) => i.role === 'user')) return;
  if (!freshPending(id).length) return;
  updatePending(id, (ps) => reconcilePending(ps, items, { log, allowFallback }));
}

export function usePending(id: number): Pending[] {
  const [ps, setPs] = useState(() => freshPending(id));
  useEffect(() => {
    setPs(freshPending(id));
    let subs = pendingSubs.get(id);
    if (!subs) pendingSubs.set(id, (subs = new Set()));
    subs.add(setPs);
    return () => void subs.delete(setPs);
  }, [id]);
  return ps;
}
