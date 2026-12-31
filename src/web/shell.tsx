import { AgentMailModal } from './mail-view';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api, type Folder, type HostInfo, type JumpTarget, type Notice, type Me, type ProjectRoleKey, type ProjectSummary, type SessionInfo } from './api';
import { AGENT_LABEL, STATUS_LABEL, coarsePointer, fullName, nameHay, shownName, liveStream, quotePath, store, useHashFilePreview, useHashFiles, useHashSession, useNarrow } from './lib';
import { Icon, Safe } from './ui';
import { ChatView } from './chat';
import { TerminalView } from './terminal-view';
import { AdminModal, FolderModal, NewSession, PasswordModal, SessionSettings, TokensModal, useHosts } from './dialogs';
import { MenuSheet, MobileHome, Sidebar, Toasts, alertsEnabled, recentReach, useUnread } from './lists';
import { idsOf, newViewId, place, removeView, saveView, useHashView, useViews } from './multi';
import { DropZones, MultiPane, useSessionDrag } from './multi-view';
import { PreviewView } from './preview';
import { FilePreviewPage, FilesView } from './files-view';
import { StatsModal } from './stats-view';
import { FeedModal } from './feed';
import { DocsModal } from './docs';
import { NewProjectModal, ProjectView } from './projects';
import { whole } from './project-parts';
import { keepList, openProjects, renewProject } from './project-store';
import { clearSessionSnapshot, readSessionSnapshot, saveSessionSnapshot } from './session-store';

export type Tab = 'chat' | 'term' | 'files' | 'preview';

export const VIEWS: [Tab, string, () => any][] = [
  ['chat', '对话', Icon.chat],
  ['term', '终端', Icon.term],
  ['files', '文件', Icon.folder],
  ['preview', '预览', Icon.globe],
];

type NewAt = (hostId: number, cwd: string) => void;

export function SessionPane({
  me,
  session,
  folders,
  narrow,
  onBack,
  onNewAt,
  onClose,
  jump,
  onJumpHandled,
  projectCtx,
  onOpenProject,
  onOpenAlarms,
  onOpenMember,
}: {
  me: Me;
  session: SessionInfo;
  folders: Folder[];
  narrow: boolean;
  onBack: () => void;
  onNewAt: NewAt;
  onClose?: () => void;
  jump?: JumpTarget | null;
  onJumpHandled?: () => void;
  projectCtx?: { projectId: number; projectName: string; roleTitle: string; roleKey: ProjectRoleKey } | null;
  onOpenProject?: (projectId: number) => void;
  onOpenAlarms?: (projectId: number, add?: boolean) => void;
  onOpenMember?: (projectId: number, sessionId: number) => void;
}) {
  const tabKey = `tw:tab:${session.id}`;
  const initialTab = (): Tab => (store.get(tabKey) as Tab) || (session.agent === 'bash' ? 'term' : 'chat');
  const [tab, setTab] = useState<Tab>(initialTab);
  const [settings, setSettings] = useState(false);
  const [search, setSearch] = useState(false);
  const paneRef = useRef<HTMLElement>(null);
  useEffect(() => {
    setTab(initialTab());
    setSearch(false);
  }, [session.id]);
  const pick = (t: Tab) => {
    setTab(t);
    store.set(tabKey, t);
  };
  useEffect(() => {
    if (jump && jump.sessionId === session.id && session.agent !== 'bash') {
      pick('chat');
    }
  }, [jump?.nonce, session.id, session.agent]);
  useEffect(() => {
    if (narrow) return;
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('.overlay')) return;
      const target = e.target as Element | null;
      if (target?.closest?.('.xterm')) return;
      if (onClose && (!target || !paneRef.current?.contains(target))) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        if (tab === 'chat' && session.agent !== 'bash') {
          e.preventDefault();
          setSearch(true);
        }
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key >= '1' && e.key <= '4') {
        const next = VIEWS[Number(e.key) - 1]?.[0];
        if (next) {
          e.preventDefault();
          pick(next);
        }
      }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [narrow, tab, session.agent, session.id, onClose]);
  // text from files/diff notes/preview picker: appended to the chat's draft, then switched to chat
  const insert = (text: string) => {
    const key = `tw:draft:${session.id}`;
    const draft = store.get(key) || '';
    const multiline = text.includes('\n');
    const sep = !draft ? '' : multiline ? '\n\n' : /\s$/.test(draft) ? '' : ' ';
    store.set(key, draft + sep + text + (multiline ? '' : ' '));
    pick('chat');
  };
  return (
    <section class="pane" ref={paneRef}>
      <header class={`pane-head ${tab === 'term' && narrow ? 'dark' : ''}`}>
        {narrow && (
          <button class="icon-btn back" onClick={onBack} aria-label="返回">
            <Icon.back />
          </button>
        )}
        <div class="title">
          <span class="t-name">{shownName(session)}</span>
          <span class="t-sub">
            <span class={`dot ${session.status}`} /> {session.deleting ? '没删掉' : STATUS_LABEL[session.status]}
            {narrow ? '' : ` · ${session.host}:${session.cwd}`}
          </span>
        </div>
        {/* left of the view buttons: showing only on the chat, it mustn't move them when it goes */}
        {tab === 'chat' && session.agent !== 'bash' && (
          <button class={`icon-btn ${search ? 'on' : ''}`} onClick={() => setSearch((v) => !v)} aria-label="搜索聊天记录" title="搜索聊天记录 (Ctrl+F)">
            <Icon.search />
          </button>
        )}
        {narrow ? (
          <div class="view-switch">
            {VIEWS.map(([t, label, I]) => (
              <button key={t} class={`icon-btn ${tab === t ? 'on' : ''}`} aria-label={label} onClick={() => pick(t)}>
                <I />
              </button>
            ))}
          </div>
        ) : (
          <div class="tabs">
            {VIEWS.map(([t, label], i) => (
              <button key={t} class={tab === t ? 'on' : ''} onClick={() => pick(t)} title={`${label} (Alt+${i + 1})`}>
                {label}
              </button>
            ))}
          </div>
        )}
        <button class="icon-btn" onClick={() => setSettings(true)} aria-label="设置">
          <Icon.more />
        </button>
        {onClose && (
          <button class="icon-btn pane-close" onClick={onClose} aria-label="移出分屏" title="移出分屏（会话不受影响）">
            ✕
          </button>
        )}
      </header>
      {session.deleting && <DeletePending session={session} />}
      {tab === 'chat' && (
        <ChatView
          key={session.id}
          session={session}
          onOpenTerminal={() => pick('term')}
          search={search}
          onSearchClose={() => setSearch(false)}
          jump={jump && jump.sessionId === session.id ? jump : null}
          onJumpHandled={onJumpHandled}
          projectCtx={projectCtx}
          onOpenProject={onOpenProject}
          onOpenAlarms={onOpenAlarms}
        />
      )}
      {tab === 'term' && <TerminalView key={`${session.id}${narrow ? 'm' : ''}`} sessionId={session.id} canWrite={session.access === 'control'} />}
      {tab === 'files' && (
        <FilesView
          key={session.id}
          target={{
            api: `/_tw/api/sessions/${session.id}`,
            key: `s${session.id}`,
            hostId: session.hostId,
            cwd: session.cwd,
            global: false,
            // a plain path: the agent reads it when it needs to ("@path" would pull it all in at once)
            mention: session.access === 'control' && session.agent !== 'bash' ? (p) => quotePath(p || '.') : undefined,
            onInsert: insert,
            onNewHere: (dir) => onNewAt(session.hostId, dir),
          }}
        />
      )}
      {tab === 'preview' && <PreviewView key={session.id} session={session} onInsert={session.access === 'control' && session.agent !== 'bash' ? insert : undefined} />}
      {settings && <SessionSettings me={me} session={session} folders={folders} onClose={() => setSettings(false)} onAlarms={projectCtx && onOpenAlarms ? () => onOpenAlarms(projectCtx.projectId) : undefined} onMember={projectCtx && onOpenMember ? () => onOpenMember(projectCtx.projectId, session.id) : undefined} />}
    </section>
  );
}

/** Over a session that could not be deleted: why, and what can be done about it. */
function DeletePending({ session }: { session: SessionInfo }) {
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [err, setErr] = useState('');
  const act = async (method: string, path: string) => {
    if (busy) return;
    setBusy(true);
    setErr('');
    try {
      await api(method, `/_tw/api/sessions/${session.id}${path}`);
    } catch (e: any) {
      if (e.code !== 'delete-pending') setErr(e.message); // that one is what is shown already
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="del-pending" role="status">
      {asking ? (
        <p>只移除这里的记录？「{session.host}」上的 agent 可能还在跑，之后要你自己去那台机器上关掉。</p>
      ) : (
        <p>{session.deleting!.error}。机器恢复后会自动接着删；在那之前它不收消息，也不会执行定时任务。</p>
      )}
      {err && <p class="error">{err}</p>}
      {session.canManage && (
        <div class="row-actions">
          {asking ? (
            <>
              <button class="danger" disabled={busy} onClick={() => act('DELETE', '?recordOnly=1')}>
                确认移除记录
              </button>
              <button disabled={busy} onClick={() => setAsking(false)}>
                返回
              </button>
            </>
          ) : (
            <>
              <button disabled={busy} onClick={() => act('POST', '/keep')}>
                取消删除
              </button>
              <button disabled={busy} onClick={() => act('DELETE', '')}>
                {busy ? '处理中…' : '再试一次'}
              </button>
              <button class="danger" disabled={busy} onClick={() => setAsking(true)}>
                只移除记录
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function Shell({ me, onLogout }: { me: Me; onLogout: () => void }) {
  const narrow = useNarrow();
  const [sessions, setSessions] = useState<SessionInfo[] | null>(() => readSessionSnapshot(me.id));
  const [current, setCurrent] = useHashSession();
  const [filesOpen, setFilesOpen] = useHashFiles();
  const filePreview = useHashFilePreview();
  // "new session" opened from a folder in a file browser: that host and directory filled in
  const [newAt, setNewAt] = useState<{ hostId: number; cwd: string } | null>(null);
  const newSessionAt: NewAt = (hostId, cwd) => {
    setNewAt({ hostId, cwd });
    setModal('new');
  };
  const [modal, setModal] = useState<'new' | 'new-project' | 'admin' | 'password' | 'menu' | 'tokens' | 'stats' | 'quick' | 'feed' | 'mail' | 'docs' | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>(() => openProjects(me.id));
  const [currentProject, setCurrentProject] = useState<number | null>(null);
  // a member's session opened from its project: the project stays under it, and "back" goes there
  const [under, setUnderState] = useState<number | null>(null);
  const underRef = useRef<number | null>(null);
  const projectInner = useRef<(() => void) | null>(null);
  const setUnder = (pid: number | null) => ((underRef.current = pid), setUnderState(pid));
  const loadProjects = useCallback(async () => {
    try {
      const list = await api<ProjectSummary[]>('GET', '/_tw/api/projects');
      if (!Array.isArray(list)) return;
      const all = list.map(whole);
      setProjects(all);
      void keepList(all);
    } catch {
      /* ignore */
    }
  }, []);
  useEffect(() => {
    void loadProjects();
  }, [me.id, loadProjects]);
  const projectCtxFor = (sessionId: number) => {
    for (const p of projects) {
      const m = p.members.find((x) => x.sessionId === sessionId);
      if (m) {
        return {
          projectId: p.id,
          projectName: p.name,
          roleTitle: m.roleTitle,
          roleKey: m.roleKey,
        };
      }
    }
    return null;
  };
  const [jumpTarget, setJumpTarget] = useState<JumpTarget | null>(null);
  const [feedTick, setFeedTick] = useState(0);
  const [feedUnseen, setFeedUnseen] = useState(0);
  const modalRef = useRef(modal);
  modalRef.current = modal;
  const markFeedSeen = (latestId: number) => {
    if (latestId > (Number(store.get('tw:feed:seen')) || 0)) store.set('tw:feed:seen', String(latestId));
    setFeedUnseen(0);
  };
  const [folders, setFolders] = useState<Folder[]>([]);
  // folder being edited; null = creating one; undefined = dialog closed
  const [editFolder, setEditFolder] = useState<Folder | null | undefined>(undefined);
  const [hostBanner, setHostBanner] = useState(false);
  // split view (desktop): #/m/<id>, a layout of up to 2×2 sessions kept in this browser
  const [viewId, setViewId] = useHashView();
  const views = useViews();
  const view = !narrow && viewId ? (views.find((v) => v.id === viewId) ?? null) : null;
  const onScreen = view ? idsOf(view.grid) : current !== null ? [current] : [];
  const dragging = useSessionDrag();
  const unread = useUnread(sessions, onScreen);
  // the session list can be made wider or narrower (desktop)
  const [sideW, setSideW] = useState(() => Number(store.get('tw:side-w')) || 260);
  const resizeSide = (e: PointerEvent) => {
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    document.body.classList.add('resizing');
    let w = sideW;
    const move = (ev: PointerEvent) => setSideW((w = Math.max(200, Math.min(520, ev.clientX))));
    const up = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      document.body.classList.remove('resizing');
      store.set('tw:side-w', String(Math.round(w)));
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
  };
  // relative times in the lists
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 30000);
    return () => clearInterval(t);
  }, []);
  // in-page alerts from the server's notifications
  const [toasts, setToasts] = useState<{ key: number; n: Notice }[]>([]);
  const [missed, setMissed] = useState(0);
  const currentRef = useRef(current);
  currentRef.current = current;
  const onScreenRef = useRef(onScreen);
  onScreenRef.current = onScreen;
  // in-page alerts (they come on the events stream below)
  const onNotice = (n: Notice) => {
    setFeedTick((x) => x + 1);
    if (n.kind === 'report' || n.projectId) void loadProjects();
    if (modalRef.current !== 'feed' && (n.kind === 'report' || !(!document.hidden && onScreenRef.current.includes(n.sessionId)))) {
      setFeedUnseen((c) => c + 1);
    }
    if (!alertsEnabled()) return;
    // inside the Mac / Android app: it turns them into system notifications (when you aren't looking)
    const w = window as any;
    w.webkit?.messageHandlers?.twNotify?.postMessage(n);
    w.TwApp?.notify?.(JSON.stringify(n));
    // already looking at it (auto-continue and project report notices still toast so they never get missed)
    if (!document.hidden && onScreenRef.current.includes(n.sessionId) && n.kind !== 'auto' && n.kind !== 'report') return;
    const key = n.id;
    setToasts((t) => [...t.filter((x) => (n.projectId ? x.n.projectId !== n.projectId : x.n.sessionId !== n.sessionId)).slice(-2), { key, n }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.key !== key)), n.kind === 'waiting' ? 15000 : n.kind === 'auto' || n.kind === 'report' ? 12000 : 8000);
    if (document.hidden) setMissed((m) => m + 1);
    if (n.kind === 'waiting' || n.kind === 'done' || n.kind === 'auto' || n.kind === 'report') navigator.vibrate?.(n.kind === 'waiting' ? [120, 60, 120] : 80);
  };
  useEffect(() => {
    const on = () => !document.hidden && setMissed(0);
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, []);
  useEffect(() => {
    if (narrow) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        const target = e.target as Element | null;
        if (target?.closest?.('.xterm') && !e.metaKey) return;
        e.preventDefault();
        setModal((m) => (m === 'quick' ? null : 'quick'));
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key.toLowerCase() === 'a') {
        const target = e.target as Element | null;
        if (target?.closest?.('.xterm')) return;
        e.preventDefault();
        setModal((m) => (m === 'feed' ? null : 'feed'));
      }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [narrow]);
  useEffect(() => {
    if (me.role !== 'admin' || modal) return;
    api<HostInfo[]>('GET', '/_tw/api/hosts').then((hs) => setHostBanner(hs.some((h) => h.ok === false)), () => {});
  }, [modal]);

  useEffect(
    () =>
      liveStream(
        // the in-page alerts come on this stream too (?notices=1), one connection less
        () => '/_tw/api/events?notices=1',
        {
          sessions: (list: SessionInfo[]) => {
            setSessions(list);
            saveSessionSnapshot(me.id, list);
            void loadProjects();
          },
          folders: setFolders,
          status: ({ id, status }) => {
            setSessions((cur) => cur && cur.map((s) => (s.id === id ? { ...s, status } : s)));
            setProjects((cur) =>
              cur.some((p) => p.members.some((m) => m.sessionId === id && m.status !== status))
                ? cur.map((p) => {
                    if (!p.members.some((m) => m.sessionId === id)) return p;
                    const members = p.members.map((m) => (m.sessionId === id ? { ...m, status } : m));
                    return {
                      ...p,
                      members,
                      busyCount: members.filter((m) => m.status === 'busy').length,
                      waitingCount: members.filter((m) => m.status === 'waiting').length,
                    };
                  })
                : cur,
            );
            if (modalRef.current === 'feed') setFeedTick((x) => x + 1);
          },
          activity: ({ id, at }) => setSessions((cur) => cur && cur.map((s) => (s.id === id ? { ...s, activityAt: Math.max(s.activityAt, at) } : s))),
          notice: onNotice,
        },
        // a 401 also ends up as an error: confirm the login is still valid
        (ok) => ok || api('GET', '/_tw/api/me').catch(() => {}),
      ),
    [me.id],
  );

  const waitingCount = sessions?.filter((s) => s.status === 'waiting').length ?? 0;
  const feedBadge = waitingCount + feedUnseen;
  const session = sessions?.find((s) => s.id === current) ?? null;
  useEffect(() => {
    if (!sessions) return;
    const reach = recentReach() * 60_000;
    for (const v of views) {
      if (v.id === viewId) continue;
      const members = idsOf(v.grid)
        .map((id) => sessions.find((s) => s.id === id))
        .filter((s): s is SessionInfo => !!s);
      const recent = members.some((s) => s.status === 'busy' || s.status === 'waiting' || Date.now() - s.activityAt < reach);
      if (members.length < 2 || !recent) removeView(v.id);
    }
  }, [sessions, views.length, viewId]);
  // opened from the list: "back" is a real history step back (same as the system back gesture)
  const fromList = useRef(false);
  useEffect(() => {
    const onHash = () => {
      if (/^#\/(s\/|m\/|files)/.test(location.hash)) setCurrentProject(null);
      else if (underRef.current !== null) {
        setCurrentProject(underRef.current);
        setUnder(null);
      }
    };
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);
  const openProject = (pid: number) => {
    setUnder(null);
    if (current !== null) setCurrent(null);
    if (viewId !== null) setViewId(null);
    if (filesOpen) setFilesOpen(false);
    setCurrentProject(pid);
  };
  /** Asked for from a session: the project's 定时看板, once it is there. */
  const [toAlarms, setToAlarms] = useState<{ project: number; add: boolean } | null>(null);
  const openAlarms = (pid: number, add = false) => {
    openProject(pid);
    setToAlarms({ project: pid, add });
  };
  /** The same: a member's settings there. */
  const [toMember, setToMember] = useState<{ project: number; sessionId: number } | null>(null);
  const openMember = (pid: number, sessionId: number) => {
    openProject(pid);
    setToMember({ project: pid, sessionId });
  };
  const closeProject = () => {
    setUnder(null);
    setCurrentProject(null);
    // it was under a session that is gone meanwhile
    if (current !== null) setCurrent(null);
  };
  const pick = (id: number, loc?: { messageId?: string; offset?: number }, from: number | null = null) => {
    // (a project has no address of its own: a step back from here is the page it is on)
    fromList.current = current === null && !filesOpen && (currentProject === null || from !== null);
    setUnder(from);
    setCurrentProject(null);
    setCurrent(id);
    if (loc && (loc.messageId || loc.offset !== undefined)) {
      setJumpTarget({ sessionId: id, messageId: loc.messageId, offset: loc.offset, nonce: Date.now() + Math.random() });
    }
  };
  const clearJump = (sid: number) => setJumpTarget((cur) => (cur && cur.sessionId === sid ? null : cur));
  const openFiles = () => {
    setUnder(null);
    fromList.current = current === null && !filesOpen && currentProject === null;
    setCurrentProject(null);
    setFilesOpen(true);
  };
  const pickView = (id: string | null) => {
    if (id) {
      setUnder(null);
      setCurrentProject(null);
    }
    setViewId(id);
  };
  const back = () => {
    const go = () => {
      // Some phone browsers also take a sideways swipe as their own back. When that already closed
      // the session, a second step back would leave the page (and load it again from scratch).
      if (!/^#\/(s\/|files)/.test(location.hash)) {
        fromList.current = false;
        return;
      }
      const fresh = fromList.current;
      fromList.current = false;
      if (fresh && prevIsThisPage()) history.back();
      else setCurrent(null);
    };
    // phones: slide the session view out first, like the swipe does
    const pushed = [...document.querySelectorAll<HTMLElement>('.m-push')].pop(); // the one on top
    if (!pushed || matchMedia('(prefers-reduced-motion: reduce)').matches) return go();
    pushed.style.transition = 'transform 0.18s ease-in';
    pushed.style.transform = `translateX(${pushed.clientWidth}px)`;
    setTimeout(go, 170);
  };
  const logout = async () => {
    await api('POST', '/_tw/api/logout').catch(() => {});
    clearSessionSnapshot(me.id);
    onLogout();
  };

  const activeProject = currentProject !== null ? (projects.find((p) => p.id === currentProject) ?? null) : null;
  useEffect(() => {
    const base = filePreview
      ? `${filePreview.path.split('/').pop() || '文件'} · Banyan`
      : activeProject
        ? `${activeProject.name} · 项目 · Banyan`
        : session
          ? `${session.status === 'waiting' ? '⚠ ' : ''}${fullName(session)} · Banyan`
          : 'Banyan';
    document.title = missed ? `(${missed}) ${base}` : base;
  }, [session && fullName(session), session?.status, activeProject?.name, filePreview?.path, missed]);

  const shownProject = currentProject ?? under;

  const previewOf = filePreview && sessions?.find((s) => s.id === filePreview.sid);
  if (filePreview)
    return (
      <div class="app">
        <FilePreviewPage sid={filePreview.sid} path={filePreview.path} hostId={previewOf?.hostId} cwd={previewOf?.cwd} onBack={() => (location.hash = `#/s/${filePreview.sid}`)} />
      </div>
    );

  return (
    <div class={`app ${sideW < 310 ? 'side-tight' : ''} ${sideW < 250 ? 'side-tiny' : ''}`} style={narrow ? undefined : { '--side-w': `${sideW}px` }}>
      {/* on a phone the list stays mounted under the session view: going back keeps its scroll and state */}
      {narrow ? (
        <MobileHome
          me={me}
          sessions={sessions}
          folders={folders}
          projects={projects}
          onPickProject={openProject}
          onNewProject={() => setModal('new-project')}
          hostBanner={hostBanner}
          onPick={pick}
          onNew={() => setModal('new')}
          onFiles={openFiles}
          onStats={() => setModal('stats')}
          onFeed={() => setModal('feed')}
          feedCount={feedBadge}
          onMenu={() => setModal('menu')}
          onAdmin={() => setModal('admin')}
          onEditFolder={setEditFolder}
          unread={unread}
        />
      ) : (
        <Sidebar
          me={me}
          hostBanner={hostBanner}
          sessions={sessions || []}
          folders={folders}
          projects={projects}
          currentProject={currentProject}
          onPickProject={openProject}
          onNewProject={() => setModal('new-project')}
          onEditFolder={setEditFolder}
          unread={unread}
          onMenu={() => setModal('menu')}
          current={current}
          active={onScreen}
          views={views.map((v) => ({ id: v.id, ids: idsOf(v.grid) }))}
          viewId={view?.id ?? null}
          onPickView={pickView}
          onRemoveView={(id) => {
            removeView(id);
            if (id === viewId) setViewId(null);
          }}
          onPick={pick}
          onNew={() => setModal('new')}
          onFiles={openFiles}
          onStats={() => setModal('stats')}
          onFeed={() => setModal('feed')}
          feedCount={feedBadge}
          filesOpen={filesOpen}
          onAdmin={() => setModal('admin')}
          onPassword={() => setModal('password')}
          onTokens={() => setModal('tokens')}
          onLogout={logout}
        />
      )}
      {!narrow && <div class="side-resizer" onPointerDown={resizeSide} title="拖动调整宽度" />}
      {/* One place for both layouts: a phone turned on its side goes from one to the other, and what is open or
          being written must still be there (also in a project under a member's session: beside the list it is hidden). */}
      {shownProject !== null && (narrow || coarsePointer || currentProject !== null) && (
        <Beside key="project" pushed={narrow} hidden={!narrow && currentProject === null} inner={projectInner} onBack={closeProject}>
          <Safe key={shownProject} renew={() => renewProject(shownProject)}>
            <ProjectView
              me={me}
              projectId={shownProject}
              innerBack={projectInner}
              summary={projects.find((p) => p.id === shownProject)}
              sessions={sessions || []}
              narrow={narrow}
              onBack={closeProject}
              toAlarms={toAlarms?.project === shownProject ? toAlarms : null}
              onAtAlarms={() => setToAlarms(null)}
              toMember={toMember?.project === shownProject ? toMember : null}
              onAtMember={() => setToMember(null)}
              onOpenSession={(sid: number) => pick(sid, undefined, currentProject)}
              onDeleted={() => {
                closeProject();
                void loadProjects();
              }}
              onChanged={() => void loadProjects()}
            />
          </Safe>
        </Beside>
      )}
      {currentProject !== null ? null : view && sessions ? (
        <MultiPane
          me={me}
          view={view}
          sessions={sessions}
          folders={folders}
          renderPane={({ session: s, onClose }) => (
            <SessionPane
              me={me}
              session={s}
              folders={folders}
              narrow={false}
              onBack={onClose!}
              onNewAt={newSessionAt}
              onClose={onClose}
              jump={jumpTarget}
              onJumpHandled={() => clearJump(s.id)}
              projectCtx={projectCtxFor(s.id)}
              onOpenProject={openProject}
              onOpenAlarms={openAlarms}
              onOpenMember={openMember}
            />
          )}
          onSingle={(sid) => {
            setCurrentProject(null);
            removeView(view.id);
            setCurrent(sid);
          }}
        />
      ) : session ? (
        <Beside key="session" pushed={narrow} onBack={back}>
          <SessionPane
            me={me}
            session={session}
            folders={folders}
            narrow={narrow}
            onBack={back}
            onNewAt={newSessionAt}
            jump={jumpTarget}
            onJumpHandled={() => clearJump(session.id)}
            projectCtx={projectCtxFor(session.id)}
            onOpenProject={openProject}
            onOpenAlarms={openAlarms}
            onOpenMember={openMember}
          />
          {/* drag another session in: the two side by side */}
          {!narrow && dragging && (
            <DropZones
              can={() => true}
              onDrop={(d, sid) => {
                const grid = place([[session.id]], session.id, d, sid);
                if (!grid) return;
                const id = newViewId();
                saveView({ id, grid });
                setViewId(id);
              }}
            />
          )}
        </Beside>
      ) : filesOpen ? (
        <Beside key="files" pushed={narrow} onBack={back}>
          <GlobalFiles narrow={narrow} onBack={back} onNewAt={newSessionAt} />
        </Beside>
      ) : narrow ? null : (
        <section class="pane placeholder">
          {sessions === null ? (
            <p class="dim">加载中…</p>
          ) : (
            <div class="empty-card">
              <img class="empty-logo" src="/_tw/icon-192.png?v=df3da171" alt="" width="52" height="52" />
              <h2>Banyan</h2>
              <p class="dim">
                {sessions.length
                  ? `共 ${sessions.length} 个会话${sessions.some((s) => s.status === 'busy') ? ` · ${sessions.filter((s) => s.status === 'busy').length} 个运行中` : ''}${sessions.some((s) => s.status === 'waiting') ? ` · ${sessions.filter((s) => s.status === 'waiting').length} 个等待确认` : ''}`
                  : '管理 Claude Code、Codex、AGY 与 Shell 会话'}
              </p>
              <div class="empty-actions">
                <button class="primary" onClick={() => setModal('new')}>
                  ＋ 新建会话
                </button>
                <button onClick={() => setModal('new-project')}>+ 团队项目</button>
                <button onClick={() => setModal('feed')}>全局动态{feedBadge ? ` (${feedBadge})` : ''}</button>
                <button onClick={openFiles}>文件浏览器</button>
                <button onClick={() => setModal('stats')}>服务器资源</button>
              </div>
              <p class="empty-tip dim small">提示：Ctrl+K 快速切会话 · Alt+A 全局动态 · Ctrl+F 搜对话 · Alt+1~4 切标签 · 拖入左侧会话分屏</p>
            </div>
          )}
        </section>
      )}
      <Toasts
        list={toasts}
        onOpen={(n) => {
          setToasts((t) => t.filter((x) => x.key !== n.id && (n.projectId ? x.n.projectId !== n.projectId : x.n.sessionId !== n.sessionId)));
          if (n.projectId) openProject(n.projectId);
          else pick(n.sessionId, n.messageId || n.offset !== undefined ? { messageId: n.messageId, offset: n.offset } : undefined);
        }}
        onClose={(key) => setToasts((t) => t.filter((x) => x.key !== key))}
      />
      {editFolder !== undefined && <FolderModal folder={editFolder} onClose={() => setEditFolder(undefined)} />}
      {modal === 'menu' && <MenuSheet me={me} onClose={() => setModal(null)} onAdmin={() => setModal('admin')} onPassword={() => setModal('password')} onTokens={() => setModal('tokens')} onMail={() => setModal('mail')} onDocs={() => setModal('docs')} onLogout={logout} />}
      {modal === 'new' && (
        <NewSession
          me={me}
          at={newAt}
          onClose={() => {
            setModal(null);
            setNewAt(null);
          }}
          onCreated={(id) => {
            setModal(null);
            setNewAt(null);
            pick(id);
          }}
        />
      )}
      {modal === 'new-project' && (
        <NewProjectModal
          me={me}
          sessions={sessions || []}
          projects={projects}
          onClose={() => setModal(null)}
          onCreated={(pid: number) => {
            setModal(null);
            void loadProjects();
            openProject(pid);
          }}
        />
      )}
      {modal === 'admin' && <AdminModal me={me} onClose={() => setModal(null)} />}
      {modal === 'password' && <PasswordModal onClose={() => setModal(null)} />}
      {modal === 'mail' && (
        <AgentMailModal
          onClose={() => setModal(null)}
          onPick={(id) => {
            setModal(null);
            pick(id);
          }}
        />
      )}
      {modal === 'docs' && <DocsModal onClose={() => setModal(null)} />}
      {modal === 'tokens' && <TokensModal onClose={() => setModal(null)} />}
      {modal === 'stats' && <StatsModal onClose={() => setModal(null)} />}
      {modal === 'feed' && (
        <FeedModal
          refreshKey={feedTick}
          onSeen={markFeedSeen}
          onClose={() => setModal(null)}
          onPick={(sid, loc) => {
            setModal(null);
            pick(sid, loc);
          }}
          onPickProject={(pid) => {
            setModal(null);
            openProject(pid);
          }}
        />
      )}
      {modal === 'quick' && sessions && (
        <QuickSwitch
          sessions={sessions}
          current={current}
          onClose={() => setModal(null)}
          onPick={(id) => {
            setModal(null);
            pick(id);
          }}
        />
      )}
    </div>
  );
}

/** Command palette (Ctrl/Cmd+K) for jumping between sessions on desktop. */
function QuickSwitch({ sessions, current, onPick, onClose }: { sessions: SessionInfo[]; current: number | null; onPick: (id: number) => void; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [idx, setIdx] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = sessions
    .filter((s) => {
      if (!terms.length) return true;
      const hay = `${nameHay(s)} ${s.note || ''} ${s.cwd} ${s.host} ${s.agent} ${AGENT_LABEL[s.agent]}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    })
    .sort((a, b) => {
      const rank = (s: SessionInfo) => (s.status === 'waiting' ? 3 : s.status === 'busy' ? 2 : 1);
      const r = rank(b) - rank(a);
      if (r) return r;
      return b.activityAt - a.activityAt;
    })
    .slice(0, 30);

  useEffect(() => {
    setIdx(0);
  }, [q]);

  useEffect(() => {
    const el = listRef.current?.children[idx] as HTMLElement | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [idx, matches.length]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (matches.length) setIdx((i) => (i + 1) % matches.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (matches.length) setIdx((i) => (i - 1 + matches.length) % matches.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const hit = matches[idx];
      if (hit) onPick(hit.id);
    }
  };

  return (
    <div class="overlay" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class="modal quick-switch" onKeyDown={onKeyDown}>
        <div class="qs-head">
          <Icon.search />
          <input
            class="qs-input"
            value={q}
            onInput={(e) => setQ((e.target as HTMLInputElement).value)}
            placeholder="快速切换会话（名称、目录、备注、Agent）…"
            autoFocus
          />
          <kbd class="qs-kbd">ESC</kbd>
        </div>
        <div class="qs-list" ref={listRef}>
          {matches.map((s, i) => (
            <button
              key={s.id}
              type="button"
              class={`qs-item${i === idx ? ' on' : ''}${s.id === current ? ' cur' : ''}`}
              onMouseEnter={() => setIdx(i)}
              onClick={() => onPick(s.id)}
            >
              <span class={`dot ${s.status}`} />
              <span class="qs-main">
                <b>{fullName(s)}</b>
                <span class="dim small">{s.note || `${s.host}:${s.cwd}`}</span>
              </span>
              <span class={`tag qs-agent ${s.agent}`}>{AGENT_LABEL[s.agent]}</span>
            </button>
          ))}
          {!matches.length && <div class="dim pad small">没有匹配的会话</div>}
        </div>
      </div>
    </div>
  );
}

/** Something under the finger that can still scroll left when the user swipes right. */
function scrollsSidewaysRight(el: Element | null, stop: Element): boolean {
  for (; el && el !== stop; el = el.parentElement) {
    if (el.scrollLeft > 1 && el.scrollWidth > el.clientWidth + 2 && /(auto|scroll)/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}

/**
 * What is open: beside the list, or on a phone over it (`pushed`). There it can be swiped right to go
 * back (like iOS): it follows the finger with the list showing underneath; released far or fast
 * enough, it slides away.
 * In the terminal (which uses touch itself) only a swipe from the left edge counts.
 */
/** The global file browser: any host you may use, from its home directory. */
function GlobalFiles({ narrow, onBack, onNewAt }: { narrow: boolean; onBack: () => void; onNewAt: NewAt }) {
  const [hosts] = useHosts();
  const [hostId, setHostId] = useState<number | null>(() => Number(store.get('tw:files:host')) || null);
  useEffect(() => {
    if (hosts?.length && !hosts.some((h) => h.id === hostId)) setHostId((hosts.find((h) => h.ok) ?? hosts[0]).id);
  }, [hosts]);
  const host = hosts?.find((h) => h.id === hostId);
  return (
    <section class="pane">
      <header class="pane-head">
        {narrow && (
          <button class="icon-btn back" onClick={onBack} aria-label="返回">
            <Icon.back />
          </button>
        )}
        <div class="title">
          <span class="t-name">文件</span>
          <span class="t-sub">{host ? `${host.name}（只读）` : '加载中…'}</span>
        </div>
        {hosts && hosts.length > 1 && (
          <select
            class="fv-host"
            value={hostId ?? ''}
            onChange={(e) => {
              const id = Number((e.target as HTMLSelectElement).value);
              setHostId(id);
              store.set('tw:files:host', String(id));
            }}
          >
            {hosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.name}
              </option>
            ))}
          </select>
        )}
      </header>
      {hostId !== null && <FilesView key={hostId} target={{ api: `/_tw/api/hosts/${hostId}`, key: `h${hostId}`, hostId, global: true, onNewHere: (dir) => onNewAt(hostId, dir) }} />}
      {hosts && !hosts.length && <p class="dim pad">没有可用的主机。</p>}
    </section>
  );
}

/**
 * Whether the step back lands in this same page. After the browser restores a tab (reopened, or
 * the tab was put to sleep), the entries from before belong to the old page, and stepping back
 * into one loads the whole page again; then the list is opened forward instead.
 */
function prevIsThisPage(): boolean {
  const nav = (window as any).navigation;
  if (!nav?.currentEntry || typeof nav.entries !== 'function') return true;
  const prev = nav.entries()[nav.currentEntry.index - 1];
  return !!prev?.sameDocument;
}

/** `inner`: when filled, a swipe takes one step back inside the page and the page stays. */
function Beside({ pushed, hidden, onBack, inner, children }: { pushed: boolean; hidden?: boolean; onBack: () => void; inner?: { current: (() => void) | null }; children: any }) {
  const el = useRef<HTMLDivElement>(null);
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  useEffect(() => {
    if (!pushed) return;
    const node = el.current!;
    let start: { x: number; y: number; t: number } | null = null;
    let dragging = false;
    let dx = 0;
    const EDGE = 28;
    const set = (x: number, animate: boolean) => {
      node.style.transition = animate ? 'transform 0.2s ease-out' : 'none';
      node.style.transform = x ? `translateX(${x}px)` : '';
    };
    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        if (dragging) set(0, true);
        dragging = false;
        return (start = null);
      }
      const t = e.touches[0];
      const target = e.target as Element;
      const inTerminal = !!target.closest?.('.term-wrap');
      if (inTerminal && t.clientX > EDGE) return (start = null);
      // Only defer to inner horizontal scrollers when they actually have scrollLeft > 0 to scroll back,
      // and always allow swipe-back starting from the left edge.
      if (!inTerminal && t.clientX > EDGE && scrollsSidewaysRight(target, node)) return (start = null);
      // inputs keep their own gestures (moving the caret, selecting)
      if (target.closest?.('textarea, input, .acc-bar, .keys, .slash-list')) return (start = null);
      start = { x: t.clientX, y: t.clientY, t: Date.now() };
      dragging = false;
      dx = 0;
    };
    const onMove = (e: TouchEvent) => {
      if (!start) return;
      const t = e.touches[0];
      const mx = t.clientX - start.x;
      const my = t.clientY - start.y;
      if (!dragging) {
        // decide once: clearly sideways to the right, otherwise leave it to scrolling
        if (Math.abs(mx) < 10 && Math.abs(my) < 10) return;
        if (mx > 0 && mx > Math.abs(my) * 1.5) dragging = true;
        else return (start = null);
      }
      if (e.cancelable) e.preventDefault();
      dx = Math.max(0, mx);
      set(dx, false);
    };
    const onEnd = () => {
      if (!start || !dragging) return (start = null);
      const speed = dx / Math.max(1, Date.now() - start.t);
      start = null;
      dragging = false;
      if (dx > node.clientWidth * 0.3 || (speed > 0.5 && dx > 40)) {
        if (inner?.current) {
          inner.current();
          set(0, true);
          return;
        }
        set(node.clientWidth, true);
        setTimeout(() => onBackRef.current(), 180);
      } else set(0, true);
    };
    node.addEventListener('touchstart', onStart, { passive: true });
    node.addEventListener('touchmove', onMove, { passive: false });
    node.addEventListener('touchend', onEnd);
    node.addEventListener('touchcancel', onEnd);
    return () => {
      node.removeEventListener('touchstart', onStart);
      node.removeEventListener('touchmove', onMove);
      node.removeEventListener('touchend', onEnd);
      node.removeEventListener('touchcancel', onEnd);
      node.style.transition = node.style.transform = '';
    };
  }, [pushed]);
  return (
    <div class={pushed ? 'm-push' : 'single-pane'} style={{ display: hidden ? 'none' : '' }} ref={el}>
      {children}
    </div>
  );
}
