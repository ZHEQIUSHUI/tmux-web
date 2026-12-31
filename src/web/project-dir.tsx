// Where a new project works: a directory made for it, or one that is there.
import { useEffect, useState } from 'preact/hooks';
import { dirName, SOME_DIR } from '../server/dir-name';
import { api } from './api';

/** (DirLook of the server) */
export interface DirLook {
  path: string;
  taken?: string;
  parentMissing?: boolean;
  missing?: boolean;
  shared?: string[];
  git?: boolean;
  error?: string;
}
export const lookAt = (hostId: number, query: Record<string, string>) => api<DirLook>('GET', `/_tw/api/hosts/${hostId}/project-dir?${new URLSearchParams(query)}`);

export interface DirChoice {
  /** one that is there */
  use: boolean;
  dir: string;
  parent: string;
  /** null: from the project's name */
  name: string | null;
}
export const NEW_DIR: DirChoice = { use: false, dir: '', parent: '~/workspace', name: null };
export const newDirName = (c: DirChoice, project: string) => dirName(c.name?.trim() || project);

/** What is there, asked again as it is typed; undefined until it has answered for what is there now. */
export function useDirLook(hostId: number | null, query: Record<string, string> | null): DirLook | undefined {
  const key = hostId === null || !query ? '' : `${hostId} ${JSON.stringify(query)}`;
  const [seen, setSeen] = useState<{ key: string; look: DirLook }>();
  useEffect(() => {
    if (!key) return;
    let off = false;
    const got = (look: DirLook) => !off && setSeen({ key, look });
    const t = setTimeout(() => void lookAt(hostId!, query!).then(got, (e) => got({ path: '', error: e?.message || '看不了这个目录' })), 250);
    return () => {
      off = true;
      clearTimeout(t);
    };
  }, [key]);
  return seen?.key === key ? seen.look : undefined;
}

export function DirField({ choice, onChange, look, project, dirs }: { choice: DirChoice; onChange: (c: DirChoice) => void; look: DirLook | undefined; project: string; dirs: string[] }) {
  const set = (patch: Partial<DirChoice>) => onChange({ ...choice, ...patch });
  const auto = dirName(project) || (project.trim() ? SOME_DIR : '');
  const name = newDirName(choice, project) || auto;
  const typed = `${choice.parent.trim().replace(/\/+$/, '') || (choice.parent.trim() ? '' : '~/workspace')}/${name}`;
  const plain = { class: 'mono', autocapitalize: 'off', autocomplete: 'off', spellcheck: false } as const;
  return (
    <div class="proj-dir" role="group" aria-label="工作目录">
      <div class="proj-dir-head">
        <span>工作目录</span>
        <div class="tabs">
          <button type="button" class={choice.use ? '' : 'on'} aria-pressed={!choice.use} onClick={() => set({ use: false })}>
            新建目录
          </button>
          <button type="button" class={choice.use ? 'on' : ''} aria-pressed={choice.use} onClick={() => set({ use: true })}>
            用现有目录
          </button>
        </div>
      </div>
      {choice.use ? (
        <>
          <input {...plain} list="proj-dirs" aria-label="现有目录" value={choice.dir} onInput={(e) => set({ dir: (e.target as HTMLInputElement).value })} placeholder="选择或填写，如 ~/workspace/my-project" required />
          {look?.error && <p class="error small">{look.error}</p>}
          {look?.missing && <p class="error small">没有这个目录。要新建，请切到「新建目录」。</p>}
          {!!look?.shared?.length && <p class="warn small">和{look.shared.join('、')}共用这个目录，可以继续。</p>}
        </>
      ) : (
        <>
          <div class="row2">
            <label>
              上级目录
              <input {...plain} list="proj-dirs" value={choice.parent} onInput={(e) => set({ parent: (e.target as HTMLInputElement).value })} placeholder="~/workspace" />
            </label>
            <label>
              目录名
              <input
                {...plain}
                value={choice.name ?? auto}
                onInput={(e) => set({ name: (e.target as HTMLInputElement).value })}
                onBlur={() => choice.name !== null && !choice.name.trim() && set({ name: null })}
                placeholder="按项目名称生成"
                maxLength={80}
              />
            </label>
          </div>
          {name ? (
            <p class="dim small proj-dir-path">
              创建时新建：<span class="mono">{look?.path || typed}</span>
              {look?.taken && `（「${look.taken}」已经有了，自动换了名字）`}
              {look?.parentMissing && '（上级目录还没有，会一起建）'}
            </p>
          ) : (
            <p class="dim small proj-dir-path">填好项目名称后，这里显示完整路径。</p>
          )}
          {look?.error && <p class="error small">{look.error}</p>}
        </>
      )}
      <datalist id="proj-dirs">
        {dirs.map((d) => (
          <option key={d} value={d} />
        ))}
      </datalist>
    </div>
  );
}
