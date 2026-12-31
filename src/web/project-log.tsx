// The messages of a project: the last ones come with it, those before a page at a time.
import type { RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api, type ProjectDetail, type ProjectTimelineEntry } from './api';
import { joinLog, type Log } from './join-log';
import { spoken, Talk } from './project-parts';

export function ProjectLog({ detail, end, onOpenSession }: { detail: ProjectDetail; end: RefObject<HTMLDivElement | null>; onOpenSession: (sessionId: number) => void }) {
  const [log, setLog] = useState<Log>({ items: detail.timeline, more: !!detail.timelineMore });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const wrap = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  useEffect(() => setLog((cur) => joinLog(cur, detail.timeline, !!detail.timelineMore)), [detail.timeline]);

  const older = async () => {
    const from = log.items[0];
    if (busy || !from) return;
    setBusy(true);
    setErr('');
    try {
      let first = from;
      let got: ProjectTimelineEntry[] = [];
      let more = true;
      // a page may be all notices, which aren't shown: on to the next, or the button would seem to do nothing
      while (more && !got.some(spoken)) {
        const p = await api<Log>('GET', `/_tw/api/projects/${detail.id}/timeline?before=${first.at}&key=${encodeURIComponent(first.key)}`);
        got = [...p.items, ...got];
        more = p.more && !!p.items.length;
        first = got[0] ?? first;
      }
      const el = wrap.current;
      if (el) anchor.current = { height: el.scrollHeight, top: el.scrollTop };
      setLog((cur) => (cur.items[0]?.key === from.key ? { items: [...got, ...cur.items], more } : cur));
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };
  // what was being read stays where it is
  useLayoutEffect(() => {
    const el = wrap.current;
    if (el && anchor.current) el.scrollTop = anchor.current.top + el.scrollHeight - anchor.current.height;
    anchor.current = null;
  }, [log]);

  const shown = log.items.filter(spoken);
  const last = shown.at(-1)?.key ?? '';
  const was = useRef('');
  useEffect(() => {
    const opened = !was.current; // at its end
    if (!last || last === was.current) return;
    was.current = last;
    const el = wrap.current;
    if (opened || !el || el.scrollHeight - el.scrollTop - el.clientHeight < 140) requestAnimationFrame(() => end.current?.scrollIntoView({ behavior: opened ? 'auto' : 'smooth', block: 'end' }));
  }, [last]);

  return (
    <div class="proj-timeline" ref={wrap}>
      <div class="proj-timeline-inner">
        {err && <p class="error small">{err}</p>}
        {log.more && (
          <button type="button" class="proj-older" disabled={busy} onClick={older}>
            {busy ? '读取中…' : '更早的消息'}
          </button>
        )}
        {shown.length === 0 && !log.more && <div class="proj-empty-state dim">还没有消息。你发的、负责人的汇报、队友之间的沟通都会记在这里。</div>}
        {shown.map((entry) => (
          <Talk key={entry.key} entry={entry} detail={detail} onOpenSession={onOpenSession} />
        ))}
        <div ref={end} />
      </div>
    </div>
  );
}
