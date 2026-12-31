// Which folder in its directory a project keeps its files in. Several may work in the same directory: the oldest
// has .tw-project, each other one its own. Decided once and kept, whatever comes or goes later.
import { type HostRow, type ProjectRow, q } from './db.js';
import { getHost } from './host.js';

export const FIRST = '.tw-project';

/** Its folder, by name. Before that is decided: the first one's (nothing is written or read until it is). */
export const folderOf = (proj: ProjectRow) => proj.doc_dir || q.projectById.get(proj.id)?.doc_dir || FIRST;

/** The same machine can be there twice, for two accounts or under two names. */
const machineOf = (h: HostRow | undefined) => (!h ? '' : h.kind === 'local' ? 'local' : `${h.address}:${h.port}`);
export function projectsOn(hostId: number): ProjectRow[] {
  const machine = machineOf(q.hostById.get(hostId));
  return q.projectsAll.all().filter((p) => p.host_id === hostId || machineOf(q.hostById.get(p.host_id)) === machine);
}
/** The other projects on its machine. */
export const neighboursOf = (proj: ProjectRow) => projectsOn(proj.host_id).filter((p) => p.id !== proj.id);

/** $1: how many names follow, then the directories. First which names are taken in the first directory, then where each really is. */
const LOOK = `real() { case $1 in "~") r=$HOME;; "~/"*) r="$HOME/\${1#??}";; *) r=$1;; esac; (cd "$r" 2>/dev/null && pwd -P) || printf '%s\\n' "\${r%/}"; }
n=$1; shift
names=; i=0; while [ $i -lt $n ]; do names="$names $1"; shift; i=$((i + 1)); done
d=$(real "$1")
for f in $names; do { [ -e "$d/$f" ] || [ -L "$d/$f" ]; } && printf '%s ' "$f"; done
echo
for p in "$@"; do real "$p"; done`;

let last: Promise<unknown> = Promise.resolve();
/** Decides, if it isn't yet; throws when its machine is needed for that and can't be asked. One at a time. */
export function settleFolder(projectId: number): Promise<string> {
  const known = q.projectById.get(projectId)?.doc_dir;
  if (known) return Promise.resolve(known);
  const next = last.then(() => decide(projectId));
  last = next.catch(() => {});
  return next;
}

async function decide(projectId: number): Promise<string> {
  const proj = q.projectById.get(projectId);
  if (!proj) throw new Error('项目不在了');
  if (proj.doc_dir) return proj.doc_dir;
  const others = neighboursOf(proj);
  let name = FIRST;
  if (others.length) {
    const host = getHost(proj.host_id);
    if (!host) throw new Error('项目所在的设备不在了');
    // (an id is used again after the last project was deleted: what that one left behind is not taken over)
    const names = [`${FIRST}-${proj.id}`, ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${FIRST}-${proj.id}-${n}`)];
    const [there, own, ...dirs] = (await host.shText(LOOK, [String(names.length), ...names, proj.cwd, ...others.map((p) => p.cwd)])).split('\n');
    const here = others.filter((_, i) => dirs[i] === own);
    const older = here.some((p) => p.created_at < proj.created_at || (p.created_at === proj.created_at && p.id < proj.id));
    const taken = new Set([...there.trim().split(' '), ...here.map((p) => p.doc_dir)]);
    if (older || here.some((p) => p.doc_dir === FIRST)) name = names.find((n) => !taken.has(n)) ?? `${FIRST}-${proj.id}-${Date.now().toString(36)}`;
  }
  q.setDocDir.run(name, proj.id);
  return name;
}

/** A new project, whose machine may be away just now: then a folder that nobody else can have. */
export async function newFolder(projectId: number): Promise<void> {
  await settleFolder(projectId).catch(() => q.setDocDir.run(`${FIRST}-${projectId}-${Date.now().toString(36)}`, projectId));
}
