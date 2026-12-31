// (used by the page too, to show the name while it is typed)

/** A folder's name out of a project's: letters of any language, digits, and - _ . inside. '' when nothing is left. */
export function dirName(raw: string): string {
  const clean = raw
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+/, '');
  return [...clean].slice(0, 40).join('').replace(/[-.]+$/, '');
}
/** For a name with nothing in it that a folder can have. */
export const SOME_DIR = 'project';
