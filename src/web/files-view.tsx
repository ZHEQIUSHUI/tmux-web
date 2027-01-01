import { useEffect, useMemo, useState } from 'preact/hooks';
import { api } from './api';
import { ago, copyText, store } from './lib';
import { decodeText, looksBinary, viewOf } from './doc-kind';
import { renderMarkdown } from './markdown';
import { formatDiffNotesPrompt, parseDiffLines, readDiffNotes, writeDiffNotes, type DiffLine, type DiffNote } from './diff-notes';
import { PinchZoom } from './pinch';
import { docName } from './sizes';
import { downloadHref, RichFile } from './rich-file';
import { CopyBtn, Icon, Modal } from './ui';

// File browser: a session's working directory (files tab) or a whole host (global browser). Read
// files, see what changed in git, hand paths to the agent. Read-only on purpose: changes go
// through the agent.

/** What the browser looks at. */
export interface FilesTarget {
  /** route prefix: /_tw/api/sessions/<id> or /_tw/api/hosts/<id> */
  api: string;
  hostId?: number;
  /** what relative paths start from; a whole host's home is found out */
  cwd?: string;
  /** remembers where you were, per target */
  key: string;
  /** a whole host: starts in the home directory and may go to "/" */
  global: boolean;
  /** how a path is written into the agent's input box; absent = no "insert" */
  mention?: (p: string) => string;
  onInsert?: (text: string) => void;
  /** start a new session in this (absolute) directory */
  onNewHere?: (dir: string) => void;
  /** a picker: tapping a file (or "选择" on a folder) hands its path over instead of opening it */
  onPick?: (path: string, dir: boolean) => void;
}

interface Entry {
  name: string;
  type: 'd' | 'f' | 'o';
  link: boolean;
  size: number;
  mtime: number;
}
interface Listing {
  dir: string;
  entries: Entry[];
  truncated: boolean;
}
interface Change {
  path: string;
  status: string;
  from?: string;
  added?: number;
  removed?: number;
}
interface Changes {
  root: string;
  cwd: string;
  files: Change[];
}
/**
 * An open file, or one changed file's diff. Paths are relative to the base (working directory or
 * home) or absolute; a diff's repoPath is relative to the repository of `dir`.
 */
type Doc = { kind: 'file'; path: string } | { kind: 'diff'; path: string; repoPath: string; dir: string; status: string };

/** Where you were in each browser, kept while the page is open. */
const places = new Map<string, { mode: 'files' | 'changes'; dir: string; doc: Doc | null; root: string }>();

const MARKDOWN = /\.(md|markdown|mdx)$/i;
const CHUNK = 64 * 1024;

export function size(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}
/** Parent directory; keeps "/" for absolute paths. */
const parent = (p: string) => {
  const up = p.split('/').slice(0, -1).join('/');
  return !up && p.startsWith('/') ? '/' : up;
};
const below = (dir: string, name: string) => (!dir ? name : dir.endsWith('/') ? dir + name : `${dir}/${name}`);
const baseName = (p: string) => p.split('/').pop() || p;
const q = (p: string) => encodeURIComponent(p);

export function FilesView({ target }: { target: FilesTarget }) {
  const saved = places.get(target.key);
  const [mode, setMode] = useState<'files' | 'changes'>(saved?.mode ?? 'files');
  const [dir, setDir] = useState(saved?.dir ?? '');
  const [doc, setDoc] = useState<Doc | null>(saved?.doc ?? null);
  const [root, setRoot] = useState(saved?.root ?? ''); // absolute base directory, for full paths
  const [actions, setActions] = useState<{ path: string; dir: boolean } | null>(null);
  const [toast, setToast] = useState('');
  const canAnnotate = !target.global && !!target.onInsert;
  const [notes, setNotes] = useState<DiffNote[]>(() => (canAnnotate ? readDiffNotes(target.key) : []));
  useEffect(() => {
    setNotes(canAnnotate ? readDiffNotes(target.key) : []);
  }, [target.key, canAnnotate]);
  const updateNotes = (fn: (cur: DiffNote[]) => DiffNote[]) => {
    setNotes((cur) => {
      const next = fn(cur);
      if (canAnnotate) writeDiffNotes(target.key, next);
      return next;
    });
  };
  const unresolvedCount = notes.filter((n) => !n.resolved).length;
  const sendNotes = () => {
    const prompt = formatDiffNotesPrompt(notes);
    if (!prompt || !target.onInsert) return;
    target.onInsert(prompt);
  };
  useEffect(() => void places.set(target.key, { mode, dir, doc, root }), [target.key, mode, dir, doc, root]);
  const sizeName = doc && docName(target.hostId, target.cwd || root, doc.path, doc.kind === 'diff' ? 'diff' : 'doc');
  const top = () => document.querySelector('.fv-body')?.scrollTo(0, 0);

  const flash = (t: string) => {
    setToast(t);
    setTimeout(() => setToast((x) => (x === t ? '' : x)), 1600);
  };
  const full = (p: string) => (p.startsWith('/') ? p : !root ? p || '.' : p ? `${root}/${p}` : root);
  const act = {
    copy: async (text: string) => flash((await copyText(text)) ? '已复制' : '复制失败，请长按手动复制'),
    download: (p: string) => {
      const a = document.createElement('a');
      a.href = downloadHref(target.api, p);
      a.download = baseName(p);
      a.click();
    },
  };
  const openDir = (p: string) => (setDir(p), setDoc(null), top());
  const openDoc = (d: Doc) => (setDoc(d), top());
  const a = actions;

  return (
    <div class="files">
      <div class="fv-bar" hidden={!!target.onPick}>
        <div class="tabs fv-mode">
          <button class={mode === 'files' ? 'on' : ''} onClick={() => (setMode('files'), setDoc(null))}>
            文件
          </button>
          <button class={mode === 'changes' ? 'on' : ''} onClick={() => (setMode('changes'), setDoc(null))}>
            改动{unresolvedCount > 0 ? ` (${unresolvedCount})` : ''}
          </button>
        </div>
        {canAnnotate && unresolvedCount > 0 && (
          <div class="fv-notes-bar">
            <span class="dim small">已批注 {unresolvedCount} 条</span>
            <button class="ghost small" onClick={() => updateNotes((ns) => ns.filter((n) => n.resolved))}>
              清空
            </button>
            <button class="primary small-btn" onClick={sendNotes}>
              发给对话
            </button>
          </div>
        )}
      </div>
      {doc?.kind === 'file' ? (
        <FileViewer api={target.api} path={doc.path} sizeName={sizeName} onBack={() => (setDoc(null), top())} onActions={() => setActions({ path: doc.path, dir: false })} />
      ) : doc?.kind === 'diff' ? (
        <DiffViewer
          api={target.api}
          view={doc}
          sizeName={sizeName}
          canAnnotate={canAnnotate}
          notes={notes.filter((n) => n.file === doc.path)}
          onAddNote={(n) => updateNotes((cur) => [...cur, n])}
          onEditNote={(id, comment) => updateNotes((cur) => cur.map((n) => (n.id === id ? { ...n, comment } : n)))}
          onToggleResolve={(id) => updateNotes((cur) => cur.map((n) => (n.id === id ? { ...n, resolved: !n.resolved } : n)))}
          onDeleteNote={(id) => updateNotes((cur) => cur.filter((n) => n.id !== id))}
          onBack={() => (setDoc(null), top())}
          onActions={() => setActions({ path: doc.path, dir: false })}
        />
      ) : (
        <>
          <PinchZoom name={sizeName} />
          <div class="fv-body">
            {mode === 'changes' ? (
              <ChangeList target={target} dir={dir} notes={notes} onOpen={openDoc} />
            ) : (
              <DirList
                target={target}
                path={dir}
                onRoot={setRoot}
                onDir={openDir}
                onFile={(p) => (target.onPick ? target.onPick(p, false) : openDoc({ kind: 'file', path: p }))}
                onActions={(path, d) => setActions({ path, dir: d })}
              />
            )}
          </div>
        </>
      )}
      {a && (
        <Modal title={full(a.path)} onClose={() => setActions(null)}>
          <div class="sheet-list">
            {target.mention && target.onInsert && (
              <button onClick={() => (setActions(null), target.onInsert!(target.mention!(a.path)))}>
                插入到输入框<span class="check dim fv-ell">{target.mention(a.path)}</span>
              </button>
            )}
            {!target.global && !a.path.startsWith('/') && <button onClick={() => (setActions(null), act.copy(a.path || '.'))}>复制相对路径</button>}
            <button onClick={() => (setActions(null), act.copy(full(a.path)))}>
              复制完整路径<span class="check dim fv-ell">{full(a.path)}</span>
            </button>
            {a.dir && target.onNewHere && <button onClick={() => (setActions(null), target.onNewHere!(full(a.path)))}>在这里新建会话</button>}
            {!a.dir && <button onClick={() => (setActions(null), act.download(a.path))}>下载</button>}
          </div>
        </Modal>
      )}
      {toast && <div class="fv-toast">{toast}</div>}
    </div>
  );
}

function useLoad<T>(url: string, deps: unknown[]): { data: T | null; loaded: boolean; error: string; reload: () => void } {
  const [state, setState] = useState<{ data: T | null; loaded: boolean; error: string }>({ data: null, loaded: false, error: '' });
  const [n, setN] = useState(0);
  useEffect(() => {
    let off = false;
    setState({ data: null, loaded: false, error: '' });
    api<T>('GET', url).then(
      (data) => !off && setState({ data, loaded: true, error: '' }),
      (e) => !off && setState({ data: null, loaded: true, error: e.message }),
    );
    return () => void (off = true);
  }, [...deps, n]);
  return { ...state, reload: () => setN((x) => x + 1) };
}

function DirList(props: { target: FilesTarget; path: string; onRoot: (r: string) => void; onDir: (p: string) => void; onFile: (p: string) => void; onActions: (path: string, dir: boolean) => void }) {
  const { target, path, onRoot, onActions } = props;
  const go = (p: string, dir: boolean) => (dir ? props.onDir(p) : props.onFile(p));
  // picking: files are picked by a tap, folders by their 选择 button (a tap opens them)
  const pickRow = (p: string, dir: boolean) => (target.onPick ? (dir ? () => target.onPick!(p, true) : null) : undefined);
  const [hidden, setHidden] = useState(store.get('tw:files:hidden') === '1');
  const [find, setFind] = useState('');
  const [found, setFound] = useState<{ path: string; dir: boolean }[] | null>(null);
  const { data, error, reload } = useLoad<Listing>(`${target.api}/files?path=${q(path)}`, [target.api, path]);
  const [rootDir, setRootDir] = useState('');
  useEffect(() => {
    if (!data || path.startsWith('/')) return;
    // the base directory: the listing of '' itself, or the listed dir minus the relative part
    const r = !path ? data.dir : data.dir.endsWith('/' + path) ? data.dir.slice(0, -path.length - 1) : '';
    if (r && r !== rootDir) (setRootDir(r), onRoot(r));
  }, [data]);
  // the base directory is needed for full paths even when the tab opens deeper or elsewhere
  useEffect(() => {
    if (rootDir || !path) return;
    api<Listing>('GET', `${target.api}/files?path=`).then((d) => (setRootDir(d.dir), onRoot(d.dir)), () => {});
  }, [target.api]);

  // file name search below the current directory, after a pause in typing
  useEffect(() => {
    if (!find.trim()) return setFound(null);
    const t = setTimeout(() => api<{ path: string; dir: boolean }[]>('GET', `${target.api}/files/search?dir=${q(path)}&q=${q(find.trim())}`).then(setFound, () => setFound([])), 400);
    return () => clearTimeout(t);
  }, [find, target.api, path]);

  const entries = useMemo(() => {
    const list = (data?.entries ?? []).filter((e) => hidden || !e.name.startsWith('.'));
    return list.sort((a, b) => ((a.type === 'd') !== (b.type === 'd') ? (a.type === 'd' ? -1 : 1) : a.name.localeCompare(b.name, 'zh')));
  }, [data, hidden]);
  const absolute = path.startsWith('/');
  const crumbs = (absolute ? path.slice(1) : path).split('/').filter(Boolean);
  const crumbPath = (i: number) => (absolute ? '/' : '') + crumbs.slice(0, i + 1).join('/');
  const rootName = absolute ? '/' : target.global ? '~' : baseName(rootDir) || '工作目录';

  return (
    <>
      <div class="fv-tools">
        <input class="fv-find" type="search" placeholder={path ? '在当前目录搜索文件名' : '搜索文件名'} value={find} onInput={(e) => setFind((e.target as HTMLInputElement).value)} />
        <label class="fv-hidden dim small">
          <input
            type="checkbox"
            checked={hidden}
            onChange={(e) => {
              const v = (e.target as HTMLInputElement).checked;
              setHidden(v);
              store.set('tw:files:hidden', v ? '1' : null);
            }}
          />
          显示隐藏文件
        </label>
      </div>
      {found ? (
        <div class="fv-list">
          {!found.length && <p class="dim small pad">没有找到</p>}
          {found.map((f) => (
            <Row key={f.path} name={f.path} dir={f.dir} onOpen={() => (setFind(''), go(f.path, f.dir))} onActions={() => onActions(f.path, f.dir)} onPick={pickRow(f.path, f.dir)} />
          ))}
        </div>
      ) : (
        <>
          <div class="fv-crumbs">
            {crumbs.length > 0 && (
              <button class="icon-btn fv-up" onClick={() => props.onDir(crumbs.length > 1 ? crumbPath(crumbs.length - 2) : absolute ? '/' : '')} aria-label="上一级" title="上一级">
                <Icon.back />
              </button>
            )}
            <button class="link" onClick={() => props.onDir(absolute ? '/' : '')}>
              {rootName}
            </button>
            {crumbs.map((c, i) => (
              <span key={i}>
                <span class="dim">{i || !absolute ? ' / ' : ''}</span>
                <button class="link" onClick={() => props.onDir(crumbPath(i))}>
                  {c}
                </button>
              </span>
            ))}
            <span class="fv-crumb-end">
              {target.global && (
                <>
                  <button class={`ghost small ${!absolute ? 'on' : ''}`} onClick={() => props.onDir('')} title="主目录">
                    ~
                  </button>
                  <button class={`ghost small ${absolute ? 'on' : ''}`} onClick={() => props.onDir('/')} title="根目录">
                    /
                  </button>
                </>
              )}
              {target.onPick ? (
                <button class="ghost small fv-pick-here" onClick={() => target.onPick!(path || '.', true)}>
                  选这个文件夹
                </button>
              ) : (
                <button class="icon-btn" onClick={() => onActions(path, true)} aria-label="这个目录的操作">
                  <Icon.more />
                </button>
              )}
            </span>
          </div>
          {error && (
            <p class="error pad">
              {error}{' '}
              <button class="link" onClick={reload}>
                重试
              </button>
            </p>
          )}
          {!data && !error && <p class="dim small pad">加载中…</p>}
          <div class="fv-list">
            {data && !entries.length && <p class="dim small pad">空目录</p>}
            {entries.map((e) => {
              const p = below(path, e.name);
              return (
                <Row
                  key={e.name}
                  name={e.name + (e.link ? ' →' : '')}
                  dir={e.type === 'd'}
                  meta={e.type === 'd' ? ago(e.mtime) : `${size(e.size)} · ${ago(e.mtime)}`}
                  onOpen={() => go(p, e.type === 'd')}
                  onActions={() => onActions(p, e.type === 'd')}
                  onPick={pickRow(p, e.type === 'd')}
                />
              );
            })}
            {data?.truncated && <p class="dim small pad">条目太多，只显示前 3000 个。可以用上面的搜索。</p>}
          </div>
        </>
      )}
    </>
  );
}

/** onPick: a function = a 选择 button, null = nothing (the row itself picks), undefined = the ⋯ menu */
function Row({ name, dir, meta, onOpen, onActions, onPick }: { name: string; dir: boolean; meta?: string; onOpen: () => void; onActions: () => void; onPick?: (() => void) | null }) {
  return (
    <div class="fv-row">
      <button class="fv-open" onClick={onOpen}>
        <span class={`fv-icon ${dir ? 'dir' : ''}`}>{dir ? <Icon.folder /> : <Icon.file />}</span>
        <span class="fv-name">{name}</span>
        {meta && <span class="fv-meta dim">{meta}</span>}
      </button>
      {onPick ? (
        <button class="ghost small fv-pick" onClick={onPick}>
          选择
        </button>
      ) : (
        onPick === undefined && (
          <button class="icon-btn fv-more" onClick={onActions} aria-label="操作">
            <Icon.more />
          </button>
        )
      )}
    </div>
  );
}

/** What is in a file. Its head stays where it is: beside what scrolls and what two fingers make smaller, not in it. */
export function FileViewer({
  api: base,
  path,
  sizeName,
  onBack,
  onActions,
  standalone = false,
}: {
  api: string;
  path: string;
  /** what the size of it is remembered under */
  sizeName?: string | null;
  onBack: () => void;
  onActions?: () => void;
  /** a page of its own: show download and a "back to the chat" hint */
  standalone?: boolean;
}) {
  // pictures, players, PDF, tables …: shown by RichFile, only text is read here
  const rich = viewOf(path) !== 'text';
  const isImage = viewOf(path) === 'image';
  const isMd = MARKDOWN.test(path);
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [from, setFrom] = useState(0); // offset of bytes[0]
  const [total, setTotal] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [source, setSource] = useState(false);
  const [wrap, setWrap] = useState(store.get('tw:files:wrap') !== '0');

  const load = async (offset: number, append: boolean) => {
    setLoading(true);
    setError('');
    try {
      const r = await fetch(`${base}/files/read?path=${q(path)}&offset=${offset}&length=${CHUNK}`, { credentials: 'same-origin', signal: AbortSignal.timeout(25_000) }).catch((e) => {
        throw new Error(e?.name === 'TimeoutError' ? '读取超时：这个文件读不出来（可能是特殊文件）' : e.message);
      });
      if (!r.ok) throw new Error((await r.json().catch(() => null))?.error || `HTTP ${r.status}`);
      const chunk = new Uint8Array(await r.arrayBuffer());
      setTotal(Number(r.headers.get('X-File-Size')) || 0);
      if (append && bytes) {
        const joined = new Uint8Array(bytes.length + chunk.length);
        joined.set(bytes);
        joined.set(chunk, bytes.length);
        setBytes(joined);
      } else {
        setBytes(chunk);
        setFrom(offset);
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    setBytes(null);
    setTotal(0);
    if (!rich) void load(0, false);
  }, [base, path]);

  const binary = useMemo(() => !!bytes && looksBinary(bytes), [bytes]);
  const end = from + (bytes?.length ?? 0);
  const text = useMemo(() => (bytes && !binary ? decodeText(bytes, end < total) : ''), [bytes, binary]);
  const html = useMemo(() => (isMd && !source && text && from === 0 ? renderMarkdown(text, { api: base, off: '0', base: parent(path) }) : ''), [text, isMd, source, from]);
  const img = `${base}/file-image?path=${q(path)}`;

  return (
    <>
      <div class="fv-file-head">
        <button class="icon-btn fv-back" onClick={onBack} aria-label={standalone ? '返回会话' : '返回列表'} title={standalone ? '返回会话' : '返回列表'}>
          <Icon.back />
        </button>
        <span class="fv-file-name">{baseName(path)}</span>
        {total > 0 && !isImage && <span class="dim small">{size(total)}</span>}
        {isImage && (
          <a class="btn small" href={img} target="_blank" rel="noopener noreferrer" title="显示的是压缩过的版本">
            打开原图{total ? `（${size(total)}）` : ''}
          </a>
        )}
        {isMd && from === 0 && (
          <button class="ghost small" onClick={() => setSource((v) => !v)}>
            {source ? '预览' : '源码'}
          </button>
        )}
        {text && <CopyBtn class="ghost small" label="复制内容" text={text} title={end < total ? '复制已加载的部分' : '复制全部内容'} />}
        {!rich && !isMd && !binary && (
          <button
            class="ghost small"
            onClick={() => {
              setWrap(!wrap);
              store.set('tw:files:wrap', wrap ? '0' : null);
            }}
          >
            {wrap ? '不换行' : '自动换行'}
          </button>
        )}
        {standalone && (
          <a class="icon-btn" href={downloadHref(base, path)} download={baseName(path)} aria-label="下载" title="下载">
            <Icon.download />
          </a>
        )}
        {onActions && (
          <button class="icon-btn" onClick={onActions} aria-label="操作">
            <Icon.more />
          </button>
        )}
      </div>
      <PinchZoom name={sizeName} />
      <div class="fv-body">
        <div class="fv-file">
          {error && <p class="error pad">{error}</p>}
          {rich ? (
            <RichFile api={base} path={path} size={sizeName} text={(t) => <pre class={`fv-text ${wrap ? 'wrap' : ''}`}>{t}</pre>} onView={(_, n) => setTotal(n)} />
          ) : !bytes ? (
            !error && <p class="dim small pad">加载中…</p>
          ) : binary ? (
            <div class="pad fv-binary">
              <p class="dim">二进制文件，不能直接显示。</p>
              <a class="btn" href={downloadHref(base, path)} download={baseName(path)}>
                下载（{size(total)}）
              </a>
            </div>
          ) : (
            <>
              {from > 0 && (
                <p class="dim small pad">
                  从第 {size(from)} 处开始显示（文件末尾部分）。
                  <button class="link" onClick={() => load(0, false)}>
                    从头看
                  </button>
                </p>
              )}
              {html ? <div class="md fv-md" dangerouslySetInnerHTML={{ __html: html }} /> : <pre class={`fv-text ${wrap ? 'wrap' : ''}`}>{text}</pre>}
              {end < total && (
                <div class="fv-more-bar">
                  <button class="ghost small" disabled={loading} onClick={() => load(end, true)}>
                    {loading ? '加载中…' : `继续加载（还有 ${size(total - end)}）`}
                  </button>
                  {from === 0 && total > CHUNK * 2 && (
                    <button class="ghost small" disabled={loading} onClick={() => load(Math.max(0, total - CHUNK), false)}>
                      看末尾
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}

/** One attached file, opened in a tab of its own (#/file/<session>?path=...). */
export function FilePreviewPage({ sid, path, hostId, cwd, onBack }: { sid: number; path: string; hostId?: number; cwd?: string; onBack: () => void }) {
  const sizeName = docName(hostId, cwd, path);
  return (
    <section class="pane preview-page">
      <div class="files">
        <FileViewer api={`/_tw/api/sessions/${sid}`} path={path} sizeName={sizeName} onBack={onBack} standalone />
      </div>
    </section>
  );
}

const STATUS_NAME: Record<string, string> = { M: '修改', A: '新增', D: '删除', R: '重命名', C: '复制', '?': '新文件', U: '冲突' };
const statusOf = (s: string) => (s === '??' ? '?' : s.trim()[0] || 'M');

function ChangeList({ target, dir, notes, onOpen }: { target: FilesTarget; dir: string; notes: DiffNote[]; onOpen: (d: Doc) => void }) {
  // a session: the working directory's repository; the global browser: the current directory's
  const at = target.global ? dir : '';
  const { data, loaded, error, reload } = useLoad<Changes | null>(`${target.api}/files/changes?dir=${q(at)}`, [target.api, at]);
  const none = loaded && !error && !data; // not a git repository
  // git paths are relative to the repository root; sessions use paths below their working directory
  const rel = (p: string) => {
    if (!data) return p;
    const abs = `${data.root}/${p}`;
    return !target.global && abs.startsWith(data.cwd + '/') ? abs.slice(data.cwd.length + 1) : abs;
  };
  return (
    <div class="fv-list">
      <div class="fv-crumbs">
        <span class="dim small">{data ? `${data.root.split('/').pop()}：${data.files.length} 个文件有改动（相对上次提交）` : ''}</span>
        <span class="fv-crumb-end">
          <button class="ghost small" onClick={reload}>
            刷新
          </button>
        </span>
      </div>
      {error && <p class="error pad">{error}</p>}
      {!loaded && <p class="dim small pad">加载中…</p>}
      {none && <p class="dim pad">{target.global ? '当前目录不在 git 仓库里。先在「文件」里进入一个仓库目录。' : '工作目录不在 git 仓库里，没有改动记录。'}</p>}
      {data && !data.files.length && <p class="dim pad">没有未提交的改动。</p>}
      {data?.files.map((f) => {
        const st = statusOf(f.status);
        const p = rel(f.path);
        const noteCount = notes.filter((n) => !n.resolved && n.file === p).length;
        return (
          <div class="fv-row" key={f.path}>
            <button class="fv-open" onClick={() => onOpen({ kind: 'diff', path: p, repoPath: f.path, dir: at, status: f.status })}>
              <span class={`fv-st st-${st === '?' ? 'n' : st}`} title={STATUS_NAME[st]}>
                {st === '?' ? 'N' : st}
              </span>
              <span class="fv-name">
                {target.global ? f.path : p}
                {f.from && <span class="dim small"> ← {f.from}</span>}
              </span>
              <span class="fv-meta">
                {noteCount > 0 && <span class="tag dn-badge">批注 {noteCount}</span>}
                {f.added != null && <span class="add">+{f.added}</span>} {f.removed != null && <span class="del">−{f.removed}</span>}
              </span>
            </button>
          </div>
        );
      })}
    </div>
  );
}

function lineAnchor(l: DiffLine): { line: number; side: 'new' | 'old' } | null {
  if (l.kind === 'hunk' || l.kind === 'meta') return null;
  if (l.newLine !== undefined) return { line: l.newLine, side: 'new' };
  if (l.oldLine !== undefined) return { line: l.oldLine, side: 'old' };
  return null;
}

function DiffViewer({
  api: base,
  view,
  sizeName,
  canAnnotate,
  notes,
  onAddNote,
  onEditNote,
  onToggleResolve,
  onDeleteNote,
  onBack,
  onActions,
}: {
  api: string;
  view: Extract<Doc, { kind: 'diff' }>;
  sizeName?: string | null;
  canAnnotate: boolean;
  notes: DiffNote[];
  onAddNote: (n: DiffNote) => void;
  onEditNote: (id: string, comment: string) => void;
  onToggleResolve: (id: string) => void;
  onDeleteNote: (id: string) => void;
  onBack: () => void;
  onActions: () => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState('');
  // active draft comment anchored to diff line indices [fromIdx .. toIdx]
  const [draft, setDraft] = useState<{ fromIdx: number; toIdx: number; comment: string } | null>(null);
  const [editing, setEditing] = useState<{ id: string; comment: string } | null>(null);
  useEffect(() => {
    setText(null);
    setDraft(null);
    setEditing(null);
    fetch(`${base}/files/diff?dir=${q(view.dir)}&path=${q(view.repoPath)}`, { credentials: 'same-origin' })
      .then(async (r) => (r.ok ? setText(await r.text()) : setError((await r.json().catch(() => null))?.error || `HTTP ${r.status}`)))
      .catch((e) => setError(e.message));
  }, [base, view.repoPath, view.dir]);
  const lines = useMemo(() => parseDiffLines(text ?? ''), [text]);

  const pickLine = (l: DiffLine, shiftKey: boolean) => {
    if (!canAnnotate || !lineAnchor(l)) return;
    if (shiftKey && draft) {
      const lo = Math.min(draft.fromIdx, l.idx);
      const hi = Math.max(draft.fromIdx, l.idx);
      // keep range inside one hunk
      const spansHunk = lines.slice(lo, hi + 1).some((x) => x.kind === 'hunk');
      if (!spansHunk) {
        setDraft({ ...draft, fromIdx: lo, toIdx: hi });
        return;
      }
    }
    setDraft({ fromIdx: l.idx, toIdx: l.idx, comment: '' });
  };

  const stepRange = (delta: number) => {
    if (!draft) return;
    const next = draft.toIdx + delta;
    if (next < draft.fromIdx || next >= lines.length) return;
    if (delta > 0 && !lineAnchor(lines[next])) return;
    setDraft({ ...draft, toIdx: next });
  };

  const saveDraft = () => {
    if (!draft || !draft.comment.trim()) return;
    const slice = lines.slice(draft.fromIdx, draft.toIdx + 1).filter((l) => lineAnchor(l));
    if (!slice.length) return;
    const first = lineAnchor(slice[0])!;
    const last = lineAnchor(slice[slice.length - 1])!;
    const sameSide = slice.every((x) => lineAnchor(x)!.side === first.side);
    const side: 'new' | 'old' = sameSide ? first.side : 'new';
    const nums = slice
      .map((x) => (side === 'new' ? x.newLine : x.oldLine))
      .filter((n): n is number => typeof n === 'number');
    const startLine = nums.length ? Math.min(...nums) : first.line;
    const endLine = nums.length ? Math.max(...nums) : last.line;
    onAddNote({
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      file: view.path,
      startLine,
      endLine,
      side,
      snippet: slice.map((x) => x.text).join('\n'),
      comment: draft.comment.trim(),
      at: Date.now(),
    });
    setDraft(null);
  };

  const notesByIdx = useMemo(() => {
    const map = new Map<number, DiffNote[]>();
    const orphan: DiffNote[] = [];
    for (const n of notes) {
      const hit = lines.find((l) => (n.side === 'new' ? l.newLine === n.endLine : l.oldLine === n.endLine));
      if (hit) {
        const arr = map.get(hit.idx) ?? [];
        arr.push(n);
        map.set(hit.idx, arr);
      } else {
        orphan.push(n);
      }
    }
    return { map, orphan };
  }, [lines, notes]);

  const draftRangeLabel = useMemo(() => {
    if (!draft) return '';
    const slice = lines.slice(draft.fromIdx, draft.toIdx + 1);
    const a = lineAnchor(slice[0]);
    const b = lineAnchor(slice[slice.length - 1]);
    if (!a || !b) return '';
    return a.line === b.line ? `L${a.line}` : `L${Math.min(a.line, b.line)}-${Math.max(a.line, b.line)}`;
  }, [draft, lines]);

  return (
    <>
      <div class="fv-file-head">
        <button class="icon-btn fv-back" onClick={onBack} aria-label="返回改动列表" title="返回改动列表">
          <Icon.back />
        </button>
        <span class="fv-file-name">{baseName(view.path)}</span>
        <span class="dim small">{STATUS_NAME[statusOf(view.status)]}</span>
        {text && <CopyBtn class="ghost small" label="复制" text={text} title="复制这份 diff" />}
        <button class="icon-btn" onClick={onActions} aria-label="操作">
          <Icon.more />
        </button>
      </div>
      <PinchZoom name={sizeName} />
      <div class="fv-body">
        <div class="fv-file">
          {canAnnotate && text && (
            <div class="dn-hint dim small">点任意代码行即可添加批注（Shift+点选多行），完成后点上方「发给对话」打包发给 Agent</div>
          )}
          {error && <p class="error pad">{error}</p>}
          {text === null && !error && <p class="dim small pad">加载中…</p>}
          {text !== null && !text.trim() && <p class="dim pad">没有可显示的文本差异（可能是二进制文件或目录）。</p>}
          {text && (
            <div class="fv-diff dn-diff">
              {lines.map((l) => {
                const anchor = lineAnchor(l);
                const selected = !!draft && l.idx >= draft.fromIdx && l.idx <= draft.toIdx;
                const lineNotes = notesByIdx.map.get(l.idx);
                return (
                  <div key={l.idx} class="dn-row-wrap">
                    <div
                      class={`dn-line ${l.kind}${selected ? ' sel' : ''}${canAnnotate && anchor ? ' pickable' : ''}`}
                      onClick={(e) => pickLine(l, e.shiftKey)}
                    >
                      <span class="dn-num">{l.oldLine ?? ''}</span>
                      <span class="dn-num">{l.newLine ?? ''}</span>
                      {canAnnotate && <span class="dn-plus">{anchor ? '+' : ''}</span>}
                      <span class="dn-code">{l.text || ' '}</span>
                    </div>
                    {draft && draft.toIdx === l.idx && (
                      <div class="dn-editor" onClick={(e) => e.stopPropagation()}>
                        <div class="dn-editor-head">
                          <span class="mono small">
                            {baseName(view.path)}:{draftRangeLabel}
                          </span>
                          <span class="dn-range-btns">
                            <button type="button" class="ghost small" onClick={() => stepRange(-1)} disabled={draft.toIdx <= draft.fromIdx} title="减少一行">
                              -1行
                            </button>
                            <button type="button" class="ghost small" onClick={() => stepRange(1)} disabled={draft.toIdx + 1 >= lines.length || !lineAnchor(lines[draft.toIdx + 1])} title="多选下一行">
                              +1行
                            </button>
                          </span>
                        </div>
                        <textarea
                          rows={2}
                          value={draft.comment}
                          placeholder="写下你的修改意见（Ctrl/Cmd+Enter 保存）…"
                          autoFocus
                          onInput={(e) => setDraft({ ...draft, comment: (e.target as HTMLTextAreaElement).value })}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') setDraft(null);
                            else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                              e.preventDefault();
                              saveDraft();
                            }
                          }}
                        />
                        <div class="dn-actions">
                          <button type="button" class="ghost small" onClick={() => setDraft(null)}>
                            取消
                          </button>
                          <button type="button" class="primary small-btn" disabled={!draft.comment.trim()} onClick={saveDraft}>
                            保存批注
                          </button>
                        </div>
                      </div>
                    )}
                    {lineNotes?.map((n) => (
                      <div key={n.id} class={`dn-card${n.resolved ? ' resolved' : ''}`} onClick={(e) => e.stopPropagation()}>
                        <div class="dn-card-head">
                          <span class="mono small">
                            L{n.startLine === n.endLine ? n.startLine : `${n.startLine}-${n.endLine}`}
                            {n.side === 'old' ? '（删除行）' : ''}
                          </span>
                          <span class="dn-card-ops">
                            <button type="button" class="link" onClick={() => onToggleResolve(n.id)}>
                              {n.resolved ? '重开' : '已解决'}
                            </button>
                            <button type="button" class="link" onClick={() => setEditing({ id: n.id, comment: n.comment })}>
                              编辑
                            </button>
                            <button type="button" class="link" onClick={() => onDeleteNote(n.id)}>
                              删除
                            </button>
                          </span>
                        </div>
                        {editing?.id === n.id ? (
                          <div class="dn-edit-inline">
                            <textarea
                              rows={2}
                              value={editing.comment}
                              onInput={(e) => setEditing({ ...editing, comment: (e.target as HTMLTextAreaElement).value })}
                            />
                            <div class="dn-actions">
                              <button type="button" class="ghost small" onClick={() => setEditing(null)}>
                                取消
                              </button>
                              <button
                                type="button"
                                class="primary small-btn"
                                disabled={!editing.comment.trim()}
                                onClick={() => {
                                  onEditNote(n.id, editing.comment.trim());
                                  setEditing(null);
                                }}
                              >
                                保存
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div class="dn-card-body">{n.comment}</div>
                        )}
                      </div>
                    ))}
                  </div>
                );
              })}
              {notesByIdx.orphan.length > 0 && (
                <div class="dn-orphans">
                  <div class="dim small">已记录的其他批注（行号已变动）：</div>
                  {notesByIdx.orphan.map((n) => (
                    <div key={n.id} class={`dn-card${n.resolved ? ' resolved' : ''}`}>
                      <div class="dn-card-head">
                        <span class="mono small">L{n.startLine === n.endLine ? n.startLine : `${n.startLine}-${n.endLine}`}</span>
                        <span class="dn-card-ops">
                          <button type="button" class="link" onClick={() => onToggleResolve(n.id)}>
                            {n.resolved ? '重开' : '已解决'}
                          </button>
                          <button type="button" class="link" onClick={() => onDeleteNote(n.id)}>
                            删除
                          </button>
                        </span>
                      </div>
                      <div class="dn-card-body">{n.comment}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
