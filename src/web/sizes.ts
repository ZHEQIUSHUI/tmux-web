import { store } from './storage';

// How big things were last made with two fingers, kept in this browser only: one size for all conversations, one for
// the project pages, one for the terminal, and one for each document. The normal size is not kept.

const KEY = 'tw:sizes';
/** documents; those of the names below are always kept */
const MANY = 40;
const LASTING = ['chat', 'board', 'term'];

/** [what, how big], the last used at the end */
export type Sizes = [string, number][];

/** What was stored, without what is broken. */
export function parseSizes(raw: string | null): Sizes {
  try {
    const list = JSON.parse(raw ?? '[]');
    return Array.isArray(list) ? list.filter((e) => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && Number.isFinite(e[1]) && e[1] > 0) : [];
  } catch {
    return [];
  }
}

/** With this one as the last used; the documents not used for the longest go. */
export function withSize(list: Sizes, what: string, z: number): Sizes {
  const next = list.filter(([k]) => k !== what);
  if (z !== 1) next.push([what, z]);
  let over = next.filter(([k]) => !LASTING.includes(k)).length - MANY;
  return next.filter(([k]) => LASTING.includes(k) || over-- <= 0);
}

/** How big it was left; 1 if nothing (of use) is stored. */
export function sizeFor(list: Sizes, what: string, min: number, max: number): number {
  const z = list.find(([k]) => k === what)?.[1] ?? 1;
  return z >= min && z <= max ? z : 1;
}

/** A document by where it is, however it was opened; null while that isn't known. `base`: what a relative path starts from. */
export function docName(host: number | undefined, base: string | undefined, path: string, kind: 'doc' | 'diff' = 'doc'): string | null {
  const full = path.startsWith('/') ? path : base ? `${base}/${path}` : '';
  return host === undefined || !full ? null : `${kind}:${host}:${full.replace(/\/(\.?\/)+/g, '/')}`;
}

const watching = new Set<(what: string, z: number, by: unknown) => void>();

export function keptSize(what: string | null | undefined, min: number, max: number): number {
  if (!what) return 1;
  const list = parseSizes(store.get(KEY));
  const z = sizeFor(list, what, min, max);
  if (z !== 1 && list[list.length - 1][0] !== what) store.set(KEY, JSON.stringify(withSize(list, what, z)));
  return z;
}

export function keepSize(what: string | null | undefined, z: number, by?: unknown) {
  if (!what) return;
  const list = withSize(parseSizes(store.get(KEY)), what, z);
  store.set(KEY, list.length ? JSON.stringify(list) : null);
  watching.forEach((f) => f(what, z, by));
}

/** Two of the same are on screen (conversations side by side): the other one follows. `by`: who is told nothing of its own. */
export function followSize(what: string | null | undefined, by: unknown, set: (z: number) => void): () => void {
  const f = (w: string, z: number, from: unknown) => void (w === what && from !== by && set(z));
  if (what) watching.add(f);
  return () => void watching.delete(f);
}
