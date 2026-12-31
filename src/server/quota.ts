import { agyUsage } from './agy-usage.js';
import { claudeUsage } from './claude-usage.js';
import { q } from './db.js';
import { getLive } from './sessions.js';
import { codexState } from './transcript.js';

// What is left of the plans some sessions run on, for the conditions of project-alarms.ts. The page
// shows the same figures (src/web/quota.tsx).

export type QuotaAgent = 'claude' | 'codex' | 'agy';
export type QuotaWindow = '5h' | 'week';
export interface QuotaLeft {
  window: QuotaWindow | '';
  /** 本周, or 某组模型 本周 */
  label: string;
  left: number;
  resetsAt: string | null;
}

/** Asked again only when the last answer is older than this: the services don't like more. */
export const QUOTA_AGE = 10 * 60_000;
const NAMES: Record<QuotaWindow, string> = { '5h': '5 小时', week: '本周' };
const left = (used: number) => Math.max(0, Math.min(100, Math.round(100 - used)));

/** All limits of that agent's accounts, one account per machine. Throws with the reason when none can be read. */
export async function quotaLeft(agent: QuotaAgent, sessionIds: number[], now = Date.now()): Promise<QuotaLeft[]> {
  const out: QuotaLeft[] = [];
  let why = '';
  const hosts = new Set<number>();
  const newest = new Map<number, { at: number; limits: QuotaLeft[] }>();
  for (const id of sessionIds) {
    const live = getLive(id);
    const row = q.sessionById.get(id);
    if (!live?.host || !row) continue;
    const host = live.host;
    if (agent === 'codex') {
      const file = await live.transcriptPath().catch(() => null);
      const st = file ? await codexState(host, file, row.args).catch(() => null) : null;
      if (!st?.limits?.length || (newest.get(host.row.id)?.at ?? -1) >= (st.limitsAt ?? 0)) continue;
      newest.set(host.row.id, {
        at: st.limitsAt ?? 0,
        limits: st.limits.map((l) => {
          const over = !!l.resetsAt && Date.parse(l.resetsAt) <= now; // started over since it was noted
          const h = l.minutes / 60;
          const window = h >= 24 * 6 && h <= 24 * 8 ? 'week' : h <= 6 ? '5h' : '';
          return { window, label: window ? NAMES[window] : `${Math.round(h)} 小时`, left: over ? 100 : left(l.pct), resetsAt: over ? null : l.resetsAt };
        }),
      });
      continue;
    }
    if (hosts.has(host.row.id)) continue;
    hosts.add(host.row.id);
    if (agent === 'claude') {
      const u = await claudeUsage(host, false, QUOTA_AGE);
      if (u.fiveHour) out.push({ window: '5h', label: NAMES['5h'], left: left(u.fiveHour.pct), resetsAt: u.fiveHour.resetsAt });
      // left out while no window of five hours is running: nothing of it is used
      else if (u.week) out.push({ window: '5h', label: NAMES['5h'], left: 100, resetsAt: null });
      if (u.week) out.push({ window: 'week', label: NAMES.week, left: left(u.week.pct), resetsAt: u.week.resetsAt });
      why ||= u.error ?? '';
    } else {
      const u = await agyUsage(host, { socket: live.target.socket, name: live.target.name }, false, QUOTA_AGE);
      for (const g of u.groups ?? [])
        for (const b of g.buckets) {
          const window = b.window === '5h' ? '5h' : b.window === 'weekly' ? 'week' : '';
          out.push({ window, label: `${g.name} ${window ? NAMES[window] : b.name}`, left: b.remainingPct, resetsAt: b.resetsAt });
        }
      why ||= u.error ?? '';
    }
  }
  for (const n of newest.values()) out.push(...n.limits);
  if (!out.length) throw new Error(why || (agent === 'codex' && sessionIds.length ? '读不到额度（用 API 的 Codex 没有额度信息）' : '读不到额度'));
  return out;
}
