import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ProjectDetail, ProjectMemberInfo, ProjectSummary, ProjectTaskStatus } from './api';
import { Markdown } from './chat-message';
import { keepInView } from './keep-in-view';
import { ago } from './lib';
import { countTasks, Face, TASK_STATES, TaskBar, TaskColumns, TaskEdit, type TaskPatch, useKept } from './project-parts';
import { Chevron } from './ui';

/** One board of a project: a card with its name, what it is up to and its buttons. It folds. */
/** `show`: opened and brought into view, whenever it is another one */
export function BoardCard({ project, name, note, ops, children, class: cls, show }: { project: number; name: string; note?: any; ops?: any; children: any; class?: string; show?: object | null }) {
  const [shut, setShut] = useKept<'' | '1'>(`${project}:shut:${name}`, '');
  const open = !shut;
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!show) return;
    setShut('');
    requestAnimationFrame(() => keepInView(card.current));
  }, [show]);
  return (
    <section ref={card} class={`board ${cls ?? ''}`} aria-label={name}>
      <header>
        <button type="button" class="board-title" aria-expanded={open} onClick={() => setShut(shut ? '' : '1')}>
          <Chevron open={open} />
          <h3>{name}</h3>
          {note && <span class="board-note">{note}</span>}
        </button>
        {open && ops}
      </header>
      {open && children}
    </section>
  );
}

// ---------- the project board: whatever the lead (or you) put on it, in that order ----------

const OWN_PARTS = ['概况', '任务', '甘特图'];
type Block = { name: string; text: string };

export function ProjectBoard({
  detail,
  wide,
  asking,
  onAsk,
  onArrange,
  taskForm,
  onUpdate,
  onDelete,
}: {
  detail: ProjectDetail;
  wide: boolean;
  asking: boolean;
  onAsk: (lead: ProjectMemberInfo) => void;
  onArrange: (change: { show?: string[]; was?: string[]; block?: Block & { was?: string }; drop?: string }) => Promise<void>;
  /** opened from the list of tasks */
  taskForm: any;
  onUpdate: (id: number, patch: TaskPatch) => void;
  onDelete: (id: number) => void;
}) {
  const b = detail.board;
  const lead = detail.members.find((m) => m.lead && m.sessionId !== null);
  const show = b?.show ?? ['概况', '任务'];
  const blocks = b?.blocks ?? [];
  const [arranging, setArranging] = useState(false);
  const [adding, setAdding] = useState(false);
  const [edit, setEdit] = useState<{ was: string; name: string; text: string } | null>(null);
  const [err, setErr] = useState('');
  // only what is changed is sent, with what was on show: the lead may have changed the rest meanwhile
  const save = async (nextShow: string[], more: { block?: Block & { was?: string }; drop?: string } = {}) => {
    setErr('');
    try {
      await onArrange({ show: nextShow, was: show, ...more });
      return true;
    } catch (e: any) {
      setErr(e?.message || '保存失败');
      return false;
    }
  };
  const move = (i: number, by: number) => {
    const next = [...show];
    [next[i], next[i + by]] = [next[i + by], next[i]];
    void save(next);
  };
  const saveBlock = async (e: Event) => {
    e.preventDefault();
    if (!edit) return;
    const block = { name: edit.name.trim(), text: edit.text.trim() };
    const ok = edit.was ? await save(show.map((n) => (n === edit.was ? block.name : n)), { block: { ...block, was: edit.was } }) : await save([...show, block.name], { block });
    if (ok) setEdit(null);
  };
  const off = [...OWN_PARTS, ...blocks.map((x) => x.name)].filter((n) => !show.includes(n));

  const part = (n: string) => {
    if (n === '概况') return <Standing detail={detail} />;
    if (n === '任务')
      return (
        <>
          <div class="part-head">
            <h4>任务</h4>
            <button type="button" class="link small" aria-expanded={adding} onClick={() => setAdding(!adding)}>
              {adding ? '收起' : '加任务'}
            </button>
          </div>
          {adding && taskForm}
          {detail.tasks.length ? <TaskColumns detail={detail} single={!wide} onUpdate={onUpdate} onDelete={onDelete} /> : <p class="board-none">还没有任务。把目标告诉负责人，它会拆好放到这里。</p>}
        </>
      );
    if (n === '甘特图')
      return (
        <>
          <h4>甘特图</h4>
          <Gantt detail={detail} wide={wide} onUpdate={onUpdate} onDelete={onDelete} />
        </>
      );
    const own = blocks.find((x) => x.name === n);
    return (
      own && (
        <>
          <h4>{own.name}</h4>
          <Markdown sid={lead?.sessionId ?? 0} id={`0:${own.text}`} text={own.text} />
        </>
      )
    );
  };

  return (
    <BoardCard
      project={detail.id}
      name="项目看板"
      note={b?.at ? `${b.by}更新于${ago(b.at)}` : ''}
      class="board-project"
      ops={
        <>
          {lead && (
            <button type="button" class="link small" disabled={asking} onClick={() => onAsk(lead)} title={`让「${lead.roleTitle}」核对实际情况并更新看板`}>
              {asking ? '已通知' : '让它更新'}
            </button>
          )}
          <button type="button" class="link small" aria-pressed={arranging} onClick={() => (setArranging(!arranging), setEdit(null), setErr(''))}>
            {arranging ? '完成' : '调整'}
          </button>
        </>
      }
    >
      {show.map((n, i) => (
        <div key={n} class={`part${n === '概况' ? ' part-now' : ''}${arranging ? ' moving' : ''}`}>
          {arranging && (
            <div class="part-ops">
              <b>{n}</b>
              <button type="button" class="small-btn" disabled={!i} onClick={() => move(i, -1)}>
                上移
              </button>
              <button type="button" class="small-btn" disabled={i === show.length - 1} onClick={() => move(i, 1)}>
                下移
              </button>
              {!OWN_PARTS.includes(n) && (
                <button type="button" class="small-btn" onClick={() => setEdit({ was: n, name: n, text: blocks.find((x) => x.name === n)?.text ?? '' })}>
                  编辑
                </button>
              )}
              <button type="button" class="small-btn" onClick={() => save(show.filter((x) => x !== n))}>
                不显示
              </button>
            </div>
          )}
          {!arranging && part(n)}
        </div>
      ))}
      {!show.length && !arranging && <p class="board-none">看板上什么都没有放。点「调整」加内容，或者让负责人来定。</p>}
      {arranging && (
        <div class="part-add">
          {off.map((n) => (
            <span key={n}>
              <button type="button" class="small-btn" onClick={() => save([...show, n])}>
                显示「{n}」
              </button>
              {!OWN_PARTS.includes(n) && (
                <button type="button" class="link small danger-link" onClick={() => confirm(`删除「${n}」这块内容？`) && save(show, { drop: n })}>
                  删除
                </button>
              )}
            </span>
          ))}
          {!edit && (
            <button type="button" class="small-btn" onClick={() => setEdit({ was: '', name: '', text: '' })}>
              自己写一块
            </button>
          )}
          <p class="dim small">负责人会按项目挑要显示的内容；也可以直接在下面告诉它，比如「看板加上测速结果」。</p>
        </div>
      )}
      {arranging && edit && (
        <form class="part-edit" onSubmit={saveBlock}>
          <input value={edit.name} onInput={(e) => setEdit({ ...edit, name: (e.target as HTMLInputElement).value })} placeholder="名称，例如：测速结果" maxLength={30} required />
          <textarea rows={5} value={edit.text} onInput={(e) => setEdit({ ...edit, text: (e.target as HTMLTextAreaElement).value })} placeholder="内容，可以用 Markdown 写表格和列表" required />
          <div class="row-actions">
            <button type="button" onClick={() => setEdit(null)}>
              取消
            </button>
            <button type="submit" class="primary">
              保存
            </button>
          </div>
        </form>
      )}
      {err && <p class="error small">{err}</p>}
    </BoardCard>
  );
}

/** Words of the lead, three lines at most until asked for. */
function Said({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <dd class={open ? '' : 'cut'} onClick={() => setOpen(!open)}>
      {text}
    </dd>
  );
}

/** What it is all for: its first line, all of it when asked. */
function Goal({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (!text) return null;
  const first = text.split('\n')[0].replace(/^\s*(#+|[-*>])\s+/, '');
  return (
    <button type="button" class={`stand-aim${open ? '' : ' cut'}`} aria-expanded={open} title={open ? '收起' : '看完整的项目目标'} onClick={() => setOpen(!open)}>
      {open ? text : `目标：${first}`}
    </button>
  );
}

function Standing({ detail }: { detail: ProjectDetail }) {
  const b = detail.board;
  const n = countTasks(detail.tasks);
  const total = detail.tasks.length;
  return (
    <>
      <div class="stand-top">
        <p class={`stand-stage${b?.stage ? '' : ' none'}`}>{b?.stage || '负责人还没有写进展'}</p>
        <Goal key={detail.id} text={detail.goal.trim()} />
      </div>
      {total > 0 && (
        <div class="stand-bar">
          <TaskBar counts={n} />
          <span>
            完成 {n.done}/{total}
            {n.blocked > 0 && <b class="warn">{n.blocked} 项卡住</b>}
          </span>
        </div>
      )}
      {b && (b.now || b.next || b.risk) && (
        <dl class="stand-words">
          {(
            [
              ['进展', b.now],
              ['下一步', b.next],
              ['风险', b.risk],
            ] as const
          ).map(
            ([k, v]) =>
              v && (
                <div key={k} class={k === '风险' ? 'warn' : ''}>
                  <dt>{k}</dt>
                  <Said text={v} />
                </div>
              ),
          )}
        </dl>
      )}
    </>
  );
}

/** The first time a project is opened: what the list knows already, in the places it will have. */
export function Coming({ p }: { p: ProjectSummary }) {
  return (
    <>
      <section class="board board-project">
        <header>
          <div class="board-title">
            <h3>项目看板</h3>
          </div>
        </header>
        <div class="part">
          {p.stage ? <p class="stand-stage coming-stage">{p.stage}</p> : <i class="coming" />}
          {p.openTasks + p.doneTasks > 0 && (
            <div class="stand-bar">
              <TaskBar counts={p.taskCounts} />
              <span>
                完成 {p.doneTasks}/{p.openTasks + p.doneTasks}
              </span>
            </div>
          )}
          <i class="coming" />
          <i class="coming short" />
        </div>
      </section>
      <section class="board">
        <header>
          <div class="board-title">
            <h3>成员看板</h3>
            <span class="board-note">{p.memberCount} 人</span>
          </div>
        </header>
        {p.members.map((m) => (
          <div class="crew-main" key={m.id}>
            <Face agent={m.agent} status={m.status} />
            <span class="crew-who">
              <b>{m.roleTitle}</b>
              {m.task && <span class="crew-on">{m.task}</span>}
            </span>
          </div>
        ))}
      </section>
      <section class="board">
        <header>
          <div class="board-title">
            <h3>信息看板</h3>
          </div>
        </header>
        <div class="part">
          <i class="coming" />
          <i class="coming short" />
        </div>
      </section>
    </>
  );
}

// ---------- the plan as a chart ----------

const DAY = 86_400_000;
const dayNo = (d: string) => Math.round(Date.parse(`${d}T00:00:00Z`) / DAY);
const today = (at = Date.now()) => {
  const d = new Date(at);
  return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY);
};
const dayName = (n: number) => {
  const d = new Date(n * DAY);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
};

function Gantt({ detail, wide, onUpdate, onDelete }: { detail: ProjectDetail; wide: boolean; onUpdate: (id: number, patch: TaskPatch) => void; onDelete: (id: number) => void }) {
  const [open, setOpen] = useState<number | null>(null);
  const now = today();
  const rows = useMemo(
    () =>
      detail.tasks
        .filter((t) => t.startOn || t.dueOn)
        .map((t) => {
          const a = dayNo(t.startOn || t.dueOn);
          const due = t.dueOn ? dayNo(t.dueOn) : 0;
          const late = !!due && due < now && t.status !== 'done';
          // done: to the day it was; else to the planned day, or as far as it has got
          const end = t.status === 'done' ? (t.doneAt ? today(t.doneAt) : due || a) : due || now;
          return { t, a, due, late, z: Math.max(a, end) };
        })
        .sort((x, y) => x.a - y.a || x.z - y.z),
    [detail.tasks, now],
  );
  const undated = detail.tasks.filter((t) => !t.startOn && !t.dueOn && t.status !== 'done').length;
  if (!rows.length) return <p class="board-none">还没有排日期。跟负责人说「给任务排期」，图就会画出来。</p>;
  const from = Math.min(now, ...rows.map((r) => r.a)) - 1;
  const to = Math.max(now, from + 13, ...rows.map((r) => r.z)) + 2;
  const at = (n: number) => `${((n - from) / (to - from)) * 100}%`;
  const step = [1, 2, 7, 14, 30, 60, 90, 180, 365].find((s) => (to - from) / s <= (wide ? 12 : 6)) ?? 365;
  const ticks: number[] = [];
  for (let n = from + 1; n < to - step / 2; n += step) ticks.push(n);
  return (
    <div class="gantt">
      <div class="gantt-scale" aria-hidden="true">
        <span />
        <div>
          {ticks.map((n) => (
            <i key={n} style={{ left: at(n) }}>
              {dayName(n)}
            </i>
          ))}
        </div>
      </div>
      {rows.map(({ t, a, due, late, z }) => (
        <div key={t.id} class={`gantt-row${open === t.id ? ' open' : ''}`}>
          <button type="button" aria-expanded={open === t.id} onClick={() => setOpen(open === t.id ? null : t.id)} title={`${t.title}，${t.startOn || '?'} 至 ${t.dueOn || '未定'}`}>
            <span class="gantt-name">
              <b>{t.title}</b>
              <small class={late ? 'warn' : ''}>{late ? `晚了 ${now - due} 天` : t.assigneeTitle}</small>
            </span>
            <span class="gantt-track">
              {ticks.map((n) => (
                <i key={n} class="gantt-line" style={{ left: at(n) }} />
              ))}
              <i class={`gantt-bar kan-mark ${t.status}${t.dueOn || t.status === 'done' ? '' : ' endless'}`} style={{ left: at(a), width: `${((z + 1 - a) / (to - from)) * 100}%` }} />
              {late && <i class="gantt-late" style={{ left: at(due + 1), width: `${((now - due) / (to - from)) * 100}%` }} />}
              <i class="gantt-now" style={{ left: at(now + 0.5) }} />
            </span>
          </button>
          {open === t.id && <TaskEdit t={t} detail={detail} onUpdate={(p) => onUpdate(t.id, p)} onDelete={() => onDelete(t.id)} />}
        </div>
      ))}
      <p class="gantt-key">
        {TASK_STATES.filter((s) => rows.some((r) => r.t.status === s.status)).map((s: { status: ProjectTaskStatus; label: string }) => (
          <span key={s.status}>
            <i class={`kan-mark ${s.status}`} />
            {s.label}
          </span>
        ))}
        <span>
          <i class="gantt-now-key" />
          今天
        </span>
        {undated > 0 && <span>另有 {undated} 项没排日期</span>}
      </p>
    </div>
  );
}

