import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeText, looksBinary, MAX_COLS, MAX_ROWS, parseTable, pickView, quietHtml, viewOf } from '../src/web/doc-kind.js';

const b = (s: string) => new Uint8Array(Buffer.from(s));
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13]);
const ZIP = new Uint8Array([0x50, 0x4b, 3, 4, 20, 0, 0, 0]);
const MP4 = new Uint8Array([0, 0, 0, 24, ...b('ftypisom'), 0, 0, 2, 0]);

test('a file is shown by its ending when its content agrees', () => {
  for (const [f, head, view] of [
    ['a.PNG', PNG, 'image'], ['a.svg', b('<?xml version="1.0"?><svg xmlns="x">'), 'image'], ['a.pdf', b('%PDF-1.7\n'), 'pdf'], ['a.csv', b('a,b'), 'table'], ['a.tsv', b('a\tb'), 'table'],
    ['a.mp4', MP4, 'video'], ['a.m4a', MP4, 'audio'], ['a.mp3', b('ID3xx'), 'audio'], ['a.html', b('<p>x'), 'html'], ['a.json', b('{}'), 'text'], ['a.log', b('x'), 'text'], ['Makefile', b('all:'), 'text'],
    ['a.docx', ZIP, 'none'], ['a.xls', new Uint8Array([0xd0, 0xcf]), 'none'], ['a.zip', ZIP, 'none'], ['a.heic', PNG, 'none'],
  ] as const) assert.deepEqual(pickView(f, head), { view, note: '' }, f);
  assert.equal(viewOf('x/a.csv'), 'table');
  assert.deepEqual(pickView('a.md', new Uint8Array()), { view: 'text', note: '' });
});

test('an ending that lies: text is shown as text, the rest is only offered for download', () => {
  assert.deepEqual(pickView('a.png', b('<script>alert(1)</script>')), { view: 'text', note: '文件名是 .png，内容其实是文字。' });
  assert.equal(pickView('a.svg', b('hello')).view, 'text');
  assert.deepEqual(pickView('a.txt', PNG), { view: 'none', note: '文件名是 .txt，内容其实是图片。' });
  assert.deepEqual(pickView('a.pdf', PNG), { view: 'none', note: '文件名是 .pdf，内容其实是图片。' });
  assert.equal(pickView('a.csv', ZIP).view, 'none');
  assert.equal(pickView('a.mp3', b('just words')).view, 'text');
  assert.equal(pickView('a.html', new Uint8Array([1, 2, 0, 3])).view, 'none');
});

test('text: UTF-8, what Excel writes in China, UTF-16, and characters cut in two', () => {
  const gbk = new Uint8Array([0xd0, 0xd5, 0xc3, 0xfb, 0x2c, 0xb5, 0xe7, 0xbb, 0xb0]); // 姓名,电话
  assert.equal(decodeText(gbk, false), '姓名,电话');
  assert.equal(looksBinary(gbk), false);
  assert.equal(pickView('a.csv', gbk).view, 'table');
  assert.equal(decodeText(b('中文').subarray(0, 5), true), '中');
  assert.equal(decodeText(new Uint8Array([0xff, 0xfe, 0x2d, 0x4e]), false), '中');
  assert.equal(looksBinary(PNG), true);
});

test('tables: quotes, line breaks in cells, separators, limits', () => {
  assert.deepEqual(parseTable('\ufeffa,b\r\n"x, ""y""","1\n2"\r\n\r\n3,', false).rows, [['a', 'b'], ['x, "y"', '1\n2'], ['3', '']]);
  assert.deepEqual(parseTable('a;b,c;d\n1;2;3', false).rows[1], ['1', '2', '3']);
  assert.deepEqual(parseTable('a\tb,c', true).rows, [['a', 'b,c']]);
  assert.deepEqual(parseTable('', false).rows, []);
  assert.deepEqual(parseTable('"open', false).rows, [['open']]);
  const big = parseTable(('x,'.repeat(MAX_COLS + 5) + '\n').repeat(MAX_ROWS + 1), false);
  assert.deepEqual([big.rows.length, big.rows[0].length, big.more, big.wide], [MAX_ROWS, MAX_COLS, true, true]);
  assert.equal(parseTable('a\n'.repeat(MAX_ROWS), false).more, false);
});

test('an HTML file may not fetch or run anything', () => {
  const h = quietHtml('<!DOCTYPE html><img src="https://x/y.png">');
  assert.ok(h.indexOf("default-src 'none'") < h.indexOf('<img'));
  assert.equal(h.match(/<!doctype/gi)!.length, 1);
});
