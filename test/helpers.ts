import fs from 'node:fs';
import path from 'node:path';

/** This test file's throwaway directory, with its DATA_DIR and HOME: made by scripts/test-guard.mjs before anything is imported. */
export const tmp = path.dirname(process.env.DATA_DIR!);

export function writeLines(name: string, lines: unknown[]): string {
  const f = path.join(tmp, name);
  fs.writeFileSync(f, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  return f;
}

/** Claude Code log records, as they appear in ~/.claude/projects/*.jsonl */
export const cc = {
  user: (content: unknown, extra: Record<string, unknown> = {}) => ({ type: 'user', message: { role: 'user', content }, origin: { kind: 'human' }, promptSource: 'typed', ...extra }),
  assistant: (content: unknown[], extra: Record<string, unknown> = {}) => ({ type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', content }, ...extra }),
};
