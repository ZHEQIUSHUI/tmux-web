// Files from this device: dropped onto a part of the page, and sent with their progress.

/** as the server takes them (readUpload there) */
export const UPLOAD_MAX = 25 * 1024 * 1024;
export const mb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`);

export class UploadError extends Error {
  constructor(
    message: string,
    public status = 0,
  ) {
    super(message);
  }
}

/** Raw body, the name in a header. The answer is what the server says; `abort` leaves it pending forever. */
export function sendFile<T>(url: string, file: File, name: string, onSent: (bytes: number) => void): { done: Promise<T>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const done = new Promise<T>((resolve, reject) => {
    xhr.open('POST', url);
    // the body may be large, but once it is sent the answer should come back promptly
    xhr.timeout = 180000;
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(name));
    xhr.upload.onprogress = (e) => onSent(e.loaded);
    xhr.onload = () => {
      let d: any = null;
      try {
        d = JSON.parse(xhr.responseText);
      } catch {
        /* a gateway's page */
      }
      if (xhr.status >= 200 && xhr.status < 300 && d) resolve(d);
      else reject(new UploadError(d?.error || `上传失败（HTTP ${xhr.status}）`, xhr.status));
    };
    xhr.ontimeout = () => reject(new UploadError('服务器响应超时，请重试'));
    xhr.onerror = () => reject(new UploadError('网络出错，上传失败'));
    xhr.send(file);
  });
  return { done, abort: () => xhr.abort() };
}

/** Files dragged from this computer onto `pane` (gets the class "dropping" meanwhile). Returns the cleanup. */
export function onFileDrop(pane: HTMLElement, take: (files: File[], folders: string[]) => void): () => void {
  let depth = 0;
  // only files: a session dragged to the split view isn't ours
  // and not what a part inside, with its own use for files, has taken
  const isFiles = (e: DragEvent) => !e.defaultPrevented && !!e.dataTransfer?.types.includes('Files');
  const off = () => {
    depth = 0;
    pane.classList.remove('dropping');
  };
  const enter = (e: DragEvent) => {
    if (!isFiles(e)) return;
    e.preventDefault();
    depth++;
    pane.classList.add('dropping');
  };
  const over = (e: DragEvent) => {
    if (!isFiles(e)) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = 'copy';
  };
  const leave = (e: DragEvent) => {
    if (!isFiles(e)) return;
    e.preventDefault();
    if (--depth <= 0) off();
  };
  const drop = (e: DragEvent) => {
    if (!isFiles(e)) return;
    e.preventDefault();
    off();
    const dt = e.dataTransfer!;
    const folders: string[] = [];
    const list = Array.from(dt.files).filter((f, i) => {
      const entry = dt.items?.[i]?.webkitGetAsEntry?.();
      if (entry?.isDirectory) folders.push(f.name);
      return !entry?.isDirectory;
    });
    take(list, folders);
  };
  pane.addEventListener('dragenter', enter);
  pane.addEventListener('dragover', over);
  pane.addEventListener('dragleave', leave);
  pane.addEventListener('drop', drop);
  return () => {
    off();
    pane.removeEventListener('dragenter', enter);
    pane.removeEventListener('dragover', over);
    pane.removeEventListener('dragleave', leave);
    pane.removeEventListener('drop', drop);
  };
}
