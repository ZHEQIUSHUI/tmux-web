import { useEffect, useState } from 'preact/hooks';
import { api, type AlarmCond, type ProjectAlarm, type ProjectAlarms, type ProjectDetail } from './api';
import { BoardCard } from './project-board';
import { AGENT_LABEL } from './lib';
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
const everyText = (min: number) => (min % 60 ? `每 ${min} 分钟` : `每 ${min / 60} 小时`);
/** How long until then: 15 分钟后, 1 小时 20 分钟后 */
function inText(at: number): string {
  const min = Math.max(1, Math.ceil((at - Date.now()) / MINUTE));
  const h = Math.floor(min / 60);
  return `${h ? `${h} 小时` : ''}${h && min % 60 ? ' ' : ''}${min % 60 ? `${min % 60} 分钟` : ''}后`;
}
const EVERY = [15, 30, 60, 120, 240, 480];
function zone(offset: number): string {
  const name: Record<number, string> = { 480: '北京时间', 540: '日本时间', 0: '世界时' };
  const h = Math.abs(offset) / 60;
  return name[offset] ?? `UTC${offset < 0 ? '−' : '+'}${Number.isInteger(h) ? h : h.toFixed(1)}`;
}

type Quota = Extract<AlarmCond, { kind: 'quota' }>;
type Form = { id: number | null; time: string; repeat: 'once' | '1234567' | '12345' | 'own' | 'every' | 'error' | 'quota'; days: string; every: number; patrol: boolean; who: number; quota: Quota; date: string; memberId: number; text: string };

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
  const agents = [...new Set(detail.members.map((m) => m.agent))];
  const quota: Quota = { kind: 'quota', agent: agents[0] ?? 'claude', window: '', op: 'below', pct: 20 };
  const active = got?.alarms.filter((a) => a.on) ?? [];

  const open = (a?: ProjectAlarm) => {
    setFormErr('');
    if (!a) return setForm({ id: null, time: '07:00', repeat: 'once', days: '', every: 30, patrol: false, who: 0, quota, date: '', memberId: lead?.id ?? 0, text: '' });
    const d = a.nextAt ? on(a.nextAt, offset) : null;
    setForm({
      id: a.id,
      time: a.time || '07:00',
      repeat: a.cond ? a.cond.kind : a.every ? 'every' : !a.days ? 'once' : a.days === '1234567' || a.days === '12345' ? a.days : 'own',
      days: a.days,
      every: a.every || 30,
      patrol: a.patrol,
      who: a.cond?.kind === 'error' ? a.cond.memberId : 0,
      quota: a.cond?.kind === 'quota' ? a.cond : quota,
      date: !a.days && !a.every && d ? `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` : '',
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
    const every = form.repeat === 'every' ? form.every : 0;
    const days = form.repeat === 'once' || form.repeat === 'error' || form.repeat === 'quota' || every ? '' : form.repeat === 'own' ? form.days : form.repeat;
    if (form.repeat === 'own' && !days) return setFormErr('选一下星期几');
    const cond: AlarmCond | null = form.repeat === 'error' ? { kind: 'error', memberId: form.who } : form.repeat === 'quota' ? form.quota : null;
    if (cond?.kind === 'quota' && !(cond.pct >= 1 && cond.pct <= 100)) return setFormErr('百分比写 1 到 100');
    const at = cond ? { cond } : every ? { every } : { every, days, when: !days && form.date ? `${form.date} ${form.time}` : form.time };
    const body = { ...at, patrol: form.patrol, text: form.text, memberId: form.memberId };
    if (await send(form.id ? 'PATCH' : 'POST', form.id ? `/${form.id}` : '', body)) setForm(null);
  };
  /** the time in the form on the viewer's own clock */
  const mine = (time: string) => {
    const [h, m] = time.split(':').map(Number);
    const t = (h * 60 + m - offset + here + 2 * 1440) % 1440;
    return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
  };

  const setQuota = (p: Partial<Quota>) => form && setForm({ ...form, quota: { ...form.quota, ...p } });
  const condText = (c: AlarmCond) => {
    if (c.kind === 'error') return `${c.memberId ? (detail.members.find((m) => m.id === c.memberId)?.roleTitle ?? '已离队的成员') : '任何成员'}遇到 API 错误时`;
    return `${AGENT_LABEL[c.agent]}${c.window ? (c.window === 'week' ? ' 本周' : ' 5 小时') : ' '}剩余${c.op === 'below' ? '低于' : '恢复到'} ${c.pct}% 时`;
  };
  const state = (a: ProjectAlarm) => {
    if (a.cond) return `${condText(a.cond)}${a.on ? (a.now ? `（${a.now}）` : '') : '，已停用'}`;
    const often = a.every ? '循环' : a.days ? daysText(a.days) : '';
    if (a.on) return a.every ? (a.nextAt <= Date.now() ? '循环，等它空闲后发' : `循环，${inText(a.nextAt)}`) : often || dayText(a.nextAt, offset);
    if (often) return `${often}，已停用`;
    return a.lastErr || (a.lastAt ? `${dayText(a.lastAt, offset)}已发` : '已停用');
  };

  const timed = !!form && !['every', 'error', 'quota'].includes(form.repeat);
  const editor = form && (
    <form class="proj-kv-form alarm-form" onSubmit={save}>
      <div class="alarm-when">
        <label>
          什么时候
          <select value={form.repeat} onChange={(e) => setForm({ ...form, repeat: (e.target as HTMLSelectElement).value as Form['repeat'] })}>
            <option value="once">只一次</option>
            <option value="1234567">每天</option>
            <option value="12345">工作日</option>
            <option value="own">自选星期</option>
            <option value="every">每隔一段时间</option>
            <option value="error">遇到 API 错误时</option>
            <option value="quota">额度变化时</option>
          </select>
        </label>
        {form.repeat === 'every' ? (
          <label>
            间隔
            <select value={String(form.every)} onChange={(e) => setForm({ ...form, every: Number((e.target as HTMLSelectElement).value) })}>
              {[...new Set([...EVERY, form.every])].sort((a, b) => a - b).map((n) => (
                <option key={n} value={String(n)}>
                  {everyText(n)}
                </option>
              ))}
            </select>
          </label>
        ) : form.repeat === 'error' ? (
          <label>
            谁出错
            <select value={String(form.who)} onChange={(e) => setForm({ ...form, who: Number((e.target as HTMLSelectElement).value) })}>
              <option value="0">任何成员</option>
              {detail.members.map((m) => (
                <option key={m.id} value={String(m.id)}>
                  {m.roleTitle}
                </option>
              ))}
              {!!form.who && !detail.members.some((m) => m.id === form.who) && <option value={String(form.who)}>已离队的成员</option>}
            </select>
          </label>
        ) : form.repeat === 'quota' ? (
          <>
            <label>
              谁的额度
              <select value={form.quota.agent} onChange={(e) => setQuota({ agent: (e.target as HTMLSelectElement).value as Quota['agent'] })}>
                {[...new Set([...agents, form.quota.agent])].map((k) => (
                  <option key={k} value={k}>
                    {AGENT_LABEL[k]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              周期
              <select value={form.quota.window} onChange={(e) => setQuota({ window: (e.target as HTMLSelectElement).value as Quota['window'] })}>
                <option value="">哪个先到算哪个</option>
                <option value="5h">5 小时</option>
                <option value="week">本周</option>
              </select>
            </label>
            <label>
              剩余
              <span class="alarm-pct">
                <select aria-label="低于还是恢复到" value={form.quota.op} onChange={(e) => setQuota({ op: (e.target as HTMLSelectElement).value as Quota['op'] })}>
                  <option value="below">低于</option>
                  <option value="above">恢复到</option>
                </select>
                <input type="number" inputMode="numeric" aria-label="剩余百分比" min={1} max={100} step={1} value={form.quota.pct || ''} onInput={(e) => setQuota({ pct: Math.round(Number((e.target as HTMLInputElement).value)) })} required />%
              </span>
            </label>
          </>
        ) : (
          <label>
            时间
            <input type="time" value={form.time} onInput={(e) => setForm({ ...form, time: (e.target as HTMLInputElement).value })} required />
          </label>
        )}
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
      {away && form.time && timed && <p class="dim small alarm-mine">{zone(offset)} {form.time}，你这边是 {mine(form.time)}</p>}
      <label class="proj-check">
        <input type="checkbox" checked={form.patrol} onChange={(e) => setForm({ ...form, patrol: (e.target as HTMLInputElement).checked })} />
        <span>巡查进度：附上成员状态和没完成的任务；都完成了就不发</span>
      </label>
      <label>
        {form.patrol ? '另外交代什么，可不填' : timed || form.repeat === 'every' ? '到时间做什么' : '发生时做什么'}
        <textarea rows={3} value={form.text} onInput={(e) => setForm({ ...form, text: (e.target as HTMLTextAreaElement).value })} placeholder={form.patrol ? '例如：重点看测试有没有卡住' : form.repeat === 'error' ? '例如：看看它卡在哪，先安排别人接手' : form.repeat === 'quota' ? '例如：额度快用完了，先提交代码，把进度写进看板' : '例如：限速结束了，开始下载模型并跑一遍测速'} maxLength={4000} required={!form.patrol} />
        {form.repeat === 'every' && <small class="dim">等它空闲了才发。每次都花额度，间隔别太短。</small>}
        {(form.repeat === 'error' || form.repeat === 'quota') && (
          <small class="dim">{form.repeat === 'error' ? '每次出错只发一次，恢复后再出错才会再发。' : '约 10 分钟看一次额度，到了只发一次。'}同时会通知你。</small>
        )}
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
        <button type="submit" class="primary small-btn" disabled={busy || (!form.patrol && !form.text.trim()) || (timed && !form.time) || !form.memberId}>
          {busy ? '保存中…' : '保存'}
        </button>
      </div>
      {formErr && <p class="error small">{formErr}</p>}
    </form>
  );

  return (
    <BoardCard
      project={id}
      name="定时看板"
      class="board-docs"
      note={active.length ? `${active.length} 个` : ''}
      ops={
        <button type="button" class="icon-btn" onClick={() => (form ? setForm(null) : open())} aria-label="添加定时任务" title="添加定时任务">
          <Icon.plus />
        </button>
      }
    >
      {form?.id === null && editor}
      {err && <p class="error small">{err}</p>}
      {!got && !err && <p class="board-none">读取中…</p>}
      {got && !got.alarms.length && !form && <p class="board-none">还没有定时任务。跟{lead ? `「${lead.roleTitle}」` : '负责人'}说一声就行，例如「七点限速结束后开始下载」「每半小时巡查一次进度」「Claude 额度剩 20% 时先存进度」，也可以自己添加。</p>}
      {!!got?.alarms.length && (
        <div class="alarm-list">
          {got.alarms.map((a) =>
            form?.id === a.id ? (
              <div key={a.id}>{editor}</div>
            ) : (
              <div key={a.id} class={`alarm-row${a.on ? '' : ' off'}`}>
                <button type="button" class="alarm-open" onClick={() => open(a)} title="修改">
                  {a.cond ? (
                    <b class="alarm-every">
                      {a.cond.kind === 'error' ? <small>API 错误</small> : a.cond.pct}
                      {a.cond.kind === 'quota' && <small>%{a.cond.op === 'below' ? '以下' : '以上'}</small>}
                    </b>
                  ) : a.every ? (
                    <b class="alarm-every">
                      {a.every % 60 ? a.every : a.every / 60}
                      <small>{a.every % 60 ? '分钟' : '小时'}</small>
                    </b>
                  ) : (
                    <b>{a.time}</b>
                  )}
                  <span class="alarm-what">{a.patrol ? `巡查进度${a.text ? `：${a.text}` : ''}` : a.text}</span>
                  <span class="alarm-meta">
                    {state(a)}，发给{a.to || '（没有人）'}
                    {a.on && !a.every && !a.cond && away && `（你这边 ${clock(a.nextAt, here)}）`}
                    {a.on && a.lastErr && <span class={a.lastErr.startsWith('没有未完成') ? '' : 'alarm-bad'}>，上次{a.lastErr}</span>}
                  </span>
                </button>
                <button type="button" role="switch" aria-checked={a.on} class="alarm-switch" disabled={busy} aria-label={`启用 ${a.cond ? condText(a.cond) : a.every ? everyText(a.every) : a.time} 的定时任务`} title={a.on ? '停用' : '启用'} onClick={() => void send('PATCH', `/${a.id}`, { on: !a.on })}>
                  <i />
                </button>
              </div>
            ),
          )}
        </div>
      )}
      {away && !!got?.alarms.some((a) => !a.every && !a.cond) && <p class="dim small alarm-zone">时间按项目所在机器的钟（{zone(offset)}）。</p>}
    </BoardCard>
  );
}
