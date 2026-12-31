// Releases of the Mac, Android and Windows apps, for .github/workflows/apps.yml. All three are in
// every release, but only those whose code changed are built again: the others keep the package and
// the version they had, so their users aren't asked to update for nothing.
//
//   node scripts/app-release.mjs plan      which to build            → $GITHUB_OUTPUT
//   node scripts/app-release.mjs compose   out/version.json and out/body.md, for the packages in out/
//   node scripts/app-release.mjs publish   the release, in one step
//   node scripts/app-release.mjs annotations   out/annotations.json: version.json for the GHCR mirror
//
// What changed is judged against the commit each package was built from (version.json keeps it),
// not against the last push: a build that failed or was cancelled is made up for by the next one.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const REPO = process.env.GITHUB_REPOSITORY || 'ZHEQIUSHUI/banyan';

/** What goes into each package (git pathspecs; `!` leaves out what doesn't). Keep in step with the build scripts. */
export const APPS = {
  mac: {
    label: 'Mac',
    file: 'tmux-web-mac.zip',
    paths: ['mac', 'app-scene', '!mac/README.md', '!mac/.gitignore', '!mac/Tests'],
  },
  android: {
    label: '安卓',
    file: 'tmux-web-android.apk',
    paths: ['android', 'app-scene', 'mac/ThirdParty', '!android/README.md', '!android/THIRD_PARTY_NOTICES.md', '!android/.gitignore', '!android/app/src/test'],
  },
  windows: {
    label: 'Windows',
    file: 'tmux-web-windows.zip',
    paths: ['windows', 'app-scene', 'mac/ThirdParty', 'LICENSE', '!windows/README.md', '!windows/.gitignore'],
  },
};
const IDS = Object.keys(APPS);

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26 });
const specs = (id) => APPS[id].paths.map((p) => (p.startsWith('!') ? `:(exclude)${p.slice(1)}` : p));

/** The files of this app that differ between the commit and HEAD; null: the commit isn't there to compare with. */
export function changedFiles(cwd, id, commit) {
  try {
    git(cwd, 'cat-file', '-e', `${commit}^{commit}`);
  } catch {
    return null;
  }
  return git(cwd, 'diff', '--name-only', '--no-renames', '-z', commit, 'HEAD', '--', ...specs(id)).split('\0').filter(Boolean);
}

/** An older run started again after a newer commit was released: its code must not go out as a newer version. */
function behind(cwd, commit) {
  try {
    if (git(cwd, 'rev-parse', 'HEAD').trim() === commit) return false;
    git(cwd, 'merge-base', '--is-ancestor', 'HEAD', commit);
    return true;
  } catch {
    return false;
  }
}

/** Whether the last release has this app's package, as its version.json says. */
function kept(id, prev, assets) {
  const e = prev?.[id];
  if (!e?.commit || !e.version || !e.sha256 || !e.size || (id === 'android' && !e.versionCode)) return false;
  const a = assets.find((x) => x.name === e.file && e.file === APPS[id].file);
  return !!a && a.size === e.size && (!a.digest || a.digest === `sha256:${e.sha256}`);
}

/**
 * Which apps to build, each with the reason. `prev`: the last release's version.json (null: none, or
 * it couldn't be had), `assets`: its files, `only`: the ones asked for by hand (none: what changed).
 */
export function plan({ cwd = '.', prev, assets = [], only = [] }) {
  const out = {};
  for (const id of IDS) {
    // without a package to carry over there is no choice, whatever was asked for
    if (!kept(id, prev, assets)) out[id] = { build: true, why: prev ? '上次发布里没有能沿用的安装包' : '没有上一次发布' };
    else if (behind(cwd, prev[id].commit)) out[id] = { build: false, why: '已经发布过更新的提交' };
    else if (only.length) out[id] = { build: only.includes(id), why: only.includes(id) ? '手动指定' : '手动指定了别的' };
    else {
      const files = changedFiles(cwd, id, prev[id].commit);
      out[id] = files === null ? { build: true, why: '找不到上次的提交' } : { build: files.length > 0, why: files.length ? `改了 ${files.slice(0, 3).join('、')}${files.length > 3 ? ` 等 ${files.length} 个文件` : ''}` : '没有变化' };
    }
  }
  return out;
}

const NAMES = { mac: 'mac', 安卓: 'android', android: 'android', windows: 'windows', iphone: 'ios', ios: 'ios' };
/** "- 安卓、Mac：…" in a commit's message → { apps: ['android', 'mac'], text } */
function tagged(line) {
  const m = /^\s*[-*]?\s*([^：:]{1,40})[：:]\s*(\S.*)$/.exec(line);
  const apps = m?.[1].split(/[、,，/和]+/).map((s) => NAMES[s.trim().toLowerCase()]);
  return apps?.length && apps.every(Boolean) ? { apps, text: m[2].trim() } : null;
}

/** What changed in this app since the commit: the lines its commits have for it ("- 安卓：…"), else their titles. */
export function notesFor(cwd, id, commit) {
  let log;
  try {
    log = git(cwd, 'log', '--no-merges', '-n', '30', '--format=%B%x00', `${commit}..HEAD`, '--', ...specs(id));
  } catch {
    return '';
  }
  const lines = log.split('\0').flatMap((body) => {
    const [title, ...rest] = body.trim().split('\n');
    const own = rest.map(tagged).filter((t) => t?.apps.includes(id));
    return own.length ? own.map((t) => t.text) : title ? [title] : [];
  });
  return [...new Set(lines)].slice(0, 8).map((l) => `- ${l}`).join('\n');
}

/**
 * What's new in the first release after 2026.12.29.50, whose version.json has no commits to work it
 * out from. Used that once: every release since has them.
 */
export const FIRST = {
  all: ['改名为 Banyan，换了新图标；服务器和登录都保留', '检查和下载更新更稳，国内默认能走南京大学镜像'],
  android: ['下载的中文文件名和类型不再出错', '保存流程图不再闪退，图片存到「下载」'],
  mac: ['下载失败或中断时会说明原因，不再把错误信息存成文件'],
  windows: ['还没连服务器时，也能检查和下载更新'],
};
const bullets = (lines) => lines.map((l) => `- ${l}`).join('\n');
/** Its last release is from before version.json had commits. (No version.json at all may just be one that couldn't be had.) */
export const isFirst = (prev, id) => !!prev?.[id] && !prev[id].commit;

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/**
 * version.json for the packages in `dir`: the ones built now, and the others carried over as they
 * were. Throws if a carried-over package isn't the one the last version.json describes.
 */
export function compose({ cwd = '.', dir, prev, built, version, code, notes = '' }) {
  const commit = git(cwd, 'rev-parse', 'HEAD').trim();
  const apps = {};
  for (const id of IDS) {
    const { file } = APPS[id];
    const at = path.join(dir, file);
    if (!fs.existsSync(at)) throw new Error(`缺少安装包 ${file}`);
    const sum = sha256(at);
    const size = fs.statSync(at).size;
    if (built.includes(id)) {
      const own = notes || (isFirst(prev, id) && bullets([...FIRST.all, ...FIRST[id]])) || (prev?.[id]?.commit && notesFor(cwd, id, prev[id].commit)) || 'App 更新';
      apps[id] = { file, version, ...(id === 'android' ? { versionCode: code } : {}), notes: own, commit, sha256: sum, size };
    } else {
      const e = prev?.[id];
      if (!e || e.sha256 !== sum || e.size !== size) throw new Error(`沿用的 ${file} 和上次的 version.json 对不上`);
      apps[id] = e;
    }
  }
  // the outer version and notes are for apps from before each had its own (and for telling which version.json is newer)
  const all = built.map((id) => apps[id].notes);
  const first = !notes && built.length > 0 && built.every((id) => isFirst(prev, id));
  // those apps show the outer notes whatever they run on: say which line is for which
  const outer = first ? bullets([...FIRST.all, ...['android', 'mac', 'windows'].filter((id) => built.includes(id)).map((id) => `${APPS[id].label}：${FIRST[id].join('；')}`)]) : [...new Set(all.flatMap((n) => n.split('\n')))].join('\n');
  return { version, notes: outer, ...apps };
}

export function releaseBody(info, built) {
  const url = (id) => `[${APPS[id].file}](https://github.com/${REPO}/releases/latest/download/${APPS[id].file})`;
  const news = built.map((id) => `**${APPS[id].label} ${info[id].version}**\n\n${info[id].notes}`).join('\n\n');
  return `${news}

### 下载

- **Mac** ${info.mac.version}：${url('mac')}（Apple 芯片和 Intel，macOS 13 起）
  1. 解压，把 Banyan（文件名 \`tmux-web.app\`）拖进「应用程序」
  2. **在终端执行一次**（App 没有苹果开发者签名，不执行的话系统会拦着不让打开）：
     \`\`\`
     xattr -c /Applications/tmux-web.app
     \`\`\`
- **Windows** ${info.windows.version}：${url('windows')}（Windows 10/11，64 位）。解压到自己的文件夹（比如「文档」里），打开里面的 \`tmux-web.exe\`（就是 Banyan）。第一次打开时 SmartScreen 可能提示「已保护你的电脑」，点「更多信息 → 仍要运行」。
- **安卓** ${info.android.version}：${url('android')}（Android 8 起）。下载后点开安装，系统可能会要求允许「安装未知应用」。

### 更新

每次发布都带着三个平台的安装包，没有改动的平台沿用原来的版本，下载链接不变。已经装好的 App 会自己检查新版本（通过你的 Banyan 服务器，连不上时直接访问 GitHub），自己的平台有更新才提示，一键更新。

2026.12.29.50 和更早的 Windows 版如果提示「没取到版本信息」，先连上你的服务器，再点一次「检查更新」就行。

本项目按现状提供，不承担任何责任。安卓签名密钥是公开的，请只从这里下载安装包。
`;
}

/** version.json in the GHCR manifest, where the apps and the server read it */
export const annotations = (info) => ({
  $manifest: {
    'tw.version': JSON.stringify(info),
    'org.opencontainers.image.source': `https://github.com/${REPO}`,
    'org.opencontainers.image.description': `Banyan App ${info.version}`,
  },
});

const runGh = (...args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

/**
 * The release is filled as a draft, then becomes "latest" in one step: releases/latest/download/…
 * goes from the whole old set to the whole new one. Anything failing before that leaves the old one.
 */
export function publish({ dir, version, commit, gh = runGh }) {
  const tag = `app-v${version}`;
  const releases = () => JSON.parse(gh('release', 'list', '--limit', '100', '--json', 'tagName,isDraft'));
  // a draft left by a run that was stopped
  for (const r of releases()) if (r.isDraft && r.tagName.startsWith('app-v')) gh('release', 'delete', r.tagName, '--yes');
  const files = [...IDS.map((id) => APPS[id].file), 'version.json'].map((f) => path.join(dir, f));
  gh('release', 'create', tag, ...files, '--draft', '--target', commit, '--title', `Banyan App ${version}`, '--notes-file', path.join(dir, 'body.md'));
  gh('release', 'edit', tag, '--draft=false', '--latest');
  // the older ones go; one failing to is no harm
  for (const r of releases()) {
    if (r.tagName === tag || !(r.tagName === 'latest' || r.tagName.startsWith('app-v'))) continue;
    try {
      gh('release', 'delete', r.tagName, '--yes', '--cleanup-tag');
    } catch {
      console.log(`::warning::没删掉旧的发布 ${r.tagName}`);
    }
  }
}

// ---- in the workflow ----

const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};

function main(cmd) {
  const env = process.env;
  const dir = env.OUT || 'out';
  const list = (s) => (s || '').split(/[\s,]+/).filter(Boolean);
  const prev = readJson(env.PREV || 'prev/version.json');
  if (cmd === 'plan') {
    const only = list(env.ONLY);
    const bad = only.filter((x) => !IDS.includes(x));
    if (bad.length) throw new Error(`不认识的平台：${bad.join('、')}`);
    const p = plan({ prev, assets: readJson(env.ASSETS || 'prev/assets.json') || [], only });
    for (const id of IDS) console.log(`${APPS[id].label}：${p[id].build ? '编译' : '沿用 ' + prev[id].version}（${p[id].why}）`);
    const built = IDS.filter((id) => p[id].build);
    fs.appendFileSync(env.GITHUB_OUTPUT, [...IDS.map((id) => `${id}=${p[id].build}`), `built=${built.join(',')}`].join('\n') + '\n');
  } else if (cmd === 'compose') {
    const built = list(env.BUILT);
    const info = compose({ dir, prev, built, version: env.VERSION, code: Number(env.CODE), notes: (env.NOTES || '').trim() });
    fs.writeFileSync(path.join(dir, 'version.json'), JSON.stringify(info, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, 'body.md'), releaseBody(info, built));
    console.log(JSON.stringify(info, null, 2));
  } else if (cmd === 'annotations') {
    const info = readJson(path.join(dir, 'version.json'));
    for (const id of IDS) if (sha256(path.join(dir, info[id].file)) !== info[id].sha256) throw new Error(`${info[id].file} 和 version.json 对不上`);
    fs.writeFileSync(path.join(dir, 'annotations.json'), JSON.stringify(annotations(info)));
  } else if (cmd === 'publish') {
    publish({ dir, version: env.VERSION, commit: env.GITHUB_SHA });
  } else throw new Error('plan | compose | annotations | publish');
}

// run by name (the tests bundle this file into theirs)
if (path.basename(process.argv[1] || '') === 'app-release.mjs') main(process.argv[2]);
