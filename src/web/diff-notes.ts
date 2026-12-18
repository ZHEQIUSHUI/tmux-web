import { store } from './storage';

export interface DiffLine {
  idx: number;
  kind: 'hunk' | 'add' | 'del' | 'ctx' | 'meta';
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface DiffNote {
  id: string;
  file: string;
  startLine: number;
  endLine: number;
  side: 'new' | 'old';
  snippet: string;
  comment: string;
  resolved?: boolean;
  at: number;
}

const SKIP_HEADER = /^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename (from|to) )/;
const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Parse unified git diff text into structured lines with real old/new line numbers. */
export function parseDiffLines(raw: string): DiffLine[] {
  const out: DiffLine[] = [];
  let oldN = 0;
  let newN = 0;
  let idx = 0;
  for (const line of raw.split('\n')) {
    if (SKIP_HEADER.test(line)) continue;
    const hm = HUNK_RE.exec(line);
    if (hm) {
      oldN = Number(hm[1]);
      newN = Number(hm[2]);
      out.push({ idx: idx++, kind: 'hunk', text: line });
      continue;
    }
    if (line.startsWith('\\')) {
      out.push({ idx: idx++, kind: 'meta', text: line });
      continue;
    }
    if (line.startsWith('+')) {
      out.push({ idx: idx++, kind: 'add', newLine: newN++, text: line });
    } else if (line.startsWith('-')) {
      out.push({ idx: idx++, kind: 'del', oldLine: oldN++, text: line });
    } else if (oldN > 0 || newN > 0) {
      out.push({ idx: idx++, kind: 'ctx', oldLine: oldN++, newLine: newN++, text: line });
    } else if (line) {
      out.push({ idx: idx++, kind: 'ctx', text: line });
    }
  }
  return out;
}

const storageKey = (key: string) => `tw:diff-notes:${key}`;

export function readDiffNotes(key: string): DiffNote[] {
  const raw = store.get(storageKey(key));
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter(
      (n): n is DiffNote =>
        !!n &&
        typeof n.id === 'string' &&
        typeof n.file === 'string' &&
        typeof n.startLine === 'number' &&
        typeof n.endLine === 'number' &&
        (n.side === 'new' || n.side === 'old') &&
        typeof n.comment === 'string',
    );
  } catch {
    return [];
  }
}

export function writeDiffNotes(key: string, notes: DiffNote[]): void {
  store.set(storageKey(key), notes.length ? JSON.stringify(notes) : null);
}

/** Build a structured multi-file review prompt from unresolved diff annotations. */
export function formatDiffNotesPrompt(notes: DiffNote[]): string {
  const active = notes.filter((n) => !n.resolved && n.comment.trim());
  if (!active.length) return '';
  const blocks = active.map((n, i) => {
    const span = n.startLine === n.endLine ? `${n.startLine}` : `${n.startLine}-${n.endLine}`;
    const sideTag = n.side === 'old' ? '（删除行）' : '';
    const loc = `\`${n.file}:${span}\`${sideTag}`;
    const snipLines = n.snippet
      .split('\n')
      .map((l) => l.trimEnd())
      .filter(Boolean)
      .slice(0, 4);
    const quote = snipLines.length ? '\n' + snipLines.map((l) => `   > ${l.slice(0, 140)}`).join('\n') : '';
    return `${i + 1}. ${loc}${quote}\n   批注：${n.comment.trim()}`;
  });
  return `请根据以下 diff 批注进行修改：\n\n${blocks.join('\n\n')}`;
}
