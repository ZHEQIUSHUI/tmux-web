import { api, ApiError } from './api';

export type SendPhase = 'queued' | 'sending' | 'retrying' | 'sent' | 'failed';

export interface SendJob {
  sessionId: number;
  key: number;
  clientMsgId: string;
  text: string;
  now?: boolean;
  /** unsure: it may have got there; only the person can tell, and it must not be sent again under the same id */
  onPhase?: (phase: SendPhase, error?: string, unsure?: boolean) => void;
}

export type SendTransport = (
  sessionId: number,
  body: { text: string; now?: boolean; clientMsgId: string },
  signal: AbortSignal,
) => Promise<unknown>;

export interface SendQueueOptions {
  transport?: SendTransport;
  /** Backoff delays (ms) between retries on transient network errors. */
  retryDelaysMs?: number[];
}

const DEFAULT_RETRY_DELAYS = [1500, 3000, 5000, 5000, 5000, 8000, 8000, 8000, 10000, 10000];
const DEFAULT_TIMEOUT_MS = 15_000;

let idSeq = 0;

/** Generate a stable client-side idempotency ID for one user message. */
export function newClientMsgId(): string {
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${rand}-${++idSeq}`;
}

/** Whether a failed POST /input should be retried automatically (network drop, timeout, gateway error). */
export function isRetryableSendError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof ApiError) {
    return err.status === 0 || err.status === 408 || err.status === 502 || err.status === 503 || err.status === 504;
  }
  const name = (err as { name?: string }).name;
  // fetch network failures are TypeError; our request timeout aborts with TimeoutError / AbortError
  return err instanceof TypeError || name === 'TimeoutError' || name === 'AbortError';
}

/** The server can't tell whether the message got there (see serializeInput). */
export const isUnsure = (err: unknown): boolean => err instanceof ApiError && err.code === 'unsure';

interface InternalJob extends SendJob {
  cancelled: boolean;
  attempt: number;
}

interface SessionLane {
  queue: InternalJob[];
  running: boolean;
  activeCtrl: AbortController | null;
  waitTimer: ReturnType<typeof setTimeout> | null;
  wakeWait: (() => void) | null;
}

/**
 * Per-session strict FIFO send queue.
 * - Guarantees at most one in-flight POST /input per session, surviving component unmount/remount.
 * - Retries transient network failures with the SAME clientMsgId so the server deduplicates safely.
 * - Never lets a later message overtake an earlier queued/retrying message.
 */
export class SendQueue {
  private lanes = new Map<number, SessionLane>();
  private transport: SendTransport;
  private retryDelaysMs: number[];

  constructor(opts: SendQueueOptions = {}) {
    this.transport =
      opts.transport ??
      ((sessionId, body, signal) => api('POST', `/_tw/api/sessions/${sessionId}/input`, body, { signal, timeoutMs: DEFAULT_TIMEOUT_MS }));
    this.retryDelaysMs = opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS;
  }

  private laneOf(sessionId: number): SessionLane {
    let lane = this.lanes.get(sessionId);
    if (!lane) {
      lane = { queue: [], running: false, activeCtrl: null, waitTimer: null, wakeWait: null };
      this.lanes.set(sessionId, lane);
    }
    return lane;
  }

  /** Enqueue one message strictly after any earlier unsent messages for the same session. */
  enqueue(job: SendJob): void {
    const lane = this.laneOf(job.sessionId);
    const entry: InternalJob = { ...job, cancelled: false, attempt: 0 };
    const queuedBehind = lane.running || lane.queue.length > 0;
    lane.queue.push(entry);
    if (queuedBehind) entry.onPhase?.('queued');
    if (!lane.running) void this.drain(job.sessionId, lane);
  }

  /** Cancel a queued, in-flight, or retrying message by its pending key. */
  cancel(sessionId: number, key: number): boolean {
    const lane = this.lanes.get(sessionId);
    if (!lane) return false;
    const idx = lane.queue.findIndex((j) => j.key === key);
    if (idx === -1) return false;
    const job = lane.queue[idx];
    job.cancelled = true;
    if (idx === 0) {
      // Currently at the head: abort any active fetch or wake its retry backoff timer.
      lane.activeCtrl?.abort(new DOMException('cancelled', 'CancelledError'));
      this.wake(lane);
    } else {
      lane.queue.splice(idx, 1);
    }
    return true;
  }

  /** Immediately wake a session lane waiting on retry backoff (e.g. when network/SSE reconnects). */
  poke(sessionId?: number): void {
    if (sessionId !== undefined) {
      const lane = this.lanes.get(sessionId);
      if (lane) this.wake(lane);
      return;
    }
    for (const lane of this.lanes.values()) this.wake(lane);
  }

  /** Number of unsent/in-flight jobs for a session. */
  size(sessionId: number): number {
    return this.lanes.get(sessionId)?.queue.length ?? 0;
  }

  private wake(lane: SessionLane) {
    if (lane.waitTimer) {
      clearTimeout(lane.waitTimer);
      lane.waitTimer = null;
    }
    const fn = lane.wakeWait;
    lane.wakeWait = null;
    fn?.();
  }

  private sleep(lane: SessionLane, ms: number): Promise<void> {
    return new Promise((resolve) => {
      lane.wakeWait = resolve;
      lane.waitTimer = setTimeout(() => {
        lane.waitTimer = null;
        lane.wakeWait = null;
        resolve();
      }, ms);
    });
  }

  private async drain(sessionId: number, lane: SessionLane): Promise<void> {
    if (lane.running) return;
    lane.running = true;
    try {
      while (lane.queue.length > 0) {
        const job = lane.queue[0];
        if (job.cancelled) {
          lane.queue.shift();
          continue;
        }
        job.onPhase?.('sending');
        const ctrl = new AbortController();
        lane.activeCtrl = ctrl;
        try {
          const body: { text: string; now?: boolean; clientMsgId: string } = {
            text: job.text,
            clientMsgId: job.clientMsgId,
            ...(job.now ? { now: true } : {}),
          };
          await this.transport(sessionId, body, ctrl.signal);
          lane.activeCtrl = null;
          lane.queue.shift();
          if (!job.cancelled) job.onPhase?.('sent');
        } catch (err: any) {
          lane.activeCtrl = null;
          if (job.cancelled) {
            lane.queue.shift();
            continue;
          }
          const msg = err?.message || '发送失败';
          if (isRetryableSendError(err) && job.attempt < this.retryDelaysMs.length) {
            const delay = this.retryDelaysMs[job.attempt++];
            job.onPhase?.('retrying', msg);
            await this.sleep(lane, delay);
            continue;
          }
          // Non-retryable error or retries exhausted: fail this message AND any messages queued
          // behind it so a later message NEVER overtakes an earlier failed message.
          const rest = lane.queue.splice(0);
          for (let i = 0; i < rest.length; i++) {
            const j = rest[i];
            if (j.cancelled) continue;
            j.onPhase?.('failed', i === 0 ? msg : '前一条消息未发出，请按顺序重发', i === 0 && isUnsure(err));
          }
        }
      }
    } finally {
      lane.running = false;
      lane.activeCtrl = null;
      if (lane.queue.length === 0) this.lanes.delete(sessionId);
    }
  }
}

export const sendQueue = new SendQueue();

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => sendQueue.poke());
}
