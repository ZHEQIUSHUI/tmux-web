// Looking for something in a conversation: the bar, and the marks in the messages.
import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from './api';
import { Icon } from './ui';
import { Time } from './chat-message';

interface SearchHit {
  id: string;
  role: 'user' | 'assistant';
  at?: number;
  snippet: string;
}

/** Search bar over this conversation's log: type, pick a result (or step with ↑ ↓) to jump to it. */
export function ChatSearch({ sid, onQuery, onPick, onClose }: { sid: number; onQuery: (q: string) => void; onPick: (id: string) => void; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [cur, setCur] = useState(-1);
  const [list, setList] = useState(true);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    const term = q.trim();
    onQuery(term);
    setCur(-1);
    if (!term) return setHits(null);
    let gone = false;
    const t = setTimeout(() => {
      setBusy(true);
      api<{ hits: SearchHit[] }>('GET', `/_tw/api/sessions/${sid}/search?q=${encodeURIComponent(term)}`)
        .then((r) => {
          if (gone) return;
          setHits(r.hits);
          setErr('');
          setList(true);
        })
        .catch((e) => !gone && setErr(e.message))
        .finally(() => !gone && setBusy(false));
    }, 300);
    return () => {
      gone = true;
      clearTimeout(t);
    };
  }, [q, sid]);
  const go = (i: number) => {
    if (!hits?.[i]) return;
    setCur(i);
    setList(false);
    onPick(hits[i].id);
  };
  const count = hits ? (hits.length ? `${cur >= 0 ? `${cur + 1}/` : ''}${hits.length}${hits.length >= 50 ? '+' : ''}` : '无结果') : busy ? '搜索中…' : '';
  return (
    <div class="chat-search">
      <div class="cs-bar">
        <Icon.search />
        <input
          ref={input}
          type="search"
          value={q}
          placeholder="搜索这个会话的聊天记录"
          enterKeyHint="search"
          onInput={(e) => setQ((e.target as HTMLInputElement).value)}
          onFocus={() => setList(true)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose();
            if (e.key === 'Enter') {
              e.preventDefault();
              go(e.shiftKey ? Math.max(0, cur - 1) : Math.min((hits?.length ?? 0) - 1, cur + 1));
            }
          }}
        />
        {count && (
          <button class="link cs-count" onClick={() => setList((v) => !v)} disabled={!hits?.length}>
            {count}
          </button>
        )}
        {/* results are newest first: ↑ goes further back */}
        <button class="icon-btn" aria-label="更早的一条" disabled={!hits || cur >= hits.length - 1} onClick={() => go(cur + 1)}>
          ↑
        </button>
        <button class="icon-btn" aria-label="更新的一条" disabled={!hits || cur <= 0} onClick={() => go(cur - 1)}>
          ↓
        </button>
        <button class="icon-btn" aria-label="关闭搜索" onClick={onClose}>
          ✕
        </button>
      </div>
      {err && <div class="cs-err">{err}</div>}
      {list && !!hits?.length && (
        <ul class="cs-list">
          {hits.map((h, i) => (
            <li key={h.id} class={i === cur ? 'on' : ''} onClick={() => go(i)}>
              <span class="cs-who">{h.role === 'user' ? '我' : 'AI'}</span>
              <span class="cs-snip">
                <Snippet text={h.snippet} q={q.trim()} />
              </span>
              <Time at={h.at} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The snippet with each match marked. */
function Snippet({ text, q }: { text: string; q: string }) {
  if (!q) return <>{text}</>;
  const parts: any[] = [];
  const low = text.toLowerCase();
  const needle = q.toLowerCase();
  let i = 0;
  for (let at = low.indexOf(needle); at !== -1; at = low.indexOf(needle, at + needle.length)) {
    parts.push(text.slice(i, at), <mark key={at}>{text.slice(at, at + needle.length)}</mark>);
    i = at + needle.length;
  }
  parts.push(text.slice(i));
  return <>{parts}</>;
}

/** Marks every match inside the messages (CSS highlights: the DOM is left alone), where supported. */
export function useHighlight(root: { current: HTMLElement | null }, q: string, deps: unknown[]) {
  useEffect(() => {
    const reg = (globalThis as any).CSS?.highlights;
    const H = (globalThis as any).Highlight;
    if (!reg || !H) return;
    if (!q || !root.current) return void reg.delete('tw-search');
    const needle = q.toLowerCase();
    const ranges: Range[] = [];
    const walk = document.createTreeWalker(root.current, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const low = (n.nodeValue || '').toLowerCase();
      for (let at = low.indexOf(needle); at !== -1; at = low.indexOf(needle, at + needle.length)) {
        const r = new Range();
        r.setStart(n, at);
        r.setEnd(n, at + needle.length);
        ranges.push(r);
      }
    }
    reg.set('tw-search', new H(...ranges));
    return () => reg.delete('tw-search');
  }, [q, ...deps]);
}
