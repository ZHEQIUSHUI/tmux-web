// The subagents of a session: how far each has got, and those at work while the agent itself is not.
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { api, type AgySubagent } from './api';
import { type ChatState } from './agent-state';

/** `lastAssistant`: the last of the conversation; when that is another one, they are asked for again. */
export function useSubagents(id: number, hasSubs: boolean, lastAssistant: string, state: ChatState) {
  // AGY's and Claude's subagents: track live status & progress from parent + subagent transcripts
  const [subagents, setSubagents] = useState<AgySubagent[]>([]);
  const [subOpen, setSubOpen] = useState(false);
  const [subExpanded, setSubExpanded] = useState<string | null>(null);
  const [subRefreshing, setSubRefreshing] = useState(false);
  const subInFlight = useRef(false);
  const subFull = useRef(''); // the one that is open: only it comes with its long texts
  const loadSubagents = useCallback(
    (manual = false) => {
      if (!hasSubs) return Promise.resolve();
      if (subInFlight.current && !manual) return Promise.resolve();
      subInFlight.current = true;
      if (manual) setSubRefreshing(true);
      return api<{ subagents: AgySubagent[] }>('GET', `/_tw/api/sessions/${id}/subagents${subFull.current ? `?full=${encodeURIComponent(subFull.current)}` : ''}`)
        .then((res) => {
          const list = (Array.isArray(res?.subagents) ? res.subagents : []).filter((s) => s.status !== 'killed');
          setSubagents(list); // never opens the panel by itself: it covers the conversation
        })
        .catch(() => {})
        .finally(() => {
          subInFlight.current = false;
          if (manual) setSubRefreshing(false);
        });
    },
    [id, hasSubs],
  );
  useEffect(() => {
    setSubagents([]);
    setSubOpen(false);
    setSubExpanded(null);
    subFull.current = '';
    if (hasSubs) void loadSubagents();
  }, [id, hasSubs, loadSubagents]);
  useEffect(() => {
    if (!hasSubs) return;
    const t = setTimeout(() => {
      if (document.visibilityState === 'visible') void loadSubagents();
    }, 450);
    return () => clearTimeout(t);
  }, [id, hasSubs, lastAssistant, state.status, loadSubagents]);
  const hasRunningSub = hasSubs && subagents.some((s) => s.status === 'running');
  useEffect(() => {
    if (!hasSubs) return;
    const intervalMs = hasRunningSub ? 2500 : state.status === 'busy' ? 4000 : 0;
    const onVis = () => {
      if (document.visibilityState === 'visible') void loadSubagents();
    };
    document.addEventListener('visibilitychange', onVis);
    const t = intervalMs
      ? setInterval(() => {
          if (document.visibilityState === 'visible') void loadSubagents();
        }, intervalMs)
      : null;
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      if (t) clearInterval(t);
    };
  }, [id, hasSubs, hasRunningSub, state.status, loadSubagents]);
  const runningSubs = useMemo(() => (hasSubs ? subagents.filter((s) => s.status === 'running') : []), [hasSubs, subagents]);
  return { subagents, subOpen, setSubOpen, subExpanded, setSubExpanded, subRefreshing, subFull, loadSubagents, runningSubs };
}

export function RunningSubagents({ subs }: { subs: ReturnType<typeof useSubagents> }) {
  const { runningSubs, subFull, setSubOpen, setSubExpanded, loadSubagents } = subs;
  return (
    <div class="live subagents">
      <div class="live-head">
        <span class="sub-dot running" />
        <span>{runningSubs.length} 个子 Agent 正在后台执行…</span>
        <span class="live-head-actions">
          <button
            type="button"
            class="link live-resume"
            onClick={() => {
              setSubOpen(true);
            }}
          >
            查看详情
          </button>
        </span>
      </div>
      <div class="live-sub-list">
        {runningSubs.map((sub) => (
          <button
            key={sub.id}
            type="button"
            class="live-sub-row"
            onClick={() => {
              subFull.current = sub.id;
              setSubOpen(true);
              setSubExpanded(sub.id);
              void loadSubagents(true);
            }}
          >
            <span class="live-sub-role">{sub.role}</span>
            {sub.steps ? <span class="live-sub-steps">{sub.steps}步</span> : null}
            <span class="live-sub-act">{sub.activity || '执行中…'}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
