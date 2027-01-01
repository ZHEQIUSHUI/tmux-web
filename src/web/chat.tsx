import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { api, resolveJumpItemId, type AgySubagent, type AutoContinueConfig, type AutoContinueState, type ChatItem, type JumpTarget, type Page, type ProjectRoleKey, type SessionInfo, type Status, type WaitingMail } from './api';
import { downloadUrl, mediaKind, renderMarkdown, shown, splitImages } from './markdown';
import { markdownForUpload, parseAttachments, withoutLeadingImageBang } from './attachment';
import { ChatAttachments } from './attachments';
import { hydrateMermaid } from './mermaid-lazy';
import { MAX_SESSIONS, saveChat } from './chat-store';
import { PENDING_MS, readPending, reconcilePending, writePending, type Pending } from './pending';
import { newClientMsgId, sendQueue, type SendPhase } from './send-queue';
import { AGENT_LABEL, coarsePointer, quotePath, store } from './lib';
import { leftLevel, leftOf } from './left';
import { FilesView } from './files-view';
import { followChat } from './streams';
import { contactText } from './contact';
import { DOC_INLINE, docText } from './doc-text';
import { DocShortcuts, DocsModal, type Doc } from './docs';
import { PinchZoom } from './pinch';
import { useHand } from './hand';
import { pastedFiles } from './paste';
import { onFileDrop } from './upload';
import { UploadChips, useUploads } from './uploads';
import { CopyBtn, Icon, Modal } from './ui';

// ---------------- chat ----------------

/** Thumbnails for images referenced from a plain-text item; tap opens the full image. */
function Images({ list }: { list: { url: string; alt: string }[] }) {
  if (!list.length) return null;
  return (
    <div class="msg-images">
      {list.map((im) => {
        const media = mediaKind(im.url);
        if (media)
          // tapping the player is for the player, not the message under it
          return (
            <span key={im.url} class={`md-media ${media}`} onClick={(e) => e.stopPropagation()}>
              {media === 'audio' ? <audio controls preload="metadata" src={im.url} title={im.alt} /> : <video controls preload="metadata" src={im.url} title={im.alt} />}
              <span class="md-media-alt">
                {im.alt && <span>{im.alt}</span>}
                <a class="md-media-dl" href={downloadUrl(im.url)} download>
                  下载
                </a>
              </span>
            </span>
          );
        return (
          <a key={im.url} class="md-img" href={im.url} target="_blank" rel="noopener noreferrer" title="点开查看">
            <img src={shown(im.url)} alt={im.alt} loading="lazy" decoding="async" />
          </a>
        );
      })}
    </div>
  );
}
const imageCtx = (sid: number, it: ChatItem) => ({ api: `/_tw/api/sessions/${sid}`, off: it.id.split(':')[0] });

/** A plain-text chat item: Markdown images first, then the file paths the composer inserted. */
function ChatContent({ sid, text, id = '', md = false }: { sid: number; text: string; id?: string; md?: boolean }) {
  const off = id.split(':')[0];
  const media = splitImages(text, { api: `/_tw/api/sessions/${sid}`, off });
  const body = parseAttachments(media.text);
  return (
    <>
      {md ? <Markdown sid={sid} id={id} text={body.text} /> : body.text}
      <Images list={media.images} />
      <ChatAttachments sid={sid} list={body.attachments} />
    </>
  );
}

export function ToolGroup({ sid, items, onExpand }: { sid: number; items: ChatItem[]; onExpand: (it: ChatItem) => void }) {
  const last = items[items.length - 1];
  const calls = items.filter((i) => i.tool !== 'result' && i.tool !== 'error').length;
  const line = last.text.split('\n')[0] || '';
  // a dump of encoded data says nothing in one line
  const firstLine = /[A-Za-z0-9+/=]{60}/.test(line) && !/\s/.test(line.trim()) ? '（编码数据）' : line.slice(0, 90);
  return (
    <details class="tools">
      <summary>
        <span class="tool-badge">⚙ {calls || items.length}</span>
        <span class="tool-last">
          {last.tool && last.tool !== 'result' ? <b>{last.tool} </b> : null}
          {firstLine}
        </span>
        <Time at={last.at} />
      </summary>
      {items.map((it) => {
        const { text, images } = splitImages(it.text, imageCtx(sid, it));
        return (
          <div key={it.id} class={`tool-line ${it.tool === 'error' ? 'err' : ''}`}>
            {it.tool && it.tool !== 'result' && it.tool !== 'error' ? <b>{it.tool}</b> : <span class="dim">↳</span>}
            {text && <pre>{text}</pre>}
            {text && <CopyBtn class="tool-copy" text={it.truncated ? () => fullText(sid, it) : text} flash={(b) => b.parentElement?.querySelector('pre')} />}
            <Images list={images} />
            {it.truncated && (
              <button class="link" onClick={() => onExpand(it)}>
                展开全部
              </button>
            )}
          </div>
        );
      })}
    </details>
  );
}

/** The whole text of an item that came cut off. */
async function fullText(sid: number, it: ChatItem): Promise<string> {
  const full = await api<ChatItem[]>('GET', `/_tw/api/sessions/${sid}/message?off=${it.id.split(':')[0]}`);
  return full.find((f) => f.id === it.id)?.text ?? it.text;
}

export const mdCache = new Map<string, string>();
export function Markdown({ sid, id, text }: { sid: number; id: string; text: string }) {
  const key = `${sid}:${id}:${text.length}`;
  let html = mdCache.get(key);
  if (html === undefined) {
    html = renderMarkdown(text, { api: `/_tw/api/sessions/${sid}`, off: id.split(':')[0] });
    if (mdCache.size > 500) mdCache.clear();
    mdCache.set(key, html);
  }
  const ref = useRef<HTMLDivElement>(null);
  const diagrams = html.includes('class="mermaid-block"');
  useEffect(() => {
    if (diagrams && ref.current) hydrateMermaid(ref.current);
  }, [html]);
  return <div ref={ref} class="md" dangerouslySetInnerHTML={{ __html: html }} />;
}

/** How wide its scroll bar is: 0 where it lies over the text. */
const barOf = (el: HTMLElement | null) => (el ? el.offsetWidth - el.clientWidth : 0);

/** When a message was written: just the time today, with the date before that; hover for the full one. */
function Time({ at }: { at?: number }) {
  if (!at) return null;
  const d = new Date(at);
  const now = new Date();
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  const label = d.toDateString() === now.toDateString() ? hm : d.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}/${md} ${hm}`;
  return (
    <span class="msg-time" title={d.toLocaleString()}>
      {label}
    </span>
  );
}

export function Message({ sid, it, hit, onExpand, onRewind }: { sid: number; it: ChatItem; hit?: boolean; onExpand: (it: ChatItem) => void; onRewind?: () => void }) {
  const [actions, setActions] = useState(false);
  const [md, setMd] = useState(true);
  const more = it.truncated && (
    <button class="link" onClick={() => onExpand(it)}>
      展开全文
    </button>
  );
  if (it.role === 'user') {
    return (
      // tap (phones) or hover (desktop) shows what can be done with your own message
      <div class={`msg user ${it.from ? 'from-agent ' : ''}${actions ? 'show-actions' : ''}${hit ? ' hit' : ''}`} data-id={it.id} onClick={() => setActions((v) => !v)}>
        <div class="bubble">
          {it.from && <div class="from-name">来自 {it.from.name}</div>}
          <ChatContent sid={sid} text={it.text} id={it.id} md={md} />
          {more}
          <Time at={it.at} />
        </div>
        <div class="msg-actions">
          <CopyBtn class="link" label="复制" text={it.truncated ? () => fullText(sid, it) : it.text} flash={(b) => b.closest('.msg')?.querySelector('.bubble')} />
          <button
            class="link md-toggle"
            onClick={(e) => {
              e.stopPropagation();
              setMd((v) => !v);
            }}
          >
            {md ? '显示原文' : '按 Markdown 显示'}
          </button>
          {onRewind && (
            <button
              class="link"
              onClick={(e) => {
                e.stopPropagation();
                setActions(false);
                onRewind();
              }}
            >
              撤回到这之前…
            </button>
          )}
        </div>
      </div>
    );
  }
  if (it.role === 'meta') return <div class="msg meta">{it.text}</div>;
  return (
    <div class={`msg assistant${hit ? ' hit' : ''}`} data-id={it.id}>
      <Markdown sid={sid} id={it.id} text={it.text} />
      {more}
      <div class="msg-tools">
        <Time at={it.at} />
        <CopyBtn text={it.truncated ? () => fullText(sid, it) : it.text} title="复制这条回复（Markdown 原文）" flash={(b) => b.closest('.msg')?.querySelector('.md')} />
      </div>
    </div>
  );
}

/** Messages from other agents that wait to be typed in. */
function useWaitingMail(id: number, n: number) {
  const [list, setList] = useState<WaitingMail[]>([]);
  useEffect(() => {
    if (!n) return setList([]);
    let gone = false;
    const load = () =>
      void api<WaitingMail[]>('GET', `/_tw/api/sessions/${id}/mail`).then((l) => !gone && setList((old) => (JSON.stringify(old) === JSON.stringify(l) ? old : l)), () => {});
    load();
    const t = setInterval(load, 5000);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [id, n]);
  return [list, setList] as const;
}

export type Block = { kind: 'msg'; it: ChatItem } | { kind: 'tools'; items: ChatItem[] };
export function groupItems(items: ChatItem[]): Block[] {
  const out: Block[] = [];
  for (const it of items) {
    const prev = out[out.length - 1];
    if (it.role === 'tool') {
      if (prev?.kind === 'tools') prev.items.push(it);
      else out.push({ kind: 'tools', items: [it] });
    } else out.push({ kind: 'msg', it });
  }
  return out;
}

export const QUICK_KEYS: [string, string[], string][] = [
  ['1', ['1'], '选项 1'],
  ['2', ['2'], '选项 2'],
  ['3', ['3'], '选项 3'],
  ['↑', ['Up'], '上'],
  ['↓', ['Down'], '下'],
  ['⏎', ['Enter'], '回车'],
  ['Esc', ['Escape'], 'Esc（中断）'],
  ['Tab', ['Tab'], 'Tab'],
  ['⇧Tab', ['BTab'], 'Shift+Tab（切换模式）'],
  ['^C', ['C-c'], 'Ctrl+C'],
];

/** Ticks things in menus; only there while one is up. */
const SPACE_KEY: (typeof QUICK_KEYS)[number] = ['空格', ['Space'], '空格（勾选、切换）'];

// ---------------- Claude Code controls ----------------

/** Slash commands offered while typing "/". Interactive ones open a menu in the TUI. */
export const SLASH: [string, string, boolean][] = [
  ['/model', '切换模型', true],
  ['/permissions', '权限规则（允许/拒绝哪些工具）', true],
  ['/usage', '套餐用量和额度', true],
  ['/context', '上下文占用明细', true],
  ['/rewind', '撤回：回到之前某条消息（可连代码一起撤销）', true],
  ['/compact', '压缩上下文（可附加说明）', false],
  ['/clear', '清空对话，开始新会话', false],
  ['/status', '版本、账号、模型等状态', true],
  ['/config', '设置', true],
  ['/cost', '本次会话花费', false],
  ['/mcp', 'MCP 服务器', true],
  ['/agents', '子 agent 管理', true],
  ['/resume', '切换到其他历史会话', true],
  ['/memory', '编辑 CLAUDE.md 记忆', true],
  ['/hooks', 'Hooks 配置', true],
  ['/init', '为项目生成 CLAUDE.md', false],
  ['/review', '代码审查', false],
  ['/rename', '重命名会话', false],
  ['/export', '导出对话', true],
  ['/doctor', '检查安装和配置', true],
  ['/login', '登录 / 切换账号', true],
  ['/help', '所有命令', true],
];

/** Slash commands offered while typing "/" in AGY. Interactive ones open a menu in the TUI. */
export const AGY_SLASH: [string, string, boolean][] = [
  ['/model', '切换模型和推理强度', true],
  ['/usage', '账号额度与用量', true],
  ['/compact', '压缩上下文（释放空间）', false],
  ['/clear', '清空对话，开始新会话', false],
  ['/conversations', '切换或管理历史对话', true],
  ['/plan', '进入计划模式', false],
  ['/btw', '旁路提问（不打断当前任务）', false],
  ['/artifact', '查看和审阅文档产物', true],
  ['/agents', '查看可用子 agent', true],
  ['/mcp', 'MCP 服务器管理', true],
  ['/add-dir', '添加目录到工作区', false],
  ['/changelog', '查看版本更新日志', true],
  ['/help', '命令与快捷键帮助', true],
];

const CODEX_SLASH: [string, string, boolean][] = [
  ['/model', '切换模型与推理强度', true],
  ['/permissions', '查看或切换权限/沙箱模式', true],
  ['/status', '查看会话状态与配置', true],
  ['/compact', '压缩上下文，释放空间', false],
  ['/new', '开始一个新的 Codex 对话', false],
  ['/diff', '查看当前工作区变更', true],
  ['/review', '审查当前代码改动', false],
  ['/mcp', 'MCP 服务器管理', true],
];

const slashList = (agent?: SessionInfo['agent']) => (agent === 'agy' ? AGY_SLASH : agent === 'codex' ? CODEX_SLASH : SLASH);

/** A slash command without arguments that opens a menu in the TUI: best handled in the terminal. */
export function isInteractive(text: string, agent?: SessionInfo['agent']): boolean {
  const m = /^\s*(\/[\w-]+)\s*$/.exec(text);
  return !!m && slashList(agent).some(([c, , interactive]) => c === m[1] && interactive);
}

export interface ClaudeState {
  model?: string;
  contextTokens?: number;
  contextWindow?: number;
  permissionMode?: string;
  /** live permission mode from the TUI footer */
  mode?: string;
  /** Claude Code's name for the running session, which other Claude sessions message it by */
  name?: string;
  /** Claude Code's session id (claude --resume) */
  sessionId?: string;
  /** where it runs: tmux -L <socket> … -t <name> */
  tmux?: { socket: string; name: string };
  /** Codex reasoning effort */
  effort?: string;
  /** Codex approval_policy */
  approvalPolicy?: string;
  /** Codex sandbox_policy */
  sandboxPolicy?: string;
  /** Codex model_provider */
  provider?: string;
  /** Codex with a ChatGPT login: its plan limits (percent used) and when they were noted */
  limits?: { pct: number; minutes: number; resetsAt: string | null }[];
  limitsAt?: number;
}

/** Plan limits, see server/claude-usage.ts */
export interface UsageWindow {
  pct: number;
  resetsAt: string | null;
}
export interface ClaudeUsage {
  fiveHour?: UsageWindow;
  week?: UsageWindow;
  weekOpus?: UsageWindow;
  weekSonnet?: UsageWindow;
  error?: string;
  at: number;
}

export interface AgyUsageBucket {
  id: string;
  name: string;
  window: string;
  pct: number;
  remainingPct: number;
  resetsAt: string | null;
}
export interface AgyUsage {
  groups?: { name: string; description?: string; buckets: AgyUsageBucket[] }[];
  error?: string;
  at: number;
}

/** "3 天后（11/4 周二 20:00）" / "2 小时 10 分后（20:00）" */
export function resetText(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  const ms = d.getTime() - Date.now();
  if (!(ms > 0)) return '即将重置';
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (h >= 24) return `${Math.floor(h / 24)} 天 ${h % 24} 小时后重置（${d.getMonth() + 1}/${d.getDate()} 周${'日一二三四五六'[d.getDay()]} ${hm}）`;
  return `${h ? `${h} 小时 ` : ''}${m} 分后重置（${hm}）`;
}

export const MODE_LABEL: Record<string, string> = {
  auto: '自动模式',
  bypassPermissions: '跳过确认',
  acceptEdits: '自动接受编辑',
  plan: '计划模式',
  default: '每次确认',
  fullAccess: '完全访问',
  workspaceWrite: '工作区可写',
  readOnly: '只读沙箱',
  onRequest: '按需确认',
  onFailure: '失败确认',
  untrusted: '非信任确认',
};

const EFFORT_LABEL: Record<string, string> = { none: 'None', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' };

/** claude-opus-5-5 → Opus 5.5, gemini-4-neon-high → Gemini 4 Neon (High), deepseek-flash + high → deepseek-flash (High) */
export function modelName(id?: string, extraEffort?: string): string {
  if (!id) return '';
  if (/^gemini-pro-orchestrator(?:-(.+))?$/i.test(id)) {
    const suffix = id.replace(/^gemini-pro-orchestrator-?/i, '');
    return suffix ? `Orchestrator (${suffix[0].toUpperCase() + suffix.slice(1)})` : 'Orchestrator';
  }
  const effortMatch = /-(none|low|medium|high|xhigh|max)$/i.exec(id);
  const effortKey = (effortMatch?.[1] || extraEffort || '').toLowerCase();
  const effort = EFFORT_LABEL[effortKey] || extraEffort || '';
  const base = effortMatch ? id.slice(0, -effortMatch[0].length) : id;
  if (/^gemini-/i.test(base)) {
    const label = base
      .split('-')
      .map((p) => (/^\d+$/.test(p) ? p : p[0].toUpperCase() + p.slice(1)))
      .join(' ');
    return effort ? `${label} (${effort})` : label;
  }
  if (/^claude-/i.test(base)) {
    const parts = base.replace(/^claude-/, '').replace(/-\d{8}$/, '').split('-');
    const name = parts.filter((p) => !/^\d+$/.test(p)).map((p) => p[0].toUpperCase() + p.slice(1));
    const ver = parts.filter((p) => /^\d+$/.test(p)).join('.');
    const label = [...name, ver].filter(Boolean).join(' ');
    return effort ? `${label} (${effort})` : label;
  }
  return effort ? `${base} (${effort})` : base;
}

export const fmtTokens = (n: number) => (n >= 1e6 ? `${+(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** Thin bar above the chat: model · permission mode · context used. Tap for the control sheet. */
/** Where a restart of Claude stands, for the bar's feedback. */
export type Restart = '' | 'run' | 'done' | 'fail';

export function ClaudeBar({
  agent = 'claude',
  st,
  usage,
  agyUsage,
  autoContinue,
  subagents,
  subagentsOpen = false,
  onToggleSubagents,
  update,
  restart = '',
  onOpen,
  onRestart,
}: {
  agent?: 'claude' | 'codex' | 'agy';
  st: ClaudeState | null;
  usage?: ClaudeUsage | null;
  agyUsage?: AgyUsage | null;
  autoContinue?: AutoContinueState | AutoContinueConfig | null;
  subagents?: AgySubagent[];
  subagentsOpen?: boolean;
  onToggleSubagents?: () => void;
  update: boolean;
  restart?: Restart;
  onOpen: () => void;
  onRestart?: () => void;
}) {
  const isAgy = agent === 'agy';
  const isCodex = agent === 'codex';
  const subTotal = !isCodex ? (subagents?.length ?? 0) : 0;
  const subRunning = !isCodex ? (subagents?.filter((s) => s.status === 'running').length ?? 0) : 0;
  const subErr = !isCodex ? (subagents?.filter((s) => s.status === 'error').length ?? 0) : 0;
  const agyGroup = isAgy
    ? (() => {
        const gs = agyUsage?.groups || [];
        const preferClaude = /^claude-/i.test(st?.model || '');
        return gs.find((g) => (preferClaude ? /claude|gpt/i.test(g.name) : /gemini/i.test(g.name))) ?? gs[0];
      })()
    : undefined;
  const agyWeek = agyGroup?.buckets.find((b) => b.window === 'weekly') ?? agyGroup?.buckets[0];
  const agy5h = agyGroup?.buckets.find((b) => b.window === '5h');
  const week = agent === 'claude' ? usage?.week : undefined;
  const weekLeft = week ? leftOf(week.pct) : 0;
  // always rendered (fixed height) so the chat below doesn't jump when the data arrives
  st ||= {};
  const mode = st.mode || st.permissionMode || '';
  const pct = st.contextTokens && st.contextWindow ? Math.min(100, (st.contextTokens / st.contextWindow) * 100) : null;
  const level = pct === null ? '' : pct >= 80 ? 'hi' : pct >= 50 ? 'mid' : 'lo';
  const label = isAgy ? 'AGY' : isCodex ? 'Codex' : 'Claude';
  return (
    <div class="cbar">
      {!isCodex && (update || restart) && onRestart && (
        <button
          class={`cbar-update ${restart}`}
          onClick={onRestart}
          disabled={restart === 'run'}
          title={
            restart === 'run' ? `正在重启 ${label}，对话会接着继续` : restart === 'fail' ? '重启失败，可以再点一次' : `${label} 有新版本：点一下重启生效（对话会接着继续）`
          }
          aria-label={`重启 ${label} 以更新`}
        >
          {/* short: the bar is narrow on phones; the tooltip says the rest */}
          {restart === 'run' ? (
            <>
              <span class="spinner cbar-spin" /> 重启
            </>
          ) : restart === 'done' ? (
            '✓ 好了'
          ) : restart === 'fail' ? (
            '失败'
          ) : (
            <>
              <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5" />
              </svg>
              更新
            </>
          )}
        </button>
      )}
      <button class="cbar-main" onClick={onOpen} title={`${label} 状态与设置`}>
        <span class={`cbar-dot ${agent}`} />
        <span class="cbar-model">{modelName(st.model, st.effort) || label}</span>
        {!st.model && !isAgy && !isCodex && <span class="cbar-loading">读取状态…</span>}
        {mode && (
          <span
            class={`cbar-mode ${mode}`}
            title={isCodex && (st.approvalPolicy || st.sandboxPolicy) ? [st.approvalPolicy, st.sandboxPolicy].filter(Boolean).join(' · ') : undefined}
          >
            {MODE_LABEL[mode] ?? mode}
          </span>
        )}
        {pct !== null && (
          <span class="cbar-ctx" title={`上下文已用 ${fmtTokens(st.contextTokens!)} / ${fmtTokens(st.contextWindow!)}`}>
            <span class="cbar-meter">
              <span class={`cbar-fill ${level}`} style={{ width: `${pct}%` }} />
            </span>
            <span class={`cbar-num ${level}`}>
              {fmtTokens(st.contextTokens!)}
              <span class="cbar-win">/{fmtTokens(st.contextWindow!)}</span>
            </span>
          </span>
        )}
        {week && (
          // what is left of the plan this week; the panel has the 5-hour window and reset times
          <span class={`cbar-quota ${leftLevel(weekLeft)}`} title={`本周额度剩 ${weekLeft}%${week.resetsAt ? `，${resetText(week.resetsAt)}` : ''}`}>
            周剩 {weekLeft}%
          </span>
        )}
        {isAgy && agy5h && (
          <span class={`cbar-quota ${leftLevel(agy5h.remainingPct)}`} title={`5 小时额度剩 ${agy5h.remainingPct}%${agy5h.resetsAt ? `，${resetText(agy5h.resetsAt)}` : ''}`}>
            5h剩 {agy5h.remainingPct}%
          </span>
        )}
        {isAgy && agyWeek && (
          <span class={`cbar-quota ${leftLevel(agyWeek.remainingPct)}`} title={`本周额度剩 ${agyWeek.remainingPct}%${agyWeek.resetsAt ? `，${resetText(agyWeek.resetsAt)}` : ''}`}>
            周剩 {agyWeek.remainingPct}%
          </span>
        )}
        {autoContinue?.enabled && (
          <span
            class={`cbar-ac${'nextAt' in autoContinue && autoContinue.nextAt ? ' armed' : ''}`}
            title={
              'nextAt' in autoContinue && autoContinue.nextAt
                ? `检测到 API 错误，预计 ${Math.max(1, Math.ceil((autoContinue.nextAt - Date.now()) / 60000))} 分钟后自动发送「${autoContinue.prompt}」`
                : `API 错误自动继续已开启（每 ${autoContinue.intervalMin} 分钟发送「${autoContinue.prompt}」）`
            }
          >
            ↻ {autoContinue.intervalMin}m
          </span>
        )}
        <span class="cbar-more">
          <Icon.more />
        </span>
      </button>
      {subTotal > 0 && onToggleSubagents && (
        <button
          type="button"
          class={`cbar-sub${subRunning > 0 ? ' running' : subErr > 0 ? ' err' : ''}${subagentsOpen ? ' open' : ''}`}
          onClick={onToggleSubagents}
          title={subRunning > 0 ? `${subRunning} 个子 Agent 正在运行，点击展开/收起` : `共 ${subTotal} 个子 Agent，点击查看状态`}
        >
          <span class={`sub-dot ${subRunning > 0 ? 'running' : subErr > 0 ? 'error' : 'done'}`} />
          <span>{subRunning > 0 ? `子Agent ${subRunning} 运行中` : subErr > 0 ? `子Agent ${subErr} 异常` : `子Agent ${subTotal} 已完成`}</span>
          <span class="cbar-sub-caret">{subagentsOpen ? '▴' : '▾'}</span>
        </button>
      )}
    </div>
  );
}

const SUB_STATUS_LABEL: Record<AgySubagent['status'], string> = {
  running: '运行中',
  done: '已回复',
  idle: '空闲',
  error: '异常',
  killed: '已结束',
};

function subAge(at?: number): string {
  if (!at) return '';
  const sec = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (sec < 5) return '刚刚';
  if (sec < 60) return `${sec}秒前`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}分钟前`;
  const hr = Math.round(min / 60);
  return hr < 48 ? `${hr}小时前` : `${Math.round(hr / 24)}天前`;
}

function SubagentsBar({
  list,
  open,
  expandedId,
  refreshing,
  onToggle,
  onExpand,
  onRefresh,
}: {
  list: AgySubagent[];
  open: boolean;
  expandedId: string | null;
  refreshing: boolean;
  onToggle: () => void;
  onExpand: (id: string | null) => void;
  onRefresh: () => void;
}) {
  if (!list.length || !open) return null;
  const running = list.filter((s) => s.status === 'running').length;
  const done = list.filter((s) => s.status === 'done' || s.status === 'idle').length;
  const err = list.filter((s) => s.status === 'error').length;
  return (
    <div class="subbar">
      <div class="subbar-head">
        <span class="subbar-title">
          子 Agent
          {running > 0 && <span class="sub-chip running">{running} 运行中</span>}
          {done > 0 && <span class="sub-chip done">{done} 已完成</span>}
          {err > 0 && <span class="sub-chip error">{err} 异常</span>}
        </span>
        <span class="subbar-ops">
          <button type="button" class="link small" onClick={onRefresh} disabled={refreshing} title="刷新子 Agent 状态">
            {refreshing ? '刷新中…' : '↻ 刷新'}
          </button>
          <button type="button" class="link small" onClick={onToggle}>
            收起 ▴
          </button>
        </span>
      </div>
      <div class={`subbar-list${list.some((s) => s.id === expandedId) ? ' reading' : ''}`}>
        {list.map((sub) => {
          const expanded = expandedId === sub.id;
          const age = subAge(sub.updatedAt ?? sub.startedAt);
          return (
            <div key={sub.id} class={`sub-card ${sub.status}${expanded ? ' expanded' : ''}`}>
              <button type="button" class="sub-card-head" onClick={() => onExpand(expanded ? null : sub.id)}>
                <span class={`sub-dot ${sub.status}`} />
                <span class="sub-role">{sub.role}</span>
                <span class="sub-meta-tags">
                  {sub.type && sub.type !== 'subagent' && <span class="sub-tag">{sub.type}</span>}
                  {sub.model && <span class="sub-tag">{modelName(sub.model)}</span>}
                  <span class={`sub-state ${sub.status}`}>{SUB_STATUS_LABEL[sub.status]}</span>
                </span>
                <span class="sub-right">
                  {sub.steps ? `${sub.steps}步` : ''}
                  {sub.steps && age ? ' · ' : ''}
                  {age}
                </span>
              </button>
              {sub.activity && <div class="sub-activity">{sub.activity}</div>}
              {expanded && (
                <div class="sub-detail">
                  {sub.prompt && (
                    <div class="sub-sec">
                      <span class="sub-sec-k">任务</span>
                      <span class="sub-sec-v">{sub.prompt}</span>
                    </div>
                  )}
                  {sub.lastMessage && (
                    <div class="sub-sec">
                      <span class="sub-sec-k">回报</span>
                      <span class="sub-sec-v">{sub.lastMessage}</span>
                    </div>
                  )}
                  {!!sub.recent?.length && (
                    <div class="sub-sec">
                      <span class="sub-sec-k">最近步骤</span>
                      <ul class="sub-steps">
                        {sub.recent.map((st, idx) => (
                          <li key={idx} class={`sub-step ${st.role}`}>
                            <span class="sub-step-tag">{st.tool || (st.role === 'error' ? '错误' : '回复')}</span>
                            <span class="sub-step-text">{st.text}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <div class="sub-sec sub-id-row">
                    <span class="sub-sec-k">ID</span>
                    <code class="sub-id">{sub.id}</code>
                    <CopyBtn text={sub.id} title="复制子 Agent 会话 ID" />
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Control sheet: everything else goes through Claude Code's own commands in the TUI. */
function UsageRow({ label, left, resetsAt }: { label: string; left: number; resetsAt: string | null }) {
  return (
    <div class="cp-usage">
      <div class="cp-usage-head">
        <span class="dim">{label}</span>
        <b class={`cp-usage-pct ${leftLevel(left)}`}>剩 {left}%</b>
      </div>
      <span class="cp-usage-meter">
        <span class={`cbar-fill ${leftLevel(left)}`} style={{ width: `${left}%` }} />
      </span>
      {resetsAt && <span class="dim small">{resetText(resetsAt)}</span>}
    </div>
  );
}

/** "-L tw -t tw-5": the arguments that address the session's pane with tmux on its host */
const tmuxTarget = (t?: { socket: string; name: string }) => (t ? `${t.socket === 'default' ? '' : `-L ${t.socket} `}-t ${t.name}` : '');

function IdRow(props: { label: string; value: string; title?: string }) {
  return (
    <div class="cp-row" title={props.title}>
      <span class="dim">{props.label}</span>
      <code class="cp-id">{props.value || '—'}</code>
      {props.value ? <CopyBtn text={props.value} /> : <span />}
    </div>
  );
}

export function ClaudePanel(props: {
  session: SessionInfo;
  st: ClaudeState | null;
  usage?: ClaudeUsage | null;
  agyUsage?: AgyUsage | null;
  autoContinue?: AutoContinueState | null;
  refreshingUsage?: boolean;
  onRefreshUsage?: () => void;
  canControl: boolean;
  onClose: () => void;
  run: (cmd: string) => void;
  sendKeys: (k: string[]) => void;
}) {
  const { st } = props;
  const [peers, setPeers] = useState<{ name: string; myName: string }[]>([]);
  useEffect(() => void api('GET', '/_tw/api/peers').then(setPeers, () => {}), []);
  const isAgy = props.session.agent === 'agy';
  const isCodex = props.session.agent === 'codex';
  const isClaude = props.session.agent === 'claude';
  const label = isAgy ? 'AGY' : isCodex ? 'Codex' : 'Claude';
  const mode = st?.mode || st?.permissionMode || '';
  const codexPermDetail = isCodex && (st?.approvalPolicy || st?.sandboxPolicy) ? `（${[st.approvalPolicy, st.sandboxPolicy].filter(Boolean).join(' · ')}）` : '';
  const pct = st?.contextTokens && st?.contextWindow ? Math.round((st.contextTokens / st.contextWindow) * 100) : null;
  const ac = props.autoContinue ?? props.session.autoContinue;
  const act = (cmd: string, confirmText?: string) => () => {
    if (confirmText && !confirm(confirmText)) return;
    props.run(cmd);
    props.onClose();
  };
  return (
    <Modal title={isAgy ? 'AGY (Antigravity CLI)' : isCodex ? 'Codex' : 'Claude'} onClose={props.onClose}>
      <div class="cpanel">
        <div class="cp-row" title="粘贴给你的其他 agent，它就能给这个会话发消息">
          <span class="dim">联系方式</span>
          <code class="cp-id">{props.session.agentMail === false ? `已关闭（在${props.session.inProject ? '项目的成员看板' : '会话设置'}里打开）` : `tw send ${props.session.name}`}</code>
          {props.session.agentMail === false ? <span /> : <CopyBtn text={contactText(props.session, peers)} label="复制给其他 agent" class="link" />}
        </div>
        {isClaude && <IdRow label="会话名称" value={st?.name || ''} title="Claude Code 给这个会话起的名字，其他 Claude 会话用它发消息过来" />}
        <IdRow
          label="会话 ID"
          value={st?.sessionId || ''}
          title={isAgy ? 'AGY 对话 ID，agy --conversation 用' : isCodex ? 'Codex 会话 ID，codex resume 用' : 'Claude Code 的会话 ID，claude --resume 用'}
        />
        <IdRow label="tmux" value={tmuxTarget(st?.tmux)} title="在主机上用 tmux 操作这个会话，比如 send-keys" />
        <div class="cp-row">
          <span class="dim">模型</span>
          <b>{modelName(st?.model, st?.effort) || '—'}</b>
          {props.canControl && <button onClick={act('/model')}>切换…</button>}
        </div>
        {isCodex && st?.provider && (
          <div class="cp-row">
            <span class="dim">接口来源</span>
            <b>{st.provider}</b>
            <span />
          </div>
        )}
        <div class="cp-row">
          <span class="dim">权限模式</span>
          <b>{(MODE_LABEL[mode] ?? (mode || '—')) + codexPermDetail}</b>
          {props.canControl &&
            (isCodex ? (
              <button onClick={act('/permissions')}>切换…</button>
            ) : (
              <button onClick={() => props.sendKeys(['BTab'])} title="Shift+Tab">
                切换下一个
              </button>
            ))}
        </div>
        <div class="cp-row">
          <span class="dim">上下文</span>
          <b>{st?.contextTokens ? `${fmtTokens(st.contextTokens)} / ${fmtTokens(st.contextWindow!)}${pct !== null ? `（${pct}%）` : ''}` : '—'}</b>
          {isClaude && props.canControl && <button onClick={act('/context')}>明细…</button>}
        </div>
        {ac?.enabled && (
          <div class="cp-row" title="可在右上角「会话设置」里修改或关闭">
            <span class="dim">错误守护</span>
            <b>每 {ac.intervalMin} 分钟发「{ac.prompt.slice(0, 16)}」</b>
            <span class="dim small">会话设置</span>
          </div>
        )}
        {isClaude && props.usage && (
          <div class="cp-usages">
            {props.usage.week && <UsageRow label="本周额度" left={leftOf(props.usage.week.pct)} resetsAt={props.usage.week.resetsAt} />}
            {props.usage.weekOpus && <UsageRow label="本周 Opus" left={leftOf(props.usage.weekOpus.pct)} resetsAt={props.usage.weekOpus.resetsAt} />}
            {props.usage.weekSonnet && <UsageRow label="本周 Sonnet" left={leftOf(props.usage.weekSonnet.pct)} resetsAt={props.usage.weekSonnet.resetsAt} />}
            {props.usage.fiveHour && <UsageRow label="5 小时额度" left={leftOf(props.usage.fiveHour.pct)} resetsAt={props.usage.fiveHour.resetsAt} />}
            {props.usage.error && <span class="dim small">套餐额度：{props.usage.error}</span>}
            <div class="cp-usage-foot">
              {!props.usage.error && <span class="dim small">{Math.max(1, Math.round((Date.now() - props.usage.at) / 60000))} 分钟前查询，每半小时更新</span>}
              {props.onRefreshUsage && (
                <button type="button" class="link" disabled={props.refreshingUsage} onClick={props.onRefreshUsage}>
                  {props.refreshingUsage ? '刷新中…' : '刷新额度'}
                </button>
              )}
            </div>
          </div>
        )}
        {isAgy && (
          <div class="cp-usages">
            {(props.agyUsage?.groups || []).map((g) =>
              g.buckets.map((b) => (
                <UsageRow
                  key={`${g.name}-${b.id}`}
                  label={`${g.name.replace(/ models?$/i, '')} · ${b.window === 'weekly' ? '本周额度' : b.window === '5h' ? '5 小时额度' : b.name}`}
                  left={b.remainingPct}
                  resetsAt={b.resetsAt}
                />
              )),
            )}
            {!props.agyUsage && <span class="dim small">账号额度：读取中…</span>}
            {props.agyUsage?.error && <span class="dim small">账号额度：{props.agyUsage.error}</span>}
            <div class="cp-usage-foot">
              {props.agyUsage && !props.agyUsage.error && <span class="dim small">{Math.max(1, Math.round((Date.now() - props.agyUsage.at) / 60000))} 分钟前查询，每半小时更新</span>}
              {props.onRefreshUsage && (
                <button type="button" class="link" disabled={props.refreshingUsage} onClick={props.onRefreshUsage}>
                  {props.refreshingUsage ? '刷新中…' : '刷新额度'}
                </button>
              )}
            </div>
          </div>
        )}
        {props.canControl && (
          <div class="cp-actions">
            {isAgy ? (
              <>
                <button onClick={act('/conversations')}>历史对话 /conversations</button>
                <button onClick={act('/artifact')}>产物 /artifact</button>
                <button onClick={act('/mcp')}>MCP /mcp</button>
                <button onClick={act('/compact', '压缩上下文？AGY 会总结之前的对话释放空间。')}>压缩上下文 /compact</button>
                <button onClick={act('/clear', '清空对话、开始新会话？之前的对话仍可通过「从历史会话继续」找回。')}>清空对话 /clear</button>
                <button onClick={act('/agents')}>子 agent /agents</button>
                <button onClick={act('/help')}>帮助 /help</button>
              </>
            ) : isCodex ? (
              <>
                <button onClick={act('/status')}>状态 /status</button>
                <button onClick={act('/diff')}>代码变更 /diff</button>
                <button onClick={act('/review')}>代码审查 /review</button>
                <button onClick={act('/compact', '压缩上下文？Codex 会把之前的对话总结成摘要，释放空间。')}>压缩上下文 /compact</button>
                <button onClick={act('/new', '开始一个新的 Codex 对话？之前的对话仍可在历史会话里找回。')}>新建对话 /new</button>
                <button onClick={act('/mcp')}>MCP /mcp</button>
              </>
            ) : (
              <>
                <button onClick={act('/rewind')}>撤回 /rewind</button>
                <button onClick={act('/permissions')}>权限规则 /permissions</button>
                <button onClick={act('/compact', '压缩上下文？Claude 会把之前的对话总结成摘要，释放空间。')}>压缩上下文 /compact</button>
                <button onClick={act('/clear', '清空对话、开始新会话？之前的对话仍可通过「从历史会话继续」找回。')}>清空对话 /clear</button>
                <button onClick={act('/status')}>状态 /status</button>
                <button onClick={act('/config')}>设置 /config</button>
              </>
            )}
          </div>
        )}
        <p class="dim small">带「…」的会打开 {label} 自己的菜单，自动切到终端操作。也可以在输入框里直接输入任何 / 命令。</p>
      </div>
    </Modal>
  );
}

/** A menu on the agent's screen (see server/screen.ts findChoices). */
export interface Choices {
  question: string;
  options: { n: number; label: string; selected: boolean; checked?: boolean; custom?: boolean }[];
  arrow?: boolean;
  multi?: boolean;
}

/** Restart only the claude / agy process; asks first if it is in the middle of something. */
export async function restartAgent(session: SessionInfo, status: Status, args?: string): Promise<boolean> {
  const busy = status === 'busy' || status === 'waiting';
  if (busy && !confirm(`${AGENT_LABEL[session.agent]} 正在执行任务，重启会中断它。确定重启？`)) return false;
  const body = args === undefined ? {} : { args };
  try {
    await api('POST', `/_tw/api/sessions/${session.id}/restart-agent`, body);
  } catch (e: any) {
    // background shells / monitors would end with it: ask, then insist
    if (e.status !== 409) throw e;
    if (!confirm(`${e.message}。\n\n确定仍要重启？`)) return false;
    await api('POST', `/_tw/api/sessions/${session.id}/restart-agent`, { ...body, force: true });
  }
  return true;
}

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

function updatePending(id: number, f: (ps: Pending[]) => Pending[]) {
  const prev = freshPending(id);
  const next = f(prev);
  if (next === prev) return;
  if (next.length) pendingStore.set(id, next);
  else pendingStore.delete(id);
  writePending(id, next);
  pendingSubs.get(id)?.forEach((fn) => fn(next));
}

function clearPending(id: number) {
  updatePending(id, (ps) => (ps.length ? [] : ps));
}

function applySendPhase(sessionId: number, key: number, phase: SendPhase, error?: string, unsure?: boolean) {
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
function arrived(id: number, items: ChatItem[], log?: string, allowFallback = true) {
  if (!items.some((i) => i.role === 'user')) return;
  if (!freshPending(id).length) return;
  updatePending(id, (ps) => reconcilePending(ps, items, { log, allowFallback }));
}

function usePending(id: number): Pending[] {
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

const scaleOf = (el: HTMLElement) => el.getBoundingClientRect().width / (el.offsetWidth || 1) || 1;
/** What is read at the top of a conversation. */
function messageAtTop(el: HTMLElement): ChatCache['topAt'] | null {
  const top = el.getBoundingClientRect().top;
  const at = [...el.querySelectorAll<HTMLElement>('.messages > [data-id]')].reverse().find((m) => m.getBoundingClientRect().top <= top + 1);
  const r = at?.getBoundingClientRect();
  return r ? { id: at!.dataset.id!, part: (top - r.top) / (r.height || 1), z: scaleOf(el) } : null;
}
/** The same place again, if the size is another one by now (sizes.ts: all conversations share it). */
function bringToTop(el: HTMLElement, was: NonNullable<ChatCache['topAt']>) {
  const z = scaleOf(el);
  const r = Math.abs(z - was.z) > 0.005 && el.querySelector(`.messages > [data-id="${was.id}"]`)?.getBoundingClientRect();
  if (r) el.scrollTop += (r.top + r.height * was.part - el.getBoundingClientRect().top) / z;
}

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

const offsetOf = (it: ChatItem) => Number(it.id.split(':')[0]);
/**
 * A cached view brought up to date with a fresh tail page: the new items appended when the page
 * reaches back to where the cache ended (same conversation), else just the page.
 */
function joinTail(c: ChatCache | undefined, pg: Page): Pick<ChatCache, 'items' | 'page'> {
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

const sameState = (
  a: { status: Status; preview: string; error?: string; choices?: Choices | null; suggestion?: string; autoContinue?: AutoContinueState },
  b: typeof a,
) =>
  a.status === b.status &&
  a.preview === b.preview &&
  a.error === b.error &&
  a.suggestion === b.suggestion &&
  JSON.stringify(a.choices ?? null) === JSON.stringify(b.choices ?? null) &&
  JSON.stringify(a.autoContinue ?? null) === JSON.stringify(b.autoContinue ?? null);

interface SearchHit {
  id: string;
  role: 'user' | 'assistant';
  at?: number;
  snippet: string;
}

/** Search bar over this conversation's log: type, pick a result (or step with ↑ ↓) to jump to it. */
function ChatSearch({ sid, onQuery, onPick, onClose }: { sid: number; onQuery: (q: string) => void; onPick: (id: string) => void; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [cur, setCur] = useState(-1);
  const [list, setList] = useState(true);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    const term = q.trim();
    onQuery(term);
    setCur(-1);
    if (!term) return setHits(null);
    let gone = false;
    const t = setTimeout(() => {
      setBusy(true);
      api<{ hits: SearchHit[] }>('GET', `/_tw/api/sessions/${sid}/search?q=${encodeURIComponent(term)}`)
        .then((r) => {
          if (gone) return;
          setHits(r.hits);
          setErr('');
          setList(true);
        })
        .catch((e) => !gone && setErr(e.message))
        .finally(() => !gone && setBusy(false));
    }, 300);
    return () => {
      gone = true;
      clearTimeout(t);
    };
  }, [q, sid]);
  const go = (i: number) => {
    if (!hits?.[i]) return;
    setCur(i);
    setList(false);
    onPick(hits[i].id);
  };
  const count = hits ? (hits.length ? `${cur >= 0 ? `${cur + 1}/` : ''}${hits.length}${hits.length >= 50 ? '+' : ''}` : '无结果') : busy ? '搜索中…' : '';
  return (
    <div class="chat-search">
      <div class="cs-bar">
        <Icon.search />
        <input
          ref={input}
          type="search"
          value={q}
          placeholder="搜索这个会话的聊天记录"
          enterKeyHint="search"
          onInput={(e) => setQ((e.target as HTMLInputElement).value)}
          onFocus={() => setList(true)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose();
            if (e.key === 'Enter') {
              e.preventDefault();
              go(e.shiftKey ? Math.max(0, cur - 1) : Math.min((hits?.length ?? 0) - 1, cur + 1));
            }
          }}
        />
        {count && (
          <button class="link cs-count" onClick={() => setList((v) => !v)} disabled={!hits?.length}>
            {count}
          </button>
        )}
        {/* results are newest first: ↑ goes further back */}
        <button class="icon-btn" aria-label="更早的一条" disabled={!hits || cur >= hits.length - 1} onClick={() => go(cur + 1)}>
          ↑
        </button>
        <button class="icon-btn" aria-label="更新的一条" disabled={!hits || cur <= 0} onClick={() => go(cur - 1)}>
          ↓
        </button>
        <button class="icon-btn" aria-label="关闭搜索" onClick={onClose}>
          ✕
        </button>
      </div>
      {err && <div class="cs-err">{err}</div>}
      {list && !!hits?.length && (
        <ul class="cs-list">
          {hits.map((h, i) => (
            <li key={h.id} class={i === cur ? 'on' : ''} onClick={() => go(i)}>
              <span class="cs-who">{h.role === 'user' ? '我' : 'AI'}</span>
              <span class="cs-snip">
                <Snippet text={h.snippet} q={q.trim()} />
              </span>
              <Time at={h.at} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The snippet with each match marked. */
function Snippet({ text, q }: { text: string; q: string }) {
  if (!q) return <>{text}</>;
  const parts: any[] = [];
  const low = text.toLowerCase();
  const needle = q.toLowerCase();
  let i = 0;
  for (let at = low.indexOf(needle); at !== -1; at = low.indexOf(needle, at + needle.length)) {
    parts.push(text.slice(i, at), <mark key={at}>{text.slice(at, at + needle.length)}</mark>);
    i = at + needle.length;
  }
  parts.push(text.slice(i));
  return <>{parts}</>;
}

/** Marks every match inside the messages (CSS highlights: the DOM is left alone), where supported. */
function useHighlight(root: { current: HTMLElement | null }, q: string, deps: unknown[]) {
  useEffect(() => {
    const reg = (globalThis as any).CSS?.highlights;
    const H = (globalThis as any).Highlight;
    if (!reg || !H) return;
    if (!q || !root.current) return void reg.delete('tw-search');
    const needle = q.toLowerCase();
    const ranges: Range[] = [];
    const walk = document.createTreeWalker(root.current, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const low = (n.nodeValue || '').toLowerCase();
      for (let at = low.indexOf(needle); at !== -1; at = low.indexOf(needle, at + needle.length)) {
        const r = new Range();
        r.setStart(n, at);
        r.setEnd(n, at + needle.length);
        ranges.push(r);
      }
    }
    reg.set('tw-search', new H(...ranges));
    return () => reg.delete('tw-search');
  }, [q, ...deps]);
}

export interface ProjectChatCtx {
  projectId: number;
  projectName: string;
  roleTitle: string;
  roleKey: ProjectRoleKey;
}

function ProjectChatBar({ ctx, onOpenProject }: { ctx: ProjectChatCtx; onOpenProject?: (projectId: number) => void }) {
  return (
    <div class="proj-chat-bar">
      <button type="button" class="proj-chat-back" onClick={() => onOpenProject?.(ctx.projectId)} title={`返回项目「${ctx.projectName}」`}>
        ← 项目：{ctx.projectName}
      </button>
      <span class={`proj-chat-role tag role-${ctx.roleKey}`}>{ctx.roleTitle}</span>
    </div>
  );
}

export function ChatView({
  session,
  onOpenTerminal,
  search = false,
  onSearchClose,
  jump: jumpReq = null,
  onJumpHandled,
  projectCtx = null,
  onOpenAlarms,
  onOpenProject,
}: {
  session: SessionInfo;
  onOpenTerminal: () => void;
  search?: boolean;
  onSearchClose?: () => void;
  jump?: JumpTarget | null;
  onJumpHandled?: () => void;
  projectCtx?: ProjectChatCtx | null;
  /** the project, at its 定时看板; `add`: with a new one for API errors filled in */
  onOpenAlarms?: (projectId: number, add?: boolean) => void;
  onOpenProject?: (projectId: number) => void;
}) {
  // a cache that is behind is still shown at once, then brought up to date
  const cached = useMemo(() => chatCache.get(session.id), [session.id]);
  const current = useMemo(() => cacheUsable(cached, session.activityAt), [session.id]);
  const logRef = useRef(cached?.log);
  const [items, setItems] = useState<ChatItem[]>(cached?.items ?? []);
  const [claude, setClaude] = useState<ClaudeState | null>(cached?.claude ?? null);
  const [panel, setPanel] = useState(false);
  const [update, setUpdate] = useState(false);
  const isClaude = session.agent === 'claude';
  const isCodex = session.agent === 'codex';
  const isAgy = session.agent === 'agy';
  const hasBar = isClaude || isCodex || isAgy;
  const hasUsage = isClaude || isAgy;
  const hasSubs = isClaude || isAgy;
  // shown right away when you press send; removed once the agent's log has the message
  const pending = usePending(session.id);
  const [mail, setMail] = useWaitingMail(session.id, session.mailWaiting ?? 0);
  const canPush = (m: WaitingMail) => session.access === 'control' && !m.sent;
  const mailNow = (uid?: string) => void api<WaitingMail[]>('POST', `/_tw/api/sessions/${session.id}/mail/now`, { uid }).then(setMail, (e) => setError(e.message));
  const [page, setPage] = useState<ChatCache['page'] | null>(cached?.page ?? null);
  const endRef = useRef(cached?.end ?? 0);
  const [state, setState] = useState<{ status: Status; preview: string; error?: string; choices?: Choices | null; suggestion?: string; autoContinue?: AutoContinueState }>({
    status: session.status,
    preview: '',
  });
  // refresh countdown display while an API-error auto-continue timer is armed
  const [, setAcTick] = useState(0);
  const acArmed = !!state.autoContinue?.nextAt;
  useEffect(() => {
    if (!acArmed) return;
    const t = setInterval(() => setAcTick((x) => x + 1), 15_000);
    return () => clearInterval(t);
  }, [acArmed]);
  // the live screen grows at the bottom: follow it unless the user scrolls up to read;
  // after LIVE_RESUME_MS of no interaction, glide back to the bottom automatically
  const LIVE_RESUME_MS = 15_000;
  const livePre = useRef<HTMLPreElement>(null);
  const liveStick = useRef(true);
  const liveAutoUntil = useRef(0);
  const liveResumeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [livePaused, setLivePaused] = useState(false);
  const [liveTall, setLiveTall] = useState(false);
  // and it doesn't shrink back while it is up: a line coming and going made the chat jump
  const liveBox = useRef<HTMLDivElement>(null);
  const clearLiveTimer = () => {
    if (liveResumeTimer.current) {
      clearTimeout(liveResumeTimer.current);
      liveResumeTimer.current = null;
    }
  };
  const resumeLiveScroll = (smooth = true) => {
    clearLiveTimer();
    liveStick.current = true;
    setLivePaused(false);
    const el = livePre.current;
    if (!el) return;
    liveAutoUntil.current = Date.now() + (smooth ? 650 : 120);
    if (smooth) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    else el.scrollTop = el.scrollHeight;
  };
  const scheduleLiveResume = () => {
    clearLiveTimer();
    liveResumeTimer.current = setTimeout(() => {
      liveResumeTimer.current = null;
      resumeLiveScroll(true);
    }, LIVE_RESUME_MS);
  };
  const onLiveInteract = () => {
    liveAutoUntil.current = 0;
    if (!liveStick.current) scheduleLiveResume();
  };
  const onLiveScroll = () => {
    const el = livePre.current;
    if (!el) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (gap <= 24) {
      clearLiveTimer();
      liveStick.current = true;
      setLivePaused(false);
      return;
    }
    if (liveStick.current && Date.now() < liveAutoUntil.current) return;
    liveStick.current = false;
    setLivePaused(true);
    scheduleLiveResume();
  };
  useEffect(() => {
    return () => clearLiveTimer();
  }, []);
  useEffect(() => {
    if (state.status !== 'busy' && state.status !== 'waiting') {
      clearLiveTimer();
      liveStick.current = true;
      setLivePaused(false);
      setLiveTall(false);
    }
  }, [state.status, session.id]);
  useLayoutEffect(() => {
    const el = livePre.current;
    if (el && liveStick.current) {
      liveAutoUntil.current = Date.now() + 120;
      el.scrollTop = el.scrollHeight;
    }
    const box = liveBox.current;
    if (box && box.offsetHeight > parseFloat(box.style.minHeight || '0')) box.style.minHeight = `${box.offsetHeight}px`;
  }, [state.preview]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState('');
  const [online, setOnline] = useState(true);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(cached?.scrollTop == null);
  const restoreTop = useRef(cached?.scrollTop ?? null);
  // last scroll position, kept as we go: the element is already gone when we unmount
  const lastTop = useRef<number | null>(cached?.scrollTop ?? null);
  // older ones are about to come in above: what is seen then stays where it is
  const joining = useRef(false);
  const anchor = useRef<{ el: HTMLElement; id: string; top: number; height: number; at: number } | null>(null);
  // scrolled up a fair way: the ↓ button shows; `unseen`: something new arrived meanwhile
  const [away, setAway] = useState(false);
  const [unseen, setUnseen] = useState(false);
  const id = session.id;
  // idle for a while and still not in the log: it won't come (e.g. the turn was interrupted and
  // Claude put the queued text back into its input box). Say so, with 重发, rather than drop it.
  const idleNow = state.status === 'idle' && pending.some((p) => p.sent && !p.lost);
  useEffect(() => {
    if (!idleNow) return;
    const t = setTimeout(() => updatePending(id, (ps) => ps.map((p) => (p.sent && !p.lost && Date.now() - p.at >= 15000 ? { ...p, lost: true } : p))), 15000);
    return () => clearTimeout(t);
  }, [idleNow, id]);
  const resend = (p: Pending) => {
    stick.current = true;
    // Reuse clientMsgId only if earlier attempt never got HTTP 200 (safe server dedup);
    // if earlier attempt succeeded (agent interrupted/dropped it), use a fresh ID to resend.
    const clientMsgId = !p.sent && !p.unsure && p.clientMsgId ? p.clientMsgId : newClientMsgId();
    updatePending(id, (ps) =>
      ps.map((q) =>
        q.key === p.key
          ? { ...q, clientMsgId, unsure: undefined, sent: false, lost: false, queued: false, retrying: false, error: undefined, at: Date.now(), afterOffset: endRef.current, log: logRef.current }
          : q,
      ),
    );
    sendQueue.enqueue({
      sessionId: id,
      key: p.key,
      clientMsgId,
      text: p.text,
      now: p.now,
      onPhase: (phase, err, unsure) => applySendPhase(id, p.key, phase, err, unsure),
    });
  };
  const forget = (p: Pending) => {
    sendQueue.cancel(id, p.key);
    updatePending(id, (ps) => ps.filter((q) => q.key !== p.key));
  };
  // bumped when the agent switches to another conversation (/clear): start over
  const [generation, setGeneration] = useState(0);
  // too far behind: the latest page is shown, and what was shown before is held here until
  // scrolling up has loaded the gap between them (then they are joined again)
  const behind = useRef(false);
  const held = useRef<{ items: ChatItem[]; page: ChatCache['page']; end: number } | null>(null);
  // the latest page, when it doesn't join what is being read further up: shown once the reader is back at the end.
  // `was`: where what is shown ends
  const ahead = useRef<{ items: ChatItem[]; page: ChatCache['page']; was: number } | null>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const pageRef = useRef(page);
  pageRef.current = page;

  const showAhead = () => {
    const a = ahead.current;
    if (!a) return null;
    ahead.current = null;
    held.current = { items: itemsRef.current, page: pageRef.current!, end: a.was };
    setItems(a.items);
    setPage(a.page);
    return a.page;
  };
  /** The latest page in place of what is shown, which ends before it at `was`: at once, or when who reads further up is done. */
  const skipTo = (items: ChatItem[], page: ChatCache['page'], was: number) => {
    ahead.current = { items, page, was };
    if (stick.current && !hand.busy()) showAhead();
    else setUnseen(true);
  };

  // initial page (tail of the log), then the live stream from where it ended
  useEffect(() => {
    let stop: (() => void) | null = null;
    let cancelled = false;
    setError('');
    // resume from the last byte offset we have (also when the stream has to be reopened)
    const begin = (end: number) => {
        endRef.current = end;
        // one connection for every chat on the page (streams.ts)
        stop = followChat(
          id,
          () => ({ from: endRef.current, log: logRef.current }),
          {
            msg: (fresh: ChatItem[], to) => {
              if (to) endRef.current = to;
              if (fresh.length) {
                const add = (cur: ChatItem[]) => {
                  const seen = new Set(cur.map((i) => i.id));
                  return [...cur, ...fresh.filter((i) => !seen.has(i.id))];
                };
                if (ahead.current) ahead.current.items = add(ahead.current.items);
                else setItems(add);
                arrived(id, fresh, logRef.current, true);
              }
              setPage((pg) => (pg && pg.pending ? { ...pg, pending: false } : pg));
            },
            state: (st: { status: Status; preview: string; error?: string; mode?: string; update?: boolean; choices?: Choices | null; suggestion?: string; autoContinue?: AutoContinueState }) => {
              // only what really changed: a redraw of the whole chat otherwise
              setState((cur) => (sameState(cur, st) ? cur : st));
              setUpdate(!!st.update);
              if (st.mode !== undefined) setClaude((c) => (c && c.mode !== st.mode ? { ...c, mode: st.mode } : c));
            },
            reset: () => {
              dropCache(id);
              clearPending(id);
              logRef.current = undefined;
              held.current = null;
              ahead.current = null;
              setGeneration((g) => g + 1);
            },
            behind: () => {
              behind.current = true;
              setGeneration((g) => g + 1);
            },
          },
          (up) => {
            setOnline(up);
            if (up) sendQueue.poke(id);
          },
        );
    };
    if (generation === 0 && cached && current) {
      // shown from the cache already: reconcile any persisted pending items and continue the stream
      arrived(id, cached.items, cached.log, false);
      begin(cached.end);
    } else if (generation === 0 && cached) {
      // shown from an older cache: fetch the tail and append what's new since
      api<Page>('GET', `/_tw/api/sessions/${id}/messages?limit=30`)
        .then((p) => {
          if (cancelled) return;
          const j = joinTail(cached, p);
          arrived(id, p.items, p.log, false);
          // replaced, not joined; the same conversation: the cached part joins on again once scrolling up gets there
          if (j.page !== cached.page && cached.log && p.log === cached.log && cached.items.length) skipTo(j.items, j.page, cached.end);
          else {
            if (j.page !== cached.page) stick.current = true;
            setItems(j.items);
            setPage(j.page);
          }
          logRef.current = p.log;
          begin(p.end);
        })
        // offline: keep showing the cache; the stream catches up once the server is reachable
        .catch(() => !cancelled && begin(cached.end));
    } else if (behind.current) {
      // far behind: the latest page, joined to what's shown when they meet, else shown on its own
      // with what was there held for when scrolling up reaches it
      behind.current = false;
      const was = { items: itemsRef.current, page: pageRef.current, end: ahead.current?.was ?? endRef.current };
      api<Page>('GET', `/_tw/api/sessions/${id}/messages?limit=30`)
        .then((p) => {
          if (cancelled) return;
          arrived(id, p.items, p.log, false);
          ahead.current = null;
          if (p.log === logRef.current && p.start <= was.end && was.items.length) {
            setItems([...was.items, ...p.items.filter((i) => offsetOf(i) >= was.end)]);
          } else if (p.log === logRef.current && was.items.length && was.page) {
            skipTo(p.items, { start: p.start, hasMore: p.hasMore, pending: !!p.pending, gone: p.gone }, was.end);
          } else {
            stick.current = true;
            setItems(p.items);
            setPage({ start: p.start, hasMore: p.hasMore, pending: !!p.pending, gone: p.gone });
          }
          logRef.current = p.log;
          begin(p.end);
        })
        .catch(() => !cancelled && begin(endRef.current));
    } else {
      // starting over (another conversation): what's shown stays up until the new page is here
      stick.current = true;
      held.current = null;
      ahead.current = null;
      api<Page>('GET', `/_tw/api/sessions/${id}/messages?limit=30`)
        .then((p) => {
          if (cancelled) return;
          arrived(id, p.items, p.log, false);
          setItems(p.items);
          setPage({ start: p.start, hasMore: p.hasMore, pending: !!p.pending, gone: p.gone });
          logRef.current = p.log;
          begin(p.end);
        })
        .catch((e) => !cancelled && setError(e.message));
    }
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [id, generation]);

  // remember the view for next time
  useEffect(() => {
    if (!page) return;
    putCache(id, { items, page, end: ahead.current?.was ?? endRef.current, at: Date.now(), scrollTop: chatCache.get(id)?.scrollTop ?? null, topAt: chatCache.get(id)?.topAt, claude, activityAt: Math.max(session.activityAt, Date.now()), log: logRef.current });
  }, [items, page, claude]);
  useEffect(
    () => () => {
      const c = chatCache.get(id);
      if (c) {
        c.scrollTop = stick.current ? null : lastTop.current;
        c.topAt = (!stick.current && scroller.current && messageAtTop(scroller.current)) || undefined;
        saveChat(id, c);
      }
    },
    [id],
  );

  // model + context usage: refresh when the conversation moves on
  const lastAssistant = items.length ? items[items.length - 1].id : '';
  const firstState = useRef(true);
  useEffect(() => {
    if (!hasBar) return;
    const delay = firstState.current ? 0 : 800;
    firstState.current = false;
    const endpoint = isAgy ? 'agy-state' : isCodex ? 'codex-state' : 'claude-state';
    const t = setTimeout(() => {
      api<ClaudeState | null>('GET', `/_tw/api/sessions/${id}/${endpoint}`).then(
        (st) => st && setClaude((c) => ({ ...st, mode: st.mode || c?.mode })),
        () => {},
      );
    }, delay);
    return () => clearTimeout(t);
  }, [id, lastAssistant, state.status === 'idle']);

  // plan limits: no polling. They only move while the agent works, so ask when the session opens and
  // when it finishes a turn; the server looks it up at most every half hour per machine
  const [usage, setUsage] = useState<ClaudeUsage | null>(null);
  const [agyUsageData, setAgyUsageData] = useState<AgyUsage | null>(null);
  const [refreshingUsage, setRefreshingUsage] = useState(false);
  const loadUsage = useCallback(
    (force = false) => {
      if (!hasUsage) return Promise.resolve();
      const qs = force ? '?refresh=1' : '';
      if (force) setRefreshingUsage(true);
      const req = isAgy
        ? api<AgyUsage | null>('GET', `/_tw/api/sessions/${id}/agy-usage${qs}`).then(
            (u) => setAgyUsageData((old) => (u && !u.error ? u : old && !old.error && !force ? old : u)),
            () => {},
          )
        : api<ClaudeUsage | null>('GET', `/_tw/api/sessions/${id}/claude-usage${qs}`).then(
            (u) => setUsage((old) => (u && !u.error ? u : old && !old.error && !force ? old : u)),
            () => {},
          );
      return req.finally(() => force && setRefreshingUsage(false));
    },
    [id, isAgy, hasUsage],
  );
  useEffect(() => {
    if (isClaude) setUsage(null);
    if (isAgy) setAgyUsageData(null);
  }, [id]);
  const idle = state.status === 'idle';
  useEffect(() => {
    if (hasUsage && document.visibilityState === 'visible') void loadUsage();
  }, [id, idle]);

  // AGY's and Claude's subagents: track live status & progress from parent + subagent transcripts
  const [subagents, setSubagents] = useState<AgySubagent[]>([]);
  const [subOpen, setSubOpen] = useState(false);
  const [subExpanded, setSubExpanded] = useState<string | null>(null);
  const [subRefreshing, setSubRefreshing] = useState(false);
  const subInFlight = useRef(false);
  const subFull = useRef(''); // the one that is open: only it comes with its long texts
  const loadSubagents = useCallback(
    (manual = false) => {
      if (!hasSubs) return Promise.resolve();
      if (subInFlight.current && !manual) return Promise.resolve();
      subInFlight.current = true;
      if (manual) setSubRefreshing(true);
      return api<{ subagents: AgySubagent[] }>('GET', `/_tw/api/sessions/${id}/subagents${subFull.current ? `?full=${encodeURIComponent(subFull.current)}` : ''}`)
        .then((res) => {
          const list = (Array.isArray(res?.subagents) ? res.subagents : []).filter((s) => s.status !== 'killed');
          setSubagents(list); // never opens the panel by itself: it covers the conversation
        })
        .catch(() => {})
        .finally(() => {
          subInFlight.current = false;
          if (manual) setSubRefreshing(false);
        });
    },
    [id, hasSubs],
  );
  useEffect(() => {
    setSubagents([]);
    setSubOpen(false);
    setSubExpanded(null);
    subFull.current = '';
    if (hasSubs) void loadSubagents();
  }, [id, hasSubs, loadSubagents]);
  useEffect(() => {
    if (!hasSubs) return;
    const t = setTimeout(() => {
      if (document.visibilityState === 'visible') void loadSubagents();
    }, 450);
    return () => clearTimeout(t);
  }, [id, hasSubs, lastAssistant, state.status, loadSubagents]);
  const hasRunningSub = hasSubs && subagents.some((s) => s.status === 'running');
  useEffect(() => {
    if (!hasSubs) return;
    const intervalMs = hasRunningSub ? 2500 : state.status === 'busy' ? 4000 : 0;
    const onVis = () => {
      if (document.visibilityState === 'visible') void loadSubagents();
    };
    document.addEventListener('visibilitychange', onVis);
    const t = intervalMs
      ? setInterval(() => {
          if (document.visibilityState === 'visible') void loadSubagents();
        }, intervalMs)
      : null;
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      if (t) clearInterval(t);
    };
  }, [id, hasSubs, hasRunningSub, state.status, loadSubagents]);

  const [customChoice, setCustomChoice] = useState<{ n: number; text: string } | null>(null);
  useEffect(() => {
    if (state.status !== 'waiting' || !state.choices) setCustomChoice(null);
  }, [state.status, !!state.choices]);
  const pickChoice = async (o: Choices['options'][number]) => {
    const ch = state.choices;
    if (!ch) return;
    if (o.custom && !ch.multi) {
      setCustomChoice({ n: o.n, text: '' });
      return;
    }
    if (ch.arrow || ch.multi) {
      const cur = ch.options.find((x) => x.selected)?.n ?? 1;
      const diff = o.n - cur;
      const moves = Array.from({ length: Math.min(18, Math.abs(diff)) }, () => (diff > 0 ? 'Down' : 'Up'));
      await sendKeys([...moves, ch.multi ? 'Space' : 'Enter']);
    } else {
      await sendKeys([String(o.n)]);
    }
  };
  const submitCustomChoice = async (e: Event) => {
    e.preventDefault();
    const ch = state.choices;
    if (!ch || !customChoice || !customChoice.text.trim()) return;
    const text = customChoice.text.trim();
    const targetN = customChoice.n;
    setCustomChoice(null);
    if (ch.arrow) {
      const cur = ch.options.find((x) => x.selected)?.n ?? 1;
      const diff = targetN - cur;
      const moves = Array.from({ length: Math.min(18, Math.abs(diff)) }, () => (diff > 0 ? 'Down' : 'Up'));
      await sendKeys([...moves, 'Enter']);
    } else {
      await sendKeys([String(targetN)]);
    }
    await new Promise((r) => setTimeout(r, 200));
    await api('POST', `/_tw/api/sessions/${id}/input`, { text }).catch((err) => setError(err.message));
  };
  const runCommand = (cmd: string) =>
    new Promise<void>((resolve) => {
      sendQueue.enqueue({
        sessionId: id,
        key: Date.now() + Math.random(),
        clientMsgId: newClientMsgId(),
        text: cmd,
        onPhase: (phase, err) => {
          if (phase === 'sent') {
            if (isInteractive(cmd, session.agent)) onOpenTerminal();
            resolve();
          } else if (phase === 'failed') {
            setError(err || '发送失败');
            resolve();
          }
        },
      });
    });
  const sendKeys = (keys: string[]) => api('POST', `/_tw/api/sessions/${id}/keys`, { keys }).catch((e) => setError(e.message));
  // its program has ended: all of the session is started again, on with the conversation
  const [reviving, setReviving] = useState(false);
  const revive = async () => {
    if (session.adopted && !confirm(`重启会关闭原 tmux 会话「${session.tmux}」并重新创建，对话会接着来。确定重启？`)) return;
    setReviving(true);
    await api('POST', `/_tw/api/sessions/${id}/restart`, {}).catch((e) => setError(e.message));
    setReviving(false);
  };
  // restart feedback: "重启中…" at once, "✓ 已重启" when Claude is back (or after a while), "重启失败"
  const [restart, setRestart] = useState<Restart>('');
  // the server answers once Claude is back up (its input box is on screen), usually a few seconds
  const restartClaude = async () => {
    if (restart === 'run') return;
    setRestart('run');
    const started = Date.now();
    try {
      if (!(await restartAgent(session, state.status))) return setRestart('');
      // a spinner that flashes for a split second reads as a glitch
      await new Promise((r) => setTimeout(r, Math.max(0, 700 - (Date.now() - started))));
      setRestart('done');
      setTimeout(() => setRestart((r) => (r === 'done' ? '' : r)), 2500);
    } catch (e: any) {
      setError(e.message);
      setRestart('fail');
      setTimeout(() => setRestart((r) => (r === 'fail' ? '' : r)), 3000);
    }
  };

  // Claude Code's own rewind menu: pick the message to go back before, optionally undoing code too
  const canRewind = isClaude && session.access === 'control';
  const rewind = () => {
    if (state.status === 'busy') sendKeys(['Escape']);
    runCommand('/rewind');
  };

  // one at a time; after one that didn't come there is a pause, longer each time, before the next by itself
  const older = useRef<{ busy: boolean; failed: number; timer?: ReturnType<typeof setTimeout> }>({ busy: false, failed: 0 });
  const [olderFailed, setOlderFailed] = useState(false);
  useEffect(() => () => clearTimeout(older.current.timer), []);
  const nearTop = () => !!scroller.current && scroller.current.scrollTop < 200;
  const loadOlder = async () => {
    const o = older.current;
    const pg = pageRef.current;
    if (!pg?.hasMore || o.busy) return;
    o.busy = true;
    clearTimeout(o.timer);
    o.timer = undefined;
    setLoadingOlder(true);
    try {
      const p = await api<Page>('GET', `/_tw/api/sessions/${id}/messages?before=${pg.start}&limit=30`, undefined, { timeoutMs: 20_000 });
      o.failed = 0;
      setOlderFailed(false);
      // put in above what is read, it has to be scrolled by as much: not under a finger
      await hand.rest();
      // something else has been loaded in the meantime (a jump, another conversation)
      if (!mountedRef.current || pageRef.current?.start !== pg.start) return;
      joining.current = true;
      const h = held.current;
      if (h && p.start <= h.end) {
        // the gap is filled: what was shown before joins on again, no need to load it twice
        held.current = null;
        setItems((cur) => [...h.items, ...p.items.filter((i) => offsetOf(i) >= h.end), ...cur]);
        setPage((pg) => ({ ...pg!, start: h.page.start, hasMore: h.page.hasMore }));
      } else {
        setItems((cur) => [...p.items, ...cur]);
        setPage((pg) => ({ ...pg!, start: p.start, hasMore: p.hasMore }));
      }
    } catch {
      if (!mountedRef.current) return;
      setOlderFailed(true); // said on the button itself: a message below would change the height of it all
      o.timer = setTimeout(() => {
        o.timer = undefined;
        if (nearTop()) void loadOlder();
      }, Math.min(30_000, 3000 * 2 ** o.failed++));
    } finally {
      o.busy = false;
      if (mountedRef.current) setLoadingOlder(false);
    }
  };

  const expand = async (it: ChatItem) => {
    const off = it.id.split(':')[0];
    try {
      const full = await api<ChatItem[]>('GET', `/_tw/api/sessions/${id}/message?off=${off}`);
      const byId = new Map(full.map((f) => [f.id, f]));
      setItems((cur) => cur.map((c) => byId.get(c.id) ?? c));
    } catch (e: any) {
      setError(e.message);
    }
  };

  // search & notification jump: bring a specific message into view (older pages are loaded down to it first)
  const [query, setQuery] = useState('');
  const [hit, setHit] = useState<string | null>(null);
  const jumpTo = useRef<string | null>(null);
  const hitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevSearch = useRef(search);
  useEffect(() => {
    const wasSearch = prevSearch.current;
    prevSearch.current = search;
    if (search || !wasSearch) return;
    setQuery('');
    setHit(null);
  }, [search]);
  useEffect(() => () => {
    if (hitTimer.current) clearTimeout(hitTimer.current);
  }, []);
  const flashHit = useCallback((hitId: string) => {
    if (hitTimer.current) clearTimeout(hitTimer.current);
    jumpTo.current = hitId;
    setHit(hitId);
    hitTimer.current = setTimeout(() => {
      setHit((cur) => (cur === hitId ? null : cur));
      hitTimer.current = null;
    }, 4500);
  }, []);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const jumpHandledRef = useRef<number | null>(null);
  const jumpBusyRef = useRef<number | null>(null);
  const jumpDeadlineRef = useRef<{ nonce: number; at: number } | null>(null);
  useEffect(() => {
    if (!jumpReq || jumpReq.sessionId !== id || !page) return;
    const reqNonce = jumpReq.nonce;
    if (jumpHandledRef.current === reqNonce) return;

    const finish = (hitId: string | null) => {
      if (jumpHandledRef.current === reqNonce) return;
      jumpHandledRef.current = reqNonce;
      if (jumpBusyRef.current === reqNonce) jumpBusyRef.current = null;
      if (hitId) flashHit(hitId);
      onJumpHandled?.();
    };

    if (ahead.current) return void showAhead(); // what is looked for may be in there; this runs again with it
    const found = resolveJumpItemId(items, jumpReq, { pageStart: page.start, hasMore: page.hasMore });
    if (found) {
      finish(found);
      return;
    }

    const targetOff = jumpReq.messageId ? Number(jumpReq.messageId.split(':')[0]) : jumpReq.offset;
    if (page.hasMore && targetOff !== undefined && Number.isFinite(targetOff) && targetOff < page.start) {
      if (jumpBusyRef.current === reqNonce) return;
      jumpBusyRef.current = reqNonce;
      setLoadingOlder(true);
      api<Page>('GET', `/_tw/api/sessions/${id}/messages?before=${page.start}&limit=10&until=${targetOff}`)
        .then((p) => {
          if (!mountedRef.current) return;
          if (held.current && p.start <= held.current.end) held.current = null;
          const combined = [...p.items, ...itemsRef.current];
          setItems(combined);
          setPage((pg) => (pg ? { ...pg, start: p.start, hasMore: p.hasMore } : { start: p.start, hasMore: p.hasMore, pending: false }));
          const hitId = resolveJumpItemId(combined, jumpReq, { pageStart: p.start, hasMore: p.hasMore });
          finish(hitId);
        })
        .catch((e: any) => {
          if (!mountedRef.current) return;
          setError(e.message);
          finish(null);
        })
        .finally(() => {
          if (jumpBusyRef.current === reqNonce) jumpBusyRef.current = null;
          if (mountedRef.current) setLoadingOlder(false);
        });
      return;
    }

    if (jumpDeadlineRef.current?.nonce !== reqNonce) {
      jumpDeadlineRef.current = { nonce: reqNonce, at: Date.now() + 3500 };
    }
    const waitMs = Math.max(0, jumpDeadlineRef.current.at - Date.now());
    const t = setTimeout(() => {
      if (!mountedRef.current || jumpHandledRef.current === reqNonce) return;
      const late = resolveJumpItemId(itemsRef.current, jumpReq, { pageStart: pageRef.current?.start, hasMore: false });
      if (late) return finish(late);
      const last = [...itemsRef.current].reverse().find((it) => it.role === 'user' || it.role === 'assistant');
      finish(last?.id ?? null);
    }, waitMs);
    return () => clearTimeout(t);
  }, [id, jumpReq?.nonce, page?.start, page?.hasMore, items, flashHit, onJumpHandled]);

  const jump = async (hitId: string) => {
    const off = Number(hitId.split(':')[0]);
    const from = (ahead.current && off >= ahead.current.was && showAhead()) || page;
    if (from?.hasMore && off < from.start) {
      setLoadingOlder(true);
      try {
        const p = await api<Page>('GET', `/_tw/api/sessions/${id}/messages?before=${from.start}&limit=10&until=${off}`);
        if (held.current && p.start <= held.current.end) held.current = null; // loaded past it already
        setItems((cur) => [...p.items, ...cur]);
        setPage((pg) => ({ ...pg!, start: p.start, hasMore: p.hasMore }));
      } catch (e: any) {
        return setError(e.message);
      } finally {
        setLoadingOlder(false);
      }
    }
    if (hitTimer.current) {
      clearTimeout(hitTimer.current);
      hitTimer.current = null;
    }
    jumpTo.current = hitId;
    setHit(hitId);
  };

  // Who scrolls: as long as a finger is on it, or it still runs on, only that does. What the page would do waits until
  // it is at rest.
  const wrote = useRef(-1); // where the page itself has put it
  const put = (el: HTMLElement, top: number) => {
    el.scrollTop = top;
    lastTop.current = wrote.current = el.scrollTop;
  };
  const follow = () => {
    const el = scroller.current;
    if (!el || !stick.current || hand.busy()) return;
    if (ahead.current) showAhead();
    put(el, el.scrollHeight);
  };
  const hand = useHand(scroller, () => {
    follow();
    if (!stick.current && nearTop() && pageRef.current?.hasMore && !older.current.timer) void loadOlder();
  });

  // measured right before the older ones are drawn: the first message on screen
  if (joining.current && scroller.current) {
    joining.current = false;
    const el = scroller.current;
    const top = el.getBoundingClientRect().top;
    const seen = [...el.querySelectorAll<HTMLElement>('.messages > [data-id]')].find((m) => m.getBoundingClientRect().bottom > top);
    if (seen) anchor.current = { el: seen, id: seen.dataset.id!, top: seen.getBoundingClientRect().top, height: el.scrollHeight, at: el.scrollTop };
  }
  // keep the view pinned to the bottom unless the user scrolled up; keep position when prepending
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const a = anchor.current;
    anchor.current = null;
    if (restoreTop.current !== null) {
      put(el, restoreTop.current);
      if (cached?.topAt) bringToTop(el, cached.topAt);
      restoreTop.current = null;
    } else if (a) {
      const now = a.el.isConnected ? a.el : el.querySelector(`.messages > [data-id="${a.id}"]`);
      put(el, now ? el.scrollTop + (now.getBoundingClientRect().top - a.top) / scaleOf(el) : a.at + el.scrollHeight - a.height);
    } else follow();
    if (jumpTo.current) {
      const target = el.querySelector(`[data-id="${jumpTo.current}"]`);
      jumpTo.current = null;
      if (target) {
        stick.current = false;
        target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    }
  }, [items, pending, mail, state.preview, state.status, hit]);

  // ...also when it gets another size: a keyboard opens, a phone is turned. For a moment after that only the user's
  // finger may move it: with the keyboard open, iOS scrolls it up a little once the phone has been turned.
  const fitted = useRef({ size: '', until: 0 });
  const sizeOf = (el: HTMLElement) => `${el.clientWidth}x${el.clientHeight}`;
  const byHand = () => void (fitted.current.until = 0);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const o = new ResizeObserver(() => {
      fitted.current = { size: sizeOf(el), until: Date.now() + 800 };
      follow();
    });
    o.observe(el);
    return () => o.disconnect();
  }, []);

  // new at the bottom while reading further up (older ones prepended don't count)
  const lastId = items[items.length - 1]?.id;
  const seenLast = useRef(lastId);
  useEffect(() => {
    if (lastId !== seenLast.current && seenLast.current !== undefined && !stick.current) setUnseen(true);
    seenLast.current = lastId;
  }, [lastId]);

  const toBottom = () => {
    const el = scroller.current;
    if (!el) return;
    byHand();
    stick.current = true;
    setUnseen(false);
    if (showAhead()) return; // drawn at its end
    // a long way: jump most of it, glide the rest
    if (el.scrollHeight - el.scrollTop - el.clientHeight > el.clientHeight * 3) el.scrollTop = el.scrollHeight - el.clientHeight * 2;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  const onScroll = () => {
    const el = scroller.current!;
    const top = el.scrollTop;
    const up = top < (lastTop.current ?? 0) - 0.5;
    const gap = el.scrollHeight - top - el.clientHeight;
    const byPage = Math.abs(top - wrote.current) < 1;
    const held = hand.busy();
    if (stick.current && !held && (sizeOf(el) !== fitted.current.size || Date.now() < fitted.current.until)) {
      if (gap > 1) put(el, el.scrollHeight);
      return;
    }
    wrote.current = -1;
    // it runs on after the finger, or glides; being at the end already is no reason to wait
    if (!byPage && (held || gap > 2)) hand.moved();
    // A finger that pulls it up a little wants to read there. Without one (the browser brings something into view) it
    // takes more; and with two it is about the size.
    if (gap <= 2) stick.current = true;
    else if (hand.pinching()) stick.current = gap < 60;
    else if (up && !byPage && (held || gap >= 60)) stick.current = false;
    setAway(gap > 300);
    if (stick.current) setUnseen(false);
    lastTop.current = top;
    if (top < 200 && pageRef.current?.hasMore && !older.current.timer) void loadOlder();
  };

  const blocks = useMemo(() => groupItems(items), [items]);
  const messages = useRef<HTMLDivElement>(null);
  useHighlight(messages, search ? query : '', [blocks]);
  const live = state.status === 'busy' || state.status === 'waiting';
  const runningSubs = useMemo(() => (hasSubs ? subagents.filter((s) => s.status === 'running') : []), [hasSubs, subagents]);

  return (
    <div class="chat">
      {hasBar && (
        <ClaudeBar
          agent={isAgy ? 'agy' : isCodex ? 'codex' : 'claude'}
          st={claude}
          usage={usage}
          agyUsage={agyUsageData}
          autoContinue={state.autoContinue ?? session.autoContinue}
          subagents={hasSubs ? subagents : undefined}
          subagentsOpen={subOpen}
          onToggleSubagents={
            hasSubs
              ? () => {
                  setSubOpen((v) => !v);
                }
              : undefined
          }
          update={update}
          restart={restart}
          onOpen={() => setPanel(true)}
          onRestart={session.access === 'control' && !isCodex ? restartClaude : undefined}
        />
      )}
      {projectCtx && (
        <ProjectChatBar ctx={projectCtx} onOpenProject={onOpenProject} />
      )}
      {hasSubs && (
        <SubagentsBar
          list={subagents}
          open={subOpen}
          expandedId={subExpanded}
          refreshing={subRefreshing}
          onToggle={() => {
            setSubOpen((v) => !v);
          }}
          onExpand={(sub) => {
            subFull.current = sub ?? '';
            setSubExpanded(sub);
            if (sub) void loadSubagents(true);
          }}
          onRefresh={() => void loadSubagents(true)}
        />
      )}
      {panel && (
        <ClaudePanel
          session={session}
          st={claude}
          usage={usage}
          agyUsage={agyUsageData}
          autoContinue={state.autoContinue}
          refreshingUsage={refreshingUsage}
          onRefreshUsage={() => void loadUsage(true)}
          canControl={session.access === 'control'}
          onClose={() => setPanel(false)}
          run={runCommand}
          sendKeys={sendKeys}
        />
      )}
      {search && <ChatSearch sid={id} onQuery={setQuery} onPick={jump} onClose={() => onSearchClose?.()} />}
      <PinchZoom name="chat" />
      <div class="scroller" ref={scroller} onScroll={onScroll} onTouchStart={byHand} onWheel={byHand}>
        <div class="messages" ref={messages}>
          {page?.hasMore && (
            <button class="older" onClick={() => void loadOlder()} disabled={loadingOlder}>
              {loadingOlder ? '加载中…' : olderFailed ? '没加载出来，点这里重试' : '加载更早的消息'}
            </button>
          )}
          {page && !items.length && (
            <div class="empty">
              {session.agent === 'bash'
                ? 'Shell 会话没有对话记录，请切换到「终端」。'
                : page.gone
                  ? `这个会话之前的对话记录文件已经不在了（${isClaude ? 'Claude Code 会自动删除 30 天没用过的对话记录' : '被删除了'}），之前的消息看不到了。会话本身还在，接着发消息就行，新的对话会照常显示；「终端」里也还能看到最近的内容。`
                  : page.pending
                    ? '还没有对话。在下方输入开始。'
                    : '没有消息'}
            </div>
          )}
          {!page && !error && <div class="empty">加载中…</div>}
          {blocks.map((b) => (b.kind === 'tools' ? <ToolGroup key={b.items[0].id} sid={id} items={b.items} onExpand={expand} /> : <Message key={b.it.id} sid={id} it={b.it} hit={b.it.id === hit} onExpand={expand} onRewind={canRewind ? rewind : undefined} />))}
          {pending.map((p) => (
            <div key={p.key} class={`msg user pending${p.lost ? ' lost' : p.retrying ? ' retrying' : ''}`}>
              <div class="bubble">
                <ChatContent sid={id} text={p.text} />
                {p.lost ? (
                  <span class="pending-tag lost">
                    <span class="why">{p.unsure ? p.error : p.error ? `发送失败：${p.error}` : `${AGENT_LABEL[session.agent]} 好像没收到这条`}</span>
                    <button onClick={() => resend(p)}>{p.unsure ? '再发一次' : '重发'}</button>
                    <button onClick={() => forget(p)}>不要了</button>
                  </span>
                ) : p.retrying ? (
                  <span class="pending-tag retrying">
                    网络异常，正在重试…
                    <button onClick={() => sendQueue.poke(id)}>立即重试</button>
                    <button onClick={() => forget(p)}>取消</button>
                  </span>
                ) : p.queued ? (
                  <span class="pending-tag queued">
                    等待上一条发出…
                    <button onClick={() => forget(p)}>取消</button>
                  </span>
                ) : (
                  <span class="pending-tag">{!p.sent ? '发送中…' : state.status === 'busy' ? '已发送，忙完手头这一步就会读' : '已发送'}</span>
                )}
              </div>
            </div>
          ))}
          {mail.map((m, i) => (
            <div key={m.uid} class={`msg user pending mail${m.sent ? ' delivered' : ''}`}>
              <div class="bubble">
                <div class="from-name">来自 {m.from}</div>
                <ChatContent sid={id} text={m.text} />
                <span class={`pending-tag queued${m.stuck ? ' stuck' : ''}`}>
                  {m.sent ? (
                    <span>✓ 已送达，{m.why || '等它读'}</span>
                  ) : (
                    <span>
                      <b>未送达</b>，{m.why || '马上送达'}
                      {Date.now() - m.at > 60_000 && `，已等 ${Math.floor((Date.now() - m.at) / 60_000)} 分钟`}
                    </span>
                  )}
                  {canPush(m) && m.paused && (
                    <button onClick={() => api('POST', `/_tw/api/sessions/${id}/mail/continue`).catch((e) => setError(e.message))}>继续</button>
                  )}
                  {m.stuck && <button onClick={onOpenTerminal}>打开终端</button>}
                  {canPush(m) && state.status !== 'dead' && !m.paused && !m.stuck && (
                    <button onClick={() => mailNow(m.uid)} title="现在就插入对话">
                      直接发送
                    </button>
                  )}
                  {canPush(m) && state.status !== 'dead' && !m.stuck && mail.filter(canPush).length > 1 && i === mail.length - 1 && <button onClick={() => mailNow()}>全部直接发送</button>}
                  {canPush(m) && (
                    <button
                      onClick={() =>
                        api('DELETE', `/_tw/api/sessions/${id}/mail/${m.uid}`).then(
                          () => setMail((l) => l.filter((x) => x.uid !== m.uid)),
                          (e) => setError(e.message),
                        )
                      }
                    >
                      取消
                    </button>
                  )}
                </span>
              </div>
            </div>
          ))}
          {live && state.status === 'waiting' && state.choices ? (
            // a menu on screen: show it as buttons; supports numbered, arrow, multi-select, and Other custom text
            <div class="live waiting">
              <div class="live-head">
                <span class="dot waiting" />
                {state.choices.multi ? '等待你选择（可多选，勾选后点确认）' : '等待你选择'}
              </div>
              {state.choices.question && <div class="choice-q">{state.choices.question}</div>}
              <div class="choices">
                {state.choices.options.map((o) => (
                  <button
                    key={o.n}
                    class={`${o.selected ? 'sel' : ''} ${o.checked ? 'checked' : ''}`}
                    disabled={session.access !== 'control'}
                    onClick={() => void pickChoice(o)}
                  >
                    <b>{o.checked !== undefined ? (o.checked ? '☑' : '☐') : state.choices?.arrow ? (o.selected ? '›' : o.n) : o.n}</b>
                    <span>{o.label}</span>
                  </button>
                ))}
              </div>
              {state.choices.multi && session.access === 'control' && (
                <div class="choice-multi-foot">
                  <button type="button" class="primary small-btn" onClick={() => sendKeys(['Enter'])}>
                    确认提交
                  </button>
                </div>
              )}
              {customChoice && session.access === 'control' && (
                <form class="choice-custom" onSubmit={submitCustomChoice}>
                  <input
                    value={customChoice.text}
                    onInput={(e) => setCustomChoice({ ...customChoice, text: (e.target as HTMLInputElement).value })}
                    placeholder="输入自定义回复，回车发送…"
                    autoFocus={!coarsePointer}
                  />
                  <button type="submit" class="primary small-btn" disabled={!customChoice.text.trim()}>
                    发送
                  </button>
                  <button type="button" class="small-btn" onClick={() => setCustomChoice(null)}>
                    取消
                  </button>
                </form>
              )}
              {state.preview && (
                <details class="raw">
                  <summary>查看原始画面</summary>
                  <pre>{state.preview}</pre>
                </details>
              )}
            </div>
          ) : (
            live && (
              <div class={`live ${state.status}${liveTall ? ' tall' : ''}`} ref={liveBox}>
                <div class="live-head">
                  <span class={`dot ${state.status}`} />
                  <span>{state.status === 'waiting' ? '等待你确认（可用下方快捷键，或切到终端）' : '实时画面'}</span>
                  <span class="live-head-actions">
                    {livePaused && (
                      <button type="button" class="link live-resume" onClick={() => resumeLiveScroll(true)}>
                        回到底部 ↓
                      </button>
                    )}
                    <button
                      type="button"
                      class="link live-resume"
                      onClick={() => {
                        if (liveBox.current) liveBox.current.style.minHeight = '';
                        setLiveTall((v) => !v);
                      }}
                    >
                      {liveTall ? '收起' : '展开'}
                    </button>
                  </span>
                </div>
                <pre
                  ref={livePre}
                  onScroll={onLiveScroll}
                  onWheel={onLiveInteract}
                  onTouchStart={onLiveInteract}
                  onPointerDown={onLiveInteract}
                >
                  {state.preview || '思考中…'}
                </pre>
              </div>
            )
          )}
          {hasSubs && !live && runningSubs.length > 0 && (
            <div class="live subagents">
              <div class="live-head">
                <span class="sub-dot running" />
                <span>{runningSubs.length} 个子 Agent 正在后台执行…</span>
                <span class="live-head-actions">
                  <button
                    type="button"
                    class="link live-resume"
                    onClick={() => {
                      setSubOpen(true);
                    }}
                  >
                    查看详情
                  </button>
                </span>
              </div>
              <div class="live-sub-list">
                {runningSubs.map((sub) => (
                  <button
                    key={sub.id}
                    type="button"
                    class="live-sub-row"
                    onClick={() => {
                      subFull.current = sub.id;
                      setSubOpen(true);
                      setSubExpanded(sub.id);
                      void loadSubagents(true);
                    }}
                  >
                    <span class="live-sub-role">{sub.role}</span>
                    {sub.steps ? <span class="live-sub-steps">{sub.steps}步</span> : null}
                    <span class="live-sub-act">{sub.activity || '执行中…'}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
      {(away || unseen) && (
        // beside what two fingers make smaller or bigger, not in it: there an iPhone lost its place
        <div
          class="to-bottom-wrap"
          style={{ marginRight: `${barOf(scroller.current)}px` }}
          onWheel={(e) => {
            byHand();
            scroller.current?.scrollBy(0, e.deltaY);
          }}
        >
          <button class={`to-bottom${unseen ? ' unseen' : ''}`} onClick={toBottom} title={unseen ? '有新消息，回到最下面' : '回到最下面'} aria-label="回到最下面">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 5v14M6 13l6 6 6-6" />
            </svg>
          </button>
        </div>
      )}
      {error && (
        <div class="banner error" onClick={() => setError('')}>
          {error}
        </div>
      )}
      {!online && <div class="banner">连接中断，正在重连…</div>}
      {online && state.status === 'dead' && !session.deleting && (
        <div class="banner error">
          {AGENT_LABEL[session.agent]} 已退出，消息送不进去。重启后会接着原来的对话
          {session.access === 'control' && (
            <>
              {' '}
              <button type="button" class="small-btn" disabled={reviving} onClick={() => void revive()}>
                {reviving ? '重启中…' : '重启'}
              </button>
            </>
          )}
        </div>
      )}
      {online && state.status === 'offline' && !session.deleting && <div class="banner error">主机离线{state.error ? `：${state.error}` : ''}，恢复后会自动重连</div>}
      {state.autoContinue && (state.autoContinue.nextAt || state.autoContinue.paused) && (
        <div class="banner ac-banner">
          <div class="ac-banner-text">
            {state.autoContinue.nextAt ? (
              <>
                <b>检测到 API 错误</b> · 约 {Math.max(1, Math.ceil((state.autoContinue.nextAt - Date.now()) / 60000))} 分钟后自动发送「{state.autoContinue.prompt.slice(0, 24)}」
                {state.autoContinue.maxRetries > 0 ? `（第 ${state.autoContinue.attempts + 1}/${state.autoContinue.maxRetries} 次）` : ''}
              </>
            ) : (
              <>
                <b>检测到 API 错误</b> · 已达连续自动重试上限（{state.autoContinue.maxRetries} 次）
              </>
            )}
            {state.autoContinue.apiError && <span class="ac-banner-err">{state.autoContinue.apiError}</span>}
          </div>
          {session.access === 'control' && (
            <div class="ac-banner-ops">
              <button
                type="button"
                class="primary small-btn"
                onClick={() => api('POST', `/_tw/api/sessions/${id}/auto-continue/action`, { action: 'send-now' }).catch((e) => setError(e.message))}
              >
                立即发送
              </button>
              {state.autoContinue.nextAt && (
                <button
                  type="button"
                  class="ghost small"
                  onClick={() => api('POST', `/_tw/api/sessions/${id}/auto-continue/action`, { action: 'cancel' }).catch((e) => setError(e.message))}
                >
                  取消本次
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {state.autoContinue && !state.autoContinue.inProject && state.autoContinue.apiError && !state.autoContinue.nextAt && !state.autoContinue.paused && (
        <div class="banner ac-banner">
          <div class="ac-banner-text">
            <b>出错停下了</b> · 可以直接再发一条让它继续
            <span class="ac-banner-err">{state.autoContinue.apiError}</span>
          </div>
        </div>
      )}
      {state.autoContinue?.inProject && state.autoContinue.apiError && (
        <div class="banner ac-banner">
          <div class="ac-banner-text">
            <b>检测到 API 错误</b> · {state.autoContinue.alarmSet ? '由项目的定时看板处理' : '项目里还没有设自动继续'}
            <span class="ac-banner-err">{state.autoContinue.apiError}</span>
          </div>
          {projectCtx && (
            <div class="ac-banner-ops">
              <button type="button" class="ghost small" onClick={() => onOpenAlarms?.(projectCtx.projectId, !state.autoContinue?.alarmSet)}>
                {state.autoContinue.alarmSet ? '定时看板' : '设置自动继续'}
              </button>
            </div>
          )}
        </div>
      )}
      {session.access === 'control' ? (
        <Composer
          sessionId={id}
          status={state.status}
          choosing={state.status === 'waiting' && !!state.choices}
          suggestion={state.status === 'idle' ? state.suggestion : ''}
          slash={hasBar}
          agent={session.agent}
          onInteractive={onOpenTerminal}
          onQueuePending={(text, now) => {
            // a shell has no chat log to confirm the message: don't show a placeholder
            if (session.agent === 'bash') return null;
            const key = Date.now() + Math.random();
            const clientMsgId = newClientMsgId();
            stick.current = true;
            // kept until it shows up in the log (and persisted in localStorage across reloads)
            updatePending(id, (ps) => [
              ...ps,
              { key, clientMsgId, text, ...(now ? { now: true } : {}), sent: false, at: Date.now(), afterOffset: endRef.current, log: logRef.current },
            ]);
            return { key, clientMsgId };
          }}
        />
      ) : (
        <div class="readonly">只读：你没有这个会话的操作权限</div>
      )}
    </div>
  );
}

export function Composer(props: {
  sessionId: number;
  status: Status;
  /** offer Claude Code slash commands */
  slash?: boolean;
  agent?: SessionInfo['agent'];
  onInteractive?: () => void;
  onQueuePending: (text: string, now: boolean) => { key: number; clientMsgId: string } | null;
  /** the choices the agent waits for are above as buttons */
  choosing?: boolean;
  /** Claude Code's suggested next message: shown in the empty box, sent as is with 发送 / Enter */
  suggestion?: string;
}) {
  const { sessionId, status, onQueuePending } = props;
  const draftKey = `tw:draft:${sessionId}`;
  const [text, setText] = useState(() => store.get(draftKey) || '');
  const [err, setErr] = useState('');
  const ta = useRef<HTMLTextAreaElement>(null);
  const coarse = coarsePointer;
  // phones: the quick keys stay folded until needed (or the agent waits for something that isn't shown as buttons)
  const [showKeys, setShowKeys] = useState(!coarse);
  const inMenu = status === 'waiting' && !props.choosing;
  const keysOpen = showKeys || inMenu;

  useEffect(() => setText(store.get(draftKey) || ''), [draftKey]);
  // a suggestion in the empty box is sized like text, so it isn't cut off
  const hintText = !text ? props.suggestion || '' : '';
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    if (hintText) el.value = hintText;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, hintText ? 120 : 220) + 'px';
    if (hintText) el.value = '';
  }, [text, hintText]);

  const update = (v: string) => {
    setText(v);
    store.set(draftKey, v || null);
  };

  // Files go into the message as paths, where the cursor was: picked on the host, or uploaded
  // from this device first (the picker / file dialog takes the focus, so the cursor is kept).
  const caret = useRef<{ start: number; end: number; text: string } | null>(null);
  const keepCaret = () => {
    const el = ta.current;
    caret.current = el ? { start: el.selectionStart, end: el.selectionEnd, text: el.value } : null;
  };
  const insertPaths = (paths: string[]) => insertText(paths.map(quotePath).join(' '));
  const insertText = (what: string) => {
    const el = ta.current;
    // the conversation was left meanwhile: into its draft
    const cur = el?.value ?? store.get(draftKey) ?? '';
    const c = caret.current;
    // the kept cursor if nothing changed since; else where the cursor is now, or the end
    const [start, end] = c && c.text === cur ? [c.start, c.end] : el && document.activeElement === el ? [el.selectionStart, el.selectionEnd] : [cur.length, cur.length];
    const before = cur.slice(0, start);
    const after = cur.slice(end);
    const piece = (before && !/\s$/.test(before) ? ' ' : '') + what + (/\n$/.test(what) ? '' : !after || !/^\s/.test(after) ? ' ' : '');
    const next = before + piece + after;
    const pos = before.length + piece.length;
    update(next);
    caret.current = { start: pos, end: pos, text: next }; // the next one goes after this one
    requestAnimationFrame(() => {
      const t = ta.current;
      if (!t) return;
      t.focus();
      t.setSelectionRange(pos, pos);
    });
  };
  const up = useUploads<{ path?: string; rel?: string; name?: string }>(`/_tw/api/sessions/${sessionId}/upload`, (d, name) =>
    insertPaths([markdownForUpload(d.name || name, (d.rel || d.path)!)]),
  );
  const upload = up.add;
  const fileInput = useRef<HTMLInputElement>(null);
  const [attachMenu, setAttachMenu] = useState(false);
  const [picker, setPicker] = useState(false);
  const [docs, setDocs] = useState(false);
  // from the library: into the box, or as a file if it would fill it
  const insertDoc = (d: Doc) => {
    setAttachMenu(false);
    setDocs(false);
    if (d.content.length > DOC_INLINE) upload([new File([d.content], `${d.title}.md`, { type: 'text/markdown' })]);
    else insertText(docText(d));
  };
  const uploadRef = useRef(upload);
  uploadRef.current = upload;

  // files dragged from this computer onto the conversation: uploaded, their paths go into the box
  const root = useRef<HTMLDivElement>(null);
  const canUpload = props.agent !== 'bash';
  useEffect(() => {
    const pane = root.current?.closest('.chat') as HTMLElement | null;
    if (!pane || !canUpload) return;
    return onFileDrop(pane, (list, folders) => {
      keepCaret();
      uploadRef.current(list, folders);
    });
  }, [sessionId, canUpload]);
  const uploading = up.busy;
  const hint = !text.trim() && !uploading ? props.suggestion || '' : '';
  // screenshots pasted into the box are uploaded too
  const onPaste = (e: ClipboardEvent) => {
    const pasted = pastedFiles(e.clipboardData);
    if (!pasted.length) return;
    e.preventDefault();
    keepCaret();
    upload(pasted);
  };

  // optimistic: clear the box and enqueue into the per-session strict FIFO sendQueue so rapid
  // sends or flaky networks never reorder or concatenate messages.
  // now: Claude Code's "send now" (Ctrl+X Ctrl+S) / AGY's Alt+M, into the conversation right away
  // given: sent instead of what is in the box, which stays
  const send = (now = false, given?: string) => {
    const raw = given ?? (text.trim() ? text : hint);
    // Codex and Claude switch to shell mode when a message starts with "!" (old image drafts)
    const msg = props.agent === 'bash' ? raw : withoutLeadingImageBang(raw);
    if (!msg.trim() || (uploading && given === undefined)) return;
    setErr('');
    if (given === undefined) update('');
    // slash commands don't show up as chat messages: no placeholder bubble for them
    // /commands and !shell lines never show up as a message of yours in the log
    // (a path like /mnt/data/... is a message, not a command)
    const isCommand = /^\s*(!|\/[\w:-]+(\s|$))/.test(msg);
    const pendingMeta = isCommand ? null : onQueuePending(msg, now);
    const key = pendingMeta?.key ?? Date.now() + Math.random();
    const clientMsgId = pendingMeta?.clientMsgId ?? newClientMsgId();
    const slashInteractive = !!(props.slash && isInteractive(msg, props.agent));
    sendQueue.enqueue({
      sessionId,
      key,
      clientMsgId,
      text: msg,
      now,
      onPhase: (phase, error, unsure) => {
        if (pendingMeta) {
          applySendPhase(sessionId, key, phase, error, unsure);
        } else if (phase === 'failed') {
          setErr(error || '发送失败');
          if (given !== undefined) return;
          setText((cur) => {
            const restored = cur ? cur : msg;
            store.set(draftKey, restored || null);
            return restored;
          });
        }
        if (phase === 'sent' && slashInteractive) props.onInteractive?.();
      },
    });
  };

  const key = (keys: string[]) => api('POST', `/_tw/api/sessions/${sessionId}/keys`, { keys }).catch((e) => setErr(e.message));
  // interrupt what the agent is doing: Esc for Claude Code / Codex, Ctrl+C in a shell
  // only while working: while it waits for a choice, Esc would cancel the question instead
  const running = status === 'busy';
  const stop = () => key(props.agent === 'bash' ? ['C-c'] : ['Escape']);
  // the suggestion into the box, cursor at the end, to edit it (phones have no Tab key)
  const takeHint = () => {
    update(hint);
    requestAnimationFrame(() => {
      const el = ta.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(hint.length, hint.length);
    });
  };

  // when the first key of Ctrl+X Ctrl+S came; Ctrl+X with text selected is still cut
  const chord = useRef(0);
  const canSendNow = props.agent === 'claude' || props.agent === 'agy';
  const onKeyDown = (e: KeyboardEvent) => {
    if (canSendNow && e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing) {
      const k = e.key.toLowerCase();
      const el = e.target as HTMLTextAreaElement;
      if (props.agent === 'claude' && k === 'x' && el.selectionStart === el.selectionEnd) {
        e.preventDefault();
        chord.current = Date.now();
        return;
      }
      if ((props.agent === 'claude' && k === 's' && Date.now() - chord.current < 2000) || e.key === 'Enter') {
        e.preventDefault();
        chord.current = 0;
        send(true);
        return;
      }
    }
    if (props.agent === 'agy' && e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'm' && running && !e.isComposing) {
      e.preventDefault();
      if (text.trim()) send(true);
      else key(['M-m']);
      return;
    }
    chord.current = 0;
    if (e.key === 'Escape' && running && !e.isComposing) {
      e.preventDefault();
      stop();
      return;
    }
    // Tab (or → at the start) takes the suggestion into the box to edit it
    if (hint && (e.key === 'Tab' || e.key === 'ArrowRight') && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      takeHint();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && !coarse) {
      e.preventDefault();
      send();
    }
  };

  // "/mo" → suggestions; only while the box holds a single command word
  const slashMatch = props.slash ? /^\/([\w-]*)$/.exec(text) : null;
  const suggestions = slashMatch ? slashList(props.agent).filter(([c]) => c.startsWith('/' + slashMatch[1])).slice(0, 8) : [];

  return (
    <div class="composer" ref={root}>
      {suggestions.length > 0 && (
        <div class="slash-list">
          {suggestions.map(([cmd, desc, interactive]) => (
            <button
              key={cmd}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                update(cmd + (interactive ? '' : ' '));
                ta.current?.focus();
              }}
            >
              <b>{cmd}</b>
              <span class="dim">{desc}</span>
              {interactive && <span class="tag">菜单</span>}
            </button>
          ))}
        </div>
      )}
      {keysOpen && (
        <div class="keys">
          {(inMenu ? QUICK_KEYS.flatMap((k) => (k[0] === '⏎' ? [k, SPACE_KEY] : [k])) : QUICK_KEYS).map(([label, keys, title]) => (
            <button key={label} title={title} class={status === 'waiting' && /^\d$/.test(label) ? 'hot' : ''} onMouseDown={(e) => e.preventDefault()} onClick={() => (hint && (label === 'Tab' || label === '⏎') ? takeHint() : key(keys))}>
              {label}
            </button>
          ))}
        </div>
      )}
      {err && <div class="error small">{err}</div>}
      <UploadChips up={up} />
      <div class="input-row">
        {coarse && (
          <button class={`icon-btn ${keysOpen ? 'on' : ''}`} aria-label="快捷键" onMouseDown={(e) => e.preventDefault()} onClick={() => setShowKeys((v) => !v)}>
            <Icon.keys />
          </button>
        )}
        {props.agent !== 'bash' && (
          <>
            <button
              class="icon-btn attach"
              aria-label="添加资料或文件"
              title="资料库里的常用信息、服务器上的文件，或从本机上传（也可以直接粘贴截图）"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                keepCaret();
                setAttachMenu(true);
              }}
            >
              <Icon.clip />
            </button>
            {attachMenu && (
              <Modal title="添加到消息" onClose={() => setAttachMenu(false)}>
                <div class="sheet-list">
                  <DocShortcuts onPick={insertDoc} onAll={() => (setAttachMenu(false), setDocs(true))} />
                  <button onClick={() => (setAttachMenu(false), setPicker(true))}>
                    服务器上的文件<span class="check dim">选文件或文件夹</span>
                  </button>
                  <button onClick={() => (setAttachMenu(false), fileInput.current?.click())}>
                    从本机上传<span class="check dim">图片、文档等</span>
                  </button>
                </div>
                <p class="dim small">选中的内容会插入输入框的光标处，文件插入的是路径。本机文件也可以直接拖到对话里。</p>
              </Modal>
            )}
            {docs && (
              <DocsModal
                draft={text}
                onClose={() => setDocs(false)}
                onInsert={insertDoc}
                onSend={(d) => {
                  setDocs(false);
                  send(false, docText(d).trimEnd());
                }}
              />
            )}
            {picker && (
              <Modal title="选择文件" class="picker" onClose={() => setPicker(false)}>
                <FilesView
                  target={{
                    api: `/_tw/api/sessions/${sessionId}`,
                    key: `pick${sessionId}`,
                    global: false,
                    onPick: (p) => {
                      setPicker(false);
                      insertPaths([p]);
                    },
                  }}
                />
              </Modal>
            )}
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const el = e.target as HTMLInputElement;
                if (el.files?.length) upload(el.files);
                el.value = '';
              }}
            />
          </>
        )}
        <div class="ta-wrap">
          <textarea
            ref={ta}
            rows={1}
            onPaste={onPaste}
            value={text}
            class={hint ? 'has-hint' : ''}
            placeholder={
              hint
                ? coarse
                  ? hint
                  : `${hint}　（Enter 发送，Tab 补全）`
                : coarse
                  ? '输入消息'
                  : running && props.agent === 'claude'
                    ? '输入消息，Enter 发送（排队），Ctrl+X Ctrl+S 立即插入对话'
                    : running && props.agent === 'agy'
                      ? '输入消息，Enter 发送（排队），Ctrl+Enter / Alt+M 立即插入对话'
                      : '输入消息，Enter 发送，Shift+Enter 换行'
            }
            onInput={(e) => update((e.target as HTMLTextAreaElement).value)}
            onKeyDown={onKeyDown}
          />
          {hint && (
            <button class="take-hint" aria-label="补全" title="把建议填进输入框修改（Tab）" onMouseDown={(e) => e.preventDefault()} onClick={takeHint}>
              补全
            </button>
          )}
        </div>
        {running && (
          <button class={`stop ${coarse ? 'round' : ''}`} aria-label="停止" title="停止当前输出（Esc）" onMouseDown={(e) => e.preventDefault()} onClick={stop}>
            <span class="stop-square" />
            {!coarse && '停止'}
          </button>
        )}
        {running && canSendNow && (
          <button
            class={`now ${coarse ? 'round' : ''}`}
            aria-label="立即插入"
            title={props.agent === 'agy' ? '立即插入对话，不等这一轮做完（Ctrl+Enter / Alt+M）' : '立即插入对话，不等这一轮做完（Ctrl+X Ctrl+S）'}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => send(true)}
            disabled={uploading || !text.trim()}
          >
            {coarse ? <Icon.zap /> : '立即插入'}
          </button>
        )}
        <button class={`primary send ${coarse ? 'round' : ''}`} aria-label="发送" onMouseDown={(e) => e.preventDefault()} onClick={() => send()} disabled={uploading || (!text.trim() && !hint)}>
          {coarse ? <Icon.send /> : '发送'}
        </button>
      </div>
    </div>
  );
}
