import './helpers.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { config } from '../src/server/config.js';
import { db, q } from '../src/server/db.js';
import { watchExits } from '../src/server/exits.js';
import { Host } from '../src/server/host.js';
import { holdUp, send, waitingFor } from '../src/server/mail.js';
import { notices, type Notice } from '../src/server/notify.js';
import { agentDismiss, agentHeld, agentRecall, agentRestart, agentTeam } from '../src/server/project-cli.js';
import { addProjectMember, createProject } from '../src/server/projects.js';
import { createSession, getLive, LiveSession, lookAt, pollAgents, setLiveForTest } from '../src/server/sessions.js';

const skip = spawnSync('tmux', ['-V']).status !== 0;
const tmux = (...args: string[]) => spawnSync('tmux', ['-L', config.tmuxSocket, ...args], { encoding: 'utf8' }).stdout.trim();
after(() => void tmux('kill-server'));
const HOME = process.env.HOME!;
const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean) {
  for (const end = Date.now() + 15_000; Date.now() < end; await nap(50)) if (ok()) return;
  assert.fail(`没有等到${what}`);
}

fs.mkdirSync(path.join(HOME, 'bin'), { recursive: true });
fs.writeFileSync(path.join(HOME, '.bash_profile'), `export PATH="${HOME}/bin:$PATH"\n[ -e "$HOME/slow" ] && /bin/sleep 3\n`);
// draws its box and stays, what is typed isn't echoed (as with the real ones); "/exit" ends it as a person would
fs.writeFileSync(path.join(HOME, 'bin/claude'), `#!/bin/bash\nstty -echo\nprintf '%s\\n' '────────────────────' '❯ ' '────────────────────' '  esc to cancel'\nwhile :; do [ -e "$HOME/deaf" ] && { /bin/sleep 0.05; continue; }; read -r -t 0.1 l; [[ $l == *"/exit"* ]] && exit 0; done\n`, { mode: 0o755 });
const hostId = Number(db.prepare("insert into hosts (name, kind, address, ssh_user, created_at) values ('机器', 'local', 'localhost', '', 1)").run().lastInsertRowid);
const user = q.userById.get(Number(db.prepare("insert into users (username, password_hash, created_at) values ('ex', 'x', 1)").run().lastInsertRowid))!;
const seen: Notice[] = [];
notices.on('notice', (n: Notice) => void seen.push(n));
const alarms = () => seen.filter((n) => /退出/.test(n.title));

const start = async (name: string) => (await createSession(user, { agent: 'claude', name, hostId, cwd: HOME, args: '', groupId: null, share: 'none' })).id;
const child = (id: number) => Number(spawnSync('pgrep', ['-P', tmux('display-message', '-p', '-t', `=tw-${id}:`, '#{pane_pid}')], { encoding: 'utf8' }).stdout.trim().split('\n')[0]);
const running = (id: number) => until(`${id} 在运行`, () => child(id) > 0 && !!getLive(id)?.screen?.claudeReady());
const kill9 = (...ids: number[]) => ids.map(child).forEach((p) => process.kill(p, 'SIGKILL'));
const twoLooks = async () => (await pollAgents(), await nap(2100), await pollAgents());
const screenOf = (id: number) => tmux('capture-pane', '-p', '-t', `=tw-${id}:`);

test('members that end are told to their lead once, together; typed into no more; back only when someone says so', { skip }, async () => {
  watchExits();
  const [boss, a, b, own] = await Promise.all(['头儿', '甲', '乙', '散户'].map(start));
  await Promise.all([boss, a, b, own].map(running));
  const proj = await createProject(user, { name: '退出', hostId, cwd: HOME, members: [{ sessionId: boss, roleKey: 'pm', roleTitle: '负责人', agent: 'claude', useWorktree: false }] } as any);
  for (const [id, title] of [[a, '开发甲'], [b, '开发乙']] as const) await addProjectMember(user, proj.id, { sessionId: id, roleKey: 'dev', roleTitle: title });
  for (const id of [boss, a, b]) for (const m of q.mailQueued.all(id)) q.cancelMail.run(m.uid, id);
  const row = (id: number) => q.sessionById.get(id)!;
  const toBoss = () => (db.prepare("select text from agent_mail where to_id = ? and text like '%退出了%'").all(boss) as { text: string }[]).map((x) => x.text);
  const members = q.projectMembers.all(proj.id);
  db.prepare("insert into project_tasks (project_id, title, status, assignee_member_id, created_at, updated_at) values (?, '改结算页', 'doing', ?, 1, 1)").run(proj.id, members.find((m) => m.session_id === a)!.id);
  await pollAgents();
  await nap(300);
  assert.equal(getLive(a)!.status, 'busy');

  // killed: what it drew last stays, "esc to cancel" and all
  kill9(a, b);
  await until('只剩命令行', () => !child(a) && !child(b));
  const before = screenOf(a);
  // nothing gets in, not even before it is certain that it ended
  await assert.rejects(getLive(a)!.mustRun(), (e: any) => e.status === 409 && e.code === 'gone');
  const old = send({ ownerId: user.id, row: null, label: '脚本' }, '甲', '很久以前的话');
  db.prepare('update agent_mail set created_at = created_at - 3600000 where uid = ?').run(old.uid);
  await pollAgents();
  assert.deepEqual(toBoss(), [], '只看到一次，还不算');
  await nap(2100);
  await pollAgents();
  assert.deepEqual([getLive(a)!.status, getLive(b)!.status], ['dead', 'dead']);
  assert.equal(toBoss().length, 1, '合成一条');
  const [text] = toBoss();
  for (const re of [/2 名成员/, /开发甲（甲）：约 \d\d:\d\d 退出；手上的任务 #\d+ 改结算页；压着 1 条消息/, /开发乙（乙）：.*手上没有任务；没有压着/, /内存剩 [\d.]+ GB，共 [\d.]+ GB/, /tw restart "<成员名>"/, /tw dismiss/, /tw task update/]) assert.match(text, re);
  assert.match(await holdUp(getLive(a)!, q.mailByUid.get(old.uid)!), /已退出/);
  await assert.rejects(getLive(a)!.submitText('rm -rf x', false, (op) => op()), /已退出/);
  assert.equal(screenOf(a), before, '命令行里什么都没打进去');
  assert.match((await agentTeam(row(boss))).text, /开发甲\t.*已退出[^]*已退出的成员收不到消息：开发甲、开发乙[^]*tw restart/);
  assert.deepEqual(alarms(), [], '不打扰用户');

  // said once, also after a restart of the service
  await twoLooks();
  await until('记下说过了', () => tmux('display-message', '-p', '-t', `=tw-${a}:`, '#{@tw_told}') === '1');
  getLive(a)!.stop();
  const again = new LiveSession(row(a));
  setLiveForTest(again);
  await again.start(true);
  await until('重启服务后认得出', () => again.status === 'dead');
  await pollAgents();
  assert.equal(toBoss().length, 1);

  // started again: on with the conversation, what is old waits for a decision, what is new goes
  db.prepare('update project_members set can_staff = 1 where session_id = ?').run(boss);
  await assert.rejects(agentRestart(row(a), '开发乙'), /没有允许/);
  assert.match((await agentRestart(row(boss), '开发甲')).text, /已重启「开发甲」[^]*1 条重启前压下的旧消息[^]*很久以前的话/);
  await running(a);
  await assert.rejects(agentRestart(row(boss), '开发甲'), /没有退出/);
  await until('状态恢复', () => getLive(a)!.status === 'busy');
  assert.match((await waitingFor(a))[0].why, /旧消息/);
  assert.match(agentHeld(row(boss), '开发甲', 'send').text, /1 条/);
  await until('旧消息送到', () => q.mailByUid.get(old.uid)!.status === 'sent');

  // restarted by us in its place, with a look in the middle: nothing is said
  const n = toBoss().length;
  const going = getLive(a)!.restartAgent(true);
  await Promise.all([going, twoLooks()]);
  await twoLooks();
  assert.equal(toBoss().length, n);
  assert.equal(getLive(a)!.agentGone, false);

  // the lead itself, and one outside any project: the person hears of it
  kill9(boss, own);
  await until('都没了', () => !child(boss) && !child(own));
  await twoLooks();
  assert.deepEqual(alarms().map((x) => x.title).sort(), ['Claude 已退出', '项目「退出」有 1 名成员退出了'].sort());
  assert.match(alarms().find((x) => x.projectId)!.text, /负责人（主联系人）/);
});

test('a member that was killed can be let go at once, whatever its screen still says; one at work cannot', { skip }, async () => {
  const [boss, a, b, c] = await Promise.all(['头儿2', '丙', '丁', '戊'].map(start));
  await Promise.all([boss, a, b, c].map(running));
  const proj = await createProject(user, { name: '裁员', hostId, cwd: HOME, members: [{ sessionId: boss, roleKey: 'pm', roleTitle: '负责人', agent: 'claude', useWorktree: false }] } as any);
  for (const [id, title] of [[a, '丙'], [b, '丁'], [c, '戊']] as const) await addProjectMember(user, proj.id, { sessionId: id, roleKey: 'dev', roleTitle: title });
  const me = q.projectMembers.all(proj.id).find((m) => m.session_id === boss)!;
  // as if the lead had hired them, and the project made their sessions
  db.prepare('update project_members set by_pm = 1, hired_by = ? where project_id = ? and id <> ?').run(me.id, proj.id, me.id);
  db.prepare('update project_members set can_staff = 1 where id = ?').run(me.id);
  for (const n of ['丙', '丁', '戊']) q.insertProjectEvent.run({ project_id: proj.id, kind: 'system', title: '项目创建', content: '', from_name: '', targets: JSON.stringify([n]), created_at: 1 });
  const lead = q.sessionById.get(boss)!;
  await until('都在忙', () => [a, b, c].every((id) => getLive(id)!.status === 'busy'));
  // looked at while the shell it leaves behind is still starting: its profile runs programs of its own
  fs.writeFileSync(path.join(HOME, 'slow'), '');
  const was = [a, b].map(child);
  kill9(a, b);
  await until('新的命令行在启动', () => [a, b].every((id, i) => child(id) > 0 && child(id) !== was[i] && /sleep/.test(spawnSync('ps', ['-o', 'args=', '-p', String(child(id))], { encoding: 'utf8' }).stdout)));
  fs.rmSync(path.join(HOME, 'slow'));
  await assert.rejects(getLive(a)!.mustRun(), /已退出/);
  assert.match(screenOf(a), /esc to cancel/);
  assert.equal(getLive(a)!.status, 'busy', '定期检查还没轮到');
  const [x, y] = await Promise.all([agentDismiss(lead, '丙', true), agentDismiss(lead, '丁')]);
  assert.match(x.text, /已删除会话「丙」/);
  assert.match(y.text, /移出团队/);
  assert.equal(q.sessionById.get(a), undefined);
  await assert.rejects(agentDismiss(lead, '戊', true), /运行中，等它空闲/);
  // called back and started again without waiting for anything
  assert.match((await agentRecall(lead, '丁')).text, /已归队/);
  assert.match((await agentRestart(lead, '丁')).text, /已重启/);
  await running(b);
});

test('what was typed and not read before it was killed is not run by the shell that comes next', { skip }, async () => {
  const id = await start('没读完');
  await running(id);
  fs.writeFileSync(path.join(HOME, 'deaf'), '');
  await nap(300);
  const ran = path.join(HOME, 'ran');
  await getLive(id)!.serializeInput(undefined, (_, typing) => getLive(id)!.submitText(`touch ${ran}\ntouch ${ran}`, false, typing));
  kill9(id);
  await until('命令行', () => !child(id) && /\$ *$/.test(screenOf(id)));
  await nap(500);
  assert.equal(fs.existsSync(ran), false, '被命令行执行了');
  fs.rmSync(path.join(HOME, 'deaf'));
  // and nothing goes in from here on, by any way
  for (const f of [() => getLive(id)!.typeIn(`touch ${ran}`, ['Enter']), () => getLive(id)!.typeIn(null, ['Enter'])]) await assert.rejects(f(), (e: any) => e.status === 409 && e.code === 'gone');
  await nap(300);
  assert.equal(fs.existsSync(ran), false);
  // the shell itself is as it should be
  tmux('send-keys', '-t', `=tw-${id}:`, `echo ok > ${ran}`, 'Enter');
  await until('命令行能用', () => fs.existsSync(ran));
  await twoLooks(); // (said here, not in the next test)
});

test('ended by the person in the usual way: the state says so, nobody is told', { skip }, async () => {
  const id = await start('自己退');
  await running(id);
  const n = alarms().length;
  tmux('send-keys', '-t', `=tw-${id}:`, '/exit', 'Enter');
  await until('退出', () => !child(id));
  await twoLooks();
  assert.equal(getLive(id)!.status, 'dead');
  assert.equal(alarms().length, n);
  // started again by hand in that shell
  tmux('send-keys', '-t', `=tw-${id}:`, 'claude', 'Enter');
  await until('又在运行', () => child(id) > 0);
  await pollAgents();
  assert.equal(getLive(id)!.agentGone, false);
});

test('what a shell runs while it starts, or as it ends the agent, is not the agent', { skip }, async () => {
  const bin = path.join(HOME, 'pretend');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'tmux'), '#!/bin/sh\necho "P 100 11 tw x x tw-1"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\ncat "$HOME/pretend/list"\n', { mode: 0o755 });
  const local = new Host({ id: 97, name: 'l', kind: 'local', address: '', port: 0, ssh_user: '', owner_id: null, created_at: 0 });
  const lc = 'bash -lc export LANG=x; claude; tmux set-option -t "$TMUX_PANE" @tw_exit $?; exec bash -l';
  const cases: [string, string, string[]][] = [
    ['run', lc, ['101 100 100 claude --resume x']],
    ['between', lc, ['101 100 100 [claude] <defunct>']],
    ['between', lc, []],
    ['between', lc, [`101 100 100 ${lc}`]],
    ['left', lc, ['101 100 100 tmux set-option -t %1 @tw_exit 137']],
    ['left', 'bash -l', []],
    ['left', 'bash -l', ['101 100 100 bash -l', '102 100 100 /usr/bin/id -u']],
    ['run', 'bash -l', ['101 100 101 claude']],
    ['run', '-bash', ['101 100 101 vim notes']],
    ['run', '-bash', ['101 100 100 node /x/codex']],
    ['run', 'bash /x/start.sh', ['101 100 100 python work.py']],
    ['run', 'claude --resume x', []],
  ];
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  try {
    for (const [want, pane, kids] of cases) {
      fs.writeFileSync(path.join(bin, 'list'), [...kids, `100 1 100 ${pane}`, ''].join('\n')); // (a child can be listed first)
      const l = (await lookAt(local, ['tw']))!.get('tw\ttw-1')!;
      assert.equal(l.between ? 'between' : l.left ? 'left' : 'run', want, `${pane} ← ${kids}`);
    }
  } finally {
    process.env.PATH = PATH;
  }
});

test('an answer that is cut short, late or missing says nothing', { skip }, async () => {
  const host = (out: () => Promise<string>) => Object.assign(new Host({ id: 99, name: 'x', kind: 'ssh', address: 'x', port: 22, ssh_user: '', owner_id: null, created_at: 0 }), { shText: out });
  const line = 'left\ttw\t\t\ttw-1';
  assert.equal((await lookAt(host(async () => `${line}\nmem\t100 5\nok\n`), ['tw']))!.get('tw\ttw-1')!.left, true);
  assert.equal(await lookAt(host(async () => `${line}\n`), ['tw']), null);
  assert.equal(await lookAt(host(async () => ''), ['tw']), null);
  assert.equal(await lookAt(host(() => Promise.reject(new Error('timeout'))), ['tw']), null);
  // the list of processes breaks off (ps was killed): not even the pane's own shell counts
  const bin = path.join(HOME, 'cut');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\n/bin/ps "$@" | head -n 5\nexit 137\n', { mode: 0o755 });
  const local = new Host({ id: 98, name: 'l', kind: 'local', address: '', port: 0, ssh_user: '', owner_id: null, created_at: 0 });
  const PATH = process.env.PATH;
  assert.ok(await lookAt(local, [config.tmuxSocket]));
  process.env.PATH = `${bin}:${PATH}`;
  try {
    assert.equal(await lookAt(local, [config.tmuxSocket]), null);
  } finally {
    process.env.PATH = PATH;
  }
});
