// The directory a project works in: one made for it, or one that is there.
import type { HostRow, UserRow } from './db.js';
import { dirName, SOME_DIR } from './dir-name.js';
import { getHost } from './host.js';
import { HttpError } from './http.js';
import { projectsOn } from './project-folder.js';

export interface NewDir {
  parent?: string;
  name?: string;
}
/** What the page shows before anything is made. */
export interface DirLook {
  path: string;
  /** new: the name was taken, so it has another. There already: other projects that work in it */
  taken?: string;
  parentMissing?: boolean;
  missing?: boolean;
  shared?: string[];
  /** a member can have a branch of its own there */
  git?: boolean;
  /** it can't be used, and why */
  error?: string;
}

/** $1 → p, absolute; and in a name, how to see that it is taken. */
const AT = `export LC_ALL=C
cd "$HOME" || exit 1
p=$1; case $p in "~") p=$HOME;; "~/"*) p="$HOME/\${p#??}";; /*) ;; *) p="$HOME/$p";; esac
there() { [ -e "$1" ] || [ -L "$1" ]; }
`;
/** $1 the folder it goes into, $2 its name. */
const LOOK_NEW = `${AT}if [ -d "$p" ]; then
  top=$(cd -- "$p" 2>/dev/null && pwd -P) || { echo DENIED; exit 0; }
  [ -w "$top" ] || { echo DENIED; exit 0; }
  top=\${top%/}; n=$2; i=2
  while there "$top/$n"; do n="$2-$i"; i=$((i + 1)); done
  printf 'OK\\n%s\\n' "$top/$n"
elif there "$p"; then echo FILE
else printf 'NONE\\n%s\\n' "\${p%/}/$2"; fi`;
/** The same, and makes it: only what wasn't there. Says all it made, the last one first. */
const MAKE = `${AT}made=
undo() { printf '%s\\n' "$made" | while IFS= read -r d; do [ -n "$d" ] && rmdir -- "$d" 2>/dev/null; done; }
if [ ! -d "$p" ]; then
  q=\${p%/}
  while [ -n "$q" ] && [ "$q" != / ] && ! there "$q"; do made="$made$q
"; q=$(dirname -- "$q"); done
  e=$(mkdir -p -- "$p" 2>&1) || { undo; printf 'ERR\\n%s\\n' "$e"; exit 0; }
fi
top=$(cd -- "$p" 2>&1 && pwd -P) || { undo; printf 'ERR\\nPermission denied\\n'; exit 0; }
top=\${top%/}; n=$2; i=2
until e=$(mkdir -- "$top/$n" 2>&1); do
  there "$top/$n" || { undo; printf 'ERR\\n%s\\n' "$e"; exit 0; }
  n="$2-$i"; i=$((i + 1))
done
printf 'OK\\n%s\\n%s' "$top/$n" "$made"`;
/** Each only when nothing is in it. */
const UNMAKE = `for d in "$@"; do rmdir -- "$d" 2>/dev/null || break; done
if [ -d "$1" ]; then echo LEFT; fi`;
/** $1 a directory, then where the projects are that may share it. */
const LOOK_AT = `${AT}[ -d "$p" ] || { if there "$p"; then echo FILE; else printf 'NONE\\n%s\\n' "$p"; fi; exit 0; }
real() { case $1 in "~") r=$HOME;; "~/"*) r="$HOME/\${1#??}";; *) r=$1;; esac; (cd -- "$r" 2>/dev/null && pwd -P) || echo; }
top=$(real "$p"); [ -n "$top" ] || { echo DENIED; exit 0; }
printf 'OK\\n%s\\n' "$top"
if git -C "$top" rev-parse --verify -q HEAD >/dev/null 2>&1; then echo git; else echo; fi
shift; for d in "$@"; do real "$d"; done`;

function clean(dir: unknown): string {
  const s = String(dir ?? '').trim() || '~/workspace';
  // eslint-disable-next-line no-control-regex
  if (s.length > 1000 || /[\x00-\x1f\x7f]/.test(s)) throw new HttpError(400, '目录名里有不能用的字符，或者太长');
  return s;
}
const nameOf = (raw: unknown) => dirName(String(raw ?? '')) || SOME_DIR;

async function ask(host: HostRow, script: string, args: string[]): Promise<string[]> {
  const h = getHost(host.id);
  if (!h) throw new HttpError(409, '设备不在了');
  try {
    return (await h.shText(script, args)).split('\n');
  } catch (e: any) {
    throw new HttpError(502, `连不上「${host.name}」：${String(e?.message || e).slice(0, 200)}`);
  }
}
const DENIED = '没有权限';
const why = (e: string) =>
  /permission denied|not permitted/i.test(e) ? DENIED : /read-only/i.test(e) ? '那里是只读的' : /no space|quota/i.test(e) ? '磁盘满了' : /not a directory|file exists/i.test(e) ? '上级目录里有一段不是文件夹' : e.trim().slice(0, 200) || '原因不明';

export async function lookAtNew(host: HostRow, want: NewDir): Promise<DirLook> {
  const parent = clean(want.parent);
  const name = nameOf(want.name);
  const [is, path = ''] = await ask(host, LOOK_NEW, [parent, name]);
  if (is === 'DENIED') return { path: '', error: `${DENIED}在这个上级目录里新建` };
  if (is === 'FILE') return { path: '', error: '上级目录是一个文件，不是文件夹' };
  return { path, ...(is === 'NONE' ? { parentMissing: true } : path.endsWith(`/${name}`) ? {} : { taken: name }) };
}

export async function lookAtDir(user: UserRow, host: HostRow, dir: string): Promise<DirLook> {
  const near = projectsOn(host.id);
  const [is, path = '', git, ...dirs] = await ask(host, LOOK_AT, [clean(dir), ...near.map((p) => p.cwd)]);
  if (is === 'DENIED') return { path: '', error: `${DENIED}打开这个目录` };
  if (is === 'FILE') return { path: '', error: '这是一个文件，不是文件夹' };
  if (is === 'NONE') return { path, missing: true };
  const here = near.filter((_, i) => dirs[i] === path).sort((a, b) => Number(b.owner_id === user.id) - Number(a.owner_id === user.id) || a.id - b.id);
  return { path, git: git === 'git', shared: [...new Set(here.map((p) => (p.owner_id === user.id ? `「${p.name}」` : '别人的项目')))] };
}

/** Makes it, never one that is there. `undo` takes away what was made, as far as it is still empty; false: something is left. */
export async function makeDir(host: HostRow, want: NewDir): Promise<{ path: string; undo: () => Promise<boolean> }> {
  const [is, path = '', ...above] = await ask(host, MAKE, [clean(want.parent), nameOf(want.name)]);
  if (is !== 'OK' || !path) throw new HttpError(400, `目录没有建成，项目没有创建：${why([path, ...above].join('\n'))}`);
  return { path, undo: () => ask(host, UNMAKE, [path, ...above.filter(Boolean)]).then((o) => o[0] !== 'LEFT', () => false) };
}
