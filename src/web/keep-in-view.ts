let letGo = () => {};

/**
 * Brings a part of the project page to its top and keeps it there: what comes in later (the quotas, more tasks)
 * would push it away. Until the user scrolls, presses or types there: from then on the page is theirs.
 * One at a time, the last one asked for.
 */
export function keepInView(el: HTMLElement | null) {
  letGo();
  const page = el?.closest<HTMLElement>('.deck');
  if (!el || !page) return el?.scrollIntoView({ block: 'start' });
  const place = () => (el.isConnected ? el.scrollIntoView({ block: 'start' }) : letGo());
  // called after the layout and before it is drawn: it isn't seen to jump
  const sizes = new ResizeObserver(place);
  const watch = () => [...page.children].forEach((c) => sizes.observe(c, { box: 'border-box' }));
  const parts = new MutationObserver(() => (watch(), place()));
  watch();
  parts.observe(page, { childList: true });
  const hands = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
  letGo = () => {
    letGo = () => {};
    sizes.disconnect();
    parts.disconnect();
    for (const k of hands) (k === 'keydown' ? window : page).removeEventListener(k, letGoNow);
  };
  const letGoNow = () => letGo();
  for (const k of hands) (k === 'keydown' ? window : page).addEventListener(k, letGoNow, { passive: true });
  place();
}
