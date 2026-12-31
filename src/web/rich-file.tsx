import { useEffect, useMemo, useState } from 'preact/hooks';
import { extensionOf } from './attachment';
import { decodeText, MAX_COLS, parseTable, pickView, quietHtml, viewOf, type DocView } from './doc-kind';
import { shown, textWidth } from './markdown';

// One file of any kind, for the files view and a project's documents: pictures, players, PDF,
// tables, web pages; text is left to whoever shows it. `api` + /files/… is where it is read from.

const PART = 512 * 1024;
const HTML_MAX = 4 * PART;
const q = (p: string) => encodeURIComponent(p);
const nameOf = (p: string) => p.split('/').pop() || p;

export const downloadHref = (api: string, path: string) => `${api}/files/download/${q(nameOf(path))}?path=${q(path)}`;

export async function readBytes(api: string, path: string, offset: number, length: number): Promise<{ bytes: Uint8Array; total: number }> {
  const r = await fetch(`${api}/files/read?path=${q(path)}&offset=${offset}&length=${length}`, { credentials: 'same-origin', signal: AbortSignal.timeout(25_000) }).catch((e) => {
    throw new Error(e?.name === 'TimeoutError' ? '读取超时，请重试' : '网络不通，没有读到');
  });
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error || `HTTP ${r.status}`);
  return { bytes: new Uint8Array(await r.arrayBuffer()), total: Number(r.headers.get('X-File-Size')) || 0 };
}

/** as wide as its words, up to a limit: squeezed, a date breaks in two */
const cell = (s: string) => ({ minWidth: `${Math.min(18, textWidth(s.slice(0, 400).split('\n')))}em` });

const OLD_OFFICE: Record<string, string> = { doc: 'docx', xls: 'xlsx', ppt: 'pptx' };

export function RichFile({
  api,
  path,
  rev = 0,
  size,
  text,
  onView,
}: {
  api: string;
  path: string;
  /** changes when the file did */
  rev?: number;
  /** what the size of its pages is remembered under */
  size?: string | null;
  /** shows text (Markdown, code …) */
  text: (text: string, cut: boolean) => any;
  onView?: (v: DocView | null, total: number) => void;
}) {
  const [got, setGot] = useState<{ bytes: Uint8Array; total: number } | null>(null);
  const [err, setErr] = useState('');
  const [again, setAgain] = useState(0);
  const [source, setSource] = useState(false);
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    let gone = false;
    setGot(null);
    setErr('');
    setBroken(false);
    onView?.(null, 0);
    const want = viewOf(path);
    void (async () => {
      const max = want === 'html' ? HTML_MAX : want === 'text' || want === 'table' ? PART : 4096;
      let r = await readBytes(api, path, 0, Math.min(max, PART));
      while (r.bytes.length < Math.min(max, r.total) && !gone) {
        const next = await readBytes(api, path, r.bytes.length, PART);
        if (!next.bytes.length) break;
        const all = new Uint8Array(r.bytes.length + next.bytes.length);
        all.set(r.bytes);
        all.set(next.bytes, r.bytes.length);
        r = { bytes: all, total: next.total };
      }
      // it turned out to be text: all of that then
      if (max < PART && r.bytes.length < r.total && pickView(path, r.bytes).view === 'text') r = await readBytes(api, path, 0, PART);
      if (gone) return;
      setGot(r);
      onView?.(pickView(path, r.bytes).view, r.total);
    })().catch((e) => !gone && setErr(e.message));
    return () => void (gone = true);
  }, [api, path, rev, again]);

  const pick = useMemo(() => got && pickView(path, got.bytes), [got]);
  const cut = !!got && got.bytes.length < got.total;
  const words = useMemo(() => (got && pick && ['text', 'table', 'html'].includes(pick.view) ? decodeText(got.bytes, cut) : ''), [got]);
  const table = useMemo(() => (pick?.view === 'table' ? parseTable(words, extensionOf(path) === 'tsv') : null), [words]);

  if (err)
    return (
      <p class="error rf-msg">
        {err}{' '}
        <button type="button" class="link" onClick={() => setAgain((n) => n + 1)}>
          重试
        </button>
      </p>
    );
  if (!got || !pick) return <p class="dim rf-msg">读取中…</p>;

  const url = (kind: string) => `${api}/${kind}?path=${q(path)}${rev ? `&v=${rev}` : ''}`;
  const note = pick.note && <p class="dim small rf-note">{pick.note}</p>;
  const other = (why: string, more = '') => (
    <div class="rf-none">
      <p>{why}</p>
      {more && <p class="dim small">{more}</p>}
      <a class="btn" href={downloadHref(api, path)} download={nameOf(path)}>
        下载
      </a>
    </div>
  );
  // seen as it is meant to look, or as it is written
  const either = (body: any, words: string, hint = '') => (
    <div class={`rf-either${source ? '' : ` rf-${pick.view}`}`}>
      <div class="rf-bar">
        <span class="tabs">
          <button type="button" class={source ? '' : 'on'} onClick={() => setSource(false)}>
            {pick.view === 'html' ? '预览' : '表格'}
          </button>
          <button type="button" class={source ? 'on' : ''} onClick={() => setSource(true)}>
            {pick.view === 'html' ? '源码' : '原文'}
          </button>
        </span>
        {hint && !source && <span class="dim small">{hint}</span>}
      </div>
      {source ? <pre class="doc-plain">{words}</pre> : body}
    </div>
  );

  switch (pick.view) {
    case 'image':
      if (broken) return other('这张图片显示不出来，可能已损坏或太大。', '可以下载后再打开。');
      return (
        <a class="md-img rf-image" href={url('file-image')} target="_blank" rel="noopener noreferrer" title="点开看原图，可放大">
          <img src={shown(url('file-image'), 2048)} alt={nameOf(path)} onError={() => setBroken(true)} />
        </a>
      );
    case 'audio':
    case 'video':
      if (broken) return other('这个浏览器播放不了这个文件。', '可能是编码不支持，或者文件已损坏。下载后用播放器打开试试。');
      return (
        <div class={`md-media rf-media ${pick.view}`}>
          {pick.view === 'audio' ? <audio controls preload="metadata" src={url('file-media')} onError={() => setBroken(true)} /> : <video controls playsInline preload="metadata" src={url('file-media')} onError={() => setBroken(true)} />}
        </div>
      );
    case 'pdf':
      return <Pdf api={api} path={path} rev={rev} size={size} total={got.total} other={other} />;
    case 'docx':
    case 'xlsx':
    case 'pptx':
      return <Office api={api} path={path} rev={rev} size={size} total={got.total} kind={pick.view} cell={cell} other={other} />;
    case 'table': {
      const [head, ...rows] = table!.rows;
      const limits = [table!.more || cut ? `前 ${rows.length} 行` : '', table!.wide ? `前 ${MAX_COLS} 列` : ''].filter(Boolean).join('、');
      return either(
        !head ? (
          <p class="dim">表格是空的。</p>
        ) : (
          <div class="md rf-sheet">
            <table>
              <thead>
                <tr>
                  {head.map((c, i) => (
                    <th key={i} style={cell(c)}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    {head.length > r.length ? [...r, ...Array(head.length - r.length).fill('')].map((c, k) => <td key={k} style={cell(c)}>{c}</td>) : r.map((c, k) => <td key={k} style={cell(c)}>{c}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ),
        words,
        limits ? `表格很大，只显示${limits}，下载可看全部` : `${rows.length} 行`,
      );
    }
    case 'html':
      return either(<iframe class="rf-frame" sandbox="" srcdoc={quietHtml(words)} title={nameOf(path)} />, words, `脚本和外部图片不会加载${cut ? '；文件很大，只显示了前面一部分' : ''}`);
    case 'text':
      return (
        <>
          {note}
          {text(words, cut)}
        </>
      );
    default: {
      const newer = OLD_OFFICE[extensionOf(path)];
      return other(pick.note || '这种格式不能在这里看。', newer ? `这是老格式，在 Office 里另存为 .${newer} 后再放上来。` : '下载后用对应的软件打开。');
    }
  }
}

type Props = { api: string; path: string; rev: number; size?: string | null; total: number; other: (why: string, more?: string) => any };
/** A viewer that is big: fetched the first time such a file is opened. */
function later<P extends Props>(load: () => Promise<(p: P) => any>) {
  let viewer: Promise<(p: P) => any> | null = null;
  return (props: P) => {
    const [View, setView] = useState<((p: P) => any) | null>(null);
    const [err, setErr] = useState(false);
    useEffect(() => {
      let gone = false;
      viewer ??= load();
      viewer.then(
        (v) => !gone && setView(() => v),
        () => {
          viewer = null;
          if (!gone) setErr(true);
        },
      );
      return () => void (gone = true);
    }, []);
    if (err) return props.other('阅读器没有加载成功，刷新页面再试。');
    return View ? <View {...props} /> : <p class="dim rf-msg">读取中…</p>;
  };
}
const Pdf = later<Props>(async () => (await import('./pdf-view')).PdfView);
const Office = later<Props & { kind: 'docx' | 'xlsx' | 'pptx'; cell: typeof cell }>(async () => (await import('./office-view')).OfficeView);
