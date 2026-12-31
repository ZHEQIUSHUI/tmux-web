import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { config } from './config.js';
import { db, groupIdsOf, q, type Agent, type HostRow, type SessionRow, type Share, type UserRow, freeName } from './db.js';
import { TmuxBackend } from './backend/tmux.js';
import type { PaneStream, PaneTarget, SessionBackend } from './backend/types.js';
import { getHost, mayHaveRun, shq, type Host } from './host.js';
import { HttpError } from './http.js';
import { sessionToken } from './session-token.js';
import { SCROLLBACK, Screen, type AgentStatus, type Choices } from './screen.js';
import { agyTranscript, claudeTranscript, codexThreadOf, codexTranscript, codexUserText, findAgyConversation, findCodexRollout } from './transcript.js';

export const backend: SessionBackend = new TmuxBackend();

const tmuxName = (id: number) => `tw-${id}`;

/** New sessions start in the user's workspace; the host creates it when missing. */
export const DEFAULT_SESSION_CWD = '~/workspace';

export function normalizeSessionCwd(cwd?: string): string {
  return cwd?.trim() || DEFAULT_SESSION_CWD;
}

const INSTALL_HINT: Record<string, string[]> = {
  claude: ['未找到 claude。可以在下面的 shell 里安装：', '  curl -fsSL https://claude.ai/install.sh | bash', '装好后在会话设置里点「重启」。'],
  codex: ['未找到 codex。可以在下面的 shell 里安装：', '  npm install -g @openai/codex', '装好后在会话设置里点「重启」。'],
  agy: ['未找到 agy。请先安装 Antigravity CLI，或确认 ~/.local/bin 在 PATH 中：', '  https://antigravity.google/docs/getting-started', '装好后在会话设置里点「重启」。'],
};

/**
 * When a host enables proxy only per-terminal (e.g. `vpn on`), fresh tmux panes created over SSH
 * have no proxy env vars and `agy` times out authenticating and drops to its login prompt.
 * If no proxy env is already set, inherit proxy vars from another running `agy` of the same user,
 * or from an active local `/etc/vps-proxy/vpn.sh` setup.
 */
const AGY_PROXY_INIT =
  'if [ -z "${https_proxy}${HTTPS_PROXY}${all_proxy}${ALL_PROXY}" ]; then ' +
  'for _p in $(pgrep -u "$(id -u)" -x agy 2>/dev/null); do ' +
  '[ -r "/proc/$_p/environ" ] || continue; ' +
  'while IFS= read -r _kv; do ' +
  'case "$_kv" in http_proxy=*|https_proxy=*|all_proxy=*|no_proxy=*|HTTP_PROXY=*|HTTPS_PROXY=*|ALL_PROXY=*|NO_PROXY=*) export "$_kv" ;; esac; ' +
  'done < <(tr "\\0" "\\n" < "/proc/$_p/environ"); ' +
  '[ -n "${https_proxy}${HTTPS_PROXY}${all_proxy}${ALL_PROXY}" ] && break; ' +
  'done; fi; ' +
  'if [ -z "${https_proxy}${HTTPS_PROXY}${all_proxy}${ALL_PROXY}" ] && [ -r /etc/vps-proxy/vpn.sh ] && systemctl is-active -q vps-proxy 2>/dev/null; then ' +
  '_c=$(cat ~/.config/vps-proxy/cred 2>/dev/null || cat /etc/vps-proxy/cred 2>/dev/null); ' +
  'if [ -n "$_c" ]; then ' +
  'export http_proxy="http://$_c@127.0.0.1:10809" https_proxy="http://$_c@127.0.0.1:10809" all_proxy="socks5h://$_c@127.0.0.1:10808"; ' +
  'export HTTP_PROXY="$http_proxy" HTTPS_PROXY="$https_proxy" ALL_PROXY="$all_proxy"; ' +
  'export no_proxy="localhost,127.0.0.1,::1,10.0.0.0/8,192.168.0.0/16,172.16.0.0/12,.local" NO_PROXY="localhost,127.0.0.1,::1,10.0.0.0/8,192.168.0.0/16,172.16.0.0/12,.local"; ' +
  'fi; fi; ';

/** Prevent mid-task self-updates and headless Linux keyring hangs in AGY sessions. */
const AGY_STABILITY_ENV =
  'export AGY_CLI_DISABLE_AUTO_UPDATE=1; ' +
  'if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1; fi; ';

/**
 * What was typed for the agent and not read when it ended is thrown away, until nothing has come for 0.3 seconds: the
 * shell that comes next would run it.
 */
const DRAIN = 'stty -icanon -echo min 0 time 3 2>/dev/null && head -c 1000000 >/dev/null; stty sane 2>/dev/null; ';

/**
 * The pane's command. It runs in a login shell so the agent sees the same PATH and environment
 * as an interactive login on the host; when the agent exits, a shell stays in the pane.
 */
export function agentCommand(row: SessionRow, resume: boolean, fork = false): string {
  const args = row.args.trim() || (row.agent === 'codex' ? config.codexArgs.trim() : row.agent === 'agy' ? config.agyArgs.trim() : '');
  const extra = args ? ' ' + args : '';
  let cmd = '';
  if (row.agent === 'claude') {
    const id = row.agent_session_id!;
    // fork: continue a copy of a conversation that is still running elsewhere
    const resumeCmd = `claude --resume ${id}${fork ? ' --fork-session' : ''}${extra}`;
    cmd = resume
      ? `if ls "$HOME"/.claude/projects/*/${id}.jsonl >/dev/null 2>&1; then ${resumeCmd}; else claude --session-id ${id}${extra}; fi`
      : `claude --session-id ${id}${extra}`;
  } else if (row.agent === 'codex') {
    // inline, not full screen: what scrolls off stays in the terminal, so it can be scrolled back to
    const inline = /--no-alt-screen\b/.test(args) ? '' : ' --no-alt-screen';
    cmd = resume && row.agent_session_id ? `codex ${fork ? 'fork' : 'resume'} ${row.agent_session_id}${inline}${extra}` : `codex${inline}${extra}`;
  } else if (row.agent === 'agy') {
    cmd = resume && row.agent_session_id ? `agy --conversation ${row.agent_session_id}${extra}` : `agy${extra}`;
  }
  const pathFix = row.agent === 'agy' ? `case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH";; esac; ${AGY_STABILITY_ENV}${AGY_PROXY_INIT}` : '';
  if (cmd) cmd = `${pathFix}if command -v ${row.agent} >/dev/null; then ${cmd}; else printf '%s\\n' ${INSTALL_HINT[row.agent].map(shq).join(' ')}; fi; tmux set-option -t "$TMUX_PANE" @tw_exit $? 2>/dev/null; ${DRAIN}`;
  return `exec bash -lc ${shq(`export LANG="\${LANG:-C.UTF-8}"; ${cmd}exec bash -l`)}`;
}

/**
 * One look at a host: of every pane there, what is in it: only the shell an agent leaves behind ("left"), something
 * else ("run"), or a shell that is just about to start its agent or has just seen it end ("between"). The processes
 * tell, not the screen: what the agent drew last can stay, spinner and all. The shell left behind runs programs of
 * its own while it starts (its profile) and for its prompt: those are in its own process group, what a person starts
 * there never is. Then what memory is left, and "ok" only if all of it was read: on a machine that is out of memory
 * or too slow a part may be missing, which says nothing.
 */
const STATES = `
  function state(p, i, a, starts, ended) {
    if (args[p] !~ /^-?([^ ]*\\/)?(ba|z|da|k|fi)?sh( |$)/) return "run"
    starts = args[p] ~ / -[a-z]*c( |$)/
    if (starts && split(at[p], f, "\\t") && f[2] != "") return "left"
    if (!starts && args[p] !~ /^[^ ]+( --?[a-z]+)*$/) return "run"
    for (i = 1; i <= n[p]; i++) {
      a = kid[p, i]
      if (a ~ /<defunct>$/) continue
      if (starts && a == args[p]) continue
      if (starts && a ~ /^tmux set-option .*@tw_exit/) { ended = 1; continue }
      if (!starts && own[p, i] && a !~ /claude|codex|agy/) continue
      return "run"
    }
    return starts && !ended ? "between" : "left"
  }
  $1 == "P" { if ($3 == "11") { t = $0; sub(/^P [0-9]+ 11 [^ ]+ x[^ ]* x[^ ]* /, "", t); at[$2] = $4 "\\t" substr($5, 2) "\\t" substr($6, 2) "\\t" t }; next }
  $1 == "M" { mem = $2 " " $3; next }
  $1 == "END" { all = 1; next }
  ($1 in at) || ($2 in at) { a = $0; sub(/^ *[0-9]+ +[0-9]+ +[0-9]+ +/, "", a); if ($1 in at) args[$1] = a; if ($2 in at) { kid[$2, ++n[$2]] = a; own[$2, n[$2]] = $3 == $2 } }
  END { if (!all) exit 0; for (p in args) print state(p) "\\t" at[p]; print "mem\\t" mem; print "ok" }`;
const PANE = '#{pane_pid} #{window_active}#{pane_active} $s x#{@tw_exit} x#{@tw_told} #{session_name}';
const LOOK = `{ for s; do tmux -u -L "$s" list-panes -a -F "P ${PANE}" 2>/dev/null; done; awk '/^MemTotal:/ { t = $2 } /^MemAvailable:/ { f = $2 } END { print "M", t, f }' /proc/meminfo 2>/dev/null; ps -Ao pid=,ppid=,pgid=,args= && echo END; } | awk '${STATES}'`;
/**
 * Types into a pane with an agent, if it runs: the text (stdin, $3 names its buffer, '' for none), then the keys.
 * Looked at right before the text and again before the keys, by the same command that types: between a look of its
 * own and the typing the agent could end, and the shell it leaves would run the text. Says "run" if all went in.
 */
const TYPE = `s=$1 n=$2 b=$3; shift 3
t() { tmux -u -L "$s" -f /dev/null "$@"; }
look() {
  l=$(t display-message -p -t "=$n:" "${PANE}") || return 1
  p=\${l%% *}
  is=$({ echo "P $l"; ps -o pid=,ppid=,pgid=,args= -p "$p$(pgrep -P "$p" | sed 's/^/,/' | tr -d '\\n')"; echo END; } | awk '${STATES}' | head -n 1 | cut -f1)
  [ "$is" = run ]
}
no() { [ -z "$b" ] || t delete-buffer -b "$b" 2>/dev/null; echo "\${is:-$none}"; exit 0; }
is= none=unknown
[ -z "$b" ] || t load-buffer -b "$b" - || exit 1
look || no
if [ -n "$b" ]; then
  t paste-buffer -p -d -b "$b" -t "=$n:" || exit 1
  b= none=pasted
  [ $# -gt 0 ] || { echo run; exit 0; }
  sleep 0.1; is=
  look || no
fi
t send-keys -t "=$n:" "$@" && echo run`;
let typedN = 0;
/** Nothing was sent, for sure. */
export const notSent = (e: any) => e instanceof HttpError && e.code === 'gone';

export interface Look {
  left: boolean;
  /** no agent there at this moment, and too early to say more */
  between: boolean;
  /** the agent's exit code, '' if it isn't known */
  exit: string;
  /** someone has been told that it ended */
  told: boolean;
}
/** how much memory each host had left lately, in KB */
const memory = new Map<number, { at: number; total: number; free: number }[]>();
/** At its worst in the last minutes: what was killed for it has given its share back since. */
export const lowestMemory = (hostId: number) => (memory.get(hostId) ?? []).filter((m) => Date.now() - m.at < 3 * 60_000).sort((a, b) => a.free - b.free)[0];

export async function lookAt(host: Host, sockets: string[]): Promise<Map<string, Look> | null> {
  const lines = (await host.shText(LOOK, sockets).catch(() => '')).split('\n').filter(Boolean);
  if (lines.pop() !== 'ok') return null;
  const [total, free] = (lines.pop() ?? '').split('\t')[1]?.split(' ').map(Number) ?? [];
  if (total && free) memory.set(host.row.id, [...(memory.get(host.row.id) ?? []).slice(-9), { at: Date.now(), total, free }]);
  return new Map(
    lines.map((l) => {
      const [state, socket, exit, told, ...name] = l.split('\t');
      return [`${socket}\t${name.join('\t')}`, { left: state === 'left', between: state === 'between', exit, told: !!told }];
    }),
  );
}
const paneKey = (t: PaneTarget) => `${t.socket}\t${t.name}`;

function paneOf(row: SessionRow, host: Host): PaneTarget {
  return { name: row.tmux_name ?? tmuxName(row.id), socket: row.tmux_socket ?? config.tmuxSocket, host };
}

class HostDown extends Error {}

async function readyHost(id: number): Promise<Host> {
  const host = getHost(id);
  if (!host) throw new HostDown('主机已被删除');
  const st = await host.ready();
  if (!st.ok) throw new HostDown(st.error || '主机不可用');
  return host;
}

/** How long a busy agent's conversation may stay still before a missing busy marker counts as idle. */
const STILL_BUSY_MS = 5000;

export interface AutoContinueConfig {
  enabled: boolean;
  /** Minutes to wait after an API error before sending the prompt (1..240, default 30). */
  intervalMin: number;
  /** Prompt sent on API error recovery (default '继续'). */
  prompt: string;
  /** Maximum consecutive auto-retries before pausing (0 = unlimited, default 16). */
  maxRetries: number;
}

export interface AutoContinueState extends AutoContinueConfig {
  /** Detected API error line currently halting the session, or '' if healthy. */
  apiError: string;
  /** Epoch ms when the next auto-continue prompt will fire, or null if not armed. */
  nextAt: number | null;
  /** Consecutive auto-continue sends since the last clean turn or manual input. */
  attempts: number;
  /** Epoch ms of the most recent auto-continue send, or null. */
  lastSentAt: number | null;
  /** True when maxRetries was reached and automatic retries paused. */
  paused: boolean;
  /** A project's member: its settings here rest, the project's alarms see to API errors. */
  inProject: boolean;
  /** One that stopped in a project: is there an alarm for it? */
  alarmSet?: boolean;
}

export const DEFAULT_AUTO_CONTINUE: AutoContinueConfig = {
  enabled: false,
  intervalMin: 30,
  prompt: '继续',
  maxRetries: 16,
};

export function normalizeAutoContinue(raw: unknown, base: AutoContinueConfig = DEFAULT_AUTO_CONTINUE): AutoContinueConfig {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : base.enabled;
  const rawInt = Number(obj.intervalMin);
  const intervalMin = Number.isFinite(rawInt) ? Math.min(240, Math.max(1, Math.round(rawInt))) : base.intervalMin;
  const rawPrompt = typeof obj.prompt === 'string' ? obj.prompt.replace(/\r\n?/g, '\n').trim().slice(0, 500) : base.prompt;
  const prompt = rawPrompt || DEFAULT_AUTO_CONTINUE.prompt;
  const rawMax = Number(obj.maxRetries);
  const maxRetries = Number.isFinite(rawMax) ? Math.min(200, Math.max(0, Math.round(rawMax))) : base.maxRetries;
  return { enabled, intervalMin, prompt, maxRetries };
}

const inProject = (sessionId: number) => !!q.projectMemberBySession.get(sessionId);
function alarmFor(sessionId: number): boolean {
  const m = q.projectMemberBySession.get(sessionId);
  return !!m && q.projectAlarms.all(m.project_id).some((a) => {
    const c = a.is_on && a.cond ? JSON.parse(a.cond) : null;
    return c?.kind === 'error' && (!c.memberId || c.memberId === m.id);
  });
}

export function parseAutoContinue(raw?: string | null): AutoContinueConfig {
  if (!raw) return { ...DEFAULT_AUTO_CONTINUE };
  try {
    return normalizeAutoContinue(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_AUTO_CONTINUE };
  }
}

/** Does the typing of a message, and notes how it went. */
export type Typing = (op: () => Promise<void>) => Promise<void>;
/** the page may come back with a message days later */
/** What has waited longer than this when an agent is started again may be out of date: someone decides on it (mail.ts). */
const OLD_MAIL_MS = 10 * 60_000;
/** Between two looks at what runs: a moment without the agent is nothing yet. */
const BETWEEN_LOOKS_MS = 2000;
const LOOK_EVERY_MS = 30_000;
export const AGENT_NAME = { claude: 'Claude', codex: 'Codex', agy: 'AGY', bash: 'Shell' } as const;
const SENT_KEEP_MS = 7 * 24 * 3600_000;
const unsure = () => new HttpError(409, '发送中途断了，不确定有没有发出，请先看看对话', 'unsure');
const typingNow = new Set<Promise<void>>();
/** What is being typed in at this moment has got in, or `ms` have passed. */
export const typedOut = (ms: number) => Promise.race([Promise.all(typingNow), new Promise((r) => setTimeout(r, ms))]);

/** Runtime state of one session: control-mode stream, mirrored screen, derived status. */
export class LiveSession extends EventEmitter {
  status: AgentStatus = 'starting';
  preview = '';
  /** Claude Code permission mode read from its footer ('' when not shown / not claude) */
  mode = '';
  /** Claude Code says an update is installed and waits for a restart */
  update = false;
  /** background work shown in Claude Code's footer, e.g. "1 shell, 1 monitor" ('' = none) */
  background = '';
  /** the numbered menu on screen while waiting for a decision */
  choices: Choices | null = null;
  /** Claude Code's suggested next message (dim in its input box), '' if none */
  suggestion = '';
  /** when something last happened: the agent's log changed (or, for a shell, the screen did) */
  activityAt = 0;
  /** the conversation's title (Claude Code: /rename, agent name or the generated title) */
  title = '';
  /** activity time the title was last read at */
  titleAt = 0;
  /** log size at the last activity check */
  logSize = 0;
  error = '';
  screen: Screen | null = null;
  private stream: PaneStream | null = null;
  private analyzeTimer: NodeJS.Timeout | null = null;
  private recheckTimer: NodeJS.Timeout | null = null;
  /** the current turn as drawn above the input box, and when it last changed */
  private talk = '';
  private talkAt = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private retries = 0;
  private starting: Promise<void> | null = null;
  private stopped = false;
  /** Per-session FIFO chain so concurrent /input calls never interleave paste-buffer and Enter. */
  private inputTail: Promise<void> = Promise.resolve();
  /** The agent has ended; the shell it left would run what is typed. */
  agentGone = false;
  /** whether that has been looked at since attaching */
  private looked = false;
  private restarting = false;
  /** Detected API error line at the bottom of an idle turn ('' when healthy). */
  apiError = '';
  private acTimer: NodeJS.Timeout | null = null;
  private acRecheckTimer: NodeJS.Timeout | null = null;
  private acNextAt: number | null = null;
  private acAttempts = 0;
  private acLastSentAt: number | null = null;
  private acPaused = false;
  private acDismissedError = '';

  constructor(public row: SessionRow) {
    super();
    this.setMaxListeners(100);
  }

  get host(): Host | null {
    return getHost(this.row.host_id);
  }

  get target(): PaneTarget {
    return paneOf(this.row, this.host!);
  }

  /** An existing tmux session we attached to: its size and lifetime stay the user's. */
  get adopted() {
    return !!this.row.adopted;
  }

  /** Attach to the tmux session, (re)creating it if needed. */
  start(resume: boolean, fork = false): Promise<void> {
    // also a page that opens it, or a retry: what is to go must not come back
    if (goingAway(this.row.id)) return Promise.reject(new HttpError(409, WAITS_TO_GO));
    if (!q.sessionById.get(this.row.id)) return Promise.reject(new HttpError(404, '会话已经删掉了'));
    this.stopped = false;
    this.starting ??= this.doStart(resume, fork).finally(() => (this.starting = null));
    return this.starting;
  }

  /** Nothing is being started any more. */
  async settled() {
    await this.starting?.catch(() => {});
  }

  private async doStart(resume: boolean, fork = false) {
    if (this.stream) return;
    try {
      const host = await readyHost(this.row.host_id);
      let t = paneOf(this.row, host);
      if (!(await backend.has(t)) && this.row.adopted) {
        // the adopted tmux session is gone (e.g. host rebooted): continue it as one of ours
        q.unadopt.run(this.row.id);
        this.row = q.sessionById.get(this.row.id)!;
        t = paneOf(this.row, host);
        resume = true;
        hub.emit('list');
      }
      const there = await backend.has(t);
      if (this.stopped) return;
      if (!there) {
        q.parkMail.run(this.row.id, Date.now() - OLD_MAIL_MS);
        await backend.create(t, {
          cwd: this.row.cwd,
          command: agentCommand(this.row, resume, fork),
          cols: config.defaultCols,
          rows: config.defaultRows,
          term: host.status.term || 'screen-256color',
        });
      }
      if (this.stopped) return;
      this.retries = 0;
      this.error = '';
      this.attach(t);
    } catch (e: any) {
      // host unreachable: show it and keep trying in the background
      if (e instanceof HostDown || e.ssh) {
        this.error = e.message;
        this.setStatus('offline', '');
        this.scheduleRetry();
        return;
      }
      throw e;
    }
  }

  private scheduleRetry() {
    if (this.stopped || this.retryTimer) return;
    const delay = Math.min(60000, 3000 * 2 ** this.retries++);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.start(true).catch((e) => {
        this.error = e.message;
        this.setStatus('dead', '');
      });
    }, delay);
  }

  private attach(t: PaneTarget) {
    const stream = backend.stream(t);
    const screen = new Screen(config.defaultCols, config.defaultRows);
    const early: Buffer[] = [];
    let seeded = false;
    this.looked = false;
    stream.on('data', (buf: Buffer) => {
      if (!seeded) return void early.push(buf);
      screen.write(buf);
      this.emit('data', buf);
      this.scheduleAnalyze();
      // a shell has no log: its screen is the activity (agents: see pollActivity)
      if (this.row.agent === 'bash') this.touch(Date.now());
    });
    // someone resized the window (e.g. the user's own terminal on an adopted session): follow it
    stream.on('layout', () => {
      backend
        .capture(t)
        .then((cap) => {
          if (this.screen !== screen || (cap.cols === screen.cols && cap.rows === screen.rows)) return;
          screen.resize(cap.cols, cap.rows);
          this.emit('size', cap.cols, cap.rows);
        })
        .catch(() => {});
    });
    stream.on('exit', () => {
      if (this.stream !== stream) return;
      this.stream = null;
      this.screen?.dispose();
      this.screen = null;
      this.emit('exit');
      if (!this.stopped) this.onStreamLost(t);
    });
    this.stream = stream;
    this.screen = screen;
    // (started again after it had ended)
    if (this.status === 'dead') this.setStatus('starting', '');
    backend
      .capture(t, SCROLLBACK)
      .then((cap) => {
        screen.seed(cap);
        for (const b of early) screen.write(b);
      })
      .catch(() => {})
      .finally(async () => {
        seeded = true;
        // first, so that one that ended long ago isn't said to work, and then to have ended just now
        await Promise.race([
          this.isGone().then(async () => {
            if (!this.maybeGone()) return;
            await new Promise((r) => setTimeout(r, BETWEEN_LOOKS_MS + 100));
            await this.isGone();
          }),
          new Promise((r) => setTimeout(r, 8000).unref()),
        ]);
        if (this.screen !== screen) return;
        this.looked = true;
        this.scheduleAnalyze();
        hub.emit('attached', this.row.id);
      });
  }

  /** The control client went away: the session ended, or only the connection to the host did. */
  private async onStreamLost(t: PaneTarget) {
    try {
      if (await backend.has(t)) {
        // connection dropped but tmux is still running there: reattach
        this.setStatus('starting', '');
        this.scheduleRetry();
      } else {
        this.ended = { at: Date.now(), seen: true };
        this.setStatus('dead', '');
        hub.emit('agentGone', this.row.id);
      }
    } catch (e: any) {
      this.error = e.message;
      this.setStatus('offline', '');
      this.scheduleRetry();
    }
  }

  /** Looks whether the agent still runs. Where that can't be told, what was known stays. */
  async isGone(): Promise<boolean> {
    if (this.row.agent === 'bash' || !this.host || !this.stream) return false;
    const { stream, target } = this;
    for (let i = 0; ; i++) {
      const look = (await lookAt(this.host, [target.socket]))?.get(paneKey(target));
      if (!look || this.stream !== stream) return this.agentGone;
      this.noteLook(look);
      // over in a moment; if it isn't, there is still no agent to take anything
      if (!look.between || i === 5) return look.left || look.between;
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  /** Its status with the processes looked at just now: for what is refused while it is at work. */
  async nowStatus(): Promise<AgentStatus> {
    await this.isGone();
    if (this.maybeGone()) {
      await new Promise((r) => setTimeout(r, BETWEEN_LOOKS_MS + 100));
      await this.isGone();
    }
    return this.status;
  }

  /** when it was first seen to have ended, 0 while it runs */
  private leftAt = 0;
  private seenRunning = false;
  /** Of one that has ended: when that was found, and whether it was seen running before. */
  ended: { at: number; seen: boolean } | null = null;
  /** Seen once to have ended: the next look tells. */
  maybeGone = () => this.leftAt > 0 && !this.agentGone;

  /** It has ended once two looks in a row say so. */
  noteLook(look: Look) {
    if (this.restarting || look.between) return;
    if (!look.left) {
      this.leftAt = 0;
      this.seenRunning = true;
      if (!this.agentGone) return;
      // someone started it again in that shell
      this.agentGone = false;
      this.ended = null;
      this.forgetEnd();
      q.parkMail.run(this.row.id, Date.now() - OLD_MAIL_MS);
      this.scheduleAnalyze();
      return void hub.emit('list');
    }
    if (this.agentGone) return;
    if (!this.leftAt) return void (this.leftAt = Date.now());
    if (Date.now() - this.leftAt < BETWEEN_LOOKS_MS) return;
    this.agentGone = true;
    this.ended = { at: this.leftAt, seen: this.seenRunning };
    this.choices = null;
    this.suggestion = '';
    this.background = '';
    this.setStatus('dead', '');
    // 0, or Ctrl+C: it was ended in the usual way, by the person
    if (!look.told && look.exit !== '0' && look.exit !== '130') hub.emit('agentGone', this.row.id);
    hub.emit('list');
  }

  /** Kept in tmux with the pane it is about, so that it is said once, also after a restart of this service. */
  toldOfEnd() {
    if (this.agentGone) void this.host?.shText('tmux -L "$1" set-option -t "=$2:" @tw_told 1', [this.target.socket, this.target.name]).catch(() => {});
  }
  private forgetEnd() {
    return this.host?.shText('tmux -L "$1" set-option -u -t "=$2:" @tw_told \\; set-option -u -t "=$2:" @tw_exit', [this.target.socket, this.target.name]).catch(() => {});
  }

  private goneError = () => new HttpError(409, `${AGENT_NAME[this.row.agent]} 已退出，窗口里只剩命令行，没有发出去。先重启它`, 'gone');

  /** Before anything is typed for the agent: in the shell it leaves behind it would run as a command. */
  async mustRun(): Promise<void> {
    if (await this.isGone()) throw this.goneError();
  }

  private scheduleAnalyze() {
    if (this.analyzeTimer || !this.looked) return;
    this.analyzeTimer = setTimeout(async () => {
      this.analyzeTimer = null;
      if (!this.screen) return;
      await this.screen.flush();
      if (!this.screen) return;
      if (this.agentGone) return this.setStatus('dead', '');
      const { status, preview, mode, update, background, choices, suggestion: suggested, explicitIdle, apiError, talk } = this.screen.analyze();
      if (talk !== this.talk) {
        this.talk = talk;
        this.talkAt = Date.now();
      }
      // a turn that is still held busy (holdBusy) has no suggestion yet; explicit idle (e.g. AGY's "? for shortcuts") drops busy right away
      const st = explicitIdle ? 'idle' : this.holdBusy(status);
      const suggestion = st === 'idle' ? suggested : '';
      const choicesKey = JSON.stringify(choices);
      const metaChanged = mode !== this.mode || update !== this.update || background !== this.background || choicesKey !== JSON.stringify(this.choices) || suggestion !== this.suggestion;
      if (metaChanged) {
        this.suggestion = suggestion;
        this.mode = mode;
        this.update = update;
        this.background = background;
        this.choices = choices;
      }
      const prevStatus = this.status;
      const prevPreview = this.preview;
      this.status = st;
      this.preview = preview;
      const acChanged = this.handleAutoContinue(st, st === 'idle' ? apiError : '');
      if (st !== prevStatus) {
        this.emit('status', st);
        hub.emit('status', this.row.id, st);
      }
      if (metaChanged || st !== prevStatus || preview !== prevPreview || acChanged) {
        this.emit('state', this.stateView());
      }
    }, 250);
  }

  /**
   * A narrow window cuts "esc to interrupt" off Claude Code's footer, and a long reply can push the
   * spinner off screen: while the conversation keeps changing, a turn that was running still is.
   * Not the whole screen: the timers of background agents below the input box tick for hours after it.
   */
  private holdBusy(status: AgentStatus): AgentStatus {
    if (status !== 'idle' || this.status !== 'busy') return status;
    const quiet = Date.now() - this.talkAt;
    if (quiet >= STILL_BUSY_MS) return status;
    if (!this.recheckTimer)
      this.recheckTimer = setTimeout(() => {
        this.recheckTimer = null;
        this.scheduleAnalyze();
      }, STILL_BUSY_MS - quiet + 50).unref();
    return 'busy';
  }

  private setStatus(status: AgentStatus, preview: string) {
    const changed = status !== this.status;
    const previewChanged = preview !== this.preview;
    this.status = status;
    this.preview = preview;
    if (status !== 'idle') this.handleAutoContinue(status, '');
    if (changed) {
      this.emit('status', status);
      hub.emit('status', this.row.id, status);
    }
    if (changed || previewChanged) this.emit('state', this.stateView());
  }

  /** Record activity; tell the sidebars when it moves noticeably. */
  touch(at: number) {
    if (at <= this.activityAt) return;
    const notable = at - this.activityAt > 5000;
    this.activityAt = at;
    if (notable) hub.emit('activity', this.row.id, at);
  }

  /** As it applies now. In a project it is off, whatever is set: what is set is kept for when it leaves. */
  private acConfig(): AutoContinueConfig {
    const cfg = parseAutoContinue(this.row.auto_continue);
    return inProject(this.row.id) ? { ...cfg, enabled: false } : cfg;
  }

  autoContinueState(): AutoContinueState {
    return {
      ...this.acConfig(),
      inProject: inProject(this.row.id),
      ...(this.apiError && { alarmSet: alarmFor(this.row.id) }),
      apiError: this.apiError,
      nextAt: this.acNextAt,
      attempts: this.acAttempts,
      lastSentAt: this.acLastSentAt,
      paused: this.acPaused,
    };
  }

  private clearAcTimers() {
    if (this.acTimer) {
      clearTimeout(this.acTimer);
      this.acTimer = null;
    }
    if (this.acRecheckTimer) {
      clearTimeout(this.acRecheckTimer);
      this.acRecheckTimer = null;
    }
  }

  /**
   * Update API-error auto-continue watchdog whenever screen status / detected API error changes.
   * Strict invariants:
   * - Never arms unless status === 'idle' AND an explicit API error sits at the bottom of the turn.
   * - Immediately cancels any armed countdown if the agent auto-reconnects (becomes 'busy'/'waiting').
   * - Resets attempts to 0 once a turn finishes cleanly without an API error.
   */
  handleAutoContinue(status: AgentStatus, detectedError: string): boolean {
    if (this.row.agent === 'bash') return false;
    const before = `${this.apiError}|${this.acNextAt}|${this.acAttempts}|${this.acPaused}`;
    if (status !== 'idle') {
      this.apiError = '';
      this.acDismissedError = '';
      this.clearAcTimers();
      this.acNextAt = null;
      return `${this.apiError}|${this.acNextAt}|${this.acAttempts}|${this.acPaused}` !== before;
    }
    if (!detectedError) {
      // Clean idle completion (or healthy standby): reset everything and never auto-send.
      this.apiError = '';
      this.acDismissedError = '';
      this.acAttempts = 0;
      this.acPaused = false;
      this.clearAcTimers();
      this.acNextAt = null;
      return `${this.apiError}|${this.acNextAt}|${this.acAttempts}|${this.acPaused}` !== before;
    }
    this.apiError = detectedError;
    this.armAutoContinue();
    return `${this.apiError}|${this.acNextAt}|${this.acAttempts}|${this.acPaused}` !== before;
  }

  private armAutoContinue() {
    const cfg = this.acConfig();
    if (!cfg.enabled || this.row.agent === 'bash' || !this.alive || this.status !== 'idle' || !this.apiError) {
      if (this.acTimer) {
        clearTimeout(this.acTimer);
        this.acTimer = null;
      }
      this.acNextAt = null;
      return;
    }
    if (this.acDismissedError && this.acDismissedError === this.apiError) {
      if (this.acTimer) {
        clearTimeout(this.acTimer);
        this.acTimer = null;
      }
      this.acNextAt = null;
      return;
    }
    if (cfg.maxRetries > 0 && this.acAttempts >= cfg.maxRetries) {
      this.acPaused = true;
      if (this.acTimer) {
        clearTimeout(this.acTimer);
        this.acTimer = null;
      }
      this.acNextAt = null;
      return;
    }
    this.acPaused = false;
    if (this.acTimer) return;
    const delayMs = cfg.intervalMin * 60_000;
    this.acNextAt = Date.now() + delayMs;
    this.acTimer = setTimeout(() => void this.fireAutoContinue(false), delayMs).unref();
  }

  /** Re-verify screen state at fire time, then send the configured recovery prompt. */
  async fireAutoContinue(manualNow = false): Promise<boolean> {
    if (this.acTimer) {
      clearTimeout(this.acTimer);
      this.acTimer = null;
    }
    this.acNextAt = null;
    const cfg = this.acConfig();
    if ((!manualNow && !cfg.enabled) || !this.alive || !this.screen || this.row.agent === 'bash') {
      this.emit('state', this.stateView());
      return false;
    }
    await this.screen.flush();
    if (!this.screen) return false;
    const snap = this.screen.analyze();
    // Final safety gate: abort if the agent resumed working, is waiting on a menu, or recovered cleanly.
    if (snap.status !== 'idle' || !snap.apiError) {
      this.handleAutoContinue(snap.status, snap.apiError);
      this.emit('state', this.stateView());
      return false;
    }
    // Never stomp on text the user is currently typing into the TUI input box.
    if (!manualNow && this.screen.hasPromptInput()) {
      this.armAutoContinue();
      this.emit('state', this.stateView());
      return false;
    }
    // Snapshot transcript byte offset right before sending so the auto-continue notice can jump straight to this prompt.
    let beforeOffset = 0;
    if (this.host) {
      const file = await this.transcriptPath().catch(() => null);
      if (file) {
        beforeOffset = await this.host
          .readTail(file, 0)
          .then((t) => t.size)
          .catch(() => 0);
      }
    }
    let joined = false;
    try {
      await this.serializeInput(undefined, async () => {
        if (!this.alive) return;
        // it became a project's member while this waited for its turn
        if ((joined = inProject(this.row.id))) return;
        await this.clearPromptInput();
        await this.typeIn(cfg.prompt, ['Enter']);
        await this.confirmSubmitted(['Enter']);
      });
    } catch (e: any) {
      console.warn(`session ${this.row.id}: auto-continue send failed: ${e?.message || e}`);
      if (!manualNow) this.armAutoContinue();
      this.emit('state', this.stateView());
      return false;
    }
    if (joined) {
      this.emit('state', this.stateView());
      return false;
    }
    this.acAttempts++;
    this.acLastSentAt = Date.now();
    this.acDismissedError = '';
    hub.emit('autoContinue', this.row.id, {
      prompt: cfg.prompt,
      attempt: this.acAttempts,
      maxRetries: cfg.maxRetries,
      apiError: snap.apiError,
      beforeOffset,
    });
    this.emit('state', this.stateView());
    // If the agent fails instantly without staying busy long enough to flip status, re-check after 15s
    // and schedule the next interval if the API error is still sitting on screen.
    if (this.acRecheckTimer) clearTimeout(this.acRecheckTimer);
    this.acRecheckTimer = setTimeout(async () => {
      this.acRecheckTimer = null;
      if (!this.screen || !this.alive) return;
      await this.screen.flush();
      if (!this.screen) return;
      const after = this.screen.analyze();
      if (this.handleAutoContinue(after.status, after.status === 'idle' ? after.apiError : '')) {
        this.emit('state', this.stateView());
      }
    }, 15_000).unref();
    return true;
  }

  /** Cancel any pending auto-continue timer and reset consecutive retry state on manual user input. */
  /** when the person last pressed a key here (ms) */
  typedAt = 0;

  onUserInput() {
    this.typedAt = Date.now();
    this.humanWasHere();
    const changed = this.acNextAt !== null || this.acAttempts > 0 || this.acPaused || !!this.acDismissedError;
    this.clearAcTimers();
    this.acNextAt = null;
    this.acAttempts = 0;
    this.acPaused = false;
    this.acDismissedError = '';
    if (changed) this.emit('state', this.stateView());
  }

  /** Dismiss the currently armed auto-continue countdown for this specific error occurrence. */
  cancelAutoContinuePending() {
    this.clearAcTimers();
    this.acNextAt = null;
    this.acDismissedError = this.apiError;
    this.emit('state', this.stateView());
  }

  /** Persist and immediately apply updated auto-continue settings (no session restart needed). */
  setAutoContinue(patch: unknown): AutoContinueConfig {
    const prev = parseAutoContinue(this.row.auto_continue);
    const next = normalizeAutoContinue(patch, prev);
    const json = JSON.stringify(next);
    q.setAutoContinue.run(json, this.row.id);
    this.row.auto_continue = json;
    this.clearAcTimers();
    this.acNextAt = null;
    this.acPaused = false;
    this.acDismissedError = '';
    if (next.enabled && this.status === 'idle' && this.apiError) {
      this.armAutoContinue();
    }
    this.emit('state', this.stateView());
    hub.emit('list');
    return next;
  }

  /** It joined a project or left one: what was planned is off; on its own again, it goes by its own settings, from the start. */
  membershipChanged() {
    this.clearAcTimers();
    this.acNextAt = null;
    this.acAttempts = 0;
    this.acPaused = false;
    this.acDismissedError = '';
    this.armAutoContinue();
    this.emit('state', this.stateView());
  }

  /** An alarm of its project was set or taken off: the page says whether there is one while it is stopped. */
  alarmsChanged() {
    if (this.apiError) this.emit('state', this.stateView());
  }

  stateView() {
    return {
      status: this.status,
      preview: this.preview,
      error: this.error,
      mode: this.mode,
      update: this.update,
      background: this.background,
      choices: this.choices,
      suggestion: this.suggestion,
      autoContinue: this.row.agent === 'bash' ? undefined : this.autoContinueState(),
    };
  }

  /**
   * Restart only the claude / agy process in the pane (e.g. after an update or changing launch args),
   * keeping the tmux session and the conversation: stop it, then resume in the shell behind it.
   */
  async restartAgent(force = false, newArgs?: string): Promise<void> {
    // for a moment there is only the shell, which is as it should be
    this.restarting = true;
    try {
      await this.restartInPane(force, newArgs);
    } finally {
      await this.forgetEnd();
      this.leftAt = 0;
      this.restarting = false;
    }
  }

  private async restartInPane(force: boolean, newArgs?: string): Promise<void> {
    if (this.row.agent !== 'claude' && this.row.agent !== 'agy') throw new Error('只有 Claude 和 AGY 会话支持');
    // restarting ends Claude's background shells and monitors: only when asked to explicitly
    if (this.background && !force) throw Object.assign(new Error(`会话有后台任务在运行（${this.background}），重启会结束它们`), { code: 'BACKGROUND' });
    const host = this.host;
    if (!host || !this.stream) throw new Error('会话未连接');
    // once it is known to run here: if it doesn't, nothing has changed
    const keepArgs = () => {
      if (newArgs !== undefined) {
        const cleaned = newArgs.replace(/[\r\n]/g, ' ').trim().slice(0, 500);
        db.prepare('update sessions set args = ? where id = ?').run(cleaned, this.row.id);
        this.row.args = cleaned;
        hub.emit('list');
      }
    };
    const t = this.target;
    if (this.row.agent === 'agy') {
      const out = await host.shText(
        `pp=$(tmux -u -L "$1" display-message -p -t "=$2:" '#{pane_pid}') || exit 3; ` +
          `cp=; for p in $pp $(pgrep -P "$pp" 2>/dev/null); do [ "$(ps -o comm= -p "$p" 2>/dev/null)" = agy ] && { cp=$p; break; }; done; ` +
          `[ -n "$cp" ] || { echo NOAGY; exit 0; }; ` +
          `sid=; for f in /proc/$cp/fd/*; do l=$(readlink "$f" 2>/dev/null) || continue; ` +
          `case "$l" in */antigravity-cli/presence/*.lock) sid=\${l##*/}; sid=\${sid%.lock}; break;; esac; done; ` +
          `if [ -z "$sid" ]; then for f in /proc/$cp/fd/*; do l=$(readlink "$f" 2>/dev/null) || continue; ` +
          `case "$l" in */antigravity-cli/conversations/*.db) sid=\${l##*/}; sid=\${sid%.db}; break;; esac; done; fi; ` +
          `printf 'SID %s\\n' "$sid"; ` +
          `if [ -r /proc/$cp/cmdline ]; then tr '\\0' '\\n' < /proc/$cp/cmdline; else ps -o args= -p "$cp" | tr ' ' '\\n'; fi; ` +
          `kill -TERM "$cp"; i=0; while kill -0 "$cp" 2>/dev/null && [ $i -lt 40 ]; do sleep 0.2; i=$((i+1)); done; ` +
          `kill -0 "$cp" 2>/dev/null && kill -KILL "$cp"; true`,
        [t.socket, t.name],
      );
      if (out.startsWith('NOAGY')) throw new HttpError(404, '窗格里没有在运行的 agy');
      keepArgs();
      const [sidLine, , ...argv] = out.split('\n').filter((l, i) => i === 0 || l !== '');
      const sid = sidLine.replace(/^SID\s*/, '').trim() || this.row.agent_session_id;
      const keep: string[] = [];
      if (newArgs === undefined) {
        for (let i = 0; i < argv.length; i++) {
          const a = argv[i];
          if (a === '--conversation' || a === '-r' || a === '--resume' || a === '-i' || a === '--prompt-interactive') {
            if (argv[i + 1] && !argv[i + 1].startsWith('-')) i++;
            continue;
          }
          if (a === '--continue' || a === '-c' || a.startsWith('--conversation=') || a.startsWith('--resume=')) continue;
          keep.push(a);
        }
      }
      const pick = sid && /^[0-9a-f-]{36}$/.test(sid) ? ['--conversation', sid] : [];
      const baseCmd = ['agy', ...pick, ...keep].map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : shq(a))).join(' ');
      const extra = newArgs !== undefined ? this.row.args.trim() || (this.row.adopted ? '' : config.agyArgs.trim()) : '';
      const cmd = extra ? `${baseCmd} ${extra}` : baseCmd;
      if (sid && sid !== this.row.agent_session_id) {
        q.setTranscript.run(sid, null, this.row.id);
        this.row.agent_session_id = sid;
        this.row.transcript_path = null;
      }
      await new Promise((r) => setTimeout(r, 400));
      await backend.keys(t, ['C-u']);
      this.write(cmd + '\r');
      this.update = false;
      this.emit('state', this.stateView());
      const until = Date.now() + 25_000;
      await new Promise((r) => setTimeout(r, 800));
      while (Date.now() < until) {
        await this.screen?.flush();
        if (!this.screen || this.screen.claudeReady(cmd.slice(0, 40)) || this.status === 'waiting') break;
        await new Promise((r) => setTimeout(r, 300));
      }
      return;
    }
    const out = await host.shText(
      `pp=$(tmux -u -L "$1" display-message -p -t "=$2:" '#{pane_pid}') || exit 3; ` +
        `cp=; for p in $pp $(pgrep -P "$pp" 2>/dev/null); do [ "$(ps -o comm= -p "$p" 2>/dev/null)" = claude ] && { cp=$p; break; }; done; ` +
        `[ -n "$cp" ] || { echo NOCLAUDE; exit 0; }; ` +
        `sid=$(sed -n 's/.*"sessionId" *: *"\\([0-9a-f-]*\\)".*/\\1/p' "$HOME/.claude/sessions/$cp.json" 2>/dev/null | head -n1); ` +
        `printf 'SID %s\\n' "$sid"; ` +
        // the original argv, one per line (Linux /proc; elsewhere fall back to ps)
        `if [ -r /proc/$cp/cmdline ]; then tr '\\0' '\\n' < /proc/$cp/cmdline; else ps -o args= -p "$cp" | tr ' ' '\\n'; fi; ` +
        `kill -TERM "$cp"; i=0; while kill -0 "$cp" 2>/dev/null && [ $i -lt 40 ]; do sleep 0.2; i=$((i+1)); done; ` +
        `kill -0 "$cp" 2>/dev/null && kill -KILL "$cp"; true`,
      [t.socket, t.name],
    );
    if (out.startsWith('NOCLAUDE')) throw new HttpError(404, '窗格里没有在运行的 claude');
    keepArgs();
    const [sidLine, , ...argv] = out.split('\n').filter((l, i) => i === 0 || l !== '');
    const sid = sidLine.replace(/^SID\s*/, '').trim() || this.row.agent_session_id;
    // keep the user's options, drop the ones that pick a conversation
    const keep: string[] = [];
    if (newArgs === undefined) {
      for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--resume' || a === '-r' || a === '--session-id') {
          if (argv[i + 1] && !argv[i + 1].startsWith('-')) i++;
          continue;
        }
        if (a === '--continue' || a === '-c' || a === '--fork-session' || a.startsWith('--resume=') || a.startsWith('--session-id=')) continue;
        keep.push(a);
      }
    }
    // a conversation without any message yet has no log, and --resume would fail on it
    const hasLog = sid ? !!(await claudeTranscript(host, sid).catch(() => null)) : false;
    const pick = sid ? (hasLog ? ['--resume', sid] : ['--session-id', sid]) : [];
    const baseCmd = ['claude', ...pick, ...keep].map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : shq(a))).join(' ');
    const extra = newArgs !== undefined ? this.row.args.trim() : '';
    const cmd = extra ? `${baseCmd} ${extra}` : baseCmd;
    if (sid && sid !== this.row.agent_session_id) {
      q.setTranscript.run(sid, null, this.row.id);
      this.row.agent_session_id = sid;
      this.row.transcript_path = null;
    }
    // give the shell a moment to come back to its prompt, then type the command
    await new Promise((r) => setTimeout(r, 400));
    await backend.keys(t, ['C-u']);
    this.write(cmd + '\r');
    this.update = false;
    this.emit('state', this.stateView());
    // answer once Claude is back (its input box, or a question it asks on start), so the page's
    // "重启中…" ends when it is really ready; a slow start just ends the wait
    const until = Date.now() + 25_000;
    await new Promise((r) => setTimeout(r, 800));
    while (Date.now() < until) {
      await this.screen?.flush();
      if (!this.screen || this.screen.claudeReady(cmd.slice(0, 40)) || this.status === 'waiting') break;
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  get alive() {
    return !!this.stream;
  }

  /**
   * Run one input operation strictly sequentially for this session so two overlapping requests
   * (e.g. mobile network retries or multiple tabs) can never interleave paste-buffer and Enter.
   *
   * With a clientMsgId, a retry of what already got in is not typed again, also after a restart. `fn` does its
   * typing inside `typing`: if that breaks off with no telling whether it got there, neither this attempt nor a
   * retry types it again. It says so, and the person decides (the page then sends with a new id).
   */
  serializeInput(clientMsgId: string | undefined, fn: (markSent: () => void, typing: Typing) => Promise<void>): Promise<{ dedup: boolean }> {
    const id = clientMsgId?.trim() || '';
    const note = (state: 'typing' | 'sent') => void (id && q.noteSentMsg.run(this.row.id, id, state, Date.now()));
    const run = async (): Promise<{ dedup: boolean }> => {
      if (id) {
        const since = Date.now() - SENT_KEEP_MS;
        q.purgeSentMsgs.run(since);
        const prev = q.sentMsg.get(this.row.id, id, since);
        if (prev?.state === 'sent') return { dedup: true };
        if (prev) throw unsure();
      }
      let marked = false;
      const markSent = () => {
        if (!marked) note('sent');
        marked = true;
      };
      const typing: Typing = async (op) => {
        note('typing');
        const going = op();
        const done = going.then(() => {}, () => {});
        typingNow.add(done);
        try {
          await going;
          markSent();
        } catch (e: any) {
          if (id && mayHaveRun(e)) throw unsure();
          if (id) q.dropSentMsg.run(this.row.id, id);
          throw e;
        } finally {
          typingNow.delete(done);
        }
      };
      await fn(markSent, typing);
      markSent();
      return { dedup: false };
    };
    const next = this.inputTail.then(run, run);
    this.inputTail = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  /**
   * Before typing into Claude Code from the web page: if its input box already holds text
   * (a half-typed draft, or a prompt an interrupt put back), clear it so ours isn't appended.
   * Esc twice clears a non-empty box (it never exits Claude; on an empty box it would open
   * /rewind, which is why we check first). Not while it is working or showing a menu.
   */
  async clearPromptInput(): Promise<void> {
    if ((this.row.agent !== 'claude' && this.row.agent !== 'agy') || !this.screen || this.status === 'busy' || this.status === 'waiting') return;
    await this.screen.flush();
    if (!this.screen?.hasPromptInput()) return;
    await this.typeIn(null, ['Escape']);
    await new Promise((r) => setTimeout(r, 120));
    await this.typeIn(null, ['Escape']);
    await new Promise((r) => setTimeout(r, 150));
  }

  /**
   * Enter in an empty input box sends the agent's dimmed suggestion. A key pressed on the page must not do that
   * unseen (it may be meant for a menu that has just closed): refused, saying what it would have sent.
   */
  async refuseHint(): Promise<void> {
    if (this.row.agent === 'bash' || !this.screen) return;
    await this.screen.flush();
    const hint = this.screen?.analyze().suggestion;
    if (hint) throw new HttpError(409, `没有按回车：输入框是空的，按下去会把灰色建议「${hint.slice(0, 80)}」发出去。想发它就点「补全」，看过再发送`);
  }

  /** Text (null: none) and then keys into the agent; into nothing else: see TYPE. */
  async typeIn(text: string | null, keys: string[]): Promise<void> {
    const t = this.target;
    if (this.row.agent === 'bash') return text === null ? backend.keys(t, keys) : keys.length ? backend.submit(t, text, keys) : backend.paste(t, text);
    for (let i = 0; ; i++) {
      const said = (await t.host.sh(TYPE, [t.socket, t.name, text === null ? '' : `tw-in-${process.pid}-${Date.now()}-${++typedN}`, ...keys], text ?? undefined)).toString('utf8').trim();
      if (said === 'run') return;
      // tmux didn't answer: its socket may be gone, which this mends
      if (said === 'unknown' && !i && (await backend.has(t))) continue;
      if (said === 'unknown' || said === 'pasted') throw new HttpError(409, `没能确认它还在运行，没有发出去${said === 'pasted' ? '，字可能留在它的输入框里' : ''}，请再试一次`, 'gone');
      void this.isGone().catch(() => {});
      throw this.goneError();
    }
  }

  /** Type a message in and send it (inside serializeInput). `now`: into the turn that is running, not behind it. */
  async submitText(text: string, now: boolean, typing: Typing): Promise<void> {
    // Claude Code's Ctrl+X Ctrl+S: into the conversation right away, not queued behind the current turn.
    // AGY: Enter queues the prompt, then Alt+M ("alt+m to send immediately") dispatches it immediately.
    const keys = now && this.row.agent === 'claude' ? ['C-x', 'C-s'] : ['Enter'];
    await typing(() => this.typeIn(text, keys));
    await this.confirmSubmitted(keys);
    if (now && this.row.agent === 'agy') {
      await new Promise((r) => setTimeout(r, 140));
      await this.typeIn(null, ['M-m']);
    }
  }

  /**
   * After a message and Enter went into Claude Code / AGY: if the text still sits in its input box
   * (the Enter came before the TUI had taken the paste in, and became a new line), press Enter again,
   * so it isn't left there unsent (and cleared by the next message). Not over a menu.
   */
  async confirmSubmitted(keys = ['Enter']): Promise<void> {
    if ((this.row.agent !== 'claude' && this.row.agent !== 'agy') || !this.screen) return;
    for (const wait of [400, 700, 1200]) {
      await new Promise((r) => setTimeout(r, wait));
      await this.screen?.flush();
      if (!this.screen || this.status === 'waiting' || !this.screen.hasPromptInput() || (await this.isGone())) return;
      console.warn(`session ${this.row.id}: message still in ${this.row.agent}'s input box, pressing ${keys.join(' ')} again`);
      await this.typeIn(null, keys);
    }
  }

  write(data: string | Buffer) {
    this.stream?.write(data);
  }

  /** Keys from someone's terminal view (also what the terminal answers by itself, so only Enter counts as them speaking). */
  typed(data: Buffer) {
    this.typedAt = Date.now();
    if (data.includes(13)) this.humanWasHere();
    this.write(data);
  }

  /** The person spoke here themselves (see mail.ts: agents only talk among themselves for so long). */
  private humanWasHere() {
    q.setHuman.run(Date.now(), this.row.id);
    hub.emit('human', this.row.id);
  }

  resize(cols: number, rows: number) {
    if (!this.stream || !this.screen || this.adopted) return;
    this.stream.resize(cols, rows);
    this.screen.resize(cols, rows);
  }

  /**
   * The agent may switch to another conversation in the same pane: Claude Code on /clear and some
   * resumes, Codex on /new and /resume. Follow it.
   */
  /** Claude Code's name for the running session (in ~/.claude/sessions/<pid>.json), '' if unknown */
  claudeName = '';

  async syncAgentSession(): Promise<void> {
    const r = this.row;
    const host = this.host;
    if (!host || !this.stream) return;
    const t = this.target;
    if (r.agent === 'codex') {
      // Codex keeps the logs of the conversations it has had open (/new leaves the old one open
      // too): the one written last is the current one. A long conversation also goes on in a new
      // part (same thread). Linux only (/proc); elsewhere it stays put.
      const file = (
        await host
          .shText(
            `pp=$(tmux -L "$1" display-message -p -t "=$2:" '#{pane_pid}' 2>/dev/null) || exit 0; ` +
              `for p in $pp $(pgrep -P "$pp" 2>/dev/null) $(for c in $(pgrep -P "$pp" 2>/dev/null); do pgrep -P "$c"; done); do ` +
              `for f in /proc/$p/fd/*; do l=$(readlink "$f" 2>/dev/null) || continue; ` +
              `case "$l" in */rollout-*.jsonl) printf '%s\t%s\n' "$(stat -c %Y "$l" 2>/dev/null)" "$l";; esac; done; done | sort | tail -n 1 | cut -f2`,
            [t.socket, t.name],
          )
          .catch(() => '')
      ).trim();
      const id = codexThreadOf(file);
      if (id && file !== r.transcript_path) {
        q.setTranscript.run(id, file, r.id);
        r.agent_session_id = id;
        r.transcript_path = file;
      }
      return;
    }
    if (r.agent === 'agy') {
      // AGY holds a lock in ~/.gemini/antigravity-cli/presence/<id>.lock (and opens conversations/<id>.db)
      // for the active conversation in the pane.
      const id = (
        await host
          .shText(
            `pp=$(tmux -L "$1" display-message -p -t "=$2:" '#{pane_pid}' 2>/dev/null) || exit 0; ` +
              `pids="$pp $(pgrep -P "$pp" 2>/dev/null)"; ` +
              `for p in $pids; do for f in /proc/$p/fd/*; do l=$(readlink "$f" 2>/dev/null) || continue; ` +
              `case "$l" in */antigravity-cli/presence/*.lock) b=\${l##*/}; printf '%s\\n' "\${b%.lock}"; exit 0;; esac; done; done; ` +
              `for p in $pids; do for f in /proc/$p/fd/*; do l=$(readlink "$f" 2>/dev/null) || continue; ` +
              `case "$l" in */antigravity-cli/conversations/*.db) printf '%s\\t%s\\n' "$(stat -c %Y "$l" 2>/dev/null)" "\${l##*/}";; esac; done; done | sort | tail -n 1 | cut -f2 | sed 's/\\.db$//'`,
            [t.socket, t.name],
          )
          .catch(() => '')
      ).trim();
      if (id && /^[0-9a-f-]{36}$/.test(id) && (id !== r.agent_session_id || !r.transcript_path)) {
        const file = await agyTranscript(host, id).catch(() => null);
        if (file) {
          q.setTranscript.run(id, file, r.id);
          r.agent_session_id = id;
          r.transcript_path = file;
        }
      }
      return;
    }
    if (r.agent !== 'claude') return;
    // Claude Code's file for the running process: its session id, and the name other Claude
    // sessions address it by (SendMessage), like "workspace-a1"
    const [id = '', name = ''] = (
      await host
        .shText(
          `pp=$(tmux -L "$1" display-message -p -t "=$2:" '#{pane_pid}' 2>/dev/null) || exit 0; ` +
            `for p in $pp $(pgrep -P "$pp" 2>/dev/null); do f="$HOME/.claude/sessions/$p.json"; ` +
            `[ -f "$f" ] && { printf '%s\\t%s\\n' "$(sed -n 's/.*"sessionId" *: *"\\([0-9a-f-]*\\)".*/\\1/p' "$f" | head -n1)" "$(sed -n 's/.*"name" *: *"\\([^"]*\\)".*/\\1/p' "$f" | head -n1)"; exit 0; }; done`,
          [t.socket, t.name],
        )
        .catch(() => '')
    )
      .trim()
      .split('\t');
    this.claudeName = name;
    // switch only once the new conversation has a log (a fresh fork writes it with its first message)
    if (id && /^[0-9a-f-]{36}$/.test(id) && id !== r.agent_session_id && (await claudeTranscript(host, id).catch(() => null))) {
      q.setTranscript.run(id, null, r.id);
      r.agent_session_id = id;
      r.transcript_path = null;
    }
  }

  /** Path of the agent's JSONL log on the host, once the agent has written it. */
  async transcriptPath(): Promise<string | null> {
    const r = this.row;
    if (r.transcript_path) return r.transcript_path;
    const host = this.host;
    if (!host) return null;
    let found: { id: string; file: string } | null = null;
    if (r.agent === 'claude' && r.agent_session_id) {
      const file = await claudeTranscript(host, r.agent_session_id);
      if (file) found = { id: r.agent_session_id, file };
    } else if (r.agent === 'codex') {
      if (r.agent_session_id) {
        const file = await codexTranscript(host, r.agent_session_id);
        if (file) found = { id: r.agent_session_id, file };
      }
      if (!found) {
        const claimed = new Set(q.sessions.all().map((s) => s.transcript_path).filter((p): p is string => !!p));
        found = await findCodexRollout(host, r.cwd, r.created_at, claimed);
      }
    } else if (r.agent === 'agy') {
      if (r.agent_session_id) {
        const file = await agyTranscript(host, r.agent_session_id);
        if (file) found = { id: r.agent_session_id, file };
      }
      if (!found) {
        await this.syncAgentSession().catch(() => {});
        if (r.transcript_path) return r.transcript_path;
        const claimed = new Set(q.sessions.all().map((s) => s.transcript_path).filter((p): p is string => !!p));
        found = await findAgyConversation(host, r.cwd, r.created_at, claimed);
      }
    }
    if (!found) return null;
    q.setTranscript.run(found.id, found.file, r.id);
    r.agent_session_id = found.id;
    r.transcript_path = found.file;
    return found.file;
  }

  /** Could not be deleted: left alone until it can. */
  awaitDelete(error: string) {
    this.stop();
    this.error = error;
    this.setStatus('offline', '');
  }

  stop() {
    this.stopped = true;
    this.agentGone = false;
    this.leftAt = 0;
    this.seenRunning = false;
    this.ended = null;
    this.clearAcTimers();
    this.acNextAt = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.stream?.close();
    this.stream = null;
    this.screen?.dispose();
    this.screen = null;
  }
}

/** Broadcasts list/status changes to the sidebar streams. events: 'list', 'status' (id, status) */
export const hub = new EventEmitter();
/** agent messages typed in while the agent works, which it has not taken in yet (mail.ts): session → uids */
export const mailUnread = new Map<number, Set<string>>();
hub.setMaxListeners(1000);

const live = new Map<number, LiveSession>();
/** Test-only: one that isn't attached to a real tmux session. */
export const setLiveForTest = (s: LiveSession) => void live.set(s.row.id, s);

export function getLive(id: number): LiveSession | undefined {
  return live.get(id);
}

// ---------- access control ----------

export type Access = 'none' | 'view' | 'control';

export function accessOf(user: UserRow, row: SessionRow, groups = groupIdsOf(user.id)): Access {
  if (row.owner_id === user.id) return 'control';
  if (user.role === 'admin' && user.see_all_sessions) return 'control';
  if (row.group_id !== null && row.share !== 'none' && groups.includes(row.group_id)) return row.share;
  return 'none';
}

export function canUseHost(user: UserRow, h: HostRow): boolean {
  return h.owner_id === null || h.owner_id === user.id || (user.role === 'admin' && !!user.see_all_sessions);
}

/** Renaming and deleting are reserved for the creator, or an admin who explicitly opted in. */
export function canManageSession(user: UserRow, row: SessionRow): boolean {
  return row.owner_id === user.id || (user.role === 'admin' && !!user.see_all_sessions);
}

export function sessionView(user: UserRow) {
  const groups = groupIdsOf(user.id);
  const folderOf = new Map(q.folderAssignments.all(user.id).map((a) => [a.session_id, a.folder_id]));
  const hiddenAt = new Map(q.recentHidden.all(user.id).map((h) => [h.session_id, h.activity_at]));
  const owners = new Map(q.users.all().map((u) => [u.id, u.username]));
  const hostNames = new Map(q.hosts.all().map((h) => [h.id, h.name]));
  const projects = new Map(q.projectsAll.all().map((p) => [p.id, p.name]));
  const memberOf = (id: number) => {
    const m = q.projectMemberBySession.get(id);
    return m && { title: m.role_title, project: projects.get(m.project_id) ?? '' };
  };
  const waitingMail = new Map<number, number>();
  const waiting = new Map(q.pendingDeletes.all().map((d) => [d.session_id, { error: d.error, at: d.at }]));
  for (const m of q.mailPending.all()) if (m.to_id) waitingMail.set(m.to_id, (waitingMail.get(m.to_id) ?? 0) + 1);
  return q.sessions
    .all()
    .map((row) => ({ row, access: accessOf(user, row, groups) }))
    .filter((x) => x.access !== 'none')
    .map(({ row, access }) => ({
      id: row.id,
      name: row.name,
      agent: row.agent,
      cwd: row.cwd,
      hostId: row.host_id,
      host: hostNames.get(row.host_id) ?? '?',
      owner: owners.get(row.owner_id) ?? '?',
      groupId: row.group_id,
      share: row.share,
      adopted: !!row.adopted,
      args: row.args,
      autoContinue: row.agent === 'bash' || inProject(row.id) ? undefined : parseAutoContinue(row.auto_continue),
      inProject: inProject(row.id),
      /** what it is called in its project; `name` stays, and is what messages can go to as well */
      member: memberOf(row.id),
      note: row.note,
      /** may exchange messages with the owner's other agents; how many wait to be typed in here */
      agentMail: !!row.agent_mail,
      mailWaiting: (waitingMail.get(row.id) ?? 0) + (mailUnread.get(row.id)?.size ?? 0),
      folderId: folderOf.get(row.id) ?? null,
      // out of 最近 until its activity moves past this
      recentHiddenAt: hiddenAt.get(row.id) ?? null,
      canManage: canManageSession(user, row),
      tmux: row.adopted ? `${row.tmux_socket === 'default' ? '' : `-L ${row.tmux_socket} `}${row.tmux_name}` : null,
      access,
      status: live.get(row.id)?.status ?? 'dead',
      /** should be gone, but its machine is away: why, and since when */
      deleting: waiting.get(row.id),
      activityAt: live.get(row.id)?.activityAt || row.created_at,
      title: live.get(row.id)?.title || '',
    }));
}

// ---------- lifecycle ----------

// ---------- activity ----------

/** A Claude Code conversation's title: a /rename wins over the agent name and the generated one. */
async function claudeTitle(host: Host, file: string): Promise<string> {
  const out = await host.shText(
    `{ head -c 262144 -- "$1"; printf '\\n'; tail -c 262144 -- "$1"; } | grep -o '"\\(customTitle\\|agentName\\|aiTitle\\)":"\\([^"\\\\]\\|\\\\.\\)\\{0,200\\}"'`,
    [file],
  );
  const last: Record<string, string> = {};
  for (const line of out.split('\n')) {
    const m = /^"(\w+)":"(.*)"$/.exec(line);
    if (m) last[m[1]] = jsonUnescape(m[2]).trim();
  }
  return last.customTitle || last.agentName || last.aiTitle || '';
}

/** Codex's generated thread name, stored in ~/.codex/session_index.jsonl. */
async function codexTitle(host: Host, id: string): Promise<string> {
  const out = await host.shText(`f="$HOME/.codex/session_index.jsonl"; [ -f "$f" ] || exit 0; tail -n 1000 "$f"`);
  const lines = out.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const o = JSON.parse(lines[i]);
      if (o.id === id && typeof o.thread_name === 'string') return o.thread_name.replace(/\s+/g, ' ').trim();
    } catch {
      /* partial */
    }
  }
  return '';
}

/** AGY's conversation title, stored in ~/.gemini/antigravity-cli/conversation_summaries.db. */
async function agyTitle(host: Host, id: string): Promise<string> {
  if (!/^[0-9a-f-]{36}$/.test(id)) return '';
  const out = await host.shText(
    `db="$HOME/.gemini/antigravity-cli/conversation_summaries.db"; [ -f "$db" ] || exit 0; ` +
      `if command -v python3 >/dev/null 2>&1; then ` +
      `python3 -c 'import sqlite3,sys; c=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro",uri=True); r=c.execute("select title from conversation_summaries where conversation_id=?",(sys.argv[2],)).fetchone(); print((r[0] if r and r[0] else "").strip())' "$db" "$1" 2>/dev/null; ` +
      `elif command -v sqlite3 >/dev/null 2>&1; then ` +
      `sqlite3 -readonly "$db" "select title from conversation_summaries where conversation_id='$1' limit 1;" 2>/dev/null; fi; true`,
    [id],
  );
  return out.replace(/\s+/g, ' ').trim();
}

const ACTIVITY_EVERY_MS = 10_000;
const HOST_RETRY_MS = 30_000;
let pollingActivity = false;

/**
 * Every few seconds, one command per host stats the agents' logs: their modification time is
 * when the session last did something (a reply, a tool call, your message).
 */
async function pollActivity() {
  if (pollingActivity) return;
  pollingActivity = true;
  try {
    const byHost = new Map<number, LiveSession[]>();
    for (const s of live.values()) {
      if (s.row.agent === 'bash' || !s.host) continue;
      if (!s.row.transcript_path) await s.transcriptPath().catch(() => null);
      if (!s.row.transcript_path) continue;
      byHost.set(s.row.host_id, [...(byHost.get(s.row.host_id) ?? []), s]);
    }
    for (const [hostId, list] of byHost) {
      const host = getHost(hostId);
      if (!host) continue;
      // Don't give up permanently after a transient SSH 255: probe again periodically so
      // activity timestamps and the "最近" folder self-heal automatically.
      if (!host.status.ok) {
        if (Date.now() - host.status.checkedAt < HOST_RETRY_MS) continue;
        const st = await host.check().catch(() => host.status);
        if (!st.ok) continue;
      }
      try {
        // the size tells whether the log grew (its mtime also moves when Claude Code merely
        // touches the file); when it did, the last record's own timestamp is the activity time
        const out = await host.shText(
          `for f; do stat -c '%s %Y' -- "$f" 2>/dev/null || stat -f '%z %m' -- "$f" 2>/dev/null || echo '0 0'; done`,
          list.map((s) => s.row.transcript_path!),
        );
        const stats = out
          .trim()
          .split('\n')
          .map((l) => {
            const [s = '0', m = '0'] = l.trim().split(/\s+/);
            return { size: Number(s) || 0, mtimeMs: (Number(m) || 0) * 1000 };
          });
        for (let i = 0; i < list.length; i++) {
          const sess = list[i];
          const st = stats[i];
          if (!st?.size || st.size === sess.logSize) continue;
          const prevSize = sess.logSize;
          sess.logSize = st.size;
          // Scan up to 256KB (AGY/Claude lines with large tool outputs can exceed 64KB);
          // if the newest line still exceeds 256KB without a timestamp, fall back to file mtime.
          const ts = (
            await host
              .shText(`tail -c 262144 -- "$1" | grep -o '"\\(timestamp\\|created_at\\)":"[^"]*"' | tail -n 1`, [sess.row.transcript_path!])
              .catch(() => '')
          ).trim();
          const at = Date.parse(ts.replace(/^"(?:timestamp|created_at)":"|"$/g, ''));
          if (at) sess.touch(at);
          else if ((prevSize > 0 || !sess.activityAt) && st.mtimeMs) sess.touch(st.mtimeMs);
        }
        // titles change rarely: re-read only for sessions whose log moved since
        for (const sess of list) {
          if (sess.row.agent === 'bash' || sess.titleAt >= sess.activityAt) continue;
          sess.titleAt = sess.activityAt;
          const title =
            sess.row.agent === 'claude'
              ? await claudeTitle(host, sess.row.transcript_path!).catch(() => sess.title)
              : sess.row.agent === 'agy'
                ? sess.row.agent_session_id
                  ? await agyTitle(host, sess.row.agent_session_id).catch(() => sess.title)
                  : sess.title
                : sess.row.agent_session_id
                  ? await codexTitle(host, sess.row.agent_session_id).catch(() => sess.title)
                  : sess.title;
          if (title !== sess.title) {
            sess.title = title;
            hub.emit('list');
          }
        }
      } catch {
        /* host hiccup: next round */
      }
    }
  } finally {
    pollingActivity = false;
  }
}
/** Which agents have ended: every so often one command per host, for all its sessions. */
let looking: Promise<void> | null = null;
export function pollAgents(): Promise<void> {
  return (looking ??= (async () => {
    const byHost = new Map<number, LiveSession[]>();
    for (const s of live.values()) if (s.row.agent !== 'bash' && s.alive && s.host?.status.ok) byHost.set(s.row.host_id, [...(byHost.get(s.row.host_id) ?? []), s]);
    await Promise.all(
      [...byHost].map(async ([hostId, list]) => {
        const at = new Map(list.map((s) => [s, paneKey(s.target)]));
        const seen = await lookAt(getHost(hostId)!, [...new Set(list.map((s) => s.target.socket))]);
        for (const [s, key] of at) {
          const look = seen?.get(key);
          // (it may have been taken over or restarted while the answer was on its way)
          if (look && s.alive && paneKey(s.target) === key) s.noteLook(look);
        }
      }),
    );
    hub.emit('agentsLooked');
  })().finally(() => (looking = null)));
}
setInterval(() => void pollAgents().catch((e) => console.error(`agents: ${e.message}`)), LOOK_EVERY_MS).unref();
setInterval(() => pollActivity().catch(() => {}), ACTIVITY_EVERY_MS).unref();
setTimeout(() => pollActivity().catch(() => {}), 2000).unref();

/** At boot: attach to every session, recreating (and resuming) the ones whose tmux is gone. */
export async function restoreAll() {
  for (const row of q.sessions.all()) {
    const s = new LiveSession(row);
    live.set(row.id, s);
    const pending = q.pendingDelete.get(row.id);
    if (pending) {
      s.awaitDelete(pending.error);
      continue;
    }
    s.start(true).catch((e) => {
      console.error(`session ${row.id} failed to start:`, e.message);
      s.error = e.message;
      s.status = 'dead';
    });
  }
  void finishDeletes();
  setInterval(() => void finishDeletes(), 60_000).unref();
}

/**
 * Create the working directory on the host and return its absolute path.
 * `~` and relative paths are relative to the host user's home.
 */
async function prepareCwd(host: Host, cwd: string): Promise<string> {
  const out = await host.shText(`p=$1; case $p in "~") p=$HOME;; "~/"*) p="$HOME/\${p#\\~/}";; esac; cd "$HOME" && mkdir -p -- "$p" && cd -- "$p" && pwd -P`, [cwd]);
  return out.trim();
}

/** Resolve a requested working directory, falling back to (and creating) ~/workspace. */
export async function resolveSessionCwd(host: Host, cwd?: string): Promise<string> {
  return prepareCwd(host, normalizeSessionCwd(cwd));
}

export interface WorktreeInfo {
  isWorktree: boolean;
  branch?: string;
  mainRoot?: string;
  dirty?: boolean;
}

/** Validate a git branch/ref name for worktree creation. */
export function validateGitRef(ref: string, label = '分支名'): string {
  const s = ref.trim();
  if (!s || s.length > 100) throw new Error(`${label}长度无效`);
  if (!/^[a-zA-Z0-9._/@^~-]+$/.test(s) || s.startsWith('-') || s.startsWith('/') || s.endsWith('/') || s.includes('..') || s.includes('//') || s.endsWith('.lock') || s.includes('@{')) {
    throw new Error(`${label}格式无效：${s}`);
  }
  return s;
}

/**
 * Create an isolated sibling git worktree for a repository directory on the host.
 * Returns the new worktree path and the repository basename for default session naming.
 */
export async function createGitWorktree(host: Host, repoDir: string, rawBranch: string, rawBase?: string): Promise<{ path: string; repoName: string; branch: string }> {
  const branch = validateGitRef(rawBranch, '分支名');
  if (/[~^:@]/.test(branch)) throw new Error(`分支名不能包含 ~ ^ : @：${branch}`);
  const base = rawBase?.trim() ? validateGitRef(rawBase, '基准分支') : '';
  const slug = branch.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'wt';
  const script = [
    'p=$1; branch=$2; slug=$3; base=$4',
    'case $p in "~") p=$HOME;; "~/"*) p="$HOME/${p#??}";; esac',
    'cd "$HOME" && cd -- "$p" 2>/dev/null || { echo "ERR:工作目录不存在：$1"; exit 0; }',
    'top=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "ERR:目录不是 Git 仓库，无法创建 Worktree"; exit 0; }',
    'repo=$(basename "$top"); parent=$(dirname "$top")',
    'wt="$parent/$repo-wt-$slug"',
    'if [ -e "$wt" ]; then echo "ERR:Worktree 目录已存在：$wt（请换一个分支名）"; exit 0; fi',
    'if git -C "$top" show-ref --verify --quiet "refs/heads/$branch"; then',
    '  out=$(git -C "$top" worktree add -- "$wt" "$branch" 2>&1) || { echo "ERR:$out"; exit 0; }',
    'else',
    '  if [ -n "$base" ]; then',
    '    out=$(git -C "$top" worktree add -b "$branch" -- "$wt" "$base" 2>&1) || { echo "ERR:$out"; exit 0; }',
    '  else',
    '    out=$(git -C "$top" worktree add -b "$branch" -- "$wt" 2>&1) || { echo "ERR:$out"; exit 0; }',
    '  fi',
    'fi',
    'printf "OK\\t%s\\t%s\\n" "$wt" "$repo"',
  ].join('\n');
  const out = (await host.shText(script, [repoDir, branch, slug, base])).trim();
  if (out.startsWith('ERR:')) throw new Error(out.slice(4).trim());
  const [tag, wtPath, repoName] = out.split('\t');
  if (tag !== 'OK' || !wtPath) throw new Error(`创建 Worktree 失败：${out || '未知错误'}`);
  return { path: wtPath, repoName: repoName || 'repo', branch };
}

/** Check whether a session directory is a linked git worktree (never matches the main repo). */
export async function inspectGitWorktree(host: Host, dir: string): Promise<WorktreeInfo> {
  const script = [
    'd=$1',
    '[ -f "$d/.git" ] || { echo "NO"; exit 0; }',
    'gd=$(git -C "$d" rev-parse --git-dir 2>/dev/null) || { echo "NO"; exit 0; }',
    'gcd=$(git -C "$d" rev-parse --git-common-dir 2>/dev/null) || { echo "NO"; exit 0; }',
    'gd=$(cd "$d" && cd "$gd" && pwd -P); gcd=$(cd "$d" && cd "$gcd" && pwd -P)',
    '[ "$gd" != "$gcd" ] || { echo "NO"; exit 0; }',
    'br=$(git -C "$d" symbolic-ref --short HEAD 2>/dev/null || git -C "$d" rev-parse --short HEAD 2>/dev/null || true)',
    'dirty=$(git -C "$d" status --porcelain 2>/dev/null | head -n 1)',
    'printf "YES\\t%s\\t%s\\t%s\\n" "$br" "$(dirname "$gcd")" "$([ -n "$dirty" ] && echo 1 || echo 0)"',
  ].join('\n');
  const out = (await host.shText(script, [dir]).catch(() => '')).trim();
  if (!out.startsWith('YES\t')) return { isWorktree: false };
  const [, branch, mainRoot, dirty] = out.split('\t');
  return { isWorktree: true, branch: branch || undefined, mainRoot: mainRoot || undefined, dirty: dirty === '1' };
}

/** Remove a linked git worktree safely (refuses to touch a main repository). */
export async function removeGitWorktree(host: Host, dir: string): Promise<void> {
  const info = await inspectGitWorktree(host, dir);
  if (!info.isWorktree || !info.mainRoot) return;
  const script = [
    'main=$1; wt=$2',
    '[ -f "$wt/.git" ] || exit 0',
    'git -C "$main" worktree remove --force -- "$wt" 2>/dev/null || { rm -rf -- "$wt" && git -C "$main" worktree prune 2>/dev/null; }',
  ].join('\n');
  await host.shText(script, [info.mainRoot, dir]).catch(() => {});
}

/**
 * Remove a linked worktree only if nothing in it would be lost: git itself refuses when files are
 * changed or untracked, and commits that no branch or tag holds keep it too. False: it was left in place
 * (also when the host can't be asked).
 */
export async function removeCleanWorktree(host: Host, dir: string): Promise<boolean> {
  const script = [
    'd=$1',
    '[ -f "$d/.git" ] || { echo GONE; exit 0; }',
    'gd=$(cd "$d" && cd "$(git rev-parse --git-dir)" && pwd -P) || { echo KEPT; exit 0; }',
    'gcd=$(cd "$d" && cd "$(git rev-parse --git-common-dir)" && pwd -P) || { echo KEPT; exit 0; }',
    '[ "$gd" != "$gcd" ] || { echo GONE; exit 0; }', // a main repository: never ours to remove
    '[ -n "$(git -C "$d" for-each-ref --contains HEAD --count=1 2>/dev/null)" ] || { echo KEPT; exit 0; }',
    'cd "$HOME" && git --git-dir="$gcd" worktree remove -- "$d" >/dev/null 2>&1 && echo GONE || echo KEPT',
  ].join('\n');
  const out = await host.shText(script, [dir]).catch(() => 'KEPT');
  return out.trim() === 'GONE';
}

export async function createSession(
  owner: UserRow,
  input: {
    name: string;
    agent: Agent;
    hostId: number;
    cwd: string;
    args: string;
    groupId: number | null;
    share: Share;
    resumeId?: string;
    fork?: boolean;
    worktree?: { branch: string; base?: string };
  },
) {
  const host = await readyHost(input.hostId).catch((e) => {
    throw new Error(`主机不可用：${e.message}`);
  });
  if (input.resumeId && !input.fork) {
    // two agent processes on one conversation would interleave its log
    const history = input.agent === 'codex' ? await codexHistory(host, 200) : input.agent === 'agy' ? await agyHistory(host, 200) : await claudeHistory(host, 200);
    const running = history.find((h) => h.id === input.resumeId)?.running;
    if (running) {
      const where = running.tmux ? ` tmux「${running.tmux}」` : '别处';
      throw new Error(
        input.agent === 'codex'
          ? `这个 Codex 会话正在${where}运行，请直接导入那个 tmux 会话`
          : input.agent === 'agy'
            ? `这个 AGY 会话正在${where}运行，请直接导入那个 tmux 会话`
            : `这个会话正在${where}运行，请选择「复制一份继续」，或直接导入那个 tmux 会话`,
      );
    }
  }
  let cwd: string;
  let defaultName: string;
  if (input.worktree?.branch && !input.resumeId) {
    const wt = await createGitWorktree(host, normalizeSessionCwd(input.cwd), input.worktree.branch, input.worktree.base);
    cwd = wt.path;
    defaultName = `${input.agent} ${wt.repoName}@${wt.branch}`.slice(0, 60);
  } else {
    cwd = await resolveSessionCwd(host, input.cwd);
    defaultName = `${input.agent} ${cwd.split('/').pop() || '~'}`;
  }
  const agentSessionId = input.agent === 'claude' ? input.resumeId || crypto.randomUUID() : input.agent === 'codex' || input.agent === 'agy' ? input.resumeId || null : null;
  const args = input.args.trim() || (input.agent === 'codex' ? config.codexArgs.trim() : input.agent === 'agy' ? config.agyArgs.trim() : '');
  const name = freeName(owner.id, input.name || defaultName);
  const info = q.insertSession.run(name, owner.id, input.groupId, input.share, input.agent, agentSessionId, cwd, args, input.hostId, Date.now());
  const row = q.sessionById.get(Number(info.lastInsertRowid))!;
  const s = new LiveSession(row);
  live.set(row.id, s);
  try {
    await s.start(!!input.resumeId, !!input.fork);
  } catch (e) {
    live.delete(row.id);
    q.deleteSession.run(row.id);
    throw e;
  }
  clearHistoryCaches(input.hostId);
  hub.emit('list');
  return row;
}

export async function restartSession(id: number, newArgs?: string) {
  const s = live.get(id);
  if (!s) return;
  if (goingAway(id)) throw new HttpError(409, WAITS_TO_GO);
  // Sync the active conversation ID before killing tmux so AGY/Codex/Claude always resume the same conversation.
  await s.syncAgentSession().catch(() => {});
  if (newArgs !== undefined) {
    const cleaned = newArgs.replace(/[\r\n]/g, ' ').trim().slice(0, 500);
    db.prepare('update sessions set args = ? where id = ?').run(cleaned, id);
  }
  s.stop();
  if (s.host) await backend.kill(s.target).catch(() => {});
  const row = q.sessionById.get(id);
  if (!row) throw new HttpError(404, '会话已经删掉了');
  s.row = row;
  await s.start(true);
  hub.emit('list');
}

const WAITS_TO_GO = '这个会话没删掉，正在等机器恢复后接着删。要继续用它，先取消删除';
const deletions = new Map<number, Promise<string | undefined>>();
/** Being deleted, or waiting for its machine to come back for that. */
export const goingAway = (id: number) => deletions.has(id) || !!q.pendingDelete.get(id);

/**
 * `removeWorktree`: true deletes its worktree whatever is in it, 'clean' only if nothing would be lost.
 * Returns the worktree that was therefore left in place, if any.
 *
 * Only once its program is known to have ended does it leave the list. If that can't be made sure of (its
 * machine is away) this throws, and it is tried again until it works: see finishDeletes.
 */
export function deleteSession(id: number, opts?: { removeWorktree?: boolean | 'clean' }): Promise<string | undefined> {
  let p = deletions.get(id);
  if (!p) {
    p = endAndForget(id, opts?.removeWorktree || false).finally(() => deletions.delete(id));
    deletions.set(id, p);
  }
  return p;
}

async function endAndForget(id: number, removeWorktree: boolean | 'clean'): Promise<string | undefined> {
  const row = q.sessionById.get(id);
  if (!row) return;
  const s = live.get(id);
  const pending = q.pendingDelete.get(id);
  // what was true of the directory when it was chosen may not be by now
  const worktree = pending ? (pending.worktree || removeWorktree) && 'clean' : removeWorktree;
  s?.stop();
  // a restart may be about to make its tmux session: only after that is there certainly nothing more to end
  await s?.settled();
  s?.stop();
  let kept: string | undefined;
  // an adopted session belongs to the user's own tmux: just stop watching it
  if (!row.adopted) {
    const where = q.hostById.get(row.host_id)?.name ?? '它的机器';
    let host: Host;
    try {
      host = await readyHost(row.host_id);
      if ((await backend.end(paneOf(row, host), sessionToken(row), !pending)) === 'unsure') throw new Error('那里有同名的 tmux 会话，认不出是不是它，没有动');
    } catch (e: any) {
      const away = e instanceof HostDown || e.ssh;
      const error = `没删掉：${away ? `「${where}」连不上` : `在「${where}」上没关掉它`}，agent 可能还在跑（${String(e.message).trim().slice(0, 200)}）`;
      q.notePendingDelete.run(id, worktree ? 'clean' : '', error, Date.now());
      s?.awaitDelete(error);
      hub.emit('list');
      throw new HttpError(409, `${error}。它还在列表里，机器恢复后会自动接着删`, 'delete-pending');
    }
    if (worktree && row.cwd) {
      const used = pending && q.sessions.all().some((o) => o.id !== id && o.host_id === row.host_id && (o.cwd === row.cwd || o.cwd.startsWith(`${row.cwd}/`)));
      if (worktree === 'clean') {
        if (used || !(await removeCleanWorktree(host, row.cwd))) kept = row.cwd;
      } else await removeGitWorktree(host, row.cwd).catch(() => {});
    }
  }
  if (pending) hub.emit('deletedLater', row, kept);
  forget(row);
  return kept;
}

function forget(row: SessionRow) {
  live.get(row.id)?.stop();
  live.delete(row.id);
  q.deleteSession.run(row.id);
  clearHistoryCaches(row.host_id);
  hub.emit('list');
}

/** Go on with the deletes that had to wait for their machine. */
export async function finishDeletes() {
  await Promise.all(q.pendingDeletes.all().map((d) => deleteSession(d.session_id).catch(() => {})));
}

/** One still waiting, and not being worked on at this moment. */
async function waitingDelete(id: number): Promise<SessionRow> {
  await deletions.get(id)?.catch(() => {});
  const row = q.sessionById.get(id);
  if (!row) throw new HttpError(409, '已经删掉了');
  if (!q.pendingDelete.get(id)) throw new HttpError(409, '它没有在等待删除');
  return row;
}

/** Changed their mind: an ordinary session again. */
export async function keepSession(id: number) {
  await waitingDelete(id);
  q.dropPendingDelete.run(id);
  const s = live.get(id);
  void s?.start(true).catch((e) => Object.assign(s, { error: e.message, status: 'dead' }));
  hub.emit('list');
}

/** The machine won't come back: only our record goes. Whatever still runs there is the person's to end. */
export async function dropRecord(id: number) {
  forget(await waitingDelete(id));
}

export function updateSessionAutoContinue(id: number, patch: unknown): AutoContinueConfig | null {
  const row = q.sessionById.get(id);
  // of a project's member they rest: an older page or the app sends them along with the rest, as "off"
  if (!row || row.agent === 'bash' || inProject(id)) return null;
  const s = live.get(id);
  if (s) return s.setAutoContinue(patch);
  const next = normalizeAutoContinue(patch, parseAutoContinue(row.auto_continue));
  q.setAutoContinue.run(JSON.stringify(next), id);
  hub.emit('list');
  return next;
}

export function updateSession(id: number, patch: { name?: string; groupId?: number | null; share?: Share; args?: string }) {
  const row = q.sessionById.get(id);
  if (!row) return;
  const name = patch.name ?? row.name;
  const groupId = patch.groupId === undefined ? row.group_id : patch.groupId;
  const share = patch.share ?? row.share;
  const args = patch.args === undefined ? row.args : patch.args;
  db.prepare('update sessions set name = ?, group_id = ?, share = ?, args = ? where id = ?').run(name, groupId, share, args, id);
  const s = live.get(id);
  if (s) s.row = q.sessionById.get(id)!;
  hub.emit('list');
}

export async function deleteSessionsOf(userId: number) {
  const left: string[] = [];
  for (const row of q.sessions.all().filter((r) => r.owner_id === userId)) await deleteSession(row.id).catch(() => left.push(row.name));
  if (left.length) throw new HttpError(409, `这些会话没删掉，机器连不上，agent 可能还在跑：${left.join('、')}。机器恢复后会接着删，删完再来删用户；机器不会回来的，在会话里选「只移除记录」`);
}

// ---------- adopting existing tmux sessions ----------

export interface ExistingTmux {
  socket: string;
  name: string;
  cwd: string;
  command: string;
  agent: Agent;
  /** Claude Code conversation running in it, if any */
  claudeSession?: string;
  /** Codex conversation running in it, if its command line names one */
  codexSession?: string;
  /** AGY conversation running in it, if any */
  agySession?: string;
  /** tmux session creation time (ms), used to find the agent log it is writing */
  createdAt: number;
  attached: boolean;
  /** already shown in tmux-web */
  adoptedAs?: number;
}

/** The user's own tmux sessions on a host (default server), with what runs in them. */
export async function listExistingTmux(host: Host, socket = 'default'): Promise<ExistingTmux[]> {
  const out = await host.shText(
    `tmux -L "$1" list-panes -a -F '#{session_name}\t#{window_index}.#{pane_index}\t#{pane_pid}\t#{pane_current_command}\t#{pane_current_path}\t#{session_attached}\t#{session_created}' 2>/dev/null | ` +
      `while IFS="$(printf '\t')" read -r s wp pp cmd cwd att created; do ` +
      `[ "$wp" = "0.0" ] || continue; sid=; csid=; asid=; acmd=$cmd; ` +
      `for p in $pp $(pgrep -P "$pp" 2>/dev/null); do f="$HOME/.claude/sessions/$p.json"; ` +
      `if [ -f "$f" ]; then sid=$(sed -n 's/.*"sessionId" *: *"\\([0-9a-f-]*\\)".*/\\1/p' "$f" | head -n1) && acmd=claude && break; fi; ` +
      `cm=$(ps -o comm= -p "$p" 2>/dev/null); ` +
      `if [ "$cm" = agy ]; then acmd=agy; ` +
      `for fd in /proc/$p/fd/*; do l=$(readlink "$fd" 2>/dev/null) || continue; ` +
      `case "$l" in */antigravity-cli/presence/*.lock) b=\${l##*/}; asid=\${b%.lock}; break;; esac; done; ` +
      `if [ -z "$asid" ]; then a=$(ps -o command= -p "$p" 2>/dev/null); asid=$(printf '%s\\n' "$a" | sed -n 's/.*--conversation[= ]\\([0-9a-f-]\\{36\\}\\).*/\\1/p; s/.*--resume[= ]\\([0-9a-f-]\\{36\\}\\).*/\\1/p; s/.* -r \\([0-9a-f-]\\{36\\}\\).*/\\1/p' | head -n1); fi; break; fi; ` +
      `a=$(ps -o command= -p "$p" 2>/dev/null); case "$a" in ` +
      `*codex*) acmd=codex; csid=$(printf '%s\\n' "$a" | sed -n 's/.*codex resume \\([0-9a-f-]\\{36\\}\\).*/\\1/p; s/.*codex fork \\([0-9a-f-]\\{36\\}\\).*/\\1/p' | head -n1); break;; ` +
      `*claude*) acmd=claude; break;; esac; done; ` +
      `printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$s" "$acmd" "$cwd" "$att" "$sid" "$csid" "$asid" "$created"; done`,
    [socket],
  );
  const adopted = new Map(
    q.sessions
      .all()
      .filter((r) => r.adopted && r.host_id === host.row.id)
      .map((r) => [`${r.tmux_socket}/${r.tmux_name}`, r.id]),
  );
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, command, cwd, att, sid, csid, asid, created] = line.split('\t');
      const agent: Agent = sid || command === 'claude' ? 'claude' : csid || command === 'codex' ? 'codex' : asid || command === 'agy' ? 'agy' : 'bash';
      return {
        socket,
        name,
        cwd,
        command,
        agent,
        claudeSession: sid || undefined,
        codexSession: csid || undefined,
        agySession: asid || undefined,
        createdAt: Number(created) * 1000 || Date.now(),
        attached: att !== '0',
        adoptedAs: adopted.get(`${socket}/${name}`),
      };
    });
}

/** Show an existing tmux session in tmux-web without restarting anything in it. */
export async function adoptSession(owner: UserRow, host: Host, socket: string, name: string) {
  const found = (await listExistingTmux(host, socket)).find((e) => e.name === name);
  if (!found) throw new Error(`tmux 会话 ${name} 不存在`);
  if (found.adoptedAs) return q.sessionById.get(found.adoptedAs)!;
  let transcript: { id: string; file: string } | null = null;
  if (found.agent === 'codex' && !found.codexSession) {
    const claimed = new Set(q.sessions.all().map((s) => s.transcript_path).filter((p): p is string => !!p));
    transcript = await findCodexRollout(host, found.cwd, found.createdAt, claimed).catch(() => null);
  } else if (found.agent === 'agy' && found.agySession) {
    const file = await agyTranscript(host, found.agySession).catch(() => null);
    if (file) transcript = { id: found.agySession, file };
  }
  const sessionId = found.claudeSession ?? found.codexSession ?? found.agySession ?? transcript?.id ?? null;
  const info = q.insertAdopted.run(freeName(owner.id, name), owner.id, found.agent, sessionId, found.cwd, host.row.id, socket, name, Date.now());
  const row = q.sessionById.get(Number(info.lastInsertRowid))!;
  if (transcript) {
    q.setTranscript.run(transcript.id, transcript.file, row.id);
    row.agent_session_id = transcript.id;
    row.transcript_path = transcript.file;
  }
  const s = new LiveSession(row);
  live.set(row.id, s);
  await s.start(true);
  clearHistoryCaches(host.row.id);
  hub.emit('list');
  return row;
}

// ---------- Claude Code history ----------

export interface ClaudeHistory {
  id: string;
  cwd: string;
  title: string;
  lastPrompt: string;
  mtime: number;
  size: number;
  /** running in some claude process right now (its tmux pane if known) */
  running?: { tmux?: string };
  /** already open in tmux-web as this session */
  openAs?: number;
}

const HIST_FIELDS = /^"(aiTitle|customTitle|agentName|lastPrompt|cwd)":"(.*)$/;

function jsonUnescape(s: string): string {
  // values may be cut mid-escape by the length limit: drop a dangling backslash sequence
  for (let t = s; t; t = t.slice(0, -1)) {
    try {
      return JSON.parse(`"${t}"`);
    } catch {
      /* shorten and retry */
    }
  }
  return '';
}

/**
 * Recent Claude Code conversations on a host. Only the first and last 256KB of each log are read,
 * which is where titles, the working directory and the latest prompt are recorded.
 */
const historyCache = new Map<number, { at: number; list: Promise<ClaudeHistory[]> }>();

/**
 * Claude history with a short cache: reading many large logs takes seconds, and the list
 * barely changes between opening the dialog twice. A stale answer is returned at once while
 * a fresh one is fetched for next time.
 */
export function claudeHistoryCached(host: Host): Promise<ClaudeHistory[]> {
  const hit = historyCache.get(host.row.id);
  const refresh = () => {
    const list = claudeHistory(host);
    historyCache.set(host.row.id, { at: Date.now(), list });
    list.catch(() => historyCache.delete(host.row.id));
    return list;
  };
  if (!hit) return refresh();
  if (Date.now() - hit.at > 15_000) {
    // serve the previous result now, refresh behind it
    const prev = hit.list;
    refresh().catch(() => {});
    return prev;
  }
  return hit.list;
}

export async function claudeHistory(host: Host, limit = 60): Promise<ClaudeHistory[]> {
  const out = await host.shText(
    `cd "$HOME/.claude/projects" 2>/dev/null || exit 0; ` +
      `ls -t -- */*.jsonl 2>/dev/null | head -n "$1" | while IFS= read -r f; do ` +
      `printf '@\t%s\t%s\n' "$f" "$(stat -c '%Y %s' -- "$f" 2>/dev/null || stat -f '%m %z' -- "$f")"; ` +
      `{ head -c 262144 -- "$f"; printf '\\n'; tail -c 262144 -- "$f"; } | grep -o '"\\(aiTitle\\|customTitle\\|agentName\\|lastPrompt\\|cwd\\)":"\\([^"\\\\]\\|\\\\.\\)\\{0,240\\}'; ` +
      `done; ` +
      `for f in "$HOME"/.claude/sessions/*.json; do [ -f "$f" ] || continue; p=\${f##*/}; p=\${p%.json}; kill -0 "$p" 2>/dev/null || continue; ` +
      `printf 'R\\t%s\\t%s\\n' "$(sed -n 's/.*"sessionId" *: *"\\([0-9a-f-]*\\)".*/\\1/p' "$f" | head -n1)" "$(sed -n 's/.*"tmux" *: *"\\([^"]*\\)".*/\\1/p' "$f" | head -n1)"; done`,
    [String(limit)],
  );
  const list: ClaudeHistory[] = [];
  const running = new Map<string, { tmux?: string }>();
  let cur: (ClaudeHistory & { titles: Record<string, string> }) | null = null;
  const flush = () => {
    if (!cur) return;
    const t = cur.titles;
    cur.title = t.customTitle || t.agentName || t.aiTitle || '';
    const { titles: _, ...h } = cur;
    list.push(h);
  };
  for (const line of out.split('\n')) {
    if (line.startsWith('@\t')) {
      flush();
      const [, file, stat] = line.split('\t');
      const [mtime, size] = (stat || '').split(' ').map(Number);
      const id = file.split('/').pop()!.replace(/\.jsonl$/, '');
      cur = { id, cwd: '', title: '', lastPrompt: '', mtime: mtime * 1000, size, titles: {} };
    } else if (line.startsWith('R\t')) {
      const [, id, tmux] = line.split('\t');
      // tmux is "session:@window.%pane"; the session name is what people know
      if (id) running.set(id, tmux ? { tmux: tmux.split(':')[0] } : {});
    } else if (cur) {
      const m = HIST_FIELDS.exec(line);
      if (!m) continue;
      const v = jsonUnescape(m[2]).replace(/\s+/g, ' ').trim();
      if (!v) continue;
      if (m[1] === 'cwd') cur.cwd = v; // the latest one: conversations can move with the project
      else if (m[1] === 'lastPrompt') cur.lastPrompt = v;
      else cur.titles[m[1]] = v; // later occurrences (renames) win
    }
  }
  flush();
  const open = new Map(
    q.sessions
      .all()
      .filter((r) => r.host_id === host.row.id && r.agent === 'claude' && r.agent_session_id)
      .map((r) => [r.agent_session_id!, r.id]),
  );
  for (const h of list) {
    if (running.has(h.id)) h.running = running.get(h.id);
    if (open.has(h.id)) h.openAs = open.get(h.id);
  }
  return list;
}

// ---------- Codex history ----------

export interface CodexHistory {
  id: string;
  cwd: string;
  title: string;
  lastPrompt: string;
  mtime: number;
  size: number;
  /** running in some codex process right now (its tmux pane if known) */
  running?: { tmux?: string };
  /** already open in tmux-web as this session */
  openAs?: number;
}

export interface CodexProfile {
  /** the part before `.config.toml`, passed to `codex --profile` */
  name: string;
  /** file mtime in ms */
  mtime: number;
  size: number;
}

const CODEX_PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Parse the tab-separated listing printed by `codexProfiles`. */
export function parseCodexProfiles(out: string): CodexProfile[] {
  const byName = new Map<string, CodexProfile>();
  for (const line of out.split('\n')) {
    const [name, mtime, size] = line.trim().split('\t');
    if (!CODEX_PROFILE_NAME.test(name || '')) continue;
    byName.set(name, { name, mtime: (Number(mtime) || 0) * 1000, size: Number(size) || 0 });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Config files Codex layers with `--profile <name>`: $CODEX_HOME/<name>.config.toml. */
export async function codexProfiles(host: Host): Promise<CodexProfile[]> {
  const out = await host.shText(
    `d="$HOME/.codex"; [ -d "$d" ] || exit 0; ` +
      `for f in "$d"/*.config.toml; do [ -f "$f" ] || continue; b=\${f##*/}; n=\${b%.config.toml}; ` +
      `printf '%s\\t' "$n"; stat -c '%Y\\t%s' -- "$f" 2>/dev/null || stat -f '%m\\t%z' -- "$f" 2>/dev/null || printf '0\\t0'; printf '\\n'; done; true`,
  );
  return parseCodexProfiles(out);
}

/**
 * Parse the output of `codexHistory`'s host command. Kept separate so the format can be tested
 * without a real Codex installation.
 */
export function parseCodexHistory(out: string): CodexHistory[] {
  const list: CodexHistory[] = [];
  const titles = new Map<string, string>();
  const prompts = new Map<string, string>();
  let section = '';
  let cur: CodexHistory | null = null;
  const flush = () => {
    if (cur) list.push(cur);
    cur = null;
  };
  for (const line of out.split('\n')) {
    if (line === '@INDEX') {
      flush();
      section = 'index';
      continue;
    }
    if (line === '@HIST') {
      flush();
      section = 'hist';
      continue;
    }
    if (line.startsWith('F\t')) {
      flush();
      section = '';
      const [, file, stat] = line.split('\t');
      const [mtime, size] = (stat || '').split(' ').map(Number);
      const id = codexThreadOf(file || '');
      if (id) cur = { id, cwd: '', title: '', lastPrompt: '', mtime: mtime * 1000, size };
      continue;
    }
    if (section === 'index') {
      try {
        const o = JSON.parse(line);
        if (o.id && o.thread_name) titles.set(String(o.id), String(o.thread_name).replace(/\s+/g, ' ').trim());
      } catch {
        /* partial */
      }
      continue;
    }
    if (section === 'hist') {
      try {
        const o = JSON.parse(line);
        if (o.session_id && typeof o.text === 'string' && o.text.trim()) prompts.set(String(o.session_id), o.text.replace(/\s+/g, ' ').trim());
      } catch {
        /* partial */
      }
      continue;
    }
    if (!cur) continue;
    try {
      const o = JSON.parse(line);
      if (o.type === 'session_meta') {
        const p = o.payload ?? {};
        if (p.id) cur.id = String(p.id);
        if (p.cwd) cur.cwd = String(p.cwd);
      } else if (o.type === 'response_item' && o.payload?.type === 'message' && o.payload.role === 'user') {
        const text = codexUserText(o.payload);
        if (text) cur.lastPrompt = text.replace(/\s+/g, ' ').trim();
      }
    } catch {
      /* partial line while an agent is writing */
    }
  }
  flush();
  for (const h of list) {
    h.title = titles.get(h.id) || '';
    const prompt = prompts.get(h.id);
    if (prompt) h.lastPrompt = prompt;
  }
  // a long conversation has several parts: list it once, as of its latest
  const seen = new Set<string>();
  return list.sort((a, b) => b.mtime - a.mtime).filter((h) => !seen.has(h.id) && !!seen.add(h.id));
}

const codexHistoryCache = new Map<number, { at: number; list: Promise<CodexHistory[]> }>();
const agyHistoryCache = new Map<number, { at: number; list: Promise<AgyHistory[]> }>();

/** New/deleted sessions change history's openAs marker: drop all agents' cached picker data. */
function clearHistoryCaches(hostId: number) {
  historyCache.delete(hostId);
  codexHistoryCache.delete(hostId);
  agyHistoryCache.delete(hostId);
}

/** Codex history with the same short cache behaviour as Claude's picker. */
export function codexHistoryCached(host: Host): Promise<CodexHistory[]> {
  const hit = codexHistoryCache.get(host.row.id);
  const refresh = () => {
    const list = codexHistory(host);
    codexHistoryCache.set(host.row.id, { at: Date.now(), list });
    list.catch(() => codexHistoryCache.delete(host.row.id));
    return list;
  };
  if (!hit) return refresh();
  if (Date.now() - hit.at > 15_000) {
    const prev = hit.list;
    refresh().catch(() => {});
    return prev;
  }
  return hit.list;
}

export async function codexHistory(host: Host, limit = 60, withRunning = true): Promise<CodexHistory[]> {
  const out = await host.shText(
    `d="$HOME/.codex/sessions"; [ -d "$d" ] || exit 0; ` +
      `find "$d" -type f -name 'rollout-*.jsonl' 2>/dev/null | while IFS= read -r f; do ` +
      `printf '%s\\t%s\\n' "$(stat -c '%Y %s' -- "$f" 2>/dev/null || stat -f '%m %z' -- "$f" 2>/dev/null)" "$f"; done | ` +
      `sort -rn | head -n "$1" | cut -f2- | while IFS= read -r f; do ` +
      `printf 'F\\t%s\\t%s\\n' "$f" "$(stat -c '%Y %s' -- "$f" 2>/dev/null || stat -f '%m %z' -- "$f" 2>/dev/null)"; ` +
      `head -n 1 "$f" | head -c 262144; printf '\\n'; tail -c 65536 -- "$f"; printf '\\n'; done; ` +
      `if [ -f "$HOME/.codex/session_index.jsonl" ]; then printf '@INDEX\\n'; cat "$HOME/.codex/session_index.jsonl"; fi; ` +
      `if [ -f "$HOME/.codex/history.jsonl" ]; then printf '@HIST\\n'; tail -n 2000 "$HOME/.codex/history.jsonl"; fi; true`,
    [String(limit)],
  );
  const list = parseCodexHistory(out);
  if (withRunning) {
    const running = new Map<string, { tmux?: string }>();
    for (const socket of new Set(['default', config.tmuxSocket])) {
      try {
        for (const t of await listExistingTmux(host, socket)) if (t.codexSession) running.set(t.codexSession, { tmux: t.name });
      } catch {
        /* tmux is optional for reading history */
      }
    }
    for (const h of list) if (running.has(h.id)) h.running = running.get(h.id);
  }
  const open = new Map(
    q.sessions
      .all()
      .filter((r) => r.host_id === host.row.id && r.agent === 'codex' && r.agent_session_id)
      .map((r) => [r.agent_session_id!, r.id]),
  );
  for (const h of list) if (open.has(h.id)) h.openAs = open.get(h.id);
  return list;
}

// ---------- AGY history ----------

export interface AgyHistory {
  id: string;
  cwd: string;
  title: string;
  lastPrompt: string;
  mtime: number;
  size: number;
  /** running in some agy process right now (its tmux pane if known) */
  running?: { tmux?: string };
  /** already open in tmux-web as this session */
  openAs?: number;
}

function fileUriToPath(uri: string): string {
  if (!uri) return '';
  if (uri.startsWith('file://')) {
    try {
      return decodeURIComponent(uri.slice(7));
    } catch {
      return uri.slice(7);
    }
  }
  return uri;
}

/**
 * Parse the output of `agyHistory`'s host command. Kept separate so the format can be tested
 * without a real AGY installation.
 */
export function parseAgyHistory(out: string): AgyHistory[] {
  const byId = new Map<string, AgyHistory>();
  const prompts = new Map<string, { text: string; workspace: string; ts: number }>();
  const runningIds = new Set<string>();
  let section = '';
  for (const line of out.split('\n')) {
    if (line === '@SUM' || line === '@BRAIN' || line === '@HIST' || line === '@RUN') {
      section = line;
      continue;
    }
    if (!line.trim()) continue;
    if (section === '@SUM') {
      const [id, title, urisRaw, modRaw, sizeRaw] = line.split('\t');
      if (!id || !/^[0-9a-f-]{36}$/.test(id)) continue;
      let cwd = '';
      try {
        const arr = JSON.parse(urisRaw || '[]');
        if (Array.isArray(arr) && typeof arr[0] === 'string') cwd = fileUriToPath(arr[0]);
      } catch {
        /* ignore */
      }
      const normalizedTs = (modRaw || '').replace(' ', 'T').replace(/\+00:00$/, 'Z');
      const mtime = Date.parse(normalizedTs) || 0;
      byId.set(id, {
        id,
        cwd,
        title: (title || '').replace(/\s+/g, ' ').trim(),
        lastPrompt: '',
        mtime,
        size: Number(sizeRaw) || 0,
      });
    } else if (section === '@BRAIN') {
      const [id, stat] = line.split('\t');
      if (!id || !/^[0-9a-f-]{36}$/.test(id)) continue;
      const [mtimeSec, size] = (stat || '').split(' ').map(Number);
      const cur = byId.get(id);
      if (cur) {
        if (!cur.mtime && mtimeSec) cur.mtime = mtimeSec * 1000;
        if (!cur.size && size) cur.size = size;
      } else {
        byId.set(id, { id, cwd: '', title: '', lastPrompt: '', mtime: (mtimeSec || 0) * 1000, size: size || 0 });
      }
    } else if (section === '@HIST') {
      try {
        const o = JSON.parse(line);
        const id = typeof o.conversationId === 'string' ? o.conversationId : '';
        if (!id) continue;
        const text = typeof o.display === 'string' ? o.display.replace(/\s+/g, ' ').trim() : '';
        const workspace = typeof o.workspace === 'string' ? o.workspace.trim() : '';
        const ts = Number(o.timestamp) || 0;
        if (text || workspace) prompts.set(id, { text, workspace, ts });
      } catch {
        /* partial */
      }
    } else if (section === '@RUN') {
      const id = line.trim();
      if (/^[0-9a-f-]{36}$/.test(id)) runningIds.add(id);
    }
  }
  const list: AgyHistory[] = [];
  for (const h of byId.values()) {
    const p = prompts.get(h.id);
    if (p) {
      if (p.text) h.lastPrompt = p.text;
      if (!h.cwd && p.workspace) h.cwd = p.workspace;
      if (!h.mtime && p.ts) h.mtime = p.ts;
    }
    if (runningIds.has(h.id)) h.running = {};
    list.push(h);
  }
  return list.sort((a, b) => b.mtime - a.mtime);
}

/** AGY history with the same short cache behaviour as Claude/Codex's picker. */
export function agyHistoryCached(host: Host): Promise<AgyHistory[]> {
  const hit = agyHistoryCache.get(host.row.id);
  const refresh = () => {
    const list = agyHistory(host);
    agyHistoryCache.set(host.row.id, { at: Date.now(), list });
    list.catch(() => agyHistoryCache.delete(host.row.id));
    return list;
  };
  if (!hit) return refresh();
  if (Date.now() - hit.at > 15_000) {
    const prev = hit.list;
    refresh().catch(() => {});
    return prev;
  }
  return hit.list;
}

export async function agyHistory(host: Host, limit = 60, withRunning = true): Promise<AgyHistory[]> {
  const out = await host.shText(
    `base="$HOME/.gemini/antigravity-cli"; [ -d "$base" ] || exit 0; ` +
      `sum_ok=0; ` +
      `if [ -f "$base/conversation_summaries.db" ] && command -v python3 >/dev/null 2>&1; then ` +
      `printf '@SUM\\n'; ` +
      `python3 -c 'import sqlite3,sys,os\n` +
      `db,lim,brain=sys.argv[1],int(sys.argv[2]),sys.argv[3]\n` +
      `c=sqlite3.connect("file:"+db+"?mode=ro",uri=True)\n` +
      `for cid,title,uris,mod in c.execute("select conversation_id,title,workspace_uris,last_modified_time from conversation_summaries where length(parent_conversation_id)=0 and killed=0 order by last_modified_time desc limit ?",(lim,)):\n` +
      `  p=os.path.join(brain,cid,".system_generated","logs","transcript_full.jsonl")\n` +
      `  if not os.path.isfile(p): p=os.path.join(brain,cid,".system_generated","logs","transcript.jsonl")\n` +
      `  sz=os.path.getsize(p) if os.path.isfile(p) else 0\n` +
      `  print("\\t".join([cid or "",(title or "").replace("\\t"," ").replace("\\n"," "),uris or "[]",str(mod or ""),str(sz)]))\n' "$base/conversation_summaries.db" "$1" "$base/brain" 2>/dev/null && sum_ok=1; fi; ` +
      `if [ "$sum_ok" = "0" ] && [ -d "$base/brain" ]; then printf '@BRAIN\\n'; ` +
      `for f in "$base"/brain/*/.system_generated/logs/transcript_full.jsonl "$base"/brain/*/.system_generated/logs/transcript.jsonl; do [ -f "$f" ] || continue; ` +
      `d=\${f%/\.system_generated/*}; id=\${d##*/}; printf '%s\\t%s\\n' "$id" "$(stat -c '%Y %s' -- "$f" 2>/dev/null || stat -f '%m %z' -- "$f" 2>/dev/null)"; done | head -n "$1"; fi; ` +
      `printf '@HIST\\n'; ` +
      `if [ -f "$base/history.jsonl" ]; then tail -n 2000 "$base/history.jsonl"; fi; ` +
      `printf '@RUN\\n'; ` +
      `for p in $(pgrep -x agy 2>/dev/null); do for fd in /proc/$p/fd/*; do l=$(readlink "$fd" 2>/dev/null) || continue; ` +
      `case "$l" in */antigravity-cli/presence/*.lock) b=\${l##*/}; printf '%s\\n' "\${b%.lock}";; esac; done; done; true`,
    [String(limit)],
  );
  const list = parseAgyHistory(out).slice(0, limit);
  if (withRunning) {
    const running = new Map<string, { tmux?: string }>();
    for (const socket of new Set(['default', config.tmuxSocket])) {
      try {
        for (const t of await listExistingTmux(host, socket)) if (t.agySession) running.set(t.agySession, { tmux: t.name });
      } catch {
        /* tmux is optional for reading history */
      }
    }
    for (const h of list) if (running.has(h.id)) h.running = running.get(h.id);
  }
  const open = new Map(
    q.sessions
      .all()
      .filter((r) => r.host_id === host.row.id && r.agent === 'agy' && r.agent_session_id)
      .map((r) => [r.agent_session_id!, r.id]),
  );
  for (const h of list) if (open.has(h.id)) h.openAs = open.get(h.id);
  return list;
}

/** Directories offered when creating a session: the default workspace, home and what's under it. */
export async function suggestDirs(host: Host): Promise<string[]> {
  const out = await host.shText(
    `mkdir -p "$HOME/workspace" 2>/dev/null || true; printf '%s\\n' "$HOME/workspace" "$HOME"; find "$HOME" -mindepth 1 -maxdepth 3 \\( -name '.*' -o -name node_modules -o -name __pycache__ -o -name venv \\) -prune -o -type d -print 2>/dev/null | head -n 400`,
  );
  const [workspace, home, ...dirs] = out.split('\n').filter(Boolean);
  if (!workspace || !home) return [];
  return [...new Set([workspace, home, ...dirs.sort()])];
}
