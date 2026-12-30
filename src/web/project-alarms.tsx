import { useEffect, useState } from 'preact/hooks';
import { api, type ProjectAlarm, type ProjectAlarms, type ProjectDetail } from './api';
import { BoardCard } from './project-board';
import { Icon } from './ui';

/** as last seen: there at once when the project is opened again */
const seen = new Map<number, ProjectAlarms>();
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const WEEK = '一二三四五六日';
const pad = (n: number) => String(n).padStart(2, '0');

const daysText = (d: string) =>
  !d ? '一次' : d === '1234567' ? '每天' : d === '12345' ? '工作日' : d === '67' ? '周末' : `每周${[...d].map((x) => WEEK[Number(x) - 1]).join('、')}`;
/** The date fields of a moment on a clock that many minutes ahead of UTC. */
const on = (at: number, offset: number) => new Date(at + offset * MINUTE);
const clock = (at: number, offset: number) => {
  const d = on(at, offset);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};
function dayText(at: number, offset: number): string {
  const nr = (t: number) => Math.floor((t + offset * MINUTE) / DAY);
  const n = nr(at) - nr(Date.now());
  const d = on(at, offset);
  return n === 0 ? '今天' : n === 1 ? '明天' : n === -1 ? '昨天' : `${d.getUTCMonth() + 1}月${d.getUTCDate()}日`;
}
function zone(offset: number): string {
  const name: Record<number, string> = { 480: '北京时间', 540: '日本时间', 0: '世界时' };
  const h = Math.abs(offset) / 60;
  return name[offset] ?? `UTC${offset < 0 ? '−' : '+'}${Number.isInteger(h) ? h : h.toFixed(1)}`;
}

type Form = { id: number | null; time: string; repeat: 'once' | '1234567' | '12345' | 'own'; days: string; date: string; memberId: number; text: string };

export function AlarmBoard({ detail }: { detail: ProjectDetail }) {
  const id = detail.id;
  const [got, setGot] = useState<ProjectAlarms | null>(() => seen.get(id) ?? null);
  const [err, setErr] = useState('');
  const [form, setForm] = useState<Form | null>(null);
  const [formErr, setFormErr] = useState('');
  const [busy, setBusy] = useState(false);
  const take = (a: ProjectAlarms) => (seen.set(id, a), setGot(a), setErr(''));

  useEffect(() => {
    let gone = false;
    api<ProjectAlarms>('GET', `/_tw/api/projects/${id}/alarms`).then((a) => !gone && take(a), (e) => !gone && setErr(e.message));
    return () => void (gone = true);
  }, [id, detail.updatedAt]);

  const here = -new Date().getTimezoneOffset();
  const offset = got?.offset ?? here;
  const away = offset !== here;
  const lead = detail.members.find((m) => m.lead) ?? detail.members[0];
  const active = got?.alarms.filter((a) => a.on) ?? [];

  const open = (a?: ProjectAlarm) => {
    setFormErr('');
    if (!a) return setForm({ id: null, time: '07:00', repeat: 'once', days: '', date: '', memberId: lead?.id ?? 0, text: '' });
    const d = a.nextAt ? on(a.nextAt, offset) : null;
    setForm({
      id: a.id,
      time: a.time,
      repeat: !a.days ? 'once' : a.days === '1234567' || a.days === '12345' ? a.days : 'own',
      days: a.days,
      date: !a.days && d ? `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` : '',
      memberId: detail.members.some((m) => m.id === a.memberId) ? a.memberId : (lead?.id ?? 0),
      text: a.text,
    });
  };
  const send = async (method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: object) => {
    if (busy) return false;
    setBusy(true);
    setFormErr('');
    setErr('');
    try {
      take(await api<ProjectAlarms>(method, `/_tw/api/projects/${id}/alarms${path}`, body));
      return true;
    } catch (e: any) {
      (form ? setFormErr : setErr)(e?.message || '没有保存');
      return false;
    } finally {
      setBusy(false);
    }
  };
  const save = async (e: Event) => {
    e.preventDefault();
    if (!form) return;
    const days = form.repeat === 'once' ? '' : form.repeat === 'own' ? form.days : form.repeat;
    if (form.repeat === 'own' && !days) return setFormErr('选一下星期几');
    const body = { when: !days && form.date ? `${form.date} ${form.time}` : form.time, days, text: form.text, memberId: form.memberId };
    if (await send(form.id ? 'PATCH' : 'POST', form.id ? `/${form.id}` : '', body)) setForm(null);
  };
  /** the time in the form on the viewer's own clock */
  const mine = (time: string) => {
    const [h, m] = time.split(':').map(Number);
    const t = (h * 60 + m - offset + here + 2 * 1440) % 1440;
    return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
  };

  const editor = form && (
    <form class="proj-kv-form alarm-form" onSubmit={save}>
      <div class="alarm-when">
        <label>
          时间
          <input type="time" value={form.time} onInput={(e) => setForm({ ...form, time: (e.target as HTMLInputElement).value })} required />
        </label>
        <label>
          重复
          <select value={form.repeat} onChange={(e) => setForm({ ...form, repeat: (e.target as HTMLSelectElement).value as Form['repeat'] })}>
            <option value="once">只响一次</option>
            <option value="1234567">每天</option>
            <option value="12345">工作日</option>
            <option value="own">自选星期</option>
          </select>
        </label>
        <label>
          发给
          <select value={String(form.memberId)} onChange={(e) => setForm({ ...form, memberId: Number((e.target as HTMLSelectElement).value) })}>
            {detail.members.map((m) => (
              <option key={m.id} value={String(m.id)}>
                {m.roleTitle}
              </option>
            ))}
          </select>
        </label>
        {form.repeat === 'once' && (
          <label>
            日期，可不填
            <input type="date" value={form.date} onInput={(e) => setForm({ ...form, date: (e.target as HTMLInputElement).value })} />
          </label>
        )}
      </div>
      {form.repeat === 'own' && (
        <div class="alarm-week" role="group" aria-label="星期几">
          {[...WEEK].map((w, i) => {
            const d = String(i + 1);
            const has = form.days.includes(d);
            return (
              <button type="button" key={d} class={has ? 'on' : ''} aria-pressed={has} aria-label={`周${w}`} onClick={() => setForm({ ...form, days: has ? form.days.replace(d, '') : [...form.days, d].sort().join('') })}>
                {w}
              </button>
            );
          })}
        </div>
      )}
      {away && form.time && <p class="dim small alarm-mine">{zone(offset)} {form.time}，你这边是 {mine(form.time)}</p>}
      <label>
        到时间做什么
        <textarea rows={3} value={form.text} onInput={(e) => setForm({ ...form, text: (e.target as HTMLTextAreaElement).value })} placeholder="例如：限速结束了，开始下载模型并跑一遍测速" maxLength={4000} required />
      </label>
      <div class="proj-kv-form-foot doc-form-foot">
        {form.id !== null && (
          <button type="button" class="link small danger-link alarm-del" disabled={busy} onClick={async () => (await send('DELETE', `/${form.id}`)) && setForm(null)}>
            删除
          </button>
        )}
        <button type="button" class="small-btn" onClick={() => setForm(null)}>
          取消
        </button>
        <button type="submit" class="primary small-btn" disabled={busy || !form.text.trim() || !form.time || !form.memberId}>
          {busy ? '保存中…' : '保存'}
        </button>
      </div>
      {formErr && <p class="error small">{formErr}</p>}
    </form>
  );

  return (
    <BoardCard
      project={id}
      name="闹钟看板"
      class="board-docs"
      note={active.length ? `${active.length} 个` : ''}
      ops={
        <button type="button" class="icon-btn" onClick={() => (form ? setForm(null) : open())} aria-label="添加闹钟" title="添加闹钟">
          <Icon.plus />
        </button>
      }
    >
      {form?.id === null && editor}
      {err && <p class="error small">{err}</p>}
      {!got && !err && <p class="board-none">读取中…</p>}
      {got && !got.alarms.length && !form && <p class="board-none">还没有闹钟。跟{lead ? `「${lead.roleTitle}」` : '负责人'}说一声就行，例如「七点限速结束后开始下载」，也可以自己添加。</p>}
      {!!got?.alarms.length && (
        <div class="alarm-list">
          {got.alarms.map((a) =>
            form?.id === a.id ? (
              <div key={a.id}>{editor}</div>
            ) : (
              <div key={a.id} class={`alarm-row${a.on ? '' : ' off'}`}>
                <button type="button" class="alarm-open" onClick={() => open(a)} title="修改">
                  <b>{a.time}</b>
                  <span class="alarm-what">{a.text}</span>
                  <span class="alarm-meta">
                    {a.on
                      ? `${a.days ? daysText(a.days) : dayText(a.nextAt, offset)}，发给${a.to || '（没有人）'}${away ? `（你这边 ${clock(a.nextAt, here)}）` : ''}`
                      : `${a.lastErr || (a.lastAt && !a.days ? `${dayText(a.lastAt, offset)}已响` : `${a.days ? `${daysText(a.days)}，` : ''}已停用`)}，发给${a.to || '（没有人）'}`}
                    {a.on && a.lastErr && <span class="alarm-bad">，上次{a.lastErr}</span>}
                  </span>
                </button>
                <button type="button" role="switch" aria-checked={a.on} class="alarm-switch" disabled={busy} aria-label={`${a.time} 的闹钟`} title={a.on ? '停用' : '启用'} onClick={() => void send('PATCH', `/${a.id}`, { on: !a.on })}>
                  <i />
                </button>
              </div>
            ),
          )}
        </div>
      )}
      {away && !!got?.alarms.length && <p class="dim small alarm-zone">时间按项目所在机器的钟（{zone(offset)}）。</p>}
    </BoardCard>
  );
}
