// What the agent has on its screen while it works.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { type ChatState } from './agent-state';

/** How the live screen is looked at: kept by the conversation, as the screen makes way for a menu and comes back. */
export function useLiveScreen(id: number, state: ChatState) {
  // the live screen grows at the bottom: follow it unless the user scrolls up to read;
  // after LIVE_RESUME_MS of no interaction, glide back to the bottom automatically
  const LIVE_RESUME_MS = 15_000;
  const livePre = useRef<HTMLPreElement>(null);
  const liveStick = useRef(true);
  const liveAutoUntil = useRef(0);
  const liveResumeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [livePaused, setLivePaused] = useState(false);
  const [liveTall, setLiveTall] = useState(false);
  // and it doesn't shrink back while it is up: a line coming and going made the chat jump
  const liveBox = useRef<HTMLDivElement>(null);
  const clearLiveTimer = () => {
    if (liveResumeTimer.current) {
      clearTimeout(liveResumeTimer.current);
      liveResumeTimer.current = null;
    }
  };
  const resumeLiveScroll = (smooth = true) => {
    clearLiveTimer();
    liveStick.current = true;
    setLivePaused(false);
    const el = livePre.current;
    if (!el) return;
    liveAutoUntil.current = Date.now() + (smooth ? 650 : 120);
    if (smooth) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    else el.scrollTop = el.scrollHeight;
  };
  const scheduleLiveResume = () => {
    clearLiveTimer();
    liveResumeTimer.current = setTimeout(() => {
      liveResumeTimer.current = null;
      resumeLiveScroll(true);
    }, LIVE_RESUME_MS);
  };
  const onLiveInteract = () => {
    liveAutoUntil.current = 0;
    if (!liveStick.current) scheduleLiveResume();
  };
  const onLiveScroll = () => {
    const el = livePre.current;
    if (!el) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (gap <= 24) {
      clearLiveTimer();
      liveStick.current = true;
      setLivePaused(false);
      return;
    }
    if (liveStick.current && Date.now() < liveAutoUntil.current) return;
    liveStick.current = false;
    setLivePaused(true);
    scheduleLiveResume();
  };
  useEffect(() => {
    return () => clearLiveTimer();
  }, []);
  useEffect(() => {
    if (state.status !== 'busy' && state.status !== 'waiting') {
      clearLiveTimer();
      liveStick.current = true;
      setLivePaused(false);
      setLiveTall(false);
    }
  }, [state.status, id]);
  useLayoutEffect(() => {
    const el = livePre.current;
    if (el && liveStick.current) {
      liveAutoUntil.current = Date.now() + 120;
      el.scrollTop = el.scrollHeight;
    }
    const box = liveBox.current;
    if (box && box.offsetHeight > parseFloat(box.style.minHeight || '0')) box.style.minHeight = `${box.offsetHeight}px`;
  }, [state.preview]);
  return { livePre, liveBox, livePaused, liveTall, setLiveTall, resumeLiveScroll, onLiveInteract, onLiveScroll };
}

export function LiveScreen({ state, screen }: { state: ChatState; screen: ReturnType<typeof useLiveScreen> }) {
  const { livePre, liveBox, livePaused, liveTall, setLiveTall, resumeLiveScroll, onLiveInteract, onLiveScroll } = screen;
  return (
    <>
      <div class="live-head">
        <span class={`dot ${state.status}`} />
        <span>{state.status === 'waiting' ? '等待你确认（可用下方快捷键，或切到终端）' : '实时画面'}</span>
        <span class="live-head-actions">
          {livePaused && (
            <button type="button" class="link live-resume" onClick={() => resumeLiveScroll(true)}>
              回到底部 ↓
            </button>
          )}
          <button
            type="button"
            class="link live-resume"
            onClick={() => {
              if (liveBox.current) liveBox.current.style.minHeight = '';
              setLiveTall((v) => !v);
            }}
          >
            {liveTall ? '收起' : '展开'}
          </button>
        </span>
      </div>
      <pre
        ref={livePre}
        onScroll={onLiveScroll}
        onWheel={onLiveInteract}
        onTouchStart={onLiveInteract}
        onPointerDown={onLiveInteract}
      >
        {state.preview || '思考中…'}
      </pre>
    </>
  );
}
