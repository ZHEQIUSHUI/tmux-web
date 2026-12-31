import { classifyPath, extensionOf } from './attachment';

// What a file is shown as. The ending says what it is meant to be, its first bytes whether it is.

export type DocView = 'image' | 'audio' | 'video' | 'pdf' | 'table' | 'html' | 'docx' | 'xlsx' | 'pptx' | 'text' | 'none';

/** the picture types the server hands out (see IMAGE_TYPES there) */
const SHOWN_IMAGE = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;

/** By the ending alone: what the viewer for it is, before anything is read. */
export function viewOf(path: string): DocView {
  const kind = classifyPath(path);
  const ext = extensionOf(path);
  if (kind === 'image') return SHOWN_IMAGE.test(path) ? 'image' : 'none';
  if (kind === 'audio' || kind === 'video' || kind === 'pdf') return kind;
  if (ext === 'csv' || ext === 'tsv') return 'table';
  if (ext === 'html' || ext === 'htm') return 'html';
  // the same files with macros (never run) or as templates
  const office = /^(doc|xls|ppt|dot|xlt|pot|pps)[xm]$/.test(ext) && ({ d: 'docx', x: 'xlsx', p: 'pptx' } as const)[ext[0] as 'd' | 'x' | 'p'];
  if (office) return office;
  if (kind === 'archive' || kind === 'document' || kind === 'sheet' || kind === 'slides') return 'none';
  return 'text';
}

/** Binary, not text: NUL bytes or many control bytes (judged on the start). */
export function looksBinary(bytes: Uint8Array): boolean {
  const head = bytes.subarray(0, 8000);
  if (utf16(head)) return false;
  if (head.includes(0)) return true;
  let control = 0;
  for (const b of head) if (b < 32 && b !== 9 && b !== 10 && b !== 13 && b !== 12 && b !== 27) control++;
  return control > head.length * 0.05 || decode(head, true) === null;
}
const utf16 = (b: Uint8Array) => (b[0] === 0xff && b[1] === 0xfe ? 'utf-16le' : b[0] === 0xfe && b[1] === 0xff ? 'utf-16be' : null);

/** null: neither UTF-8 nor, as Excel in Chinese writes its CSV, GB18030. */
function decode(bytes: Uint8Array, cut: boolean): string | null {
  const wide = utf16(bytes);
  if (wide) return new TextDecoder(wide).decode(bytes);
  // the last character may be cut in two
  for (let n = 0; n <= (cut ? Math.min(3, bytes.length) : 0); n++) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytes.length - n));
    } catch {
      /* the next */
    }
  }
  for (let n = 0; n <= (cut ? Math.min(3, bytes.length) : 0); n++) {
    try {
      return new TextDecoder('gb18030', { fatal: true }).decode(bytes.subarray(0, bytes.length - n));
    } catch {
      /* the next */
    }
  }
  return null;
}
export const decodeText = (bytes: Uint8Array, cut: boolean): string => decode(bytes, cut) ?? new TextDecoder('utf-8').decode(bytes);

type Sniffed = 'image' | 'media' | 'pdf' | 'zip' | 'text' | 'binary';
export function sniff(b: Uint8Array): Sniffed {
  const at = (i: number, s: string) => [...s].every((c, k) => b[i + k] === c.charCodeAt(0));
  if ((b[0] === 0x89 && at(1, 'PNG')) || (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) || at(0, 'GIF8') || (at(0, 'RIFF') && at(8, 'WEBP')) || at(4, 'ftypavif') || at(4, 'ftypavis') || at(4, 'ftyphei')) return 'image';
  if (at(0, 'BM') && b.subarray(6, 10).every((x) => x === 0)) return 'image';
  // a few bytes before it are allowed
  for (let i = 0; i < Math.min(1024, b.length); i++) if (b[i] === 0x25 && at(i, '%PDF-')) return 'pdf';
  if (at(4, 'ftyp') || at(0, 'ID3') || at(0, 'OggS') || at(0, 'fLaC') || at(0, 'RIFF') || (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf) || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && b[1] !== 0xfe && b[1] !== 0xff)) return 'media';
  if (at(0, 'PK\x03\x04')) return 'zip';
  if (looksBinary(b)) return 'binary';
  return 'text';
}

const NAMES: Partial<Record<Sniffed, string>> = { image: '图片', media: '音频或视频', pdf: 'PDF', zip: '压缩格式的文件', text: '文字' };

/** How to show a file, from its name and its first bytes. `note`: they don't agree. */
export function pickView(path: string, head: Uint8Array): { view: DocView; note: string } {
  const want = viewOf(path);
  const ext = extensionOf(path);
  const is = sniff(head);
  const say = (what?: string) => `文件名是 .${ext}，内容${what ? `其实是${what}` : '却不是这种格式'}。`;
  if (!head.length) return { view: 'text', note: '' };
  if (want === 'none') return { view: 'none', note: '' };
  if (want === 'image') {
    if (is === 'image' || (ext === 'svg' && is === 'text' && /<svg[\s>]/i.test(decodeText(head, true)))) return { view: 'image', note: '' };
  } else if (want === 'audio' || want === 'video') {
    // too many kinds to know them all: the player says so when it can't
    if (is === 'media' || is === 'binary') return { view: want, note: '' };
  } else if (want === 'docx' || want === 'xlsx' || want === 'pptx') {
    // one with a password is not a zip: the viewer says so
    if (is === 'zip' || (head[0] === 0xd0 && head[1] === 0xcf)) return { view: want, note: '' };
  } else if (want === 'pdf') {
    if (is === 'pdf') return { view: 'pdf', note: '' };
  } else if (is === 'text') return { view: want, note: '' };
  else return { view: 'none', note: NAMES[is] && ext ? say(NAMES[is]) : '' };
  return is === 'text' ? { view: 'text', note: say('文字') } : { view: 'none', note: say(NAMES[is]) };
}

export const MAX_ROWS = 500;
export const MAX_COLS = 60;

/** CSV as Excel and others write it: quoted cells may hold separators, line breaks and "" for ". */
export function parseTable(text: string, tab: boolean): { rows: string[][]; more: boolean; wide: boolean } {
  const first = text.slice(0, text.search(/[\r\n]/) >>> 0).replace(/"[^"]*"/g, '');
  const count = (c: string) => first.split(c).length;
  const sep = tab ? '\t' : [',', ';', '\t'].reduce((a, b) => (count(b) > count(a) ? b : a));
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let wide = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const endCell = () => {
    if (row.length < MAX_COLS) row.push(cell);
    else wide = true;
    cell = '';
  };
  const endRow = () => {
    endCell();
    if (row.length > 1 || row[0].trim()) rows.push(row);
    row = [];
  };
  while (i < text.length && rows.length < MAX_ROWS) {
    if (text[i] === '"' && !cell) {
      i++;
      for (;;) {
        const q = text.indexOf('"', i);
        if (q < 0) {
          cell += text.slice(i);
          i = text.length;
          break;
        }
        cell += text.slice(i, q);
        i = q + 1;
        if (text[i] !== '"') break;
        cell += '"';
        i++;
      }
      continue;
    }
    const c = text[i++];
    if (c === sep) endCell();
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i] === '\n') i++;
      endRow();
    } else cell += c;
  }
  if (i >= text.length && rows.length < MAX_ROWS && (cell || row.length)) endRow();
  return { rows, more: i < text.length && !!text.slice(i).trim(), wide };
}

/** An HTML file to look at: nothing runs (the frame's sandbox) and nothing is fetched from anywhere. */
export const quietHtml = (html: string) =>
  `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; media-src data:; font-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"><meta name="viewport" content="width=device-width">${html.replace(/^\ufeff?\s*<!doctype[^>]*>/i, '')}`;
