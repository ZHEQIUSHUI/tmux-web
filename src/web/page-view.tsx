import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { keepSize, keptSize } from './sizes';

const MIN_Z = 0.5;
const MAX_Z = 6;
const GAP = 10;

/** Draws a page when it comes near the screen, and again when its size changed; `drop` when it is far again. */
export interface Painter {
  draw: (page: HTMLElement, i: number, width: number) => void;
  drop: (page: HTMLElement, i: number) => void;
}

/**
 * Pages under each other, with a bar to turn and zoom them; two fingers zoom too. Used for PDFs
 * (a painter puts a canvas in each page) and slides (`children` is what is on a page). `size`: what its zoom is
 * remembered under.
 */
export function PageView({ count, ratio, painter, children, hint, size }: { count: number; ratio: string; painter?: Painter; children?: (i: number) => any; hint?: string; size?: string | null }) {
  const box = useRef<HTMLDivElement>(null);
  // under a name of its own: what is around it (pinch.tsx) looks for the document's and would zoom it once more
  const name = size && `pages:${size}`;
  const [page, setPage] = useState(1);
  const [typed, setTyped] = useState<string | null>(null);
  const [shownZ, setShownZ] = useState(1);
  const act = useRef({ zoom: (_z: number) => {}, go: (_n: number) => {} });

  useLayoutEffect(() => {
    const el = box.current!;
    const list = [...el.querySelectorAll<HTMLElement>('.pdf-page')];
    const near = new Set<number>();
    const drawn = new Set<number>();
    let z = keptSize(name, MIN_Z, MAX_Z);
    let later: ReturnType<typeof setTimeout> | undefined;
    el.style.setProperty('--z', String(z));
    setShownZ(z);
    // once it has been left alone: a wheel turns many times
    let saving: ReturnType<typeof setTimeout> | undefined;
    const save = () => {
      clearTimeout(saving);
      saving = undefined;
      keepSize(name, Math.round(z * 100) / 100);
    };

    const fit = () => {
      // a page is as wide as the place, but not wider than comfortable
      const w = Math.min(1000, Math.max(200, el.clientWidth - 2 * GAP));
      el.style.setProperty('--fit', `${w}px`);
      el.style.setProperty('--fit-n', String(w));
    };
    const drop = (i: number) => drawn.delete(i) && painter?.drop(list[i], i);
    const draw = (i: number) => {
      drawn.add(i);
      painter?.draw(list[i], i, Math.round(list[i].clientWidth));
    };
    const drawNear = () => near.forEach(draw);
    const seen = new IntersectionObserver(
      (es) => {
        for (const e of es) {
          const i = Number((e.target as HTMLElement).dataset.i);
          if (e.isIntersecting) (near.add(i), draw(i));
          else if (near.delete(i)) drop(i);
        }
      },
      { root: el, rootMargin: '60% 0px' },
    );
    const where = () => {
      const mid = el.scrollTop + el.clientHeight / 3;
      let best = -1;
      for (const i of near) if (list[i].offsetTop <= mid && i > best) best = i;
      if (best >= 0) setPage(best + 1);
    };

    /** x, y: the point that stays where it is */
    const zoom = (next: number, x = el.clientWidth / 2, y = el.clientHeight / 2) => {
      next = Math.max(MIN_Z, Math.min(MAX_Z, next));
      if (next === z) return;
      const k = next / z;
      const [left, top] = [el.scrollLeft, el.scrollTop];
      z = next;
      el.style.setProperty('--z', String(z));
      el.scrollLeft = (left + x) * k - x;
      el.scrollTop = (top + y) * k - y;
      setShownZ(z);
      clearTimeout(saving);
      saving = setTimeout(save, 300);
      clearTimeout(later);
      later = setTimeout(drawNear, 180);
    };
    act.current = {
      zoom: (n) => zoom(n),
      go: (n) => el.scrollTo({ top: list[Math.max(0, Math.min(list.length - 1, n - 1))].offsetTop - GAP }),
    };

    let pinch: { d: number; z: number } | null = null;
    const span = (t: TouchList) => Math.max(1, Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY));
    const down = (e: TouchEvent) => {
      pinch = null;
      if (e.touches.length !== 2) return;
      if (e.cancelable) e.preventDefault();
      pinch = { d: span(e.touches), z };
    };
    const move = (e: TouchEvent) => {
      if (!pinch || e.touches.length !== 2) return;
      if (e.cancelable) e.preventDefault();
      const r = el.getBoundingClientRect();
      zoom((pinch.z * span(e.touches)) / pinch.d, (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left, (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top);
    };
    const up = (e: TouchEvent) => e.touches.length < 2 && (pinch = null);
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoom(z * Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) / 200), e.clientX - r.left, e.clientY - r.top);
    };
    const block = (e: Event) => e.preventDefault(); // Safari's zoom of the whole page
    const size = new ResizeObserver(() => {
      fit();
      clearTimeout(later);
      later = setTimeout(drawNear, 180);
    });

    fit();
    size.observe(el);
    list.forEach((p) => seen.observe(p));
    el.addEventListener('scroll', where, { passive: true });
    el.addEventListener('touchstart', down, { passive: false });
    el.addEventListener('touchmove', move, { passive: false });
    el.addEventListener('touchend', up);
    el.addEventListener('touchcancel', up);
    el.addEventListener('gesturestart', block, { passive: false });
    el.addEventListener('wheel', wheel, { passive: false });
    return () => {
      clearTimeout(later);
      if (saving) save();
      seen.disconnect();
      size.disconnect();
      [...drawn].forEach(drop);
    };
  }, [painter, count, name]);

  const go = (n: number) => act.current.go(n);
  return (
    <div class="pdfv" data-pinches="">
      <div class="pdf-bar">
        <button type="button" class="icon-btn" disabled={page <= 1} onClick={() => go(page - 1)} aria-label="上一页" title="上一页">
          ‹
        </button>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const n = Number(typed);
            if (n >= 1) go(Math.round(n));
            setTyped(null);
            (document.activeElement as HTMLElement | null)?.blur();
          }}
        >
          <input value={typed ?? String(page)} inputMode="numeric" aria-label="第几页" onFocus={(e) => (e.target as HTMLInputElement).select()} onInput={(e) => setTyped((e.target as HTMLInputElement).value)} onBlur={() => setTyped(null)} />
          <span class="dim">/ {count} 页</span>
        </form>
        <button type="button" class="icon-btn" disabled={page >= count} onClick={() => go(page + 1)} aria-label="下一页" title="下一页">
          ›
        </button>
        <span class="pdf-gap" />
        <button type="button" class="icon-btn" disabled={shownZ <= MIN_Z} onClick={() => act.current.zoom(shownZ / 1.25)} aria-label="缩小" title="缩小">
          −
        </button>
        <button type="button" class="pdf-pct" onClick={() => act.current.zoom(1)} title="恢复成适应宽度">
          {Math.round(shownZ * 100)}%
        </button>
        <button type="button" class="icon-btn" disabled={shownZ >= MAX_Z} onClick={() => act.current.zoom(shownZ * 1.25)} aria-label="放大" title="放大">
          ＋
        </button>
      </div>
      {hint && <p class="dim small pdf-hint">{hint}</p>}
      {/* (data-pinches: two fingers are taken here, not by what is around it) */}
      <div class="pdf-pages" ref={box} tabIndex={0} data-pinches="">
        {Array.from({ length: count }, (_, i) => (
          <div key={i} class="pdf-page" data-i={i} style={{ aspectRatio: ratio }}>
            {children?.(i)}
          </div>
        ))}
      </div>
    </div>
  );
}
