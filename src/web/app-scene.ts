// The login page's scene on its own, for the apps' server list: build.mjs makes it one file, app-scene/scene.html,
// which the apps carry with them (the build there doesn't run this one, so the file is committed).
import { startScene } from './login-scene';

const canvas = document.querySelector('canvas')!;
// the list's own background, which the picture dissolves into (#f2f2f7 in the address; else the page's CSS decides)
if (location.hash.length > 1) document.documentElement.style.background = location.hash;
const scene = startScene(canvas, document.documentElement, {}, true);
if (scene) canvas.classList.add('on');

Object.assign(window, {
  /** the app calls this when the list goes out of sight, and when it's back */
  scenePause: (on: boolean) => scene?.pause(on),
  sceneBackground: (color: string) => void (document.documentElement.style.background = color),
});
