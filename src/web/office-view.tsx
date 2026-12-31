import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Deck, Item, OfficeFile, Para, Sheet } from './office-zip';
import { PageView } from './page-view';
import workerFile from 'worker:./office-worker.ts';

// Word, Excel and PowerPoint files in the page. The reading is done in a worker (office.ts).

const MAX_FILE = 50 * 1024 * 1024;
const PATIENCE = 30_000;
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
/** how wide a cell with these words is at least (from rich-file.tsx: an import would split the page's own bundle) */
type Cell = (words: string) => { minWidth: string };
export type OfficeKind = 'docx' | 'xlsx' | 'pptx';

async function read(url: string, kind: OfficeKind, stop: AbortSignal): Promise<OfficeFile> {
  const r = await fetch(url, { credentials: 'same-origin', signal: stop });
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error || `HTTP ${r.status}`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  // the ending of older Office files, and of those with a password
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf) throw new Error('locked');
  const worker = new Worker(new URL(workerFile, import.meta.url), { type: 'module' });
  try {
    return await new Promise((ok, no) => {
      const timer = setTimeout(() => no(new Error('slow')), PATIENCE);
      stop.addEventListener('abort', () => (clearTimeout(timer), no(new Error('gone'))));
      worker.onmessage = (e) => (clearTimeout(timer), e.data.file ? ok(e.data.file) : no(new Error(e.data.error)));
      worker.onerror = () => (clearTimeout(timer), no(new Error('damaged')));
      worker.postMessage({ kind, bytes }, [bytes.buffer]);
    });
  } finally {
    worker.terminate();
  }
}
const WHY: Record<string, [string, string?]> = {
  locked: ['这个文件设了密码，或者其实是老格式，不能在这里看。', '下载后用 Office 打开。'],
  slow: ['这个文件太复杂，读了 30 秒还没读完，已停止。', '请下载后打开。'],
  'too big': ['这个文件解开后太大，在这里打开可能卡住页面。', '请下载后打开。'],
  empty: ['这个演示文稿里没有幻灯片。'],
};

export function OfficeView({ api, path, rev, size, total, kind, cell, other }: { api: string; path: string; rev: number; size?: string | null; total: number; kind: OfficeKind; cell: Cell; other: (why: string, more?: string) => any }) {
  const [file, setFile] = useState<OfficeFile | null>(null);
  const [err, setErr] = useState('');
  const tooBig = total > MAX_FILE;
  useEffect(() => {
    if (tooBig) return;
    const stop = new AbortController();
    setFile(null);
    setErr('');
    read(`${api}/files/download?path=${encodeURIComponent(path)}${rev ? `&v=${rev}` : ''}`, kind, stop.signal).then(
      (f) => !stop.signal.aborted && setFile(f),
      (e) => !stop.signal.aborted && setErr(e?.message || 'damaged'),
    );
    return () => stop.abort();
  }, [api, path, rev, kind, tooBig]);

  if (tooBig) return other(`这个文件太大（${mb(total)}），在这里打开可能卡住页面。`, `${mb(MAX_FILE)} 以内的可以直接看，这个请下载后打开。`);
  if (err) return other(...(WHY[err] ?? (/[\u4e00-\u9fff]/.test(err) ? [err] : (['这个文件打不开，可能已损坏或不完整。'] as [string]))));
  if (!file) return <p class="dim rf-msg">读取中…</p>;
  if (file.kind === 'xlsx') return <Book sheets={file.sheets} hidden={file.hidden} cell={cell} />;
  if (file.kind === 'pptx') return <Slides deck={file} size={size} />;
  return <Words html={file.html} />;
}

const KEEP = new Set('p h1 h2 h3 h4 h5 h6 ul ol li table thead tbody tr td th strong b em i u s sup sub br blockquote pre a img'.split(' '));
const PICTURE = /^data:image\/(png|jpe?g|gif|webp|bmp);base64,/i;
const MAX_BLOCKS = 4000;

/** The words' HTML, built anew from the few tags that are wanted: nothing else in it can get into the page. */
function clean(html: string): { body: DocumentFragment; cut: boolean } {
  const body = document.createDocumentFragment();
  let n = 0;
  const copy = (from: Node, to: Node) => {
    for (const c of Array.from(from.childNodes)) {
      if (c.nodeType === 3) to.appendChild(document.createTextNode(c.nodeValue || ''));
      if (c.nodeType !== 1) continue;
      const e = c as Element;
      const tag = e.localName;
      if (!KEEP.has(tag)) {
        if (tag !== 'script' && tag !== 'style') copy(e, to);
        continue;
      }
      if (/^(p|li|tr|h\d)$/.test(tag) && ++n > MAX_BLOCKS) return;
      if (tag === 'img' && !PICTURE.test(e.getAttribute('src') || '')) {
        to.appendChild(document.createTextNode('〔这里有一张图，格式网页显示不了〕'));
        continue;
      }
      const made = document.createElement(tag);
      if (tag === 'img') {
        made.setAttribute('src', e.getAttribute('src')!);
        made.setAttribute('alt', e.getAttribute('alt') || '');
      }
      if (tag === 'a' && /^(https?:|mailto:)/i.test(e.getAttribute('href') || '')) {
        made.setAttribute('href', e.getAttribute('href')!);
        made.setAttribute('target', '_blank');
        made.setAttribute('rel', 'noopener noreferrer');
      }
      if (tag === 'td' || tag === 'th') for (const a of ['colspan', 'rowspan']) if (Number(e.getAttribute(a)) > 1) made.setAttribute(a, String(Math.min(100, Number(e.getAttribute(a)))));
      copy(e, made);
      to.appendChild(made);
    }
  };
  copy(new DOMParser().parseFromString(html, 'text/html').body, body);
  return { body, cut: n > MAX_BLOCKS };
}

function Words({ html }: { html: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'' | 'cut' | 'empty'>('');
  useLayoutEffect(() => {
    const { body, cut } = clean(html);
    setState(cut ? 'cut' : body.textContent?.trim() || body.querySelector('img') ? '' : 'empty');
    box.current!.replaceChildren(body);
  }, [html]);
  return (
    <div class="of-doc">
      <p class="dim small rf-note">版式可能和原文件不同{state === 'cut' && '；文档很长，只显示了前面一部分，下载可看全部'}</p>
      {state === 'empty' && <p class="dim">文档里没有文字。</p>}
      <div class="md of-words" ref={box} />
    </div>
  );
}

const letters = (n: number): string => (n < 26 ? '' : letters(Math.floor(n / 26) - 1)) + String.fromCharCode(65 + (n % 26));

function Book({ sheets, hidden, cell }: { sheets: Sheet[]; hidden: number; cell: Cell }) {
  const [at, setAt] = useState(0);
  const s = sheets[at];
  const { width, spans, covered } = useMemo(() => {
    const spans = new Map<string, [number, number]>();
    const covered = new Set<string>();
    let width = Math.max(1, ...s.rows.map((r) => r.length));
    for (const [r, c, h, w] of s.merges) {
      spans.set(`${r},${c}`, [h, w]);
      width = Math.max(width, c + w);
      for (let i = r; i < r + h; i++) for (let k = c; k < c + w; k++) if (i !== r || k !== c) covered.add(`${i},${k}`);
    }
    return { width, spans, covered };
  }, [s]);
  const limits = [s.more ? `前 ${s.rows.length} 行` : '', s.wide ? `前 ${width} 列` : ''].filter(Boolean).join('、');
  return (
    <div class="of-book">
      {sheets.length > 1 && (
        <div class="of-tabs" role="tablist">
          {sheets.map((x, i) => (
            <button key={i} type="button" role="tab" aria-selected={i === at} class={i === at ? 'on' : ''} onClick={() => setAt(i)}>
              {x.name}
            </button>
          ))}
        </div>
      )}
      <p class="dim small rf-note">
        {limits ? `表格很大，只显示${limits}，下载可看全部` : `${s.rows.length} 行`}
        {hidden > 0 && `；另有 ${hidden} 张隐藏的表没有显示`}
      </p>
      {!s.rows.length ? (
        <p class="dim">这张表里没有内容。</p>
      ) : (
        <div class="md rf-sheet" key={at}>
          <table>
            <thead>
              <tr>
                <th />
                {Array.from({ length: width }, (_, i) => (
                  <th key={i}>{letters(i)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {s.rows.map((r, i) => (
                <tr key={i}>
                  <th>{s.numbers[i]}</th>
                  {Array.from({ length: width }, (_, k) => {
                    if (covered.has(`${i},${k}`)) return null;
                    const span = spans.get(`${i},${k}`);
                    return (
                      <td key={k} rowSpan={span?.[0]} colSpan={span?.[1]} style={r[k] && !span ? cell(r[k]) : undefined}>
                        {r[k]}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function Slides({ deck, size }: { deck: Deck; size?: string | null }) {
  const [urls, setUrls] = useState<Record<string, string>>({});
  useEffect(() => {
    const made = Object.fromEntries(Object.entries(deck.images).map(([k, v]) => [k, URL.createObjectURL(new Blob([v.bytes as BlobPart], { type: v.type }))]));
    setUrls(made);
    return () => Object.values(made).forEach((u) => URL.revokeObjectURL(u));
  }, [deck]);
  // kept, so that turning a page doesn't compare them all
  const slides = useMemo(() => deck.slides.map((_, i) => <Slide deck={deck} i={i} urls={urls} />), [deck, urls]);
  return (
    <PageView size={size} count={deck.slides.length} ratio={`${deck.w} / ${deck.h}`} hint={`版式可能和原文件不同，图表和动画不显示${deck.total > deck.slides.length ? `；共 ${deck.total} 页，只显示了前 ${deck.slides.length} 页` : ''}`}>
      {(i) => slides[i]}
    </PageView>
  );
}
const Slide = ({ deck, i, urls }: { deck: Deck; i: number; urls: Record<string, string> }) => (
  <div class="of-slide" style={{ background: deck.slides[i].bg }}>
    {/* laid out at its own size, then scaled to the page's */}
    <div style={{ width: `${deck.w}px`, height: `${deck.h}px`, transform: `scale(calc(var(--fit-n) * var(--z, 1) / ${deck.w}))` }}>
      {deck.slides[i].items.map((t, k) => (
        <Shape key={k} t={t} urls={urls} />
      ))}
    </div>
  </div>
);

function Shape({ t, urls }: { t: Item; urls: Record<string, string> }) {
  const outlined = !!t.path;
  const [l, top, r, b] = t.crop ?? [0, 0, 0, 0];
  const turn = `${t.turn ? `rotate(${t.turn}deg)` : ''}`;
  // the words are not mirrored with their shape
  const at = { left: `${t.x}px`, top: `${t.y}px`, width: `${t.w}px`, height: `${t.h}px`, transform: turn || undefined };
  const plain = t.fill?.startsWith('linear') ? /#\w{6}|rgb\([^)]*\)/.exec(t.fill)?.[0] : t.fill;
  return (
    <div class="of-item" style={at}>
      {outlined ? (
        <svg viewBox={`0 0 ${t.box![0]} ${t.box![1]}`} preserveAspectRatio="none" style={{ transform: t.flip }}>
          <path d={t.path} fill={plain || 'none'} fill-rule="evenodd" stroke={t.line || 'none'} stroke-width={t.lineW} vector-effect="non-scaling-stroke" />
        </svg>
      ) : (
        (t.fill || t.line) && <div class="of-fill" style={{ background: t.fill, borderRadius: t.round, border: t.line && `${t.lineW}px solid ${t.line}` }} />
      )}
      {t.image && urls[t.image] && (
        <div class="of-pic" style={{ borderRadius: t.round, transform: t.flip }}>
          <img src={urls[t.image]} alt="" style={{ width: `${100 / (1 - l - r || 1)}%`, height: `${100 / (1 - top - b || 1)}%`, left: `${(-100 * l) / (1 - l - r || 1)}%`, top: `${(-100 * top) / (1 - top - b || 1)}%` }} />
        </div>
      )}
      {t.note && <div class="of-note">{t.note}</div>}
      {t.paras && (
        <div class={`of-text at-${t.anchor}`} style={{ padding: t.pad!.slice(0, 4).map((_, i) => `${t.pad![[1, 2, 3, 0][i]]}px`).join(' '), whiteSpace: t.pad![4] ? 'pre' : undefined }}>
          <Paras of={t.paras} />
        </div>
      )}
      {t.table && (
        <table style={{ width: `${t.table.cols.reduce((a, c) => a + c, 0)}px` }}>
          <colgroup>
            {t.table.cols.map((c, i) => (
              <col key={i} style={{ width: `${c}px` }} />
            ))}
          </colgroup>
          <tbody>
            {t.table.rows.map((row, i) => (
              <tr key={i} style={{ height: `${row.h}px` }}>
                {row.cells.map((c, k) => (
                  <td key={k} colSpan={c.cs} rowSpan={c.rs} style={{ background: c.fill, borderColor: c.lines.map((l) => l || 'transparent').join(' ') }}>
                    <Paras of={c.paras} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

const Paras = ({ of }: { of: Para[] }) => (
  <>
    {of.map((p, i) => (
      <p key={i} style={{ textAlign: p.align as any, paddingLeft: `${p.left}px`, textIndent: `${p.hang}px`, marginTop: i ? `${p.before}px` : 0, lineHeight: 1.2 * p.line, fontSize: `${p.runs[0].size}px` }}>
        {p.bullet && <span class="of-bullet" style={{ minWidth: `${Math.max(0, -p.hang)}px`, color: p.runs[0].color }}>{p.bullet}</span>}
        {p.runs.map((r, k) => (
          <span key={k} style={{ fontSize: `${r.size}px`, color: r.color, fontWeight: r.bold ? 700 : undefined, fontStyle: r.italic ? 'italic' : undefined, textDecoration: r.under ? 'underline' : undefined }}>
            {r.text}
          </span>
        ))}
        {!p.runs.some((r) => r.text) && <br />}
      </p>
    ))}
  </>
);
