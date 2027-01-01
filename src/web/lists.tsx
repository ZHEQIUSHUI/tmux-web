import { useEffect, useRef, useState } from 'preact/hooks';
import { leftTeam, Pager, ProjectSection, SideSwitch, useSide } from './project-parts';
import { api, type Folder, type Notice, type Me, type ProjectSummary, type SessionInfo, type Status } from './api';
import { AGENT_LABEL, LAYOUT_LABEL, STATUS_LABEL, ago, fullName, nameHay, shownName, coarsePointer, layoutPref, setLayout, shortPath, store, type LayoutPref } from './lib';
import { prefetchAll, prefetchChat } from './chat-cache';
import { Chevron, Icon, Modal, ThemeSwitch } from './ui';

// ---------------- shell ----------------

// ---------------- activity: order, unread ----------------

/**
 * How far back the recent section reaches, per account (kept on the server, a copy in the browser): a slider over 10-minute steps up to an
 * hour, then hours up to a day. Hidden is a separate switch, so the reach is kept for turning it back on.
 */
const RECENT_STEPS = [10, 20, 30, 40, 50, ...Array.from({ length: 24 }, (_, i) => (i + 1) * 60)];
const snap = (m: number) => RECENT_STEPS.reduce((a, b) => (Math.abs(b - m) < Math.abs(a - m) ? b : a));
const readReach = () => {
  const v = Number(store.get('tw:recent-min') ?? 60);
  return v > 0 && Number.isFinite(v) ? snap(v) : 60;
};
// "0" was how hiding used to be stored
const readHidden = () => store.get('tw:recent-off') === '1' || store.get('tw:recent-min') === '0';
/** How far back 最近 reaches, in minutes (also while it is hidden): split views expire with it. */
export const recentReach = () => readReach();
const recentLabel = (m: number) => (!m ? '不显示' : m < 60 ? `${m} 分钟` : `${m / 60} 小时`);

/** The setting, shared by every list on the page: minutes, 0 = section hidden. */
export function useRecentMinutes(): [number, (m: number) => void] {
  const read = () => (readHidden() ? 0 : readReach());
  const [min, setMin] = useState(read);
  useEffect(() => {
    const on = () => setMin(read());
    addEventListener('tw:recent', on);
    return () => removeEventListener('tw:recent', on);
  }, []);
  return [
    min,
    (m) => {
      if (m) store.set('tw:recent-min', String(snap(m)));
      store.set('tw:recent-off', m ? null : '1');
      dispatchEvent(new Event('tw:recent'));
      // kept for the account too, so other devices (and this one after its storage is cleared) have it
      api('PUT', '/_tw/api/me/prefs', m ? { recentMin: snap(m), recentOff: false } : { recentOff: true }).catch(() => {});
    },
  ];
}

/** The account's saved setting (from the server) wins over what this browser had. */
export function applyRecentPref(p: Me['prefs'] = {}) {
  // nothing saved for the account yet: what this browser was set to becomes the account's
  if (p.recentMin === undefined && p.recentOff === undefined) {
    if (store.get('tw:recent-min') !== null || store.get('tw:recent-off') !== null)
      api('PUT', '/_tw/api/me/prefs', readHidden() ? { recentOff: true, recentMin: readReach() } : { recentMin: readReach(), recentOff: false }).catch(() => {});
    return;
  }
  if (typeof p.recentMin === 'number') store.set('tw:recent-min', String(snap(p.recentMin)));
  if (typeof p.recentOff === 'boolean') store.set('tw:recent-off', p.recentOff ? '1' : null);
  dispatchEvent(new Event('tw:recent'));
}

function RecentModal({ minutes, onPick, onClose }: { minutes: number; onPick: (m: number) => void; onClose: () => void }) {
  const [reach, setReach] = useState(minutes || readReach());
  const hidden = !minutes;
  const idx = RECENT_STEPS.indexOf(reach);
  // tick labels under the slider, at their steps
  const ticks: [number, string][] = [
    [10, '10分'],
    [60, '1时'],
    [360, '6时'],
    [720, '12时'],
    [1440, '24时'],
  ];
  const at = (m: number) => `${(RECENT_STEPS.indexOf(m) / (RECENT_STEPS.length - 1)) * 100}%`;
  return (
    <Modal title="「最近」分组" onClose={onClose}>
      <p class="dim small">显示多久以内有过活动的会话。正在运行、等待确认的会话总会显示。按账号保存，所有设备同步。</p>
      <div class={`reach ${hidden ? 'off' : ''}`}>
        <div class="reach-value">{recentLabel(reach)}以内</div>
        <input
          type="range"
          min={0}
          max={RECENT_STEPS.length - 1}
          step={1}
          value={idx}
          disabled={hidden}
          aria-label="时间范围"
          onInput={(e) => {
            const m = RECENT_STEPS[Number((e.target as HTMLInputElement).value)];
            setReach(m);
            onPick(m); // the list follows as you slide
          }}
        />
        <div class="reach-ticks">
          {ticks.map(([m, label]) => (
            <button key={m} class="link" style={{ left: at(m) }} disabled={hidden} onClick={() => (setReach(m), onPick(m))}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <label class="sheet-toggle">
        <span>不显示这个分组</span>
        <input type="checkbox" checked={hidden} onChange={(e) => onPick((e.target as HTMLInputElement).checked ? 0 : reach)} />
      </label>
    </Modal>
  );
}

/** Sessions in use lately: active within `minutes`, or working / waiting right now. */
export function recentSessions(list: SessionInfo[], minutes: number): SessionInfo[] {
  if (!minutes) return [];
  return sortSessions(
    list.filter(
      (s) =>
        // taken out by hand: until the conversation is used again
        !(s.recentHiddenAt !== null && s.activityAt <= s.recentHiddenAt) &&
        (s.status === 'busy' || s.status === 'waiting' || Date.now() - s.activityAt < minutes * 60_000),
    ),
  );
}
/** Out of 最近 until the session is used again. */
const hideFromRecent = (s: SessionInfo) =>
  confirm(`把「${fullName(s)}」移出「最近」？下次有新对话时会自动回来。`) && api('PUT', `/_tw/api/sessions/${s.id}/recent`, { hidden: true }).catch((e) => alert(e.message));
const folderName = (s: SessionInfo, folders: Folder[]) => folders.find((f) => f.id === s.folderId)?.name ?? '未分组';

/** Waiting for you first, then running, then most recently active. */
export function sortSessions(list: SessionInfo[]): SessionInfo[] {
  const rank = (s: SessionInfo) => (s.status === 'waiting' ? 0 : s.status === 'busy' ? 1 : 2);
  return [...list].sort((a, b) => rank(a) - rank(b) || b.activityAt - a.activityAt);
}

/**
 * What you have seen, per session (activity time when you last looked), kept in this browser.
 * A session is unread when it did something after that.
 */
export function useUnread(sessions: SessionInfo[] | null, onScreen: number[]): Set<number> {
  const [seen, setSeen] = useState<Record<number, number>>(() => {
    try {
      return JSON.parse(store.get('tw:seen') || '{}');
    } catch {
      return {};
    }
  });
  const [visible, setVisible] = useState(!document.hidden);
  useEffect(() => {
    const on = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, []);
  const save = (next: Record<number, number>) => {
    store.set('tw:seen', JSON.stringify(next));
    return next;
  };
  // sessions seen for the first time count as read (no flood of dots on first use)
  useEffect(() => {
    if (!sessions) return;
    setSeen((cur) => {
      const missing = sessions.filter((s) => !(s.id in cur));
      if (!missing.length) return cur;
      const next = { ...cur };
      for (const s of missing) next[s.id] = s.activityAt;
      return save(next);
    });
  }, [sessions]);
  // the sessions on screen are being read, as long as the page is in front
  const open = (sessions || []).filter((s) => onScreen.includes(s.id));
  const openKey = open.map((s) => `${s.id}:${s.activityAt}`).join();
  useEffect(() => {
    if (!open.length || !visible) return;
    setSeen((cur) => (open.every((s) => cur[s.id] >= s.activityAt) ? cur : save({ ...cur, ...Object.fromEntries(open.map((s) => [s.id, s.activityAt])) })));
  }, [openKey, visible]);
  return new Set((sessions || []).filter((s) => s.activityAt > (seen[s.id] ?? Infinity) + 1000 && !(onScreen.includes(s.id) && visible)).map((s) => s.id));
}

// ---------------- in-page alerts ----------------

export const alertsEnabled = () => store.get('tw:alerts') !== 'off';

export const NOTICE_ICON: Record<Notice['kind'], string> = { waiting: '⚠', done: '✓', offline: '⚡', ended: '■', auto: '↻', report: '📋' };

export function Toasts({ list, onOpen, onClose }: { list: { key: number; n: Notice }[]; onOpen: (n: Notice) => void; onClose: (key: number) => void }) {
  if (!list.length) return null;
  return (
    <div class="toasts">
      {list.map(({ key, n }) => (
        <div key={key} class={`toast ${n.kind}`} onClick={() => onOpen(n)} role="button">
          <span class="toast-icon">{NOTICE_ICON[n.kind]}</span>
          <span class="toast-main">
            <b>
              {n.session} · {n.title}
            </b>
            {n.text && <span class="toast-text">{n.text}</span>}
          </span>
          <button
            class="toast-x"
            aria-label="关闭"
            onClick={(e) => {
              e.stopPropagation();
              onClose(key);
            }}
          >
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}

// ---------------- folders ----------------

export interface SessionGroup {
  folder: Folder | null;
  sessions: SessionInfo[];
}

/** Sessions by folder (folders in their order, 未分组 last, there even without folders). */
export function groupByFolder(sessions: SessionInfo[], folders: Folder[]): SessionGroup[] {
  const ids = new Set(folders.map((f) => f.id));
  const groups: SessionGroup[] = folders.map((f) => ({ folder: f, sessions: sessions.filter((s) => s.folderId === f.id) }));
  groups.push({ folder: null, sessions: sessions.filter((s) => s.folderId === null || !ids.has(s.folderId)) });
  return groups;
}

/** Which folders are collapsed; remembered in this browser. "u" = the unfiled group. */
export function useCollapsed(): [Set<string>, (key: string) => void] {
  const [set, setSet] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(store.get('tw:collapsed') || '[]'));
    } catch {
      return new Set();
    }
  });
  const toggle = (key: string) =>
    setSet((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      store.set('tw:collapsed', JSON.stringify([...next]));
      return next;
    });
  return [set, toggle];
}

/** A collapsible folder header: arrow, name, count, note. */
export function FolderHeader(props: { group: SessionGroup; open: boolean; onToggle: () => void; onEdit?: () => void; big?: boolean; label?: string; note?: string }) {
  const { folder, sessions } = props.group;
  const waiting = sessions.filter((s) => s.status === 'waiting').length;
  // the two built-in groups look different from your own folders
  const kind = props.label === '最近' ? 'recent' : folder ? 'folder' : 'ungrouped';
  return (
    <div class={`folder-head ${props.big ? 'big' : ''} kind-${kind}`}>
      <button class="folder-toggle" onClick={props.onToggle} aria-expanded={props.open}>
        <Chevron open={props.open} />
        <span class="folder-kind">{kind === 'recent' ? <Icon.clock /> : kind === 'ungrouped' ? <Icon.inbox /> : <Icon.folder />}</span>
        <span class="folder-name">{props.label ?? (folder ? folder.name : '未分组')}</span>
        <span class="folder-count">{sessions.length}</span>
        {/* the note: a faint aside on the title line, cut off when long (the full text: hover, or ⋯) */}
        {(props.note ?? folder?.note) && (
          <span class="folder-note" title={props.note ?? folder!.note}>
            {(props.note ?? folder!.note).split('\n')[0]}
          </span>
        )}
        {!props.open && waiting > 0 && <span class="dot waiting" title={`${waiting} 个等待确认`} />}
      </button>
      {(folder || props.label) && props.onEdit && (
        <button class="icon-btn folder-edit" onClick={props.onEdit} aria-label="编辑文件夹">
          <Icon.more />
        </button>
      )}

    </div>
  );
}

export const moveToFolder = (sessionId: number, folderId: number | null) => api('PUT', `/_tw/api/sessions/${sessionId}/folder`, { folderId }).catch((e) => alert(e.message));

/** A folder's key in the list: its id, or "u" for 未分组. */
const folderKey = (folder: Folder | null) => (folder ? String(folder.id) : 'u');

/**
 * Dragging sessions into folders. A whole folder (header and rows) takes a drop: with a mouse by
 * dragging, on touch screens by holding a row until it lifts, then moving it there.
 */
function useFolderDrop() {
  const [drop, setDrop] = useState<string | null>(null);
  const land = (id: number, key: string) => moveToFolder(id, key === 'u' ? null : Number(key));
  const zone = (key: string) => ({
    'data-folder': key,
    onDragOver: (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes('text/tw-session')) return;
      e.preventDefault();
      setDrop(key);
    },
    onDragLeave: (e: DragEvent) => {
      if (!(e.currentTarget as Node).contains(e.relatedTarget as Node | null)) setDrop((d) => (d === key ? null : d));
    },
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      setDrop(null);
      const id = Number(e.dataTransfer?.getData('text/tw-session'));
      if (id) land(id, key);
    },
  });
  const drag = (s: SessionInfo) =>
    coarsePointer
      ? { onTouchStart: (e: TouchEvent) => touchDrag(e, s, setDrop, land), onContextMenu: (e: Event) => e.preventDefault() }
      : // to a folder, or onto the chat to show it side by side
        { draggable: true, onDragStart: (e: DragEvent) => e.dataTransfer?.setData('text/tw-session', String(s.id)) };
  return { drop, zone, drag };
}

/** Hold a row (a short buzz, the row lifts) and move it: the folder under the finger takes it. */
function touchDrag(e: TouchEvent, s: SessionInfo, setDrop: (key: string | null) => void, land: (id: number, key: string) => void) {
  if (e.touches.length !== 1) return;
  const row = e.currentTarget as HTMLElement;
  const scroller = row.closest<HTMLElement>('.m-list, .session-list');
  const x0 = e.touches[0].clientX;
  const y0 = e.touches[0].clientY;
  let x = x0;
  let y = y0;
  let ghost: HTMLElement | null = null;
  let target: string | null = null;
  let raf = 0;
  const place = () => {
    ghost!.style.transform = `translate(${x}px, ${y}px) translate(-50%, -140%)`;
    target = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-folder]')?.dataset.folder ?? null;
    setDrop(target);
  };
  // near the top or bottom of the list, scroll it so far-away folders can be reached
  const edgeScroll = () => {
    if (scroller) {
      const r = scroller.getBoundingClientRect();
      const step = y < r.top + 56 ? -8 : y > r.bottom - 56 ? 8 : 0;
      if (step) {
        scroller.scrollTop += step;
        place();
      }
    }
    raf = requestAnimationFrame(edgeScroll);
  };
  const timer = setTimeout(() => {
    navigator.vibrate?.(15);
    ghost = document.createElement('div');
    ghost.className = 'drag-ghost';
    ghost.textContent = shownName(s);
    document.body.appendChild(ghost);
    row.classList.add('dragging');
    place();
    raf = requestAnimationFrame(edgeScroll);
  }, 450);
  const move = (ev: TouchEvent) => {
    const t = ev.touches[0];
    if (!ghost) {
      // moved before the hold: an ordinary scroll
      if (Math.hypot(t.clientX - x0, t.clientY - y0) > 10) end();
      return;
    }
    ev.preventDefault();
    x = t.clientX;
    y = t.clientY;
    place();
  };
  const end = (ev?: Event) => {
    clearTimeout(timer);
    cancelAnimationFrame(raf);
    document.removeEventListener('touchmove', move);
    document.removeEventListener('touchend', end);
    document.removeEventListener('touchcancel', end);
    if (!ghost) return;
    ghost.remove();
    row.classList.remove('dragging');
    setDrop(null);
    if (ev?.type === 'touchend' && target !== null && target !== String(s.folderId ?? 'u')) land(s.id, target);
    // the lifted finger would also count as a tap on the row
    const eat = (c: Event) => {
      c.stopPropagation();
      c.preventDefault();
    };
    window.addEventListener('click', eat, true);
    setTimeout(() => window.removeEventListener('click', eat, true), 400);
  };
  document.addEventListener('touchmove', move, { passive: false });
  document.addEventListener('touchend', end);
  document.addEventListener('touchcancel', end);
}

/** The agent's letter on its color, the status dot on its corner: the same on phones and computers. */
function AgentBadge({ s, small }: { s: SessionInfo; small?: boolean }) {
  return (
    <span class={`m-badge ${s.agent} ${small ? 's-badge' : ''}`} title={`${AGENT_LABEL[s.agent]} · ${STATUS_LABEL[s.status]}`}>
      {AGENT_LABEL[s.agent].slice(0, 1)}
      <span class={`m-dot dot ${s.status}`} />
    </span>
  );
}

/** Sessions of team projects, also of who has left the team, are listed there: not once more in 最近 and the folders. */
const teamSessions = (sessions: SessionInfo[], projects: ProjectSummary[] = []) =>
  new Set([...projects.flatMap((p) => p.members.map((m) => m.sessionId)), ...projects.flatMap((p) => leftTeam(p, sessions).map((s) => s.id))]);
/** Members being listed with their team leaves the folder a project came with empty: no need to show it. */
const withoutTeams = (groups: SessionGroup[], projects?: ProjectSummary[]) => {
  const own = new Set((projects || []).map((p) => p.folderId));
  return groups.filter((g) => g.sessions.length || !g.folder || !own.has(g.folder.id));
};

function NewMenu({
  onNewSession,
  onNewProject,
  fab = false,
}: {
  onNewSession: () => void;
  onNewProject?: () => void;
  fab?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: Event) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!onNewProject) {
    return fab ? (
      <button class="fab" onClick={onNewSession} aria-label="新建会话">
        <Icon.plus />
      </button>
    ) : (
      <button class="primary small-btn" onClick={onNewSession}>
        ＋ 新建
      </button>
    );
  }

  return (
    <div class={`new-menu${fab ? ' fab-menu' : ''}`} ref={wrap}>
      {fab ? (
        <button
          type="button"
          class={`fab${open ? ' open' : ''}`}
          onClick={() => setOpen((v) => !v)}
          aria-label="新建"
          aria-expanded={open}
        >
          <Icon.plus />
        </button>
      ) : (
        <button
          type="button"
          class={`primary small-btn new-menu-btn${open ? ' open' : ''}`}
          onClick={() => setOpen((v) => !v)}
          aria-label="新建"
          title="新建"
          aria-expanded={open}
        >
          ＋<span class="new-menu-label"> 新建</span> <span class="new-menu-caret">▸</span>
        </button>
      )}
      {open && (
        <div class={`new-menu-pop${fab ? ' up' : ''}`} role="menu">
          <button
            type="button"
            class="new-menu-item"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onNewSession();
            }}
          >
            <b>会话</b>
            <span class="dim small">单个 AGY / Claude / Codex / Shell</span>
          </button>
          <button
            type="button"
            class="new-menu-item"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onNewProject();
            }}
          >
            <b>项目</b>
            <span class="dim small">多 Agent 角色团队协作</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function Sidebar(props: {
  me: Me;
  hostBanner: boolean;
  sessions: SessionInfo[];
  folders: Folder[];
  projects?: ProjectSummary[];
  currentProject?: number | null;
  onPickProject?: (projectId: number) => void;
  onNewProject?: () => void;
  current: number | null;
  /** sessions on screen (several in a split view) */
  active: number[];
  /** split views to list in 最近, and the open one */
  views: { id: string; ids: number[] }[];
  viewId: string | null;
  onPickView: (id: string) => void;
  onRemoveView: (id: string) => void;
  onPick: (id: number) => void;
  onNew: () => void;
  onFiles: () => void;
  onStats: () => void;
  onFeed: () => void;
  feedCount?: number;
  filesOpen?: boolean;
  onAdmin: () => void;
  onPassword: () => void;
  onLogout: () => void;
  onEditFolder: (f: Folder | null) => void;
  onTokens: () => void;
  unread: Set<number>;
  onMenu: () => void;
}) {
  const { me, sessions } = props;
  const multiHost = new Set(sessions.map((s) => s.hostId)).size > 1;
  const [collapsed, toggle] = useCollapsed();
  const { drop, zone, drag } = useFolderDrop();
  const [query, setQuery] = useState('');
  const [agentFilter, setAgentFilter] = useState<SessionInfo['agent'] | 'all'>('all');
  const [side, setSide] = useSide();
  const inTeams = teamSessions(sessions, props.projects);
  // what the page of sessions lists: its numbers and its filter are about these; a search finds the members of projects too
  const listed = sessions.filter((s) => !inTeams.has(s.id));
  const agentTypes = (['claude', 'codex', 'agy', 'bash'] as SessionInfo['agent'][]).filter((a) => listed.some((s) => s.agent === a));
  const agentCount = (a: SessionInfo['agent']) => listed.filter((s) => s.agent === a).length;
  const activeAgentFilter = agentFilter !== 'all' && agentTypes.includes(agentFilter) ? agentFilter : 'all';
  const q = query.trim().toLowerCase();
  const filtering = !!q || activeAgentFilter !== 'all';
  const visibleProjects = (props.projects || []).filter((p) => !q || `${p.name} ${p.goal}`.toLowerCase().includes(q));
  const visibleSessions = (q ? sessions : listed).filter(
    (s) =>
      (activeAgentFilter === 'all' || s.agent === activeAgentFilter) &&
      (!q || `${nameHay(s)} ${s.note} ${s.title} ${s.cwd} ${s.host} ${AGENT_LABEL[s.agent]}`.toLowerCase().includes(q)),
  );
  const groups = filtering ? groupByFolder(sortSessions(visibleSessions), []) : withoutTeams(groupByFolder(sortSessions(visibleSessions), props.folders), props.projects);
  const [recentMin, setRecentMin] = useRecentMinutes();
  const [recentDlg, setRecentDlg] = useState(false);
  const lately = filtering ? [] : recentSessions(sessions, recentMin);
  const recent = lately.filter((s) => !inTeams.has(s.id));
  // split views stay in 最近 while one of their sessions does
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const recentIds = new Set(lately.map((s) => s.id));
  const views = props.views
    .map((v) => ({ ...v, members: v.ids.map((id) => byId.get(id)).filter((s): s is SessionInfo => !!s) }))
    .filter((v) => v.members.length >= 2 && v.members.some((s) => recentIds.has(s.id)));
  const viewItem = (v: (typeof views)[number]) => {
    const latest = Math.max(...v.members.map((s) => s.activityAt));
    const st = v.members.find((s) => s.status === 'waiting') ?? v.members.find((s) => s.status === 'busy');
    return (
      <div key={`v${v.id}`} class={`session-item view-item ${props.viewId === v.id ? 'active' : ''}`}>
        <button class="view-open" onClick={() => props.onPickView(v.id)} title={v.members.map(shownName).join(' + ')}>
          <span class={`dot ${st?.status ?? 'idle'}`} />
          <span class="s-main">
            <span class="s-name">
              <span class="view-icon">⊞</span> {v.members.map(shownName).join(' + ')}
            </span>
            <span class="s-sub">分屏 · {v.members.length} 个会话</span>
          </span>
          <span class="s-time">{ago(latest)}</span>
        </button>
        <button class="icon-btn view-remove" onClick={() => props.onRemoveView(v.id)} aria-label="移除这个分屏" title="移除这个分屏（不影响会话）">
          ✕
        </button>
      </div>
    );
  };
  // as on phones: keep every chat warm (and saved), fetching only sessions that did something
  const activityKey = sessions.map((x) => x.activityAt).join();
  useEffect(() => {
    const sorted = sortSessions(sessions);
    return prefetchAll([...sorted.filter((x) => props.unread.has(x.id)), ...sorted.filter((x) => !props.unread.has(x.id))]);
  }, [activityKey]);
  // the recent section: name, conversation title and which folder it lives in
  const recentItem = (s: SessionInfo) => (
    <div key={`r${s.id}`} class={`session-item view-item recent-item ${props.active.includes(s.id) ? 'active' : ''}`}>
      <button class="recent-x" onClick={() => hideFromRecent(s)} aria-label="移出最近" title="移出「最近」：这个会话下次有新对话时再回来">
        ✕
      </button>
      <button
        class="view-open"
        onPointerDown={() => prefetchChat(s)}
        onMouseEnter={() => prefetchChat(s)}
        onClick={() => props.onPick(s.id)}
        {...drag(s)}
        title={s.title || undefined}
      >
        <AgentBadge s={s} small />
        <span class="s-main">
          <span class="s-name">
            {shownName(s)}
            {props.unread.has(s.id) && <span class="unread" />}
          </span>
          <span class="s-sub">
            <span class="s-folder">{folderName(s, props.folders)}</span>
            {s.title ? ` · ${s.title}` : ''}
          </span>
        </span>
        {s.deleting ? <span class="s-time undeleted">没删掉</span> : <span class="s-time">{ago(s.activityAt)}</span>}
      </button>
    </div>
  );
  const item = (s: SessionInfo) => (
    <button
      key={s.id}
      class={`session-item ${props.active.includes(s.id) ? 'active' : ''}`}
      onPointerDown={() => prefetchChat(s)}
      onMouseEnter={() => prefetchChat(s)}
      onClick={() => props.onPick(s.id)}
      {...drag(s)}
      title={s.note || undefined}
    >
      <AgentBadge s={s} small />
      <span class="s-main">
        <span class="s-name">
          {shownName(s)}
          {props.unread.has(s.id) && <span class="unread" title="有新动态" />}
        </span>
        <span class="s-sub">
          {s.note ||
            s.member?.project ||
            `${AGENT_LABEL[s.agent]}${multiHost ? ` · ${s.host}` : ''}${s.owner !== me.username ? ` · ${s.owner}` : ''}${s.access === 'view' ? ' · 只读' : ''}`}
        </span>
      </span>
      {s.deleting ? <span class="s-time undeleted">没删掉</span> : <span class="s-time">{ago(s.activityAt)}</span>}
    </button>
  );
  // each page has its own search box and, while searching, finds both kinds
  const search = () => (
            <label class="side-search">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round">
                <circle cx="11" cy="11" r="7" />
                <path d="M20 20l-3.5-3.5" />
              </svg>
              <input type="search" value={query} onInput={(e) => setQuery((e.target as HTMLInputElement).value)} placeholder="搜索会话和项目 (Ctrl+K)" />
              {query && (
                <button type="button" class="side-clear" aria-label="清除搜索" onClick={() => setQuery('')}>
                  ✕
                </button>
              )}
            </label>
  );
  const projectList = () =>
    visibleProjects.length > 0 && (
          <ProjectSection
            projects={visibleProjects}
            sessions={sessions || []}
            currentProject={props.currentProject}
            drag={(id) => {
              const s = coarsePointer ? undefined : sessions.find((x) => x.id === id);
              return s && drag(s);
            }}
            active={props.active}
            unread={props.unread}
            collapsed={collapsed}
            toggle={toggle}
            onPick={props.onPickProject}
            onPickSession={props.onPick}
          />
    );
  const sessionList = () => (
    <>
        {sessions.length > 0 && (
          <>
        {(recent.length > 0 || views.length > 0) && (
          <div class="folder kind-recent" key="recent">
            <FolderHeader label="最近" note={`${recentLabel(recentMin)}内有活动`} group={{ folder: null, sessions: recent }} open={!collapsed.has('r')} onToggle={() => toggle('r')} onEdit={() => setRecentDlg(true)} />
            {!collapsed.has('r') && (
              <div class="folder-body">
                {views.map(viewItem)}
                {recent.map(recentItem)}
              </div>
            )}
          </div>
        )}
        {filtering ? (
          visibleSessions.length ? (
            <div class="folder-body">{sortSessions(visibleSessions).map(item)}</div>
          ) : (
            !visibleProjects.length && <p class="dim small pad">没有匹配的会话</p>
          )
        ) : (
          groups.map((g) => {
            const key = folderKey(g.folder);
            const open = !collapsed.has(key);
            return (
              <div class={`folder ${g.folder ? 'kind-folder' : 'kind-ungrouped'} ${drop === key ? 'drop' : ''}`} key={key} {...zone(key)}>
                <FolderHeader group={g} open={open} onToggle={() => toggle(key)} onEdit={g.folder ? () => props.onEditFolder(g.folder) : undefined} />
                {open && (g.sessions.length || g.folder) && (
                  <div class="folder-body">{g.sessions.length ? g.sessions.map(item) : <p class="dim small folder-empty">空文件夹。把会话拖到这里，或在会话设置里选择文件夹。</p>}</div>
                )}
              </div>
            );
          })
        )}
          </>
        )}
    </>
  );
  return (
    <aside class="sidebar">
      <div class="side-head">
        <span class="brand">Banyan</span>
        <button class="icon-btn badge-btn" onClick={props.onFeed} aria-label="全局动态" title="全局动态 (Alt+A)">
          <Icon.bell />
          {!!props.feedCount && <span class="badge-num">{props.feedCount > 99 ? '99+' : props.feedCount}</span>}
        </button>
        <button class="icon-btn" onClick={props.onStats} aria-label="服务器资源" title="服务器资源">
          <Icon.gauge />
        </button>
        <button class={`icon-btn ${props.filesOpen ? 'on' : ''}`} onClick={props.onFiles} aria-label="文件浏览器" title="文件浏览器">
          <Icon.files />
        </button>
        <button class="icon-btn" onClick={() => props.onEditFolder(null)} aria-label="新建文件夹" title="新建文件夹">
          <Icon.folderPlus />
        </button>
        <NewMenu onNewSession={props.onNew} onNewProject={props.onNewProject} />
      </div>
      {props.hostBanner && (
        <button class="host-banner" onClick={props.onAdmin}>
          有主机连不上，点此查看
        </button>
      )}
      <SideSwitch
        side={side}
        onPick={(k) => (setSide(k), setQuery(''), setAgentFilter('all'))}
        projects={(props.projects || []).length}
        sessions={listed.length}
        waiting={{ proj: sessions.some((s) => s.status === 'waiting' && inTeams.has(s.id)), sess: sessions.some((s) => s.status === 'waiting' && !inTeams.has(s.id)) }}
      />
      {recentDlg && <RecentModal minutes={recentMin} onPick={setRecentMin} onClose={() => setRecentDlg(false)} />}
      <Pager
        side={side}
        proj={
          <>
            {sessions.length > 4 && <div class="side-filter">{search()}</div>}
            <nav class="session-list" aria-label="项目">
              {projectList()}
              {!!q && sessionList()}
              {!q && !visibleProjects.length && (
          <div class="side-empty">
            <p>把几个 agent 组成一个团队，由负责人带着做一件事。</p>
            <button type="button" class="primary" onClick={props.onNewProject}>
              新建项目
            </button>
          </div>
              )}
            </nav>
          </>
        }
        sess={
          <>
            {(sessions.length > 4 || agentTypes.length > 1) && (
              <div class="side-filter">
                {sessions.length > 4 && search()}
                {agentTypes.length > 1 && (
            <div class="agent-pills" key="agent-pills" role="tablist" aria-label="按类型筛选">
              <button key="all" type="button" class={`agent-pill ${activeAgentFilter === 'all' ? 'on' : ''}`} onClick={() => setAgentFilter('all')}>
                全部 <span class="ap-n">{listed.length}</span>
              </button>
              {agentTypes.map((a) => (
                <button key={a} type="button" class={`agent-pill ${a} ${activeAgentFilter === a ? 'on' : ''}`} onClick={() => setAgentFilter(activeAgentFilter === a ? 'all' : a)}>
                  <span class={`ap-dot ${a}`} />
                  {AGENT_LABEL[a]} <span class="ap-n">{agentCount(a)}</span>
                </button>
              ))}
            </div>
                )}
              </div>
            )}
            <nav class="session-list" aria-label="会话">
              {!!q && projectList()}
              {sessionList()}
              {!sessions.length && <p class="dim small pad">还没有会话，点「新建」开始。</p>}
            </nav>
          </>
        }
      />
      {/* the rarely used settings live behind ⚙ (the same sheet as 我的 on phones): a narrow list can't push them out */}
      <div class="side-foot">
        <span class="dim small side-user" title={me.username}>
          {me.username}
        </span>
        <span class="spacer" />
        <button class="icon-btn" onClick={props.onMenu} aria-label="设置" title="设置：外观、提醒、「最近」范围、布局、账号、密码、令牌、退出">
          <Icon.gear />
        </button>
      </div>
    </aside>
  );
}

/** Phone home screen: grouped session rows (iOS-style lists), search, a floating + button. */
export function MobileHome(props: {
  me: Me;
  sessions: SessionInfo[] | null;
  folders: Folder[];
  projects?: ProjectSummary[];
  onPickProject?: (projectId: number) => void;
  onNewProject?: () => void;
  hostBanner: boolean;
  onPick: (id: number) => void;
  onNew: () => void;
  onFiles: () => void;
  onStats: () => void;
  onFeed: () => void;
  feedCount?: number;
  filesOpen?: boolean;
  onMenu: () => void;
  onAdmin: () => void;
  onEditFolder: (f: Folder | null) => void;
  unread: Set<number>;
}) {
  const { sessions } = props;
  const multiHost = new Set((sessions || []).map((s) => s.hostId)).size > 1;
  const [collapsed, toggle] = useCollapsed();
  const { drop, zone, drag } = useFolderDrop();
  const [query, setQuery] = useState('');
  const [agentFilter, setAgentFilter] = useState<SessionInfo['agent'] | 'all'>('all');
  const [side, setSide] = useSide();
  const inTeams = teamSessions(sessions || [], props.projects);
  // what the page of sessions lists: its numbers and its filter are about these; a search finds the members of projects too
  const listed = (sessions || []).filter((s) => !inTeams.has(s.id));
  const agentTypes = (['claude', 'codex', 'agy', 'bash'] as SessionInfo['agent'][]).filter((a) => listed.some((s) => s.agent === a));
  const agentCount = (a: SessionInfo['agent']) => listed.filter((s) => s.agent === a).length;
  const activeAgentFilter = agentFilter !== 'all' && agentTypes.includes(agentFilter) ? agentFilter : 'all';
  const q = query.trim().toLowerCase();
  const filtering = !!q || activeAgentFilter !== 'all';
  const visibleProjects = (props.projects || []).filter((p) => !q || `${p.name} ${p.goal}`.toLowerCase().includes(q));
  const shown = (q ? sessions || [] : listed).filter(
    (s) =>
      (activeAgentFilter === 'all' || s.agent === activeAgentFilter) &&
      (!q || `${nameHay(s)} ${s.note} ${s.title} ${s.cwd} ${s.host} ${AGENT_LABEL[s.agent]}`.toLowerCase().includes(q)),
  );
  const sorted = sortSessions(shown);
  const groups = filtering ? groupByFolder(sorted, []) : withoutTeams(groupByFolder(sorted, props.folders), props.projects);
  const [recentMin, setRecentMin] = useRecentMinutes();
  const [recentDlg, setRecentDlg] = useState(false);
  const recent = filtering ? [] : recentSessions(sessions || [], recentMin).filter((s) => !inTeams.has(s.id));
  const recentRow = (s: SessionInfo) => (
    <button key={`r${s.id}`} class={`m-row ${s.status}`} onPointerDown={() => prefetchChat(s)} onClick={() => props.onPick(s.id)} {...drag(s)}>
      <span
        class="recent-x"
        role="button"
        aria-label="移出最近"
        title="移出「最近」：下次有新对话时再回来"
        // not a long press to drag the row, nor a tap opening it
        onTouchStart={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => (e.stopPropagation(), hideFromRecent(s))}
      >
        ✕
      </span>
      <AgentBadge s={s} />
      <span class="m-main">
        <span class="m-name">
          {shownName(s)}
          {props.unread.has(s.id) && <span class="unread" />}
        </span>
        <span class="m-sub">
          <span class="m-folder">{folderName(s, props.folders)}</span>
          {s.title ? ` · ${s.title}` : ''}
        </span>
      </span>
      {s.status !== 'idle' ? <span class={`m-pill ${s.status}`}>{s.deleting ? '没删掉' : STATUS_LABEL[s.status]}</span> : <span class="m-time">{ago(s.activityAt)}</span>}
    </button>
  );
  const count = (st: Status) => (sessions || []).filter((s) => s.status === st).length;
  // of both pages; how many there are is said on each
  const summary = [count('busy') && `${count('busy')} 个运行中`, count('waiting') && `${count('waiting')} 个等待确认`].filter(Boolean).join(' · ');
  // warm up every session's latest messages (unread first), so opening one is instant;
  // reruns when activity changes, and only sessions that did something get fetched again
  const activityKey = (sessions || []).map((x) => x.activityAt).join();
  useEffect(() => {
    if (!sessions) return;
    const sorted = sortSessions(sessions);
    return prefetchAll([...sorted.filter((x) => props.unread.has(x.id)), ...sorted.filter((x) => !props.unread.has(x.id))]);
  }, [activityKey]);
  const row = (s: SessionInfo) => (
    <button key={s.id} class={`m-row ${s.status}`} onPointerDown={() => prefetchChat(s)} onClick={() => props.onPick(s.id)} {...drag(s)}>
      <AgentBadge s={s} />
      <span class="m-main">
        <span class="m-name">
          {shownName(s)}
          {props.unread.has(s.id) && <span class="unread" />}
        </span>
        <span class="m-sub">
          {s.note || s.member?.project || (
            <span class="mono">
              {multiHost ? `${s.host}:` : ''}
              {shortPath(s.cwd)}
            </span>
          )}
        </span>
      </span>
      {s.status !== 'idle' ? <span class={`m-pill ${s.status}`}>{s.deleting ? '没删掉' : STATUS_LABEL[s.status]}</span> : <span class="m-time">{ago(s.activityAt)}</span>}
      <span class="m-chev">
        <Chevron open={false} />
      </span>
    </button>
  );
  const search = () =>
    !!sessions && sessions.length > 4 && (
          <label class="m-search">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round">
              <circle cx="11" cy="11" r="7" />
              <path d="M20 20l-3.5-3.5" />
            </svg>
            <input type="search" value={query} onInput={(e) => setQuery((e.target as HTMLInputElement).value)} placeholder="搜索名称、备注、路径" />
          </label>
    );
  const projectList = () =>
    visibleProjects.length > 0 && (
          <ProjectSection
            projects={visibleProjects}
            sessions={sessions || []}
            // (not said which one is open: its members would unfold under the page sliding in)
            active={[]}
            unread={props.unread}
            collapsed={collapsed}
            toggle={toggle}
            onPick={props.onPickProject}
            onPickSession={props.onPick}
          />
    );
  const sessionList = () => (
    <>
        {!!sessions?.length && (
          <>
        {recent.length > 0 && (
          <div class="m-section kind-recent" key="recent">
            <FolderHeader big label="最近" note={`${recentLabel(recentMin)}内有活动`} group={{ folder: null, sessions: recent }} open={!collapsed.has('r')} onToggle={() => toggle('r')} onEdit={() => setRecentDlg(true)} />
            {!collapsed.has('r') && <div class="m-group">{recent.map(recentRow)}</div>}
          </div>
        )}
        {groups.map((g) => {
          const key = folderKey(g.folder);
          // search/filter results: one plain list
          if (filtering)
            return (
              g.sessions.length > 0 && (
                <div class="m-section" key={key}>
                  <div class="m-group">{g.sessions.map(row)}</div>
                </div>
              )
            );
          const open = !collapsed.has(key);
          return (
            <div class={`m-section ${g.folder ? 'kind-folder' : 'kind-ungrouped'} ${drop === key ? 'drop' : ''}`} key={key} {...zone(key)}>
              <FolderHeader big group={g} open={open} onToggle={() => toggle(key)} onEdit={g.folder ? () => props.onEditFolder(g.folder) : undefined} />
              {open &&
                (g.sessions.length ? (
                  <div class="m-group">{g.sessions.map(row)}</div>
                ) : (
                  g.folder && <p class="dim small folder-empty">空文件夹。长按会话拖到这里，或在会话设置里选择文件夹。</p>
                ))}
            </div>
          );
        })}
          </>
        )}
    </>
  );
  const none = filtering && !shown.length && !(q && visibleProjects.length) && <p class="dim pad">没有匹配的会话</p>;
  return (
    <section class="m-home">
      <header class="m-head">
        <div class="m-title">
          <h1>首页</h1>
          <span class="m-summary">{summary}</span>
        </div>
        <button class="icon-btn badge-btn" onClick={props.onFeed} aria-label="全局动态">
          <Icon.bell />
          {!!props.feedCount && <span class="badge-num">{props.feedCount > 99 ? '99+' : props.feedCount}</span>}
        </button>
        <button class="icon-btn" onClick={props.onStats} aria-label="服务器资源">
          <Icon.gauge />
        </button>
        <button class="icon-btn" onClick={props.onFiles} aria-label="文件浏览器">
          <Icon.files />
        </button>
        <button class="icon-btn" onClick={() => props.onEditFolder(null)} aria-label="新建文件夹">
          <Icon.folderPlus />
        </button>
        <button class="icon-btn" onClick={props.onMenu} aria-label="我的">
          <Icon.user />
        </button>
      </header>
      {recentDlg && <RecentModal minutes={recentMin} onPick={setRecentMin} onClose={() => setRecentDlg(false)} />}
        <SideSwitch
          side={side}
          onPick={(k) => (setSide(k), setQuery(''), setAgentFilter('all'))}
          projects={(props.projects || []).length}
          sessions={listed.length}
          waiting={{ proj: (sessions || []).some((s) => s.status === 'waiting' && inTeams.has(s.id)), sess: (sessions || []).some((s) => s.status === 'waiting' && !inTeams.has(s.id)) }}
        />
        {props.hostBanner && (
          <button class="host-banner" onClick={props.onAdmin}>
            有主机连不上，点此查看
          </button>
        )}
      <Pager
        side={side}
        proj={
          <div class="m-list">
            {search()}
            {projectList()}
            {!!q && sessionList()}
            {!q && !visibleProjects.length && (
          <div class="side-empty">
            <p>把几个 agent 组成一个团队，由负责人带着做一件事。</p>
            <button type="button" class="primary" onClick={props.onNewProject}>
              新建项目
            </button>
          </div>
            )}
            {none}
          </div>
        }
        sess={
          <div class="m-list">
            {search()}
            {agentTypes.length > 1 && (
          <div class="agent-pills m-agent-pills" key="m-agent-pills" role="tablist" aria-label="按类型筛选">
            <button key="all" type="button" class={`agent-pill ${activeAgentFilter === 'all' ? 'on' : ''}`} onClick={() => setAgentFilter('all')}>
              全部 <span class="ap-n">{listed.length}</span>
            </button>
            {agentTypes.map((a) => (
              <button key={a} type="button" class={`agent-pill ${a} ${activeAgentFilter === a ? 'on' : ''}`} onClick={() => setAgentFilter(activeAgentFilter === a ? 'all' : a)}>
                <span class={`ap-dot ${a}`} />
                {AGENT_LABEL[a]} <span class="ap-n">{agentCount(a)}</span>
              </button>
            ))}
          </div>
            )}
            {sessions === null && <p class="dim pad">加载中…</p>}
            {sessions?.length === 0 && <p class="dim pad">还没有会话，点右下角 ＋ 新建，或导入已有的 tmux 会话。</p>}
            {!!q && projectList()}
            {sessionList()}
            {none}
          </div>
        }
      />
      <NewMenu fab onNewSession={props.onNew} onNewProject={props.onNewProject} />
    </section>
  );
}

export function MenuSheet({ me, onClose, onAdmin, onPassword, onTokens, onMail, onDocs, onLogout }: { me: Me; onClose: () => void; onAdmin: () => void; onPassword: () => void; onTokens: () => void; onMail: () => void; onDocs: () => void; onLogout: () => void }) {
  const [recentMin, setRecentMin] = useRecentMinutes();
  const [recentDlg, setRecentDlg] = useState(false);
  if (recentDlg) return <RecentModal minutes={recentMin} onPick={setRecentMin} onClose={() => setRecentDlg(false)} />;
  return (
    <Modal title={me.username} onClose={onClose}>
      <div class="sheet-theme">
        <span class="dim small">外观</span>
        <ThemeSwitch />
      </div>
      <div class="sheet-theme">
        <span class="dim small">页面布局</span>
        <LayoutSwitch />
      </div>
      <label class="sheet-toggle">
        <span>
          页内提醒
          <small class="dim">会话等待确认或完成时弹出提示、手机震动</small>
        </span>
        <input type="checkbox" defaultChecked={alertsEnabled()} onChange={(e) => store.set('tw:alerts', (e.target as HTMLInputElement).checked ? null : 'off')} />
      </label>
      <div class="sheet-list">
        <button onClick={() => setRecentDlg(true)}>
          「最近」分组<span class="check dim">{recentLabel(recentMin)}</span>
        </button>
        <button onClick={onDocs}>资料库</button>
        {me.role === 'admin' && <button onClick={onAdmin}>主机、账号与分组</button>}
        <button onClick={onPassword}>修改密码</button>
        <button onClick={onMail}>agent 互发消息</button>
        <button onClick={onTokens}>API 令牌（App / 脚本）</button>
        <button class="danger" onClick={onLogout}>
          退出登录
        </button>
      </div>
    </Modal>
  );
}

/** 自动 / 手机版 / 电脑版 (the page reloads in the chosen layout) */
export function LayoutSwitch() {
  const cur = layoutPref();
  return (
    <div class="tabs theme-switch">
      {(['auto', 'mobile', 'desktop'] as LayoutPref[]).map((p) => (
        <button key={p} class={cur === p ? 'on' : ''} onClick={() => cur !== p && setLayout(p)}>
          {LAYOUT_LABEL[p]}
        </button>
      ))}
    </div>
  );
}
