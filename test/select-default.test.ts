import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

// Preact (without its React layer, which the page does not use) takes no defaultValue on a <select>: it showed the
// first choice, and saving the form stored that. Session settings moved sessions out of their folder that way.
test('no <select> relies on defaultValue', () => {
  for (const f of fs.readdirSync('src/web').filter((f) => f.endsWith('.tsx'))) {
    const tags = fs.readFileSync(`src/web/${f}`, 'utf8').match(/<select\b[^]*?>\n/g) ?? [];
    assert.deepEqual(tags.filter((t) => t.includes('defaultValue')), [], f);
  }
});
