/** What a paste brings besides text; a DataTransfer, or a stand-in in tests. */
export interface Pasted {
  files: ArrayLike<File>;
  getData(type: string): string;
}

const plain = (s: string) => s.normalize('NFC').trim();
const lastPart = (s: string) => {
  try {
    s = decodeURIComponent(s);
  } catch {
    /* a % that is just a % */
  }
  return plain(s.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '');
};

/**
 * The files to upload from a paste; none: let the text go in as usual.
 * Word, Excel and web pages put a picture of the copied text beside the text: the text is what was meant.
 * A copied file comes with its name as text, a copied web image with its address: there the file is meant.
 */
export function pastedFiles(d: Pasted | null | undefined): File[] {
  const files = Array.from(d?.files ?? []);
  if (!files.length) return [];
  const lines = d!.getData('text/plain').split(/[\r\n]+/).map(plain).filter(Boolean);
  if (!lines.length) return files;
  const names = new Set(files.map((f) => plain(f.name)));
  if (lines.every((l) => names.has(l) || names.has(lastPart(l)))) return files;
  const image = files.every((f) => f.type.startsWith('image/'));
  if (image && lines.length === 1 && /^(https?|data|blob|file):\S+$/i.test(lines[0]) && /<img\b/i.test(d!.getData('text/html') || '<img')) return files;
  return [];
}
