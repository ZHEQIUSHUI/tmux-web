import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

test('every style file is loaded, once', () => {
  const listed = [...fs.readFileSync('src/web/style/index.css', 'utf8').matchAll(/^@import '\.\/(.+?)';/gm)].map((m) => m[1]);
  const there = fs.readdirSync('src/web/style').filter((f) => f !== 'index.css');
  assert.deepEqual([...listed].sort(), there.sort());
});
