// What is left of the plan of a session's agent.
import { useCallback, useEffect, useState } from 'preact/hooks';
import { api, type SessionInfo } from './api';
import { type AgyUsage, type ChatState, type ClaudeUsage } from './agent-state';

export function useUsage(id: number, agent: SessionInfo['agent'], state: ChatState) {
  const isClaude = agent === 'claude';
  const isAgy = agent === 'agy';
  const hasUsage = isClaude || isAgy;
  // plan limits: no polling. They only move while the agent works, so ask when the session opens and
  // when it finishes a turn; the server looks it up at most every half hour per machine
  const [usage, setUsage] = useState<ClaudeUsage | null>(null);
  const [agyUsageData, setAgyUsageData] = useState<AgyUsage | null>(null);
  const [refreshingUsage, setRefreshingUsage] = useState(false);
  const loadUsage = useCallback(
    (force = false) => {
      if (!hasUsage) return Promise.resolve();
      const qs = force ? '?refresh=1' : '';
      if (force) setRefreshingUsage(true);
      const req = isAgy
        ? api<AgyUsage | null>('GET', `/_tw/api/sessions/${id}/agy-usage${qs}`).then(
            (u) => setAgyUsageData((old) => (u && !u.error ? u : old && !old.error && !force ? old : u)),
            () => {},
          )
        : api<ClaudeUsage | null>('GET', `/_tw/api/sessions/${id}/claude-usage${qs}`).then(
            (u) => setUsage((old) => (u && !u.error ? u : old && !old.error && !force ? old : u)),
            () => {},
          );
      return req.finally(() => force && setRefreshingUsage(false));
    },
    [id, isAgy, hasUsage],
  );
  useEffect(() => {
    if (isClaude) setUsage(null);
    if (isAgy) setAgyUsageData(null);
  }, [id]);
  const idle = state.status === 'idle';
  useEffect(() => {
    if (hasUsage && document.visibilityState === 'visible') void loadUsage();
  }, [id, idle]);
  return { usage, agyUsageData, refreshingUsage, loadUsage };
}
