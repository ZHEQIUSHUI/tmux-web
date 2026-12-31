// Files a person adds to a message. A session's own go straight to its host; those for a project wait here
// until the message is sent, since only then it is known who gets them, and on which machines.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import type { Host } from './host.js';
import { HttpError } from './http.js';

const DIR = path.join(config.dataDir, 'attach');
const KEEP = 24 * 3600_000;
const MOST = 10;

/** A plain file name: no paths, no leading dots, nothing the shell or an agent could misread. */
export const plainName = (raw: string) =>
  raw.split(/[\\/]/).pop()!.replace(/[^\w.\-\u4e00-\u9fff]+/g, '_').replace(/^\.+/, '').slice(-80) || 'file';

let last = 0;
/** `<time>-<name>`. No two get the same second: pasted screenshots are all called image.png. */
export function uploadName(base: string): string {
  last = Math.max(Date.now(), last + 1000);
  return `${new Date(last).toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${base}`;
}

/**
 * Into the session's working directory, so the agent may read it without asking. A self-ignoring
 * .tmux-web/.gitignore keeps uploads out of git without spawning git here: it must not sit between
 * receiving a file and answering (large/worktree repos can be slow). Returns the absolute path.
 */
export async function putUpload(host: Host, cwd: string, name: string, data: Buffer): Promise<string> {
  const out = await host.sh(
    `d="$1/.tmux-web/uploads" && mkdir -p "$d" || exit 1; ` +
      `[ -e "$1/.tmux-web/.gitignore" ] || printf '*\\n' > "$1/.tmux-web/.gitignore" || exit 1; ` +
      `f="$d/$2" && cat > "$f" || exit 1; printf '%s' "$f"`,
    [cwd, name],
    data,
    60000,
  );
  return out.toString();
}

/** Messages that were never sent leave their files behind. */
function sweep(): void {
  for (const d of fs.readdirSync(DIR)) {
    const p = path.join(DIR, d);
    try {
      if (Date.now() - fs.statSync(p).mtimeMs > KEEP) fs.rmSync(p, { recursive: true, force: true });
    } catch {
      /* gone already */
    }
  }
}

/** Keeps a file for a message to this project. The id only works for the same person and project. */
export function holdFile(project: number, user: number, raw: string, data: Buffer): { id: string; name: string; size: number } {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  sweep();
  const name = plainName(raw);
  const id = crypto.randomBytes(12).toString('hex');
  const dir = path.join(DIR, `${project}-${user}-${id}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, uploadName(name)), data, { mode: 0o600 });
  return { id, name, size: data.length };
}

export interface HeldFile {
  /** the name it gets at the members' */
  file: string;
  name: string;
  data: Buffer;
}

/** They stay after sending: the same message sent again after a lost answer finds them, under the same names. */
export function heldFiles(project: number, user: number, ids: unknown): HeldFile[] {
  if (ids === undefined || ids === null) return [];
  if (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string' && /^[0-9a-f]{24}$/.test(x))) throw new HttpError(400, '附件无效');
  if (ids.length > MOST) throw new HttpError(400, `一次最多带 ${MOST} 个附件`);
  return [...new Set(ids as string[])].map((id) => {
    const dir = path.join(DIR, `${project}-${user}-${id}`);
    let file: string | undefined;
    try {
      file = fs.readdirSync(dir)[0];
    } catch {
      /* swept, or never there */
    }
    if (!file) throw new HttpError(400, '附件已过期，请移除后重新添加');
    return { file, name: file.replace(/^\d{14}-/, ''), data: fs.readFileSync(path.join(dir, file)) };
  });
}

/**
 * The text with its files, as links the conversation shows as cards. Never at the very start as a bare
 * path or "!": agents take those for a command.
 */
export function withFiles(text: string, files: { name: string; path: string }[]): string {
  const links = files.map((f) => `[${f.name}](${/[\s()]/.test(f.path) ? `<${f.path}>` : f.path})`);
  return [text, links.join('\n')].filter(Boolean).join('\n\n');
}
