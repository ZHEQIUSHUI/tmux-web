// Makes every size and form of the icon, for the web page and the four apps, from assets/icon/*.svg:
//   node scripts/icons.mjs
// Run it after changing one of those files and commit what it writes: the apps' builds only copy.
//   icon.svg, icon-small.svg             in colour; small: for 40 px and below, fewer and thicker parts
//   icon-mono.svg, icon-small-mono.svg   the shape alone
// Each is a background (colour ones only), the sun, then the tree. Dark versions are the same with other colours.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DARK = { ground: '#12332d', tree: '#dbe8ea' };
const SMALL_UP_TO = 40;

function source(name) {
  const text = fs.readFileSync(path.join(root, 'assets/icon', `${name}.svg`), 'utf8');
  const box = /viewBox="([^"]+)"/.exec(text)[1].split(' ').map(Number);
  const paths = [...text.matchAll(/<path fill="([^"]+)" fill-rule="evenodd" d="([^"]+)"\/>/g)].map(([, fill, d]) => ({ fill, d }));
  const colour = paths.length === 3;
  if (!colour && paths.length !== 2) throw new Error(`${name}.svg: expected [background,] sun, tree`);
  const [sun, tree] = paths.slice(-2);
  return { box, ground: colour ? paths[0].fill : null, sun, tree };
}
const src = { main: source('icon'), mono: source('icon-mono'), small: source('icon-small'), smallMono: source('icon-small-mono') };
const dark = (i) => ({ ...i, ground: DARK.ground, tree: { ...i.tree, fill: DARK.tree } });
const paint = (i, fill) => ({ ...i, sun: { ...i.sun, fill }, tree: { ...i.tree, fill } });
const forSize = (px) => (px <= SMALL_UP_TO ? src.small : src.main);

const shapes = (i) => [i.sun, i.tree].map((p) => `<path fill="${p.fill}" fill-rule="evenodd" d="${p.d}"/>`).join('');
const svg = (body, size = 1024, box = [0, 0, 1024, 1024]) => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="${box.join(' ')}">${body}</svg>`;

/** Edge to edge; the system cuts the corners. */
const full = (i, ground = i.ground) => `<path fill="${ground}" d="M0 0h1024v1024H0z"/>${shapes(i)}`;
/** With its own round corners, for places that show the picture as it is. */
const rounded = (i) => `<clipPath id="r"><rect width="1024" height="1024" rx="229"/></clipPath><g clip-path="url(#r)">${full(i)}</g>`;

/** Apple's corner, which bends gradually: a square of [s] at [o], corner radius [r]. */
function appleSquare(o, s, r) {
  const e = o + s;
  const p = (corner) => (a, b) => corner(a * r, b * r).map((v) => v.toFixed(2)).join(' ');
  const corner = (f) => {
    const q = p(f);
    return `L${q(1.52866, 0)}C${q(1.08849, 0)} ${q(0.86841, 0)} ${q(0.66993, 0.06549)}L${q(0.63149, 0.07491)}C${q(0.37282, 0.16906)} ${q(0.16906, 0.37282)} ${q(0.07491, 0.63149)}C${q(0, 0.86841)} ${q(0, 1.08849)} ${q(0, 1.52866)}`;
  };
  return (
    corner((a, b) => [o + a, o + b]) +
    corner((a, b) => [o + b, e - a]) +
    corner((a, b) => [e - a, e - b]) +
    corner((a, b) => [e - b, o + a])
  ).replace('L', 'M') + 'Z';
}
/** The Mac's grid: 824 of 1024, with a soft shadow. */
function mac(i) {
  const body = appleSquare(100, 824, 185.4);
  return `<defs><filter id="s" x="-10%" y="-10%" width="120%" height="125%"><feGaussianBlur stdDeviation="10"/></filter><clipPath id="m"><path d="${body}"/></clipPath></defs>
<path d="${body}" transform="translate(0 10)" fill="#000" opacity="0.3" filter="url(#s)"/>
<g clip-path="url(#m)"><g transform="translate(100 100) scale(${824 / 1024})">${full(i)}</g></g>`;
}

const png = (markup) => sharp(Buffer.from(markup)).png({ compressionLevel: 9 }).toBuffer();
const opaque = (markup) => sharp(Buffer.from(markup)).removeAlpha().png({ compressionLevel: 9 }).toBuffer();

/** The scale at which all of [i] is inside a circle of [radius] around the middle. */
async function fitCircle(i, radius) {
  const { data, info } = await sharp(Buffer.from(svg(shapes(i)))).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let far = 0;
  for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) if (data[(y * info.width + x) * 4 + 3] > 127) far = Math.max(far, Math.hypot(x + 0.5 - 512, y + 0.5 - 512));
  return radius / far;
}
const scaled = (k, body) => `<g transform="translate(${512 * (1 - k)} ${512 * (1 - k)}) scale(${k})">${body}</g>`;

/** Android's vector picture. [k]: scale around the middle; [box]: the part of the drawing that is shown */
function vector(i, dp, k = 1, box = i.box) {
  const [x, y, w, h] = box;
  const at = (v, size) => +(size / 2 - k * (v + size / 2)).toFixed(3);
  const one = (p) => `    <path
      android:fillColor="${p.fill.length === 4 ? p.fill.replace(/[0-9a-f]/gi, '$&$&') : p.fill}"
      android:fillType="evenOdd"
      android:pathData="${p.d}" />`;
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- made by scripts/icons.mjs -->
<vector xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="http://schemas.android.com/tools"
  android:width="${dp}dp"
  android:height="${dp}dp"
  android:viewportWidth="${w}"
  android:viewportHeight="${h}"
  tools:ignore="VectorPath">
  <group android:scaleX="${k.toFixed(4)}" android:scaleY="${k.toFixed(4)}" android:translateX="${at(x, w)}" android:translateY="${at(y, h)}">
${one(i.sun)}
${one(i.tree)}
  </group>
</vector>
`;
}

/** One .ico: plain bitmaps up to 64 px (what every part of Windows reads), PNG above. */
async function ico(sizes) {
  const images = [];
  for (const s of sizes) {
    const markup = svg(rounded(forSize(s)), s);
    if (s > 64) {
      images.push(await png(markup));
      continue;
    }
    const { data } = await sharp(Buffer.from(markup)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const maskRow = Math.ceil(s / 32) * 4;
    const b = Buffer.alloc(40 + s * s * 4 + maskRow * s);
    b.writeUInt32LE(40, 0);
    b.writeInt32LE(s, 4);
    b.writeInt32LE(s * 2, 8); // the picture and its mask
    b.writeUInt16LE(1, 12);
    b.writeUInt16LE(32, 14);
    b.writeUInt32LE(b.length - 40, 20);
    for (let y = 0; y < s; y++)
      for (let x = 0; x < s; x++) {
        const from = (y * s + x) * 4;
        const to = 40 + ((s - 1 - y) * s + x) * 4;
        b[to] = data[from + 2];
        b[to + 1] = data[from + 1];
        b[to + 2] = data[from];
        b[to + 3] = data[from + 3];
        if (!data[from + 3]) b[40 + s * s * 4 + (s - 1 - y) * maskRow + (x >> 3)] |= 0x80 >> (x & 7);
      }
    images.push(b);
  }
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(sizes.length, 4);
  let at = head.length;
  sizes.forEach((s, n) => {
    const e = 6 + 16 * n;
    head[e] = head[e + 1] = s % 256;
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(images[n].length, e + 8);
    head.writeUInt32LE(at, e + 12);
    at += images[n].length;
  });
  return Buffer.concat([head, ...images]);
}

const written = [];
function write(file, content) {
  const p = path.join(root, file);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  written.push(file);
}

// ---- the web page
const web = 'src/web/public';
write(`${web}/favicon.svg`, svg(rounded(src.small), 64));
write(`${web}/favicon-32.png`, await png(svg(rounded(src.small), 32)));
write(`${web}/icon-192.png`, await png(svg(rounded(src.main), 192)));
write(`${web}/icon-512.png`, await png(svg(rounded(src.main), 512)));
// Android cuts a home-screen icon to a circle or another shape: everything stays within its safe circle (80 %)
const safe = await fitCircle(src.main, 0.4 * 1024 - 8);
write(`${web}/icon-maskable-512.png`, await opaque(svg(`<path fill="${src.main.ground}" d="M0 0h1024v1024H0z"/>${scaled(safe, shapes(src.main))}`, 512)));
write(`${web}/apple-touch-icon.png`, await opaque(svg(full(src.main), 180)));
// Phones and browsers keep an icon by its address: a new picture gets a new one
const version = crypto.createHash('sha256').update(['icon', 'icon-small'].map((n) => fs.readFileSync(path.join(root, 'assets/icon', `${n}.svg`))).join('')).digest('hex').slice(0, 8);
for (const f of ['src/web/index.html', 'src/web/shell.tsx', `${web}/manifest.webmanifest`]) {
  const text = fs.readFileSync(path.join(root, f), 'utf8');
  write(f, text.replace(/(\/_tw\/(?:favicon|icon-|apple-touch-icon)[\w-]*\.(?:png|svg))(?:\?v=\w+)?/g, `$1?v=${version}`));
}

// ---- Android: 108 dp in layers. Every launcher shows at least the middle 66 dp circle; 60 leaves some air
const res = 'android/app/src/main/res';
const layer = await fitCircle(src.main, (30 / 108) * 1024);
write(`${res}/drawable/ic_launcher_foreground.xml`, vector(src.main, 108, layer));
write(`${res}/drawable/ic_launcher_monochrome.xml`, vector(paint(src.mono, '#ffffff'), 108, await fitCircle(src.mono, (30 / 108) * 1024)));
write(`${res}/drawable/ic_notification.xml`, vector(paint(src.smallMono, '#ffffff'), 24));
write(
  `${res}/values/ic_launcher.xml`,
  `<?xml version="1.0" encoding="utf-8"?>
<!-- made by scripts/icons.mjs -->
<resources>
  <color name="ic_launcher_background">${src.main.ground}</color>
</resources>
`,
);
write(
  `${res}/mipmap-anydpi/ic_launcher.xml`,
  `<?xml version="1.0" encoding="utf-8"?>
<!-- made by scripts/icons.mjs -->
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
  <background android:drawable="@color/ic_launcher_background" />
  <foreground android:drawable="@drawable/ic_launcher_foreground" />
  <monochrome android:drawable="@drawable/ic_launcher_monochrome" />
</adaptive-icon>
`,
);

// ---- iPhone and iPad: light, dark, and grey for the system to tint
const ios = 'ios/App/Assets.xcassets/AppIcon.appiconset';
write(`${ios}/icon-1024.png`, await opaque(svg(full(src.main))));
write(`${ios}/icon-dark-1024.png`, await opaque(svg(full(dark(src.main)))));
write(`${ios}/icon-tinted-1024.png`, await sharp(Buffer.from(svg(full(paint(src.mono, '#fff'), '#000')))).removeAlpha().toColourspace('b-w').png({ compressionLevel: 9 }).toBuffer());

// ---- Mac: build.sh packs the folder into AppIcon.icns
for (const s of [16, 32, 128, 256, 512])
  for (const x of [1, 2]) write(`mac/AppIcon.iconset/icon_${s}x${s}${x === 2 ? '@2x' : ''}.png`, await png(svg(mac(forSize(s)), s * x)));

// ---- Windows
write('windows/app.ico', await ico([16, 20, 24, 32, 40, 48, 64, 128, 256]));
write('windows/ui/icon.png', await png(svg(rounded(src.main), 192)));

console.log(written.map((f) => `${f}  ${(fs.statSync(path.join(root, f)).size / 1024).toFixed(1)} KB`).join('\n'));
