// Bundles test/*.test.ts with esbuild and runs them with node's built-in test runner: all of them, or those named
// (npm test -- mail exits).
import * as esbuild from 'esbuild';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const out = '.test-out';
fs.rmSync(out, { recursive: true, force: true });
const entries = fs.readdirSync('test').filter((f) => f.endsWith('.test.ts')).map((f) => path.join('test', f));
await esbuild.build({
  entryPoints: entries,
  outdir: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  packages: 'external',
  outExtension: { '.js': '.mjs' },
  logLevel: 'warning',
  // refuses to go on outside a temporary directory; imports run in order, and this is the first
  banner: { js: `import '../scripts/test-guard.mjs';` },
});

// whatever this shell inherited (a session's has had the running server's own settings) is replaced
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tw-test-'));
const env = { ...process.env, DATA_DIR: path.join(root, 'data'), HOME: path.join(root, 'home'), TMUX_TMPDIR: path.join(root, 'tmux'), TMUX_SOCKET_NAME: path.basename(root) };
for (const name of ['TMUX', 'TMUX_PANE', 'NODE_ENV', 'PORT', 'HOST', 'WEB_DIR', 'ADMIN_USER', 'ADMIN_PASSWORD', 'COOKIE_SECURE', 'TRUST_PROXY', 'HOST_USER', 'SSH_HOST', 'SSH_PORT', 'HOST_NAME', 'CODEX_ARGS', 'AGY_ARGS']) delete env[name];
for (const d of [env.HOME, env.TMUX_TMPDIR]) fs.mkdirSync(d);

// Each file is run by itself, not by `node --test`: that one gets the results in a binary form and, on a busy machine,
// sometimes cannot read them ("Unable to deserialize cloned data"), which fails a file whose tests all passed.
const only = process.argv.slice(2);
const files = fs.readdirSync(out).filter((f) => !only.length || only.some((o) => f.includes(path.basename(o).replace(/\.test\.ts$/, ''))));
/** these start the server itself, which would go on running */
const serves = new Set(['tw-cli.test.mjs']);
const total = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
const run = (f) =>
  new Promise((done) => {
    const p = spawn(process.execPath, [...(serves.has(f) ? ['--test-force-exit'] : []), '--test-reporter=tap', path.join(out, f)], { stdio: ['ignore', 'pipe', 'pipe'], env });
    let said = '';
    let err = '';
    p.stdout.setEncoding('utf8').on('data', (d) => (said += d));
    p.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    p.on('close', (code, signal) => {
      // the last of each: a test may print such a line itself
      const n = Object.fromEntries(Object.keys(total).map((k) => [k, Number([...said.matchAll(new RegExp(`^# ${k} (\\d+)$`, 'gm'))].at(-1)?.[1] ?? 0)]));
      for (const k in total) total[k] += n[k];
      console.log(`# ${f}\n${said.replace(/^(TAP version 13|1\.\.\d+|# (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) [\d.]+)\n/gm, '')}${err}`);
      // it broke off, or something failed outside its tests
      if ((code !== 0 && !n.fail && !n.cancelled) || !n.tests) {
        console.log(`not ok - ${f} 没有正常跑完（${signal ?? `退出码 ${code}`}）`);
        total.fail++;
      }
      done();
    });
  });
const began = Date.now();
try {
  const queue = [...files];
  await Promise.all(Array.from({ length: Math.max(1, os.availableParallelism() - 1) }, async () => {
    for (let f; (f = queue.shift()); ) await run(f);
  }));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
for (const k in total) console.log(`# ${k} ${total[k]}`);
console.log(`# duration_ms ${Date.now() - began}`);
process.exit(files.length && !total.fail && !total.cancelled ? 0 : 1);
