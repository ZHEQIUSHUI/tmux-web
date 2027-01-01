import { useEffect, useRef, useState } from 'preact/hooks';
import { api, type ProjectDetail, type ProjectDoc } from './api';
import { classifyPath } from './attachment';
import { FileKindIcon } from './attachments';
import { Markdown } from './chat-message';
import { ago, coarsePointer } from './lib';
import { BoardCard } from './project-board';
import { type DocView } from './doc-kind';
import { PinchZoom } from './pinch';
import { docName } from './sizes';
import { downloadHref, RichFile } from './rich-file';
import { isUnsure, newClientMsgId } from './send-queue';
import { CopyBtn, Icon, Modal } from './ui';
import { mb, onFileDrop, sendFile, UPLOAD_MAX } from './upload';

/** as last seen: there at once when the project is opened again */
const seen = new Map<number, ProjectDoc[]>();
const FEW = 6;
const EVERY = 15_000;
const docsApi = (project: number) => `/_tw/api/projects/${project}/docs`;
const fileName = (d: ProjectDoc) => d.path.slice(d.path.lastIndexOf('/') + 1);

// ---------- uploads: one after the other, going on when the board is left ----------

interface Up {
  key: number;
  file: File;
  name: string;
  sent: number;
  /** same: the name is taken, the person says what to do */
  state: 'wait' | 'send' | 'same' | 'fail';
  error?: string;
  /** trying again can't help (too big, a folder) */
  final?: boolean;
  same?: 'replace' | 'keep';
}
const ups = new Map<number, Up[]>();
const running = new Map<number, { key: number; abort: () => void }>();
const boards = new Map<number, Set<() => void>>();
const tellBoards = (project: number) => boards.get(project)?.forEach((f) => f());
const setUps = (project: number, f: (l: Up[]) => Up[]) => (ups.set(project, f(ups.get(project) ?? [])), tellBoards(project));
const patchUp = (project: number, key: number, p: Partial<Up>) => setUps(project, (l) => l.map((u) => (u.key === key ? { ...u, ...p } : u)));

async function runUploads(project: number) {
  if (running.has(project)) return;
  const u = (ups.get(project) ?? []).find((x) => x.state === 'wait');
  if (!u) return;
  const run = { key: u.key, abort: () => {} };
  running.set(project, run);
  patchUp(project, u.key, { state: 'send', sent: 0, error: undefined });
  try {
    // asked first, so that a big file isn't sent for nothing
    if (!u.same && (await api<{ exists: boolean }>('GET', `${docsApi(project)}/upload?name=${encodeURIComponent(u.name)}`)).exists) patchUp(project, u.key, { state: 'same' });
    else if (ups.get(project)?.some((x) => x.key === u.key)) {
      const { done, abort } = sendFile<{ docs: ProjectDoc[] }>(`${docsApi(project)}/upload${u.same ? `?same=${u.same}` : ''}`, u.file, u.name, (sent) => patchUp(project, u.key, { sent }));
      const { docs } = await Promise.race([done, new Promise<never>((_, no) => (run.abort = () => (abort(), no(new Error('已取消')))))]);
      seen.set(project, docs);
      setUps(project, (l) => l.filter((x) => x.key !== u.key));
    }
  } catch (e: any) {
    if (e?.status === 409) patchUp(project, u.key, { state: 'same' });
    else patchUp(project, u.key, { state: 'fail', error: e?.message || '上传失败' });
  } finally {
    running.delete(project);
    void runUploads(project);
  }
}
let upKey = 0;
function addUploads(project: number, files: File[], folders: string[] = []) {
  const bad = (name: string, error: string): Up => ({ key: ++upKey, file: new File([], name), name, sent: 0, state: 'fail', error, final: true });
  setUps(project, (l) => [
    ...l,
    ...folders.map((n) => bad(n, '文件夹不能上传，请选里面的文件')),
    ...files.map((file): Up => (file.size > UPLOAD_MAX ? bad(file.name, `文件太大（${mb(file.size)}，上限 25MB）`) : !file.size ? bad(file.name, '空文件') : { key: ++upKey, file, name: file.name, sent: 0, state: 'wait' })),
  ]);
  void runUploads(project);
}
const dropUp = (project: number, key: number) => {
  setUps(project, (l) => l.filter((u) => u.key !== key));
  if (running.get(project)?.key === key) running.get(project)!.abort();
};

function Uploads({ project }: { project: number }) {
  const list = ups.get(project) ?? [];
  if (!list.length) return null;
  const again = (u: Up, same?: Up['same']) => (patchUp(project, u.key, { state: 'wait', same: same ?? u.same }), void runUploads(project));
  return (
    <div class="doc-ups" aria-live="polite">
      {list.map((u) => {
        const pct = u.file.size ? Math.min(100, Math.round((u.sent / u.file.size) * 100)) : 0;
        return (
          <div key={u.key} class={`doc-up ${u.state}`}>
            <span class="doc-up-name">{u.name}</span>
            <span class="doc-up-say">{u.state === 'wait' ? '等待上传' : u.state === 'send' ? (pct >= 100 ? '保存中…' : `${pct}%`) : u.state === 'same' ? '已有同名文件' : u.error}</span>
            <span class="doc-up-ops">
              {u.state === 'same' && (
                <>
                  <button type="button" class="link small" onClick={() => again(u, 'replace')}>
                    替换
                  </button>
                  <button type="button" class="link small" onClick={() => again(u, 'keep')}>
                    两个都留
                  </button>
                </>
              )}
              {u.state === 'fail' && !u.final && (
                <button type="button" class="link small" onClick={() => again(u)}>
                  重试
                </button>
              )}
              <button type="button" class="link small dim" onClick={() => dropUp(project, u.key)}>
                {u.state === 'fail' ? '知道了' : '取消'}
              </button>
            </span>
            {u.state === 'send' && <span class="doc-up-bar" style={{ width: `${pct}%` }} />}
          </div>
        );
      })}
    </div>
  );
}

export function DocBoard({ detail, back, ops }: { detail: ProjectDetail; back?: { current: (() => void) | null }; ops?: any }) {
  const id = detail.id;
  const [docs, setDocs] = useState<ProjectDoc[] | null>(() => seen.get(id) ?? null);
  const [err, setErr] = useState('');
  const [all, setAll] = useState(false);
  const [reading, setReading] = useState<ProjectDoc | null>(null);
  const [form, setForm] = useState<{ path: string; title: string; note: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [formErr, setFormErr] = useState('');
  const asked = useRef(0);
  const take = (l: ProjectDoc[]) => (seen.set(id, l), setDocs(l), setErr(''));
  const [, redraw] = useState(0);
  const picker = useRef<HTMLInputElement>(null);
  const inside = useRef<HTMLDivElement>(null);

  // uploads change the list and their own rows
  useEffect(() => {
    const on = () => {
      const l = seen.get(id);
      if (l) setDocs(l);
      redraw((n) => n + 1);
    };
    const set = boards.get(id) ?? new Set();
    boards.set(id, set.add(on));
    on();
    return () => void set.delete(on);
  }, [id]);
  useEffect(() => {
    const board = inside.current?.closest<HTMLElement>('.board');
    if (board) return onFileDrop(board, (files, folders) => addUploads(id, files, folders));
  }, [id]);

  // asks the project's machine, so not at every small change
  useEffect(() => {
    let gone = false;
    const t = setTimeout(() => {
      asked.current = Date.now();
      api<ProjectDoc[]>('GET', `/_tw/api/projects/${id}/docs`).then((l) => !gone && take(l), (e) => !gone && setErr(e.message));
    }, Math.max(0, asked.current + EVERY - Date.now()));
    return () => {
      gone = true;
      clearTimeout(t);
    };
  }, [id, detail.updatedAt]);

  // swiped back while reading: to the boards
  useEffect(() => {
    if (!back || !reading) return;
    back.current = () => setReading(null);
    return () => void (back.current = null);
  }, [reading, back]);

  const save = async (e: Event) => {
    e.preventDefault();
    if (!form || busy) return;
    setBusy(true);
    setFormErr('');
    try {
      take(await api<ProjectDoc[]>('POST', `/_tw/api/projects/${id}/docs`, { path: form.path, title: form.title, note: form.note }));
      setForm(null);
    } catch (e: any) {
      setFormErr(e?.message || '没有保存');
    } finally {
      setBusy(false);
    }
  };
  const takeOff = async (d: ProjectDoc) => {
    if (!confirm(d.uploaded ? `删除「${d.title}」？文件会一起删掉，不能恢复。` : `把「${d.title}」从看板拿掉？文件不会删。`)) return;
    try {
      await api('DELETE', `/_tw/api/projects/${id}/docs/${d.id}${d.uploaded ? '?file=1' : ''}`);
      setReading(null);
      take(await api<ProjectDoc[]>('GET', `/_tw/api/projects/${id}/docs`));
    } catch (e: any) {
      alert(e?.message || (d.uploaded ? '没有删掉' : '没有拿掉'));
    }
  };

  const shown = docs && !all ? docs.slice(0, FEW) : docs;
  return (
    <>
      <BoardCard
        project={id}
        name="文档看板"
        class="board-docs"
        note={docs?.length ? `${docs.length} 个` : ''}
        ops={
          <>
            {ops}
            <button type="button" class="link small doc-upload" onClick={() => picker.current?.click()} title="上传文件（可多选，也可以直接拖进来；单个不超过 25MB）">
              <Icon.upload />
              上传
            </button>
            <button type="button" class="icon-btn" onClick={() => (setFormErr(''), setForm(form ? null : { path: '', title: '', note: '' }))} aria-label="添加已有的文件" title="添加这台机器上已有的文件">
              <Icon.plus />
            </button>
          </>
        }
      >
        <div ref={inside} hidden />
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const el = e.target as HTMLInputElement;
            if (el.files?.length) addUploads(id, Array.from(el.files));
            el.value = '';
          }}
        />
        <Uploads project={id} />
        {form && (
          <form class="proj-kv-form" onSubmit={save}>
            <label>
              文件路径
              <input class="mono" value={form.path} onInput={(e) => setForm({ ...form, path: (e.target as HTMLInputElement).value })} placeholder="docs/方案.md 或 /完整/路径" autocapitalize="off" spellcheck={false} required />
            </label>
            <div class="row2">
              <label>
                标题
                <input value={form.title} onInput={(e) => setForm({ ...form, title: (e.target as HTMLInputElement).value })} placeholder="不填就用文档里的标题" maxLength={120} />
              </label>
              <label>
                用途
                <input value={form.note} onInput={(e) => setForm({ ...form, note: (e.target as HTMLInputElement).value })} placeholder="可选" maxLength={300} />
              </label>
            </div>
            <div class="proj-kv-form-foot doc-form-foot">
              <button type="button" class="small-btn" onClick={() => setForm(null)}>
                取消
              </button>
              <button type="submit" class="primary small-btn" disabled={busy || !form.path.trim()}>
                {busy ? '添加中…' : '添加'}
              </button>
            </div>
            {formErr && <p class="error small">{formErr}</p>}
          </form>
        )}
        {err && <p class="error small">{err}</p>}
        {!docs && !err && <p class="board-none">读取中…</p>}
        {docs && !docs.length && !form && <p class="board-none">还没有文档。成员写在 {detail.docDir} 文件夹里的会自动出现，也可以上传，单个文件不超过 25MB。</p>}
        {!!shown?.length && (
          <div class="doc-list">
            {shown.map((d) => (
              <div key={d.path} class={`doc-row${d.missing ? ' gone' : ''}`}>
                <button type="button" class="doc-open" onClick={() => setReading(d)} title={d.path}>
                  <span class={`doc-icon kind-${classifyPath(d.path)}`}>
                    <FileKindIcon kind={classifyPath(d.path)} />
                  </span>
                  <span class="doc-title">{d.title}</span>
                  <time>{d.missing ? '文件不在了' : ago(d.updatedAt)}</time>
                  <span class="doc-note">{d.note || d.where}</span>
                </button>
                {!d.missing && (
                  <a class="icon-btn doc-dl" href={downloadHref(docsApi(id), d.path)} download={fileName(d)} aria-label={`下载 ${fileName(d)}`} title="下载">
                    <Icon.download />
                  </a>
                )}
              </div>
            ))}
          </div>
        )}
        {docs && docs.length > FEW && (
          <button type="button" class="link small doc-more" onClick={() => setAll(!all)}>
            {all ? '收起' : `全部 ${docs.length} 个`}
          </button>
        )}
        {!!docs?.length && <p class="doc-hint">可以上传文件，单个不超过 25MB{coarsePointer ? '' : '，直接拖进来也行'}。</p>}
      </BoardCard>
      {reading && <Reader detail={detail} doc={reading} onClose={() => setReading(null)} onTakeOff={reading.id !== null ? () => takeOff(reading) : undefined} />}
    </>
  );
}

/** Takes the whole page of the project: tables need the room. */
function Reader({ detail, doc, onClose, onTakeOff }: { detail: ProjectDetail; doc: ProjectDoc; onClose: () => void; onTakeOff?: () => void }) {
  const project = detail.id;
  const [view, setView] = useState<DocView | null>(null);
  const [telling, setTelling] = useState(false);
  const md = /\.(md|markdown)$/i.test(doc.path);
  const sid = detail.members.find((m) => m.sessionId !== null)?.sessionId ?? 0;
  const size = docName(detail.hostId, detail.cwd, doc.path);
  const body = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    body.current?.focus({ preventScroll: true }); // the arrow keys scroll it
    const on = (e: KeyboardEvent) => e.key === 'Escape' && !document.querySelector('.overlay, .lb') && close.current();
    addEventListener('keydown', on);
    return () => removeEventListener('keydown', on);
  }, []);
  return (
    <section class="doc-page" role="dialog" aria-label={doc.title}>
      <header class="team-head">
        <button type="button" class="icon-btn" onClick={onClose} aria-label="返回看板" title="返回看板 (Esc)">
          <Icon.back />
        </button>
        <div class="doc-head">
          <h2>{doc.title}</h2>
          <span class="doc-from">
            <span class="mono" title={doc.path}>{doc.where}</span>
            <CopyBtn text={doc.path} title="复制完整路径" />
          </span>
        </div>
        {!doc.missing && (
          <>
            <button type="button" class="link small" onClick={() => setTelling(true)}>
              发给成员
            </button>
            <a class="icon-btn" href={downloadHref(docsApi(project), doc.path)} download={fileName(doc)} aria-label="下载" title="下载">
              <Icon.download />
            </a>
          </>
        )}
        {onTakeOff && (
          <button type="button" class="link small" onClick={onTakeOff}>
            {doc.uploaded ? '删除' : '拿掉'}
          </button>
        )}
      </header>
      <PinchZoom name={size} />
      <div class={`doc-body${view === 'pdf' || view === 'html' || view === 'pptx' ? ' fill' : ''}`} ref={body} tabIndex={-1}>
        {doc.missing ? (
          <p class="error">文件不在了，可能被移动或删除。</p>
        ) : (
          <RichFile
            api={docsApi(project)}
            path={doc.path}
            rev={doc.updatedAt}
            size={size}
            onView={setView}
            text={(t, cut) => (
              <>
                {md ? <Markdown sid={sid} id={`doc${project}:${doc.path}:${doc.updatedAt}`} text={t} /> : <pre class="doc-plain">{t}</pre>}
                {cut && <p class="dim small">文件很长，只显示了前 512 KB。</p>}
              </>
            )}
          />
        )}
      </div>
      {telling && <TellMember detail={detail} doc={doc} onClose={() => setTelling(false)} />}
    </section>
  );
}

/** Nobody is told of a file by itself: that costs its reader quota. Here the person says who should read it. */
function TellMember({ detail, doc, onClose }: { detail: ProjectDetail; doc: ProjectDoc; onClose: () => void }) {
  const members = detail.members.filter((m) => m.sessionId !== null);
  const [to, setTo] = useState(members[0]?.id ?? 0);
  const [note, setNote] = useState('');
  const [state, setState] = useState<'' | 'busy' | 'done'>('');
  const [err, setErr] = useState('');
  const clientMsgId = useRef(newClientMsgId());
  const send = async (e: Event) => {
    e.preventDefault();
    if (state) return;
    setState('busy');
    setErr('');
    try {
      const text = `请看这个文件「${doc.title}」：${doc.path}${note.trim() ? `\n${note.trim()}` : ''}`;
      await api('POST', `/_tw/api/projects/${detail.id}/say`, { memberId: to, text, clientMsgId: clientMsgId.current });
      setState('done');
      setTimeout(onClose, 900);
    } catch (e: any) {
      if (isUnsure(e)) clientMsgId.current = newClientMsgId(); // sent again, it is meant
      setState('');
      setErr(e?.message || '没有发出去');
    }
  };
  return (
    <Modal title="发给成员" onClose={onClose}>
      {!members.length ? (
        <p class="dim">项目里现在没有可以发送的成员。</p>
      ) : (
        <form class="proj-kv-form" onSubmit={send}>
          <label>
            发给谁
            <select value={to} onChange={(e) => setTo(Number((e.target as HTMLSelectElement).value))}>
              {members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.roleTitle}
                </option>
              ))}
            </select>
          </label>
          <label>
            要它做什么
            <textarea rows={3} value={note} onInput={(e) => setNote((e.target as HTMLTextAreaElement).value)} placeholder="可选，例如：按这份表格改报价" />
          </label>
          <p class="dim small">会把文件的路径和这句话发到它的对话里。</p>
          {err && <p class="error small">{err}</p>}
          <div class="proj-kv-form-foot doc-form-foot">
            <button type="submit" class="primary small-btn" disabled={!!state}>
              {state === 'busy' ? '发送中…' : state === 'done' ? '已发送' : '发送'}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
