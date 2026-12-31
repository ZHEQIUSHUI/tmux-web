import './old-browser';
import { getDocument, GlobalWorkerOptions, type PDFDocumentLoadingTask, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { PageView, type Painter } from './page-view';
import workerFile from 'worker:./pdf-worker.ts';

// PDFs drawn in the page (phones have no viewer of their own for a frame). Only pages near the
// screen are drawn. Scripts in the file never run, and nothing is fetched but our own fonts and tables.

GlobalWorkerOptions.workerSrc = new URL(workerFile, import.meta.url).href;
const OWN = new URL('/_tw/pdfjs/', location.href).href;

const MAX_FILE = 80 * 1024 * 1024;
/** pixels of one drawn page: iPhones refuse a canvas above 16.7 million */
const MAX_PIXELS = 12e6;
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

/** What went wrong, for the person. */
const reason = (e: any) =>
  e?.name === 'PasswordException' ? '这个 PDF 设了密码，不能在这里看。' : e?.name === 'InvalidPDFException' || e?.name === 'FormatError' ? '这个 PDF 打不开，文件可能已损坏或不完整。' : `这个 PDF 打不开：${e?.message || '未知原因'}`;

export function PdfView({ api, path, rev, size, total, other }: { api: string; path: string; rev: number; size?: string | null; total: number; other: (why: string, more?: string) => any }) {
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
  return <Pages doc={doc} first={first} size={size} />;
}

function Pages({ doc, first, size }: { doc: PDFDocumentProxy; first: { w: number; h: number }; size?: string | null }) {
  const painter = useMemo(() => paint(doc), [doc]);
  return <PageView count={doc.numPages} ratio={`${first.w} / ${first.h}`} painter={painter} size={size} />;
}

function paint(doc: PDFDocumentProxy): Painter {
  const drawn = new Map<number, { width: number; task: RenderTask | null }>();
  return {
    drop(page, i) {
      drawn.get(i)?.task?.cancel();
      drawn.delete(i);
      const c = page.querySelector('canvas');
      if (c) {
        c.width = c.height = 0; // Safari keeps the memory otherwise
        c.remove();
      }
    },
    async draw(page, i, width) {
      const had = drawn.get(i);
      if (had?.width === width) return;
      had?.task?.cancel();
      const mine: { width: number; task: RenderTask | null } = { width, task: null };
      drawn.set(i, mine);
      const current = () => drawn.get(i) === mine;
      try {
        const p = await doc.getPage(i + 1);
        if (!current()) return;
        const one = p.getViewport({ scale: 1 });
        page.style.aspectRatio = `${one.width} / ${one.height}`;
        const scale = Math.min((width * Math.min(3, devicePixelRatio || 1)) / one.width, Math.sqrt(MAX_PIXELS / (one.width * one.height)));
        const viewport = p.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        mine.task = p.render({ canvas, viewport });
        await mine.task.promise;
        if (!current()) return void (canvas.width = canvas.height = 0);
        const old = page.querySelector('canvas');
        page.replaceChildren(canvas);
        if (old) old.width = old.height = 0;
      } catch (e: any) {
        if (!current() || e?.name === 'RenderingCancelledException') return;
        page.textContent = `第 ${i + 1} 页显示不出来`;
      }
    },
  };
}
