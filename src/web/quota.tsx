import { useEffect, useState } from 'preact/hooks';
import { api, type ProjectDetail, type SessionInfo } from './api';
import { resetText, type AgyUsage, type ClaudeState, type ClaudeUsage } from './chat';
import { AGENT_LABEL } from './lib';

// What is left of the plans the members of a project run on. A plan belongs to the account a machine is
// logged in to, so all members with the same agent on the same machine share one entry.

type Agent = 'claude' | 'agy' | 'codex';
export interface Left {
  label: string;
  /** percent left */
  left: number;
  resetsAt: string | null;
}
interface Account {
  key: string;
  agent: Agent;
  host: string;
  sessions: number[];
}
export interface Shown {
  /** one plan may have several pools (AGY: one for each family of models) */
  pools: { name: string; limits: Left[] }[];
  /** what there is to say without a limit: the model, or why nothing could be read */
  note: string;
}

const left = (used: number) => Math.max(0, Math.min(100, Math.round(100 - used)));

export function claudeLeft(u: ClaudeUsage | null): Shown {
  const limits: Left[] = [];
  if (u?.fiveHour) limits.push({ label: '5 小时', left: left(u.fiveHour.pct), resetsAt: u.fiveHour.resetsAt });
  if (u?.week) limits.push({ label: '本周', left: left(u.week.pct), resetsAt: u.week.resetsAt });
  return { pools: limits.length ? [{ name: '', limits }] : [], note: limits.length ? '' : u?.error || '没有额度信息' };
}

export function agyLeft(u: AgyUsage | null): Shown {
  const pools = (u?.groups ?? []).map((g) => ({
    name: g.name,
    limits: g.buckets
      .map((b) => ({ label: b.window === '5h' ? '5 小时' : b.window === 'weekly' ? '本周' : b.name, left: b.remainingPct, resetsAt: b.resetsAt }))
      .sort((a, b) => Number(b.label === '5 小时') - Number(a.label === '5 小时')),
  }));
  return { pools, note: pools.length ? '' : u?.error || '没有额度信息' };
}

/** Codex: limits only with a ChatGPT login; over an API just which model it runs. */
export function codexLeft(states: (ClaudeState | null)[], now = Date.now()): Shown {
  const newest = states.filter((s) => s?.limits?.length).sort((a, b) => (b!.limitsAt ?? 0) - (a!.limitsAt ?? 0))[0];
  const limits = (newest?.limits ?? []).map((l) => {
    const over = !!l.resetsAt && Date.parse(l.resetsAt) <= now; // started over since it was noted
    const h = l.minutes / 60;
    return { label: h >= 24 * 6 && h <= 24 * 8 ? '本周' : h >= 24 ? `${Math.round(h / 24)} 天` : `${Math.round(h)} 小时`, left: over ? 100 : left(l.pct), resetsAt: over ? null : l.resetsAt };
  });
  const models = [...new Set(states.map((s) => s?.model && [s.model, s.provider].filter(Boolean).join('，')).filter(Boolean))];
  return { pools: limits.length ? [{ name: '', limits }] : [], note: limits.length ? '' : models.join('；') || '没有额度信息' };
}

async function read(a: Account, force: boolean): Promise<Shown> {
  const qs = force ? '?refresh=1' : '';
  const of = (id: number, what: string) => api('GET', `/_tw/api/sessions/${id}/${what}`);
  if (a.agent === 'claude') return claudeLeft(await of(a.sessions[0], `claude-usage${qs}`));
  if (a.agent === 'agy') return agyLeft(await of(a.sessions[0], `agy-usage${qs}`));
  return codexLeft(await Promise.all(a.sessions.map((id) => of(id, 'codex-state').catch(() => null))));
}

/** as last seen, for the next time a project is opened */
const seen = new Map<string, Shown>();

export function Quota({ detail, sessions }: { detail: ProjectDetail; sessions: SessionInfo[] }) {
  const accounts: Account[] = [];
  for (const m of detail.members) {
    const s = m.sessionId !== null ? sessions.find((x) => x.id === m.sessionId) : undefined;
    if (!s) continue;
    const key = `${m.agent}:${s.hostId}`;
    const a = accounts.find((x) => x.key === key);
    if (a) a.sessions.push(s.id);
    else accounts.push({ key, agent: m.agent, host: s.host, sessions: [s.id] });
  }
  const sig = accounts.map((a) => `${a.key}=${a.sessions.join()}`).join('|');
  const [, redraw] = useState(0);
  const [busy, setBusy] = useState(false);
  const load = (force: boolean) =>
    Promise.all(
      accounts.map(async (a) => {
        const r = await read(a, force).catch((e: any): Shown => ({ pools: [], note: `没有读到：${e?.message || '连接失败'}` }));
        // a failed look doesn't take away what is known
        if (r.pools.length || !seen.get(a.key)?.pools.length) seen.set(a.key, r);
        redraw((n) => n + 1);
      }),
    );
  useEffect(() => {
    void load(false);
    const iv = setInterval(() => !document.hidden && void load(false), 5 * 60_000);
    return () => clearInterval(iv);
  }, [sig]);
  if (!accounts.length) return null;
  const hosts = new Set(accounts.map((a) => a.host)).size;
  return (
    <section class="quota" aria-label="剩余额度">
      <header>
        <h4>剩余额度</h4>
        <button type="button" class="link small" disabled={busy} onClick={() => (setBusy(true), void load(true).finally(() => setBusy(false)))}>
          {busy ? '刷新中…' : '刷新'}
        </button>
      </header>
      {accounts.map((a) => {
        const r = seen.get(a.key);
        const name = `${AGENT_LABEL[a.agent]}${hosts > 1 ? `（${a.host}）` : ''}`;
        if (!r?.pools.length)
          return (
            <div class="quota-row" key={a.key}>
              <b>{name}</b>
              <span class="quota-note">{r ? r.note : '读取中…'}</span>
            </div>
          );
        return r.pools.map((p, i) => (
          <div class="quota-row" key={`${a.key}${i}`}>
            <b>
              {name}
              {p.name && <small>{p.name}</small>}
            </b>
            <div class="quota-limits">
              {p.limits.map((l) => (
                <div key={l.label} class={l.left <= 10 ? 'hi' : l.left <= 30 ? 'mid' : ''} title={resetText(l.resetsAt)}>
                  <span>
                    {l.label} <strong>剩 {l.left}%</strong>
                  </span>
                  <i>
                    <i style={{ width: `${l.left}%` }} />
                  </i>
                  {l.resetsAt && <small>{resetText(l.resetsAt).replace(/（.*/, '')}</small>}
                </div>
              ))}
            </div>
          </div>
        ));
      })}
    </section>
  );
}
