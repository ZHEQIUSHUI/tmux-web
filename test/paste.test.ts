import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pastedFiles } from '../src/web/paste';

const paste = (files: [string, string][], text: Record<string, string> = {}) => ({
  files: files.map(([name, type]) => new File(['x'], name, { type })),
  getData: (t: string) => text[t] ?? '',
});
const got = (...a: Parameters<typeof paste>) => pastedFiles(paste(...a)).map((f) => f.name);
const PNG: [string, string][] = [['image.png', 'image/png']];

test('a screenshot is uploaded; text alone is left to the box', () => {
  assert.deepEqual(got(PNG), ['image.png']);
  assert.deepEqual(got([], { 'text/plain': '你好' }), []);
  assert.deepEqual(pastedFiles(null), []);
});

test('text copied from Word or a table is text, not the picture beside it', () => {
  assert.deepEqual(got(PNG, { 'text/plain': '第一段\r\n第二段', 'text/html': '<p>第一段</p>' }), []);
  assert.deepEqual(got(PNG, { 'text/plain': '名称\t数量\r\n螺丝\t3\r\n', 'text/html': '<table></table>' }), []);
  // a cell that holds an address
  assert.deepEqual(got(PNG, { 'text/plain': 'https://a.example/x', 'text/html': '<table><td>https://a.example/x</td></table>' }), []);
});

test('an image copied from a web page is uploaded, with or without its address as text', () => {
  const html = '<meta charset="utf-8"><img src="https://a.example/p.png" alt="图">';
  assert.deepEqual(got(PNG, { 'text/html': html }), ['image.png']);
  assert.deepEqual(got(PNG, { 'text/html': html, 'text/plain': 'https://a.example/p.png' }), ['image.png']);
});

test('files copied in a file manager come with their names as text', () => {
  assert.deepEqual(got([['报告 1.pdf', 'application/pdf'], ['b.txt', 'text/plain']], { 'text/plain': '报告 1.pdf\rb.txt' }), ['报告 1.pdf', 'b.txt']);
  assert.deepEqual(got([['图.png', 'image/png']], { 'text/plain': 'file:///home/a/%E5%9B%BE.png' }), ['图.png']);
  assert.deepEqual(got([['é.png', 'image/png']], { 'text/plain': 'e\u0301.png' }), ['é.png'], 'macOS writes accents apart');
});
