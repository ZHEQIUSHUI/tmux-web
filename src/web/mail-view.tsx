import { useEffect, useState } from 'preact/hooks';
import { api, type Me } from './api';
import { ago } from './lib';
import { Modal } from './ui';

interface MailLine {
  uid: string;
  from: string;
  fromId: number | null;
  to: string;
  toId: number | null;
  text: string;
  ask: boolean;
  answered: boolean;
  isAnswer: boolean;
  status: 'queued' | 'sent' | 'failed' | 'cancelled';
  error: string;
  at: number;
}
export interface Peer {
  id: number;
  name: string;
  myName: string;
  url: string;
  waiting: number;
}

const state = (m: MailLine) =>
  m.status === 'queued' ? '等着送达' : m.status === 'failed' ? `没有送达：${m.error}` : m.status === 'cancelled' ? '已取消' : m.ask && !m.answered ? '还没回答' : '';

/** What your agents have written to each other, and the other devices they can reach. */
export function AgentMailModal({ onClose, onPick }: { onClose: () => void; onPick: (id: number) => void }) {
  const [tab, setTab] = useState<'log' | 'peers' | 'limit'>('log');
  return (
    <Modal title="agent 互发消息" onClose={onClose}>
      <div class="tabs">
        <button class={tab === 'log' ? 'on' : ''} onClick={() => setTab('log')}>
          往来记录
        </button>
        <button class={tab === 'peers' ? 'on' : ''} onClick={() => setTab('peers')}>
          其他设备
        </button>
        <button class={tab === 'limit' ? 'on' : ''} onClick={() => setTab('limit')}>
          次数上限
        </button>
      </div>
      {tab === 'log' ? <Log onPick={onPick} /> : tab === 'peers' ? <Peers /> : <Limit />}
    </Modal>
  );
}

/** How long two agents may talk without the person (kept with the account). */
function Limit() {
  const [rounds, setRounds] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => void api<Me>('GET', '/_tw/api/me').then((m) => setRounds(String(m.prefs?.mailRounds ?? 10)), (e) => setErr(e.message)), []);
  const save = async (e: Event) => {
    e.preventDefault();
    const n = Number(rounds);
    setErr('');
    setSaved(false);
    if (!rounds?.trim() || !Number.isInteger(n) || n < 0 || n > 1000) return setErr('请填 0 到 1000 之间的整数');
    await api('PUT', '/_tw/api/me/prefs', { mailRounds: n }).then(
      () => setSaved(true),
      (e) => setErr(e.message),
    );
  };
  return (
    <form class="form" onSubmit={save} style="margin-top:10px">
      <label>
        项目外的两个会话最多自动来回多少轮（0 = 不限）
        <input
          type="number"
          min={0}
          max={1000}
          step={1}
          value={rounds ?? ''}
          disabled={rounds === null}
          onInput={(e) => {
            setRounds((e.target as HTMLInputElement).value);
            setSaved(false);
          }}
        />
      </label>
      <span class="dim small">项目成员之间不看这个，看各项目设置里的上限。</span>
      <span class="dim small">到了上限会暂停并通知你。你在其中任何一个会话里说句话，或者点「继续」，就重新计数。跨设备的对话，两台设备各按自己的上限算。</span>
      {err && <p class="error">{err}</p>}
      <button class="primary" disabled={rounds === null}>
        {saved ? '已保存' : '保存'}
      </button>
    </form>
  );
}

function Log({ onPick }: { onPick: (id: number) => void }) {
  const [list, setList] = useState<MailLine[] | null>(null);
  const [more, setMore] = useState(false);
  const [open, setOpen] = useState('');
  const [err, setErr] = useState('');
  const load = (before?: number) =>
    api<MailLine[]>('GET', `/_tw/api/agent/history${before ? `?before=${before}` : ''}`).then(
      (l) => {
        setList((old) => (before && old ? [...old, ...l] : l));
        setMore(l.length === 50);
      },
      (e) => setErr(e.message),
    );
  useEffect(() => void load(), []);
  const who = (name: string, id: number | null) =>
    id ? (
      <button type="button" class="link" onClick={() => onPick(id)}>
        {name}
      </button>
    ) : (
      <span>{name}</span>
    );
  return (
    <div class="mail-log">
      {err && <p class="error">{err}</p>}
      <p class="dim small">项目里的消息在各项目的消息记录里。</p>
      {list?.length === 0 && <p class="dim small">还没有。让 agent 运行 tw list 看看能联系谁，或者在会话详情里复制「联系方式」给它。</p>}
      {list?.map((m) => (
        <div class="mail-line" key={m.uid}>
          <div class="mail-head">
            {who(m.from, m.fromId)}
            <span class="dim">{m.isAnswer ? '回答' : m.ask ? '问' : '→'}</span>
            {who(m.to, m.toId)}
            <span class="dim small mail-when">{ago(m.at)}</span>
          </div>
          <div class={`mail-body${open === m.uid ? ' open' : ''}`} onClick={() => setOpen((o) => (o === m.uid ? '' : m.uid))}>
            {m.text}
          </div>
          {state(m) && <div class={`small ${m.status === 'failed' ? 'error' : 'dim'}`}>{state(m)}</div>}
        </div>
      ))}
      {more && list && <button onClick={() => load(list[list.length - 1].at)}>更早的</button>}
    </div>
  );
}

function Peers() {
  const [list, setList] = useState<Peer[]>([]);
  const [live, setLive] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const show = (l: Peer[]) => {
    setList(l);
    for (const p of l)
      api<{ ok: boolean; sessions?: number; error?: string }>('GET', `/_tw/api/peers/${p.id}/status`).then(
        (s) => setLive((o) => ({ ...o, [p.id]: s.ok ? `已连通，${s.sessions} 个会话` : s.error! })),
        () => {},
      );
  };
  useEffect(() => void api<Peer[]>('GET', '/_tw/api/peers').then(show, (e) => setErr(e.message)), []);
  const add = async (e: Event) => {
    e.preventDefault();
    const form = e.target as HTMLFormElement;
    setBusy(true);
    setErr('');
    try {
      show(await api('POST', '/_tw/api/peers', Object.fromEntries(new FormData(form))));
      form.reset();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (p: Peer) => {
    if (!confirm(`解除和「${p.name}」的配对？两边的 agent 就不能再互相联系了。`)) return;
    await api('DELETE', `/_tw/api/peers/${p.id}`).then(
      () => setList((l) => l.filter((x) => x.id !== p.id)),
      (e) => setErr(e.message),
    );
  };
  return (
    <>
      <div class="table" style="margin-top:10px">
        {list.map((p) => (
          <div class="user-row" key={p.id}>
            <div>
              <b>{p.name}</b>
              <div class="dim small">
                {p.url} · {live[p.id] ?? '正在检查…'}
                {p.waiting ? ` · ${p.waiting} 条消息在等` : ''}
              </div>
              <div class="dim small">
                这边写 {p.name}/会话名，那边写 {p.myName}/会话名
              </div>
            </div>
            <button class="danger" onClick={() => remove(p)}>
              解除
            </button>
          </div>
        ))}
        {!list.length && <p class="dim small">和另一台装了 Banyan 的机器配对一次，两边的 agent 就能互相发消息。只在其中一边操作就行，两台要能互相访问。</p>}
      </div>
      {err && <p class="error">{err}</p>}
      <form class="form" onSubmit={add}>
        <label>
          那台设备的地址
          <input name="url" required placeholder="10.0.0.2:8080" autocapitalize="off" spellcheck={false} />
        </label>
        <div class="row2">
          <label>
            给它起个名字
            <input name="name" required maxLength={30} placeholder="比如 4090" />
          </label>
          <label>
            它那边怎么叫这台
            <input name="myName" required maxLength={30} defaultValue="本机" />
          </label>
        </div>
        <div class="row2">
          <label>
            那边的账号
            <input name="username" required autocapitalize="off" autocomplete="off" />
          </label>
          <label>
            那边的密码
            <input name="password" type="password" required autocomplete="off" />
          </label>
        </div>
        <span class="dim small">密码只用来配对这一次，不会保存。</span>
        <button class="primary" disabled={busy}>
          {busy ? '正在配对…' : '配对'}
        </button>
      </form>
    </>
  );
}
