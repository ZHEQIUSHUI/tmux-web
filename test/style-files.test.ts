import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

test('every style file is loaded, once', () => {
  const listed = [...fs.readFileSync('src/web/style/index.css', 'utf8').matchAll(/^@import '\.\/(.+?)';/gm)].map((m) => m[1]);
  const there = fs.readdirSync('src/web/style').filter((f) => f !== 'index.css');
  assert.deepEqual([...listed].sort(), there.sort());
});

/** The selectors with :hover that count without a mouse too, each with its line. */
function looseHovers(css: string): string[] {
  const loose: string[] = [];
  const around: string[] = [];
  const text = css.replace(/\/\*[^]*?\*\//g, (c) => c.replace(/[^\n]/g, ' ')); // (the lines stay)
  let from = 0;
  for (const m of text.matchAll(/[{};]/g)) {
    const head = text.slice(from, m.index).trim();
    if (m[0] === '{') {
      if (/:hover\b/.test(head) && !around.some((a) => /^@media\s*\(hover:\s*hover\)(\s+and\b[^,]*)?$/.test(a))) loose.push(`${text.slice(0, m.index).split('\n').length}: ${head.replace(/\s+/g, ' ')}`);
      around.push(head);
    } else if (m[0] === '}') around.pop();
    from = m.index + 1;
  }
  return loose;
}

test('a :hover outside @media (hover: hover) is found', () => {
  assert.deepEqual(looseHovers('/* .a:hover { */\n@media (hover: hover) { .a:hover { top: 0; } .b { top: 0; } }\n@media (hover: hover) and (min-width: 9px) { .a:hover {} }'), []);
  assert.deepEqual(looseHovers('.a { top: 0; }\n.a:hover,\n.b { top: 0; }'), ['3: .a:hover, .b']);
  assert.deepEqual(looseHovers('@media (hover: hover) { .a {} } .a:hover {}'), ['1: .a:hover']);
  for (const q of ['(hover: none)', '(hover: hover), (width: 9px)', '(width: 9px)']) assert.equal(looseHovers(`@media ${q} { .a:hover {} }`).length, 1, q);
  assert.equal(looseHovers('.a { &:hover { top: 0; } }').length, 1);
});

test('hover looks are for a mouse only: a finger leaves them on what it touched', () => {
  const loose: string[] = [];
  for (const f of fs.readdirSync('src/web', { recursive: true, encoding: 'utf8' })) {
    if (!/\.(css|html|tsx?)$/.test(f)) continue;
    const text = fs.readFileSync(`src/web/${f}`, 'utf8');
    // in a page: what is in its <style>, at the line where it is
    const css = f.endsWith('.css') ? text : f.endsWith('.html') ? text.replace(/(^|<\/style>)[^]*?(<style[^>]*>|$)/g, (c) => c.replace(/[^\n]/g, ' ')) : '';
    loose.push(...looseHovers(css).map((l) => `src/web/${f}:${l}`));
    if (/\.tsx?$/.test(f) && /:hover\b/.test(text)) loose.push(`src/web/${f}: 样式请写在 src/web/style 里`);
  }
  assert.deepEqual(loose, [], '把它放进 @media (hover: hover)，手指按住时的样子写在 touch.css');
});
