import { shq, type Host } from './host.js';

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
const ERROR_TTL = 60 * 1000;
const cache = new Map<number, { at: number; error: boolean; p: Promise<AgyUsage> }>();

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

async function fetchUsage(host: Host, target?: { socket: string; name: string }): Promise<AgyUsage> {
  const at = Date.now();
  // Inherit proxy env vars from a running agy process (preferring this session's tmux pane) so
  // machines where proxy is toggled per-terminal (e.g. `vpn on`) can reach the quota API over SSH.
  const script = [
    'export PATH="$HOME/.local/bin:$PATH"',
    'command -v agy >/dev/null || { echo "__NO_AGY__"; exit 0; }',
    'cp=""',
    'if [ -n "$1" ] && [ -n "$2" ]; then',
    '  pp=$(tmux -L "$1" display-message -p -t "=$2:" "#{pane_pid}" 2>/dev/null) || pp=""',
    '  for p in $pp $(pgrep -P "$pp" 2>/dev/null); do [ "$(ps -o comm= -p "$p" 2>/dev/null)" = agy ] && { cp=$p; break; }; done',
    'fi',
    'for _p in $cp $(pgrep -u "$(id -u)" -x agy 2>/dev/null); do',
    '  [ -r "/proc/$_p/environ" ] || continue',
    '  while IFS= read -r kv; do',
    '    case "$kv" in http_proxy=*|https_proxy=*|all_proxy=*|no_proxy=*|HTTP_PROXY=*|HTTPS_PROXY=*|ALL_PROXY=*|NO_PROXY=*) export "$kv" ;; esac',
    '  done < <(tr "\\0" "\\n" < "/proc/$_p/environ")',
    '  [ -n "${https_proxy}${HTTPS_PROXY}${all_proxy}${ALL_PROXY}" ] && break',
    'done',
    'if [ -z "${https_proxy}${HTTPS_PROXY}${all_proxy}${ALL_PROXY}" ] && [ -r /etc/vps-proxy/vpn.sh ] && systemctl is-active -q vps-proxy 2>/dev/null; then',
    '  _c=$(cat ~/.config/vps-proxy/cred 2>/dev/null || cat /etc/vps-proxy/cred 2>/dev/null)',
    '  if [ -n "$_c" ]; then',
    '    export http_proxy="http://$_c@127.0.0.1:10809" https_proxy="http://$_c@127.0.0.1:10809" all_proxy="socks5h://$_c@127.0.0.1:10808"',
    '    export HTTP_PROXY="$http_proxy" HTTPS_PROXY="$https_proxy" ALL_PROXY="$all_proxy"',
    '    export no_proxy="localhost,127.0.0.1,::1,10.0.0.0/8,192.168.0.0/16,172.16.0.0/12,.local" NO_PROXY="localhost,127.0.0.1,::1,10.0.0.0/8,192.168.0.0/16,172.16.0.0/12,.local"',
    '  fi',
    'fi',
    'agy usage --json 2>/dev/null',
  ].join('\n');
  try {
    const out = await host.sh(`bash -lc ${shq(script)} -- "$1" "$2"`, [target?.socket ?? '', target?.name ?? ''], undefined, 45_000);
    const text = out.toString('utf8').trim();
    if (text.includes('__NO_AGY__')) return { at, error: '主机上未找到 agy 命令' };
    return parseAgyUsage(text, at);
  } catch (e: any) {
    return { at, error: `查询 AGY 额度失败：${e.message}` };
  }
}

export function agyUsage(host: Host, target?: { socket: string; name: string }, force = false, maxAge = TTL): Promise<AgyUsage> {
  const c = cache.get(host.row.id);
  const ttl = c?.error ? ERROR_TTL : maxAge;
  if (!force && c && Date.now() - c.at < ttl) return c.p;
  const entry = { at: Date.now(), error: false, p: null as unknown as Promise<AgyUsage> };
  entry.p = fetchUsage(host, target).then((res) => {
    entry.error = !!res.error;
    entry.at = Date.now();
    return res;
  });
  cache.set(host.row.id, entry);
  return entry.p;
}
