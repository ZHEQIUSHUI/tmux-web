import { test } from 'node:test';
import assert from 'node:assert/strict';
import { strToU8, zipSync } from 'fflate';
import { pickView } from '../src/web/doc-kind.js';
import { readOffice } from '../src/web/office.js';
import { column, formatted } from '../src/web/office-xlsx.js';
import type { Deck } from '../src/web/office-zip.js';

const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rels = (...l: [string, string, string, string?][]) =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${l.map(([id, type, to, mode]) => `<Relationship Id="${id}" Type="${R}/${type}" Target="${to}"${mode ? ` TargetMode="${mode}"` : ''}/>`).join('')}</Relationships>`;
const zip = (files: Record<string, string | Uint8Array>) => zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === 'string' ? strToU8(v) : v])));
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);

test('Office files by their ending, when they are what it says', () => {
  const z = new Uint8Array([0x50, 0x4b, 3, 4]);
  for (const [f, v] of [['a.docx', 'docx'], ['a.DOTX', 'docx'], ['a.xlsm', 'xlsx'], ['a.ppsx', 'pptx'], ['a.zip', 'none'], ['a.doc', 'none']] as const) assert.equal(pickView(f, z).view, v, f);
  assert.equal(pickView('a.docx', strToU8('words')).view, 'text');
  assert.equal(pickView('a.xlsx', PNG).view, 'none');
  assert.equal(pickView('a.xlsx', new Uint8Array([0xd0, 0xcf])).view, 'xlsx', 'with a password: the viewer says so');
});

test('numbers as Excel shows them', () => {
  for (const [v, f, want] of [
    [1234.5, 'General', '1234.5'], [0.1 + 0.2, 'General', '0.3'], [1234567, '#,##0', '1,234,567'], [0.256, '0.0%', '25.6%'], [99.5, '"¥"#,##0.00', '¥99.50'], [-3, '0.00;(0.00)', '(3.00)'], [7, '000', '007'],
    [46022, 'yyyy-mm-dd', '2025-12-31'], [46022.5451388889, 'yyyy/m/d h:mm', '2025/12/31 13:05'], [0.5, 'h:mm AM/PM', '12:00 PM'], [1.5, '[h]:mm:ss', '36:00:00'], [46022, 'yyyy"年"m"月"d"日"', '2025年12月31日'], [1, 'yyyy/m/d', '1900/1/1'], [2.5, '[$€-407] #,##0.0', '€ 2.5'], [5, '[Red]0', '5'],
  ] as const) assert.equal(formatted(v, f), want, `${v} ${f}`);
  assert.deepEqual(['A1', 'Z9', 'AA1', 'AB12'].map(column), [0, 25, 26, 27]);
});

test('xlsx: sheets in their order, shared words, dates, merged cells, hidden sheets, limits', async () => {
  const main = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const book = (sheet: string) =>
    zip({
      'xl/workbook.xml': `<workbook ${main} xmlns:r="${R}"><sheets><sheet name="甲&amp;乙" sheetId="1" r:id="r2"/><sheet name="藏" sheetId="2" state="hidden" r:id="r1"/><sheet name="二" sheetId="3" r:id="r1"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': rels(['r1', 'worksheet', 'worksheets/a.xml'], ['r2', 'worksheet', '/xl/worksheets/b.xml'], ['r3', 'sharedStrings', 'sharedStrings.xml'], ['r4', 'styles', 'styles.xml']),
      'xl/sharedStrings.xml': `<sst ${main}><si><t>名称</t></si><si><r><t>粗</t></r><r><t xml:space="preserve"> 细&lt;b&gt;</t></r><rPh sb="0" eb="1"><t>かな</t></rPh></si></sst>`,
      'xl/styles.xml': `<styleSheet ${main}><numFmts><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>`,
      'xl/worksheets/a.xml': `<worksheet ${main}><sheetData/></worksheet>`,
      'xl/worksheets/b.xml': `<worksheet ${main}><sheetData>${sheet}</sheetData><mergeCells><mergeCell ref="A1:B3"/></mergeCells></worksheet>`,
    });
  const f = await readOffice('xlsx', book('<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="3"><c r="C3" s="1"><v>46022</v></c><c r="D3" t="b"><v>1</v></c><c r="E3" t="inlineStr"><is><t>直接</t></is></c><c r="F3" t="str"><f>A1</f><v>算</v></c><c r="G3" t="e"><v>#DIV/0!</v></c></row>'));
  assert.ok(f.kind === 'xlsx');
  assert.deepEqual([f.sheets.map((s) => s.name), f.hidden], [['甲&乙', '二'], 1]);
  assert.deepEqual(f.sheets[0], { name: '甲&乙', rows: [['名称', '', '粗 细<b>'], ['', '', '2025-12-31', 'TRUE', '直接', '算', '#DIV/0!']], numbers: [1, 3], merges: [[0, 0, 2, 2]], more: false, wide: false });
  assert.deepEqual(f.sheets[1].rows, []);
  const big = await readOffice('xlsx', book(Array.from({ length: 600 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>${i}</v></c><c r="ZZ${i + 1}"><v>1</v></c></row>`).join('')));
  assert.ok(big.kind === 'xlsx' && big.sheets[0].rows.length === 500 && big.sheets[0].more && big.sheets[0].wide);
});

test('docx: headings, lists, tables; a picture from elsewhere is not fetched, words that look like tags stay words', async () => {
  const w = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const p = (t: string, style = '') => `<w:p>${style && `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>`}<w:r><w:t>${t}</w:t></w:r></w:p>`;
  const pic = (attr: string) => `<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip ${attr}/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  const f = await readOffice(
    'docx',
    zip({
      '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      '_rels/.rels': rels(['r1', 'officeDocument', 'word/document.xml']),
      'word/_rels/document.xml.rels': rels(['i1', 'image', 'media/a.png'], ['i2', 'image', 'http://127.0.0.1:1/x.png', 'External'], ['s', 'styles', 'styles.xml']),
      'word/styles.xml': `<w:styles ${w}><w:style w:type="paragraph" w:styleId="1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="a3"><w:name w:val="Title"/></w:style></w:styles>`,
      'word/media/a.png': PNG,
      'word/document.xml': `<w:document ${w} xmlns:r="${R}"><w:body>${p('总标题', 'a3')}${p('背景', '1')}${p('&lt;script&gt;x&lt;/script&gt;')}<w:tbl><w:tr><w:tc>${p('格')}</w:tc></w:tr></w:tbl>${pic('r:embed="i1"')}${pic('r:link="i2"')}</w:body></w:document>`,
    }),
  );
  assert.ok(f.kind === 'docx');
  assert.match(f.html, /^<h1>总标题<\/h1><h1>背景<\/h1><p>&lt;script&gt;x&lt;\/script&gt;<\/p><table>.*格.*<\/table>/);
  assert.match(f.html, /src="data:image\/png;base64,iVBORw0KGgo="/);
  assert.doesNotMatch(f.html, /127\.0\.0\.1/);
});

test('pptx: slides in their order, places and colours from the layout and theme, groups, pictures, tables', async () => {
  const ns = `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="${R}"`;
  const box = (x: number, y: number, w: number, h: number) => `<a:off x="${x * 9525}" y="${y * 9525}"/><a:ext cx="${w * 9525}" cy="${h * 9525}"/>`;
  const sp = (ph: string, pr: string, text = '') => `<p:sp><p:nvSpPr><p:cNvPr id="1" name=""/><p:cNvSpPr/><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:spPr>${pr}</p:spPr>${text && `<p:txBody><a:bodyPr/><a:p>${text}</a:p></p:txBody>`}</p:sp>`;
  const slide = (tree: string, tag = 'sld') => `<p:${tag} ${ns}><p:cSld><p:spTree>${tree}</p:spTree></p:cSld></p:${tag}>`;
  const f = (await readOffice(
    'pptx',
    zip({
      'ppt/presentation.xml': `<p:presentation ${ns}><p:sldIdLst><p:sldId id="256" r:id="b"/><p:sldId id="257" r:id="a"/></p:sldIdLst><p:sldSz cx="9525000" cy="4762500"/></p:presentation>`,
      'ppt/_rels/presentation.xml.rels': rels(['a', 'slide', 'slides/slide1.xml'], ['b', 'slide', 'slides/slide2.xml']),
      'ppt/slides/slide1.xml': slide(sp('', `<a:xfrm>${box(0, 0, 1, 1)}</a:xfrm>`, '<a:r><a:t>最后</a:t></a:r>')),
      'ppt/slides/slide2.xml': slide(
        sp('<p:ph type="title"/>', '', '<a:r><a:t>题目</a:t></a:r>') +
          `<p:grpSp><p:nvGrpSpPr/><p:grpSpPr><a:xfrm>${box(100, 100, 200, 200)}<a:chOff x="0" y="0"/><a:chExt cx="952500" cy="952500"/></a:xfrm></p:grpSpPr>${sp('', `<a:xfrm>${box(50, 0, 50, 50)}</a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:schemeClr val="accent1"><a:lumMod val="50000"/></a:schemeClr></a:solidFill>`)}</p:grpSp>` +
          `<p:pic><p:nvPicPr/><p:blipFill><a:blip r:embed="i"/><a:srcRect l="25000"/></p:blipFill><p:spPr><a:xfrm>${box(1, 2, 3, 4)}</a:xfrm></p:spPr></p:pic>` +
          `<p:graphicFrame><p:xfrm>${box(5, 5, 90, 20)}</p:xfrm><a:graphic><a:graphicData uri="x/table"><a:tbl><a:tblGrid><a:gridCol w="857250"/></a:tblGrid><a:tr h="190500"><a:tc><a:txBody><a:p><a:r><a:t>格</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>` +
          `<p:graphicFrame><p:xfrm>${box(5, 50, 90, 20)}</p:xfrm><a:graphic><a:graphicData uri="http://x/chart"/></a:graphic></p:graphicFrame>`,
      ),
      'ppt/slides/_rels/slide2.xml.rels': rels(['l', 'slideLayout', '../slideLayouts/l.xml'], ['i', 'image', '../media/a.png']),
      'ppt/slideLayouts/l.xml': slide(sp('<p:ph type="title"/>', `<a:xfrm>${box(10, 20, 300, 40)}</a:xfrm>`, '<a:r><a:t>单击此处编辑</a:t></a:r>'), 'sldLayout'),
      'ppt/slideLayouts/_rels/l.xml.rels': rels(['m', 'slideMaster', '../slideMasters/m.xml']),
      'ppt/slideMasters/m.xml': `<p:sldMaster ${ns}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree/></p:cSld><p:clrMap bg1="lt1" tx1="dk1" accent1="accent1"/><p:txStyles><p:titleStyle><a:lvl1pPr algn="ctr"><a:defRPr sz="4400"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill></a:defRPr></a:lvl1pPr></p:titleStyle></p:txStyles></p:sldMaster>`,
      'ppt/slideMasters/_rels/m.xml.rels': rels(['t', 'theme', '../theme/t.xml']),
      'ppt/theme/t.xml': `<a:theme ${ns}><a:themeElements><a:clrScheme name=""><a:dk1><a:sysClr val="windowText" lastClr="112233"/></a:dk1><a:lt1><a:srgbClr val="FEFEFE"/></a:lt1><a:accent1><a:srgbClr val="4080C0"/></a:accent1></a:clrScheme></a:themeElements></a:theme>`,
      'ppt/media/a.png': PNG,
    }),
  )) as Deck;
  assert.deepEqual([f.w, f.h, f.total, f.slides.length], [1000, 500, 2, 2]);
  const [title, shape, pic, table, chart] = f.slides[0].items;
  assert.equal(f.slides[0].items.length, 5, "the layout's own words for a title are not shown");
  assert.equal(f.slides[0].bg, '#fefefe');
  assert.deepEqual([title.x, title.y, title.w, title.h, title.paras![0].align], [10, 20, 300, 40, 'center']);
  assert.deepEqual([title.paras![0].runs[0].text, title.paras![0].runs[0].color, Math.round(title.paras![0].runs[0].size)], ['题目', '#112233', 59]);
  assert.deepEqual([shape.x, shape.y, shape.w, shape.h, shape.fill], [200, 100, 100, 100, '#204060']);
  assert.deepEqual([pic.image, pic.crop, Object.keys(f.images)], ['ppt/media/a.png', [0.25, 0, 0, 0], ['ppt/media/a.png']]);
  assert.equal(table.table!.rows[0].cells[0].paras[0].runs[0].text, '格');
  assert.equal(chart.note, '图表');
  assert.equal(f.slides[1].items[0].paras![0].runs[0].text, '最后');
});

test('broken files and ones that grow too big are refused', async () => {
  for (const kind of ['docx', 'xlsx', 'pptx'] as const) {
    await assert.rejects(() => readOffice(kind, strToU8('PK\x03\x04 nothing')), /damaged/);
    await assert.rejects(() => readOffice(kind, zip({ 'a.xml': '<a/>' })), /damaged/);
  }
  await assert.rejects(() => readOffice('xlsx', zipSync({ 'xl/workbook.xml': new Uint8Array(121 * 1024 * 1024) })), /too big/);
  // entities that grow without end
  await assert.rejects(() => readOffice('pptx', zip({ 'ppt/presentation.xml': '<!DOCTYPE x [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;">]><x>&b;</x>' })), /damaged/);
});
