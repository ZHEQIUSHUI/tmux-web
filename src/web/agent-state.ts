// What the bar above a conversation says of its agent: the state and limits the server reports, and the words for them.
import { type AutoContinueState, type Status } from './api';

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

/** A menu on the agent's screen (see server/screen.ts findChoices). */
export interface Choices {
  question: string;
  options: { n: number; label: string; selected: boolean; checked?: boolean; custom?: boolean }[];
  arrow?: boolean;
  multi?: boolean;
}

/** What the agent is at, as the stream of a conversation says it. */
export interface ChatState {
  status: Status;
  preview: string;
  error?: string;
  choices?: Choices | null;
  suggestion?: string;
  autoContinue?: AutoContinueState;
}
