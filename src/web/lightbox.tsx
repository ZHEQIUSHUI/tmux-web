import { useEffect, useRef, useState } from 'preact/hooks';
import { shown } from './markdown';

interface Pic {
  url: string;
  alt: string;
}
interface View {
  s: number;
  x: number;
  y: number;
}
const FIT: View = { s: 1, x: 0, y: 0 };
const MAX = 8;
const clampScale = (s: number) => Math.min(MAX, Math.max(1, s));
/** how long a page turn / snap back takes */
const TURN_MS = 280;
/** dark space between neighbouring images while they slide */
const GAP = 24;

type GestureKind = 'pan' | 'x' | 'y' | 'pinch' | 'none';
interface Gesture {
  start: View;
  x: number;
  y: number;
  dist?: number;
  mx?: number;
  my?: number;
  kind?: GestureKind;
  maxMove: number;
  track: { t: number; x: number; y: number }[];
}

/**
 * Images in the chat and the files tab open here, over the page: zoom (wheel, pinch, double tap),
 * drag when zoomed, the other images of the same conversation side by side (swipe, ← →), drag
 * down to close. Esc, a tap beside the image or the back button (phones, the Android app) close it
 * too. Ctrl/⌘-click still opens the image in a tab of its own.
 */
export function Lightbox() {
  const [pics, setPics] = useState<Pic[] | null>(null);
  const [at, setAt] = useState(0);
  const [view, setView] = useState<View>(FIT);
  /** originals loaded so far (until then the screen-sized version, already in the chat, shows) */
  const [full, setFull] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  /** the strip of images: dx while swiping / turning, dy while dragging down to close */
  const [slide, setSlide] = useState({ dx: 0, dy: 0, ease: false });
  const [closing, setClosing] = useState(false);
  const [dragging, setDragging] = useState(false);
  /** the turn under way (-1 / 1), so the counter shows where it's going at once */
  const [toward, setToward] = useState(0);

  const rootRef = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const picsRef = useRef(pics);
  picsRef.current = pics;
  const viewRef = useRef(view);
  viewRef.current = view;
  const slideRef = useRef(slide);
  slideRef.current = slide;
  const closingRef = useRef(closing);
  closingRef.current = closing;
  const turning = useRef(false);
  const turnTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const ptrs = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<Gesture | null>(null);
  const lastTap = useRef<{ t: number; x: number; y: number } | null>(null);

  const clearTimers = () => {
    if (turnTimer.current) {
      clearTimeout(turnTimer.current);
      turnTimer.current = null;
    }
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };

  const resetInteraction = () => {
    clearTimers();
    turning.current = false;
    ptrs.current.clear();
    gesture.current = null;
    lastTap.current = null;
    setDragging(false);
    setToward(0);
  };

  const close = () => {
    resetInteraction();
    if (history.state?.twLightbox) history.back();
    else setPics(null);
  };

  // open: clicks on our image links, anywhere on the page
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.('a.md-img') as HTMLAnchorElement | null;
      if (!a || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      const root = a.closest('.chat, .fv-body') ?? document;
      // the images one can see: not those in a folded tool group (they are on the page, hidden)
      const links = [...root.querySelectorAll<HTMLAnchorElement>('a.md-img')].filter((l) => l === a || (!l.closest('details:not([open])') && l.getClientRects().length > 0));
      resetInteraction();
      setPics(links.map((l) => ({ url: l.getAttribute('href')!, alt: l.querySelector('img')?.alt ?? '' })));
      setAt(Math.max(0, links.indexOf(a)));
      setView(FIT);
      setSlide({ dx: 0, dy: 0, ease: false });
      setClosing(false);
      history.pushState({ ...history.state, twLightbox: true }, '');
    };
    const onPop = () => {
      resetInteraction();
      setPics(null);
    };
    document.addEventListener('click', onClick, true);
    addEventListener('popstate', onPop);
    return () => {
      document.removeEventListener('click', onClick, true);
      removeEventListener('popstate', onPop);
    };
  }, []);

  const pic = pics?.[at];
  // the original of the one in front
  useEffect(() => {
    if (!pic) return;
    setView(FIT);
    if (full.has(pic.url) || shown(pic.url) === pic.url) return setBusy(false);
    setBusy(true);
    const img = new Image();
    img.onload = () => {
      setFull((f) => new Set(f).add(pic.url));
      setBusy(false);
    };
    img.onerror = () => setBusy(false);
    img.src = pic.url;
    return () => {
      img.onload = img.onerror = null;
    };
  }, [pic?.url]);
  const srcOf = (p: Pic) => (full.has(p.url) ? p.url : shown(p.url));

  const width = () => stage.current?.clientWidth || innerWidth;

  /** Keep a zoomed image within the stage bounds so panning never flings it off-screen. */
  const clampView = (v: View): View => {
    const s = clampScale(v.s);
    if (s <= 1.001) return FIT;
    const st = stage.current;
    const img = st?.querySelector<HTMLImageElement>('.lb-slide.cur img');
    const sw = st?.clientWidth || innerWidth;
    const sh = st?.clientHeight || innerHeight;
    const iw = img?.offsetWidth || sw;
    const ih = img?.offsetHeight || sh;
    const maxX = Math.max(0, (iw * s - sw) / 2);
    const maxY = Math.max(0, (ih * s - sh) / 2);
    return {
      s,
      x: Math.max(-maxX, Math.min(maxX, v.x)),
      y: Math.max(-maxY, Math.min(maxY, v.y)),
    };
  };

  /** turn to the next (1) / previous (-1) image: the strip slides over, then the index moves on */
  const turn = (d: number) => {
    const list = picsRef.current;
    if (!list || list.length < 2 || turning.current) return;
    turning.current = true;
    lastTap.current = null;
    setToward(d);
    setView(FIT);
    setSlide({ dx: -d * (width() + GAP), dy: 0, ease: true });
    turnTimer.current = setTimeout(() => {
      turnTimer.current = null;
      // the neighbour is now in the middle: swap it in without anything moving
      setAt((i) => (i + d + list.length) % list.length);
      setSlide({ dx: 0, dy: 0, ease: false });
      setToward(0);
      turning.current = false;
    }, TURN_MS);
  };
  const snapBack = () => setSlide({ dx: 0, dy: 0, ease: true });

  useEffect(() => {
    if (!pics) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
      else if (e.key === 'ArrowLeft') turn(-1);
      else if (e.key === 'ArrowRight') turn(1);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    const onBlur = () => cancel();
    addEventListener('keydown', onKey, true);
    addEventListener('blur', onBlur);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      removeEventListener('keydown', onKey, true);
      removeEventListener('blur', onBlur);
      document.body.style.overflow = overflow;
    };
  }, [pics]);

  // zoom to s keeping the point (cx, cy) (relative to the stage's center) where it is
  const zoomAt = (v: View, s: number, cx: number, cy: number): View => {
    s = clampScale(s);
    if (s <= 1.001) return FIT;
    const r = s / v.s;
    return clampView({ s, x: cx - (cx - v.x) * r, y: cy - (cy - v.y) * r });
  };
  const center = (pt: { clientX: number; clientY: number }) => {
    const b = stage.current!.getBoundingClientRect();
    return [pt.clientX - b.left - b.width / 2, pt.clientY - b.top - b.height / 2] as const;
  };

  // drop a drag without acting on it (e.g. context menu, window blur, lost capture)
  const cancel = () => {
    if (!gesture.current && !ptrs.current.size) return;
    ptrs.current.clear();
    gesture.current = null;
    setDragging(false);
    if (slideRef.current.dx || slideRef.current.dy) snapBack();
    if (viewRef.current.s < 1.05) setView(FIT);
  };

  /** Finish a single-finger / mouse drag or tap at (endX, endY). */
  const finishDrag = (g: Gesture, endX: number, endY: number, target: Element | null) => {
    const b = g.track[g.track.length - 1];
    // Measure release velocity over the last ~120ms so an earlier pause doesn't distort flicks
    let a = g.track[0];
    if (b) {
      for (let i = g.track.length - 1; i >= 0; i--) {
        a = g.track[i];
        if (b.t - a.t >= 120) break;
      }
    }
    const dt = Math.max(1, (b?.t ?? 0) - (a?.t ?? 0));
    const vx = a && b && b !== a ? (b.x - a.x) / dt : 0;
    const vy = a && b && b !== a ? (b.y - a.y) / dt : 0;
    if (g.kind === 'x') {
      const dx = endX - g.x;
      const distOk = Math.abs(dx) > Math.min(50, width() * 0.12);
      const flickOk = Math.abs(dx) > 16 && Math.abs(vx) > 0.18 && Math.sign(vx) === Math.sign(dx);
      const d = distOk || flickOk ? -Math.sign(dx) : 0;
      if (d && picsRef.current && picsRef.current.length > 1) turn(d);
      else snapBack();
      return;
    }
    if (g.kind === 'y') {
      const dy = endY - g.y;
      if (dy > 120 || vy > 0.55) {
        setClosing(true);
        setSlide({ dx: 0, dy: dy + 200, ease: true });
        closeTimer.current = setTimeout(() => {
          closeTimer.current = null;
          close();
        }, 180);
      } else snapBack();
      return;
    }
    if (g.kind === 'pan') {
      setView(clampView(viewRef.current));
      return;
    }
    if (g.kind === 'pinch') {
      setView(viewRef.current.s < 1.05 ? FIT : clampView(viewRef.current));
      return;
    }
    if (g.kind || g.maxMove >= 8) return;
    // a tap / click
    const now = Date.now();
    const prev = lastTap.current;
    if (prev && now - prev.t < 280 && Math.hypot(endX - prev.x, endY - prev.y) < 36) {
      lastTap.current = null;
      const [cx, cy] = center({ clientX: endX, clientY: endY });
      setView((v) => (v.s > 1.05 ? FIT : zoomAt(v, 2.5, cx, cy)));
      return;
    }
    const tap = { t: now, x: endX, y: endY };
    lastTap.current = tap;
    // a tap beside the image closes (after the double-tap window, so a double tap doesn't)
    if (!target?.closest?.('img') && viewRef.current.s <= 1.01) {
      setTimeout(() => lastTap.current === tap && close(), 280);
    }
  };

  /** Apply single-pointer/finger move delta for pan / swipe / drag-down. */
  const stepDrag = (g: Gesture, x: number, y: number, timeStamp: number) => {
    const dx = x - g.x;
    const dy = y - g.y;
    g.maxMove = Math.max(g.maxMove, Math.hypot(dx, dy));
    g.track.push({ t: timeStamp, x, y });
    if (g.track.length > 6) g.track.shift();
    if (!g.kind) {
      if (Math.hypot(dx, dy) < 8) return;
      lastTap.current = null;
      // lock direction once movement is clear: slightly favour horizontal swipe when not zoomed
      if (g.start.s > 1.02) g.kind = 'pan';
      else if (Math.abs(dx) >= Math.abs(dy) * 0.85) g.kind = 'x';
      else if (dy > 0) g.kind = 'y';
      else g.kind = 'none';
    }
    if (g.kind === 'pan') {
      if (g.start.s > 1.02) setView(clampView({ ...g.start, x: g.start.x + dx, y: g.start.y + dy }));
    } else if (g.kind === 'x') {
      const edge = !picsRef.current || picsRef.current.length < 2;
      setSlide({ dx: edge ? dx * 0.25 : dx, dy: 0, ease: false });
    } else if (g.kind === 'y') {
      setSlide({ dx: 0, dy: Math.max(0, dy), ease: false });
    }
  };

  // Touch events (phones / tablets): use OS e.touches directly so a dropped pointerup on iOS
  // can NEVER leave a ghost finger that turns a one-finger swipe into a wild pinch-zoom.
  useEffect(() => {
    const el = stage.current;
    const root = rootRef.current;
    if (!el || !root) return;

    const startPinch = (t0: Touch, t1: Touch) => {
      lastTap.current = null;
      const [mx, my] = center({ clientX: (t0.clientX + t1.clientX) / 2, clientY: (t0.clientY + t1.clientY) / 2 });
      const dist = Math.max(16, Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY));
      gesture.current = { start: viewRef.current, x: mx, y: my, dist, mx, my, kind: 'pinch', maxMove: 99, track: [] };
      if (slideRef.current.dx || slideRef.current.dy) snapBack();
      setDragging(true);
    };

    const onTouchStart = (e: TouchEvent) => {
      if (turning.current || closingRef.current) return;
      // Claim the touch sequence on the image stage so iOS Safari / Quark never steals
      // horizontal swipes for browser navigation or fires touchcancel mid-swipe.
      e.preventDefault();
      const ts = e.touches;
      if (ts.length === 2) {
        startPinch(ts[0], ts[1]);
      } else if (ts.length === 1) {
        const t = ts[0];
        gesture.current = { start: viewRef.current, x: t.clientX, y: t.clientY, maxMove: 0, track: [{ t: e.timeStamp, x: t.clientX, y: t.clientY }] };
        setDragging(true);
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      const g = gesture.current;
      if (!g) return;
      e.preventDefault();
      const ts = e.touches;
      if (ts.length >= 2) {
        if (g.kind !== 'pinch') {
          startPinch(ts[0], ts[1]);
          return;
        }
        const d = Math.hypot(ts[0].clientX - ts[1].clientX, ts[0].clientY - ts[1].clientY);
        const [cx, cy] = center({ clientX: (ts[0].clientX + ts[1].clientX) / 2, clientY: (ts[0].clientY + ts[1].clientY) / 2 });
        const s = clampScale((g.start.s * d) / g.dist!);
        if (s <= 1.001) {
          setView(FIT);
        } else {
          const r = s / g.start.s;
          setView(clampView({ s, x: cx - (g.mx! - g.start.x) * r, y: cy - (g.my! - g.start.y) * r }));
        }
        return;
      }
      if (ts.length === 1) {
        if (g.kind === 'pinch') return;
        stepDrag(g, ts[0].clientX, ts[0].clientY, e.timeStamp);
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      const ts = e.touches;
      if (e.type === 'touchcancel') {
        const g = gesture.current;
        if (g?.kind === 'x') {
          gesture.current = null;
          setDragging(false);
          const last = g.track[g.track.length - 1];
          const dx = (last?.x ?? g.x) - g.x;
          if (Math.abs(dx) > Math.min(50, width() * 0.12) && picsRef.current && picsRef.current.length > 1) {
            turn(-Math.sign(dx));
            return;
          }
          snapBack();
          return;
        }
        cancel();
        return;
      }
      if (ts.length === 1) {
        // One finger of a 2-finger pinch lifted: keep panning only if zoomed, else lock until release
        const rest = ts[0];
        if (viewRef.current.s > 1.05) {
          gesture.current = { start: clampView(viewRef.current), x: rest.clientX, y: rest.clientY, kind: 'pan', maxMove: 99, track: [] };
        } else {
          setView(FIT);
          gesture.current = { start: FIT, x: rest.clientX, y: rest.clientY, kind: 'none', maxMove: 99, track: [] };
        }
        return;
      }
      if (ts.length > 1) return;
      const g = gesture.current;
      gesture.current = null;
      setDragging(false);
      if (!g) return;
      const t = e.changedTouches[0];
      const endX = t?.clientX ?? g.track[g.track.length - 1]?.x ?? g.x;
      const endY = t?.clientY ?? g.track[g.track.length - 1]?.y ?? g.y;
      finishDrag(g, endX, endY, e.target as Element | null);
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const [cx, cy] = center(e);
      setView((v) => zoomAt(v, v.s * Math.exp(-e.deltaY * 0.0025), cx, cy));
    };
    // Block Safari's proprietary gesturestart/gesturechange so native page zoom never fights Lightbox
    const blockGesture = (e: Event) => e.preventDefault();

    el.addEventListener('touchstart', onTouchStart, { passive: false });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchEnd, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: false });
    root.addEventListener('gesturestart', blockGesture, { passive: false });
    root.addEventListener('gesturechange', blockGesture, { passive: false });
    return () => {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
      el.removeEventListener('wheel', onWheel);
      root.removeEventListener('gesturestart', blockGesture);
      root.removeEventListener('gesturechange', blockGesture);
    };
  }, [!!pics]);

  // Mouse / pen events (touch is handled exclusively above)
  const onDown = (e: PointerEvent) => {
    if (e.pointerType === 'touch' || turning.current || closingRef.current) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    try {
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    ptrs.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    gesture.current = { start: viewRef.current, x: e.clientX, y: e.clientY, maxMove: 0, track: [{ t: e.timeStamp, x: e.clientX, y: e.clientY }] };
    setDragging(true);
  };
  const onMove = (e: PointerEvent) => {
    if (e.pointerType === 'touch' || !ptrs.current.has(e.pointerId)) return;
    if (e.pointerType === 'mouse' && !(e.buttons & 1)) return cancel();
    ptrs.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    if (!g) return;
    stepDrag(g, e.clientX, e.clientY, e.timeStamp);
  };
  const onUp = (e: PointerEvent) => {
    if (e.pointerType === 'touch' || !ptrs.current.delete(e.pointerId)) return;
    const g = gesture.current;
    gesture.current = null;
    setDragging(false);
    if (!g) return;
    finishDrag(g, e.clientX, e.clientY, e.target as Element | null);
  };

  if (!pics || !pic) return null;
  const n = pics.length;
  // the one in front and its neighbours, side by side
  // (with two, the other one is on the side it's coming from)
  const slides =
    n > 2 ? [-1, 0, 1].map((k) => ({ k, i: (at + k + n) % n })) : n === 2 ? [{ k: 0, i: at }, { k: slide.dx > 0 ? -1 : 1, i: 1 - at }] : [{ k: 0, i: at }];
  const fade = closing ? 0 : Math.max(0.2, 1 - slide.dy / 700);
  const name = pic.alt || decodeURIComponent(pic.url.split(/[/=]/).pop() || '图片');
  const ease = `${TURN_MS}ms cubic-bezier(0.22, 0.8, 0.24, 1)`;
  return (
    <div ref={rootRef} class="lb" role="dialog" aria-label="图片" style={{ background: `rgb(14 14 14 / ${fade})`, transition: slide.ease ? `background ${ease}` : 'none' }}>
      <div class="lb-bar" style={{ opacity: closing ? 0 : Math.max(0, 1 - slide.dy / 120), transition: slide.ease ? 'opacity 0.2s' : 'none' }} onPointerDown={(e) => e.stopPropagation()} onTouchStart={(e) => e.stopPropagation()}>
        <span class="lb-name" title={name}>
          {n > 1 && (
            <b>
              {((at + toward + n) % n) + 1} / {n}
            </b>
          )}
          {name}
        </span>
        {busy && <span class="spinner lb-spin" title="正在加载原图" />}
        {n > 1 && (
          <>
            <button class="lb-btn" onClick={() => turn(-1)} title="上一张 (←)" aria-label="上一张">
              ‹
            </button>
            <button class="lb-btn" onClick={() => turn(1)} title="下一张 (→)" aria-label="下一张">
              ›
            </button>
          </>
        )}
        {view.s > 1 && (
          <button class="lb-btn" onClick={() => setView(FIT)} title="适合屏幕">
            {Math.round(view.s * 100)}%
          </button>
        )}
        <a class="lb-btn" href={pic.url} target="_blank" rel="noopener noreferrer" title="在新标签页打开原图">
          ↗
        </a>
        <a class="lb-btn" href={pic.url} download={pic.alt || 'image'} title="下载">
          ⤓
        </a>
        <button class="lb-btn" onClick={close} title="关闭（Esc）" aria-label="关闭">
          ✕
        </button>
      </div>
      <div
        class="lb-stage"
        ref={stage}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        onLostPointerCapture={cancel}
        onContextMenu={cancel}
      >
        <div
          class="lb-strip"
          style={{
            transform: `translate3d(${slide.dx}px, ${slide.dy}px, 0) scale(${1 - Math.min(slide.dy, 400) / 2000})`,
            transition: slide.ease ? `transform ${ease}` : 'none',
          }}
        >
          {slides.map(({ k, i }) => (
            // keyed by image: after a turn the neighbour's element just becomes the middle one
            <div key={i} class={`lb-slide${k === 0 ? ' cur' : ''}`} style={{ left: `calc(${k} * (100% + ${GAP}px))` }}>
              <img
                src={srcOf(pics[i])}
                alt={pics[i].alt}
                draggable={false}
                style={
                  k === 0
                    ? {
                        transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})`,
                        transition: dragging ? 'none' : 'transform 0.2s ease-out',
                        cursor: view.s > 1 ? 'grab' : 'zoom-in',
                      }
                    : undefined
                }
              />
            </div>
          ))}
        </div>
      </div>
      {n > 1 && (
        <>
          <button class="lb-nav prev" onClick={() => turn(-1)} aria-label="上一张">
            ‹
          </button>
          <button class="lb-nav next" onClick={() => turn(1)} aria-label="下一张">
            ›
          </button>
        </>
      )}
    </div>
  );
}
