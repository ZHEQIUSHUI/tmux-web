// The login page's scene on its own, for the apps' server list: build.mjs makes it one file, app-scene/scene.html,
// which the apps carry with them (the build there doesn't run this one, so the file is committed).
import { startScene, type Moment, type Scene } from './login-scene';
import { HOURS, SEASONS } from './moments';

const canvas = document.querySelector('canvas')!;
const root = document.documentElement;
/** the list's own background (#rrggbb), which the picture dissolves into; else the page's CSS decides */
function setBackground(color: string) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
  root.style.background = color;
  root.dataset.theme = r * 0.3 + g * 0.6 + b * 0.1 < 128 ? 'dark' : 'light';
  scene?.show(moment);
}

let moment: Moment = {};
let scene: Scene | null = null;
/** scene.html#wall: the Mac app's desktop background, the whole screen and nothing to click */
const wall = location.hash === '#wall';
if (wall) document.body.classList.add('wall');
else if (location.hash.length > 1) setBackground(location.hash);

/** One of the two small rows to see another season or hour. */
function row<K extends keyof Moment>(label: string, key: K, choices: [string, Moment[K]][]) {
  const el = document.createElement('div');
  el.setAttribute('role', 'group');
  el.setAttribute('aria-label', label);
  const buttons = choices.map(([name, value]) => {
    const b = document.createElement('button');
    b.textContent = name;
    b.onclick = () => {
      moment = { ...moment, [key]: value };
      scene?.show(moment);
      mark();
    };
    el.append(b);
    return [b, value] as const;
  });
  const mark = () => buttons.forEach(([b, v]) => b.setAttribute('aria-pressed', String(moment[key] === v)));
  mark();
  return el;
}

// (the rows first: they take their height from the picture's)
const nav = document.querySelector('nav')!;
if (!wall) nav.append(row('季节', 'date', SEASONS), row('时间', 'hour', HOURS));
scene = startScene(canvas, root, moment, wall ? 'wall' : 'alone');
if (scene) document.body.classList.add('on');

Object.assign(window, {
  /** the app calls this when the list goes out of sight, and when it's back */
  scenePause: (on: boolean) => scene?.pause(on),
  sceneBackground: setBackground,
  /** an app that can put the picture away calls this: a small x, which opens scene:close (for the app to catch) */
  sceneClosable: () => {
    if (nav.querySelector('.close')) return;
    const b = document.createElement('button');
    b.className = 'close';
    b.setAttribute('aria-label', '关闭动画');
    b.innerHTML = '<svg viewBox="0 0 10 10"><path d="M1 1l8 8M9 1l-8 8"/></svg>';
    b.onclick = () => (location.href = 'scene:close');
    nav.append(b);
  },
  /** for the desktop background: frames a second (0: still), and which of SEASONS and HOURS to show */
  scenePace: (fps: number) => scene?.pace(fps),
  scenePick: (season: number, hour: number) => {
    moment = { date: SEASONS[season]?.[1], hour: HOURS[hour]?.[1] };
    scene?.show(moment);
  },
});
