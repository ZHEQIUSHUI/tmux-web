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
import { WebSocketServer } from 'ws';
import { Browser, type Tab, type View } from './browser';
import { LONG_CHAT } from './long-chat';
import { ANSWERS, FILE_TEXT, live, NOW, PDF, TERMINAL } from './data';

const HOME = 'http://banyan.test/';
type Side = 'old' | 'new';

interface Shot {
  name: string;
  hash?: string;
  /** not signed in */
  out?: true;
  dark?: true;
  /** only as on a phone */
  phone?: true;
  go?: (t: Tab, phone: boolean) => Promise<void>;
}
const openProject = async (t: Tab) => {
  await t.click('项目');
  await t.click('商城改版');
  await t.see('.board');
};
/** From now on the project's next answers are no good: broken off midway, or without its members. `bad`: how many are still to come. */
const badAnswers = (t: Tab, how: 'cut' | 'odd', many: number) =>
  t.eval(`(() => {
    window.bad = ${many};
    window.faults = 0;
    new MutationObserver(() => document.querySelector('.fault') && window.faults++).observe(document.body, { childList: true, subtree: true });
    const was = window.fetch;
    window.fetch = async (url, o) => {
      const r = await was(url, o);
      if (!String(url).endsWith('/projects/1') || !window.bad) return r;
      window.bad--;
      const text = await r.text();
      if (${how === 'cut'}) return new Response(text.slice(0, text.length / 2), { status: 200 });
      const { members, ...rest } = JSON.parse(text);
      return new Response(JSON.stringify(rest), { status: 200 });
    };
    document.dispatchEvent(new Event('visibilitychange')); // back from another app: it asks at once
  })()`);
const newProject = async (t: Tab, phone: boolean) => {
  if (phone) {
    await t.click('新建');
    await t.click('项目', '.new-menu');
  } else await t.click('+ 团队项目');
  // both come a little later and move what is seen: the machines, and the browser's autofocus, which scrolls to the name
  await t.until('运行主机和名称框的焦点', `document.querySelector('.proj-form')?.innerText.includes('运行主机') && document.activeElement?.placeholder === '例如：推理加速重构'`);
};
/** On its side and back again: that goes to the computer's layout and back, and what was typed must live through it. */
async function turn(t: Tab, typed: [selector: string, text: string][]) {
  for (const [w, h] of [[PHONE.height, PHONE.width], [PHONE.width, PHONE.height]]) {
    await t.size(PHONE, w, h);
    await t.see(w > h ? '.sidebar' : '.m-home');
    for (const [selector, text] of typed) await t.holds(selector, text);
  }
}
/** Typing on its side, 110 left above the keyboard: the box is there whole, and `bar` comes back afterwards. */
async function lying(t: Tab, box: string, bar: string) {
  const shown = (what: string) => `(() => { const r = document.querySelector(${JSON.stringify(what)}).getBoundingClientRect(); return r.height > 0 && r.top >= 0 && r.bottom <= innerHeight; })()`;
  await t.type(box, '第一行\n第二行\n第三行\n第四行\n第五行');
  await t.size(PHONE, PHONE.height, 110);
  await t.until('横屏时完整的输入框', `innerHeight === 110 && ${shown(box)}`);
  await t.eval(`document.activeElement.blur()`);
  await t.size(PHONE, PHONE.height, PHONE.width);
  await t.until('收起键盘后的标题栏', shown(bar));
  await t.eval(`document.querySelector(${JSON.stringify(box)}).focus()`);
  await t.size(PHONE, PHONE.height, 110);
  await t.until('横屏时完整的输入框', `innerHeight === 110 && ${shown(box)}`);
}
/** The keys the page sends from now on, in the order they went. */
const watchKeys = (t: Tab) => t.eval(`(() => { const was = fetch; window.sent = []; window.fetch = (u, o) => { if (/\\/(keys|input)$/.test(u)) sent.push(...Object.values(JSON.parse(o.body)).flat()); return was(u, o); }; })()`);
const sent = (t: Tab, ...keys: string[]) => t.until(`按键 ${keys.join(' ')}`, `sent.join(' ') === ${JSON.stringify(keys.join(' '))}`);
/** The server says what a session is at now. */
const tells = (t: Tab, sid: number, data: object) => t.eval(`__streams.forEach((s) => s.dispatchEvent(new MessageEvent('state', { data: ${JSON.stringify(JSON.stringify({ sid, data }))} })))`);
/** What is asked of the server from now on, but for reading: none of it goes there. `say`: what it answers, or nothing for no connection. */
const watchAsks = (t: Tab, say: string | null = '[]', status = 200) =>
  t.eval(`(() => { const was = fetch; window.asked = []; window.fetch = async (u, o) => { if (!o?.method || o.method === 'GET') return was(u, o); asked.push(o.method + ' ' + String(u).replace(/^.*?\\/sessions\\//, '') + ' ' + (o.body ?? '')); ${say === null ? "throw new TypeError('Failed to fetch')" : `return new Response(${JSON.stringify(say)}, { status: ${status}, headers: { 'content-type': 'application/json' } })`}; }; })()`);
const asked = (t: Tab, ...what: string[]) => t.until(`发出 ${what.join('、')}`, `${JSON.stringify(what)}.every((w, i) => asked[i]?.startsWith(w)) && asked.length === ${what.length}`);
/** On a phone the quick keys are there only if asked for; on a computer always. */
const keysShown = (t: Tab, yes: boolean) => t.until(yes ? '快捷键' : '快捷键收着', `!!document.querySelector('.composer .keys') === ${yes}`);
/** Holds back what the page asks for from now on, if its address has this in it, until `late` lets it in. */
const holdBack = (t: Tab, what: string) => t.eval(`(() => { const was = fetch; const free = new Promise((r) => (window.letIn = r)); window.held = 0; window.fetch = async (u, o) => { if (String(u).includes(${JSON.stringify(what)})) { held++; await free; } return was(u, o); }; })()`);
/** From a session to a part of its project: it stays where it was brought when something above it comes in late, until the user scrolls. */
async function stays(t: Tab, part: string, above: string, late: () => Promise<unknown>) {
  const at = `Math.round(document.querySelector(${JSON.stringify(part)}).getBoundingClientRect().top - document.querySelector('.deck').getBoundingClientRect().top) + 0`; // (a -0 doesn't come through)
  const height = `document.querySelector(${JSON.stringify(above)}).offsetHeight`;
  await t.see(part);
  // Chrome makes up for some of it by itself, not every browser does
  await t.eval(`document.querySelector('.deck').style.overflowAnchor = 'none'`);
  await t.rest();
  const was = await t.eval<number>(at);
  if (Math.abs(was) > 20) throw new Error(`没有滚到顶上：差 ${was}`);
  const tall = await t.eval<number>(height);
  await late();
  await t.until('晚到的内容', `${height} > ${tall}`);
  await t.rest();
  const is = await t.eval<number>(at);
  if (Math.abs(is - was) > 1) throw new Error(`晚到的内容把它顶开了 ${is - was}`);
  // now by hand, and then more comes in
  await t.eval(`(() => { const d = document.querySelector('.deck'); d.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -150 })); d.scrollTop -= 150; })()`);
  await t.rest();
  await grow(t, above);
  await t.rest();
  const free = await t.eval<number>(at);
  if (free < was + 100) throw new Error(`用户滚开以后又被拉了回去：${free}`);
}
/** As with a picture that comes in. */
const grow = (t: Tab, what: string) => t.eval(`(() => { const e = document.createElement('div'); e.style.height = '80px'; document.querySelector(${JSON.stringify(what)}).append(e); })()`);
/** How big two fingers have made it. */
const sized = (t: Tab, what: string, z: number) => t.until(`${what} 的大小 ${z}`, `Math.abs((+document.querySelector(${JSON.stringify(what)}).style.getPropertyValue('--pinch') || 1) - ${z}) < 0.03`);
const chip = (t: Tab, yes: boolean) => t.until(yes ? '「复原」' : '「复原」淡出', `(() => { const e = document.querySelector('.pinch-chip'); return (!!e && getComputedStyle(e).visibility === 'visible') === ${yes}; })()`);
/** Tapped, swiped and held, these look afterwards as they did before; pressed, they don't. */
async function touched(t: Tab, ...what: string[]) {
  for (const w of what) await t.finger(w);
}
const atEnd = (t: Tab) => t.until('最新一条', `(() => { const e = document.querySelector('.scroller'); return e.querySelector('.msg') && e.scrollHeight - e.clientHeight - e.scrollTop < 5; })()`);
/** Notes for every frame that is drawn from the start on whether the messages are at another size, or not at their end. */
const WATCH = `(() => {
  window.frames_ = 0;
  window.jumps = [];
  const look = () => {
    const e = document.querySelector('.scroller');
    if (e?.querySelector('.msg')) {
      frames_++;
      const z = e.style.getPropertyValue('--pinch'), gap = e.scrollHeight - e.clientHeight - e.scrollTop;
      if (!(Math.abs(z - 0.7) < 0.03) || gap > 5) jumps.push([z, gap]);
    }
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
})()`;
/** Further up in a long conversation, by hand: ↓ is there. */
async function readUp(t: Tab) {
  await t.see('.msg table');
  await t.rest();
  await t.eval(`(async () => {
    const more = document.createElement('div');
    more.style.cssText = 'flex: none; height: 6000px';
    document.querySelector('.messages').append(more);
    const e = document.querySelector('.scroller');
    for (const to of [e.scrollHeight, 200]) {
      e.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
      e.scrollTop = to;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }
  })()`);
  await t.see('.to-bottom');
  await t.rest();
}
/** It is at the same place, as big as before, in every frame while two fingers make what is under it this many times as big. */
async function unmoved(t: Tab, what: string, zoomed: string, times: number) {
  await t.eval(`(() => {
    const e = document.querySelector(${JSON.stringify(what)}), seen = (window.places = new Set());
    if (e.closest('[data-pinches]')) seen.add('在缩放的那层里，iPhone 上会乱动');
    window.watching = true;
    const look = () => {
      const r = e.getBoundingClientRect();
      seen.add([r.left, r.top, r.width, r.height].map((n) => n.toFixed(1)).join(' '));
      if (window.watching) requestAnimationFrame(look);
    };
    look();
  })()`);
  await t.pinch(zoomed, times);
  await sized(t, zoomed, times);
  await t.rest();
  const places = await t.eval<string[]>(`(window.watching = false, [...places])`);
  if (places.length !== 1) throw new Error(`缩放到 ${times} 倍时 ${what} 动了：${places.slice(0, 4).join('；')}`);
}
/** ↓ stands this far from the corner of its conversation: from its right edge, and from what is below. */
const cornered = (t: Tab) => t.until('右下角的 ↓', `(() => { const b = document.querySelector('.to-bottom').getBoundingClientRect(), c = document.querySelector('.to-bottom').closest('.chat'), r = c.getBoundingClientRect(), below = c.querySelector('.composer').getBoundingClientRect(); return b.width === 40 && Math.abs(below.top - b.bottom - 14) < 2 && Math.abs(r.right - Math.max(0, r.width - 860) / 2 - b.right - 16) < 1; })()`);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The long conversation of long-chat.ts, at this size, at its end. */
async function longChat(t: Tab, z = 1) {
  await t.reload(`localStorage.setItem('tw:sizes', '${z === 1 ? '[]' : `[["chat",${z}]]`}');${LONG_CHAT}`);
  await t.until('长对话', `long.seen().length > 2`);
  await t.rest();
  await atEnd(t);
}
/** As drawn since `long.watch()`: it went down with the finger, this far at least, and never back; and the page kept its hands off. */
async function oneWay(t: Tab, least: number) {
  const { moves, meddled } = await t.eval<{ moves: (number | string)[]; meddled: number }>(`({ moves: long.moves(), meddled: long.meddled })`);
  const back = moves.filter((m) => typeof m === 'string' || m < -0.6);
  if (back.length) throw new Error(`往上拖时被拽回 ${back.length} 次（共 ${moves.length} 帧）：${back.slice(0, 5).join('、')}`);
  const far = moves.reduce<number>((a, m) => a + Number(m), 0);
  if (far < least) throw new Error(`往上拖不动：只走了 ${far}，应有 ${least}`);
  if (meddled) throw new Error(`手指按着时，程序动了 ${meddled} 次滚动位置`);
}
const follows = async (t: Tab) => {
  for (let i = 0; i < 3; i++) {
    const was = await t.eval<number>(`long.last`);
    await t.until('新的消息', `long.last > ${was + 1}`);
    await atEnd(t);
  }
};
const termFont = (t: Tab, px: number) => t.until(`终端字号 ${px}`, `Math.abs(parseFloat(getComputedStyle(document.querySelector('.xterm-rows')).fontSize) - ${px}) < 0.01`);
const PAGES: Shot[] = [
  { name: '登录', out: true, go: (t) => t.see('.login-form') },
  { name: '会话列表', dark: true, go: async (t, phone) => (phone ? t.click('会话') : t.see('.s-main')) },
  {
    // members of a project are not listed here, so not counted either; a search finds them
    name: '会话按类型筛选',
    go: async (t) => {
      await t.click('会话');
      await t.until('不算项目成员的数目', `(() => { const n = [...document.querySelectorAll('.agent-pill .ap-n')].map((e) => +e.textContent); return n.length > 2 && n[0] === n.slice(1).reduce((a, b) => a + b) && n[0] === 12; })()`);
      await t.click('Codex', '.agent-pills');
      await t.until('只有列着的会话', `(() => { const s = document.body.innerText; return s.includes('接口文档') && ![...document.querySelectorAll('.s-name, .m-name')].some((e) => e.textContent.trim() === '测试'); })()`);
    },
  },
  {
    name: '在会话页搜到项目成员',
    go: async (t) => {
      await t.click('会话');
      await t.type('.pager > :last-child input[type=search]', '商城');
      await t.until('两边的都有', `(() => { const s = document.body.innerText; return [...document.querySelectorAll('.s-main, .m-main')].some((e) => e.innerText.startsWith('测试') && e.innerText.includes('商城改版')) && s.includes('商城重构'); })()`);
    },
  },
  { name: '手指碰过的会话', phone: true, go: async (t) => (await t.click('会话'), await touched(t, '.m-row.waiting', '.m-row.idle', '.kind-recent .recent-x', '.folder-edit', '.agent-pill')) },
  { name: '手指碰过的项目', phone: true, go: async (t) => (await t.click('项目'), await t.press('.side-proj-fold'), await t.see('.side-mem'), await touched(t, '.side-proj-open', '.side-proj-fold', '.side-mem')) },
  { name: '手指碰过的成员、任务和文档', phone: true, go: async (t) => (await openProject(t), await touched(t, 'button.crew-main', '.crew-row .icon-btn', '.gantt-row > button', '.doc-open', '.say-last')) },
  { name: '手指碰过的文件', hash: '#/s/1', phone: true, go: async (t) => (await t.click('文件', '.pane-head'), await touched(t, '.fv-open')) },
  { name: '手指碰过的对话', hash: '#/s/1', phone: true, go: async (t) => (await t.see('.msg table'), await touched(t, '.md-copy', '.msg.assistant .copy-btn', '.cbar-main')) },
  {
    // a tablet has the computer's layout and no mouse: what comes up under a mouse there has to be there all the time
    name: '平板上的侧栏',
    phone: true,
    go: async (t) => {
      await t.reload(`localStorage.setItem('tw:multi', JSON.stringify([{ id: 'v1', grid: [[1, 2]] }]))`);
      await t.size(PHONE, 1180, 820);
      await t.click('会话', '.sidebar');
      for (const x of ['.recent-item .recent-x', '.view-remove']) await t.until(`看得见的 ${x}`, `+getComputedStyle(document.querySelector(${JSON.stringify(x)})).opacity > 0.5`);
      await touched(t, '.recent-item .view-open', '.recent-item .recent-x', '.view-remove', 'button.session-item', '.agent-pill');
    },
  },
  { name: '对话', hash: '#/s/1', dark: true, go: (t) => t.see('.msg table') },
  {
    // one size for all conversations; it opens like that at once and at its end, also anew, on its side, and over a keyboard
    name: '缩小后的对话',
    hash: '#/s/1',
    phone: true,
    go: async (t) => {
      await t.see('.msg table');
      await t.pinch('.scroller', 0.7, false);
      await chip(t, true);
      await new Promise((r) => setTimeout(r, 3500));
      await chip(t, true); // the fingers are still there
      await t.lift();
      await chip(t, false);
      await sized(t, '.scroller', 0.7);
      await atEnd(t);
      await t.eval(`location.hash = '#/s/2'`);
      await t.until('另一个会话', `!document.querySelector('.msg table')`);
      await sized(t, '.scroller', 0.7);
      await t.eval(`location.hash = '#/s/1'`);
      await t.see('.msg table');
      await t.reload(WATCH);
      await t.see('.msg table');
      await t.rest();
      const jumps = await t.eval<unknown[]>(`frames_ ? jumps : ['没有看到']`);
      if (jumps.length) throw new Error(`打开时跳了：${JSON.stringify(jumps.slice(0, 3))}`);
      await chip(t, false);
      for (const [w, h] of [[PHONE.width, 450], [PHONE.height, PHONE.width], [PHONE.width, PHONE.height]]) {
        await t.size(PHONE, w, h);
        await t.until('新的尺寸', `innerWidth === ${w} && innerHeight === ${h}`);
        await t.rest();
        await sized(t, '.scroller', 0.7);
        await atEnd(t);
        await t.until('排满这块地方', `(() => { const e = document.querySelector('.scroller'), r = e.getBoundingClientRect(), p = e.parentElement.getBoundingClientRect(); return Math.abs(r.width - p.width) < 2 && Math.abs(r.bottom - e.nextElementSibling.getBoundingClientRect().top) < 3; })()`);
      }
    },
  },
  { name: '往上翻时的「↓」', hash: '#/s/1', dark: true, go: async (t) => (await readUp(t), await cornered(t)) },
  {
    name: '分屏时的「↓」',
    hash: '#/s/1',
    go: async (t, phone) => {
      if (phone) return;
      await t.reload(`localStorage.setItem('tw:multi', JSON.stringify([{ id: 'v1', grid: [[1, 2]] }]))`);
      await t.eval(`location.hash = '#/m/v1'`);
      await t.see('.multi-cell');
      await readUp(t);
      await cornered(t);
    },
  },
  ...[0.42, 2].map((times): Shot => ({
    name: `缩放到 ${times * 100}% 时的「↓」`,
    hash: '#/s/1',
    phone: true,
    go: async (t) => {
      await readUp(t);
      await unmoved(t, '.to-bottom', '.scroller', times);
      await cornered(t);
      // over a keyboard, on its side, with more lines in the box
      for (const [w, h] of [[PHONE.width, 450], [PHONE.height, PHONE.width], [PHONE.width, PHONE.height]]) {
        await t.size(PHONE, w, h);
        await t.until('新的尺寸', `innerWidth === ${w} && innerHeight === ${h}`);
        if (w > h) await t.see('.sidebar');
        await readUp(t);
        await cornered(t);
      }
      await t.type('.composer textarea', '第一行\n第二行\n第三行');
      await t.rest();
      await cornered(t);
      // a wheel over it turns the conversation too
      await t.eval(`(() => { const e = document.querySelector('.scroller'); window.wasAt = e.scrollTop; document.querySelector('.to-bottom').dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 })); })()`);
      await t.until('滚轮翻动', `document.querySelector('.scroller').scrollTop > wasAt`);
      await t.press('.to-bottom');
      await t.until('↓ 收起', `!document.querySelector('.to-bottom')`);
      await atEnd(t);
      await readUp(t);
      await chip(t, false);
    },
  })),
  {
    name: '缩放时的文件标题栏',
    hash: '#/file/1?path=src/a.ts',
    phone: true,
    go: async (t) => {
      await t.see('.fv-text');
      await unmoved(t, '.fv-file-head', '.fv-body', 0.42);
    },
  },
  ...[1, 0.42].map((z): Shot => ({
    // (the page is never at rest while the agent works: nothing here waits for that)
    name: `正在输出时往上翻-${z * 100}%`,
    hash: '#/s/1',
    phone: true,
    go: async (t) => {
      await longChat(t, z);
      await t.eval(`long.work()`);
      await follows(t);
      await t.eval(`long.watch()`);
      await t.drag('.scroller', 320);
      await pause(400);
      await oneWay(t, 250);
      // only a little: it stays there too
      await t.eval(`document.querySelector('.to-bottom').click()`);
      await pause(900);
      await follows(t);
      await t.eval(`long.watch()`);
      await t.drag('.scroller', 48);
      await pause(400);
      await oneWay(t, 20);
      // back to the end by hand: it follows again
      await t.eval(`long.rest()`);
      await pause(300);
      for (let i = 0; i < 12 && (await t.eval(`(() => { const e = long.box(); return e.scrollHeight - e.clientHeight - e.scrollTop > 2; })()`)); i++) await t.drag('.scroller', -400);
      await pause(300);
      await t.eval(`long.work()`);
      await follows(t);
      await t.drag('.scroller', 320);
      await t.eval(`long.rest()`);
      await t.until('↓', `!!document.querySelector('.to-bottom')`);
      // how much has been said by now depends on the machine: the picture is of another one
      await t.eval(`location.hash = '#/s/2'`);
      await t.until('另一个会话', `!document.querySelector('[data-id]')`);
      await chip(t, false);
    },
  })),
  {
    name: '长对话里滚轮、搜索和发消息',
    hash: '#/s/1',
    go: async (t, phone) => {
      if (phone) return;
      await longChat(t);
      await t.eval(`long.work()`);
      await follows(t);
      await t.eval(`long.watch()`);
      for (let i = 0; i < 6; i++) (await t.wheel('.scroller', -60), await pause(60));
      await pause(300);
      await oneWay(t, 250);
      await t.eval(`long.rest()`);
      await t.click('搜索聊天记录', '.pane-head');
      await t.type('.chat-search input', '8950');
      await t.press('.cs-list li');
      await t.until('搜到的更早消息', `(() => { const e = document.querySelector('[data-id="895000:0"]'), b = long.box().getBoundingClientRect(), r = e?.getBoundingClientRect(); return !!r && r.top > b.top && r.bottom < b.bottom; })()`);
      await t.type('.composer textarea', '继续');
      await t.click('发送', '.composer');
      await t.until('发出的消息', `document.querySelector('.msg.pending')?.innerText.includes('继续')`);
      await atEnd(t);
    },
  },
  {
    name: '更早的消息晚到时按着手指',
    hash: '#/s/1',
    phone: true,
    go: async (t) => {
      await longChat(t);
      await t.eval(`(() => { long.late = 500; const e = long.box(); e.dispatchEvent(new WheelEvent('wheel')); e.scrollTop = 260; })()`);
      await pause(300);
      await t.eval(`long.watch()`);
      await t.drag('.scroller', 120, false);
      await t.until('回来的更早消息', `long.answered === 1`);
      await pause(300);
      await oneWay(t, 90);
      await t.eval(`(() => { const e = long.seen()[1]; window.read = [e.dataset.id, e.getBoundingClientRect().top]; long.watch(); })()`);
      await t.lift();
      await t.until('放进来的更早消息', `!!document.querySelector('[data-id="896900:0"]')`);
      await pause(300);
      const off = await t.eval<number>(`document.querySelector('[data-id="' + read[0] + '"]').getBoundingClientRect().top - read[1]`);
      if (Math.abs(off) > 1) throw new Error(`更早的消息放进来时，看着的那条动了 ${off}`);
      const moves = await t.eval<(number | string)[]>(`long.moves()`);
      if (moves.some((m) => typeof m === 'string' || Math.abs(m) > 1)) throw new Error(`更早的消息放进来时闪了一下：${moves.filter((m) => m)}`);
    },
  },
  {
    name: '更早的消息加载失败',
    hash: '#/s/1',
    phone: true,
    go: async (t) => {
      await longChat(t);
      await t.eval(`(() => { long.fails = true; const e = long.box(); e.dispatchEvent(new WheelEvent('wheel')); e.scrollTop = 120; })()`);
      await t.until('没加载出来', `document.querySelector('.older').textContent.includes('重试')`);
      for (let i = 0; i < 4; i++) await t.drag('.scroller', i % 2 ? -60 : 60);
      const asked = await t.eval<number>(`long.asked`);
      if (asked !== 1) throw new Error(`失败后马上又请求，共 ${asked} 次`);
      await t.shot();
      await t.eval(`long.fails = false`);
      await t.until('自己再试一次', `!!document.querySelector('[data-id="896900:0"]')`);
      await t.rest();
      await t.eval(`(() => { const e = long.box(); e.dispatchEvent(new WheelEvent('wheel')); e.scrollTop = e.scrollHeight; })()`);
    },
  },
  {
    // too much was missed: the latest page doesn't join what is being read
    name: '往上翻时断线太久',
    hash: '#/s/1',
    phone: true,
    go: async (t) => {
      await longChat(t);
      await t.drag('.scroller', 320);
      await t.rest();
      await t.eval(`(() => { window.read = long.seen()[1].dataset.id; long.watch(); long.last += 60; long.push('behind', null); })()`);
      await t.until('小红点', `!!document.querySelector('.to-bottom.unseen')`);
      await pause(300);
      await oneWay(t, 0);
      await t.eval(`long.say()`);
      await t.press('.to-bottom');
      await t.until('最新的', `!!document.querySelector('[data-id="906000:0"]') && !document.querySelector('.to-bottom')`);
      await atEnd(t);
      // and up again: what was read before is joined on
      for (let i = 0; i < 4 && !(await t.eval(`!!document.querySelector('[data-id="' + read + '"]')`)); i++) {
        await t.eval(`(() => { const e = long.box(); e.dispatchEvent(new WheelEvent('wheel')); e.scrollTop = 50; })()`);
        await pause(500);
      }
      const ids = await t.eval<number[]>(`[...document.querySelectorAll('.messages > [data-id]')].map((e) => parseInt(e.dataset.id) / 100)`);
      if (ids.some((n, i) => i && n !== ids[i - 1] + 1) || !ids.includes(8999)) throw new Error(`中间缺了或重了：${ids}`);
    },
  },
  {
    name: '横屏时缩小的对话',
    hash: '#/s/1',
    phone: true,
    go: async (t) => {
      await t.see('.msg table');
      await t.pinch('.scroller', 0.6);
      await chip(t, false);
      await t.size(PHONE, PHONE.height, PHONE.width);
      await t.see('.sidebar');
      await t.rest();
      await sized(t, '.scroller', 0.6);
      await atEnd(t);
    },
  },
  {
    // read further up, another size meanwhile elsewhere: the same message is still at the top
    name: '换了大小回到读到的地方',
    hash: '#/s/1',
    phone: true,
    go: async (t) => {
      const TOP = `(() => { const top = document.querySelector('.scroller').getBoundingClientRect().top; return [...document.querySelectorAll('.messages > [data-id]')].filter((m) => m.getBoundingClientRect().top <= top + 2).pop()?.dataset.id; })()`;
      await t.see('.msg table');
      await t.pinch('.scroller', 1.8);
      await t.rest();
      await t.eval(`(() => { const e = document.querySelector('.scroller'); e.dispatchEvent(new WheelEvent('wheel', { bubbles: true })); e.querySelectorAll('.messages > [data-id]')[3].scrollIntoView({ block: 'start' }); e.scrollTop += 20; })()`);
      await t.rest();
      const was = await t.eval<string>(TOP);
      await t.eval(`location.hash = '#/s/5'`);
      await t.until('另一个会话', `!document.querySelector('.msg table')`);
      await t.pinch('.scroller', 0.75);
      await sized(t, '.scroller', 1.35);
      await t.eval(`location.hash = '#/s/1'`);
      await t.see('.msg table');
      await t.rest();
      const is = await t.eval<string>(TOP);
      if (!was || is !== was) throw new Error(`原来在 ${was}，回来在 ${is}`);
      await chip(t, false);
    },
  },
  {
    name: '缩放时的「复原」',
    hash: '#/s/1',
    phone: true,
    dark: true,
    go: async (t) => {
      await t.see('.msg table');
      await t.pinch('.scroller', 0.7);
      await t.press('.pinch-chip');
      await sized(t, '.scroller', 1);
      if (await t.eval(`localStorage.getItem('tw:sizes')`)) throw new Error('复原后记录还在');
      await t.pinch('.scroller', 0.97); // nearly the same: it is
      await t.rest();
      if (await t.eval(`document.querySelector('.scroller').dataset.pinch || localStorage.getItem('tw:sizes')`)) throw new Error('接近 100% 没有归位');
      await t.eval(`localStorage.setItem('tw:sizes', '[["chat",9],7]')`);
      await t.reload();
      await t.see('.msg table');
      await sized(t, '.scroller', 1);
      await t.pinch('.scroller', 0.7, false);
      await chip(t, true);
    },
  },
  {
    // each document its own, and none that of the board; the same one is the same wherever it is opened
    name: '缩小后的看板和文档',
    phone: true,
    go: async (t) => {
      await openProject(t);
      await t.pinch('.deck', 0.8);
      await sized(t, '.deck', 0.8);
      const open = async (name: string) => (await t.press(`.doc-open[title$="${name}"]`), await t.see('.doc-body'), await t.rest());
      await open('plan.md');
      await sized(t, '.doc-body', 1);
      await t.pinch('.doc-body', 0.5);
      await sized(t, '.doc-body', 0.5);
      await t.press('.doc-page .icon-btn');
      await open('测试结果.md');
      await sized(t, '.doc-body', 1);
      await t.press('.doc-page .icon-btn');
      await t.reload();
      await t.eval(`location.hash = '#/file/1?path=docs/plan.md'`);
      await t.see('.fv-body .fv-md');
      await sized(t, '.fv-body', 0.5);
      await t.eval(`location.hash = ''`);
      await t.see('.m-home');
      await openProject(t);
      await sized(t, '.deck', 0.8);
      await chip(t, false);
    },
  },
  {
    // zooms by itself, with the size in its bar: what is around it stays as it is
    name: '放大后的 PDF',
    phone: true,
    go: async (t) => {
      const pct = (n: number) => t.until(`${n}%`, `Math.abs(parseInt(document.querySelector('.pdf-pct')?.textContent) - ${n}) <= 2`);
      await openProject(t);
      await t.press('.doc-open[title$="需求.pdf"]');
      await pct(100);
      await t.pinch('.pdf-pages', 1.5);
      await pct(150);
      await t.rest();
      await t.press('.doc-page .icon-btn');
      await t.reload();
      await openProject(t);
      await t.press('.doc-open[title$="需求.pdf"]');
      await pct(150);
      await sized(t, '.doc-body', 1);
    },
  },
  {
    // what A− and A+ have set stays what it was
    name: '缩小后的终端',
    hash: '#/s/1',
    phone: true,
    go: async (t) => {
      const setTo = async (v: string | null) => {
        const is = await t.eval(`localStorage.getItem('tw:term-font:m')`);
        if (is !== v) throw new Error(`终端设置的字号成了 ${is}，应为 ${v}`);
      };
      await t.click('终端', '.pane-head');
      await termFont(t, 11.5);
      await t.click('A+', '.acc-bar');
      await termFont(t, 12.5);
      await setTo('12.5');
      await t.pinch('.term', 0.6);
      await termFont(t, 7.5);
      await t.click('A−', '.acc-bar');
      await termFont(t, 6.5);
      await setTo('12.5');
      await t.reload();
      await t.click('终端', '.pane-head');
      await termFont(t, 6.5);
      await t.pinch('.term', 1.15);
      await t.press('.pinch-chip');
      await termFont(t, 12.5);
      await setTo('12.5');
      await t.pinch('.term', 0.6);
      await termFont(t, 7.5);
      await chip(t, false);
    },
  },
  { name: '没删掉的会话', hash: '#/s/5', dark: true, go: (t) => t.see('.del-pending') },
  { name: '会话设置', hash: '#/s/1', go: async (t) => (await t.see('.msg table'), await t.click('设置', '.pane-head'), await t.see('.overlay form')) },
  { name: 'Claude 状态面板', hash: '#/s/1', go: async (t) => (await t.see('.cbar-quota'), await t.press('.cbar-main'), await t.see('.cp-usage')) },
  { name: 'AGY 状态面板', hash: '#/s/3', go: async (t) => (await t.see('.cbar-quota'), await t.press('.cbar-main'), await t.see('.cp-usage')) },
  { name: 'Codex 状态面板', hash: '#/s/2', go: async (t) => (await t.see('.cbar-main'), await t.press('.cbar-main'), await t.see('.cp-actions')) },
  { name: 'Codex 会话设置', hash: '#/s/2', go: async (t) => (await t.see('.cbar-main'), await t.click('设置', '.pane-head'), await t.see('.arg-presets')) },
  { name: '文件', hash: '#/s/1', go: async (t) => (await t.click('文件', '.pane-head'), await t.click('checkout.tsx'), await t.see('.pane pre, .pane code')) },
  { name: '项目看板', dark: true, go: openProject },
  { name: '看完整的项目目标', go: async (t) => (await openProject(t), await t.see('.stand-aim'), await t.press('.stand-aim'), await t.see('.stand-aim[aria-expanded=true]')) },
  { name: '项目其他看板', go: async (t) => (await openProject(t), await t.scrollTo('定时看板')) },
  { name: '项目消息记录', go: async (t) => (await openProject(t), await t.click('消息记录')) },
  { name: '更早的项目消息', go: async (t) => (await openProject(t), await t.click('消息记录'), await t.click('更早的消息'), await t.until('更早的一条', `(() => { const s = document.querySelector('.proj-timeline').innerText; return s.includes('上一版的回归都过了') && !s.includes('更早的消息') && !s.includes('欢迎加入'); })()`)) },
  {
    name: '翻出更早的消息时不跳走',
    phone: true,
    go: async (t) => {
      await openProject(t);
      await t.size(PHONE, PHONE.width, 560);
      await t.click('消息记录');
      await t.see('.proj-older');
      await t.shot(); // opened at its end, and still
      const top = `Math.round([...document.querySelectorAll('.proj-timeline *')].find((e) => !e.children.length && e.textContent.includes('周五前先上线')).getBoundingClientRect().top)`;
      await t.eval(`document.querySelector('.proj-timeline').scrollTop = 20`);
      const was = await t.eval<number>(top);
      await t.click('更早的消息');
      await t.until('更早的一条', `document.querySelector('.proj-timeline').innerText.includes('上一版的回归都过了')`);
      await t.until(`原来的那条还在 ${was}`, `Math.abs(${top} - ${was}) <= 1`);
    },
  },
  { name: '项目外的往来记录', go: async (t, phone) => (await t.click(phone ? '我的' : '设置'), await t.click('agent 互发消息'), await t.see('.mail-line')) },
  { name: '项目设置', go: async (t) => (await openProject(t), await t.click('项目设置')) },
  { name: '服务器资源', go: async (t) => (await t.click('服务器资源'), await t.see('.st-bar')) },
  { name: '新建会话', go: async (t) => (await t.click('新建'), await t.click('会话', '.new-menu'), await t.see('.overlay form')) },
  {
    name: '转屏后的会话设置',
    hash: '#/s/1',
    phone: true,
    go: async (t) => {
      await t.click('设置', '.pane-head');
      await t.type('.overlay [name=note]', '写到一半');
      await turn(t, [['.overlay [name=note]', '写到一半']]);
    },
  },
  {
    // the upload is under way while it is turned, and ends in the message
    name: '转屏后的消息和附件',
    hash: '#/s/1',
    phone: true,
    go: async (t) => {
      await t.type('.composer textarea', '写到一半');
      await t.eval(`(() => { const d = new DataTransfer(); d.items.add(new File(['x'], 'a.txt')); const e = document.querySelector('.composer input[type=file], .chat input[type=file]'); e.files = d.files; e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await turn(t, [['.composer textarea', '写到一半']]);
      await t.holds('.composer textarea', 'a.txt');
    },
  },
  {
    name: '横屏打字时的对话',
    hash: '#/s/1',
    phone: true,
    go: async (t) => {
      await t.click('快捷键', '.composer');
      await lying(t, '.composer textarea', '.cbar');
    },
  },
  {
    name: '横屏打字时的项目',
    phone: true,
    go: async (t) => (await openProject(t), await lying(t, '.say-box textarea', '.team-head')),
  },
  {
    // a keyboard opens, and nothing but the height changes
    name: '变矮后仍在最新一条',
    hash: '#/s/1',
    phone: true,
    go: async (t) => {
      const last = () => t.until('最新一条', `(() => { const e = document.querySelector('.scroller'); return e.childElementCount && e.scrollHeight > e.clientHeight && e.scrollHeight - e.clientHeight - e.scrollTop < 5; })()`);
      await last();
      await t.size(PHONE, PHONE.width, 450);
      await t.until('变矮', 'innerHeight === 450');
      await last();
    },
  },
  {
    name: '转屏后的任务和定时任务',
    phone: true,
    go: async (t) => {
      await openProject(t);
      await t.click('加任务');
      await t.type('.board [placeholder="加一项任务"]', '写到一半');
      await t.click('添加定时任务');
      await t.type('.alarm-form textarea', '也写到一半');
      await turn(t, [['.board [placeholder="加一项任务"]', '写到一半'], ['.alarm-form textarea', '也写到一半']]);
    },
  },
  {
    // the project is under the session, and beside the list on its side only the session shows
    name: '转屏后会话底下的项目',
    phone: true,
    go: async (t) => {
      await openProject(t);
      await t.type('.say-box textarea', '写到一半');
      await t.press('.crew-list button');
      await t.see('.composer textarea');
      await turn(t, [['.say-box textarea', '写到一半']]);
      await t.click('返回', '.pane-head');
      await t.until('会话收起', `!document.querySelector('.composer')`);
      await t.holds('.say-box textarea', '写到一半');
    },
  },
  {
    name: '转屏后的新建项目',
    phone: true,
    go: async (t) => {
      await t.click('新建');
      await t.click('项目', '.new-menu');
      await t.type('.overlay [placeholder="例如：推理加速重构"]', '写到一半');
      await turn(t, [['.overlay [placeholder="例如：推理加速重构"]', '写到一半']]);
    },
  },
  { name: '没认出的选项', hash: '#/s/3', go: (t) => keysShown(t, true) },
  {
    name: '要填字的选项',
    hash: '#/s/7',
    go: async (t, phone) => {
      await t.see('.choices');
      await keysShown(t, !phone);
      await watchKeys(t);
      await t.press('.choices button:last-child');
      await t.type('.choice-custom input', '弹窗说明');
      await t.click('发送', '.choice-custom');
      await sent(t, '3', '弹窗说明');
      await t.press('.choices button:last-child');
      await t.see('.choice-custom');
    },
  },
  {
    name: '多选',
    hash: '#/s/8',
    go: async (t, phone) => {
      await t.see('.choices');
      await keysShown(t, !phone);
      await watchKeys(t);
      await t.press('.choices button:nth-child(2)');
      await sent(t, 'Down', 'Space');
      await t.click('确认提交');
      await sent(t, 'Down', 'Space', 'Enter');
    },
  },
  {
    name: '认出选项时点开快捷键',
    hash: '#/s/8',
    phone: true,
    go: async (t) => {
      await t.see('.choices');
      await t.click('快捷键', '.composer');
      await keysShown(t, true);
    },
  },
  { name: '打不进去的消息', hash: '#/s/4', go: (t) => t.see('.pending-tag.stuck') },
  {
    name: '别的 agent 发来、还没读的消息',
    hash: '#/s/21',
    go: async (t) => {
      await t.until('四条消息', `document.querySelectorAll('.msg.mail').length === 4`);
      await watchAsks(t, JSON.stringify([]), 500);
      for (const [b, n] of [['继续', 3], ['直接发送', 2], ['全部直接发送', 4], ['取消', 2]] as const) {
        await t.until(b, `(() => { const e = [...document.querySelectorAll('.msg.mail')][${n - 1}]; const x = [...e.querySelectorAll('button')].find((y) => y.textContent.trim() === ${JSON.stringify(b)}); x?.click(); return !!x; })()`);
      }
      await asked(t, 'POST 21/mail/continue', 'POST 21/mail/now {"uid":"b2"}', 'POST 21/mail/now {}', 'DELETE 21/mail/b2');
      await t.see('.banner.error');
      await t.show('.msg.mail', 'start');
    },
  },
  {
    name: '正在输出的画面',
    hash: '#/s/21',
    go: async (t) => {
      await t.until('在最后一行', `(() => { const e = document.querySelector('.live pre'); return e && e.scrollHeight > e.clientHeight + 50 && e.scrollHeight - e.clientHeight - e.scrollTop < 2; })()`);
      await t.eval(`(() => { const e = document.querySelector('.live pre'); e.dispatchEvent(new WheelEvent('wheel', { bubbles: true })); e.scrollTop = 0; })()`);
      await t.click('回到底部 ↓', '.live');
      await t.until('又在最后一行', `(() => { const e = document.querySelector('.live pre'); return e.scrollHeight - e.clientHeight - e.scrollTop < 2 && !document.querySelector('.live').innerText.includes('回到底部'); })()`);
      await t.click('展开', '.live');
      await t.see('.live.tall');
      await t.eval(`(() => { const e = document.querySelector('.live pre'); e.dispatchEvent(new WheelEvent('wheel', { bubbles: true })); e.scrollTop = 0; })()`);
      await t.until('可以回到底部', `document.querySelector('.live').innerText.includes('回到底部')`);
      await t.show('.live', 'start');
    },
  },
  {
    // the box stays as tall as it was; what was being filled in is gone with the menu
    name: '实时画面变成选项',
    hash: '#/s/21',
    go: async (t) => {
      const menu = { status: 'waiting', preview: '', choices: { question: '付款失败时怎么提示？', options: [{ n: 1, label: '留在原地', selected: true }, { n: 2, label: 'Type something.', selected: false, custom: true }] } };
      const tall = `document.querySelector('.live').offsetHeight`;
      await t.until('它的画面', `document.querySelector('.live pre')?.textContent.includes('第 40 步')`);
      const before = await t.eval<number>(tall);
      await tells(t, 21, menu);
      await t.press('.choices button:last-child');
      await t.type('.choice-custom input', '写到一半');
      await t.until('和原来一样高', `${tall} === ${before}`);
      await tells(t, 21, { status: 'busy', preview: '只剩一行' });
      await t.until('还是一样高', `document.querySelector('.live pre')?.textContent === '只剩一行' && ${tall} === ${before}`);
      await tells(t, 21, menu);
      await t.until('没写完的不留着', `document.querySelector('.choices') && !document.querySelector('.choice-custom')`);
    },
  },
  {
    name: '后台的子 Agent',
    hash: '#/s/22',
    go: async (t) => {
      await t.until('两个在跑', `document.querySelectorAll('.live-sub-row').length === 2`);
    },
  },
  {
    name: '点开后台的子 Agent',
    hash: '#/s/22',
    go: async (t) => {
      await t.see('.live-sub-row');
      await t.press('.live-sub-row');
      await t.until('它做的事', `document.querySelector('.chat').innerText.includes('找出所有用到 useCheckout 的地方')`);
    },
  },
  {
    name: '等着自动重试',
    hash: '#/s/23',
    go: async (t) => {
      await t.see('.ac-banner');
      await watchAsks(t);
      await t.click('立即发送', '.ac-banner');
      await t.click('取消本次', '.ac-banner');
      await asked(t, 'POST 23/auto-continue/action {"action":"send-now"}', 'POST 23/auto-continue/action {"action":"cancel"}');
    },
  },
  { name: '离线的会话', hash: '#/s/24', go: (t) => t.until('离线的提示', `document.querySelector('.banner.error')?.innerText.includes('主机离线：Connection refused')`) },
  {
    name: '没发出去的消息',
    hash: '#/s/1',
    go: async (t) => {
      await atEnd(t);
      await watchAsks(t, JSON.stringify({ error: '会话已停止' }), 409);
      await t.type('.composer textarea', '第一句');
      await t.click('发送', '.composer');
      await t.see('.pending-tag.lost');
      await t.click('重发');
      await t.until('又发了一次', `asked.length === 2`);
      await t.type('.composer textarea', '第二句');
      await t.click('发送', '.composer');
      await t.until('两条都没发出去', `document.querySelectorAll('.pending-tag.lost').length === 2`);
      await t.click('不要了');
      await t.until('只剩一条', `document.querySelectorAll('.pending-tag.lost').length === 1 && !document.querySelector('.messages').innerText.includes('第一句')`);
      await atEnd(t);
    },
  },
  {
    name: '断网时发的消息',
    hash: '#/s/1',
    go: async (t) => {
      await atEnd(t);
      await watchAsks(t, null);
      await t.type('.composer textarea', '第一句');
      await t.click('发送', '.composer');
      await t.see('.pending-tag.retrying');
      await t.type('.composer textarea', '第二句');
      await t.click('发送', '.composer');
      await t.see('.pending-tag.queued');
      await atEnd(t);
    },
  },
  { name: '已经退出的会话', hash: '#/s/13', go: (t) => t.until('退出的提示', `[...document.querySelectorAll('.banner.error button')].some((b) => b.textContent === '重启')`) },
  {
    name: '挡住输入框的问卷',
    hash: '#/s/11',
    go: async (t) => {
      await t.see('.choices');
      await watchKeys(t);
      await t.press('.choices button');
      await sent(t, '0');
    },
  },
  { name: '项目成员出错时的对话', hash: '#/s/12', go: (t) => t.see('.ac-banner') },
  { name: '项目成员的会话设置', hash: '#/s/12', go: async (t) => (await t.see('.ac-banner'), await t.click('设置', '.pane-head'), await t.see('.ac-proj'), await t.show('.ac-proj')) },
  { name: '关掉了互发消息的成员', go: async (t) => (await openProject(t), await t.see('.crew-deaf'), await t.show('.crew-deaf')) },
  {
    name: '从会话设置去成员设置',
    hash: '#/s/12',
    go: async (t) => {
      await t.see('.ac-banner');
      await t.click('设置', '.pane-head');
      await t.click('在项目里设置');
      await t.until('它的设置在眼前', `(() => { const r = document.querySelector('.proj-member-edit.open')?.getBoundingClientRect(); return r && r.top >= 0 && r.top < innerHeight / 2; })()`);
      await t.show('.proj-member-edit.open', 'start');
    },
  },
  {
    name: '从出错的对话去设自动继续',
    hash: '#/s/12',
    go: async (t) => {
      await t.see('.ac-banner');
      await t.click('设置自动继续');
      await t.holds('.alarm-form textarea', '继续');
      await t.until('定时看板在眼前', `(() => { const r = document.querySelector('.alarm-form').getBoundingClientRect(); return r.top >= 0 && r.top < innerHeight / 2; })()`);
      // (older versions scroll there only once, and what comes in above it later moves it on)
      await t.scrollTo('定时看板');
    },
  },
  {
    name: '额度晚到时定时看板不被顶开',
    hash: '#/s/12',
    go: async (t) => {
      await t.see('.ac-banner');
      await t.rest();
      await holdBack(t, '-usage');
      await t.click('设置自动继续');
      await t.until('扣住的额度', 'window.held > 0');
      await stays(t, '.board[aria-label=定时看板]', '.quota', () => t.eval('letIn()'));
    },
  },
  {
    // an answer that breaks off midway is no answer: the page stays as it is
    name: '刷新时断线',
    go: async (t) => {
      await openProject(t);
      await t.rest();
      await badAnswers(t, 'cut', 1);
      await t.until('断掉的回答', 'window.bad === 0');
      await t.rest();
      if (await t.eval(`!!document.querySelector('.fault')`)) throw new Error('断线后项目页显示出错');
    },
  },
  {
    name: '显示出错后自己恢复',
    go: async (t) => {
      await openProject(t);
      await t.rest();
      await badAnswers(t, 'odd', 2);
      await t.until('出错', 'window.faults > 0');
      await t.until('自己恢复', `window.bad === 0 && !document.querySelector('.fault') && !!document.querySelector('.crew-list')`);
    },
  },
  {
    name: '一直显示出错时看原因',
    go: async (t) => {
      await openProject(t);
      await t.rest();
      await badAnswers(t, 'odd', 1000);
      await t.until('试够 3 次', 'window.bad === 996');
      await t.click('看原因');
      await t.until('原因和位置', `/^TypeError: .*\\n(.* )?main-\\w{8}\\.js:\\d+:\\d+/.test(document.querySelector('.fault pre')?.textContent)`);
      // one for the answer that made it fail, three more; then it is left to the person
      await new Promise((r) => setTimeout(r, 5500));
      const left = await t.eval('window.bad');
      if (left !== 996) throw new Error(`应该只自动试 3 次，实际又问了 ${996 - left} 次`);
      // where it was is another place with every build
      await t.eval(`document.querySelector('.fault pre').textContent = "TypeError: Cannot read properties of undefined (reading 'map')\\nP main-ABCDEFGH.js:12:3456\\nmain-ABCDEFGH.js:7:890"`);
    },
  },
  {
    name: '看板晚到时成员设置不被顶开',
    hash: '#/s/12',
    go: async (t) => {
      await t.see('.ac-banner');
      await t.click('设置', '.pane-head');
      await t.click('在项目里设置');
      await stays(t, '.proj-member-edit.open', '.deck > .board', () => grow(t, '.deck > .board'));
    },
  },
  {
    // the name is taken there, so it gets another
    name: '新建项目的新目录',
    go: async (t, phone) => {
      await newProject(t, phone);
      await t.type('.overlay [placeholder="例如：推理加速重构"]', '商城 改版/二期');
      await t.click('精简 3 人组');
      await t.until('完整路径', `document.querySelector('.proj-dir-path')?.textContent.includes('/home/demo/workspace/商城-改版-二期-2')`);
      await t.eval(`document.activeElement.blur()`);
    },
  },
  {
    name: '新建项目最多加几人',
    go: async (t, phone) => {
      await newProject(t, phone);
      await t.until('最多加几人', `document.querySelector('.proj-form').innerText.includes('成员自己最多加几个人')`);
      await t.show('.proj-modal-foot');
    },
  },
  {
    name: '互发消息的次数上限',
    go: async (t, phone) => {
      await t.click(phone ? '我的' : '设置');
      await t.click('agent 互发消息');
      await t.click('次数上限');
      await t.see('.overlay form');
    },
  },
  {
    name: '新建项目用负责人的目录',
    go: async (t, phone) => {
      await newProject(t, phone);
      await t.see('.proj-roster-from');
      await t.click('精简 3 人组');
      await t.eval(`(() => { const e = document.querySelector('.proj-roster-from'); e.value = '1'; e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await t.click('用这个会话的目录');
      await t.until('共用的提醒', `document.querySelector('.proj-dir .warn')?.textContent.includes('商城改版')`);
      await t.show('.proj-dir', 'start');
    },
  },
  {
    name: '新建项目用现有会话',
    go: async (t, phone) => {
      await newProject(t, phone);
      await t.see('.proj-roster-from');
      await t.click('精简 3 人组');
      await t.eval(`(() => { const e = document.querySelector('.proj-roster-from'); e.value = '1'; e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await t.see('.proj-roster-from.on');
      await t.show('.proj-roster-list');
    },
  },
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
  const terminals = new WebSocketServer({ noServer: true });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, HOME);
    const p = decodeURIComponent(url.pathname);
    if (p.startsWith('/_tw/api/')) {
      const name = p.slice('/_tw/api/'.length);
      if (req.headers.accept?.includes('event-stream')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [event, data] of live(name, url.searchParams)) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        res.write('event: said\ndata: 1\n\n'); // the page is not at rest before this, see browser.ts
        return;
      }
      const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (req.headers['x-shots-out']) return json(401, { error: '未登录' });
      const hit = req.method === 'GET' ? ANSWERS.find(([re]) => re.test(name)) : undefined;
      if (!hit && /\/files\/(read|download)$/.test(name) && url.searchParams.get('path')?.endsWith('.pdf')) return res.writeHead(200, { 'content-type': 'application/pdf', 'x-file-size': Buffer.byteLength(PDF) }).end(PDF);
      if (!hit && name.endsWith('/files/read')) return res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-file-size': Buffer.byteLength(FILE_TEXT) }).end(FILE_TEXT);
      // takes its time, so that something can happen meanwhile
      if (req.method === 'POST' && name.endsWith('/upload')) return void req.resume().on('end', () => setTimeout(() => json(200, { path: '/home/demo/a.txt', rel: 'a.txt', name: 'a.txt' }), 2500));
      if (req.method === 'POST' && /\/(keys|input)$/.test(name)) return json(200, { ok: true });
      if (!hit) missing.add(`${req.method} ${name}`);
      return hit ? json(200, typeof hit[1] === 'function' ? hit[1](new URL(req.url!, HOME).searchParams) : hit[1]) : json(404, { error: '假数据里没有' });
    }
    const root = web[req.headers['x-shots-side'] === 'old' ? 'old' : 'new'];
    const file = path.join(root, p === '/' ? 'index.html' : path.normalize(p));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(fs.readFileSync(file));
  });
  server.on('upgrade', (req, socket, head) =>
    terminals.handleUpgrade(req, socket, head, (ws) => {
      ws.send(JSON.stringify({ type: 'hello', canWrite: true, cols: 60, rows: 24 }));
      ws.send(Buffer.from(TERMINAL));
    }),
  );
  return server;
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
// A browser draws its pages one after the other: with a few of them, more is drawn at once.
const many = Math.max(1, Math.min(8, Math.floor(os.cpus().length / 2)));
const browsers = await Promise.all(Array.from({ length: Math.ceil(many / 2) }, () => Browser.open((server.address() as AddressInfo).port)));
for (const d of ['new', 'changed']) {
  fs.rmSync(path.join(out, d), { recursive: true, force: true });
  fs.mkdirSync(path.join(out, d), { recursive: true });
}

const jobs = PAGES.filter((p) => p.name.includes(only)).flatMap((p) => (p.phone ? [PHONE] : [DESK, PHONE]).flatMap((v) => [{ p, v }, ...(p.dark ? [{ p, v: { ...v, dark: true } }] : [])]));
const changed: string[] = [];
const broken: string[] = [];
async function take(browser: Browser, p: Shot, v: View, side: Side): Promise<{ png?: Buffer; error: string }> {
  const t = await browser.page(v, NOW, { 'X-Shots-Side': side, ...(p.out ? { 'X-Shots-Out': '1' } : {}) });
  try {
    await t.goto(HOME + (p.hash ?? ''));
    await p.go?.(t, v.phone);
    await t.hasMouse(!v.phone);
    const png = await t.shot();
    return { png, error: t.errors.join('；') };
  } catch (e: any) {
    return { error: [e.message, ...t.errors].join('；') };
  } finally {
    await t.close();
  }
}
const desk = await browsers[0].page(DESK, NOW, {});
async function one(browser: Browser, { p, v }: (typeof jobs)[number]) {
  const name = `${p.name}-${v.phone ? '手机' : '电脑'}${v.dark ? '-深色' : ''}`;
  const [was, is] = await Promise.all([take(browser, p, v, 'old'), take(browser, p, v, 'new')]);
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
await Promise.all(Array.from({ length: many }, async (_, i) => {
  for (let j; (j = queue.shift()); ) await one(browsers[i % browsers.length], j);
}));
await Promise.all(browsers.map((b) => b.close()));
server.closeAllConnections();
server.close();

for (const m of missing) broken.push(`假数据里没有这个接口：${m}（补在 test/shots/data.ts）`);
say(`对比 ${against === 'self' ? '自己' : against}：${jobs.length} 张，${changed.length} 张有变化，${broken.length} 处出错，用时 ${took()}`);
for (const l of [...broken.map((b) => `✗ ${b}`), ...changed.sort().map((c) => `≠ ${c}`)]) say(`  ${l}`);
if (changed.length) say(`对照图（改前｜改后｜不同的地方）：${path.join(out, 'changed')}`);
process.exit(broken.length ? 2 : changed.length ? 1 : 0);
