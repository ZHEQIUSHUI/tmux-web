import { useEffect, useRef, useState } from 'preact/hooks';
import { api, type ProjectDetail, type ProjectDoc } from './api';
import { Markdown } from './chat';
import { ago } from './lib';
import { BoardCard } from './project-board';
import { PinchZoom } from './pinch';
import { CopyBtn, Icon } from './ui';

/** as last seen: there at once when the project is opened again */
const seen = new Map<number, ProjectDoc[]>();
const FEW = 6;
const EVERY = 15_000;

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
    if (!confirm(`把「${d.title}」从看板拿掉？文件不会删。`)) return;
    try {
      await api('DELETE', `/_tw/api/projects/${id}/docs/${d.id}`);
      setReading(null);
      take(await api<ProjectDoc[]>('GET', `/_tw/api/projects/${id}/docs`));
    } catch (e: any) {
      alert(e?.message || '没有拿掉');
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
            <button type="button" class="icon-btn" onClick={() => (setFormErr(''), setForm(form ? null : { path: '', title: '', note: '' }))} aria-label="添加文档" title="添加文档">
              <Icon.plus />
            </button>
          </>
        }
      >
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
        {docs && !docs.length && !form && <p class="board-none">还没有文档。成员写在 .tw-project 文件夹里的会自动出现，也可以自己添加。</p>}
        {!!shown?.length && (
          <div class="doc-list">
            {shown.map((d) => (
              <button type="button" key={d.path} class={`doc-row${d.missing ? ' gone' : ''}`} onClick={() => setReading(d)} title={d.path}>
                <span class="doc-title">{d.title}</span>
                <time>{d.missing ? '文件不在了' : ago(d.updatedAt)}</time>
                <span class="doc-note">{d.note || d.where}</span>
              </button>
            ))}
          </div>
        )}
        {docs && docs.length > FEW && (
          <button type="button" class="link small doc-more" onClick={() => setAll(!all)}>
            {all ? '收起' : `全部 ${docs.length} 个`}
          </button>
        )}
      </BoardCard>
      {reading && <Reader project={id} sid={detail.members.find((m) => m.sessionId !== null)?.sessionId ?? 0} doc={reading} onClose={() => setReading(null)} onTakeOff={reading.id !== null ? () => takeOff(reading) : undefined} />}
    </>
  );
}

/** Takes the whole page of the project: tables need the room. */
function Reader({ project, sid, doc, onClose, onTakeOff }: { project: number; sid: number; doc: ProjectDoc; onClose: () => void; onTakeOff?: () => void }) {
  const [got, setGot] = useState<{ text: string; cut: boolean } | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let gone = false;
    api<{ text: string; cut: boolean }>('GET', `/_tw/api/projects/${project}/docs/read?path=${encodeURIComponent(doc.path)}`).then((r) => !gone && setGot(r), (e) => !gone && setErr(e.message));
    return () => void (gone = true);
  }, [project, doc.path]);
  const md = /\.(md|markdown)$/i.test(doc.path);
  const body = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    body.current?.focus({ preventScroll: true }); // the arrow keys scroll it
    const on = (e: KeyboardEvent) => e.key === 'Escape' && !document.querySelector('.overlay') && close.current();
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
        {onTakeOff && (
          <button type="button" class="link small" onClick={onTakeOff}>
            从看板拿掉
          </button>
        )}
      </header>
      <PinchZoom of={doc.path} />
      <div class="doc-body" ref={body} tabIndex={-1}>
        {err ? <p class="error">{err}</p> : !got ? <p class="dim">读取中…</p> : md ? <Markdown sid={sid} id={`doc${project}:${doc.path}:${doc.updatedAt}`} text={got.text} /> : <pre class="doc-plain">{got.text}</pre>}
        {got?.cut && <p class="dim small">文件很长，只显示了前 512 KB。</p>}
      </div>
    </section>
  );
}
