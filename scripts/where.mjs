// Where in the source an error on the page was: npm run where -- <commit> main-ABCDEFGH.js:1:23456 [more of them]
// (what 「看原因」 shows on the page). The web app of that commit is built again, once as it was and once with maps.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { SourceMap } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const [commit, ...spots] = process.argv.slice(2);
const wanted = spots.map((s) => /([\w.-]+\.m?js):(\d+):(\d+)/.exec(s)).filter(Boolean);
if (!commit || !wanted.length) {
  console.error('用法：npm run where -- <提交号> main-ABCDEFGH.js:1:23456 [更多位置]');
  process.exit(2);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-where-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
async function build(name, ...more) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  const tar = spawnSync('git', ['archive', commit, 'src', 'package.json', 'tsconfig.json'], { maxBuffer: 1 << 30 });
  if (tar.status !== 0 || spawnSync('tar', ['-x', '-C', dir], { input: tar.stdout }).status !== 0) throw new Error(`取不到 ${commit} 的代码：${tar.stderr}`);
  for (const f of ['build.mjs', 'scripts']) fs.cpSync(f, path.join(dir, f), { recursive: true });
  fs.symlinkSync(path.resolve('node_modules'), path.join(dir, 'node_modules'));
  let said = '';
  const code = await new Promise((r) => {
    const p = spawn(process.execPath, ['build.mjs', '--no-compress', '--linked', ...more], { cwd: dir });
    for (const s of [p.stdout, p.stderr]) s.on('data', (d) => (said += d));
    p.on('close', r);
  });
  if (code !== 0) throw new Error(`构建失败：\n${said.slice(-2000)}`);
  return path.join(dir, 'dist/web/_tw/assets');
}
const [plain, mapped] = await Promise.all([build('plain'), build('maps', '--maps')]);
// with maps the files have other names, of the same length: they are told by what is in them
const bare = (f) => fs.readFileSync(f, 'utf8').replace(/-[A-Z0-9]{8}\./g, '-.');
const maps = fs.readdirSync(mapped).filter((f) => /\.m?js$/.test(f) && fs.existsSync(path.join(mapped, `${f}.map`)));
for (const [, file, line, col] of wanted) {
  const f = path.join(plain, path.basename(file));
  const same = fs.existsSync(f) && maps.find((m) => bare(path.join(mapped, m)) === bare(f));
  if (!same) {
    console.log(`${file}:${line}:${col}  ${commit} 里没有这个文件，页面可能是别的版本`);
    process.exitCode = 1;
    continue;
  }
  const at = new SourceMap(JSON.parse(fs.readFileSync(path.join(mapped, `${same}.map`), 'utf8'))).findEntry(Number(line) - 1, Number(col) - 1);
  const source = (at.originalSource ?? '?').replace(/^(\.\.\/)+/, '');
  const text = source.startsWith('src/') ? spawnSync('git', ['show', `${commit}:${source}`], { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout.split('\n')[at.originalLine]?.trim() : '';
  console.log(`${file}:${line}:${col}  ${source}:${at.originalLine + 1}${text ? `  ${text.slice(0, 160)}` : ''}`);
}
