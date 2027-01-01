/**
 * In the page, before anything of it runs: the conversation is a long one with older ones before it, and it can be
 * told from here what the line and the agent do. `long.late`: how long older ones take; `long.fails`: they don't come;
 * `long.push`: the live stream says something; `long.watch(up)`: from now on, frame by frame, whether what is on
 * screen only goes one way, the way the finger pulls it; and `long.meddled`: how often the page scrolled it itself
 * while a finger was on it.
 */
export const LONG_CHAT = `(() => {
  const SIZE = 30, END = 9000, real = window.fetch;
  const item = (n) => ({ id: n * 100 + ':0', role: n % 3 ? 'assistant' : 'user', text: '第 ' + n + ' 条。' + '一段用来占地方的文字，长短不一。'.repeat(1 + (n * 7) % 6), at: 1773800000000 + n * 1000 });
  const page = (to, size) => { const from = Math.max(0, to - size); return { items: Array.from({ length: to - from }, (_, i) => item(from + i)), start: from * 100, end: to * 100, hasMore: from > 0, log: 'a' }; };
  const long = (window.long = { late: 0, fails: false, asked: 0, answered: 0, last: END, streams: new Set() });
  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
  window.fetch = async (u, o) => {
    if (/sessions\\/1\\/search/.test(String(u))) return json({ hits: [{ ...item(8950), snippet: '第 8950 条' }] });
    const m = /sessions\\/1\\/messages\\?(.*)/.exec(String(u));
    if (!m) return real(u, o);
    const q = new URLSearchParams(m[1]);
    if (!q.has('before')) return json(page(long.last, SIZE));
    long.asked++;
    if (long.late) await new Promise((r) => setTimeout(r, long.late));
    if (long.fails) throw new TypeError('Load failed');
    long.answered++;
    return json(page(q.get('before') / 100, SIZE));
  };
  const Was = window.EventSource;
  window.EventSource = class extends Was {
    constructor(...a) { super(...a); long.streams.add(this); }
    close() { long.streams.delete(this); super.close(); }
  };
  long.push = (event, data, end) => long.streams.forEach((s) => s.dispatchEvent(new MessageEvent(event, { data: JSON.stringify({ sid: 1, data, end }) })));
  long.say = () => { const n = long.last++; long.push('msg', [item(n)], long.last * 100); };
  let line = 0;
  /** the agent at work: its screen changes all the time, and now and then there is a message */
  long.work = () => { clearInterval(long.working); long.working = setInterval(() => { line++; long.push('state', { status: 'busy', preview: Array.from({ length: 4 + (line % 9) }, (_, i) => '输出 ' + (line + i)).join('\\n') }); if (line % 4 === 0) long.say(); }, 60); };
  long.rest = () => { clearInterval(long.working); long.push('state', { status: 'idle', preview: '' }); };
  long.box = () => document.querySelector('.scroller');
  long.seen = () => { const b = long.box().getBoundingClientRect(); return [...document.querySelectorAll('.messages > [data-id]')].filter((e) => { const r = e.getBoundingClientRect(); return r.bottom > b.top + 1 && r.top < b.bottom; }); };
  // (only the page's own writing comes by here, not a finger's scrolling)
  const top = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  long.meddled = 0;
  for (const [k, d] of [['touchstart', true], ['touchend', false], ['touchcancel', false]]) addEventListener(k, () => (long.down = d), { capture: true, passive: true });
  Object.defineProperty(Element.prototype, 'scrollTop', { ...top, set(v) { if (long.down && this.matches('.scroller')) long.meddled++; top.set.call(this, v); } });
  long.watch = () => {
    const out = (long.seenMoves = []);
    long.watching = true;
    let was = new Map();
    const tops = () => new Map(long.seen().map((e) => [e.dataset.id, e.getBoundingClientRect().top]));
    // Counted from when the page is told of the finger: nothing moves with it before that, and a page kept busy may
    // still follow the output until then.
    const told = () => { if (long.seenMoves === out) { out.length = 0; was = tops(); } };
    addEventListener('touchstart', told, { capture: true, passive: true, once: true });
    const look = () => {
      const now = tops();
      const both = [...now].filter(([id]) => was.has(id));
      // nothing left of what was on screen a frame ago: gone somewhere else
      if (was.size) out.push(both.length ? Math.round((both[0][1] - was.get(both[0][0])) * 10) / 10 : 'JUMP');
      was = now;
      if (long.watching) requestAnimationFrame(look);
    };
    look();
  };
  long.moves = () => { long.watching = false; const out = long.seenMoves; long.seenMoves = null; return out; };
})()`;
