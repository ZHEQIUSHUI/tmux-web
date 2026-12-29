import { q, type ProjectDocRow, type ProjectRow, type SessionRow, type UserRow } from './db.js';
import { readPart } from './files.js';
import { getHost } from './host.js';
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
}

const MAX_DOCS = 200;
const MAX_READ = 512 * 1024;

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
[ -d .tw-project ] && find "$top/.tw-project" -maxdepth 3 -type f \\( -name '*.md' -o -name '*.txt' -o -name '*.csv' \\) ! -path "$top/.tw-project/PROJECT.md" ! -path "$top/.tw-project/BOARD.md" ! -path "$top/.tw-project/VAULT.md" 2>/dev/null | head -n 100 | while IFS= read -r f; do one "$f"; done
true`;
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
    });
  }
  return [...docs.values()].sort((a, b) => Number(a.missing) - Number(b.missing) || b.updatedAt - a.updatedAt);
}

export const listProjectDocs = async (user: UserRow, projectId: number) => listed(projectFor(user, projectId));

export async function readProjectDoc(user: UserRow, projectId: number, path: string): Promise<{ text: string; cut: boolean }> {
  const proj = projectFor(user, projectId);
  // only what is on the board: this is no way to read any other file
  const doc = (await listed(proj)).find((d) => d.path === path);
  if (!doc) throw new HttpError(404, '这个文档不在看板上了');
  if (doc.missing) throw new HttpError(404, '文件不在了，可能被移动或删除');
  const { size, data } = await readPart(hostOf(proj), proj.cwd, path, 0, MAX_READ);
  if (data.subarray(0, 8000).includes(0)) throw new HttpError(415, '这不是文本文件，请到文件里打开');
  return { text: data.toString('utf8').replace(/\ufffd+$/, ''), cut: size > data.length };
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

export function removeProjectDoc(user: UserRow, projectId: number, docId: number): { ok: true } {
  const proj = projectFor(user, projectId);
  if (!q.deleteProjectDoc.run(docId, proj.id).changes) throw new HttpError(404, '这个文档不在看板上了');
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
