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
type Form = { id: number | null; time: string; repeat: 'once' | '1234567' | '12345' | 'own' | 'every' | 'error' | 'quota' | `w:${string}`; days: string; every: number; patrol: boolean; who: number; quota: Quota; value: string; times: string; date: string; memberId: number; text: string };

/** `to`: somebody comes for it from a session; `add`: to have one that stopped at an API error go on */
export function AlarmBoard({ detail, to, onAt }: { detail: ProjectDetail; to?: { add: boolean } | null; onAt?: () => void }) {
  const id = detail.id;
  const [got, setGot] = useState<ProjectAlarms | null>(() => seen.get(id) ?? null);
  const [err, setErr] = useState('');
  const [form, setForm] = useState<Form | null>(null);
  const [formErr, setFormErr] = useState('');
  const [busy, setBusy] = useState(false);
  /** how it is on the machine, asked when the form opens */
  const [nowOf, setNowOf] = useState<Record<string, { now: string; ok: boolean }>>({});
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
    api<typeof nowOf>('GET', `/_tw/api/projects/${id}/alarms/now`).then(setNowOf, () => {});
    if (!a) return setForm({ id: null, time: '07:00', repeat: 'once', days: '', every: 30, patrol: false, who: 0, quota, value: '', times: '', date: '', memberId: lead?.id ?? 0, text: '' });
    const d = a.nextAt ? on(a.nextAt, offset) : null;
    setForm({
      id: a.id,
      time: a.time || '07:00',
      repeat: a.cond ? (a.cond.kind === 'watch' ? `w:${a.cond.what}` : a.cond.kind) : a.every ? 'every' : !a.days ? 'once' : a.days === '1234567' || a.days === '12345' ? a.days : 'own',
      days: a.days,
      every: a.cond?.kind === 'error' ? a.cond.every : a.every || 30,
      patrol: a.patrol,
      who: a.cond && a.cond.kind !== 'quota' ? a.cond.memberId : 0,
      value: a.cond?.kind === 'watch' && a.cond.value ? String(a.cond.value) : '',
      times: a.max ? String(a.max) : '',
      quota: a.cond?.kind === 'quota' ? a.cond : quota,
      date: !a.days && !a.every && d ? `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` : '',
      memberId: a.cond?.kind === 'error' && a.cond.self ? 0 : detail.members.some((m) => m.id === a.memberId) ? a.memberId : (lead?.id ?? 0),
      text: a.text,
    });
  };
  const [show, setShow] = useState<object | null>(null);
  useEffect(() => {
    if (!to) return;
    setShow(to);
    if (to.add) {
      open();
      setForm((f) => f && { ...f, repeat: 'error', every: 30, who: 0, memberId: 0, times: '16', text: '继续' });
    }
    onAt?.();
  }, [to]);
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
    const cond: AlarmCond | null = form.repeat === 'error' ? { kind: 'error', memberId: form.who, every: form.every, self: !form.memberId } : form.repeat === 'quota' ? form.quota : watch ? { kind: 'watch', what: watch.what, value: Number(form.value), memberId: form.who } : null;
    const every = form.repeat === 'every' ? form.every : 0;
    const days = form.repeat === 'once' || cond || every ? '' : form.repeat === 'own' ? form.days : form.repeat;
    if (form.repeat === 'own' && !days) return setFormErr('选一下星期几');
    if (cond?.kind === 'quota' && !(cond.pct >= 1 && cond.pct <= 100)) return setFormErr('百分比写 1 到 100');
    const at = cond ? { cond } : every ? { every } : { every, days, when: !days && form.date ? `${form.date} ${form.time}` : form.time };
    const body = { ...at, times: loops ? Number(form.times) || 0 : 0, patrol: form.patrol && form.repeat !== 'error', text: form.text, memberId: form.memberId || lead?.id };
    if (await send(form.id ? 'PATCH' : 'POST', form.id ? `/${form.id}` : '', body)) setForm(null);
  };
  /** the time in the form on the viewer's own clock */
  const mine = (time: string) => {
    const [h, m] = time.split(':').map(Number);
    const t = (h * 60 + m - offset + here + 2 * 1440) % 1440;
    return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
  };

  const pick = (repeat: Form['repeat']) => {
    if (!form) return;
    const error = repeat === 'error';
    // after an API error it is mostly the one that stopped that has to go on
    setForm({ ...form, repeat, every: form.every || 30, memberId: error ? 0 : form.memberId || (lead?.id ?? 0), value: String((got?.watches ?? []).find((w) => `w:${w.what}` === repeat)?.def || ''), who: 0, times: error ? '20' : form.repeat === 'error' ? '' : form.times, text: error ? form.text.trim() || '继续' : form.repeat === 'error' && form.text === '继续' ? '' : form.text });
  };
  const watchOf = (what: string) => got?.watches.find((w) => w.what === what);
  const setQuota = (p: Partial<Quota>) => form && setForm({ ...form, quota: { ...form.quota, ...p } });
  const state = (a: ProjectAlarm) => {
    if (a.cond) return `${a.waits}${a.on ? (a.now ? `（${a.now}）` : '') : '，已停用'}`;
    const often = a.every ? '循环' : a.days ? daysText(a.days) : '';
    if (a.on) return (a.max ? `已发 ${a.sent}/${a.max} 次，` : '') + (a.every ? (a.nextAt <= Date.now() ? '循环，等它空闲后发' : `循环，${inText(a.nextAt)}`) : often || dayText(a.nextAt, offset));
    if (often) return a.max && a.sent >= a.max ? `${often}，已发完 ${a.max} 次` : `${often}，已停用`;
    return a.lastErr || (a.lastAt ? `${dayText(a.lastAt, offset)}已发` : '已停用');
  };

  const watch = form?.repeat.startsWith('w:') ? got?.watches.find((w) => `w:${w.what}` === form.repeat) : undefined;
  const timed = !!form && !watch && !['every', 'error', 'quota'].includes(form.repeat);
  /** goes on by itself: can be given a number of times */
  const loops = !!form && (form.repeat === 'error' ? !!form.every : form.repeat === 'every' || (timed && form.repeat !== 'once'));
  const watchOptions = (group: 'team' | 'host') =>
    (got?.watches ?? [])
      .filter((w) => w.group === group)
      .map((w) => (
        <option key={w.what} value={`w:${w.what}`} disabled={nowOf[w.what]?.ok === false && form?.repeat !== `w:${w.what}`}>
          {w.label}
          {nowOf[w.what]?.ok === false ? '（这台机器读不到）' : ''}
        </option>
      ));
  const whoField = form && (
    <label>
      谁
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
  );
  const editor = form && (
    <form class="proj-kv-form alarm-form" onSubmit={save}>
      <div class="alarm-when">
        <label>
          什么时候
          <select value={form.repeat} onChange={(e) => pick((e.target as HTMLSelectElement).value as Form['repeat'])}>
            <optgroup label="按时间">
              <option value="once">只一次</option>
              <option value="1234567">每天</option>
              <option value="12345">工作日</option>
              <option value="own">自选星期</option>
              <option value="every">每隔一段时间</option>
            </optgroup>
            <optgroup label="团队">
              <option value="error">遇到 API 错误</option>
              <option value="quota">额度变化</option>
              {watchOptions('team')}
            </optgroup>
            <optgroup label="机器">{watchOptions('host')}</optgroup>
          </select>
        </label>
        {form.repeat === 'error' && (
          <label>
            没恢复前
            <select value={String(form.every)} onChange={(e) => setForm({ ...form, every: Number((e.target as HTMLSelectElement).value) })}>
              {[...new Set([...EVERY, form.every || 30])].sort((a, b) => a - b).map((n) => (
                <option key={n} value={String(n)}>
                  {everyText(n)}发一次
                </option>
              ))}
              <option value="0">只发一次</option>
            </select>
          </label>
        )}
        {watch?.member && whoField}
        {watch ? (
          watch.ask && (
            <label>
              {watch.ask}
              <span class="alarm-pct">
                <input type="number" inputMode="numeric" min={watch.min} max={watch.max} step={1} value={form.value} onInput={(e) => setForm({ ...form, value: (e.target as HTMLInputElement).value })} required />
                {watch.unit}
              </span>
            </label>
          )
        ) : form.repeat === 'every' ? (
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
          whoField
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
            {form.repeat === 'error' && <option value="0">出错的成员自己</option>}
            {detail.members.map((m) => (
              <option key={m.id} value={String(m.id)}>
                {m.roleTitle}
              </option>
            ))}
          </select>
        </label>
        {loops && (
          <label>
            {form.repeat === 'error' ? '最多几次' : '次数'}
            <input type="number" inputMode="numeric" min={1} max={10000} step={1} placeholder="不限" value={form.times} onInput={(e) => setForm({ ...form, times: (e.target as HTMLInputElement).value })} />
          </label>
        )}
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
      {watch && nowOf[watch.what] && <p class="dim small alarm-mine">{nowOf[watch.what].now}</p>}
      {form.repeat !== 'error' && <label class="proj-check">
        <input type="checkbox" checked={form.patrol} onChange={(e) => setForm({ ...form, patrol: (e.target as HTMLInputElement).checked })} />
        <span>巡查进度：{timed || form.repeat === 'every' ? '有任务在进行才发，附上成员状态和这些任务' : '附上成员状态和进行中的任务；任务都完成了就不发'}</span>
      </label>}
      <label>
        {form.repeat === 'error' ? '发什么' : form.patrol ? '另外交代什么，可不填' : timed || form.repeat === 'every' ? '到时间做什么' : '发生时做什么'}
        <textarea rows={3} value={form.text} onInput={(e) => setForm({ ...form, text: (e.target as HTMLTextAreaElement).value })} placeholder={form.patrol ? '例如：重点看测试有没有卡住' : form.repeat === 'error' ? '例如：继续' : watch ? (watch.group === 'host' ? '例如：查一下是什么占用的，能清理就清理' : '例如：看看怎么回事，安排下一步') : form.repeat === 'quota' ? '例如：额度快用完了，先提交代码，把进度写进看板' : '例如：限速结束了，开始下载模型并跑一遍测速'} maxLength={4000} required={!form.patrol || form.repeat === 'error'} />
        {form.repeat === 'every' && <small class="dim">等它空闲了才发。每次都花额度，间隔别太短。</small>}
        {watch && <small class="dim">每次发生只发一次，恢复后再发生才会再发，同时通知你。</small>}
        {(form.repeat === 'error' || form.repeat === 'quota') && (
          <small class="dim">{form.repeat === 'error' ? (form.every ? '从出错起按这个间隔发，恢复了就停。出错时通知你一次。' : '出错时马上发，同时通知你。') : '约 10 分钟看一次额度，到了只发一次，同时通知你。'}</small>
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
        <button type="submit" class="primary small-btn" disabled={busy || ((!form.patrol || form.repeat === 'error') && !form.text.trim()) || (timed && !form.time) || (!form.memberId && form.repeat !== 'error')}>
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
      show={show}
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
                      {a.cond.kind === 'error' ? <small>API 错误</small> : a.cond.kind === 'quota' ? a.cond.pct : a.cond.value || <small>{watchOf(a.cond.what)?.label}</small>}
                      {a.cond.kind === 'watch' && !!a.cond.value && <small>{watchOf(a.cond.what)?.unit}</small>}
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
                    {a.on && a.lastErr && <span class={/^没有(任务在进行|未完成)/.test(a.lastErr) ? '' : 'alarm-bad'}>，上次{a.lastErr}</span>}
                  </span>
                </button>
                <button type="button" role="switch" aria-checked={a.on} class="alarm-switch" disabled={busy} aria-label={`启用 ${a.cond ? a.waits : a.every ? everyText(a.every) : a.time} 的定时任务`} title={a.on ? '停用' : '启用'} onClick={() => void send('PATCH', `/${a.id}`, { on: !a.on })}>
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
