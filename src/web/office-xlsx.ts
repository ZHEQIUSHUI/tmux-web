import { MAX_COLS, MAX_ROWS } from './doc-kind';
import { kid, kids, type OfficeFile, type Sheet, type Zip } from './office-zip';

const MAX_SHEETS = 60;
const unescape = (s: string) =>
  s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (m, x, d, n) => (x || d ? String.fromCodePoint(Math.min(0x10ffff, x ? parseInt(x, 16) : Number(d))) : (({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }) as any)[n] ?? m));
const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
/** the words of <si> or <is>; how they are read out (<rPh>) is left away */
const words = (xml: string) => {
  let out = '';
  for (const m of xml.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, '').matchAll(/<(?:\w+:)?t(?:\s[^>]*)?>([^<]*)<\//g)) out += m[1];
  return unescape(out).replace(/_x([0-9A-F]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
};
/** "AB12" → 27 */
export const column = (ref: string) => [...ref.replace(/[^A-Z].*$/, '')].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;

const BUILT_IN: Record<number, string> = { 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%', 14: 'yyyy/m/d', 15: 'yyyy/m/d', 16: 'm/d', 17: 'yyyy/m', 18: 'h:mm', 19: 'h:mm:ss', 20: 'h:mm', 21: 'h:mm:ss', 22: 'yyyy/m/d h:mm', 31: 'yyyy年m月d日', 45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mm:ss', 57: 'yyyy年m月', 58: 'm月d日' };

/** A number as its format shows it: the common ones (dates, percent, decimals, thousands, currency). */
export function formatted(v: number, format: string, from1904 = false): string {
  const parts = format.split(';');
  const f = (v < 0 && parts[1] ? parts[1] : v === 0 && parts[2] ? parts[2] : parts[0]).replace(/\[\$([^\]-]*)(?:-[^\]]*)?\]/g, '"$1"').replace(/\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, '').replace(/_./g, '').replace(/\*./g, '');
  const bare = f.replace(/"[^"]*"|\\./g, '');
  if (/^general$/i.test(bare.trim()) || !bare.trim() || bare.includes('@')) return String(Number(v.toPrecision(11)));
  if (/[ymdhs]/i.test(bare)) return dateText(v, f, from1904);
  const m = /[#0?][#0?,]*(?:\.([#0?]+))?/.exec(bare);
  if (!m || /E[+-]/i.test(bare) || bare.includes('/')) return String(Number(v.toPrecision(11)));
  const most = Math.min(m[1]?.length ?? 0, 12);
  const least = Math.min((m[1] ?? '').replace(/[^0]/g, '').length, most);
  const n = Math.abs(v) * (bare.includes('%') ? 100 : 1);
  const digits = n.toLocaleString('en-US', { useGrouping: m[0].includes(','), minimumFractionDigits: least, maximumFractionDigits: most, minimumIntegerDigits: Math.max(1, Math.min(20, /^[#,?]*(0*)/.exec(m[0].replace(/,/g, ''))![1].length)) });
  const lit = (s: string) => s.replace(/"([^"]*)"|\\(.)/g, (_, a, b) => a ?? b);
  const at = f.search(/[#0?]/);
  const end = at + /^[#0?,.]+/.exec(f.slice(at))![0].length;
  return (v < 0 && !parts[1] ? '-' : '') + lit(f.slice(0, at)) + digits + lit(f.slice(end));
}
function dateText(v: number, f: string, from1904: boolean): string {
  // day 60 of 1900 never was: later days are one ahead
  const ms = Math.round((v + (from1904 ? 1462 : v < 60 ? 1 : 0) - 25569) * 86400) * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(v);
  const two = (n: number, s: string) => (s.length > 1 ? String(n).padStart(2, '0') : String(n));
  const pm = /am\/pm|上午/i.test(f);
  let minute = false; // m after h or before s is minutes
  return f.replace(/"([^"]*)"|\\(.)|\[(h+)\]|am\/pm|a\/p|上午\/下午|y+|m+|d+|h+|s+(?:\.0+)?|a{3,}/gi, (t, lit, one, total, at) => {
    if (lit !== undefined) return lit;
    if (one !== undefined) return one;
    if (total) return ((minute = true), String(Math.floor(v * 24 + 1e-9)));
    const k = t[0].toLowerCase();
    if (/^(am\/pm|a\/p|上午)/i.test(t)) return d.getUTCHours() < 12 ? (t[0] === '上' ? '上午' : 'AM') : t[0] === '上' ? '下午' : 'PM';
    if (k === 'a') return `${t.length > 3 ? '星期' : ''}${'日一二三四五六'[d.getUTCDay()]}`;
    if (k === 'y') return t.length > 2 ? String(d.getUTCFullYear()) : two(d.getUTCFullYear() % 100, 'yy');
    if (k === 'h') return ((minute = true), two(pm ? d.getUTCHours() % 12 || 12 : d.getUTCHours(), t));
    if (k === 's') return two(d.getUTCSeconds(), t.split('.')[0]);
    if (k === 'd') return t.length > 2 ? `周${'日一二三四五六'[d.getUTCDay()]}` : two(d.getUTCDate(), t);
    if (minute || /^[^a-z]*s/i.test(f.slice(at + t.length).replace(/"[^"]*"/g, ''))) return ((minute = false), two(d.getUTCMinutes(), t));
    return t.length > 2 ? `${d.getUTCMonth() + 1}月` : two(d.getUTCMonth() + 1, t);
  });
}

export function readBook(zip: Zip): OfficeFile {
  const at = zip.names.find((n) => /^xl\/workbook\d*\.xml$/.test(n));
  const book = at ? zip.xml(at) : null;
  if (!at || !book) throw new Error('damaged');
  const rels = zip.rels(at);
  const part = (type: string) => [...rels.values()].find((r) => r.type === type)?.to ?? '';
  const shared: string[] = [];
  for (const m of zip.text(part('sharedStrings')).matchAll(/<(?:\w+:)?si\s*\/>|<(?:\w+:)?si(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?si>/g)) shared.push(words(m[1] ?? ''));
  const styles = zip.xml(part('styles'));
  const own = new Map(kids(kid(styles, 'numFmts'), 'numFmt').map((f) => [Number(f.getAttribute('numFmtId')), f.getAttribute('formatCode') || '']));
  const formats = kids(kid(styles, 'cellXfs'), 'xf').map((x) => {
    const id = Number(x.getAttribute('numFmtId') || 0);
    return own.get(id) ?? BUILT_IN[id] ?? '';
  });
  const from1904 = /^(1|true)$/.test(kid(book, 'workbookPr')?.getAttribute('date1904') || '');

  const sheets: Sheet[] = [];
  let hidden = 0;
  for (const s of kids(kid(book, 'sheets'), 'sheet')) {
    if (s.getAttribute('state') && s.getAttribute('state') !== 'visible') {
      hidden++;
      continue;
    }
    if (sheets.length >= MAX_SHEETS) break;
    const id = [...Array(s.attributes.length).keys()].map((i) => s.attributes.item(i)!).find((a) => a.localName === 'id' && a.prefix)?.value ?? '';
    const r = rels.get(id);
    sheets.push({ name: s.getAttribute('name') || `Sheet${sheets.length + 1}`, ...(r?.type === 'worksheet' ? readSheet(zip.text(r.to), shared, formats, from1904) : { rows: [], numbers: [], merges: [], more: false, wide: false }) });
  }
  if (!sheets.length) throw new Error('damaged');
  return { kind: 'xlsx', sheets, hidden };
}

/** Read row by row from the text (as a tree, a big sheet would take very long), up to what is shown. */
export function readSheet(xml: string, shared: string[], formats: string[], from1904: boolean): Omit<Sheet, 'name'> {
  const rows: string[][] = [];
  const numbers: number[] = [];
  let more = false;
  let wide = false;
  let last = 0;
  for (const m of xml.matchAll(/<(?:\w+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g)) {
    const no = Number(attr(m[1], 'r')) || last + 1;
    last = no;
    const row: string[] = [];
    let col = -1;
    for (const c of (m[2] ?? '').matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
      const ref = attr(c[1], 'r');
      col = ref ? column(ref) : col + 1;
      const text = c[2] ? cellText(c[1], c[2], shared, formats, from1904) : '';
      if (!text) continue;
      if (col >= MAX_COLS || col < 0) {
        wide = true;
        continue;
      }
      while (row.length < col) row.push('');
      row[col] = text;
    }
    if (!row.length) continue;
    if (rows.length >= MAX_ROWS) {
      more = true;
      break;
    }
    rows.push(row);
    numbers.push(no);
  }
  const merges: Sheet['merges'] = [];
  for (const m of xml.matchAll(/<(?:\w+:)?mergeCell\s[^>]*?ref="([A-Z]+)(\d+):([A-Z]+)(\d+)"/g)) {
    const [c0, c1] = [column(m[1]), Math.min(column(m[3]), MAX_COLS - 1)];
    // only the rows that are there
    const r0 = numbers.indexOf(Number(m[2]));
    if (r0 < 0 || c0 > c1) continue;
    let n = 1;
    while (r0 + n < numbers.length && numbers[r0 + n] <= Number(m[4])) n++;
    merges.push([r0, c0, n, c1 - c0 + 1]);
    if (merges.length > 2000) break;
  }
  return { rows, numbers, merges, more, wide };
}
function cellText(tag: string, body: string, shared: string[], formats: string[], from1904: boolean): string {
  const type = attr(tag, 't') ?? 'n';
  if (type === 'inlineStr') return words(body);
  const v = /<(?:\w+:)?v(?:\s[^>]*)?>([^<]*)<\//.exec(body)?.[1];
  if (!v) return ''; // (a formula nobody has worked out yet)
  if (type === 's') return shared[Number(v)] ?? '';
  if (type === 'b') return v === '1' ? 'TRUE' : 'FALSE';
  if (type !== 'n') return unescape(v);
  const n = Number(v);
  return Number.isFinite(n) ? formatted(n, formats[Number(attr(tag, 's') || 0)] || 'General', from1904) : v;
}
