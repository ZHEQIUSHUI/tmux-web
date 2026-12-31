import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
// @ts-expect-error a plain script of the build
import { compressAll } from '../scripts/compress.mjs';
import { tmp } from './helpers.js';

test('build: what is compressed already is left alone, if it is whole and its name says what is in it', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'web-'));
  const at = (f: string) => path.join(dir, f);
  fs.mkdirSync(at('sub'));
  const text = 'export const a = 1;\n'.repeat(500);
  const files = ['main-ABCD1234.js', 'sub/style-0A1B2C3D.css', 'index.html'];
  for (const f of files) fs.writeFileSync(at(f), text + f);
  fs.writeFileSync(at('photo-ABCD1234.png'), 'x');
  const right = () => {
    for (const f of files) {
      assert.equal(zlib.gunzipSync(fs.readFileSync(at(`${f}.gz`))).toString(), text + f);
      assert.equal(zlib.brotliDecompressSync(fs.readFileSync(at(`${f}.br`))).toString(), text + f);
    }
    assert.ok(!fs.readdirSync(dir, { recursive: true }).some((f) => /\.tmp$|png\./.test(String(f))));
  };
  assert.deepEqual(await compressAll(dir), { made: 6, kept: 0 });
  right();
  assert.deepEqual(await compressAll(dir), { made: 2, kept: 4 }, '没有哈希的每次都压');
  right();
  // a build was stopped: half a file under its name (before), or beside it (now); one missing; one of something else
  const br = at('main-ABCD1234.js.br');
  fs.writeFileSync(br, fs.readFileSync(br).subarray(0, 20));
  fs.writeFileSync(at('main-ABCD1234.js.gz.tmp'), 'half');
  fs.rmSync(at('sub/style-0A1B2C3D.css.gz'));
  fs.writeFileSync(at('sub/style-0A1B2C3D.css.br'), zlib.brotliCompressSync('别的内容'));
  assert.deepEqual(await compressAll(dir), { made: 5, kept: 1 });
  right();
});
