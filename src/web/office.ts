import { zipSync } from 'fflate';
import { type OfficeFile, openZip, type Zip } from './office-zip';
import { readDeck } from './office-pptx';
import { readBook } from './office-xlsx';

// Word, Excel and PowerPoint files as something the page can draw. Runs in a worker
// (office-worker.ts), so a huge or broken file can be given up on. Nothing in a file is run or
// fetched: only its words, tables and pictures are taken out.

export async function readOffice(kind: 'docx' | 'xlsx' | 'pptx', bytes: Uint8Array): Promise<OfficeFile> {
  const zip = openZip(bytes);
  if (kind === 'xlsx') return readBook(zip);
  if (kind === 'pptx') return readDeck(zip);
  return { kind, html: await wordHtml(zip) };
}

async function wordHtml(zip: Zip): Promise<string> {
  if (!zip.names.some((n) => /^word\/document\d*\.xml$/.test(n))) throw new Error('damaged');
  const mammoth = (await import('mammoth')).default;
  // a zip of what was let through (see openZip), not the file itself
  const clean = zipSync(zip.files, { level: 0 });
  const { value } = await mammoth.convertToHtml(
    // `buffer` is its name for the same outside a browser (tests)
    { arrayBuffer: clean.buffer, buffer: clean } as { arrayBuffer: ArrayBuffer },
    {
      styleMap: ["p[style-name='Title'] => h1:fresh", "p[style-name='标题'] => h1:fresh", "p[style-name='Subtitle'] => h2:fresh", "p[style-name='副标题'] => h2:fresh"],
      convertImage: mammoth.images.imgElement(async (img) => {
        try {
          return { src: `data:${img.contentType};base64,${await img.readAsBase64String()}` };
        } catch {
          return { src: '' }; // kept outside the file: not fetched
        }
      }),
    },
  );
  return value;
}

