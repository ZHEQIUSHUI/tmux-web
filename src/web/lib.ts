import { useEffect, useMemo, useState } from 'preact/hooks';
import { type Status } from './api';
import { store } from './storage';

export { store } from './storage';

export const STATUS_LABEL: Record<Status, string> = { starting: '连接中', idle: '空闲', busy: '运行中', waiting: '等待确认', offline: '主机离线', dead: '已退出' };
export const AGENT_LABEL = { claude: 'Claude', codex: 'Codex', agy: 'AGY', bash: 'Shell' } as const;

export const coarsePointer = matchMedia('(pointer: coarse)').matches;

/**
 * EventSource that survives phones: the browser gives up on some errors, and after a phone
 * sleeps a stream can look open while being dead. Reopen when closed, when the server's
 * heartbeat stops arriving, and whenever the page becomes visible or the network comes back.
 */
/**
 * `fresh`: on a broken connection reopen with url() again rather than let the browser retry the
 * old URL (for streams whose position lives in the URL, not in event ids).
 */
export function liveStream(url: () => string, handlers: Record<string, (data: any, ev: MessageEvent) => void>, onLink?: (ok: boolean) => void, opts: { fresh?: boolean } = {}) {
  let es: EventSource | null = null;
  let closed = false;
  let last = Date.now();
  let retry = 0;
  let timer = 0;
  const open = () => {
    if (closed) return;
    es?.close();
    const cur = new EventSource(url());
    es = cur;
    last = Date.now();
    for (const [name, fn] of Object.entries(handlers))
      cur.addEventListener(name, (ev) => {
        last = Date.now();
        fn(JSON.parse((ev as MessageEvent).data), ev as MessageEvent);
      });
    cur.addEventListener('ping', () => (last = Date.now()));
    cur.onopen = () => {
      retry = 0;
      last = Date.now();
      onLink?.(true);
    };
    cur.onerror = () => {
      onLink?.(false);
      if (opts.fresh) cur.close();
      if (cur.readyState === EventSource.CLOSED) {
        clearTimeout(timer);
        timer = window.setTimeout(open, Math.min(15000, 1000 * 2 ** retry++));
      }
    };
  };
  const check = () => {
    if (closed || document.hidden) return;
    if (!es || es.readyState === EventSource.CLOSED || Date.now() - last > 50000) open();
  };
  const iv = window.setInterval(check, 10000);
  document.addEventListener('visibilitychange', check);
  addEventListener('online', check);
  open();
  return () => {
    closed = true;
    clearInterval(iv);
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', check);
    removeEventListener('online', check);
    es?.close();
  };
}

// ---------------- theme ----------------

export type ThemePref = 'auto' | 'light' | 'dark';
export const THEME_LABEL: Record<ThemePref, string> = { auto: '跟随系统', light: '浅色', dark: '深色' };
export const darkMq = matchMedia('(prefers-color-scheme: dark)');

/** Apply a theme preference: data-theme on <html>, and the browser bar color on phones. */
export function applyTheme(pref: ThemePref) {
  const root = document.documentElement;
  if (pref === 'auto') delete root.dataset.theme;
  else root.dataset.theme = pref;
  const dark = pref === 'dark' || (pref === 'auto' && darkMq.matches);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#111317' : '#f6f6f4');
}
export const savedTheme = (): ThemePref => (store.get('tw:theme') as ThemePref) || 'auto';
applyTheme(savedTheme());
darkMq.addEventListener('change', () => applyTheme(savedTheme()));

export function useTheme(): [ThemePref, (t: ThemePref) => void] {
  const [pref, setPref] = useState<ThemePref>(savedTheme);
  return [
    pref,
    (t) => {
      store.set('tw:theme', t === 'auto' ? null : t);
      applyTheme(t);
      setPref(t);
    },
  ];
}

/** Phone layout (list → session navigation) below this width. */
export function useNarrow() {
  const mq = useMemo(() => matchMedia('(max-width: 760px)'), []);
  const [narrow, setNarrow] = useState(mq.matches);
  useEffect(() => {
    const on = () => setNarrow(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [mq]);
  return narrow;
}

export function useHashSession(): [number | null, (id: number | null) => void] {
  const read = () => {
    const m = /^#\/s\/(\d+)/.exec(location.hash);
    return m ? Number(m[1]) : null;
  };
  const [id, setId] = useState(read);
  useEffect(() => {
    const on = () => setId(read());
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return [id, (n) => (location.hash = n === null ? '' : `#/s/${n}`)];
}
/** The global file browser's page: #/files. */
export function useHashFiles(): [boolean, (open: boolean) => void] {
  const read = () => location.hash.startsWith('#/files');
  const [open, setOpen] = useState(read);
  useEffect(() => {
    const on = () => setOpen(read());
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return [open, (o) => (location.hash = o ? '#/files' : '')];
}

/** A file opened in its own page: #/file/<session>?path=<host path>. */
export interface HashFilePreview {
  sid: number;
  path: string;
}
export const filePreviewHref = (sid: number, path: string) => `#/file/${sid}?path=${encodeURIComponent(path)}`;
export function useHashFilePreview(): HashFilePreview | null {
  const read = (): HashFilePreview | null => {
    const m = /^#\/file\/(\d+)\?(.*)$/.exec(location.hash);
    if (!m) return null;
    const path = new URLSearchParams(m[2]).get('path');
    return path === null ? null : { sid: Number(m[1]), path };
  };
  const [preview, setPreview] = useState(read);
  useEffect(() => {
    const on = () => setPreview(read());
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return preview;
}
export const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

export function relTime(ms: number): string {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} 天前`;
  return new Date(ms).toLocaleDateString();
}

/** Short relative time for lists. */
export function ago(ms: number): string {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)}分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)}小时前`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}天前`;
  return new Date(ms).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' });
}

/** Shorten a path for small screens: the last two segments. */
/** What a session is called on the page: a project's member by its name there. (Messages go by `name`.) */
export const shownName = (s: { name: string; member?: { title: string } }) => s.member?.title || s.name;
/** The same where nothing around it says which project. */
export const fullName = (s: { name: string; member?: { title: string; project: string } }) => (s.member ? `${s.member.project} · ${s.member.title}` : s.name);
/** Everything it can be found by. */
export const nameHay = (s: { name: string; member?: { title: string; project: string } }) => `${s.name} ${s.member ? fullName(s) : ''}`;

export const shortPath = (p: string) => {
  const parts = p.split('/').filter(Boolean);
  return parts.length > 2 ? '…/' + parts.slice(-2).join('/') : p;
};

/** Copy text; falls back to a hidden textarea where the clipboard API isn't allowed (plain http). */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall back */
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.append(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    /* not supported */
  }
  ta.remove();
  return ok;
}

/** A path as typed into a message: quoted when it has spaces or shell-special characters. */
export const quotePath = (p: string) => (/[\s"'$`\\]/.test(p) ? `"${p.replace(/(["\\$`])/g, '\\$1')}"` : p);

// ---------------- layout: auto / phone / desktop ----------------

export type LayoutPref = 'auto' | 'mobile' | 'desktop';
export const LAYOUT_LABEL: Record<LayoutPref, string> = { auto: '自动', mobile: '手机版', desktop: '电脑版' };
export const layoutPref = (): LayoutPref => (store.get('tw:layout') as LayoutPref) || 'auto';

/**
 * Forcing a layout on a phone or tablet: the page is laid out at a fixed width and scaled to the
 * screen, so every style for that layout applies as a whole (desktop browsers ignore it).
 */
export function applyLayout() {
  const meta = document.querySelector('meta[name="viewport"]');
  if (!meta) return;
  const auto = 'width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content';
  const p = layoutPref();
  // fixed scale (no pinch / focus zoom): the scaled page always fits the screen
  const fixed = (w: number) => `width=${w}, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content`;
  // the phone layout on a screen held sideways (a tablet): wider, or 480 would be blown up ~3×
  const wide = screen.width > screen.height;
  meta.setAttribute('content', p === 'mobile' ? fixed(wide ? 720 : 480) : p === 'desktop' ? fixed(1180) : auto);
}
/** turning the screen: the forced layout's width follows */
export function followTurns() {
  if (layoutPref() === 'auto') return;
  addEventListener('orientationchange', () => setTimeout(applyLayout, 50));
  screen.orientation?.addEventListener?.('change', applyLayout);
}
export function setLayout(p: LayoutPref) {
  store.set('tw:layout', p === 'auto' ? null : p);
  // a clean start in the new layout
  location.reload();
}
