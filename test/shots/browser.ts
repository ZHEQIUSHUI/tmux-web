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

/** A mouse, also where none is plugged in: otherwise a computer's pages are drawn as on a touch screen. (A phone's view takes it away again.) */
const MOUSE = '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4';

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
  // what is still to come, for BUSY below: short timers, and when the page last changed
  const soon = new Set();
  const later = window.setTimeout, never = window.clearTimeout;
  window.setTimeout = (f, ms = 0, ...a) => {
    if (typeof f !== 'function') return later(f, ms, ...a);
    const id = later(() => (soon.delete(id), f(...a)), ms);
    // (the model of a session is asked for 0.8 s after its state has changed)
    if (!(ms > 1000)) soon.add(id);
    return id;
  };
  window.clearTimeout = (id) => (soon.delete(id), never(id));
  // live streams that haven't told yet what they open with; the server ends that with "said"
  const quiet = new Set();
  const streams = (window.__streams = new Set());
  window.EventSource = class extends EventSource {
    constructor(...a) {
      super(...a);
      quiet.add(this);
      streams.add(this);
      this.addEventListener('said', () => quiet.delete(this));
    }
    close() {
      quiet.delete(this);
      streams.delete(this);
      super.close();
    }
  };
  const still = (window.__still = { soon, quiet, changes: 0 });
  // A browser gives the focus of an autofocus once per page, with some later frame, and not if something has it by then:
  // on a busy machine another field gets it. Here each gets it, as soon as it is there.
  const seen = new MutationObserver((all) => {
    still.changes++;
    for (const { addedNodes } of all)
      for (const n of addedNodes) if (n.isConnected && n.nodeType === 1) (n.autofocus ? n : n.querySelector('[autofocus]'))?.focus();
  });
  seen.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const add = () => document.documentElement ? document.documentElement.append(style) : requestAnimationFrame(add);
  add();
})()`;

/**
 * What the page is still busy with, looked at over three frames; '' once it is at rest. What comes
 * in late moves what is below it, or how far can be scrolled, so whatever is done before that may be undone.
 */
const BUSY = `(async () => {
  const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
  const look = () => JSON.stringify([__still.changes, innerWidth, innerHeight, document.documentElement.scrollHeight, [...document.querySelectorAll('*')].flatMap((e, i) => (e === document.activeElement ? [i, 'focus'] : []).concat(e.scrollTop || e.scrollLeft ? [i, e.scrollTop, e.scrollLeft, e.scrollHeight] : []))]);
  await document.fonts.ready;
  const was = look();
  await frame(), await frame(), await frame();
  if (document.readyState !== 'complete') return '页面还没读完';
  if (document.fonts.status !== 'loaded') return '字体';
  if ([...document.images].some((i) => !i.complete && i.loading !== 'lazy')) return '图片';
  if (document.getAnimations().some((a) => a.playState === 'running')) return '动画';
  if (__still.quiet.size) return '实时推送';
  if (__still.soon.size) return '定时器';
  return look() === was ? '' : '内容、焦点或滚动位置';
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
      ['--headless', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--force-color-profile=srgb', '--font-render-hinting=none', '--disable-lcd-text', '--disable-partial-raster', '--disable-skia-runtime-opts', '--disable-threaded-animation', '--disable-threaded-scrolling', '--run-all-compositor-stages-before-draw', MOUSE, '--remote-debugging-port=0', `--user-data-dir=${dir}`, `--host-resolver-rules=MAP banyan.test:80 127.0.0.1:${port}`, 'about:blank'],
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
  private asked = 0;
  constructor(
    private send: (method: string, params?: object) => Promise<any>,
    readonly close: () => Promise<unknown>,
  ) {}

  on = (method: string, p: any) => {
    // a live stream never ends, and of a worker's script only the worker is told: not waited for
    if (method === 'Network.requestWillBeSent' && p.type !== 'EventSource' && !/-worker-\w+\.m?js$/.test(p.request.url)) (this.asked++, this.loading.add(p.requestId));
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
    // each page has the focus, also with others open beside it
    await this.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await this.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Shanghai' });
    await this.send('Emulation.setLocaleOverride', { locale: 'zh-CN' });
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source: STILL(now) });
  }

  /** Whether the page has a mouse to go by is what it should be: what shows only under one depends on it. */
  async hasMouse(yes: boolean) {
    if ((await this.eval(`matchMedia('(hover: hover)').matches`)) !== yes) throw new Error(yes ? '这里应该有鼠标' : '这里应该是触屏');
  }

  async eval<T = any>(expression: string): Promise<T> {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  /** Another size: a phone on its side, say. */
  size = (v: View, width: number, height: number) => this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: v.scale, mobile: v.phone });

  goto = (url: string) => this.send('Page.navigate', { url });

  /** Loads the page anew; `first` runs before anything of it does. */
  async reload(first = '') {
    await this.rest(); // what is broken off is never told to have ended
    if (first) await this.send('Page.addScriptToEvaluateOnNewDocument', { source: first });
    await this.eval(`window.old = true`);
    await this.send('Page.reload');
    await this.until('重新打开的页面', `!window.old && document.readyState === 'complete'`);
    await this.rest();
  }

  /** Two fingers on it, this many times as far apart in the end; `lift`: and off again. */
  async pinch(selector: string, times: number, lift = true) {
    await this.see(selector);
    await this.rest();
    const [x, y] = await this.eval<number[]>(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.left + r.width / 2, (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2]; })()`);
    const from = times > 1 ? 40 : 120;
    const at = (d: number) => [{ x: x - d / 2, y, id: 0 }, { x: x + d / 2, y, id: 1 }];
    await this.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(from) });
    for (let i = 1; i <= 5; i++) await this.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(from * (1 + ((times - 1) * i) / 5)) });
    if (lift) await this.lift();
  }
  /** One finger in the middle of it, pulled down by this much (up: less than nothing), 4 px a frame; `lift`: and off again. Doesn't wait for the page to be at rest. */
  async drag(selector: string, by: number, lift = true) {
    const [x, y] = await this.eval<number[]>(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    const at = (d: number) => [{ x, y: y - by / 2 + d, id: 0 }];
    await this.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0) });
    for (let d = 4; d <= Math.abs(by); d += 4) {
      await this.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(Math.sign(by) * d) });
      await this.eval(`new Promise((r) => requestAnimationFrame(() => r()))`);
    }
    if (lift) await this.lift();
  }
  /** A mouse's wheel turned over the middle of it. */
  async wheel(selector: string, by: number) {
    const [x, y] = await this.eval<number[]>(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: by });
  }
  lift = () => this.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  /**
   * A finger on it: a tap, a swipe that starts there, and held for a while. Nothing of that is to be seen once it
   * has gone, though a browser leaves :hover on what was touched last; and while it is pressed, that shows.
   * What a tap does is left out.
   */
  async finger(selector: string) {
    // brought there each time: a swipe may have scrolled
    const aim = async () => {
      await this.show(selector);
      await this.rest();
      const [x, y, hit] = await this.eval<[number, number, boolean]>(`(() => {
        if (!window.noClicks) addEventListener('click', (e) => (e.preventDefault(), e.stopImmediatePropagation()), (window.noClicks = true));
        const e = document.querySelector(${JSON.stringify(selector)}), r = e.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + Math.min(r.height / 2, 24);
        return [x, y, e.contains(document.elementFromPoint(x, y))];
      })()`);
      if (!hit) throw new Error(`手指点不到 ${selector}`);
      return { x, y };
    };
    await aim();
    const look = () => this.eval<string[]>(`[...document.querySelectorAll('#app *')].map((e) => { const s = getComputedStyle(e); return [String(e.className).trim(), s.backgroundColor, s.backgroundImage, s.borderColor, s.color, s.opacity, s.filter, s.outline, s.textDecorationLine, s.visibility, s.display].join(' '); })`);
    const was = await look();
    for (const how of ['点', '滑', '长按']) {
      const { x, y } = await aim();
      await this.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      if (how === '长按') await sleep(700);
      if (how === '滑') for (let i = 1; i <= 6; i++) await this.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - i * 12 }] });
      // (a phone takes a long press for itself, and tells the page that it is over)
      if (how === '长按') await this.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
      else await this.lift();
      await sleep(250); // Chrome shows a tap as pressed for 0.15 s after it
      await this.rest();
      const is = await look();
      const left = is.findIndex((l, i) => l !== was[i]);
      if (left >= 0) throw new Error(`${how}过 ${selector} 以后还留着：${was[left]} → ${is[left]}`);
    }
    // Chrome doesn't make a touch sent like this :active; the button of a mouse does
    const at = await aim();
    const mouse = (type: string) => this.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
    await mouse('mousePressed');
    const pressed = await look();
    await mouse('mouseReleased');
    if (pressed.join() === was.join()) throw new Error(`按住 ${selector} 时看不出来`);
  }

  async until(what: string, expression: string) {
    for (const end = Date.now() + 8000; Date.now() < end; await sleep(40)) if (await this.eval(expression).catch(() => false)) return;
    throw new Error(`没有等到${what}`);
  }

  see = (selector: string) => this.until(` ${selector}`, `!!document.querySelector(${JSON.stringify(selector)})`);

  async type(selector: string, text: string) {
    await this.see(selector);
    await this.rest(); // the focus scrolls to it
    await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.focus(); e.value = ${JSON.stringify(text)}; e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  }

  /** Waits for this in the field. */
  holds = (selector: string, text: string) => this.until(`${selector} 里的「${text}」`, `!!document.querySelector(${JSON.stringify(selector)})?.value.includes(${JSON.stringify(text)})`);

  /** Until nothing is being loaded and the page is at rest: only then is it touched, or looked at. */
  async rest() {
    let busy = '';
    for (const end = Date.now() + 10_000; Date.now() < end; await sleep(10)) {
      const asked = this.asked;
      busy = this.loading.size ? '网络请求' : await this.eval<string>(BUSY).catch(() => '换页');
      if (!busy && !this.loading.size && asked === this.asked) return;
    }
    throw new Error(`页面一直在变，停不下来（${busy || '网络请求'}）`);
  }

  /** Scrolls to it, and it stays there. */
  async show(selector: string, block: 'start' | 'center' = 'center') {
    await this.see(selector);
    await this.bring(`document.querySelector(${JSON.stringify(selector)})`, block);
  }
  private async bring(find: string, block: 'start' | 'center') {
    await this.rest();
    await this.eval(`${find}.scrollIntoView({ block: '${block}' })`);
  }

  /** Clicks it. */
  async press(selector: string) {
    await this.see(selector);
    await this.rest();
    await this.eval(`document.querySelector(${JSON.stringify(selector)}).click()`);
  }

  /** The first visible thing with this label, or exactly this text but for a count after it. */
  async click(text: string, within = '') {
    const find = `[...document.querySelectorAll('button,a,[role=button],summary,span,b,h3,label,div')].filter((e) => !${JSON.stringify(within)} || e.closest(${JSON.stringify(within)})).filter((e) => (e.getAttribute('aria-label') === ${JSON.stringify(text)} || (!e.querySelector('div,button') && e.textContent.trim().replace(/[\\s\\d]+$/, '') === ${JSON.stringify(text)})) && e.getClientRects().length)[0]`;
    await this.until(`「${text}」`, `!!${find}`);
    await this.rest();
    await this.eval(`${find}.click()`);
  }

  /** Brings the heading with this text to the top, once what is above it has come in. */
  async scrollTo(text: string) {
    const find = `[...document.querySelectorAll('h2,h3,b,span')].find((e) => e.textContent.trim() === ${JSON.stringify(text)})`;
    await this.until(`「${text}」`, `!!${find}`);
    await this.bring(find, 'start');
  }

  /** At rest, and two looks in a row are the same. */
  async shot(): Promise<Buffer> {
    let was = '';
    for (const end = Date.now() + 10_000; Date.now() < end; ) {
      await this.rest();
      const { data } = await this.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true });
      if (data === was) return Buffer.from(data, 'base64');
      was = data;
    }
    throw new Error('页面一直在变，停不下来（画面）');
  }
}
