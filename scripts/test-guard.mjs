// The first import of every test bundle (scripts/test.mjs puts it there), so it runs before any module that
// opens the database, whatever a test file imports first. A test once wrote into the database of the running
// server: sessions started by it had inherited its DATA_DIR.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Where a path really leads, also if its end is not there yet. */
function real(p) {
  p = path.resolve(p);
  try {
    return fs.realpathSync(p);
  } catch {
    const up = path.dirname(p);
    return up === p ? p : path.join(real(up), path.basename(p));
  }
}

const temp = fs.realpathSync(os.tmpdir());
/** in the system's temporary directory, in one that scripts/test.mjs made */
const ours = (p) => {
  const rel = p ? path.relative(temp, real(p)) : '';
  return /^tw-test-[^/]+\/./.test(rel);
};
const refuse = (why) => {
  console.error(`拒绝运行测试：${why}。请用 npm test，它会新建临时目录。什么都没有写。`);
  process.exit(1);
};

for (const name of ['DATA_DIR', 'HOME', 'TMUX_TMPDIR']) if (!ours(process.env[name])) refuse(`${name} 不在测试的临时目录里（${process.env[name] || '没有设置'}）`);
if (!/^tw-test-/.test(process.env.TMUX_SOCKET_NAME || '')) refuse(`TMUX_SOCKET_NAME 不是测试专用的（${process.env.TMUX_SOCKET_NAME || '没有设置'}）`);
if (fs.existsSync(path.join(process.env.DATA_DIR, 'tmux-web.db'))) refuse(`${process.env.DATA_DIR} 里已经有数据库`);

// test files run side by side: each has its own
const own = fs.mkdtempSync(path.join(path.dirname(real(process.env.DATA_DIR)), 'file-'));
process.env.DATA_DIR = path.join(own, 'data');
process.env.HOME = path.join(own, 'home');
process.env.TMUX_SOCKET_NAME += `-${process.pid}`;
fs.mkdirSync(process.env.HOME);
