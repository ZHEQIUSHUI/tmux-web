import './old-browser';
import { getDocument, GlobalWorkerOptions, type PDFDocumentLoadingTask, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import workerFile from 'worker:./pdf-worker.ts';

// PDFs drawn in the page (phones have no viewer of their own for a frame). Only pages near the
// screen are drawn. Scripts in the file never run, and nothing is fetched but our own fonts and tables.

GlobalWorkerOptions.workerSrc = new URL(workerFile, import.meta.url).href;
const OWN = new URL('/_tw/pdfjs/', location.href).href;

const MAX_FILE = 80 * 1024 * 1024;
/** pixels of one drawn page: iPhones refuse a canvas above 16.7 million */
const MAX_PIXELS = 12e6;
const MIN_Z = 0.5;
const MAX_Z = 6;
const GAP = 10;
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

/** What went wrong, for the person. */
const reason = (e: any) =>
  e?.name === 'PasswordException' ? '这个 PDF 设了密码，不能在这里看。' : e?.name === 'InvalidPDFException' || e?.name === 'FormatError' ? '这个 PDF 打不开，文件可能已损坏或不完整。' : `这个 PDF 打不开：${e?.message || '未知原因'}`;

export function PdfView({ api, path, rev, total, other }: { api: string; path: string; rev: number; total: number; other: (why: string, more?: string) => any }) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [first, setFirst] = useState<{ w: number; h: number } | null>(null);
  const [done, setDone] = useState(0);
  const [err, setErr] = useState('');
  const tooBig = total > MAX_FILE;

  useEffect(() => {
    if (tooBig) return;
    let gone = false;
    let task: PDFDocumentLoadingTask | null = null;
    const stop = new AbortController();
    setDoc(null);
    setErr('');
    (async () => {
      const r = await fetch(`${api}/files/download?path=${encodeURIComponent(path)}${rev ? `&v=${rev}` : ''}`, { credentials: 'same-origin', signal: stop.signal });
      if (!r.ok || !r.body) throw new Error((await r.json().catch(() => null))?.error || `HTTP ${r.status}`);
      const parts: Uint8Array[] = [];
      let n = 0;
      let said = 0;
      const reader = r.body.getReader();
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) break;
        parts.push(value);
        n += value.length;
        if (Date.now() - said > 200) (setDone(n), (said = Date.now()));
      }
      const data = new Uint8Array(n);
      let at = 0;
      for (const p of parts) (data.set(p, at), (at += p.length));
      if (gone) return;
      task = getDocument({ data, cMapUrl: `${OWN}cmaps/`, cMapPacked: true, standardFontDataUrl: `${OWN}standard_fonts/`, wasmUrl: `${OWN}wasm/`, iccUrl: `${OWN}iccs/`, enableXfa: false, maxImageSize: 100e6 });
      const d = await task.promise;
      const v = (await d.getPage(1)).getViewport({ scale: 1 });
      if (gone) return;
      setFirst({ w: v.width, h: v.height });
      setDoc(d);
    })().catch((e) => !gone && setErr(reason(e)));
    return () => {
      gone = true;
      stop.abort();
      void task?.destroy();
    };
  }, [api, path, rev, tooBig]);

  if (tooBig) return other(`这个 PDF 太大（${mb(total)}），在这里打开可能卡住页面。`, `${mb(MAX_FILE)} 以内的可以直接看，这个请下载后打开。`);
  if (err) return other(err);
  if (!doc || !first)
    return (
      <p class="dim rf-msg">
        读取中…{done > 0 && total > 0 && ` ${mb(done)} / ${mb(total)}`}
      </p>
    );
  return <Pages doc={doc} first={first} />;
}

function Pages({ doc, first }: { doc: PDFDocumentProxy; first: { w: number; h: number } }) {
  const box = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState(1);
  const [typed, setTyped] = useState<string | null>(null);
  const [shownZ, setShownZ] = useState(1);
  const act = useRef({ zoom: (_z: number) => {}, go: (_n: number) => {} });

  useLayoutEffect(() => {
    const el = box.current!;
    const list = [...el.querySelectorAll<HTMLElement>('.pdf-page')];
    const near = new Set<number>();
    const drawn = new Map<number, { width: number; task: RenderTask | null }>();
    let z = 1;
    let gone = false;
    let later: ReturnType<typeof setTimeout> | undefined;

    const fit = () => {
      // a page is as wide as the place, but not wider than comfortable
      el.style.setProperty('--fit', `${Math.min(1000, Math.max(200, el.clientWidth - 2 * GAP))}px`);
    };
    const drop = (i: number) => {
      drawn.get(i)?.task?.cancel();
      drawn.delete(i);
      const c = list[i].querySelector('canvas');
      if (c) {
        c.width = c.height = 0; // Safari keeps the memory otherwise
        c.remove();
      }
    };
    const draw = async (i: number) => {
      const width = Math.round(list[i].clientWidth);
      const had = drawn.get(i);
      if (had?.width === width) return;
      had?.task?.cancel();
      const mine: { width: number; task: RenderTask | null } = { width, task: null };
      drawn.set(i, mine);
      const current = () => !gone && drawn.get(i) === mine;
      try {
        const p = await doc.getPage(i + 1);
        if (!current()) return;
        const one = p.getViewport({ scale: 1 });
        list[i].style.aspectRatio = `${one.width} / ${one.height}`;
        const scale = Math.min((width * Math.min(3, devicePixelRatio || 1)) / one.width, Math.sqrt(MAX_PIXELS / (one.width * one.height)));
        const viewport = p.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        mine.task = p.render({ canvas, viewport });
        await mine.task.promise;
        if (!current()) return void (canvas.width = canvas.height = 0);
        const old = list[i].querySelector('canvas');
        list[i].replaceChildren(canvas);
        if (old) old.width = old.height = 0;
      } catch (e: any) {
        if (!current() || e?.name === 'RenderingCancelledException') return;
        list[i].textContent = `第 ${i + 1} 页显示不出来`;
      }
    };
    const drawNear = () => near.forEach((i) => void draw(i));
    const seen = new IntersectionObserver(
      (es) => {
        for (const e of es) {
          const i = Number((e.target as HTMLElement).dataset.i);
          if (e.isIntersecting) (near.add(i), void draw(i));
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
      gone = true;
      clearTimeout(later);
      seen.disconnect();
      size.disconnect();
      list.forEach((_, i) => drawn.has(i) && drop(i));
    };
  }, [doc]);

  const go = (n: number) => act.current.go(n);
  return (
    <div class="pdfv">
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
          <span class="dim">/ {doc.numPages} 页</span>
        </form>
        <button type="button" class="icon-btn" disabled={page >= doc.numPages} onClick={() => go(page + 1)} aria-label="下一页" title="下一页">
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
      {/* (data-pinches: two fingers are taken here, not by what is around it) */}
      <div class="pdf-pages" ref={box} tabIndex={0} data-pinches="">
        {Array.from({ length: doc.numPages }, (_, i) => (
          <div key={i} class="pdf-page" data-i={i} style={{ aspectRatio: `${first.w} / ${first.h}` }} />
        ))}
      </div>
    </div>
  );
}
