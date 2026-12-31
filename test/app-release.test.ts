import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import './helpers.js';
// @ts-expect-error a plain script, without types
import { APPS, FIRST, annotations, compose, notesFor, plan, publish, releaseBody } from '../scripts/app-release.mjs';

type Id = 'mac' | 'android' | 'windows';
const IDS: Id[] = ['mac', 'android', 'windows'];
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

/** A repository with the apps' files, and releases made from it (as the workflow makes them) */
function setup(t: { after: (f: () => void) => void }) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-apprel-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...a], { cwd, encoding: 'utf8' }).trim();
  const commit = (msg: string, files: Record<string, string>) => {
    for (const [f, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true });
      fs.writeFileSync(path.join(cwd, f), text);
    }
    git('add', '-A', '--', ...Object.keys(files));
    git('commit', '-qm', msg);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  commit('开始', {
    'mac/Sources/a.swift': '1', 'mac/README.md': '1', 'mac/ThirdParty/L': '1', 'android/app/a.kt': '1', 'android/README.md': '1',
    'windows/src/a.cs': '1', 'windows/README.md': '1', 'app-scene/scene.html': '1', 'src/web/public/icon-512.png': '1', 'src/web/a.ts': '1',
    'LICENSE': '1', '.github/workflows/apps.yml': '1',
  });
  let n = 0;
  let prev: any = null;
  let assets: { name: string; size: number; digest?: string }[] = [];
  const which = (only: Id[] = []): Id[] => {
    const p = plan({ cwd, prev, assets, only });
    return IDS.filter((id) => p[id].build);
  };
  /** a run that goes all the way */
  const release = (only: Id[] = [], notes = '') => {
    const built = which(only);
    n++;
    const dir = path.join(cwd, `.out${n}`);
    fs.mkdirSync(dir);
    for (const id of IDS) fs.writeFileSync(path.join(dir, APPS[id].file), built.includes(id) ? `${id} ${n}` : fs.readFileSync(path.join(cwd, `.out${n - 1}`, APPS[id].file)));
    prev = compose({ cwd, dir, prev, built, version: `2027.1.1.${n}`, code: 20000 + n, notes });
    assets = IDS.map((id) => ({ name: APPS[id].file, size: prev[id].size, digest: `sha256:${prev[id].sha256}` }));
    return { built, info: prev, dir };
  };
  return { cwd, git, commit, which, release, set: (p: any, a = assets) => ((prev = p), (assets = a)), get: () => ({ prev, assets }) };
}

test('app releases: the first one builds everything, and so does one after a version.json from before', (t) => {
  const r = setup(t);
  assert.deepEqual(r.which(), IDS);
  // even when only one was asked for: the others have no package to carry over
  assert.deepEqual(r.which(['mac']), IDS);
  const old = { version: '2026.12.29.50', notes: '', mac: { file: APPS.mac.file, sha256: 'x', size: 1 }, android: { file: APPS.android.file, versionCode: 20050, sha256: 'x', size: 1 } };
  r.set(old, [{ name: APPS.mac.file, size: 1 }, { name: APPS.android.file, size: 1 }]);
  assert.deepEqual(r.which(), IDS);
});

test('app releases: the first with commits says what is new by hand, once; the outer notes tell the platforms apart', (t) => {
  const r = setup(t);
  // as 2026.12.29.50's: neither versions nor commits of their own
  const old = Object.fromEntries(IDS.map((id) => [id, { file: APPS[id].file, sha256: 'x', size: 1, ...(id === 'android' ? { versionCode: 20050 } : {}) }]));
  r.set({ version: '2026.12.29.50', notes: '- 旧的', ...old }, IDS.map((id) => ({ name: APPS[id].file, size: 1 })));
  const { built, info } = r.release();
  assert.deepEqual(built, IDS);
  const label = { android: '安卓', mac: 'Mac', windows: 'Windows' };
  for (const id of IDS) {
    assert.equal(info[id].notes, [...FIRST.all, ...FIRST[id]].map((l: string) => `- ${l}`).join('\n'));
    assert.ok(info.notes.includes(`\n- ${label[id]}：${FIRST[id][0]}`), id);
  }
  assert.ok(info.notes.startsWith(`- ${FIRST.all[0]}\n`));
  // it has to fit a phone's dialog
  assert.ok(info.notes.split('\n').length <= 6 && info.notes.length <= 220, `${info.notes.length}`);
  // for those who can't get to the update at all: on the release page, not in the apps
  assert.ok(releaseBody(info, built).includes('先连上你的服务器') && !JSON.stringify(info).includes('先连上'));
  // the next one: from the commits
  r.commit('安卓改动', { 'android/app/a.kt': '2' });
  const next = r.release().info;
  assert.equal(next.android.notes, '- 安卓改动');
  assert.equal(next.notes, '- 安卓改动');
  assert.deepEqual(next.mac, info.mac);
  // the last version.json could not be had: not said again
  r.set(null, []);
  assert.ok(!r.release().info.notes.includes('Banyan'));
});

test('app releases: what is typed in by hand goes before the first notes', (t) => {
  const r = setup(t);
  r.set({ version: '1', mac: { file: APPS.mac.file, sha256: 'x', size: 1 } }, []);
  const { info } = r.release([], '手写的');
  assert.equal(info.mac.notes, '手写的');
  assert.equal(info.notes, '手写的');
});

test('app releases: only what changed is built, the others keep package, version and notes', (t) => {
  const r = setup(t);
  const first = r.release().info;
  assert.deepEqual(r.which(), []);
  const at = r.commit('安卓：下载修好', { 'android/app/a.kt': '2' });
  const { built, info, dir } = r.release();
  assert.deepEqual(built, ['android']);
  assert.deepEqual(info.mac, first.mac);
  assert.deepEqual(info.windows, first.windows);
  assert.equal(info.android.version, '2027.1.1.2');
  assert.equal(info.android.versionCode, 20002);
  assert.equal(info.android.commit, at);
  assert.equal(info.android.notes, '- 安卓：下载修好');
  assert.equal(info.android.sha256, sha('android 2'));
  // for the apps from before: newer than anything they have
  assert.equal(info.version, '2027.1.1.2');
  assert.equal(fs.readFileSync(path.join(dir, APPS.mac.file), 'utf8'), 'mac 1');
  const body = releaseBody(info, built);
  assert.ok(body.includes('**Mac** 2027.1.1.1') && body.includes('**安卓** 2027.1.1.2') && !body.includes('**Mac 2027'));
  assert.deepEqual(JSON.parse(annotations(info).$manifest['tw.version']), info);
});

test('app releases: what goes into a package counts, wherever it is; what does not, does not', (t) => {
  const r = setup(t);
  r.release();
  const cases: [string, Id[]][] = [
    ['app-scene/scene.html', IDS],
    ['mac/README.md', []],
    ['android/README.md', []],
    ['windows/README.md', []],
    ['mac/Tests/T/a.swift', []],
    ['android/app/src/test/a.kt', []],
    ['.github/workflows/apps.yml', []],
    ['src/web/a.ts', []],
    // the apps have their own icons (scripts/icons.mjs writes them all)
    ['src/web/public/icon-512.png', []],
    ['windows/app.ico', ['windows']],
    ['mac/ThirdParty/L', IDS],
    ['LICENSE', ['windows']],
    ['windows/src/新 文件.cs', ['windows']],
  ];
  for (const [file, want] of cases) {
    r.commit(file, { [file]: 'changed' });
    assert.deepEqual(r.release().built, want, file);
  }
  // moved out of an app: gone from its package
  r.git('mv', 'mac/Sources/a.swift', 'a.swift');
  r.git('commit', '-qm', 'mv');
  assert.deepEqual(r.release().built, ['mac']);
});

test('app releases: every file the build scripts take from outside the app is watched', () => {
  const refs = (file: string, re: RegExp, from: string) =>
    [...fs.readFileSync(file, 'utf8').matchAll(re)].map((m) => path.posix.normalize(`${from}/${m[1].replaceAll('\\', '/')}`));
  const used: Record<Id, string[]> = {
    mac: refs('mac/build.sh', /(\.\.\/[\w./-]+)/g, 'mac'),
    windows: refs('windows/build.ps1', /'(\.\.\\[\w.\\-]+)'/g, 'windows'),
    android: refs('android/app/build.gradle.kts', /rootProject\.file\("(\.\.\/[\w./-]+)"\)/g, 'android'),
  };
  // the ones known now: the search above finds them
  assert.ok(used.mac.includes('app-scene/scene.html'));
  assert.ok(used.windows.includes('LICENSE') && used.windows.includes('mac/ThirdParty/EasyTier-LICENSE'));
  assert.ok(used.android.includes('mac/ThirdParty') && used.android.includes('app-scene'));
  const trigger = fs.readFileSync('.github/workflows/apps.yml', 'utf8').match(/^ {4}paths: \[(.*)\]$/m)![1].split(',').map((s) => s.trim().slice(1, -1));
  for (const id of IDS)
    for (const f of used[id]) {
      assert.ok(APPS[id].paths.some((p: string) => f === p || f.startsWith(p + '/')), `${id}: ${f}`);
      assert.ok(trigger.some((p) => new RegExp(`^${p.replace(/[.]/g, '\\.').replace(/\*+/g, '.*')}$`).test(f)) || trigger.some((p) => p.startsWith(f + '/')), `apps.yml: ${f}`);
    }
});

test('app releases: a build that failed or was cancelled is made up for by the next run', (t) => {
  const r = setup(t);
  r.release();
  r.commit('Mac 改动', { 'mac/Sources/a.swift': '2' });
  assert.deepEqual(r.which(), ['mac']); // … and this run fails: nothing released
  r.commit('安卓改动', { 'android/app/a.kt': '2' });
  const { built, info } = r.release();
  assert.deepEqual(built, ['mac', 'android']);
  assert.equal(info.mac.notes, '- Mac 改动');
  assert.equal(info.android.notes, '- 安卓改动');
  // changed and changed back before anything was released: nothing to build
  r.commit('x', { 'windows/src/a.cs': '2' });
  r.commit('撤回', { 'windows/src/a.cs': '1' });
  assert.deepEqual(r.which(), []);
});

test('app releases: by hand, exactly the ones asked for; the others are not lost', (t) => {
  const r = setup(t);
  r.release();
  r.commit('安卓改动', { 'android/app/a.kt': '2' });
  const { built, info } = r.release(['windows'], '重新打包');
  assert.deepEqual(built, ['windows']);
  assert.equal(info.windows.notes, '重新打包');
  assert.equal(info.android.version, '2027.1.1.1');
  assert.deepEqual(r.which(), ['android']);
});

test('app releases: built again when the last release cannot be trusted; an old run does not undo a newer one', (t) => {
  const r = setup(t);
  r.release();
  const { prev, assets } = r.get();
  r.set(prev, assets.filter((a) => a.name !== APPS.windows.file));
  assert.deepEqual(r.which(), ['windows']);
  r.set(prev, assets.map((a) => (a.name === APPS.mac.file ? { ...a, digest: 'sha256:0' } : a)));
  assert.deepEqual(r.which(), ['mac']);
  r.set({ ...prev, android: { ...prev.android, commit: '0'.repeat(40) } }, assets);
  assert.deepEqual(r.which(), ['android']);
  r.set(prev, assets);
  const old = r.git('rev-parse', 'HEAD');
  r.commit('新', { 'mac/Sources/a.swift': '2' });
  r.release();
  r.git('checkout', '-q', old);
  assert.ok(!r.which().includes('mac'));
});

test('app releases: a carried-over package that is not the one described stops the release', (t) => {
  const r = setup(t);
  const { info, dir } = r.release();
  fs.writeFileSync(path.join(dir, APPS.mac.file), 'other');
  assert.throws(() => compose({ cwd: r.cwd, dir, prev: info, built: ['android'], version: '9', code: 9 }), /对不上/);
  fs.rmSync(path.join(dir, APPS.mac.file));
  assert.throws(() => compose({ cwd: r.cwd, dir, prev: info, built: ['android'], version: '9', code: 9 }), /缺少/);
});

test('app releases: notes are the lines meant for the app, else the titles', (t) => {
  const r = setup(t);
  const from = r.git('rev-parse', 'HEAD');
  r.commit('下载补齐\n\n- 安卓：文件名不再变样\n- iPhone、Mac：失败时有提示\n- 说明：别的', { 'android/app/a.kt': '2', 'mac/Sources/a.swift': '2', 'windows/src/a.cs': '2' });
  assert.equal(notesFor(r.cwd, 'android', from), '- 文件名不再变样');
  assert.equal(notesFor(r.cwd, 'mac', from), '- 失败时有提示');
  assert.equal(notesFor(r.cwd, 'windows', from), '- 下载补齐');
});

/** GitHub's releases, as far as `gh release` is used */
function fakeGh(releases: { tagName: string; isDraft: boolean; files: string[] }[], fail = '') {
  const latest = [] as string[];
  const gh = (...a: string[]) => {
    const cmd = a[1];
    if (cmd === fail) throw new Error('网络出错');
    if (cmd === 'list') return JSON.stringify(releases.map(({ tagName, isDraft }) => ({ tagName, isDraft })));
    if (cmd === 'create') releases.unshift({ tagName: a[2], isDraft: a.includes('--draft'), files: a.slice(3).filter((x) => x.includes('/') && !x.endsWith('body.md')).map((x) => path.basename(x)) });
    if (cmd === 'edit') releases.find((r) => r.tagName === a[2])!.isDraft = false;
    if (cmd === 'delete') releases.splice(releases.findIndex((r) => r.tagName === a[2]), 1);
    // what releases/latest/download/ serves after each step
    latest.push(releases.filter((r) => !r.isDraft && r.tagName !== 'ios').map((r) => r.files.length).join());
    return '';
  };
  return { gh, latest, releases };
}

test('app releases: the whole old release is there until the whole new one is', () => {
  const all = [...IDS.map((id) => APPS[id].file), 'version.json'];
  const start = () => [{ tagName: 'app-v0', isDraft: true, files: ['x'] }, { tagName: 'latest', isDraft: false, files: all }, { tagName: 'ios', isDraft: false, files: ['i'] }];
  const ok = fakeGh(start());
  publish({ dir: 'out', version: '1', commit: 'c', gh: ok.gh });
  assert.deepEqual(ok.releases.map((r) => [r.tagName, r.isDraft, r.files.length]), [['app-v1', false, 4], ['ios', false, 1]]);
  assert.ok(ok.latest.every((n) => n === '4' || n === '4,4'));
  for (const step of ['create', 'edit']) {
    const bad = fakeGh(start(), step);
    assert.throws(() => publish({ dir: 'out', version: '1', commit: 'c', gh: bad.gh }));
    assert.deepEqual(bad.releases.filter((r) => !r.isDraft).map((r) => r.tagName), ['latest', 'ios']);
  }
  // an old one that won't go: the new one is out all the same
  const stuck = fakeGh(start().slice(1), 'delete');
  publish({ dir: 'out', version: '1', commit: 'c', gh: stuck.gh });
  assert.equal(stuck.releases[0].isDraft, false);
});

test('app downloads: a release made since the server looked is noticed, not served as a broken file', async (t) => {
  const { latestVersion, releaseFile } = await import('../src/server/app-updates.js');
  const make = (n: number) => ({ version: `1.${n}`, mac: { file: 'tmux-web-mac.zip', version: '1.1', sha256: sha('mac'), size: 3 }, android: { file: 'tmux-web-android.apk', version: `1.${n}`, sha256: sha(`apk${n}`), size: 4 } });
  let n = 1;
  const real = globalThis.fetch;
  t.after(() => void (globalThis.fetch = real));
  globalThis.fetch = (async (url: string) => {
    if (!url.startsWith('https://github.com/')) return new Response('', { status: 404 });
    return url.endsWith('version.json') ? Response.json(make(n)) : new Response(url.endsWith('.apk') ? `apk${n}` : 'mac');
  }) as typeof fetch;
  assert.equal((await latestVersion()).version, '1.1');
  n = 2;
  assert.equal((await latestVersion()).version, '1.1'); // kept for a while
  assert.equal(fs.readFileSync((await releaseFile('tmux-web-mac.zip')).path, 'utf8'), 'mac');
  assert.equal(fs.readFileSync((await releaseFile('tmux-web-android.apk')).path, 'utf8'), 'apk2');
  assert.equal((await latestVersion()).android?.version, '1.2');
});

/** the servers' answers by host; undefined: can't be reached */
function fakeNet(t: { after: (f: () => void) => void }, answer: (u: URL, auth: string | null) => Response | undefined) {
  const asked: { url: URL; auth: string | null }[] = [];
  const real = globalThis.fetch;
  t.after(() => void (globalThis.fetch = real));
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const auth = new Headers(init?.headers).get('authorization');
    asked.push({ url: u, auth });
    const r = answer(u, auth);
    if (!r) throw new TypeError('fetch failed');
    return r;
  }) as typeof fetch;
  return asked;
}
let nth = 0;
/** a release no other test has seen (files are kept by checksum) */
function aRelease() {
  const zip = `zip ${++nth} ${process.pid}`;
  const info = { version: `3.${nth}`, mac: { file: 'tmux-web-mac.zip', version: `3.${nth}`, sha256: sha(zip), size: zip.length } };
  return { zip, info, manifest: () => Response.json({ annotations: { 'tw.version': JSON.stringify(info) } }) };
}

test('app downloads: a proxy says nothing about versions, and its files must be right', async (t) => {
  const { GH_PROXIES, latestVersion, releaseFile } = await import('../src/server/app-updates.js');
  const proxies = GH_PROXIES.map((p) => new URL(p).host);
  const { zip, info } = aRelease();
  const evil = { version: '9999.1', mac: { file: 'tmux-web-mac.zip', version: '9999.1', sha256: sha('evil'), size: 4 } };
  let direct = true;
  const asked = fakeNet(t, (u) => {
    const json = u.pathname.endsWith('version.json');
    if (proxies.includes(u.host)) return json ? Response.json(evil) : new Response(u.host === proxies[4] ? zip : 'evil');
    return direct && json && u.host === 'github.com' ? Response.json(info) : undefined;
  });
  assert.equal((await latestVersion(true)).version, info.version);
  assert.equal(fs.readFileSync((await releaseFile('tmux-web-mac.zip')).path, 'utf8'), zip);
  // GitHub and GHCR gone: what was known before, never a proxy's
  direct = false;
  assert.equal((await latestVersion(true)).version, info.version);
  assert.ok(!asked.some((a) => proxies.includes(a.url.host) && a.url.pathname.endsWith('version.json')));
});

test('app downloads: without a checksum no proxy is asked', async (t) => {
  const { latestVersion, releaseFile } = await import('../src/server/app-updates.js');
  const asked = fakeNet(t, (u) => (u.pathname.endsWith('version.json') ? Response.json({ version: '4.0', mac: { file: 'tmux-web-mac.zip', version: '4.0' } }) : new Response('any')));
  await latestVersion(true);
  asked.length = 0;
  await releaseFile('tmux-web-mac.zip');
  assert.deepEqual(asked.map((a) => a.url.host), ['github.com']);
});

test('app downloads: the GHCR mirror serves without ghcr.io; a token only when it is asked for', async (t) => {
  const { latestVersion, releaseFile } = await import('../src/server/app-updates.js');
  const one = aRelease();
  const asked = fakeNet(t, (u) => (u.host !== 'ghcr.nju.edu.cn' ? undefined : u.pathname.includes('/manifests/') ? one.manifest() : new Response(one.zip)));
  assert.equal((await latestVersion(true)).version, one.info.version);
  assert.equal(fs.readFileSync((await releaseFile('tmux-web-mac.zip')).path, 'utf8'), one.zip);
  assert.ok(asked.every((a) => !a.auth && a.url.pathname !== '/token'));
  const two = aRelease();
  fakeNet(t, (u, auth) => {
    if (u.host !== 'ghcr.io') return undefined;
    if (u.pathname === '/token') return Response.json({ token: 't1' });
    if (auth !== 'Bearer t1') return new Response('', { status: 401 });
    return u.pathname.includes('/manifests/') ? two.manifest() : new Response(two.zip);
  });
  assert.equal((await latestVersion(true)).version, two.info.version);
  assert.equal(fs.readFileSync((await releaseFile('tmux-web-mac.zip')).path, 'utf8'), two.zip);
});
