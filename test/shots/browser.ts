import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** $CHROME, else the newest one Playwright has fetched, else the system's. */
function findChrome(): string {
  if (process.env.CHROME) return process.env.CHROME;
  const cache = path.join(os.homedir(), '.cache/ms-playwright');
  const dirs = fs.existsSync(cache) ? fs.readdirSync(cache).filter((d) => /^chromium/.test(d)) : [];
  const n = (d: string) => Number(d.split('-').pop()) * 2 + (d.includes('headless') ? 1 : 0);
  for (const d of dirs.sort((a, b) => n(b) - n(a)))
    for (const f of ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell', 'chrome-linux64/chrome', 'chrome-linux/chrome']) if (fs.existsSync(path.join(cache, d, f))) return path.join(cache, d, f);
  for (const f of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']) if (fs.existsSync(f)) return f;
  throw new Error('没有找到 Chrome：装一个，或用环境变量 CHROME 指定它的位置');
}

/** What makes two looks at the same page the same: the time stands still, nothing moves, chance is not one. */
const STILL = (now: number) => `(() => {
  const Real = Date;
  const at = ${now};
  globalThis.Date = class extends Real {
    constructor(...a) { a.length ? super(...a) : super(at); }
    static now() { return at; }
  };
  let seed = 1;
  Math.random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  Element.prototype.scrollIntoView = ((was) => function (o) { return was.call(this, o && typeof o === 'object' ? { ...o, behavior: 'auto' } : o); })(Element.prototype.scrollIntoView);
  const style = document.createElement('style');
  style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important;scroll-behavior:auto!important} canvas{visibility:hidden!important} ::-webkit-scrollbar{display:none}';
  const add = () => document.documentElement ? document.documentElement.append(style) : requestAnimationFrame(add);
  add();
})()`;

export interface View {
  width: number;
  height: number;
  scale: number;
  phone: boolean;
  dark: boolean;
}

export class Browser {
  private seq = 0;
  private waiting = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>();
  private listeners = new Map<string, (method: string, params: any) => void>();
  private constructor(
    private child: ChildProcess,
    private ws: WebSocket,
    private dir: string,
  ) {
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      if (m.id) {
        const w = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        if (m.error) w?.no(new Error(m.error.message));
        else w?.ok(m.result);
      } else if (m.sessionId) this.listeners.get(m.sessionId)?.(m.method, m.params);
    });
    ws.on('close', () => {
      for (const w of this.waiting.values()) w.no(new Error('浏览器退出了'));
      this.waiting.clear();
    });
  }

  /** `port`: where http://banyan.test leads. */
  static async open(port: number): Promise<Browser> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-shots-chrome-'));
    const child = spawn(
      findChrome(),
      ['--headless', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--force-color-profile=srgb', '--font-render-hinting=none', '--disable-lcd-text', '--disable-partial-raster', '--disable-skia-runtime-opts', '--disable-threaded-animation', '--disable-threaded-scrolling', '--run-all-compositor-stages-before-draw', '--remote-debugging-port=0', `--user-data-dir=${dir}`, `--host-resolver-rules=MAP banyan.test:80 127.0.0.1:${port}`, 'about:blank'],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    const url = await new Promise<string>((ok, no) => {
      let said = '';
      const t = setTimeout(() => no(new Error(`浏览器没有启动：${said.slice(-500)}`)), 15_000);
      child.on('error', no);
      child.stderr!.on('data', (d) => {
        const m = /DevTools listening on (ws:\S+)/.exec((said += d));
        if (m) (clearTimeout(t), ok(m[1]));
      });
    });
    const ws = new WebSocket(url, { maxPayload: 1 << 28 });
    await new Promise((ok, no) => (ws.on('open', ok), ws.on('error', no)));
    return new Browser(child, ws, dir);
  }

  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = ++this.seq;
    return new Promise((ok, no) => {
      this.waiting.set(id, { ok, no });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  /** A page of its own: no cookies or storage from another. */
  async page(view: View, now: number, headers: Record<string, string>): Promise<Tab> {
    const { browserContextId } = await this.send('Target.createBrowserContext');
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const tab = new Tab((m, p) => this.send(m, p, sessionId), () => this.send('Target.disposeBrowserContext', { browserContextId }));
    this.listeners.set(sessionId, tab.on);
    await tab.prepare(view, now, headers);
    return tab;
  }

  async close() {
    const gone = new Promise((r) => this.child.once('exit', r));
    await this.send('Browser.close').catch(() => {});
    await Promise.race([gone, sleep(3000)]);
    this.child.kill('SIGKILL');
    fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

export class Tab {
  /** what went wrong in the page */
  errors: string[] = [];
  private loading = new Set<string>();
  constructor(
    private send: (method: string, params?: object) => Promise<any>,
    readonly close: () => Promise<unknown>,
  ) {}

  on = (method: string, p: any) => {
    // a live stream never ends: not waited for
    if (method === 'Network.requestWillBeSent' && p.type !== 'EventSource') this.loading.add(p.requestId);
    else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') this.loading.delete(p.requestId);
    else if (method === 'Runtime.exceptionThrown') this.errors.push(String(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text).split('\n')[0]);
    else if (method === 'Page.javascriptDialogOpening') void this.send('Page.handleJavaScriptDialog', { accept: false });
  };

  async prepare(v: View, now: number, headers: Record<string, string>) {
    await Promise.all([this.send('Page.enable'), this.send('Runtime.enable'), this.send('Network.enable')]);
    await this.send('Network.setExtraHTTPHeaders', { headers });
    await this.send('Emulation.setDeviceMetricsOverride', { width: v.width, height: v.height, deviceScaleFactor: v.scale, mobile: v.phone });
    if (v.phone) await this.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await this.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: v.dark ? 'dark' : 'light' }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
    await this.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Shanghai' });
    await this.send('Emulation.setLocaleOverride', { locale: 'zh-CN' });
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source: STILL(now) });
  }

  async eval<T = any>(expression: string): Promise<T> {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  /** Another size: a phone on its side, say. */
  size = (v: View, width: number, height: number) => this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: v.scale, mobile: v.phone });

  goto = (url: string) => this.send('Page.navigate', { url });

  async until(what: string, expression: string) {
    for (const end = Date.now() + 8000; Date.now() < end; await sleep(40)) if (await this.eval(expression).catch(() => false)) return;
    throw new Error(`没有等到${what}`);
  }

  see = (selector: string) => this.until(` ${selector}`, `!!document.querySelector(${JSON.stringify(selector)})`);

  async type(selector: string, text: string) {
    await this.see(selector);
    await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.focus(); e.value = ${JSON.stringify(text)}; e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  }

  /** Waits for this in the field. */
  holds = (selector: string, text: string) => this.until(`${selector} 里的「${text}」`, `!!document.querySelector(${JSON.stringify(selector)})?.value.includes(${JSON.stringify(text)})`);

  /** The first visible thing with this label, or exactly this text but for a count after it. */
  async click(text: string, within = '') {
    const find = `[...document.querySelectorAll('button,a,[role=button],summary,span,b,h3,label,div')].filter((e) => !${JSON.stringify(within)} || e.closest(${JSON.stringify(within)})).filter((e) => (e.getAttribute('aria-label') === ${JSON.stringify(text)} || (!e.querySelector('div,button') && e.textContent.trim().replace(/[\\s\\d]+$/, '') === ${JSON.stringify(text)})) && e.getClientRects().length)[0]`;
    await this.until(`「${text}」`, `!!${find}`);
    await this.eval(`${find}.click()`);
  }

  /** Brings the heading with this text to the top, once what is above it has come in. */
  async scrollTo(text: string) {
    await this.shot();
    const find = `[...document.querySelectorAll('h2,h3,b,span')].find((e) => e.textContent.trim() === ${JSON.stringify(text)})`;
    await this.until(`「${text}」`, `!!${find}`);
    await this.eval(`${find}.scrollIntoView({ block: 'start' })`);
  }

  /** Once nothing is being loaded, and two looks in a row are the same. */
  async shot(): Promise<Buffer> {
    let was = '';
    let quiet = 0;
    for (const end = Date.now() + 10_000; Date.now() < end; await sleep(120)) {
      if (this.loading.size) {
        quiet = 0;
        continue;
      }
      if (++quiet < 3) continue;
      const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
      if (data === was) return Buffer.from(data, 'base64');
      was = data;
    }
    throw new Error('页面一直在变，停不下来');
  }
}
