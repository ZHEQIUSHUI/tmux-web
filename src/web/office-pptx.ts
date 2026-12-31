import { type Deck, type Item, kid, kids, type Para, type Run, type Zip } from './office-zip';

// The slides of a PowerPoint file: words, pictures, tables and simple shapes where they stand.
// Not drawn: charts, SmartArt, effects, animations.

const MAX_SLIDES = 300;
const PX = 9525; // EMU of a pixel
const num = (e: Element | undefined, a: string, d = 0) => {
  const v = e?.getAttribute(a);
  return v ? Number(v) || 0 : d;
};
const has = (e: Element | null | undefined, a: string) => !!e?.getAttribute(a);
const TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml' };

type RGB = [number, number, number];
const hex = (s: string): RGB => [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16) || 0) as RGB;
const css = (c: RGB, a = 1) => (a < 1 ? `rgb(${c.map(Math.round).join(' ')} / ${a})` : `#${c.map((n) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0')).join('')}`);
const PRESET: Record<string, string> = { black: '000000', white: 'ffffff', red: 'ff0000', green: '008000', blue: '0000ff', yellow: 'ffff00', gray: '808080', orange: 'ffa500' };

/** What a slide takes its looks from: its layout's and master's parts. */
interface Look {
  scheme: Map<string, string>;
  map: Element | undefined;
}
function colorOf(holder: Element | undefined, look: Look, ph?: Element): string | undefined {
  const e = kids(holder)[0];
  if (!e) return;
  let c: RGB;
  const v = e.getAttribute('val') || '';
  if (e.localName === 'srgbClr') c = hex(v);
  else if (e.localName === 'sysClr') c = hex(e.getAttribute('lastClr') || '000000');
  else if (e.localName === 'prstClr') c = hex(PRESET[v] ?? '808080');
  else if (e.localName === 'schemeClr') {
    if (v === 'phClr') return ph && colorOf(ph, look);
    c = hex(look.scheme.get(look.map?.getAttribute(v) || v) ?? '000000');
  } else return;
  let a = 1;
  for (const m of kids(e)) {
    const n = num(m, 'val') / 100_000;
    if (m.localName === 'alpha') a = n;
    else if (m.localName === 'tint') c = c.map((x) => 255 - (255 - x) * n) as RGB;
    else if (m.localName === 'shade') c = c.map((x) => x * n) as RGB;
    else if (m.localName === 'lumMod' || m.localName === 'lumOff') c = light(c, m.localName === 'lumMod' ? (l) => l * n : (l) => l + n);
  }
  return css(c, a);
}
/** the same hue, lighter or darker */
function light([r, g, b]: RGB, f: (l: number) => number): RGB {
  const [R, G, B] = [r / 255, g / 255, b / 255];
  const max = Math.max(R, G, B);
  const min = Math.min(R, G, B);
  const l = (max + min) / 2;
  const d = max - min;
  const s = d ? d / (1 - Math.abs(2 * l - 1)) : 0;
  const h = !d ? 0 : max === R ? ((G - B) / d + 6) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
  const L = Math.max(0, Math.min(1, f(l)));
  const at = (n: number) => {
    const k = (n + h * 2) % 12;
    return (L - s * Math.min(L, 1 - L) * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255;
  };
  return [at(0), at(8), at(4)];
}
/** undefined: says nothing; '': none */
function fillOf(e: Element | null | undefined, look: Look, ph?: Element): string | undefined {
  for (const f of kids(e)) {
    if (f.localName === 'noFill') return '';
    if (f.localName === 'solidFill') return colorOf(f, look, ph) ?? '';
    if (f.localName === 'gradFill') {
      const stops = kids(kid(f, 'gsLst'), 'gs').map((g) => `${colorOf(g, look, ph)} ${num(g, 'pos') / 1000}%`);
      return stops.length ? `linear-gradient(${num(kid(f, 'lin'), 'ang') / 60_000 + 90}deg, ${stops.join(', ')})` : '';
    }
  }
}

/** a shape's own outline as an SVG path */
function outline(geom: Element | undefined): { path: string; box: [number, number] } | undefined {
  const p = kid(geom, 'pathLst', 'path');
  if (!p) return;
  let d = '';
  const pts = (e: Element) => kids(e, 'pt').map((t) => `${num(t, 'x')} ${num(t, 'y')}`).join(' ');
  for (const q of kids(kid(geom, 'pathLst'), 'path').slice(0, 20))
    for (const c of kids(q)) {
      if (c.localName === 'arcTo') return; // needs where the pen is: drawn as its box
      d += c.localName === 'close' ? 'Z' : `${({ moveTo: 'M', lnTo: 'L', cubicBezTo: 'C', quadBezTo: 'Q' } as any)[c.localName] ?? 'L'}${pts(c)}`;
    }
  return /NaN/.test(d) ? undefined : { path: d, box: [num(p, 'w') || 1, num(p, 'h') || 1] };
}
const SHAPES: Record<string, string> = {
  triangle: 'M50 0L100 100L0 100Z',
  rtTriangle: 'M0 0L100 100L0 100Z',
  diamond: 'M50 0L100 50L50 100L0 50Z',
  parallelogram: 'M25 0L100 0L75 100L0 100Z',
  homePlate: 'M0 0L75 0L100 50L75 100L0 100Z',
  chevron: 'M0 0L75 0L100 50L75 100L0 100L25 50Z',
  hexagon: 'M25 0L75 0L100 50L75 100L25 100L0 50Z',
  rightArrow: 'M0 25L65 25L65 0L100 50L65 100L65 75L0 75Z',
  leftArrow: 'M100 25L35 25L35 0L0 50L35 100L35 75L100 75Z',
  downArrow: 'M25 0L25 65L0 65L50 100L100 65L75 65L75 0Z',
  upArrow: 'M25 100L25 35L0 35L50 0L100 35L75 35L75 100Z',
};

type Put = (x: number, y: number, w: number, h: number) => [number, number, number, number];
interface Ctx {
  zip: Zip;
  deck: Deck;
  look: Look;
  part: string;
  /** the same placeholder in the layout, then the master */
  above: { tree: Element | undefined }[];
  styles: { title?: Element; body?: Element; other?: Element; base?: Element };
  /** from the layout or master: their placeholders only say where things go */
  behind: boolean;
  no: number;
  out: Item[];
}

const phOf = (sp: Element) => kid(kids(sp).find((e) => /^nv\w+Pr$/.test(e.localName)), 'nvPr', 'ph');
function same(tree: Element | undefined, ph: Element): Element | undefined {
  const type = (e: Element) => (({ ctrTitle: 'title', subTitle: 'body', obj: 'body', '': 'body' }) as Record<string, string>)[e.getAttribute('type') || ''] ?? e.getAttribute('type')!;
  const all = kids(tree).filter((s) => phOf(s));
  return all.find((s) => has(ph, 'idx') && phOf(s)!.getAttribute('idx') === ph.getAttribute('idx')) ?? all.find((s) => type(phOf(s)!) === type(ph));
}

function walk(tree: Element | undefined, c: Ctx, put: Put, depth = 0) {
  if (depth > 12) return;
  for (const e of kids(tree)) {
    if (c.out.length > 3000) return;
    if (kids(e).some((n) => /^nv\w+Pr$/.test(n.localName) && kid(n, 'cNvPr')?.getAttribute('hidden') === '1')) continue;
    if (e.localName === 'AlternateContent') walk(kid(e, 'Fallback')?.firstChild ? kid(e, 'Fallback') : kid(e, 'Choice'), c, put, depth + 1);
    else if (e.localName === 'grpSp') {
      const t = kid(e, 'grpSpPr', 'xfrm');
      const [off, ext, o2, e2] = ['off', 'ext', 'chOff', 'chExt'].map((n) => kid(t, n));
      const kx = num(e2, 'cx') ? num(ext, 'cx') / num(e2, 'cx') : 1;
      const ky = num(e2, 'cy') ? num(ext, 'cy') / num(e2, 'cy') : 1;
      walk(e, c, t ? (x, y, w, h) => put(num(off, 'x') + (x - num(o2, 'x')) * kx, num(off, 'y') + (y - num(o2, 'y')) * ky, w * kx, h * ky) : put, depth + 1);
    } else if (['sp', 'pic', 'cxnSp', 'graphicFrame'].includes(e.localName)) one(e, c, put);
  }
}

function one(e: Element, c: Ctx, put: Put) {
  const ph = phOf(e);
  if (ph && c.behind) return;
  const above = ph ? c.above.map((a) => same(a.tree, ph)).filter((x) => !!x) : [];
  const chain = [e, ...above];
  const props = chain.map((s) => kid(s, 'spPr'));
  const t = e.localName === 'graphicFrame' ? kid(e, 'xfrm') : props.map((p) => kid(p, 'xfrm')).find((x) => kid(x, 'ext'));
  if (!t) return;
  const [x, y, w, h] = put(num(kid(t, 'off'), 'x'), num(kid(t, 'off'), 'y'), num(kid(t, 'ext'), 'cx'), num(kid(t, 'ext'), 'cy')).map((v) => v / PX);
  const item: Item = { x, y, w, h };
  if (num(t, 'rot')) item.turn = num(t, 'rot') / 60_000;
  const flip = `${t.getAttribute('flipH') === '1' ? 'scaleX(-1)' : ''}${t.getAttribute('flipV') === '1' ? 'scaleY(-1)' : ''}`;
  if (flip) item.flip = flip;

  if (e.localName === 'graphicFrame') {
    const data = kid(e, 'graphic', 'graphicData');
    const tbl = kid(data, 'tbl');
    if (tbl) item.table = table(tbl, c);
    else {
      const blip = kid(data, 'oleObj', 'pic', 'blipFill') ?? kid(data, 'AlternateContent', 'Fallback', 'oleObj', 'pic', 'blipFill');
      item.image = blip && picture(blip, c);
      if (!item.image) item.note = /chart/.test(data?.getAttribute('uri') || '') ? '图表' : /diagram/.test(data?.getAttribute('uri') || '') ? 'SmartArt 图形' : '嵌入的内容';
    }
    c.out.push(item);
    return;
  }

  const style = kid(e, 'style');
  const byRef = (name: string) => {
    const r = kid(style, name);
    return r && num(r, 'idx') > 0 ? colorOf(r, c.look) : undefined;
  };
  const fill = props.map((p) => fillOf(p, c.look)).find((f) => f !== undefined) ?? byRef('fillRef');
  if (fill) item.fill = fill;
  const ln = props.map((p) => kid(p, 'ln')).find((l) => l);
  const line = fillOf(ln, c.look) ?? byRef('lnRef');
  if (line) {
    item.line = line;
    item.lineW = Math.max(0.75, num(ln, 'w', 9525) / PX);
  }
  const geom = props.map((p) => kid(p, 'prstGeom')).find((g) => g)?.getAttribute('prst') || '';
  if (/^line$|Connector/.test(geom) || e.localName === 'cxnSp') {
    item.path = 'M0 0L100 100';
    item.box = [100, 100];
    delete item.fill;
  } else if (geom === 'ellipse') item.round = '50%';
  else if (/^round/.test(geom)) item.round = `${Math.min(w, h) * (Number(/val (\d+)/.exec(kid(props.find((p) => kid(p, 'prstGeom')), 'prstGeom', 'avLst', 'gd')?.getAttribute('fmla') || '')?.[1] ?? 16667) / 100_000)}px`;
  else if (SHAPES[geom]) Object.assign(item, { path: SHAPES[geom], box: [100, 100] });
  else Object.assign(item, outline(kid(props[0], 'custGeom')) ?? {});

  const blip = kid(e, 'blipFill') ?? kid(props[0], 'blipFill');
  if (blip) {
    item.image = picture(blip, c);
    const s = kid(blip, 'srcRect');
    if (s) item.crop = ['l', 't', 'r', 'b'].map((k) => num(s, k) / 100_000);
    if (!item.image && e.localName === 'pic') item.note = '图片（这种格式网页显示不了）';
  }

  const body = kid(e, 'txBody');
  if (body) {
    const bodies = chain.map((s) => kid(s, 'txBody'));
    const bp = bodies.map((b) => kid(b, 'bodyPr'));
    const say = (a: string) => bp.find((b) => has(b, a))?.getAttribute(a);
    const type = ph?.getAttribute('type') || '';
    const general = !ph ? c.styles.other : /title/i.test(type) ? c.styles.title : /^(dt|ftr|sldNum)$/.test(type) ? c.styles.other : c.styles.body;
    const lists = [...bodies.map((b) => kid(b, 'lstStyle')), general, c.styles.base];
    const small = num(kid(bp[0], 'normAutofit'), 'fontScale', 100_000) / 100_000;
    item.paras = paragraphs(body, lists, c, small, colorOf(kid(style, 'fontRef'), c.look));
    item.pad = ['lIns', 'tIns', 'rIns', 'bIns'].map((k, i) => Number(say(k) ?? (i % 2 ? 45_720 : 91_440)) / PX);
    item.anchor = say('anchor') || 't';
    if (say('wrap') === 'none') item.pad.push(1);
    if (!item.paras.some((p) => p.runs.some((r) => r.text.trim()))) delete item.paras;
  }
  if (item.fill || item.line || item.image || item.paras || item.note) c.out.push(item);
}

function paragraphs(body: Element, lists: (Element | undefined)[], c: Ctx, scale = 1, color?: string): Para[] {
  let count = 0;
  return kids(body, 'p').map((p) => {
    const own = kid(p, 'pPr');
    const level = Math.min(8, num(own, 'lvl')) + 1;
    const chain = [own, ...lists.map((l) => kid(l, `lvl${level}pPr`) ?? kid(l, 'defPPr'))].filter((x) => !!x) as Element[];
    const at = (a: string) => chain.find((e) => has(e, a))?.getAttribute(a);
    const looks = chain.map((e) => kid(e, 'defRPr'));
    const runs: Run[] = [];
    for (const r of kids(p)) {
      if (!['r', 'br', 'fld'].includes(r.localName)) continue;
      const rp = [kid(r, 'rPr'), ...looks];
      const get = (a: string) => rp.find((e) => has(e, a))?.getAttribute(a);
      const text = r.localName === 'br' ? '\n' : r.localName === 'fld' && r.getAttribute('type') === 'slidenum' ? String(c.no) : (kid(r, 't')?.textContent ?? '');
      const size = (Number(get('sz') || 1800) / 75) * scale; // hundredths of a point → px
      runs.push({
        text,
        size,
        color: colorOf(kid(rp[0], 'solidFill'), c.look) ?? color ?? rp.map((e) => colorOf(kid(e, 'solidFill'), c.look)).find((x) => x),
        bold: get('b') === '1',
        italic: get('i') === '1',
        under: !!get('u') && get('u') !== 'none',
      });
    }
    if (!runs.length) runs.push({ text: '', size: (Number(kid(p, 'endParaRPr')?.getAttribute('sz') || looks.find((e) => has(e, 'sz'))?.getAttribute('sz') || 1800) / 75) * scale });
    const bu = chain.map((e) => kids(e).find((k) => /^bu(None|Char|AutoNum|Blip)$/.test(k.localName))).find((b) => b);
    const words = runs.some((r) => r.text.trim());
    count = bu?.localName === 'buAutoNum' ? count + 1 : 0;
    const raw = bu?.getAttribute('char') || '•';
    const bullet = !words || !bu || bu.localName === 'buNone' ? undefined : bu.localName === 'buAutoNum' ? `${count + num(bu, 'startAt', 1) - 1}.` : /[\ue000-\uf8ff§]/.test(raw) ? '▪' : raw.replace(/^[lnuØü]$/, (k) => ({ l: '●', n: '■', u: '◆', Ø: '➢', ü: '✓' })[k]!);
    const space = chain.map((e) => kid(e, 'spcBef')).find((s) => s);
    const pts = kid(space, 'spcPts');
    const lines = chain.map((e) => kid(e, 'lnSpc', 'spcPct')).find((s) => s);
    return {
      runs,
      align: ({ ctr: 'center', r: 'right', just: 'justify', dist: 'justify' } as Record<string, string>)[at('algn') || ''],
      bullet,
      left: Number(at('marL') || 0) / PX,
      hang: Number(at('indent') || 0) / PX,
      before: pts ? num(pts, 'val') / 75 : (num(kid(space, 'spcPct'), 'val') / 100_000) * runs[0].size,
      line: num(lines, 'val', 100_000) / 100_000,
    };
  });
}

function table(tbl: Element, c: Ctx): Item['table'] {
  const pr = kid(tbl, 'tblPr');
  const styled = !!kid(pr, 'tableStyleId');
  const accent = c.look.scheme.get('accent1');
  return {
    cols: kids(kid(tbl, 'tblGrid'), 'gridCol').map((g) => num(g, 'w') / PX),
    rows: kids(tbl, 'tr').slice(0, 300).map((r, i) => ({
      h: num(r, 'h') / PX,
      cells: kids(r, 'tc')
        .filter((d) => d.getAttribute('hMerge') !== '1' && d.getAttribute('vMerge') !== '1')
        .map((d) => {
          const own = fillOf(kid(d, 'tcPr'), c.look);
          // the looks of table styles are not in the file; this is PowerPoint's usual one
          const head = styled && i === 0 && pr?.getAttribute('firstRow') === '1' && own === undefined && !!accent;
          return { paras: kid(d, 'txBody') ? paragraphs(kid(d, 'txBody')!, [c.styles.other, c.styles.base], c, 1, head ? '#ffffff' : undefined) : [], fill: head ? `#${accent}` : own || undefined, cs: num(d, 'gridSpan', 1), rs: num(d, 'rowSpan', 1), lines: ['T', 'R', 'B', 'L'].map((k) => fillOf(kid(d, 'tcPr', `ln${k}`), c.look) ?? (styled ? '#bbb' : '')) };
        }),
    })),
  };
}

function picture(fill: Element, c: Ctx): string | undefined {
  const blip = kid(fill, 'blip');
  const rels = c.zip.rels(c.part);
  const ref = (e: Element | undefined) => rels.get(e?.getAttribute('r:embed') || '')?.to || '';
  const svg = kids(kid(blip, 'extLst')).map((x) => ref(kid(x, 'svgBlip'))).find((x) => x);
  for (const name of [ref(blip), svg ?? '']) {
    const type = TYPES[name.split('.').pop()!.toLowerCase()];
    if (!type || !c.zip.files[name]) continue;
    c.deck.images[name] ??= { type, bytes: c.zip.files[name] };
    return name;
  }
}

export function readDeck(zip: Zip): Deck {
  const at = 'ppt/presentation.xml';
  const pres = zip.xml(at);
  if (!pres) throw new Error('damaged');
  const size = kid(pres, 'sldSz');
  const ids = kids(kid(pres, 'sldIdLst'), 'sldId');
  const deck: Deck = { kind: 'pptx', w: num(size, 'cx', 9_144_000) / PX, h: num(size, 'cy', 6_858_000) / PX, slides: [], images: {}, total: 0 };
  const rels = zip.rels(at);
  const parts = ids.map((s) => rels.get(s.getAttribute('r:id') || '')?.to ?? '').filter((p) => zip.xml(p));
  deck.total = parts.length;
  parts.slice(0, MAX_SLIDES).forEach((part, i) => {
    const slide = zip.xml(part)!;
    const up = (p: string, type: string) => [...zip.rels(p).values()].find((r) => r.type === type)?.to ?? '';
    const layoutAt = up(part, 'slideLayout');
    const masterAt = layoutAt && up(layoutAt, 'slideMaster');
    const layout = zip.xml(layoutAt);
    const master = zip.xml(masterAt);
    const theme = masterAt ? zip.xml(up(masterAt, 'theme')) : null;
    const scheme = new Map(
      kids(kid(theme, 'themeElements', 'clrScheme')).map((e) => {
        const v = kids(e)[0];
        return [e.localName, v?.getAttribute('lastClr') || v?.getAttribute('val') || '000000'];
      }),
    );
    const over = [slide, layout].map((s) => kid(s, 'clrMapOvr', 'overrideClrMapping')).find((m) => m);
    const look: Look = { scheme, map: over ?? kid(master, 'clrMap') };
    const tree = (s: Element | null) => kid(s, 'cSld', 'spTree');
    const styles = { title: kid(master, 'txStyles', 'titleStyle'), body: kid(master, 'txStyles', 'bodyStyle'), other: kid(master, 'txStyles', 'otherStyle'), base: kid(pres, 'defaultTextStyle') };
    const out: Item[] = [];
    const ctx = (p: string, behind: boolean): Ctx => ({ zip, deck, look, part: p, above: [{ tree: tree(layout) }, { tree: tree(master) }], styles, behind, no: i + 1, out });

    let bg = '';
    for (const [s, p] of [[slide, part], [layout, layoutAt], [master, masterAt]] as const) {
      const b = kid(s, 'cSld', 'bg');
      if (!b) continue;
      const blip = kid(b, 'bgPr', 'blipFill');
      const image = blip && picture(blip, ctx(p, true));
      if (image) out.push({ x: 0, y: 0, w: deck.w, h: deck.h, image });
      bg = fillOf(kid(b, 'bgPr'), look) || colorOf(kid(b, 'bgRef'), look) || '';
      break;
    }
    const all: Put = (...a) => a;
    if (slide.getAttribute('showMasterSp') !== '0') {
      if (layout?.getAttribute('showMasterSp') !== '0') walk(tree(master), ctx(masterAt, true), all);
      walk(tree(layout), ctx(layoutAt, true), all);
    }
    walk(tree(slide), ctx(part, false), all);
    deck.slides.push({ bg: bg || '#ffffff', items: out });
  });
  if (!deck.slides.length) throw new Error(ids.length ? 'damaged' : 'empty');
  return deck;
}
