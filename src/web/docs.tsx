import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from './api';
import { DOC_INLINE } from './doc-text';
import { Icon, Modal } from './ui';

export interface DocInfo {
  id: number;
  title: string;
  category: string;
  preview: string;
  length: number;
  secret: boolean;
  pinned: boolean;
  updatedAt: number;
}
export type Doc = DocInfo & { content: string };

export const listDocs = (q = '') => api<DocInfo[]>('GET', `/_tw/api/docs${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ''}`);
export const takeDoc = (id: number) => api<Doc>('POST', `/_tw/api/docs/${id}/use`);

type Draft = { id?: number; title: string; category: string; content: string; secret: boolean; pinned: boolean };
const BLANK: Draft = { title: '', category: '', content: '', secret: false, pinned: false };

/**
 * The library. With `onInsert` it is a picker (a tap puts the document into the message box, `onSend`
 * sends it at once); without, a tap opens it for editing.
 */
export function DocsModal({ onClose, onInsert, onSend, draft }: { onClose: () => void; onInsert?: (d: Doc) => void; onSend?: (d: Doc) => void; draft?: string }) {
  const [list, setList] = useState<DocInfo[] | null>(null);
  const [q, setQ] = useState('');
  const [cat, setCat] = useState('');
  const [edit, setEdit] = useState<Draft | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const asked = useRef(0);

  const load = (query: string) => {
    const n = ++asked.current;
    return listDocs(query).then(
      (l) => n === asked.current && setList(l),
      (e) => n === asked.current && setErr(e.message),
    );
  };
  useEffect(() => {
    const t = setTimeout(() => void load(q), q ? 150 : 0);
    return () => clearTimeout(t);
  }, [q]);

  const act = async (f: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setErr('');
    try {
      await f();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };
  const open = (id: number) => act(async () => setEdit(await api<Doc>('GET', `/_tw/api/docs/${id}`)));
  const save = (e: Event) => {
    e.preventDefault();
    void act(async () => {
      const { id, ...b } = edit!;
      await api(id ? 'PUT' : 'POST', `/_tw/api/docs${id ? `/${id}` : ''}`, b);
      setEdit(null);
      await load(q);
    });
  };
  const remove = () => {
    if (!confirm(`删除资料「${edit!.title}」？`)) return;
    void act(async () => {
      await api('DELETE', `/_tw/api/docs/${edit!.id}`);
      setEdit(null);
      await load(q);
    });
  };
  // text files: one opens for a look first, several are all added under their names
  const importFiles = (files: File[]) =>
    act(async () => {
      const docs: Draft[] = [];
      for (const f of files) {
        const content = await f.text();
        if (content.includes('\0')) throw new Error(`「${f.name}」不是文本文件`);
        docs.push({ ...BLANK, title: f.name.replace(/\.[^.]+$/, ''), content });
      }
      if (docs.length === 1) return setEdit(docs[0]);
      try {
        for (const d of docs) await api('POST', '/_tw/api/docs', d);
      } finally {
        await load(q);
      }
    });

  if (edit) {
    const set = (patch: Partial<Draft>) => setEdit((d) => d && { ...d, ...patch });
    return (
      <Modal title={edit.id ? '编辑资料' : '新建资料'} onClose={() => setEdit(null)}>
        <form class="form" onSubmit={save}>
          <div class="row2">
            <label>
              标题
              <input value={edit.title} onInput={(e) => set({ title: (e.target as HTMLInputElement).value })} maxLength={80} placeholder="例如：测试机登录方式" required autoFocus={!edit.id} />
            </label>
            <label>
              分类（可选）
              <input list="doc-cats" value={edit.category} onInput={(e) => set({ category: (e.target as HTMLInputElement).value })} maxLength={20} placeholder="例如：机器、规范" />
              <datalist id="doc-cats">
                {cats(list).map((c) => (
                  <option key={c} value={c} />
                ))}
              </datalist>
            </label>
          </div>
          <label>
            内容
            <textarea class="doc-content" rows={10} value={edit.content} onInput={(e) => set({ content: (e.target as HTMLTextAreaElement).value })} placeholder="发给 agent 的原文" spellcheck={false} required />
          </label>
          <label class="wt-check">
            <input type="checkbox" checked={edit.pinned} onChange={(e) => set({ pinned: (e.target as HTMLInputElement).checked })} />
            <span>置顶</span>
          </label>
          <label class="wt-check">
            <input type="checkbox" checked={edit.secret} onChange={(e) => set({ secret: (e.target as HTMLInputElement).checked })} />
            <span>列表里不显示内容（密码、密钥）</span>
          </label>
          {err && <p class="error small">{err}</p>}
          <div class="doc-foot">
            {edit.id && (
              <button type="button" class="danger" disabled={busy} onClick={remove}>
                删除
              </button>
            )}
            <span class="spacer" />
            <button type="button" onClick={() => setEdit(null)}>
              取消
            </button>
            <button class="primary" disabled={busy}>
              保存
            </button>
          </div>
        </form>
      </Modal>
    );
  }

  const shown = list?.filter((d) => !cat || d.category === cat) ?? [];
  return (
    <Modal title="资料库" onClose={onClose} class="docs-modal">
      <div class="docs-bar">
        <input type="search" value={q} onInput={(e) => setQ((e.target as HTMLInputElement).value)} placeholder="搜标题和内容" aria-label="搜索资料" />
        <button type="button" onClick={() => file.current?.click()} disabled={busy} title="从文本文件导入（可多选）">
          导入
        </button>
        <button type="button" class="primary" onClick={() => setEdit({ ...BLANK, category: cat })}>
          新建
        </button>
        <input
          ref={file}
          type="file"
          multiple
          hidden
          accept=".md,.txt,.json,.yaml,.yml,.toml,.ini,.conf,.sh,.py,.csv,.log,text/*"
          onChange={(e) => {
            const el = e.target as HTMLInputElement;
            if (el.files?.length) void importFiles(Array.from(el.files));
            el.value = '';
          }}
        />
      </div>
      {(cats(list).length > 0 || cat) && (
        <div class="docs-cats">
          {['', ...new Set([...cats(list), ...(cat ? [cat] : [])])].map((c) => (
            <button type="button" key={c} class={`chip${cat === c ? ' on' : ''}`} onClick={() => setCat(c)}>
              {c || '全部'}
            </button>
          ))}
        </div>
      )}
      {err && <p class="error small">{err}</p>}
      {draft?.trim() && (
        <button type="button" class="link docs-keep" onClick={() => setEdit({ ...BLANK, category: cat, content: draft })}>
          把输入框里的内容存成资料
        </button>
      )}
      <div class="docs-list">
        {shown.map((d) => (
          <div class="docs-row" key={d.id}>
            <button type="button" class="docs-main" disabled={busy} onClick={() => (onInsert ? act(async () => onInsert(await takeDoc(d.id))) : open(d.id))}>
              <span class="docs-title">
                <b>{d.title}</b>
                {d.pinned && <span class="tag">置顶</span>}
                {d.category && <span class="tag">{d.category}</span>}
              </span>
              <span class="dim small docs-preview">{d.secret ? '内容已隐藏' : d.preview}</span>
            </button>
            {onSend && d.length <= DOC_INLINE && (
              <button type="button" class="link small" disabled={busy} title="不经过输入框，马上发给 agent" onClick={() => act(async () => onSend(await takeDoc(d.id)))}>
                直接发送
              </button>
            )}
            {onInsert && (
              <button type="button" class="link small" disabled={busy} onClick={() => open(d.id)}>
                编辑
              </button>
            )}
          </div>
        ))}
        {list && !shown.length && <p class="dim small docs-none">{q || cat ? '没有找到' : '还没有资料。把常发给 agent 的信息存进来，比如机器地址、规范、操作步骤，以后点一下就能发。'}</p>}
      </div>
    </Modal>
  );
}

const cats = (list: DocInfo[] | null) => [...new Set((list ?? []).map((d) => d.category).filter(Boolean))].sort();

/** The few at hand (pinned, then last used) for the message box's + menu. */
export function DocShortcuts({ onPick, onAll }: { onPick: (d: Doc) => void; onAll: () => void }) {
  const [list, setList] = useState<DocInfo[]>([]);
  const [err, setErr] = useState('');
  useEffect(() => {
    listDocs().then(setList, (e) => setErr(e.message));
  }, []);
  return (
    <>
      <button onClick={onAll}>
        资料库<span class="check dim">{list.length ? `${list.length} 份` : '常用信息，点一下就能发'}</span>
      </button>
      {list.slice(0, 4).map((d) => (
        <button key={d.id} class="doc-short" onClick={() => takeDoc(d.id).then(onPick, (e) => setErr(e.message))}>
          <Icon.file />
          <span class="doc-short-t">{d.title}</span>
          <span class="dim small doc-short-p">{d.secret ? '' : d.preview}</span>
        </button>
      ))}
      {err && <p class="error small">{err}</p>}
    </>
  );
}
