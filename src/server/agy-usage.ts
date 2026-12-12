import type { Host } from './host.js';

export interface AgyUsageBucket {
  id: string;
  name: string;
  window: string;
  /** percentage used (0..100), matching ClaudeUsage's semantics */
  pct: number;
  /** percentage remaining (0..100) */
  remainingPct: number;
  resetsAt: string | null;
}

export interface AgyUsageGroup {
  name: string;
  description?: string;
  buckets: AgyUsageBucket[];
}

/** Account quota usage reported by `agy usage --json`. */
export interface AgyUsage {
  groups?: AgyUsageGroup[];
  error?: string;
  at: number;
}

const TTL = 30 * 60 * 1000;
const cache = new Map<number, { at: number; p: Promise<AgyUsage> }>();

export function parseAgyUsage(raw: string, at = Date.now()): AgyUsage {
  const trimmed = raw.trim();
  if (!trimmed) return { at, error: '未获取到 AGY 额度信息' };
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end <= start) return { at, error: 'AGY 额度输出格式无法解析' };
  try {
    const o = JSON.parse(trimmed.slice(start, end + 1));
    const rawGroups = o?.command?.data?.groups;
    if (!Array.isArray(rawGroups)) return { at, error: o?.error || '未返回额度分组数据' };
    const groups: AgyUsageGroup[] = [];
    for (const g of rawGroups) {
      if (!g || typeof g.name !== 'string' || !Array.isArray(g.buckets)) continue;
      const buckets: AgyUsageBucket[] = [];
      for (const b of g.buckets) {
        if (!b || typeof b.remaining_fraction !== 'number') continue;
        const rem = Math.max(0, Math.min(1, b.remaining_fraction));
        const remainingPct = Math.round(rem * 100);
        const pct = Math.max(0, Math.min(100, 100 - remainingPct));
        buckets.push({
          id: String(b.id || b.window || b.name || ''),
          name: String(b.name || b.window || ''),
          window: String(b.window || ''),
          pct,
          remainingPct,
          resetsAt: typeof b.reset_time === 'string' && b.reset_time ? b.reset_time : null,
        });
      }
      if (buckets.length) groups.push({ name: g.name, description: typeof g.description === 'string' ? g.description : undefined, buckets });
    }
    return groups.length ? { at, groups } : { at, error: '暂无可用额度数据' };
  } catch (e: any) {
    return { at, error: `解析 AGY 额度失败：${e.message}` };
  }
}

async function fetchUsage(host: Host): Promise<AgyUsage> {
  const at = Date.now();
  try {
    const out = await host.sh(
      `bash -lc 'export PATH="$HOME/.local/bin:$PATH"; command -v agy >/dev/null || { echo "__NO_AGY__"; exit 0; }; agy usage --json 2>/dev/null'`,
      [],
      undefined,
      30_000,
    );
    const text = out.toString('utf8').trim();
    if (text.includes('__NO_AGY__')) return { at, error: '主机上未找到 agy 命令' };
    return parseAgyUsage(text, at);
  } catch (e: any) {
    return { at, error: `查询 AGY 额度失败：${e.message}` };
  }
}

export function agyUsage(host: Host): Promise<AgyUsage> {
  const c = cache.get(host.row.id);
  if (c && Date.now() - c.at < TTL) return c.p;
  const p = fetchUsage(host);
  cache.set(host.row.id, { at: Date.now(), p });
  return p;
}
