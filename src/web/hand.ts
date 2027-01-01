import { useEffect, useMemo } from 'preact/hooks';

/** this long without a move, and it has come to rest */
const STILL = 150;

export interface Hand {
  /** fingers, a mouse button or a wheel are at it, or it still runs on from that: nobody else may scroll it now */
  busy: () => boolean;
  /** two fingers make it smaller or bigger, or just have */
  pinching: () => boolean;
  /** it has scrolled, and not by the page's own doing */
  moved: () => void;
  /** once it is at rest, at once if it is */
  rest: () => Promise<void>;
}

/**
 * Who moves a scrolling element: an iPhone lets the page scroll it even under the finger or while it
 * runs on, and then it jerks back and forth. `onRest`: it has come to rest, what was put off can be done.
 */
export function useHand(ref: { current: HTMLElement | null }, onRest: () => void): Hand {
  const hand = useMemo(() => {
    let fingers = 0;
    let two = false; // since it was last at rest
    let button = false;
    let last = -STILL; // when it last moved by hand or ran on
    let timer: ReturnType<typeof setTimeout> | undefined;
    let waiting: (() => void)[] = [];
    const rested = { current: onRest };
    const busy = () => fingers > 0 || button || performance.now() - last < STILL;
    const check = () => {
      clearTimeout(timer);
      if (fingers || button) return; // letting go comes here again
      const left = last + STILL - performance.now();
      if (left > 0) return void (timer = setTimeout(check, left));
      rested.current();
      two = false;
      for (const go of waiting.splice(0)) go();
    };
    const moved = () => {
      last = performance.now();
      check();
    };
    return {
      busy,
      pinching: () => two,
      moved,
      rest: () => (busy() ? new Promise<void>((r) => waiting.push(r)) : Promise.resolve()),
      rested,
      touch: (n: number) => {
        fingers = n;
        two ||= n > 1;
        moved();
      },
      press: (down: boolean) => {
        if (button === down) return;
        button = down;
        moved();
      },
      drop: () => {
        clearTimeout(timer);
        waiting = [];
      },
    };
  }, []);
  hand.rested.current = onRest;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fingers = (e: TouchEvent) => hand.touch([...e.touches].filter((t) => el.contains(t.target as Node)).length);
    // what was touched may be gone by the time the finger is: then only it is told
    const start = (e: TouchEvent) => {
      fingers(e);
      const on = e.target!;
      const end = (e: Event) => {
        if ((e as TouchEvent).touches.length) return fingers(e as TouchEvent);
        for (const k of ['touchend', 'touchcancel']) on.removeEventListener(k, end);
        hand.touch(0);
      };
      for (const k of ['touchend', 'touchcancel']) on.addEventListener(k, end);
    };
    // the scroll bar, or text being marked; it lets go anywhere, and not every browser says so at a scroll bar
    const down = (e: PointerEvent) => e.pointerType === 'mouse' && hand.press(true);
    const up = (e: PointerEvent) => e.pointerType === 'mouse' && !e.buttons && hand.press(false);
    const wheel = () => hand.moved();
    el.addEventListener('touchstart', start, { passive: true });
    el.addEventListener('wheel', wheel, { passive: true });
    el.addEventListener('pointerdown', down);
    for (const k of ['pointerup', 'pointermove', 'pointercancel'] as const) window.addEventListener(k, up);
    return () => {
      hand.drop();
      el.removeEventListener('touchstart', start);
      el.removeEventListener('wheel', wheel);
      el.removeEventListener('pointerdown', down);
      for (const k of ['pointerup', 'pointermove', 'pointercancel'] as const) window.removeEventListener(k, up);
    };
  }, []);
  return hand;
}
