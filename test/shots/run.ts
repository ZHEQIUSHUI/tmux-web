// Do the pages still look as they did? Every page is drawn from the same made-up data (data.ts) as it is in another
// commit and as it is here, in one browser at the same time, and the two are compared dot by dot. No pictures are
// kept in the repository: fonts and browsers differ from one machine to the next, so both are always made here.
//
//   npm run shots                        this folder against main
//   npm run shots -- <commit>            against another commit; `self`: against itself, which must find nothing
//   npm run shots -- [...] --only 对话    only the pages whose name has this in it
//
//   npm run shots -- [...] --out 目录     somewhere else than .dev/shots
//
// Leaves .dev/shots/: new/ (every page), changed/ (before, after, and where they differ).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Browser, type Tab, type View } from './browser';
import { ANSWERS, FILE_TEXT, live, NOW } from './data';

const HOME = 'http://banyan.test/';
type Side = 'old' | 'new';

interface Shot {
  name: string;
  hash?: string;
  /** not signed in */
  out?: true;
  dark?: true;
  go?: (t: Tab, phone: boolean) => Promise<void>;
}
const openProject = async (t: Tab) => {
  await t.click('项目');
  await t.click('商城改版');
  await t.see('.board');
};
const PAGES: Shot[] = [
  { name: '登录', out: true, go: (t) => t.see('.login-form') },
  { name: '会话列表', dark: true, go: async (t, phone) => (phone ? t.click('会话') : t.see('.s-main')) },
  { name: '对话', hash: '#/s/1', dark: true, go: (t) => t.see('.msg table') },
  { name: '没删掉的会话', hash: '#/s/5', dark: true, go: (t) => t.see('.del-pending') },
  { name: '会话设置', hash: '#/s/1', go: async (t) => (await t.see('.msg table'), await t.click('设置', '.pane-head'), await t.see('.overlay form')) },
  { name: '文件', hash: '#/s/1', go: async (t) => (await t.click('文件', '.pane-head'), await t.click('checkout.tsx'), await t.see('.pane pre, .pane code')) },
  { name: '项目看板', dark: true, go: openProject },
  { name: '项目其他看板', go: async (t) => (await openProject(t), await t.scrollTo('定时看板')) },
  { name: '项目消息记录', go: async (t) => (await openProject(t), await t.click('消息记录')) },
  { name: '项目设置', go: async (t) => (await openProject(t), await t.click('项目设置')) },
  { name: '服务器资源', go: async (t) => (await t.click('服务器资源'), await t.see('.st-bar')) },
  { name: '新建会话', go: async (t) => (await t.click('新建'), await t.click('会话', '.new-menu'), await t.see('.overlay form')) },
];
const DESK: View = { width: 1280, height: 800, scale: 1, phone: false, dark: false };
const PHONE: View = { width: 390, height: 844, scale: 2, phone: true, dark: false };

const say = (s: string) => console.log(s);
const fail = (s: string): never => {
  console.error(s);
  process.exit(2);
};

/** The web app of one side, built in a folder of its own: dist/ here is left alone (it may be the one in use). */
async function build(dir: string, ref: string | null): Promise<string> {
  fs.mkdirSync(dir, { recursive: true });
  // as it is here, also what isn't committed; or as it was in that commit
  if (ref === null) fs.cpSync('src', path.join(dir, 'src'), { recursive: true });
  else {
    const tar = spawnSync('git', ['archive', ref, 'src'], { maxBuffer: 1 << 30 });
    if (tar.status !== 0 || spawnSync('tar', ['-x', '-C', dir], { input: tar.stdout }).status !== 0) fail(`取不到 ${ref} 的代码：${tar.stderr}`);
  }
  // both are built the same way
  for (const f of ['build.mjs', 'package.json', 'tsconfig.json', 'scripts']) fs.cpSync(f, path.join(dir, f), { recursive: true });
  fs.symlinkSync(path.resolve('node_modules'), path.join(dir, 'node_modules'));
  let said = '';
  const code = await new Promise((r) => {
    const p = spawn(process.execPath, ['build.mjs', '--no-compress'], { cwd: dir });
    for (const s of [p.stdout, p.stderr]) s.on('data', (d) => (said += d));
    p.on('close', r);
  });
  if (code !== 0) fail(`${ref ?? '当前代码'} 构建失败：\n${said.slice(-2000)}`);
  return path.join(dir, 'dist/web');
}

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/json', '.woff2': 'font/woff2' };
/** Both sides at one address: a tab says with a header which it is. */
function serve(web: Record<Side, string>, missing: Set<string>) {
  return http.createServer((req, res) => {
    const url = new URL(req.url!, HOME);
    const p = decodeURIComponent(url.pathname);
    if (p.startsWith('/_tw/api/')) {
      const name = p.slice('/_tw/api/'.length);
      if (req.headers.accept?.includes('event-stream')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [event, data] of live(name, url.searchParams)) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        return;
      }
      const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (req.headers['x-shots-out']) return json(401, { error: '未登录' });
      const hit = req.method === 'GET' ? ANSWERS.find(([re]) => re.test(name)) : undefined;
      if (!hit && name.endsWith('/files/read')) return res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-file-size': Buffer.byteLength(FILE_TEXT) }).end(FILE_TEXT);
      if (!hit) missing.add(`${req.method} ${name}`);
      return hit ? json(200, hit[1]) : json(404, { error: '假数据里没有' });
    }
    const root = web[req.headers['x-shots-side'] === 'old' ? 'old' : 'new'];
    const file = path.join(root, p === '/' ? 'index.html' : path.normalize(p));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(fs.readFileSync(file));
  });
}

/** In the browser, which can read pictures: how many dots differ, and the two beside a map of where. */
const COMPARE = `async (a, b) => {
  const [x, y] = await Promise.all([a, b].map(async (d) => createImageBitmap(await (await fetch('data:image/png;base64,' + d)).blob())));
  const w = Math.max(x.width, y.width), h = Math.max(x.height, y.height);
  const dots = (i) => { const c = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true }); c.drawImage(i, 0, 0); return c.getImageData(0, 0, w, h); };
  const p = dots(x), q = dots(y);
  let n = 0;
  const map = new ImageData(w, h);
  for (let i = 0; i < p.data.length; i += 4) {
    const off = Math.max(...[0, 1, 2, 3].map((k) => Math.abs(p.data[i + k] - q.data[i + k])));
    if (off) n++;
    const g = 200 + (q.data[i] + q.data[i + 1] + q.data[i + 2]) / 14;
    map.data.set(off ? [220, 0, 40, 255] : [g, g, g, 255], i);
  }
  if (!n) return { n, png: '' };
  const out = new OffscreenCanvas(w * 3 + 40, h), c = out.getContext('2d');
  c.fillStyle = '#667'; c.fillRect(0, 0, out.width, h);
  c.drawImage(x, 0, 0); c.drawImage(y, w + 20, 0); c.putImageData(map, 2 * w + 40, 0);
  const bytes = new Uint8Array(await (await out.convertToBlob({ type: 'image/png' })).arrayBuffer());
  let s = ''; for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return { n, png: btoa(s) };
}`;

const args = process.argv.slice(2);
const at = args.indexOf('--only');
const only = at >= 0 ? args.splice(at, 2)[1] : '';
const to = args.indexOf('--out');
const out = path.resolve(to >= 0 ? args.splice(to, 2)[1] : '.dev/shots');
const against = args[0] ?? 'main';
const started = Date.now();
const took = () => `${((Date.now() - started) / 1000).toFixed(0)} 秒`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-shots-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => process.exit(130));

const base = against === 'self' ? null : spawnSync('git', ['rev-parse', '--verify', '-q', `${against}^{commit}`], { encoding: 'utf8' }).stdout.trim() || fail(`没有这个提交：${against}`);
const [oldWeb, newWeb] = await Promise.all([build(path.join(tmp, 'old'), base), build(path.join(tmp, 'new'), null)]);
say(`两份都构建好了（${took()}），开始截图`);

const missing = new Set<string>();
const server = serve({ old: oldWeb, new: newWeb }, missing);
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const browser = await Browser.open((server.address() as AddressInfo).port);
for (const d of ['new', 'changed']) {
  fs.rmSync(path.join(out, d), { recursive: true, force: true });
  fs.mkdirSync(path.join(out, d), { recursive: true });
}

const jobs = PAGES.filter((p) => p.name.includes(only)).flatMap((p) => [DESK, PHONE].flatMap((v) => [{ p, v }, ...(p.dark ? [{ p, v: { ...v, dark: true } }] : [])]));
const changed: string[] = [];
const broken: string[] = [];
async function take(p: Shot, v: View, side: Side): Promise<{ png?: Buffer; error: string }> {
  const t = await browser.page(v, NOW, { 'X-Shots-Side': side, ...(p.out ? { 'X-Shots-Out': '1' } : {}) });
  try {
    await t.goto(HOME + (p.hash ?? ''));
    await p.go?.(t, v.phone);
    const png = await t.shot();
    return { png, error: t.errors.join('；') };
  } catch (e: any) {
    return { error: [e.message, ...t.errors].join('；') };
  } finally {
    await t.close();
  }
}
const desk = await browser.page(DESK, NOW, {});
async function one({ p, v }: (typeof jobs)[number]) {
  const name = `${p.name}-${v.phone ? '手机' : '电脑'}${v.dark ? '-深色' : ''}`;
  const [was, is] = await Promise.all([take(p, v, 'old'), take(p, v, 'new')]);
  if (is.png) fs.writeFileSync(path.join(out, 'new', `${name}.png`), is.png);
  // an old version that can't show it: nothing to compare with, but no fault of this one
  if (is.error) return void broken.push(`${name}：${is.error}${was.error ? '（对比的那份也一样）' : ''}`);
  if (!was.png) return void changed.push(`${name}：对比的那份截不出来（${was.error}）`);
  if (was.png.equals(is.png!)) return;
  const { n, png } = await desk.eval<{ n: number; png: string }>(`(${COMPARE})(${JSON.stringify(was.png.toString('base64'))}, ${JSON.stringify(is.png!.toString('base64'))})`);
  if (!n) return;
  fs.writeFileSync(path.join(out, 'changed', `${name}.png`), Buffer.from(png, 'base64'));
  changed.push(`${name}：${n} 个点不同`);
}
const queue = [...jobs];
await Promise.all(Array.from({ length: Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2))) }, async () => {
  for (let j; (j = queue.shift()); ) await one(j);
}));
await browser.close();
server.closeAllConnections();
server.close();

for (const m of missing) broken.push(`假数据里没有这个接口：${m}（补在 test/shots/data.ts）`);
say(`对比 ${against === 'self' ? '自己' : against}：${jobs.length} 张，${changed.length} 张有变化，${broken.length} 处出错，用时 ${took()}`);
for (const l of [...broken.map((b) => `✗ ${b}`), ...changed.sort().map((c) => `≠ ${c}`)]) say(`  ${l}`);
if (changed.length) say(`对照图（改前｜改后｜不同的地方）：${path.join(out, 'changed')}`);
process.exit(broken.length ? 2 : changed.length ? 1 : 0);
