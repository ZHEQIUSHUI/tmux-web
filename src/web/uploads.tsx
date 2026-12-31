// Files on their way into a message: the same for a session's box and a project's.
import { useEffect, useRef, useState } from 'preact/hooks';
import { classifyPath } from './attachment';
import { FileKindIcon } from './attachments';
import { mb, sendFile, UPLOAD_MAX } from './upload';

export interface Uploading<T> {
  key: number;
  name: string;
  size: number;
  sent: number;
  error?: string;
  /** what the server answered; the file is there */
  done?: T;
  /** a picture of it, from this device */
  preview?: string;
  /** to send it again; none for what can't be sent at all */
  file?: File;
}

let keys = 0;

/** `onDone`: takes the finished file over, it leaves the list. Without it, files stay until the message is sent. */
export function useUploads<T>(url: string, onDone?: (d: T, name: string) => void) {
  const [list, setList] = useState<Uploading<T>[]>([]);
  const aborts = useRef(new Map<number, () => void>());
  const previews = useRef(new Map<number, string>());
  const forget = (key: number) => {
    aborts.current.get(key)?.();
    aborts.current.delete(key);
    const p = previews.current.get(key);
    if (p) URL.revokeObjectURL(p);
    previews.current.delete(key);
  };
  useEffect(() => () => previews.current.forEach((p) => URL.revokeObjectURL(p)), []);

  const start = (key: number, file: File, name: string) => {
    const set = (patch: Partial<Uploading<T>>) => setList((l) => l.map((f) => (f.key === key ? { ...f, ...patch } : f)));
    set({ sent: 0, error: undefined });
    const { done, abort } = sendFile<T>(url, file, name, (sent) => set({ sent }));
    aborts.current.set(key, abort);
    done
      .then((d) => {
        aborts.current.delete(key);
        if (!onDone) return set({ done: d });
        onDone(d, name);
        drop(key);
      })
      .catch((e) => {
        aborts.current.delete(key);
        set({ error: e.message });
      });
  };
  const add = (files: ArrayLike<File>, folders: string[] = []) => {
    for (const name of folders) setList((l) => [...l, { key: ++keys, name, size: 0, sent: 0, error: '文件夹不能上传，请选里面的文件' }]);
    for (const file of Array.from(files)) {
      const key = ++keys;
      const name = file.name || `paste-${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}.png`;
      const no = file.size > UPLOAD_MAX ? `文件太大（${mb(file.size)}，上限 25MB）` : !file.size ? '空文件' : '';
      let preview: string | undefined;
      if (!no && file.type.startsWith('image/')) previews.current.set(key, (preview = URL.createObjectURL(file)));
      setList((l) => [...l, { key, name, size: file.size, sent: 0, preview, ...(no ? { error: no } : { file }) }]);
      if (!no) start(key, file, name);
    }
  };
  const drop = (key: number) => {
    forget(key);
    setList((l) => l.filter((f) => f.key !== key));
  };
  const retry = (f: Uploading<T>) => f.file && start(f.key, f.file, f.name);
  const clear = () => {
    [...previews.current.keys(), ...aborts.current.keys()].forEach(forget);
    setList([]);
  };
  return { list, add, drop, retry, clear, busy: list.some((f) => !f.error && !f.done), failed: list.some((f) => f.error) };
}

export function UploadChips<T>({ up }: { up: Pick<ReturnType<typeof useUploads<T>>, 'list' | 'drop' | 'retry'> }) {
  if (!up.list.length) return null;
  return (
    <div class="attachments">
      {up.list.map((f) => (
        <Chip key={f.key} f={f} onDrop={() => up.drop(f.key)} onRetry={() => up.retry(f)} />
      ))}
    </div>
  );
}

function Chip<T>({ f, onDrop, onRetry }: { f: Uploading<T>; onDrop: () => void; onRetry: () => void }) {
  // a photo format this browser can't show
  const [blind, setBlind] = useState(false);
  const busy = !f.error && !f.done;
  const pct = f.size ? Math.min(100, Math.round((f.sent / f.size) * 100)) : 0;
  const remove = busy ? '取消上传' : '移除';
  return (
    <span class={`att${f.error ? ' err' : busy ? ' busy' : ''}${f.preview && !blind ? ' pic' : ''}`} title={f.error || (busy ? `${f.name}，上传中 ${mb(f.sent)} / ${mb(f.size)}` : `${f.name}，${mb(f.size)}`)}>
      {f.preview && !blind ? <img class="att-thumb" src={f.preview} alt="" onError={() => setBlind(true)} /> : f.error ? '⚠' : busy ? <span class="spinner small-spin" /> : <FileKindIcon kind={classifyPath(f.name)} />}
      <span class="att-name">{f.name}</span>
      {busy && <span class="att-pct">{f.sent >= f.size ? '保存中' : `${pct}%`}</span>}
      {f.error && <span class="att-err">{f.error}</span>}
      {f.error && f.file && (
        <button type="button" class="att-retry" onMouseDown={(e) => e.preventDefault()} onClick={onRetry}>
          重试
        </button>
      )}
      <button type="button" aria-label={`${remove} ${f.name}`} title={remove} onMouseDown={(e) => e.preventDefault()} onClick={onDrop}>
        ✕
      </button>
      {busy && <span class="att-bar" style={{ width: `${pct}%` }} />}
    </span>
  );
}
