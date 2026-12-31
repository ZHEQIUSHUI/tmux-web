import { DOMParser } from '@xmldom/xmldom';
import { unzipSync } from 'fflate';

export interface Sheet {
  name: string;
  /** what is shown of each cell */
  rows: string[][];
  /** the row numbers of `rows`, from 1 (empty rows are left out of the file) */
  numbers: number[];
  /** [row, column, rows, columns], counted within `rows` */
  merges: [number, number, number, number][];
  more: boolean;
  wide: boolean;
}
export interface Run {
  text: string;
  size: number;
  color?: string;
  bold?: boolean;
  italic?: boolean;
  under?: boolean;
}
export interface Para {
  runs: Run[];
  align?: string;
  bullet?: string;
  left: number;
  hang: number;
  before: number;
  line: number;
}
export interface Item {
  x: number;
  y: number;
  w: number;
  h: number;
  turn?: number;
  flip?: string;
  fill?: string;
  line?: string;
  lineW?: number;
  /** its outline, drawn in a box of `box` */
  path?: string;
  box?: [number, number];
  round?: string;
  image?: string;
  /** left, top, right, bottom: parts cut off the picture, 0–1 */
  crop?: number[];
  paras?: Para[];
  pad?: number[];
  anchor?: string;
  table?: { cols: number[]; rows: { h: number; cells: { paras: Para[]; fill?: string; cs: number; rs: number; lines: string[] }[] }[] };
  note?: string;
}
export interface Deck {
  kind: 'pptx';
  w: number;
  h: number;
  slides: { bg: string; items: Item[] }[];
  images: Record<string, { type: string; bytes: Uint8Array }>;
  total: number;
}
export type OfficeFile = { kind: 'docx'; html: string } | { kind: 'xlsx'; sheets: Sheet[]; hidden: number } | Deck;

const EACH = 120 * 1024 * 1024;
const ALL = 300 * 1024 * 1024;
const MANY = 20_000;

export interface Zip {
  names: string[];
  files: Record<string, Uint8Array>;
  text: (name: string) => string;
  xml: (name: string) => Element | null;
  /** what a part refers to: id → file in the zip ('' when it is outside) */
  rels: (name: string) => Map<string, { to: string; type: string }>;
}

/** Unpacks what is needed (words and pictures: no macros, no embedded files), refusing what grows too big. */
export function openZip(bytes: Uint8Array): Zip {
  let sum = 0;
  let n = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter: (f) => {
        if (!/\.(xml|rels|png|jpe?g|gif|bmp|webp|svg)$/i.test(f.name) || /(^|\/)(embeddings|activeX|customXml)\//i.test(f.name)) return false;
        sum += f.originalSize;
        if (++n > MANY || f.originalSize > EACH || sum > ALL) throw new Error('too big');
        return true;
      },
    });
  } catch (e: any) {
    throw new Error(e?.message === 'too big' ? 'too big' : 'damaged');
  }
  const text = (name: string) => (files[name] ? new TextDecoder(files[name][0] === 0xff ? 'utf-16le' : 'utf-8').decode(files[name]) : '');
  const parsed = new Map<string, Element | null>();
  const xml = (name: string) => {
    if (!parsed.has(name)) {
      const t = text(name);
      // a DOCTYPE has no place in these files; entities could grow without end
      parsed.set(name, t && !/<!DOCTYPE/i.test(t.slice(0, 2000)) ? (new DOMParser({ onError: () => {}, errorHandler: () => {} } as any).parseFromString(t.replace(/^\ufeff/, ''), 'text/xml')?.documentElement as unknown as Element) ?? null : null);
    }
    return parsed.get(name)!;
  };
  const rels = (name: string) => {
    const cut = name.lastIndexOf('/');
    const out = new Map<string, { to: string; type: string }>();
    for (const r of kids(xml(`${name.slice(0, cut)}/_rels/${name.slice(cut + 1)}.rels`), 'Relationship')) {
      const to = r.getAttribute('Target') || '';
      const outside = r.getAttribute('TargetMode') === 'External';
      out.set(r.getAttribute('Id') || '', { to: outside ? '' : resolve(name.slice(0, cut), to), type: (r.getAttribute('Type') || '').split('/').pop()! });
    }
    return out;
  };
  return { names: Object.keys(files), files, text, xml, rels };
}
function resolve(dir: string, to: string): string {
  if (to[0] === '/') return to.slice(1);
  const at = dir.split('/').filter(Boolean);
  for (const p of to.split('/')) p === '..' ? at.pop() : p !== '.' && at.push(p);
  return at.join('/');
}

/** Children by their name without prefix. */
export function kids(e: Element | null | undefined, name?: string): Element[] {
  const out: Element[] = [];
  for (let c = e?.firstChild as any; c; c = c.nextSibling) if (c.nodeType === 1 && (!name || c.localName === name)) out.push(c);
  return out;
}
/** kid(e, 'spPr', 'xfrm'): down a path. */
export function kid(e: Element | null | undefined, ...path: string[]): Element | undefined {
  let at: Element | undefined = e ?? undefined;
  for (const p of path) at = kids(at, p)[0];
  return at;
}
