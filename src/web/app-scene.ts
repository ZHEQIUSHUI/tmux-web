// The login page's scene on its own, for the apps' server list: build.mjs makes it one file, app-scene/scene.html,
// which the apps carry with them (the build there doesn't run this one, so the file is committed).
import { startScene } from './login-scene';

const canvas = document.querySelector('canvas')!;
const scene = startScene(canvas, null, {});
if (scene) canvas.classList.add('on');

/** the app calls this when the list goes out of sight, and when it's back */
Object.assign(window, { scenePause: (on: boolean) => scene?.pause(on) });
