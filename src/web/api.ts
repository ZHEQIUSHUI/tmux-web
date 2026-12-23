export type Status = 'starting' | 'idle' | 'busy' | 'waiting' | 'offline' | 'dead';

export interface Me {
  id: number;
  username: string;
  role: 'admin' | 'member';
  disabled: boolean;
  /** admin only: explicitly enabled cross-account session/host access */
  seeAllSessions: boolean;
  groups: number[];
  /** server-side launch defaults, shown in the new-session dialog */
  defaults?: { codexArgs?: string; agyArgs?: string };
  /** view settings kept on the server for the account, the same on every device */
  prefs?: { recentMin?: number; recentOff?: boolean };
}

export interface AutoContinueConfig {
  enabled: boolean;
  intervalMin: number;
  prompt: string;
  maxRetries: number;
}

export interface AutoContinueState extends AutoContinueConfig {
  apiError: string;
  nextAt: number | null;
  attempts: number;
  lastSentAt: number | null;
  paused: boolean;
}

export interface SessionInfo {
  id: number;
  name: string;
  agent: 'claude' | 'codex' | 'agy' | 'bash';
  cwd: string;
  hostId: number;
  host: string;
  owner: string;
  groupId: number | null;
  share: 'none' | 'view' | 'control';
  adopted: boolean;
  /** launch options passed to claude / codex / agy */
  args?: string;
  /** API-error overnight auto-continue settings */
  autoContinue?: AutoContinueConfig;
  note: string;
  /** exchanges messages with your other agents (`tw send`); how many wait to be typed in here */
  agentMail?: boolean;
  mailWaiting?: number;
  /** your folder for it (folders are personal) */
  folderId: number | null;
  /** taken out of 最近 at this activity time; back once there is newer activity */
  recentHiddenAt: number | null;
  /** creator, or an admin who explicitly enabled cross-account access */
  canManage: boolean;
  /** for adopted sessions: the user's tmux session (and -L socket if not default) */
  tmux: string | null;
  access: 'view' | 'control';
  status: Status;
  /** when the session last did something (ms) */
  activityAt: number;
  /** the conversation's title (Claude Code), '' if none */
  title: string;
}

/** Server-side notification (see docs/API.md) */
export interface Notice {
  id: number;
  at: number;
  sessionId: number;
  session: string;
  kind: 'waiting' | 'done' | 'offline' | 'ended' | 'auto';
  title: string;
  text: string;
}

/** A message from another agent that waits to be typed into a session. */
export interface WaitingMail {
  uid: string;
  from: string;
  text: string;
  at: number;
  why: string;
  /** the two have gone back and forth for long: needs your go-ahead */
  paused: boolean;
}

export interface ChatItem {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'meta';
  text: string;
  tool?: string;
  truncated?: boolean;
  /** when it was written (ms since epoch) */
  at?: number;
  /** sent by another agent, not typed by you (the server's record, not the text's claim) */
  from?: { name: string; id: number | null };
}

export interface Page {
  items: ChatItem[];
  start: number;
  end: number;
  hasMore: boolean;
  pending?: boolean;
  /** the log file was deleted (Claude Code cleans up logs unused for 30 days) */
  gone?: boolean;
  /** which conversation log (changes on /clear) */
  log?: string;
}

export interface HostInfo {
  id: number;
  name: string;
  kind: 'ssh' | 'local';
  address: string;
  port: number;
  user: string;
  ownerId: number | null;
  ok?: boolean;
  error?: string;
  tmux?: string;
  home?: string;
}

export interface CodexProfile {
  name: string;
  mtime: number;
  size: number;
}

export interface Folder {
  id: number;
  name: string;
  note: string;
  position: number;
}

export interface Group {
  id: number;
  name: string;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T = any>(
  method: string,
  url: string,
  body?: unknown,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<T> {
  let ctrl: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let signal = opts?.signal;
  if (opts?.timeoutMs && opts.timeoutMs > 0) {
    ctrl = new AbortController();
    if (signal) {
      if (signal.aborted) ctrl.abort(signal.reason);
      else signal.addEventListener('abort', () => ctrl!.abort(signal!.reason), { once: true });
    }
    signal = ctrl.signal;
    timer = setTimeout(() => ctrl!.abort(new DOMException('请求超时', 'TimeoutError')), opts.timeoutMs);
  }
  try {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 && url !== '/_tw/api/login') window.dispatchEvent(new Event('tw:logout'));
      throw new ApiError(res.status, data.error || `HTTP ${res.status}`);
    }
    return data as T;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
