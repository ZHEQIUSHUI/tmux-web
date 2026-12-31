import { parseAttachments } from './attachment';
import { ChatAttachments } from './attachments';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ProjectDetail, ProjectMemberInfo, ProjectSummary, ProjectTask, ProjectTaskPriority, ProjectTaskStatus, ProjectTimelineEntry, SessionInfo, Status } from './api';
import { AGENT_LABEL, ago, STATUS_LABEL } from './lib';
import { store } from './storage';
import { Chevron, Icon, Safe } from './ui';

// What a team project is drawn with, in the sidebar and on its page: a member's face, the bar of its tasks.

/** The agent's letter on its color, the state dot on its corner: as in the list of sessions. */
export const Face = ({ agent, status, tiny }: { agent: SessionInfo['agent']; status: Status; tiny?: boolean }) => (
  <span class={`m-badge s-badge ${agent}${tiny ? ' tiny' : ''}`} title={`${AGENT_LABEL[agent]}，${STATUS_LABEL[status]}`}>
    {AGENT_LABEL[agent].slice(0, 1)}
    <span class={`m-dot dot ${status}`} />
  </span>
);

export const TASK_STATES: { status: ProjectTaskStatus; label: string }[] = [
  { status: 'todo', label: '待办' },
  { status: 'doing', label: '进行中' },
  { status: 'review', label: '待验收' },
  { status: 'blocked', label: '阻塞' },
  { status: 'done', label: '已完成' },
];
type Counts = Record<ProjectTaskStatus, number>;
export const countTasks = (tasks: ProjectTask[]): Counts => {
  const n: Counts = { todo: 0, doing: 0, review: 0, blocked: 0, done: 0 };
  for (const t of tasks) n[t.status]++;
  return n;
};
export type TaskPatch = { status?: ProjectTaskStatus; assigneeMemberId?: number | null; priority?: ProjectTaskPriority; startOn?: string; dueOn?: string };

/** All tasks as one bar, a stretch for each state: what is done from the left, what is left to the right. */
export function TaskBar({ counts }: { counts: Counts }) {
  const order: ProjectTaskStatus[] = ['done', 'review', 'doing', 'blocked', 'todo'];
  const total = order.reduce((n, k) => n + counts[k], 0);
  if (!total) return null;
  const words = order
    .filter((k) => counts[k])
    .map((k) => `${TASK_STATES.find((s) => s.status === k)!.label} ${counts[k]}`)
    .join('，');
  return (
    <span class="task-bar" role="img" aria-label={words} title={words}>
      {order.map((k) => counts[k] > 0 && <i key={k} class={k} style={{ flexGrow: counts[k] }} />)}
    </span>
  );
}

/** A server not updated yet leaves out what a newer page wants: filled in, not a broken page. */
export const whole = (p: ProjectSummary): ProjectSummary => ({
  ...p,
  stage: p.stage ?? '',
  taskCounts: p.taskCounts ?? { todo: p.openTasks ?? 0, doing: 0, review: 0, blocked: 0, done: p.doneTasks ?? 0 },
  members: p.members.map((m) => ({ ...m, agent: m.agent ?? 'claude', task: m.task ?? '' })),
});

// ---------- the sidebar ----------

/** What to know about it at a glance: somebody waiting for you first, then what is stuck, then how far it is. */
function headline(p: ProjectSummary): { text: string; tone?: 'warn' } {
  if (p.status === 'paused') return { text: '已暂停' };
  const waiting = p.members.filter((m) => m.status === 'waiting');
  if (waiting.length) return { text: `${waiting[0].roleTitle}${waiting.length > 1 ? `等 ${waiting.length} 人` : ''}在等你`, tone: 'warn' };
  if (p.taskCounts.blocked) return { text: `${p.taskCounts.blocked} 项任务卡住了`, tone: 'warn' };
  if (p.stage) return { text: p.stage };
  return { text: p.busyCount ? `${p.busyCount} 人在忙` : `${p.memberCount} 名成员` };
}

/** Sessions the team worked with that are not in it any more: they stay in the folder the project came with. */
export const leftTeam = (p: { folderId: number | null; members: { sessionId: number | null }[] }, sessions: SessionInfo[]) =>
  p.folderId === null ? [] : sessions.filter((s) => s.folderId === p.folderId && !p.members.some((m) => m.sessionId === s.id));
/** "[project] name" is the note a member's session starts with */
const leftName = (s: SessionInfo) => /^\[[^\]]+\] (.+)$/.exec(s.note)?.[1] ?? s.name;

/** Folded away to one line. */
export function LeftTeam({ project, list, onOpen, onBack, onDelete }: { project: number; list: SessionInfo[]; onOpen: (id: number) => void; onBack?: (id: number) => Promise<void>; onDelete?: (id: number) => Promise<void> }) {
  const [going, setGoing] = useState<number | null>(null);
  const [asking, setAsking] = useState<number | null>(null);
  const run = (id: number, what: (id: number) => Promise<void>) => {
    setGoing(id);
    void what(id).finally(() => {
      setGoing(null);
      setAsking(null);
    });
  };
  const [open, setOpen] = useKept<'' | '1'>(`${project}:left`, '');
  if (!list.length) return null;
  return (
    <div class="left-team">
      <button type="button" class="left-head" aria-expanded={!!open} onClick={() => setOpen(open ? '' : '1')}>
        <Chevron open={!!open} />
        已离队 {list.length} 人
      </button>
      {open &&
        list.map((s) => (
          <div key={s.id} class="left-row">
            <button type="button" class="side-mem" onClick={() => onOpen(s.id)} title={s.name}>
              <Face agent={s.agent} status={s.status} tiny />
              <span class="side-mem-name">{leftName(s)}</span>
              <span class={`side-mem-say ${s.status}`}>{s.status === 'waiting' ? '等你' : s.status === 'busy' ? '在忙' : ago(s.activityAt)}</span>
            </button>
            {asking === s.id && onDelete ? (
              <>
                <button type="button" class="link left-op danger-link" disabled={going !== null} onClick={() => run(s.id, onDelete)}>
                  {going === s.id ? '删除中…' : '确认删除'}
                </button>
                <button type="button" class="link left-op" disabled={going !== null} onClick={() => setAsking(null)}>
                  取消
                </button>
              </>
            ) : (
              <>
                {onBack && (
                  <button type="button" class="link left-op" disabled={going !== null} onClick={() => run(s.id, onBack)}>
                    {going === s.id ? '召回中…' : '召回'}
                  </button>
                )}
                {onDelete && s.canManage && (
                  <button type="button" class="link left-op danger-link" disabled={going !== null} onClick={() => setAsking(s.id)}>
                    删除
                  </button>
                )}
              </>
            )}
          </div>
        ))}
    </div>
  );
}

export function ProjectSection(props: {
  sessions: SessionInfo[];
  projects: ProjectSummary[];
  currentProject?: number | null;
  /** sessions on screen */
  active: number[];
  unread: Set<number>;
  collapsed: Set<string>;
  toggle: (key: string) => void;
  onPick?: (projectId: number) => void;
  onPickSession: (id: number) => void;
  /** makes a member's row draggable (next to the open session) */
  drag?: (sessionId: number) => object | undefined;
}) {
  const { projects } = props;
  if (!projects.length) return null;
  return (
    <div class="side-projs">
      {projects.map((p) => (
        <Safe key={p.id}>
          <SideProject p={p} {...props} />
        </Safe>
      ))}
    </div>
  );
}

export type Side = 'proj' | 'sess';
/** Which half of the list is up, as you left it. */
export function useSide(): [Side, (s: Side) => void] {
  const [side, set] = useState<Side>(() => (store.get('tw:side') === 'proj' ? 'proj' : 'sess'));
  return [side, (s) => (store.set('tw:side', s), set(s))];
}

/** 项目 or 会话: one at a time, each with its own groups. */
export function SideSwitch({ side, onPick, projects, sessions, waiting }: { side: Side; onPick: (s: Side) => void; projects: number; sessions: number; waiting: Record<Side, boolean> }) {
  // The thumb can be dragged too: it and the two pages below (.pager) follow the finger and settle on the nearer
  // side. Where they are is --at on the element around them, set directly: no redraw of the lists while it moves.
  const el = useRef<HTMLDivElement>(null);
  const setAt = (at: number, dragging = false) => {
    const around = el.current?.parentElement;
    around?.style.setProperty('--at', String(at));
    around?.classList.toggle('sliding', dragging);
  };
  const from = useRef<{ x: number; w: number; id: number; moved: boolean } | null>(null);
  const base = side === 'sess' ? 1 : 0;
  useLayoutEffect(() => setAt(base), [side]);
  const where = (x: number) => Math.min(1, Math.max(0, base + (x - from.current!.x) / from.current!.w));
  const end = (e: PointerEvent, settle: boolean) => {
    const f = from.current;
    if (!f || f.id !== e.pointerId) return;
    const next: Side = f.moved && settle ? (where(e.clientX) >= 0.5 ? 'sess' : 'proj') : side;
    from.current = null;
    if (!f.moved) return;
    setAt(next === 'sess' ? 1 : 0);
    if (next !== side) onPick(next);
  };
  return (
    <div
      ref={el}
      class="side-switch"
      role="group"
      aria-label="看项目还是会话"
      // not a swipe of the page around it
      onTouchStart={(e) => e.stopPropagation()}
      onPointerDown={(e) => {
        if (e.button) return;
        from.current = { x: e.clientX, w: (e.currentTarget as HTMLElement).clientWidth / 2, id: e.pointerId, moved: false };
      }}
      onPointerMove={(e) => {
        const f = from.current;
        if (!f || f.id !== e.pointerId) return;
        if (!e.buttons && !f.moved) return void (from.current = null); // let go outside of it
        if (!f.moved) {
          if (Math.abs(e.clientX - f.x) < 5) return;
          f.moved = true;
          // from here on it is a drag: the button under the finger gets no click
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        }
        setAt(where(e.clientX), true);
      }}
      onPointerUp={(e) => end(e, true)}
      onPointerCancel={(e) => end(e, false)}
    >
      {(
        [
          ['proj', '项目', projects],
          ['sess', '会话', sessions],
        ] as const
      ).map(([k, name, n]) => (
        <button type="button" key={k} class={side === k ? 'on' : ''} aria-pressed={side === k} onClick={() => onPick(k)}>
          {name}
          {n > 0 && <span>{n}</span>}
          {side !== k && waiting[k] && <i class="dot waiting" title="有人在等你" />}
        </button>
      ))}
    </div>
  );
}

/** The two pages side by side, both kept as they are (scrolled, folded): switching slides them past. */
export function Pager({ side, proj, sess }: { side: Side; proj: any; sess: any }) {
  return (
    <div class="pager">
      <div class="pager-track">
        <div class="page" inert={side !== 'proj'}>
          {proj}
        </div>
        <div class="page" inert={side !== 'sess'}>
          {sess}
        </div>
      </div>
    </div>
  );
}

function SideProject({ p, ...props }: { p: ProjectSummary } & Parameters<typeof ProjectSection>[0]) {
  const here = props.currentProject === p.id;
  const inside = p.members.some((m) => m.sessionId !== null && props.active.includes(m.sessionId)) || leftTeam(p, props.sessions).some((s) => props.active.includes(s.id));
  // open while you are in it, else as you left it
  const key = `p${p.id}`;
  const open = !props.collapsed.has(key) && (here || inside || props.collapsed.has(`${key}+`));
  const flip = () => {
    if (open) {
      if (props.collapsed.has(`${key}+`)) props.toggle(`${key}+`);
      if (here || inside) props.toggle(key);
    } else {
      if (props.collapsed.has(key)) props.toggle(key);
      if (!here && !inside) props.toggle(`${key}+`);
    }
  };
  const head = headline(p);
  const total = p.openTasks + p.doneTasks;
  const unread = p.members.some((m) => m.sessionId !== null && props.unread.has(m.sessionId));
  return (
    <div class={`side-proj${here ? ' on' : ''}${p.status === 'paused' ? ' paused' : ''}`}>
      <div class="side-proj-head">
        <button type="button" class="side-proj-open" onClick={() => props.onPick?.(p.id)} title={p.goal || p.name} aria-current={here ? 'page' : undefined}>
          <span class="side-proj-name">
            {p.name}
            {unread && !open && <span class="unread" title="有新动态" />}
          </span>
          <span class="side-proj-sub">
            <span class={`side-proj-say${head.tone ? ` ${head.tone}` : ''}`}>{head.text}</span>
            {total > 0 && (
              <span class="side-proj-n">
                {p.doneTasks}/{total}
              </span>
            )}
          </span>
          <TaskBar counts={p.taskCounts} />
        </button>
        <button type="button" class="side-proj-fold" onClick={flip} aria-expanded={open} aria-label={`${open ? '收起' : '展开'}「${p.name}」的成员`}>
          <Chevron open={open} />
        </button>
      </div>
      {open && (
        <div class="side-mems">
          {p.members.map((m) => (
            <button
              type="button"
              key={m.id}
              class={`side-mem${m.sessionId !== null && props.active.includes(m.sessionId) && !here ? ' on' : ''}`}
              disabled={m.sessionId === null}
              onClick={() => m.sessionId !== null && props.onPickSession(m.sessionId)}
              title={m.task || undefined}
              {...(m.sessionId !== null ? props.drag?.(m.sessionId) : undefined)}
            >
              <Face agent={m.agent} status={m.status} tiny />
              <span class="side-mem-name">
                {m.roleTitle}
                {m.sessionId !== null && props.unread.has(m.sessionId) && <span class="unread" title="有新动态" />}
              </span>
              <span class={`side-mem-say ${m.status}`}>{m.status === 'waiting' ? '等你' : m.status === 'busy' ? '在忙' : m.status === 'idle' ? '' : STATUS_LABEL[m.status]}</span>
            </button>
          ))}
          <LeftTeam project={p.id} list={leftTeam(p, props.sessions)} onOpen={props.onPickSession} />
        </div>
      )}
    </div>
  );
}

export const leadFirst = (d: ProjectDetail) => [...d.members].sort((x, y) => Number(y.lead) - Number(x.lead));

/** The member board: who it is, what it is on, what it is up to right now. */
export function MemberRow({
  member: m,
  detail,
  status,
  at,
  open,
  onEdit,
  onOpenSession,
}: {
  member: ProjectMemberInfo;
  detail: ProjectDetail;
  status: Status;
  at: number;
  open: boolean;
  onEdit: () => void;
  onOpenSession: (sessionId: number) => void;
}) {
  const own = detail.tasks.filter((t) => t.assigneeMemberId === m.id);
  const now = [...own.filter((t) => t.status === 'blocked'), ...own.filter((t) => t.status === 'doing'), ...own.filter((t) => t.status === 'review')];
  const talk = () => m.sessionId !== null && onOpenSession(m.sessionId);
  return (
    <div class={`crew-row ${status}`}>
      <button type="button" class="crew-main" disabled={m.sessionId === null} onClick={talk} title={`打开与「${m.roleTitle}」的对话`}>
        <Face agent={m.agent} status={status} />
        <span class="crew-who">
          <b>
            {m.roleTitle}
            {m.lead && <small>主联系人</small>}
          </b>
          {now.slice(0, 2).map((t) => (
            <span key={t.id} class="crew-on">
              <i class={`kan-mark ${t.status}`} title={TASK_STATES.find((x) => x.status === t.status)!.label} />
              {t.title}
            </span>
          ))}
          {now.length > 2 && <span class="crew-on none">还有 {now.length - 2} 项</span>}
          {!now.length && <span class="crew-on none">{status === 'busy' ? '在忙，没有登记任务' : m.duty.split(/[\n。；，]/)[0] || '手上没有任务'}</span>}
        </span>
        <span class="crew-state">{m.sessionId === null ? '没有会话' : status === 'waiting' ? '等你确认' : status === 'busy' ? '在忙' : status === 'idle' ? `空闲 ${ago(at)}` : STATUS_LABEL[status]}</span>
      </button>
      <button type="button" class={`icon-btn${open ? ' on' : ''}`} onClick={onEdit} aria-expanded={open} aria-label={`设置「${m.roleTitle}」`} title="职责、权限、换人、移除">
        <Icon.gear />
      </button>
    </div>
  );
}

/** How a part of a board was left (folded, what it shows), for the next time it is opened. */
export function useKept<T extends string>(key: string, first: T): [T, (v: T) => void] {
  const k = `tw:board:${key}`;
  const [kept, set] = useState<{ k: string; v: T }>(() => ({ k, v: (store.get(k) as T) ?? first }));
  // another project in the same place: how that one was left
  const v = kept.k === k ? kept.v : ((store.get(k) as T) ?? first);
  return [v, (v) => (store.set(k, v || null), set({ k, v }))];
}

// ---------- the tasks ----------

const PRIORITY: Record<ProjectTaskPriority, string> = { high: '高', medium: '中', low: '低' };

export function TaskColumns({
  detail,
  single,
  onUpdate,
  onDelete,
}: {
  detail: ProjectDetail;
  /** a phone: one state at a time, chosen above */
  single: boolean;
  onUpdate: (id: number, patch: TaskPatch) => void;
  onDelete: (id: number) => void;
}) {
  const counts = countTasks(detail.tasks);
  const [open, setOpen] = useState<number | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const [over, setOver] = useState<ProjectTaskStatus | null>(null);
  const [allDone, setAllDone] = useKept<'' | '1'>(`${detail.id}:done`, '');
  const [shown, setShown] = useKept<ProjectTaskStatus | ''>(`${detail.id}:tasks`, '');
  // what needs a look first
  const at = shown || ((['blocked', 'review', 'doing', 'todo', 'done'] as const).find((k) => counts[k] > 0) ?? 'todo');
  const drop = (status: ProjectTaskStatus) => {
    const t = detail.tasks.find((x) => x.id === drag);
    if (t && t.status !== status) onUpdate(t.id, { status });
    setDrag(null);
    setOver(null);
  };
  return (
    <div class={`kan${single ? ' single' : ''}`}>
      {single && (
        <div class="kan-tabs" role="group" aria-label="看哪种任务">
          {TASK_STATES.map((s) => (
            <button type="button" key={s.status} class={`${s.status}${at === s.status ? ' on' : ''}`} aria-pressed={at === s.status} onClick={() => setShown(s.status)}>
              <b>{counts[s.status]}</b>
              {s.label}
            </button>
          ))}
        </div>
      )}
      {TASK_STATES.filter((s) => !single || s.status === at).map(({ status, label }) => {
        const rank = { high: 0, medium: 1, low: 2 };
        const all = detail.tasks.filter((t) => t.status === status).sort((a, b) => (status === 'done' ? b.updatedAt - a.updatedAt : rank[a.priority] - rank[b.priority] || a.id - b.id));
        const items = status === 'done' && !allDone ? all.slice(0, 5) : all;
        return (
          <section
            key={status}
            class={`kan-col ${status}${all.length ? '' : ' empty'}${over === status ? ' over' : ''}`}
            onDragOver={(e) => {
              if (drag === null) return;
              e.preventDefault();
              setOver(status);
            }}
            onDragLeave={(e) => !(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node) && setOver(null)}
            onDrop={(e) => (e.preventDefault(), drop(status))}
          >
            {!single && (
              <h3 class="kan-head">
                <i class={`kan-mark ${status}`} aria-hidden="true" />
                {label} <span>{all.length}</span>
              </h3>
            )}
            {single && !all.length && <p class="kan-none">没有{label}的任务</p>}
            {items.map((t) => (
              <TaskCard
                key={t.id}
                t={t}
                detail={detail}
                open={open === t.id}
                onToggle={() => setOpen(open === t.id ? null : t.id)}
                onUpdate={(p) => onUpdate(t.id, p)}
                onDelete={() => onDelete(t.id)}
                onDrag={(on) => (setDrag(on ? t.id : null), !on && setOver(null))}
              />
            ))}
            {all.length > items.length && (
              <button type="button" class="link small kan-more" onClick={() => setAllDone('1')}>
                还有 {all.length - items.length} 项
              </button>
            )}
          </section>
        );
      })}
    </div>
  );
}

/** While a date is typed the field already has values: a year like 0002, or none. Only a whole one counts. */
const pickDay = (e: Event, set: (day: string) => void) => {
  const el = e.target as HTMLInputElement;
  if (el.validity.badInput || (el.value && Number(el.value.slice(0, 4)) < 2000)) return;
  set(el.value);
};

export function TaskEdit({ t, detail, onUpdate, onDelete }: { t: ProjectTask; detail: ProjectDetail; onUpdate: (p: TaskPatch) => void; onDelete: () => void }) {
  return (
    <div class="kan-edit">
      <label>
        状态
        <select value={t.status} onChange={(e) => onUpdate({ status: (e.target as HTMLSelectElement).value as ProjectTaskStatus })}>
          {TASK_STATES.map((s) => (
            <option key={s.status} value={s.status}>
              {s.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        执行人
        <select value={t.assigneeMemberId ?? ''} onChange={(e) => onUpdate({ assigneeMemberId: Number((e.target as HTMLSelectElement).value) || null })}>
          <option value="">没有指派</option>
          {detail.members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.roleTitle}
            </option>
          ))}
        </select>
      </label>
      <label>
        优先级
        <select value={t.priority} onChange={(e) => onUpdate({ priority: (e.target as HTMLSelectElement).value as ProjectTaskPriority })}>
          {(['high', 'medium', 'low'] as const).map((p) => (
            <option key={p} value={p}>
              {PRIORITY[p]}
            </option>
          ))}
        </select>
      </label>
      <label>
        开始
        <input type="date" value={t.startOn} onChange={(e) => pickDay(e, (startOn) => onUpdate({ startOn }))} />
      </label>
      <label>
        截止
        <input type="date" value={t.dueOn} onChange={(e) => pickDay(e, (dueOn) => onUpdate({ dueOn }))} />
      </label>
      {t.branch && <p class="mono small dim kan-branch">{t.branch}</p>}
      <button type="button" class="link small danger-link" onClick={onDelete}>
        删除任务
      </button>
    </div>
  );
}

function TaskCard({
  t,
  detail,
  open,
  onToggle,
  onUpdate,
  onDelete,
  onDrag,
}: {
  t: ProjectTask;
  detail: ProjectDetail;
  open: boolean;
  onToggle: () => void;
  onUpdate: (p: TaskPatch) => void;
  onDelete: () => void;
  onDrag: (on: boolean) => void;
}) {
  const who = detail.members.find((m) => m.id === t.assigneeMemberId);
  return (
    <article class={`kan-card${open ? ' open' : ''}`} draggable={!open && !matchMedia('(pointer: coarse)').matches} onDragStart={(e) => (e.dataTransfer?.setData('text/plain', t.title), onDrag(true))} onDragEnd={() => onDrag(false)}>
      <button type="button" class="kan-card-main" onClick={onToggle} aria-expanded={open}>
        <span class="kan-title">{t.title}</span>
        {t.description && <span class="kan-desc">{t.description}</span>}
        <span class="kan-meta">
          <span>{who ? who.roleTitle : '没有指派'}</span>
          {t.priority === 'high' && t.status !== 'done' && <span class="kan-high">优先</span>}
          <span class="kan-time">{ago(t.updatedAt)}</span>
        </span>
      </button>
      {open && <TaskEdit t={t} detail={detail} onUpdate={onUpdate} onDelete={onDelete} />}
    </article>
  );
}

// ---------- the conversation ----------

const MAIL_STATE: Record<string, string> = { queued: '等它空闲', paused: '已暂停，恢复后送达', failed: '没有送到', cancelled: '已取消', expired: '过期未送' };

/** Long texts open on request. */
function Words({ text }: { text: string }) {
  const long = text.length > 360 || text.split('\n').length > 8;
  const [open, setOpen] = useState(false);
  return (
    <>
      <div class={`talk-words${long && !open ? ' cut' : ''}`}>{text}</div>
      {long && (
        <button type="button" class="link small" onClick={() => setOpen(!open)}>
          {open ? '收起' : '展开全文'}
        </button>
      )}
    </>
  );
}

/**
 * Who said what to whom, by the names in the team. What the server itself delivers (the rules for a new
 * member, each copy of a message to several) is left out: the event that caused it says it once.
 */
export const spoken = (e: ProjectTimelineEntry) => e.source !== 'mail' || !e.system;

export function Talk({ entry: e, detail, onOpenSession }: { entry: ProjectTimelineEntry; detail: ProjectDetail; onOpenSession: (sessionId: number) => void }) {
  const byName = (name: string) => detail.members.find((m) => m.roleTitle === name || m.sessionName === name || name === `${m.roleTitle}(${m.sessionName})`);
  const nameOf = (name: string) => byName(name)?.roleTitle ?? name.replace(/^(.+?)\(.+\)$/, '$1');
  if (e.kind === 'system') {
    const plain = detail.members.reduce((t, m) => (m.sessionName ? t.replaceAll(`(${m.sessionName})`, '').replaceAll(m.sessionName, m.roleTitle) : t), e.text || e.title);
    return (
      <p class="talk-note">
        {plain} <time>{ago(e.at)}</time>
      </p>
    );
  }
  const from = e.fromId ? (detail.members.find((m) => m.sessionId === e.fromId) ?? byName(e.from)) : byName(e.from);
  const to = e.source === 'mail' ? [detail.members.find((m) => m.sessionId === e.toId)?.roleTitle ?? nameOf(e.to || '')] : (e.targets ?? []).map(nameOf);
  const everyone = to.length > 1 && to.length >= detail.members.length;
  const what = e.kind === 'meeting' ? '开会' : e.kind === 'decision' ? '定下' : e.ask ? '提问' : '';
  const state = e.status && e.status !== 'sent' ? (MAIL_STATE[e.status] ?? e.status) : '';
  const mine = !from;
  // your files, from the copy the first one got
  const reader = mine && e.source === 'event' ? byName(e.targets?.[0] ?? '')?.sessionId : null;
  const body = reader ? parseAttachments(e.text) : { text: e.text, attachments: [] };
  return (
    <article class={`talk ${mine ? 'mine' : e.kind === 'report' ? 'report' : 'said'}`}>
      {from && <Face agent={from.agent} status={from.status} />}
      <div class="talk-main">
        <div class="talk-head">
          {from ? (
            <button type="button" class="talk-who" disabled={from.sessionId === null} onClick={() => from.sessionId !== null && onOpenSession(from.sessionId)} title="打开对话">
              {from.roleTitle}
            </button>
          ) : (
            <span class="talk-who">{e.from && !['用户', detail.name].includes(e.from) ? nameOf(e.from) : '你'}</span>
          )}
          <span class="talk-to">{e.kind === 'report' ? '向你汇报' : `${what ? `${what}，` : ''}发给${everyone ? '全体' : ` ${to.join('、')}`}`}</span>
          {state && <span class="talk-state">{state}</span>}
          <time>{ago(e.at)}</time>
        </div>
        <div class="talk-body">
          {e.title && e.kind !== 'broadcast' && e.title !== '圆桌会议' && <b class="talk-title">{e.title}</b>}
          {body.text && <Words text={body.text} />}
          {!!reader && <ChatAttachments sid={reader} list={body.attachments} />}
        </div>
      </div>
    </article>
  );
}
