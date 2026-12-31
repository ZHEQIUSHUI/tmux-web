import { spawnSync } from 'node:child_process';

/** Imported before the server: a free port of its own on this machine only, never the one a real server uses. */
process.env.HOST = '127.0.0.1';
process.env.PORT = spawnSync(process.execPath, ['-e', "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"], { encoding: 'utf8' }).stdout.trim();
if (!Number(process.env.PORT)) throw new Error('没有拿到空闲端口');
// a new database wants a first account
Object.assign(process.env, { ADMIN_USER: 'admin', ADMIN_PASSWORD: 'only-in-this-test' });
