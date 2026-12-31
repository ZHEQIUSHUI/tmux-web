/** Something a keyboard may be open for: a field, or a page in a frame, which doesn't say what has the focus in it. */
export function takesText(el: Pick<HTMLElement, 'tagName' | 'isContentEditable'> | null): boolean {
  return !!el && (/^(INPUT|TEXTAREA|SELECT|IFRAME)$/.test(el.tagName) || !!el.isContentEditable);
}

/** Less than this above the keyboard, a phone on its side: the bars give way to the input box (.low in phone.css). */
const LOW = 240;

/**
 * iOS doesn't shrink the layout when the keyboard opens: the app is sized to what is visible, so that the input box
 * stays above it. Only while a keyboard may be open: turned to its side and back with one, an iPhone goes on
 * reporting the height above a keyboard that is gone, and the input box stayed in the middle of the screen.
 */
export function followKeyboard(vv: VisualViewport) {
  const root = document.documentElement;
  const fit = () => {
    const typing = takesText(document.activeElement as HTMLElement | null);
    if (typing) root.style.setProperty('--app-h', `${vv.height}px`);
    else root.style.removeProperty('--app-h');
    root.classList.toggle('low', typing && vv.height < LOW);
    if (vv.offsetTop) window.scrollTo(0, 0);
  };
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  // Also without a change of height: a wrong one from before may be just what it is with the keyboard. Not at once:
  // the focus may only be moving on, and what is being tapped must not move away from the finger.
  for (const e of ['focusin', 'focusout']) document.addEventListener(e, () => setTimeout(fit, 300));
  fit();
}
