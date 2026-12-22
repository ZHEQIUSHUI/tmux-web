// The login page's scene on its own, for the apps' server list: build.mjs makes it one file, app-scene/scene.html,
// which the apps carry with them (the build there doesn't run this one, so the file is committed).
import { startScene, type Moment } from './login-scene';
import { HOURS, SEASONS } from './moments';

const canvas = document.querySelector('canvas')!;
const root = document.documentElement;
/** the list's own background, which the picture dissolves into (else the page's CSS decides) */
const setBackground = (color: string) => void (root.style.background = color);
if (location.hash.length > 1) setBackground(location.hash);

let moment: Moment = {};
const scene = startScene(canvas, root, moment, true);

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

if (scene) {
  document.querySelector('nav')!.append(row('季节', 'date', SEASONS), row('时间', 'hour', HOURS));
  document.body.classList.add('on');
}

Object.assign(window, {
  /** the app calls this when the list goes out of sight, and when it's back */
  scenePause: (on: boolean) => scene?.pause(on),
  sceneBackground: setBackground,
});
