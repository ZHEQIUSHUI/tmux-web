// Builds the server bundle (dist/server.js) and the web app (dist/web), with precompressed assets.
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { compressAll } from './scripts/compress.mjs';
import { shape } from './scripts/shape.mjs';

const watch = process.argv.includes('--watch');
const out = 'dist';
const webOut = path.join(out, 'web');

const serverOptions = {
  entryPoints: ['src/server/index.ts'],
  outfile: path.join(out, 'server.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  packages: 'external',
  sourcemap: true,
  logLevel: 'info',
};

/** `import url from 'worker:./file.ts'`: a worker, bundled by itself for the same browsers, loaded when it is used. */
const workerFiles = {
  name: 'worker',
  setup(build) {
    build.onResolve({ filter: /^worker:/ }, (a) => ({ path: `${path.basename(a.path, '.ts')}.mjs`, namespace: 'worker', pluginData: path.resolve(a.resolveDir, a.path.slice(7)) }));
    build.onLoad({ filter: /.*/, namespace: 'worker' }, async (a) => {
      const { target, minify } = webOptions;
      const r = await esbuild.build({ entryPoints: [a.pluginData], bundle: true, format: 'esm', target, minify, write: false, metafile: true, logLevel: 'warning' });
      return { contents: r.outputFiles[0].contents, loader: 'file', watchFiles: Object.keys(r.metafile.inputs).map((f) => path.resolve(f)) };
    });
  },
};

const webOptions = {
  entryPoints: { main: 'src/web/main.tsx' },
  outdir: path.join(webOut, '_tw', 'assets'),
  bundle: true,
  splitting: true,
  format: 'esm',
  target: ['chrome100', 'safari15', 'firefox100'],
  minify: !watch,
  jsx: 'automatic',
  jsxImportSource: 'preact',
  entryNames: '[name]-[hash]',
  chunkNames: '[name]-[hash]',
  assetNames: '[name]-[hash]',
  metafile: true,
  logLevel: 'info',
  legalComments: 'none',
  plugins: [workerFiles],
  define: { __SHAPE__: JSON.stringify(shape()) },
  // to find out where an error on the page was (npm run where). The files' names come from the paths too: those of a linked
  // node_modules are taken as if it were really there, as where the server was built.
  ...(process.argv.includes('--linked') && { preserveSymlinks: true }),
  ...(process.argv.includes('--maps') && { sourcemap: 'external' }),
};

function writeHtml(meta) {
  const [js, entry] = Object.entries(meta.outputs).find(([, o]) => o.entryPoint === 'src/web/main.tsx');
  const css = entry.cssBundle;
  const rel = (f) => '/' + path.relative(webOut, f).split(path.sep).join('/');
  let html = fs.readFileSync('src/web/index.html', 'utf8');
  html = html.replace('<!--CSS-->', css ? `<link rel="stylesheet" href="${rel(css)}" />` : '');
  html = html.replace('<!--JS-->', `<script type="module" src="${rel(js)}"></script>`);
  fs.writeFileSync(path.join(webOut, 'index.html'), html);
}

/** The login page's scene as one file for the iOS and Android apps' server list (see src/web/app-scene.ts). */
async function buildAppScene() {
  const r = await esbuild.build({ entryPoints: ['src/web/app-scene.ts'], bundle: true, format: 'iife', target: webOptions.target, minify: true, write: false, legalComments: 'none' });
  const js = r.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  fs.mkdirSync('app-scene', { recursive: true });
  fs.writeFileSync('app-scene/scene.html', fs.readFileSync('src/web/app-scene.html', 'utf8').replace('<!--JS-->', () => js.trim()));
}

function report() {
  const rows = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(m?js|css|html)$/.test(ent.name) && fs.existsSync(p + '.br'))
        rows.push(`${path.relative(webOut, p).padEnd(40)} ${(fs.statSync(p).size / 1024).toFixed(1).padStart(7)} KB  br ${(fs.statSync(p + '.br').size / 1024).toFixed(1).padStart(6)} KB`);
    }
  };
  walk(webOut);
  console.log(rows.join('\n'));
}

// Keep earlier hashed assets for a while: pages opened before a rebuild still load their lazy
// chunks (the terminal) by the old names. Everything else is rebuilt from scratch.
const assetsDir = path.join(webOut, '_tw', 'assets');
const KEEP_MS = 7 * 24 * 3600 * 1000;
for (const ent of fs.existsSync(webOut) ? fs.readdirSync(webOut) : []) {
  if (ent !== '_tw') fs.rmSync(path.join(webOut, ent), { recursive: true, force: true });
}
for (const ent of fs.existsSync(path.join(webOut, '_tw')) ? fs.readdirSync(path.join(webOut, '_tw')) : []) {
  if (ent !== 'assets') fs.rmSync(path.join(webOut, '_tw', ent), { recursive: true, force: true });
}
for (const ent of fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir) : []) {
  const p = path.join(assetsDir, ent);
  if (Date.now() - fs.statSync(p).mtimeMs > KEEP_MS) fs.rmSync(p, { force: true });
}
fs.mkdirSync(webOut, { recursive: true });
// icons + manifest. Everything of ours lives under /_tw/ so proxied apps can use any other path.
fs.cpSync('src/web/public', path.join(webOut, '_tw'), { recursive: true });
// what pdf.js fetches for some PDFs only: Chinese character tables, standard fonts, picture decoders
for (const d of ['cmaps', 'standard_fonts', 'iccs', 'wasm'])
  fs.cpSync(path.join('node_modules/pdfjs-dist', d), path.join(webOut, '_tw', 'pdfjs', d), { recursive: true, filter: (f) => !/quickjs/i.test(f) });

fs.cpSync('node_modules/pdfjs-dist/LICENSE', path.join(webOut, '_tw', 'pdfjs', 'LICENSE'));
for (const p of ['mammoth', 'fflate', '@xmldom/xmldom']) fs.cpSync(path.join('node_modules', p, 'LICENSE'), path.join(webOut, '_tw', 'licenses', `${p.split('/').pop()}.txt`));

if (watch) {
  const webPlugin = {
    name: 'html',
    setup(build) {
      build.onEnd((r) => r.metafile && writeHtml(r.metafile));
    },
  };
  const s = await esbuild.context(serverOptions);
  const w = await esbuild.context({ ...webOptions, plugins: [workerFiles, webPlugin] });
  await Promise.all([s.watch(), w.watch()]);
} else {
  await esbuild.build(serverOptions);
  const r = await esbuild.build(webOptions);
  await buildAppScene();
  writeHtml(r.metafile);
  // --no-compress: for a build that is only looked at (npm run shots)
  if (!process.argv.includes('--no-compress')) {
    const n = await compressAll(webOut);
    report();
    console.log(`压缩 ${n.made} 个，沿用 ${n.kept} 个`);
  }
}
