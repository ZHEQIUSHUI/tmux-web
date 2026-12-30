import { useEffect, useRef, useState } from 'preact/hooks';

const MIN = 0.35;
const MAX = 2.5;
const dist = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);

/** Older WebKit measures what is inside a zoomed element in that element's own pixels, not the screen's. */
let ownPixels: boolean | null = null;
function measuresOwnPixels(): boolean {
  if (ownPixels === null) {
    const out = document.createElement('div');
    out.style.cssText = 'position:absolute;visibility:hidden;zoom:0.5';
    const box = out.appendChild(document.createElement('div'));
    box.style.cssText = 'width:100px;height:1px';
    document.body.appendChild(out);
    ownPixels = box.getBoundingClientRect().width > 75;
    out.remove();
  }
  return ownPixels;
}

/** Shown while something is pinched: how far, and one tap back to normal. */
export function PinchChip({ z, onReset }: { z: number; onReset: () => void }) {
  if (z === 1) return null;
  return (
    <button type="button" class="pinch-chip" onMouseDown={(e) => e.preventDefault()} onClick={onReset} aria-label="恢复原来的大小">
      {Math.round(z * 100)}%<span>复原</span>
    </button>
  );
}

/**
 * Two fingers make the scrolling element right after this one smaller or bigger, to get a wide
 * table on a phone's screen. The lines are laid out again at the new size, so smaller shows more.
 * The element itself is laid out larger and scaled down as a whole: with CSS `zoom` an iPhone draws
 * no letter below 9px. `inside`: `zoom` on what is in it after all, where dialogs may open in there.
 * Only for now: nothing is stored, and another `of` (or leaving) starts at the normal size.
 */
export function PinchZoom({ of, inside }: { of?: string | number; inside?: boolean }) {
  const el = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(1);
  const reset = useRef(() => {});
  useEffect(() => {
    const box = el.current!.nextElementSibling as HTMLElement;
    let z = 1;
    let frame = 0;
    let pinch: { dist: number; z: number } | null = null;
    // the thing under the fingers, and where in it they are: it stays there
    let held: { el: Element; fx: number; fy: number; x: number; y: number; side: Element | null } | null = null;

    const rect = (e: Element) => {
      const r = e.getBoundingClientRect();
      const k = inside && measuresOwnPixels() ? z : 1;
      return { left: r.left * k, top: r.top * k, width: r.width * k, height: r.height * k };
    };
    const hold = (x: number, y: number) => {
      const at = document.elementFromPoint(x, y);
      held = null;
      if (!at || at === box || !box.contains(at)) return;
      let side: Element | null = at;
      while (side && side !== box && !(side.scrollWidth > side.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(side).overflowX))) side = side.parentElement;
      const r = rect(at);
      held = { el: at, x, y, fx: (x - r.left) / (r.width || 1), fy: (y - r.top) / (r.height || 1), side: side === box ? null : side };
    };
    // how much taller than its place the element is laid out, to fill it once scaled
    let more = 0;
    const fill = () => {
      if (inside || z === 1) return;
      const place = box.offsetHeight - more;
      const want = Math.round(place / z - place);
      if (Math.abs(want - more) < 2) return;
      more = want;
      box.style.setProperty('--pinch-more', `${more}px`);
    };
    const apply = (next: number) => {
      if (next === z) return;
      z = next;
      if (z === 1) {
        delete box.dataset.pinch;
        box.style.removeProperty('--pinch');
        box.style.removeProperty('--pinch-more');
        more = 0;
      } else {
        box.dataset.pinch = inside ? 'inside' : 'whole';
        box.style.setProperty('--pinch', String(z));
        fill();
      }
      setShown(z);
      if (!held?.el.isConnected) return;
      const r = rect(held.el);
      box.scrollTop += (r.top + r.height * held.fy - held.y) / (inside ? 1 : z);
      if (held.side) held.side.scrollLeft += (r.left + r.width * held.fx - held.x) / z;
    };
    const later = (next: number) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => apply(next));
    };

    const onStart = (e: TouchEvent) => {
      pinch = null;
      // another such element may lie inside this one: the inner one takes it
      if (e.touches.length !== 2 || (e.target as Element).closest('[data-pinches]') !== box) return;
      const [a, b] = [e.touches[0], e.touches[1]];
      if (!box.contains(a.target as Node) || !box.contains(b.target as Node)) return;
      if (e.cancelable) e.preventDefault();
      pinch = { dist: Math.max(1, dist(e.touches)), z };
      hold((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
    };
    const onMove = (e: TouchEvent) => {
      if (!pinch || e.touches.length !== 2) return;
      if (e.cancelable) e.preventDefault();
      const next = Math.max(MIN, Math.min(MAX, pinch.z * (dist(e.touches) / pinch.dist)));
      later(Math.round(next * 50) / 50);
    };
    const onEnd = (e: TouchEvent) => {
      if (!pinch || e.touches.length > 1) return;
      pinch = null;
      // nearly the normal size is meant to be it
      if (Math.abs(z - 1) < 0.07) later(1);
    };
    // Safari's own zoom of the whole page
    const block = (e: Event) => e.preventDefault();

    reset.current = () => {
      const r = box.getBoundingClientRect();
      hold(r.left + r.width / 2, r.top + r.height / 2);
      apply(1);
    };
    // the keyboard or a growing input box changes its place
    const ro = new ResizeObserver(fill);
    ro.observe(box);
    box.dataset.pinches = '';
    box.addEventListener('touchstart', onStart, { passive: false });
    box.addEventListener('touchmove', onMove, { passive: false });
    box.addEventListener('touchend', onEnd);
    box.addEventListener('touchcancel', onEnd);
    box.addEventListener('gesturestart', block, { passive: false });
    return () => {
      cancelAnimationFrame(frame);
      held = null;
      ro.disconnect();
      apply(1);
      delete box.dataset.pinches;
      box.removeEventListener('touchstart', onStart);
      box.removeEventListener('touchmove', onMove);
      box.removeEventListener('touchend', onEnd);
      box.removeEventListener('touchcancel', onEnd);
      box.removeEventListener('gesturestart', block);
    };
  }, [of]);
  return (
    <div class="pinch" ref={el}>
      <PinchChip z={shown} onReset={() => reset.current()} />
    </div>
  );
}
