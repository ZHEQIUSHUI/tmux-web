// Loaded on demand (separate chunk): xterm.js is the heaviest asset, so the chat view never pays for it.
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { followSize, keepSize, keptSize } from './sizes';

export interface TermHandle {
  dispose(): void;
  focus(): void;
  fit(): void;
  /** send raw input, as if typed */
  send(data: string): void;
  /** sticky modifiers for on-screen keyboards: applied to the next typed key */
  setModifiers(m: { ctrl: boolean; alt: boolean }): void;
  /** show/hide the phone keyboard (focus/blur the terminal's input) */
  toggleKeyboard(): boolean;
  /** A− and A+: what is seen gets bigger or smaller by delta (pixels); returns the new size */
  zoom(delta: number): number;
  /** back to the font size that was set, before any pinch */
  unpinch(): void;
}

const FONT_KEY = 'tw:term-font';
const MIN_FONT = 7;
const MIN_PINCH = 4;
const MAX_FONT = 24;

function savedFont(narrow: boolean): number {
  try {
    const v = Number(localStorage.getItem(FONT_KEY + (narrow ? ':m' : '')));
    if (v >= MIN_FONT && v <= MAX_FONT) return v;
  } catch {
    /* storage unavailable */
  }
  return narrow ? 11.5 : 13;
}

export function mountTerminal(el: HTMLElement, sessionId: number, onState: (s: string) => void, onModifiersUsed: () => void, ownInput = false, onZoom: (z: number, fingers?: boolean) => void = () => {}): TermHandle {
  const narrow = matchMedia('(max-width: 760px)').matches;
  // the font size that was set (A− and A+), and how many times that two fingers have made it: kept apart, so that
  // pinching never changes what was set
  let base = savedFont(narrow);
  let ratio = keptSize('term', MIN_PINCH / MAX_FONT, MAX_FONT / MIN_FONT);
  const fontSize = () => Math.max(ratio === 1 ? MIN_FONT : MIN_PINCH, Math.min(MAX_FONT, Math.round(base * ratio * 2) / 2));
  // always dark, like a real terminal app: agent TUIs are designed for it
  const term = new Terminal({
    fontSize: fontSize(),
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Noto Sans Mono CJK SC", monospace',
    cursorBlink: true,
    scrollback: 2000,
    theme: { background: '#14161b', foreground: '#d8dce3', cursor: '#d8dce3', selectionBackground: '#3a4a66' },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(el);

  onZoom(ratio);
  let ws: WebSocket | null = null;
  let disposed = false;
  let retry = 0;
  let canWrite = false;
  let mods = { ctrl: false, alt: false };
  let pongTimer = 0;
  // adopted tmux sessions: the size is the user's own terminal's; we show it as is (scrolling if wider)
  let fixedSize = false;
  const enc = new TextEncoder();

  const sendResize = () => {
    if (ws?.readyState === WebSocket.OPEN && canWrite && !fixedSize) ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
  };
  const sendInput = (d: string) => {
    if (ws?.readyState === WebSocket.OPEN && canWrite) ws.send(enc.encode(d));
  };
  const refit = () => {
    if (fixedSize || !el.clientWidth) return;
    const { cols, rows } = term;
    fit.fit();
    if (cols !== term.cols || rows !== term.rows) sendResize();
  };

  const connect = () => {
    if (disposed) return;
    onState('连接中…');
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const sock = new WebSocket(`${proto}//${location.host}/_tw/api/sessions/${sessionId}/term`);
    ws = sock;
    sock.binaryType = 'arraybuffer';
    let first = true;
    sock.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'pong') clearTimeout(pongTimer);
        if (msg.type === 'size') term.resize(msg.cols, msg.rows);
        if (msg.type === 'hello') {
          canWrite = msg.canWrite;
          fixedSize = !!msg.fixedSize;
          el.classList.toggle('fixed', fixedSize);
          retry = 0;
          onState(canWrite ? '' : '只读');
          // adopt the pane's size for the snapshot, then ask for ours
          term.resize(msg.cols, msg.rows);
        }
        return;
      }
      const data = new Uint8Array(ev.data);
      if (first) {
        first = false;
        term.reset();
        term.write(data, () => {
          if (fixedSize) return;
          fit.fit();
          sendResize();
        });
      } else term.write(data);
    };
    sock.onclose = (ev) => {
      if (disposed || ws !== sock) return;
      if (ev.code === 4000) return onState(ev.reason === 'offline' ? '主机离线' : '会话已结束');
      onState('已断开，重连中…');
      setTimeout(connect, Math.min(10000, 500 * 2 ** retry++));
    };
  };

  // Phones freeze background tabs; a socket can look open but be dead. Ping when we come back.
  const onVisible = () => {
    if (document.hidden || disposed) return;
    if (!ws || ws.readyState === WebSocket.CLOSED) return connect();
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'ping' }));
    clearTimeout(pongTimer);
    pongTimer = window.setTimeout(() => {
      const dead = ws;
      ws = null;
      dead?.close();
      connect();
    }, 3000);
  };
  document.addEventListener('visibilitychange', onVisible);
  addEventListener('online', onVisible);

  const typed = (d: string) => {
    if ((mods.ctrl || mods.alt) && d.length === 1) {
      if (mods.ctrl) {
        const c = d.toLowerCase().charCodeAt(0);
        if (c >= 97 && c <= 122) d = String.fromCharCode(c - 96);
        else if (d === ' ') d = '\x00';
        else if (d === '[') d = '\x1b';
      }
      if (mods.alt) d = '\x1b' + d;
      mods = { ctrl: false, alt: false };
      onModifiersUsed();
    }
    sendInput(d);
  };
  term.onData(typed);

  const show = () => {
    const size = fontSize();
    if (size !== term.options.fontSize) term.options.fontSize = size;
    onZoom(ratio);
    refit();
    return size;
  };
  const pinchTo = (size: number) => {
    ratio = Math.max(MIN_PINCH, Math.min(MAX_FONT, Math.round(size * 2) / 2)) / base;
    return show();
  };
  // pinched, the keys change what is seen and leave what was set alone; otherwise they set it
  const zoom = (delta: number) => {
    if (ratio !== 1) {
      const size = pinchTo(term.options.fontSize! + delta);
      keepSize('term', ratio, term);
      return size;
    }
    base = Math.max(MIN_FONT, Math.min(MAX_FONT, Math.round((base + delta) * 2) / 2));
    try {
      localStorage.setItem(FONT_KEY + (narrow ? ':m' : ''), String(base));
    } catch {
      /* storage unavailable */
    }
    return show();
  };
  const unfollow = followSize('term', term, (z) => {
    ratio = z;
    show();
  });

  // pinch to zoom the font, like a native terminal app
  let pinch: { dist: number; size: number } | null = null;
  const dist = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  // one finger up or down scrolls back through the output (xterm.js has no touch scrolling), and
  // keeps gliding a little when let go
  let swipe: { x: number; y: number; on: boolean; rest: number; v: number; t: number } | null = null;
  let glide = 0;
  const rowHeight = () => (el.querySelector('.xterm-screen')?.clientHeight || 0) / term.rows || 16;
  const scrollBy = (px: number) => {
    if (!swipe) return;
    const h = rowHeight();
    swipe.rest += px;
    const n = Math.trunc(swipe.rest / h);
    if (n) {
      term.scrollLines(n);
      swipe.rest -= n * h;
    }
  };
  const onTouchStart = (e: TouchEvent) => {
    cancelAnimationFrame(glide);
    swipe = null;
    if (e.touches.length === 2) {
      pinch = { dist: dist(e.touches), size: term.options.fontSize! };
      onZoom(ratio, true);
    }
    else if (e.touches.length === 1) swipe = { x: e.touches[0].clientX, y: e.touches[0].clientY, on: false, rest: 0, v: 0, t: e.timeStamp };
  };
  const onTouchMove = (e: TouchEvent) => {
    if (pinch && e.touches.length === 2) {
      e.preventDefault();
      const target = pinch.size * (dist(e.touches) / pinch.dist);
      if (Math.abs(target - term.options.fontSize!) >= 0.5) pinchTo(target);
      return;
    }
    if (!swipe || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - swipe.x;
    const dy = t.clientY - swipe.y;
    if (!swipe.on) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      // sideways is the page's (a wider adopted terminal pans, the edge swipe goes back); so is
      // up and down while a taller adopted terminal can still move that way
      const pans = fixedSize && el.scrollHeight > el.clientHeight;
      if (Math.abs(dx) > Math.abs(dy) || pans) return void (swipe = null);
      swipe.on = true;
    }
    e.preventDefault();
    const dt = Math.max(1, e.timeStamp - swipe.t);
    swipe.v = -dy / dt;
    swipe.x = t.clientX;
    swipe.y = t.clientY;
    swipe.t = e.timeStamp;
    // finger down: earlier output
    scrollBy(-dy);
  };
  const onTouchEnd = (e: TouchEvent) => {
    if (pinch && e.touches.length < 2) {
      pinch = null;
      // nearly the size that was set is meant to be it
      if (Math.abs(ratio - 1) < 0.07) ratio = 1;
      show();
      keepSize('term', ratio, term);
      onZoom(ratio, false);
    }
    if (!swipe?.on || e.touches.length) return;
    let v = swipe.v;
    let last = performance.now();
    const step = (now: number) => {
      const dt = now - last;
      last = now;
      scrollBy(v * dt);
      v *= Math.pow(0.995, dt);
      if (Math.abs(v) > 0.05) glide = requestAnimationFrame(step);
    };
    if (Math.abs(v) > 0.3) glide = requestAnimationFrame(step);
  };
  el.addEventListener('touchstart', onTouchStart, { passive: true });
  el.addEventListener('touchmove', onTouchMove, { passive: false });
  el.addEventListener('touchend', onTouchEnd);
  el.addEventListener('touchcancel', onTouchEnd);

  let resizeTimer = 0;
  const ro = new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(refit, 150);
  });
  ro.observe(el);
  connect();

  // iPhone and iPad drop the keyboard's letters on their way into xterm's textarea (transparent,
  // tucked behind the screen; only Enter gets through), so there we type into a textarea of our
  // own, lying at the cursor: invisible, except for the pinyin of a word being composed. Whatever
  // lands in it goes to the terminal right away.
  let own: HTMLTextAreaElement | null = null;
  if (ownInput) {
    const box = (own = document.createElement('textarea'));
    box.className = 'term-input';
    for (const [k, v] of [['autocomplete', 'off'], ['autocorrect', 'off'], ['autocapitalize', 'off'], ['spellcheck', 'false'], ['aria-label', '终端输入']]) box.setAttribute(k, v);
    // kept in the box, so that a backspace with nothing typed still has something to delete
    const KEEP = '\u200b';
    box.value = KEEP;
    term.element!.appendChild(box);
    let composing = false;
    const ta = el.querySelector('textarea')!;
    const place = () => {
      box.style.left = ta.style.left || '0px';
      box.style.top = ta.style.top || '0px';
    };
    const flush = () => {
      if (composing) return;
      const v = box.value;
      box.style.width = '';
      if (v === KEEP) return;
      if (!v.includes(KEEP)) sendInput('\x7f');
      const text = v.split(KEEP).join('');
      if (text) typed(text);
      box.value = KEEP;
      box.setSelectionRange(1, 1);
    };
    box.addEventListener('input', () => {
      // monospace: a Latin letter is about 0.6em wide, a Chinese character 1em
      if (composing) box.style.width = [...box.value].reduce((w, c) => w + (c.charCodeAt(0) > 0x2e80 ? 1 : 0.6), 0.6) + 'em';
      else flush();
    });
    box.addEventListener('compositionstart', () => {
      composing = true;
      place();
      box.classList.add('composing');
    });
    box.addEventListener('compositionend', () => {
      composing = false;
      box.classList.remove('composing');
      setTimeout(flush, 0);
    });
    const KEYS: Record<string, string> = { Enter: '\r', Tab: '\t', Escape: '\x1b', ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D' };
    box.addEventListener('keydown', (e) => {
      if (composing || e.isComposing || e.keyCode === 229 || !KEYS[e.key]) return;
      e.preventDefault();
      typed(KEYS[e.key]);
    });
    box.addEventListener('focus', place);
    term.onCursorMove(() => !composing && place());
    // a tap on the screen opens the keyboard on our box; xterm mustn't take the focus back
    el.addEventListener('mousedown', (e) => (e.stopPropagation(), e.preventDefault()), true);
    el.addEventListener('click', () => box.focus());
  }
  const input = () => own ?? el.querySelector('textarea');

  return {
    dispose() {
      disposed = true;
      unfollow();
      ro.disconnect();
      document.removeEventListener('visibilitychange', onVisible);
      removeEventListener('online', onVisible);
      clearTimeout(pongTimer);
      ws?.close();
      cancelAnimationFrame(glide);
      term.dispose();
    },
    focus: () => (own ?? term).focus(),
    fit: refit,
    // no focus here: tapping arrows to walk a menu shouldn't pop up the phone keyboard
    send: (d) => sendInput(d),
    setModifiers: (m) => {
      mods = m;
      if (m.ctrl || m.alt) (own ?? term).focus();
    },
    toggleKeyboard: () => {
      if (document.activeElement === input()) {
        (own ?? term).blur();
        return false;
      }
      (own ?? term).focus();
      return true;
    },
    zoom: (delta) => zoom(delta),
    unpinch: () => {
      ratio = 1;
      show();
      keepSize('term', 1, term);
    },
  };
}
