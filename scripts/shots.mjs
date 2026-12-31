// npm run shots [-- <commit>] [-- --only 名字]: see test/shots/run.ts
import * as esbuild from 'esbuild';
import { spawnSync } from 'node:child_process';
// not in .test-out: npm test runs whatever is there
const outfile = '.dev/shots.mjs';
await esbuild.build({ entryPoints: ['test/shots/run.ts'], outfile, bundle: true, platform: 'node', format: 'esm', target: 'node20', packages: 'external', logLevel: 'warning' });
process.exit(spawnSync(process.execPath, [outfile, ...process.argv.slice(2)], { stdio: 'inherit' }).status ?? 1);
