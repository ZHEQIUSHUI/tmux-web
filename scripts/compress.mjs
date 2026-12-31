// Writes .gz and .br next to the files of the web app that are worth it (src/server/http.ts serves them).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const WORTH = /\.(m?js|css|html|svg|json|wasm|ttf|pfb)$/;
/** as esbuild names them: another content has another name */
const HASHED = /-[A-Z0-9]{8}\.\w+$/;
const TMP = /\.(gz|br)\.tmp$/;
const FORMATS = [
  { ext: '.gz', pack: (raw) => promisify(zlib.gzip)(raw, { level: 9 }), unpack: promisify(zlib.gunzip) },
  { ext: '.br', pack: (raw) => promisify(zlib.brotliCompress)(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }), unpack: promisify(zlib.brotliDecompress) },
];

/** There from an earlier build, and whole: it gives the file back (a build that was stopped may have left half of one). */
async function whole(file, raw, unpack) {
  try {
    return raw.equals(await unpack(await fs.promises.readFile(file)));
  } catch {
    return false;
  }
}

/** A few at a time, leaving most of the machine to whatever else runs on it. */
const LANES = Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2)));

/** Returns how many were compressed and how many were left as they are. */
export async function compressAll(dir, lanes = LANES) {
  const files = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (TMP.test(ent.name)) fs.rmSync(p, { force: true });
      else if (WORTH.test(ent.name)) files.push({ p, size: fs.statSync(p).size });
    }
  };
  walk(dir);
  files.sort((a, b) => b.size - a.size); // the long ones first, so that none is left for the end
  const n = { made: 0, kept: 0 };
  const one = async ({ p }) => {
    const raw = await fs.promises.readFile(p);
    for (const { ext, pack, unpack } of FORMATS) {
      if (HASHED.test(p) && (await whole(p + ext, raw, unpack))) {
        n.kept++;
        continue;
      }
      // under its name only once it is whole
      await fs.promises.writeFile(`${p}${ext}.tmp`, await pack(raw));
      await fs.promises.rename(`${p}${ext}.tmp`, p + ext);
      n.made++;
    }
  };
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      for (let f; (f = files.shift()); ) await one(f);
    }),
  );
  return n;
}
