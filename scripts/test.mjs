// Bundles test/*.test.ts with esbuild and runs them with node's built-in test runner.
import * as esbuild from 'esbuild';
import { spawnSync } from 'node:child_process';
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
let status = 1;
try {
  status = spawnSync(process.execPath, ['--test', ...fs.readdirSync(out).map((f) => path.join(out, f))], { stdio: 'inherit', env }).status ?? 1;
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
process.exit(status);
