import { q, type ProjectDocRow, type ProjectRow, type SessionRow, type UserRow } from './db.js';
import { getHost, type Host } from './host.js';
import { HttpError } from './http.js';
import { projectFor, requireSenderProject } from './projects.js';
import { hub } from './sessions.js';

// The documents of a project, to read in the page: what the members write into `.tw-project/`, by itself,
// and files from anywhere on that machine that someone put on the list. Only listed, never changed or deleted.

export interface ProjectDoc {
  /** null: from `.tw-project/`, nobody listed it */
  id: number | null;
  path: string;
  /** as shown: below the project's folder without that */
  where: string;
  title: string;
  note: string;
  by: string;
  size: number;
  updatedAt: number;
  missing: boolean;
  /** uploaded in the page: the file itself may be deleted there too */
  uploaded: boolean;
}

const MAX_DOCS = 200;
/** where uploads go, below the project's folder */
const UPLOADS = '.tw-project/docs';
const UPLOADER = '用户上传';

/** $1: the project's folder. `one FILE`: size, time, path and first heading, or -1 when it is gone. */
const COMMON = `h() { case $1 in "~") printf '%s' "$HOME";; "~/"*) printf '%s/%s' "$HOME" "\${1#??}";; *) printf '%s' "$1";; esac; }
cd "$(h "$1")" 2>/dev/null || exit 5
top=$(pwd)
one() {
  if [ -f "$1" ]; then
    st=$(stat -L -c '%s %Y' -- "$1" 2>/dev/null || stat -L -f '%z %m' -- "$1") || return 0
    t=; case $1 in *.md|*.MD|*.markdown) t=$(head -c 4000 -- "$1" | grep -a -m1 '^# ' | tr -d '\\t\\r' | head -c 300);; esac
  else st='-1 0'; t=; fi
  printf '%s\\t%s\\t%s\\n' "$st" "$1" "$t"
}
`;
// what tmux-web keeps there itself is on the other boards (and the vault has the passwords)
const LIST = `${COMMON}printf '%s\\n' "$top"
shift
for f in "$@"; do one "$f"; done
echo
[ -d .tw-project ] && find "$top/.tw-project" -maxdepth 3 -type f \\( -iname '*.md' -o -iname '*.txt' -o -iname '*.csv' -o -iname '*.tsv' -o -iname '*.pdf' -o -iname '*.docx' -o -iname '*.xlsx' -o -iname '*.pptx' \\) ! -name '.*' ! -path "$top/.tw-project/PROJECT.md" ! -path "$top/.tw-project/BOARD.md" ! -path "$top/.tw-project/VAULT.md" 2>/dev/null | head -n 100 | while IFS= read -r f; do one "$f"; done
true`;
// (pictures and media in there are mostly working material: on the board when someone puts them there)
const FIND = `${COMMON}f=$(h "$2"); [ -f "$f" ] || exit 3
d=$(cd "$(dirname -- "$f")" && pwd) || exit 3
printf '%s/%s' "\${d%/}" "$(basename -- "$f")"`;

const hostOf = (proj: ProjectRow) => {
  const host = getHost(proj.host_id);
  if (!host) throw new HttpError(409, '项目所在的设备不在了');
  return host;
};

async function listed(proj: ProjectRow): Promise<ProjectDoc[]> {
  const rows = q.projectDocs.all(proj.id);
  let out: string;
  try {
    out = await hostOf(proj).shText(LIST, [proj.cwd, ...rows.map((r) => r.path)]);
  } catch (e: any) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, '读不到项目所在的设备，稍后再试');
  }
  const [head, ...lines] = out.split('\n');
  const top = head.replace(/\/$/, '');
  const known = new Map<string, ProjectDocRow>(rows.map((r) => [r.path, r]));
  const docs = new Map<string, ProjectDoc>();
  for (const line of lines) {
    const [st, path, ...rest] = line.split('\t');
    if (!path || docs.has(path)) continue;
    const [size, time] = st.split(' ').map(Number);
    const row = known.get(path);
    const heading = rest.join(' ').replace(/^#\s+/, '').replace(/[*_`#]|\ufffd/g, '').trim();
    docs.set(path, {
      id: row?.id ?? null,
      path,
      where: path.startsWith(`${top}/`) ? path.slice(top.length + 1) : path,
      title: row?.title || heading || path.slice(path.lastIndexOf('/') + 1),
      note: row?.note ?? '',
      by: row?.added_by ?? '',
      size: Math.max(0, size),
      updatedAt: time * 1000,
      missing: size < 0,
      uploaded: row?.added_by === UPLOADER && isUpload(top, path),
    });
  }
  return [...docs.values()].sort((a, b) => Number(a.missing) - Number(b.missing) || b.updatedAt - a.updatedAt);
}

export const listProjectDocs = async (user: UserRow, projectId: number) => listed(projectFor(user, projectId));

/** what `.tw-project/` had a moment ago: a player asks for its file piece by piece */
const found = new Map<number, { at: number; paths: Set<string> }>();
const FOUND_MS = 10_000;

/** Where a file on the board is read from. Only those: this is no way to read any other file. */
export async function projectDocScope(user: UserRow, projectId: number, path: string): Promise<{ host: Host; cwd: string }> {
  const proj = projectFor(user, projectId);
  const scope = { host: hostOf(proj), cwd: proj.cwd };
  if (q.projectDocs.all(proj.id).some((d) => d.path === path)) return scope;
  let f = found.get(proj.id);
  if (!f || Date.now() - f.at > FOUND_MS || !f.paths.has(path)) {
    f = { at: Date.now(), paths: new Set((await listed(proj)).filter((d) => d.id === null).map((d) => d.path)) };
    found.set(proj.id, f);
  }
  if (!f.paths.has(path)) throw new HttpError(404, '这个文档不在看板上了');
  return scope;
}

// ---------- uploads ----------

const isUpload = (top: string, path: string) => path.startsWith(`${top}/${UPLOADS}/`) && !path.slice(top.length + UPLOADS.length + 2).includes('/');

/** A plain file name out of whatever the browser said: no folders, nothing hidden, nothing a file system refuses. */
export function uploadName(raw: string): string {
  const base = raw.normalize('NFC').split(/[\\/]/).pop()!;
  // eslint-disable-next-line no-control-regex
  const name = base.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\ufffd]/g, '').replace(/[:*?"<>|]/g, '_').trim().replace(/^\.+/, '').trim();
  if (!name) return 'file';
  // room for "-2" within the 255 bytes a name may have; the ending stays
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : '';
  let stem = ext ? name.slice(0, dot) : name;
  while (Buffer.byteLength(stem + ext) > 200) stem = [...stem].slice(0, -1).join('');
  return stem + ext;
}

// into the folder itself, wherever a link of that name would lead
const INTO = `${COMMON}d="$top/${UPLOADS}"
[ -L "$top/.tw-project" ] || [ -L "$d" ] && exit 6
`;
const HAS = `${INTO}[ -e "$d/$2" ] && echo y; true`;
/** $2 name, $3 '' | replace | keep, $4 size. Written beside it first: never half a file under its name. */
const SAVE = `${INTO}mkdir -p "$d" || exit 1
[ -e "$d/.gitignore" ] || printf '*\\n' > "$d/.gitignore"
t="$d/.upload-$$"; trap 'rm -f "$t"' EXIT
cat > "$t" && [ "$(wc -c < "$t" | tr -d ' ')" = "$4" ] || exit 1
n=$2; [ -d "$d/$n" ] && [ "$3" = replace ] && exit 1
if [ "$3" = replace ]; then mv -f "$t" "$d/$n" || exit 1
else
  case $2 in ?*.*) s=\${2%.*}; e=.\${2##*.};; *) s=$2; e=;; esac
  i=1
  while [ -e "$d/$n" ] || [ -L "$d/$n" ] || { mv -n "$t" "$d/$n"; [ -e "$t" ]; }; do
    [ "$3" = keep ] || exit 7
    i=$((i + 1)); [ $i -gt 500 ] && exit 1
    n="$s-$i$e"
  done
fi
printf '%s/%s' "$d" "$n"`;
const DELETE = `${INTO}case $2 in "$d"/*/*) exit 6;; "$d"/?*) rm -f -- "$2";; *) exit 6;; esac`;

const saveError = (e: any): never => {
  if (e instanceof HttpError) throw e;
  if (e.code === 7) throw new HttpError(409, '已有同名文件');
  if (e.code === 6) throw new HttpError(400, '.tw-project/docs 是一个链接，不能往里面放文件');
  if (e.code === 5) throw new HttpError(404, '项目文件夹不在了');
  throw new HttpError(502, e.ssh ? '连不上项目所在的设备，稍后再试' : /space|quota/i.test(e.message) ? '项目所在的设备空间不够了' : '没有存下来，请重试');
};

/** What an upload will be called, and whether that name is taken: asked before the file is sent. */
export async function checkUpload(user: UserRow, projectId: number, rawName: string): Promise<{ name: string; exists: boolean }> {
  const proj = projectFor(user, projectId);
  const name = uploadName(rawName);
  return { name, exists: (await hostOf(proj).shText(HAS, [proj.cwd, name]).catch(saveError)).trim() === 'y' };
}

export async function uploadProjectDoc(user: UserRow, projectId: number, rawName: string, data: Buffer, same: '' | 'replace' | 'keep'): Promise<{ path: string; docs: ProjectDoc[] }> {
  const proj = projectFor(user, projectId);
  const path = (await hostOf(proj).sh(SAVE, [proj.cwd, uploadName(rawName), same, String(data.length)], data, 120_000).catch(saveError)).toString();
  // no limit by the number on the board here: the file is there already and would be listed anyway
  const old = q.projectDocs.all(proj.id).find((d) => d.path === path);
  if (!old) q.saveProjectDoc.run({ project_id: proj.id, path, title: '', note: '', added_by: UPLOADER, created_at: Date.now() });
  q.touchProject.run(Date.now(), proj.id);
  hub.emit('list');
  return { path, docs: await listed(proj) };
}

async function add(proj: ProjectRow, by: string, input: { path?: unknown; title?: unknown; note?: unknown }): Promise<ProjectDocRow> {
  const asked = String(input.path ?? '').trim();
  if (!asked || /[\n\t\0]/.test(asked) || asked.length > 1000) throw new HttpError(400, '请写文件的路径');
  let path: string;
  try {
    path = await hostOf(proj).shText(FIND, [proj.cwd, asked]);
  } catch (e: any) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(404, `没有找到文件 ${asked}`);
  }
  if (/\/\.tw-project\/(PROJECT|BOARD|VAULT)\.md$/.test(path)) throw new HttpError(400, '这个文件的内容已经在别的看板上了');
  const old = q.projectDocs.all(proj.id).find((d) => d.path === path);
  if (!old && q.projectDocs.all(proj.id).length >= MAX_DOCS) throw new HttpError(400, `文档看板最多放 ${MAX_DOCS} 个，先拿掉一些`);
  const text = (v: unknown, was: string | undefined, max: number) => (v === undefined || v === '' ? (was ?? '') : String(v).trim().slice(0, max));
  q.saveProjectDoc.run({
    project_id: proj.id,
    path,
    title: text(input.title, old?.title, 120),
    note: text(input.note, old?.note, 300),
    added_by: by,
    created_at: Date.now(),
  });
  q.touchProject.run(Date.now(), proj.id);
  hub.emit('list');
  return q.projectDocs.all(proj.id).find((d) => d.path === path)!;
}

export async function addProjectDoc(user: UserRow, projectId: number, input: { path?: unknown; title?: unknown; note?: unknown }) {
  const proj = projectFor(user, projectId);
  await add(proj, '用户', input);
  return listed(proj);
}

/** Off the board; `file`: an uploaded one is deleted as well. */
export async function removeProjectDoc(user: UserRow, projectId: number, docId: number, file = false): Promise<{ ok: true }> {
  const proj = projectFor(user, projectId);
  const row = q.projectDocs.all(proj.id).find((d) => d.id === docId);
  if (!row) throw new HttpError(404, '这个文档不在看板上了');
  if (file) {
    if (row.added_by !== UPLOADER) throw new HttpError(403, '只能删除在这里上传的文件');
    await hostOf(proj).shText(DELETE, [proj.cwd, row.path]).catch((e) => {
      throw new HttpError(e.code === 6 ? 403 : 502, e.code === 6 ? '只能删除在这里上传的文件' : '没有删掉，稍后再试');
    });
  }
  q.deleteProjectDoc.run(docId, proj.id);
  q.touchProject.run(Date.now(), proj.id);
  hub.emit('list');
  return { ok: true };
}

/** `tw doc` */
export async function agentDoc(sender: SessionRow, action: string, b: Record<string, unknown> = {}) {
  const { proj, me } = requireSenderProject(sender);
  if (action === 'list') {
    const docs = await listed(proj);
    return {
      docs,
      text: docs.length
        ? ['路径\t标题\t说明', ...docs.map((d) => `${d.where}\t${d.title}\t${d.missing ? '（文件不在了）' : d.note || '-'}${d.id === null ? '（自动列出）' : ''}`)].join('\n')
        : '文档看板还是空的。用 tw doc add <文件> --title 标题 --note 用途 放上去；写在 .tw-project/ 里的会自动列出。',
    };
  }
  if (action === 'add') {
    const d = await add(proj, me.role_title, b);
    return { text: `已放到文档看板：${d.path}` };
  }
  if (action === 'del') {
    const asked = String(b.path ?? '').trim();
    const rows = q.projectDocs.all(proj.id);
    const d = rows.find((r) => r.path === asked) ?? rows.find((r) => asked && r.path.endsWith(`/${asked.replace(/^\.?\//, '')}`));
    if (!d) throw new HttpError(404, `文档看板上没有登记 ${asked}。.tw-project/ 里的是自动列出的，不想显示就移到别处`);
    q.deleteProjectDoc.run(d.id, proj.id);
    q.touchProject.run(Date.now(), proj.id);
    hub.emit('list');
    return { text: `已从文档看板拿掉：${d.path}（文件还在）` };
  }
  throw new HttpError(400, '不支持的 doc 操作，请使用 list / add / del');
}
