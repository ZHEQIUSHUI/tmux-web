import { heldFiles, holdFile, putUpload } from '../src/server/attach';
import { parseStats } from '../src/server/stats.js';
import './helpers.js';
import { test } from 'node:test';
import { parseProjects, VERSION } from '../src/web/project-store';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { db, freeName, q, type UserRow } from '../src/server/db.js';
import { holdUp, nextBatch, send as sendMail } from '../src/server/mail.js';
import { addProjectDoc, agentDoc, checkUpload, listProjectDocs, projectDocScope, removeProjectDoc, uploadName, uploadProjectDoc } from '../src/server/project-docs.js';
import { addProjectAlarm, agentAlarm, listProjectAlarms, nextTime, parseWhen, removeProjectAlarm, runAlarms, runConditions, updateProjectAlarm } from '../src/server/project-alarms.js';
import { TW_SCRIPT } from '../src/server/mail-cli.js';
import { notices, type Notice } from '../src/server/notify.js';
import {
  addProjectMember,
  setBoardParts,
  sessionOps,
  settleFolders,
  tellAlarms,
  tellFolders,
  tellTalk,
  tellTidying,
  formerMate,
  recallMember,
  broadcastProject,
  sayToMember,
  createProject,
  createTask,
  deleteProject,
  deleteProjectKv,
  deleteTask,
  formerOf,
  getProjectDetail,
  getProjectPresets,
  saveOwnRole,
  listProjects,
  projectFor,
  removeProjectMember,
  replaceProjectMember,
  setMemberSubagents,
  setProjectSessionOpsForTest,
  setProjectStatus,
  successor,
  teammate,
  updateProject,
  updateProjectMember,
  updateTask,
  upsertProjectKv,
} from '../src/server/projects.js';
import { FIRST, settleFolder } from '../src/server/project-folder.js';
import { dirName } from '../src/server/dir-name.js';
import { lookAtDir, lookAtNew } from '../src/server/project-dir.js';
import { docsSettled, renderBoardMd, renderProjectMd, renderVaultMd, syncProjectDocs } from '../src/server/project-md.js';
import {
  agentBoard,
  agentBroadcast,
  agentDismiss,
  agentRecall,
  recalledBy,
  agentHire,
  agentRole,
  agentInfo,
  agentReport,
  agentTasks,
  agentTeam,
} from '../src/server/project-cli.js';
import { argsWithSubagents } from '../src/server/project-roles.js';
import { removeRole } from '../src/server/roles.js';
import { Screen } from '../src/server/screen.js';
import { LiveSession, sessionView, setLiveForTest, updateSessionAutoContinue } from '../src/server/sessions.js';

let seq = 0;

function makeUser(role: 'admin' | 'member' = 'member', seeAll = 0): UserRow {
  const id = Number(
    db
      .prepare("insert into users (username, password_hash, role, see_all_sessions, created_at) values (?, 'x', ?, ?, ?)")
      .run(`projuser${++seq}`, role, seeAll, Date.now()).lastInsertRowid,
  );
  return q.userById.get(id)!;
}

const localHostId = Number(
  db.prepare("insert into hosts (name, kind, address, ssh_user, created_at) values ('proj-local', 'local', 'localhost', '', 1)").run().lastInsertRowid,
);

function installMockSessions() {
  const deleted: { id: number; removeWorktree?: boolean | 'clean' }[] = [];
  const restarted: number[] = [];
  setProjectSessionOpsForTest({
    lookAround: async () => ({ git: true, agents: ['claude', 'codex', 'agy'] }),
    resolveSessionCwd: async (_host, cwd) => cwd || '/tmp',
    createSession: async (owner, input) => {
      const name = freeName(owner.id, input.name || `${input.agent}-sess`);
      const id = Number(
        q.insertSession.run(name, owner.id, input.groupId, input.share, input.agent, null, input.cwd, input.args, input.hostId, Date.now()).lastInsertRowid,
      );
      return q.sessionById.get(id)!;
    },
    deleteSession: async (id, opts) => {
      deleted.push({ id, removeWorktree: opts?.removeWorktree });
      q.deleteSession.run(id);
    },
    restartSession: async (id, args) => {
      restarted.push(id);
      if (args !== undefined) db.prepare('update sessions set args = ? where id = ?').run(args, id);
    },
  });
  return { deleted, restarted };
}

function makeDirectSession(ownerId: number, name: string, agent: 'agy' | 'claude' | 'codex' | 'bash' = 'claude') {
  const id = Number(
    q.insertSession.run(freeName(ownerId, name), ownerId, null, 'none', agent, null, '/tmp', '', localHostId, Date.now()).lastInsertRowid,
  );
  return q.sessionById.get(id)!;
}

const SEP = '─'.repeat(40);
async function makeScreen(lines = [SEP, '❯ ', SEP]) {
  const s = new Screen(80, 24);
  s.write(Buffer.from(lines.join('\r\n')));
  await s.flush();
  return s;
}

/** What the server really answers has all that the page asks of what it remembers: else it would remember nothing. */
function keepable(user: UserRow, id: number) {
  const list = JSON.parse(JSON.stringify(listProjects(user)));
  const details = [JSON.parse(JSON.stringify(getProjectDetail(user, id)))];
  const kept = parseProjects(JSON.stringify({ v: VERSION, at: Date.now(), list, details }));
  assert.deepEqual([kept.list.length, kept.details.length], [list.length, 1]);
}

test('presets & templates include 10 roles (including info and release) and the team templates', () => {
  const { roles, templates } = getProjectPresets();
  assert.equal(roles.length, 10);
  const byKey = new Map(roles.map((r) => [r.key, r]));
  for (const k of ['pm', 'architect', 'dev', 'qa', 'ui', 'ops', 'research', 'info', 'release', 'custom'] as const) {
    assert.ok(byKey.has(k), `missing role ${k}`);
  }
  assert.equal(byKey.get('dev')!.defaultWorktree, true);
  assert.equal(byKey.get('ui')!.defaultWorktree, true);
  assert.equal(byKey.get('pm')!.defaultWorktree, false);
  assert.equal(byKey.get('info')!.title, '信息管理员');
  assert.equal(byKey.get('info')!.badge, '信息库');
  assert.equal(byKey.get('info')!.defaultWorktree, false);
  assert.match(byKey.get('info')!.duty, /tw info/);

  assert.deepEqual(
    templates.map((t) => t.id),
    ['auto', 'infer-backend', 'model-port', 'multi-app', 'vision-lab', 'parity', 'article', 'lean3', 'fullstack5', 'ml-lab', 'custom'],
  );
  for (const t of templates.filter((x) => x.id !== 'custom')) {
    assert.equal(t.members.filter((m) => m.roleKey === 'pm').length, 1, `${t.id}: one lead`);
    assert.equal(new Set(t.members.map((m) => m.roleTitle)).size, t.members.length, `${t.id}: titles differ`);
    for (const m of t.members) assert.ok(m.duty.length > 20 && m.duty.length <= 2000 && m.roleTitle.length <= 40, `${t.id}/${m.roleTitle}`);
  }
  assert.ok(!templates.find((t) => t.id === 'article')!.members.some((m) => m.useWorktree), 'works outside a git repository');
  assert.equal(templates.find((t) => t.id === 'lean3')!.members.length, 3);
  assert.ok(templates.find((t) => t.id === 'fullstack5')!.members.some((m) => m.roleKey === 'info'));
  assert.ok(templates.find((t) => t.id === 'ml-lab')!.members.some((m) => m.roleKey === 'info'));
  assert.equal(templates.find((t) => t.id === 'custom')!.members.length, 0);
});

test('project lifecycle: create, list, detail, access control, update, member bind/remove, delete', async () => {
  const { deleted } = installMockSessions();
  const alice = makeUser();
  const bob = makeUser();
  const superAdmin = makeUser('admin', 1);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-proj-life-'));

  try {
    const detail = await createProject(alice, {
      name: '核心重构',
      goal: '完成团队协作引擎研发',
      hostId: localHostId,
      cwd: workDir,
      baseBranch: 'main',
      members: [
        { roleKey: 'pm', roleTitle: 'PM', agent: 'agy', useWorktree: false },
        { roleKey: 'dev', roleTitle: '后端开发', agent: 'claude', useWorktree: true, worktreeBranch: 'feat/backend' },
        { roleKey: 'qa', roleTitle: '测试', agent: 'codex', useWorktree: false },
      ],
    });

    assert.equal(detail.name, '核心重构');
    assert.equal(detail.members.length, 3);
    assert.ok(detail.folderId);
    assert.deepEqual(detail.kv, []);
    assert.ok(detail.timeline.some((e) => e.source === 'event' && e.kind === 'system'));
    // Onboarding mails were queued for each member
    for (const m of detail.members) {
      assert.ok(m.sessionId);
      const queued = q.mailQueued.all(m.sessionId!);
      assert.ok(queued.length >= 1, `expected onboarding mail for ${m.roleTitle}`);
      assert.match(queued[0].text, /tw info list/);
    }

    // Ownership & access control
    assert.equal(listProjects(alice).some((p) => p.id === detail.id), true);
    assert.equal(listProjects(bob).some((p) => p.id === detail.id), false);
    assert.equal(listProjects(superAdmin).some((p) => p.id === detail.id), true);
    assert.throws(() => projectFor(bob, detail.id), /无权/);
    assert.throws(() => projectFor(alice, 999999), /不存在/);
    assert.equal(projectFor(superAdmin, detail.id).id, detail.id);

    // Update project
    const updated = updateProject(alice, detail.id, { name: '核心重构V2', goal: '目标升级' });
    assert.equal(updated.name, '核心重构V2');
    assert.equal(updated.goal, '目标升级');

    // Add member by binding an existing session
    const existing = makeDirectSession(alice.id, 'info-keeper', 'agy');
    const bashSess = makeDirectSession(alice.id, 'plain-sh', 'bash');
    await assert.rejects(() => addProjectMember(alice, detail.id, { sessionId: bashSess.id, roleKey: 'info' }), /普通终端/);
    const withInfo = await addProjectMember(alice, detail.id, { sessionId: existing.id, roleKey: 'info', roleTitle: '信息管家' });
    assert.equal(withInfo.members.length, 4);
    const infoMem = withInfo.members.find((m) => m.sessionId === existing.id)!;
    assert.equal(infoMem.roleKey, 'info');
    assert.equal(infoMem.roleTitle, '信息管家');
    await assert.rejects(() => addProjectMember(alice, detail.id, { sessionId: existing.id, roleKey: 'info' }), /已在当前项目/);

    // Update & remove member
    const renamed = updateProjectMember(alice, detail.id, infoMem.id, { roleTitle: '信息管理员' });
    assert.equal(renamed.members.find((m) => m.id === infoMem.id)!.roleTitle, '信息管理员');
    const afterRemove = await removeProjectMember(alice, detail.id, infoMem.id, false);
    assert.equal(afterRemove.members.length, 3);
    assert.ok(q.sessionById.get(existing.id), 'session kept when deleteSession=false');

    // Delete project with deleteSessions=true
    const sessionIds = afterRemove.members.map((m) => m.sessionId!);
    const folderId = afterRemove.folderId!;
    await deleteProject(alice, detail.id, true);
    assert.equal(q.projectById.get(detail.id), undefined);
    assert.equal(q.folderById.get(folderId), undefined);
    for (const sid of sessionIds) {
      assert.ok(deleted.some((d) => d.id === sid));
      assert.notEqual(deleted.find((d) => d.id === sid)!.removeWorktree, true, 'never deletes uncommitted work');
    }
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('tasks CRUD, BOARD.md/PROJECT.md rendering, broadcast/meeting, and status pause/resume', async () => {
  installMockSessions();
  const user = makeUser();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-proj-ops-'));

  try {
    const detail = await createProject(user, {
      name: '支付模块',
      goal: '实现安全支付链路',
      hostId: localHostId,
      cwd: workDir,
      members: [
        { roleKey: 'pm', roleTitle: '项目经理', agent: 'agy', useWorktree: false },
        { roleKey: 'dev', roleTitle: '后端开发', agent: 'claude', useWorktree: true, worktreeBranch: 'feat/pay' },
        { roleKey: 'qa', roleTitle: '测试工程师', agent: 'codex', useWorktree: false },
      ],
    });
    const pm = detail.members.find((m) => m.roleKey === 'pm')!;
    const dev = detail.members.find((m) => m.roleKey === 'dev')!;

    // Task CRUD
    const t1 = createTask(user, detail.id, {
      title: '设计回调验签接口',
      description: '支持 HMAC-SHA256',
      priority: 'high',
      assigneeMemberId: dev.id,
    });
    assert.equal(t1.assigneeTitle, '后端开发');
    assert.equal(t1.branch, 'feat/pay');
    assert.equal(t1.status, 'todo');

    const t1Doing = updateTask(user, detail.id, t1.id, { status: 'doing' });
    assert.equal(t1Doing.status, 'doing');

    const projRow = q.projectById.get(detail.id)!;
    const memberRows = q.projectMembers.all(detail.id);
    const taskRows = q.projectTasks.all(detail.id);
    const boardMd = renderBoardMd(projRow, memberRows, taskRows);
    assert.match(boardMd, /项目看板：支付模块/);
    assert.match(boardMd, /进行中 \(1\)/);
    assert.match(boardMd, /设计回调验签接口/);
    assert.match(boardMd, /feat\/pay/);

    const projMd = renderProjectMd(projRow, memberRows);
    assert.match(projMd, /项目：支付模块/);
    assert.match(projMd, /实现安全支付链路/);

    // Broadcast & meeting
    const meeting = await broadcastProject(user, detail.id, {
      mode: 'meeting',
      title: '支付风控评审',
      text: '讨论幂等设计与对账策略',
    });
    assert.equal(meeting.ok, true);
    assert.equal(meeting.sent, 3);
    assert.equal(meeting.event.kind, 'meeting');
    assert.equal(meeting.event.title, '支付风控评审');

    // decisions passed on to the lead: no longer made, but those there are stay in the messages
    q.insertProjectEvent.run({ project_id: detail.id, kind: 'decision', title: '1v1 决策同步给主联系人', content: '回调超时改为 10 秒', from_name: '用户', targets: '[]', created_at: Date.now() });
    assert.ok(getProjectDetail(user, detail.id).timeline.some((e) => e.kind === 'decision' && e.text === '回调超时改为 10 秒'));
    keepable(user, detail.id);

    // Pause cancels queued inter-agent mail & sets status paused
    const devRow = q.sessionById.get(dev.sessionId!)!;
    const pmRow = q.sessionById.get(pm.sessionId!)!;
    const internalMail = sendMail({ ownerId: user.id, row: devRow, label: devRow.name }, pmRow.name, '正在联调');
    assert.equal(internalMail.status, 'queued');

    const paused = await setProjectStatus(user, detail.id, 'paused');
    assert.equal(paused.status, 'paused');
    assert.equal(q.mailByUid.get(internalMail.uid)!.status, 'cancelled');

    // Resume sets active and resets human_at
    const resumed = await setProjectStatus(user, detail.id, 'active');
    assert.equal(resumed.status, 'active');
    assert.ok(q.sessionById.get(dev.sessionId!)!.human_at > 0);

    // Delete task
    assert.deepEqual(deleteTask(user, detail.id, t1.id), { ok: true });
    assert.equal(getProjectDetail(user, detail.id).tasks.length, 0);
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('members of a project may write to each other without end, whatever limit was once set; a pause by the person holds them', async () => {
  installMockSessions();
  const user = makeUser();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-proj-cb-'));
  const seen: Notice[] = [];
  const onNotice = (n: Notice) => seen.push(n);
  notices.on('notice', onNotice);
  try {
    const detail = await createProject(user, {
      name: '不限',
      hostId: localHostId,
      cwd: workDir,
      members: [
        { roleKey: 'pm', roleTitle: 'PM', agent: 'agy', useWorktree: false },
        { roleKey: 'dev', roleTitle: 'DEV', agent: 'claude', useWorktree: false },
      ],
    });
    const [a, b] = detail.members.map((m) => q.sessionById.get(m.sessionId!)!);
    for (const s of [a, b]) for (const m of q.mailQueued.all(s.id)) q.cancelMail.run(m.uid, s.id);
    // from before: a limit, reached long ago, and a message that waits for that
    db.prepare('update projects set max_rounds = 4 where id = ?').run(detail.id);
    for (let i = 0; i < 40; i++) {
      const [from, to] = i % 2 ? [a, b] : [b, a];
      q.mailSent.run(Date.now() - 200_000 + i, sendMail({ ownerId: user.id, row: from, label: from.name }, to.name, `msg-${i}`).uid);
    }
    db.prepare("update agent_mail set created_at = created_at - 200000 where to_id in (?, ?)").run(a.id, b.id);
    const waits = sendMail({ ownerId: user.id, row: b, label: b.name }, a.name, 'one more');
    const live = { row: a, alive: true, status: 'busy' as const, typedAt: 0, screen: await makeScreen() };
    assert.equal(await holdUp(live, waits), '');
    assert.deepEqual(nextBatch(a.id, false).map((m) => m.uid), [waits.uid]);
    assert.deepEqual(seen.filter((n) => n.projectId === detail.id), [], '不再通知');
    updateProject(user, detail.id, { name: '改名' });
    assert.equal((db.prepare('select max_rounds n from projects where id = ?').get(detail.id) as { n: number }).n, 4, '旧字段原样留着');

    // stopped by hand they still are
    db.prepare("update projects set status = 'paused' where id = ?").run(detail.id);
    assert.match(await holdUp(live, waits), /已暂停/);
    assert.deepEqual(nextBatch(a.id, false), []);
  } finally {
    notices.off('notice', onNotice);
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('how to write to each other is in the instructions once, and those who were there before hear of it once', async () => {
  installMockSessions();
  const user = makeUser();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-proj-talk-'));
  try {
    const detail = await createProject(user, {
      name: '说一次',
      hostId: localHostId,
      cwd: workDir,
      members: [
        { roleKey: 'pm', roleTitle: '负责人', agent: 'claude', useWorktree: false },
        { roleKey: 'dev', roleTitle: '开发', agent: 'claude', useWorktree: false },
        { roleKey: 'qa', roleTitle: '测试', agent: 'claude', useWorktree: false },
      ],
    });
    const ids = detail.members.map((m) => m.sessionId!);
    const mails = (id: number) => (db.prepare("select text from agent_mail where to_id = ? order by rowid").all(id) as { text: string }[]).map((m) => m.text);
    const news = (id: number) => mails(id).filter((t) => t.startsWith('项目成员之间互发消息不再有条数上限'));
    for (const id of ids) {
      const text = mails(id)[0];
      assert.equal(text.split('给队友发消息').length, 2);
      assert.equal(text.split('消耗对方的额度').length, 2, '只说一处');
      assert.doesNotMatch(text, /熔断/);
    }
    tellTalk();
    assert.deepEqual(ids.map((id) => news(id).length), [0, 0, 0], '新成员的说明里已经有');

    // from before: told of everything else, or from when that wasn't noted
    const old = (text: string) => text.split('\n').filter((l) => !l.includes('给队友发消息')).join('\n');
    for (const id of ids) {
      db.prepare("update agent_mail set text = ?, status = 'sent' where to_id = ?").run(old(mails(id)[0]), id);
      const m = db.prepare('select id, told from project_members where session_id = ?').get(id) as { id: number; told: string };
      const { talk, 'talk#v': v, ...told } = JSON.parse(m.told);
      assert.ok(talk && v);
      db.prepare('update project_members set told = ?, created_at = 1 where id = ?').run(id === ids[2] ? '' : JSON.stringify(told), m.id);
    }
    db.prepare('update sessions set agent_mail = 0 where id = ?').run(ids[1]);
    db.prepare("update projects set status = 'paused' where id = ?").run(detail.id);
    tellTalk();
    assert.deepEqual(ids.map((id) => news(id).length), [0, 0, 0], '暂停的项目先不打扰');
    db.prepare("update projects set status = 'active' where id = ?").run(detail.id);
    tellTalk();
    tellTalk();
    assert.deepEqual(ids.map((id) => news(id).length), [1, 0, 1]);
    db.prepare('update sessions set agent_mail = 1 where id = ?').run(ids[1]);
    tellTalk();
    tellTalk();
    assert.deepEqual(ids.map((id) => news(id).length), [1, 1, 1], '能收消息了再告诉它');
    assert.match(news(ids[0])[0], /不需要回复就写明「不用回」[^]*知道就行，不用回复。$/);

    // left and called back: it has heard
    db.prepare("update agent_mail set status = 'sent' where to_id = ?").run(ids[1]);
    const dev = detail.members[1];
    await removeProjectMember(user, detail.id, dev.id);
    await addProjectMember(user, detail.id, { sessionId: ids[1], roleKey: 'dev', roleTitle: '开发' } as any);
    db.prepare('update project_members set created_at = 1 where session_id = ?').run(ids[1]);
    tellTalk();
    assert.equal(news(ids[1]).length, 1);
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('agent CLI handlers: team, broadcast permissions, report notice, tasks, and KV info vault + VAULT.md security', async () => {
  installMockSessions();
  const user = makeUser();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-proj-cli-'));
  // Initialize a real git repo in workDir to test .git/info/exclude protection
  const gitInit = spawnSync('git', ['init', '-q', workDir]);
  assert.equal(gitInit.status, 0);

  const seenNotices: Notice[] = [];
  const onNotice = (n: Notice) => seenNotices.push(n);
  notices.on('notice', onNotice);

  try {
    const detail = await createProject(user, {
      name: 'AI实验平台',
      goal: '搭建模型评测与训练看板',
      hostId: localHostId,
      cwd: workDir,
      members: [
        { roleKey: 'pm', roleTitle: '项目经理', agent: 'agy', useWorktree: false },
        { roleKey: 'architect', roleTitle: '架构师', agent: 'claude', useWorktree: false },
        { roleKey: 'dev', roleTitle: '后端开发', agent: 'claude', useWorktree: false },
        { roleKey: 'info', roleTitle: '信息管理员', agent: 'agy', useWorktree: false },
      ],
    });
    const pmSess = q.sessionById.get(detail.members.find((m) => m.roleKey === 'pm')!.sessionId!)!;
    const archSess = q.sessionById.get(detail.members.find((m) => m.roleKey === 'architect')!.sessionId!)!;
    const devSess = q.sessionById.get(detail.members.find((m) => m.roleKey === 'dev')!.sessionId!)!;
    const infoSess = q.sessionById.get(detail.members.find((m) => m.roleKey === 'info')!.sessionId!)!;

    // 1. agentTeam
    const team = await agentTeam(pmSess);
    assert.equal(team.members.length, 4);
    assert.match(team.text, /项目经理（主联系人）（你自己）/);
    assert.match(team.text, /信息管理员/);
    // what waits for someone for minutes is told with the reason; what has only just come isn't
    assert.doesNotMatch(team.text, /压着的消息/);
    const stuck = sendMail({ ownerId: user.id, row: pmSess, label: pmSess.name }, devSess.name, '先看这个');
    assert.doesNotMatch((await agentTeam(pmSess)).text, /压着的消息/);
    db.prepare('update agent_mail set created_at = created_at - 31 * 60000 where uid = ?').run(stuck.uid);
    assert.match((await agentTeam(pmSess)).text, /压着的消息：\n[^\n]*：\d+ 条消息没送达，最久 31 分钟。原因：会话没有连上/);
    q.cancelMail.run(stuck.uid, devSess.id);

    // 2. agentBroadcast role permissions
    assert.throws(() => agentBroadcast(devSess, '大家看下'), /没有全员广播的权限/);
    const bcPm = agentBroadcast(pmSess, '今晚 8 点对齐接口');
    assert.equal(bcPm.sent, 3);
    const bcArch = agentBroadcast(archSess, '统一使用 zod 校验入参');
    assert.equal(bcArch.sent, 3);

    // 3. agentReport emits report notice with projectId
    const rep = agentReport(pmSess, '第一阶段接口联调完成，准备进入压测', '阶段里程碑');
    assert.equal(rep.ok, true);
    assert.ok(rep.notice);
    assert.equal(rep.notice!.kind, 'report');
    assert.equal(rep.notice!.projectId, detail.id);
    assert.ok(seenNotices.some((n) => n.kind === 'report' && n.projectId === detail.id && n.title === '阶段里程碑'));

    // 4. agentTasks (add/list/update/done)
    const added = agentTasks(pmSess, 'add', { title: '实现向量检索', to: '后端开发', priority: 'high', desc: 'QPS > 500' });
    assert.ok(added.task);
    assert.equal(added.task!.assigneeTitle, '后端开发');
    assert.equal(added.task!.priority, 'high');
    const listed = agentTasks(devSess, 'list', {});
    assert.equal(listed.tasks!.length, 1);
    assert.match(listed.text, /实现向量检索/);
    const upd = agentTasks(devSess, 'update', { id: added.task!.id, status: 'review' });
    assert.equal(upd.task!.status, 'review');
    const done = agentTasks(pmSess, 'done', { id: added.task!.id });
    assert.equal(done.task!.status, 'done');

    // 5. Project KV Vault (web API + agentInfo CLI)
    const kvWeb = upsertProjectKv(user, detail.id, {
      key: 'GPU_HOST_IP',
      value: '10.0.8.42',
      category: '服务器',
      note: 'A100 训练机',
      sensitive: false,
    });
    assert.equal(kvWeb.key, 'GPU_HOST_IP');
    assert.equal(kvWeb.value, '10.0.8.42');

    const setSecret = agentInfo(infoSess, 'set', {
      key: 'OPENAI_API_KEY',
      value: 'sk-test-secret-9876543210',
      category: '密钥',
      note: '评测专用 Key',
      secret: '1',
    });
    assert.equal(setSecret.item!.sensitive, true);

    // Case-insensitive upsert updates existing entry rather than duplicating
    agentInfo(infoSess, 'set', { key: 'openai_api_key', value: 'sk-updated-1234567890' });
    const infoList = agentInfo(devSess, 'list', {});
    assert.equal(infoList.items!.length, 2);
    assert.match(infoList.text, /10\.0\.8\.42/);
    assert.doesNotMatch(infoList.text, /sk-updated-1234567890/, 'sensitive value must be masked in list');
    assert.match(infoList.text, /sk\*\*\*90/);

    // `tw info get` returns full exact value
    const infoGet = agentInfo(devSess, 'get', { key: 'OPENAI_API_KEY' });
    assert.equal(infoGet.item!.value, 'sk-updated-1234567890');
    assert.match(infoGet.text, /sk-updated-1234567890/);

    // renderVaultMd & syncProjectDocs write files, chmod 600 VAULT.md, and exclude .tw-project/ in .git/info/exclude
    const vaultMd = renderVaultMd(q.projectById.get(detail.id)!, q.projectKv.all(detail.id));
    assert.match(vaultMd, /GPU_HOST_IP/);
    assert.match(vaultMd, /sk-updated-1234567890/);

    await syncProjectDocs(detail.id);
    const projDir = path.join(workDir, '.tw-project');
    assert.ok(fs.existsSync(path.join(projDir, 'PROJECT.md')));
    assert.ok(fs.existsSync(path.join(projDir, 'BOARD.md')));
    const vaultFile = path.join(projDir, 'VAULT.md');
    assert.ok(fs.existsSync(vaultFile));
    assert.equal(fs.statSync(vaultFile).mode & 0o777, 0o600, 'VAULT.md must be chmod 600');
    assert.match(fs.readFileSync(vaultFile, 'utf8'), /sk-updated-1234567890/);

    const excludeFile = path.join(workDir, '.git', 'info', 'exclude');
    assert.ok(fs.existsSync(excludeFile));
    assert.match(fs.readFileSync(excludeFile, 'utf8'), /^\.tw-project\/$/m);

    // Git status must not show .tw-project as untracked
    const gitStatus = spawnSync('git', ['-C', workDir, 'status', '--porcelain'], { encoding: 'utf8' });
    assert.equal(gitStatus.stdout.trim(), '');

    // Delete via agentInfo & web deleteProjectKv
    const delRes = agentInfo(infoSess, 'del', { key: 'OPENAI_API_KEY' });
    assert.equal(delRes.ok, true);
    assert.throws(() => agentInfo(devSess, 'get', { key: 'OPENAI_API_KEY' }), /没有/);

    keepable(user, detail.id);
    const remaining = getProjectDetail(user, detail.id).kv;
    assert.equal(remaining.length, 1);
    assert.deepEqual(deleteProjectKv(user, detail.id, remaining[0].id), { ok: true });
    assert.equal(getProjectDetail(user, detail.id).kv.length, 0);
  } finally {
    notices.off('notice', onNotice);
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('TW_SCRIPT passes bash -n and documents team/broadcast/report/task/info commands', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-cli-proj-'));
  const f = path.join(dir, 'tw');
  try {
    fs.writeFileSync(f, TW_SCRIPT);
    const check = spawnSync('bash', ['-n', f], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    const help = spawnSync('bash', [f, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0);
    for (const kw of ['tw team', 'tw broadcast', 'tw report', 'tw hire', 'tw dismiss', 'tw role', 'tw board', 'tw task', 'tw info', 'tw doc']) {
      assert.ok(help.stdout.includes(kw), `help missing ${kw}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BOARD.md ends up with the last of many quick changes', async () => {
  installMockSessions();
  const user = makeUser();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-proj-sync-'));
  try {
    const detail = await createProject(user, { name: '连续修改', goal: '', hostId: localHostId, cwd: workDir, members: [{ roleKey: 'pm', roleTitle: '项目经理', agent: 'agy' }] });
    const t = createTask(user, detail.id, { title: '第 0 版' });
    for (let i = 1; i <= 12; i++) {
      updateTask(user, detail.id, t.id, { title: `第 ${i} 版` });
      if (i % 4 === 0) await new Promise((r) => setTimeout(r, 5));
    }
    await syncProjectDocs(detail.id);
    const board = fs.readFileSync(path.join(workDir, '.tw-project', 'BOARD.md'), 'utf8');
    assert.match(board, /第 12 版/);
    assert.deepEqual(fs.readdirSync(path.join(workDir, '.tw-project')).filter((f) => f.endsWith('.tmp')), []);
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('subagents: by role unless said otherwise, enforced by start options, changed one member at a time', async () => {
  const off = '--disallowedTools Agent,Task,Workflow';
  assert.equal(argsWithSubagents('claude', '--model opus', false), `--model opus ${off}`);
  assert.equal(argsWithSubagents('claude', `--model opus ${off}`, false), `--model opus ${off}`);
  assert.equal(argsWithSubagents('claude', `${off} --model opus`, true), '--model opus');
  assert.equal(argsWithSubagents('codex', '', false), '--yolo --disable multi_agent --disable multi_agent_v2', 'keeps the defaults of a session without options');
  assert.equal(argsWithSubagents('agy', '--effort high', false), '--effort high');

  const { restarted } = installMockSessions();
  const user = makeUser();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-proj-sub-'));
  try {
    const d = await createProject(user, {
      name: '子任务',
      hostId: localHostId,
      cwd: workDir,
      members: [
        { roleKey: 'pm', roleTitle: '经理', agent: 'claude' },
        { roleKey: 'dev', roleTitle: '开发', agent: 'claude', useWorktree: false },
        { roleKey: 'info', roleTitle: '资料', agent: 'agy' },
        { roleKey: 'info', roleTitle: '数据', agent: 'codex', subagents: true },
      ],
    });
    const of = (x: typeof d, title: string) => x.members.find((m) => m.roleTitle === title)!;
    assert.deepEqual(d.members.map((m) => [m.roleTitle, m.subagents]), [['经理', false], ['开发', true], ['资料', false], ['数据', true]]);
    assert.ok(q.sessionById.get(of(d, '经理').sessionId!)!.args.includes(off));
    assert.ok(!q.sessionById.get(of(d, '开发').sessionId!)!.args.includes(off));

    // Claude: its session restarts with the new options, nobody else's does
    const dev = of(d, '开发');
    const d2 = await setMemberSubagents(user, d.id, dev.id, false);
    assert.equal(of(d2, '开发').subagents, false);
    assert.deepEqual(restarted, [dev.sessionId]);
    assert.ok(q.sessionById.get(dev.sessionId!)!.args.includes(off));
    await setMemberSubagents(user, d.id, dev.id, false);
    assert.equal(restarted.length, 1, 'no change, no restart');
    // AGY has no such option: it is told, not restarted
    const d3 = await setMemberSubagents(user, d.id, of(d, '资料').id, true);
    assert.equal(of(d3, '资料').subagents, true);
    assert.equal(restarted.length, 1);
    await assert.rejects(() => setMemberSubagents(makeUser(), d.id, dev.id, true), /无权|不存在/);
    await syncProjectDocs(d.id);
    assert.match(fs.readFileSync(path.join(workDir, '.tw-project', 'PROJECT.md'), 'utf8'), /开发（开发）.*不许开子 Agent/);
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('messages to the team: one member can be asked to report, and in a group only one answers the person', async () => {
  installMockSessions();
  const user = makeUser();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-proj-msg-'));
  try {
    const d = await createProject(user, {
      name: '汇报',
      hostId: localHostId,
      cwd: workDir,
      members: [
        { roleKey: 'dev', roleTitle: '开发', agent: 'claude', useWorktree: false },
        { roleKey: 'pm', roleTitle: '经理', agent: 'claude' },
        { roleKey: 'qa', roleTitle: '测试', agent: 'codex' },
      ],
    });
    const [dev, pm, qa] = d.members;
    const last = (m: typeof dev) => (db.prepare('select text from agent_mail where to_id = ? order by rowid desc limit 1').get(m.sessionId) as { text: string }).text;
    const count = (m: typeof dev) => (db.prepare('select count(*) n from agent_mail where to_id = ?').get(m.sessionId) as { n: number }).n;

    const before = [pm, qa].map(count);
    const rep = await broadcastProject(user, d.id, { mode: 'report', text: '', memberIds: [dev.id] });
    assert.equal(rep.sent, 1);
    assert.equal(rep.event.title, '请「开发」汇报');
    assert.match(last(dev), /单独汇报[^]*tw report/);
    assert.deepEqual([pm, qa].map(count), before, 'nobody else is woken');
    await assert.rejects(() => broadcastProject(user, d.id, { mode: 'report', text: '' }), /只找一个/);
    await assert.rejects(() => broadcastProject(user, d.id, { text: '', memberIds: [dev.id] }), /不能为空/);
    // the report itself goes to the person only
    const all = [dev, pm, qa].map(count);
    agentReport(q.sessionById.get(dev.sessionId!)!, '做完了');
    assert.deepEqual([dev, pm, qa].map(count), all);

    // changed documents: only those picked, each with its own duty as it is now
    updateProjectMember(user, d.id, qa.id, { duty: '只测手机端' });
    const [pmHad, devHad] = [pm, dev].map(count);
    const docs = await broadcastProject(user, d.id, { mode: 'docs', text: '', memberIds: [qa.id, dev.id] });
    assert.deepEqual([docs.sent, docs.same, docs.event!.title], [1, 1, '项目文档更新']);
    assert.match(last(qa), /你的职责：只测手机端/);
    assert.ok(!/项目目标|主联系人|tw board/.test(last(qa)), 'only what changed');
    assert.deepEqual([pm, dev].map(count), [pmHad, devHad], 'nothing new, nothing sent');
    // told once is told
    assert.deepEqual(await broadcastProject(user, d.id, { mode: 'docs', text: '' }).then((r) => [r.sent, r.same]), [0, 3]);
    updateProject(user, d.id, { goal: '新目标' });
    updateProjectMember(user, d.id, qa.id, { duty: '只测手机端\n也测平板', canBroadcast: true });
    assert.equal((await broadcastProject(user, d.id, { mode: 'docs', text: '', memberIds: [qa.id] })).sent, 1);
    assert.match(last(qa), /项目目标：新目标\n你的职责增加：也测平板\n- 可以全员广播/);
    assert.ok(!last(qa).includes('只测手机端'));
    updateProjectMember(user, d.id, qa.id, { canBroadcast: false });
    await broadcastProject(user, d.id, { mode: 'docs', text: '', memberIds: [qa.id] });
    assert.match(last(qa), /不能再全员广播了/);
    // from before it was noted: what the last instructions said counts
    db.prepare("update project_members set told = '' where id = ?").run(pm.id);
    db.prepare("update agent_mail set status = 'sent' where to_id = ?").run(pm.sessionId);
    assert.equal((await broadcastProject(user, d.id, { mode: 'docs', text: '', memberIds: [pm.id] })).sent, 1);
    assert.match(last(pm), /项目目标：新目标/);
    assert.ok(!/tw board|你的职责/.test(last(pm)));
    assert.match(fs.readFileSync(path.join(workDir, '.tw-project', 'PROJECT.md'), 'utf8'), /只测手机端/);

    // to one member: the person's own words, typed in, no notice around them and nothing queued
    const typed: [number, string, boolean][] = [];
    setProjectSessionOpsForTest({ typeInto: async (s, t, u) => (typed.push([s.id, t, u]), { dedup: typed.length > 1 }) });
    const mails = () => (db.prepare('select count(*) n from agent_mail').get() as { n: number }).n;
    const mailsBefore = mails();
    const said = await sayToMember(user, d.id, { memberId: pm.id, text: ' 先做登录 ' });
    assert.deepEqual(typed, [[pm.sessionId, '先做登录', false]]);
    assert.equal(mails(), mailsBefore);
    const mine = (x: typeof said) => x.detail.timeline.filter((e) => e.text === '先做登录').length;
    assert.equal(mine(said), 1);
    assert.equal(mine(await sayToMember(user, d.id, { memberId: pm.id, text: '先做登录' })), 1, 'a repeat of the same send is noted once');
    await assert.rejects(() => sayToMember(user, d.id, { memberId: pm.id, text: ' ' }), /不能为空/);
    await assert.rejects(() => sayToMember(user, d.id, { memberId: 999999, text: 'x' }), /没有可发送/);

    // with files: a copy in the working directory of each who gets the message, its full path in the text
    const ids = new Set<string>();
    setProjectSessionOpsForTest({
      typeInto: async (s, t, u, id) => {
        const dedup = !!id && ids.has(id);
        ids.add(id || '');
        typed.push([s.id, t, u]);
        return { dedup };
      },
    });
    const one = holdFile(d.id, user.id, '../截 图.png', Buffer.from('图一'));
    const two = holdFile(d.id, user.id, '../截 图.png', Buffer.from('图二'));
    assert.equal(one.name, '截_图.png');
    const withPic = await sayToMember(user, d.id, { memberId: pm.id, text: '', files: [one.id, two.id], clientMsgId: 'pic' });
    const links = [...typed.at(-1)![1].matchAll(/\[截_图\.png\]\(([^)]+)\)/g)].map((m) => m[1]);
    assert.deepEqual(links.map((l) => fs.readFileSync(l, 'utf8')), ['图一', '图二'], 'same name, same moment: two files');
    assert.ok(links.every((l) => l.startsWith(`${q.sessionById.get(pm.sessionId!)!.cwd}/.tmux-web/uploads/`)));
    assert.ok(withPic.detail.timeline.some((e) => e.text === typed.at(-1)![1]));
    const first = typed.at(-1)![1];
    const again = await sayToMember(user, d.id, { memberId: pm.id, text: '', files: [one.id, two.id], clientMsgId: 'pic' });
    assert.equal(again.detail.timeline.filter((e) => e.text === first).length, 1);
    assert.equal(typed.at(-1)![1], first, 'sent again after a lost answer: the same message');
    const stranger = makeUser();
    assert.throws(() => heldFiles(d.id, stranger.id, [one.id]), /已过期/, 'only for who added it');
    assert.throws(() => heldFiles(d.id + 1, user.id, [one.id]), /已过期/);
    assert.throws(() => heldFiles(d.id, user.id, ['../../x']), /无效/);
    assert.throws(() => heldFiles(d.id, user.id, Array(11).fill(one.id)), /最多/);

    // a meeting: each invited member its own copy; if one can't have it, nobody is told
    const crew = getProjectDetail(user, d.id).members.filter((m) => m.sessionId !== null);
    assert.ok(crew.length >= 2);
    const put: string[] = [];
    setProjectSessionOpsForTest({ putUpload: async (_h, cwd, name) => (put.push(name), `${cwd}/m${put.length}/.tmux-web/uploads/${name}`) });
    await broadcastProject(user, d.id, { mode: 'meeting', text: '看图', memberIds: crew.map((m) => m.id), files: [one.id] });
    assert.equal(put.length, crew.length);
    const told = crew.map((m) => last(m));
    assert.ok(told.every((t) => /议题：看图\n\n\[截_图\.png\]\(/.test(t)));
    assert.equal(new Set(told.map((t) => /\/m\d+\//.exec(t)![0])).size, crew.length, 'each its own path');
    const quiet = mails();
    setProjectSessionOpsForTest({ putUpload: async () => { throw new Error('连不上'); } });
    await assert.rejects(() => broadcastProject(user, d.id, { mode: 'meeting', text: '再看', memberIds: crew.map((m) => m.id), files: [one.id] }), /没有发出去：连不上/);
    assert.equal(mails(), quiet);
    setProjectSessionOpsForTest({ putUpload });

    setProjectSessionOpsForTest({ typeInto: async () => { throw new Error('没有发出去'); } });
    await assert.rejects(() => sayToMember(user, d.id, { memberId: pm.id, text: '没到' }), /没有发出去/);
    assert.ok(!getProjectDetail(user, d.id).timeline.some((e) => e.text === '没到'), 'what did not get there is not noted');
    installMockSessions();

    await broadcastProject(user, d.id, { mode: 'meeting', text: '选哪个方案' });
    assert.match(last(pm), /由你汇总：其他 2 人/);
    for (const m of [dev, qa]) assert.ok(last(m).includes(`给经理（会话「${pm.sessionName}」）`) && last(m).includes('不用自己向用户汇报'));
    await broadcastProject(user, d.id, { text: '接口改了', memberIds: [dev.id, qa.id] });
    assert.match(last(dev), /由你一个人统一汇报/, 'without the PM, the first one');
    assert.match(last(qa), /只告诉开发/);
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('the PM sizes the team only when allowed, up to the limit, and lets go only of those it took on', async () => {
  const { deleted } = installMockSessions();
  const user = makeUser();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-proj-hire-'));
  try {
    const d = await createProject(user, {
      name: '增减',
      hostId: localHostId,
      cwd: workDir,
      members: [
        { roleKey: 'pm', roleTitle: '经理', agent: 'agy' },
        { roleKey: 'dev', roleTitle: '开发', agent: 'claude', args: '--model opus', worktreeBranch: 'feat/a', useWorktree: true },
        { roleKey: 'qa', roleTitle: '测试', agent: 'codex' },
      ],
    });
    const row = (t: string) => q.sessionById.get(getProjectDetail(user, d.id).members.find((m) => m.roleTitle === t)!.sessionId!)!;
    const why = '接口和界面能分开做';
    await assert.rejects(() => agentHire(row('经理'), { why }), /没有允许/, 'off unless the person turns it on');
    const pmId = d.members[0].id;
    updateProject(user, d.id, { devLimit: 2 });
    updateProjectMember(user, d.id, pmId, { canStaff: true });
    assert.equal(updateProject(user, d.id, { name: '增减' }).devLimit, 2, 'other settings leave it alone');
    await assert.rejects(() => agentHire(row('开发'), { why }), /没有允许/);
    await assert.rejects(() => agentHire(row('经理'), {}), /--why/);
    await assert.rejects(() => agentHire(row('经理'), { why, agent: 'bash' }), /不能用 bash/);

    // like the developer already there: same program and options, a branch of its own; two at once stay in the limit
    const got = await Promise.allSettled([1, 2, 3].map(() => agentHire(row('经理'), { title: `界面`, why })));
    assert.deepEqual(got.map((g) => g.status), ['fulfilled', 'fulfilled', 'rejected']);
    const hired = getProjectDetail(user, d.id).members.filter((m) => m.hiredBy === '经理');
    assert.equal(hired.length, 2);
    assert.deepEqual([hired[0].roleKey, hired[0].agent, row(hired[0].roleTitle).args], ['dev', 'claude', '--model opus']);
    assert.ok(hired[0].worktreeBranch && hired[0].worktreeBranch !== 'feat/a');
    assert.ok(getProjectDetail(user, d.id).timeline.some((e) => e.title === '成员增员' && e.text.includes(why)));

    await assert.rejects(() => agentDismiss(row('经理'), '测试'), /用户安排的/);
    const t = createTask(user, d.id, { title: '活', assigneeMemberId: hired[0].id });
    await assert.rejects(() => agentDismiss(row('经理'), String(hired[0].id)), /没完成的任务/);
    updateTask(user, d.id, t.id, { status: 'done' });
    await agentDismiss(row('经理'), String(hired[0].id));
    assert.ok(!getProjectDetail(user, d.id).members.some((m) => m.id === hired[0].id));
    assert.ok(q.sessionById.get(hired[0].sessionId!), 'its session stays');
    assert.equal(deleted.length, 0);

    // the kind is its choice: a tester works like the tester there, on the main folder; the place let go is free again
    await assert.rejects(() => agentHire(row('经理'), { why, role: '项目管理' }), /只能选/);
    const qa = (await agentHire(row('经理'), { title: '回归', role: '测试', why })).member;
    assert.deepEqual([qa.roleKeys, qa.agent, qa.worktreeBranch, qa.canStaff], [['qa'], 'codex', '', false]);
    assert.match(qa.duty, /测试/);
    await assert.rejects(() => agentHire(row('经理'), { why }), /上限 2/);
    await agentDismiss(row('经理'), '回归');
    const ui = (await agentHire(row('经理'), { role: '前端,qa', why })).member;
    assert.deepEqual([ui.roleKeys, ui.roleTitle, !!ui.worktreeBranch], [['ui', 'qa'], '界面测试', true]);

    // written to again it is back as what it was, except for a goodbye, a question about its old place or a full team
    const gone = hired[0].sessionId!;
    const team = () => getProjectDetail(user, d.id).members;
    db.prepare('update sessions set agent_mail = 1 where id = ?').run(gone);
    const boss = row('经理');
    const goneName = q.sessionById.get(gone)!.name;
    assert.equal(await recalledBy(boss, gone), '', 'just let go');
    db.prepare('update project_former set left_at = 0 where project_id = ?').run(d.id);
    assert.match(await recalledBy(boss, gone), /上限 2/);
    await agentDismiss(boss, '界面测试');
    assert.equal(await recalledBy(row('测试'), gone), '', 'may not size the team');
    assert.equal(formerMate(boss, hired[0].roleTitle), goneName);
    const mails = () => (db.prepare('select count(*) n from agent_mail where to_id = ?').get(gone) as { n: number }).n;
    const before = mails();
    assert.match(await recalledBy(boss, gone), /自动归队/);
    const again = team().find((m) => m.sessionId === gone)!;
    assert.match(again.roleTitle, /^界面/); // the other one may have the name by now
    assert.deepEqual([again.roleKeys, again.duty, again.worktreeBranch, again.hiredBy], [hired[0].roleKeys, hired[0].duty, hired[0].worktreeBranch, '经理']);
    assert.equal(mails(), before, 'nothing new to tell it');
    assert.equal(await recalledBy(boss, gone), '', 'in the team already');
    await agentDismiss(boss, String(again.id));
    await recallMember(user, d.id, gone);
    assert.equal(team().find((m) => m.sessionId === gone)!.hiredBy, '', 'the person called it back');
    await assert.rejects(() => recallMember(user, d.id, gone), /已经在团队里/);

    // it clears away those not needed any more, by full name, but never a session the person brought in
    const own = makeDirectSession(user.id, '我的会话');
    await addProjectMember(user, d.id, { sessionId: own.id, roleKey: 'dev', roleTitle: '外援' });
    await removeProjectMember(user, d.id, team().find((m) => m.sessionId === own.id)!.id);
    await assert.rejects(() => agentDismiss(boss, '外援', true), /用户自己的会话/);
    await assert.rejects(() => agentDismiss(boss, '回', true), /完整的名字/);
    assert.match((await agentTeam(boss)).text, /已离队[^]*回归[^]*外援|已离队[^]*外援/);
    assert.match((await agentRecall(boss, '回归')).text, /已归队/);
    await assert.rejects(() => agentDismiss(row('测试'), '回归', true), /没有允许/);
    const back = team().find((m) => m.roleTitle === '回归')!;
    await agentDismiss(boss, '回归', true);
    assert.equal(q.sessionById.get(back.sessionId!), undefined);
    assert.ok(getProjectDetail(user, d.id).timeline.some((e) => e.title === '清理会话' && e.text.includes('回归')));

    // told once
    db.prepare('update sessions set agent_mail = 1 where id = ?').run(boss.id);
    db.prepare("update project_members set told = '{\"staff\":\"旧\"}' where id = ?").run(pmId);
    const got2 = () => (db.prepare("select count(*) n from agent_mail where to_id = ? and text like '%请整理一次%'").get(boss.id) as { n: number }).n;
    tellTidying();
    tellTidying();
    assert.equal(got2(), 1);
    db.prepare('update project_members set told = ? where id = ?').run(JSON.stringify({ staff: '已离队的人也归你管，旧的说法' }), pmId);
    tellTidying();
    assert.equal(got2(), 1, '措辞变了不发');

    // one that somebody else took on isn't for it to let go
    updateProjectMember(user, d.id, d.members[2].id, { canStaff: true });
    await assert.rejects(() => agentDismiss(row('测试'), String(hired[1].id)), /由它来裁/);
    updateProjectMember(user, d.id, pmId, { canStaff: false });
    await assert.rejects(() => agentDismiss(row('经理'), String(hired[1].id)), /没有允许/);
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('an existing session takes the place of a member: tasks and duty stay, messages to the old one follow', async () => {
  installMockSessions();
  const user = makeUser();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-proj-swap-'));
  try {
    const d = await createProject(user, {
      name: '换人',
      hostId: localHostId,
      cwd: workDir,
      members: [
        { roleKey: 'pm', roleTitle: '经理', agent: 'agy', duty: '统筹' },
        { roleKey: 'dev', roleTitle: '开发', agent: 'claude', useWorktree: false },
      ],
    });
    const [pm, dev] = d.members;
    const dev0 = q.sessionById.get(dev.sessionId!)!;
    const t = createTask(user, d.id, { title: '拆任务', assigneeMemberId: pm.id });
    const fresh = makeDirectSession(user.id, '新经理', 'codex');
    const mails = (id: number) => (db.prepare('select count(*) n from agent_mail where to_id = ?').get(id) as { n: number }).n;
    const devMails = mails(dev0.id);

    const after = await replaceProjectMember(user, d.id, pm.id, fresh.id);
    const now = after.members.find((m) => m.id === pm.id)!;
    assert.deepEqual([now.sessionId, now.agent, now.roleKey, now.roleTitle, now.duty], [fresh.id, 'codex', 'pm', '经理', '统筹']);
    assert.equal(after.members.length, 2);
    assert.equal(after.tasks.find((x) => x.id === t.id)!.assigneeMemberId, pm.id);
    assert.ok(q.sessionById.get(pm.sessionId!), 'the old session goes on');
    const told = (db.prepare('select text from agent_mail where to_id = ?').get(fresh.id) as { text: string }).text;
    assert.ok(told.includes(`接替「${pm.sessionName}」`) && told.includes(`#${t.id} 拆任务`));
    assert.equal(mails(dev0.id), devMails, 'teammates spend nothing on it');

    assert.equal(successor(dev0, pm.sessionName), '新经理');
    assert.equal(successor(q.sessionById.get(fresh.id)!, pm.sessionName), null, 'it can ask the one before it');
    assert.equal(successor(null, pm.sessionName), null);
    await assert.rejects(() => agentTeam(q.sessionById.get(pm.sessionId!)!), /不属于/);

    await assert.rejects(() => replaceProjectMember(user, d.id, pm.id, dev0.id), /已在当前/);
    await assert.rejects(() => replaceProjectMember(user, d.id, pm.id, makeDirectSession(makeUser().id, '别人的').id), /不存在/);
    // and back again
    await replaceProjectMember(user, d.id, pm.id, pm.sessionId!);
    assert.equal(successor(dev0, pm.sessionName), null);
    assert.equal(successor(dev0, '新经理'), pm.sessionName);
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('a new project takes in sessions that are there already, as they are, and gives them back untouched if it comes to nothing', async () => {
  const { deleted } = installMockSessions();
  const user = makeUser();
  const other = makeUser();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-proj-take-'));
  const make = (members: any[], cwd = workDir) => createProject(user, { name: '接手', hostId: localHostId, cwd, members });
  /** Everything kept about a session, and what is waiting to be said to it. */
  const kept = (id: number) => [
    q.sessionById.get(id),
    db.prepare('select * from session_folders where session_id = ?').all(id),
    db.prepare('select * from project_members where session_id = ?').all(id),
    (db.prepare('select count(*) n from agent_mail where to_id = ?').get(id) as { n: number }).n,
  ];
  const all = () => ['projects', 'folders', 'sessions', 'project_members'].map((t) => (db.prepare(`select count(*) n from ${t}`).get() as { n: number }).n);
  try {
    const mine = makeDirectSession(user.id, '老会话', 'codex');
    const second = makeDirectSession(user.id, '另一个');
    const folder = Number(q.insertFolder.run(user.id, '我的', '', 0, 1).lastInsertRowid);
    for (const s of [mine, second]) {
      q.setNote.run('原来的备注', s.id);
      q.setAgentMail.run(0, s.id);
      q.assignFolder.run(user.id, s.id, folder);
      db.prepare("update sessions set args = '--mine' where id = ?").run(s.id);
    }
    const was = kept(mine.id);
    const was2 = kept(second.id);
    const count = all();
    const lead = { roleKey: 'pm', roleTitle: '负责人', lead: true, sessionId: mine.id, duty: '统筹' };
    const dev = { roleKey: 'dev', roleTitle: '开发', agent: 'claude', useWorktree: true };
    const untouched = (what: string) => {
      assert.deepEqual(kept(mine.id), was, what);
      assert.deepEqual(kept(second.id), was2, what);
      assert.deepEqual(all(), count, `${what}：什么都没留下`);
      assert.ok(!deleted.some((d) => d.id === mine.id || d.id === second.id), `${what}：没有删用户的会话`);
    };

    // what can't be taken is refused before anything is made
    const elsewhere = await createProject(user, { name: '别处', hostId: localHostId, cwd: workDir, members: [{ roleKey: 'pm', roleTitle: '经理', agent: 'agy' }] });
    const theirs = makeDirectSession(other.id, '别人的');
    const shell = makeDirectSession(user.id, '终端', 'bash');
    const going = makeDirectSession(user.id, '要删的');
    q.notePendingDelete.run(going.id, '', '连不上', 1);
    count.splice(0, 4, ...all());
    for (const [id, why] of [[elsewhere.members[0].sessionId!, /其他项目/], [theirs.id, /不存在/], [shell.id, /终端/], [going.id, /等待删除/], [999999, /不存在/], [mine.id, /两次/]] as const) {
      await assert.rejects(() => make([lead, dev, { ...lead, roleTitle: '第二个', lead: false, sessionId: id }]), why);
      untouched(String(why));
    }
    assert.equal(deleted.length, 0);

    // half way: the second new session can't be started
    const fail = (then: () => void) => {
      const ops = installMockSessions();
      let n = 0;
      const made: number[] = [];
      setProjectSessionOpsForTest({
        resolveSessionCwd: async (_h, cwd) => cwd || '/tmp',
        createSession: async (owner, input) => {
          if (++n === 2) then();
          const id = Number(q.insertSession.run(freeName(owner.id, input.name!), owner.id, null, 'none', input.agent, null, input.cwd, input.args ?? '', input.hostId, Date.now()).lastInsertRowid);
          made.push(id);
          return q.sessionById.get(id)!;
        },
        deleteSession: async (id: number) => {
          ops.deleted.push({ id });
          q.deleteSession.run(id);
        },
      } as any);
      return { gone: () => ops.deleted.map((d) => d.id), made };
    };
    const team = [lead, dev, { ...dev, roleTitle: '前端' }, { roleKey: 'qa', roleTitle: '测试', sessionId: second.id }];
    const a = fail(() => { throw new Error('起不来'); });
    await assert.rejects(() => make(team), /起不来/);
    assert.equal(a.made.length, 1);
    assert.deepEqual(a.gone(), a.made, '只删这次新开的');
    untouched('新会话起不来');

    // half way: one of them went into another project meanwhile, after the first had been taken in
    const b = fail(() => void db.prepare("insert into project_members (project_id, session_id, role_title, created_at) values (?, ?, '抢先', 1)").run(elsewhere.id, second.id));
    await assert.rejects(() => make(team), /其他项目/);
    assert.equal(b.made.length, 2);
    assert.deepEqual(b.gone(), b.made);
    db.prepare("delete from project_members where role_title = '抢先'").run();
    untouched('有一个被别的项目抢先');

    // and when it works
    const c = fail(() => {});
    const d = await make(team);
    assert.deepEqual(c.gone(), []);
    assert.deepEqual(d.members.map((m) => m.roleTitle), ['负责人', '开发', '前端', '测试']);
    const m = d.members[0];
    assert.deepEqual([m.sessionId, m.sessionName, m.agent, m.lead, m.worktreeBranch, m.duty], [mine.id, '老会话', 'codex', true, '', '统筹']);
    const now = q.sessionById.get(mine.id)!;
    assert.deepEqual({ ...now, agent_mail: 0 }, was[0], '名称、目录、参数、备注都不变');
    assert.equal(now.agent_mail, 1);
    assert.equal((db.prepare('select folder_id from session_folders where session_id = ? and user_id = ?').get(mine.id, user.id) as { folder_id: number }).folder_id, d.folderId, '和拉进团队一样，放进项目的文件夹');
    const told = db.prepare('select text from agent_mail where to_id = ?').all(mine.id) as { text: string }[];
    assert.equal(told.length, 1);
    assert.ok(told[0].text.includes('统筹') && told[0].text.includes('接手'));
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('duties, permissions and the lead are set per member; teammates are written to by name', async () => {
  installMockSessions();
  const user = makeUser();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-proj-perm-'));
  try {
    const d = await createProject(user, {
      name: '权限',
      hostId: localHostId,
      cwd: workDir,
      members: [
        { roleKeys: ['dev', 'qa'], roleTitle: '小王', agent: 'claude', useWorktree: false },
        { roleKeys: ['pm', 'info'], roleTitle: '小李', agent: 'claude' },
        { roleKey: 'dev', roleTitle: '小王', agent: 'codex', useWorktree: false },
      ],
    });
    const [wang, li, wang2] = d.members;
    assert.deepEqual(d.members.map((m) => [m.roleTitle, m.roleKeys.join(), m.lead, m.canStaff, m.canBroadcast, m.subagents]), [
      ['小王', 'dev,qa', false, false, false, true],
      ['小李', 'pm,info', true, false, true, false],
      ['小王 2', 'dev', false, false, false, true],
    ]);
    assert.match(wang.duty, /\n/, 'without a text of its own: that of both duties');
    const sess = (id: number) => q.sessionById.get(getProjectDetail(user, d.id).members.find((m) => m.id === id)!.sessionId!)!;
    const last = (id: number) => (db.prepare('select text from agent_mail where to_id = ? order by rowid desc limit 1').get(sess(id).id) as { text: string }).text;
    assert.match(last(wang.id), /主联系人（PM）是「小李」/);
    assert.match(last(li.id), /你是主联系人[^]*tw alarm add --every/);

    // by name, but only inside the team
    assert.equal(teammate(sess(wang.id), '小李'), li.sessionName);
    assert.equal(teammate(sess(wang.id), '@小王 2'), wang2.sessionName);
    assert.equal(teammate(sess(wang.id), li.sessionName), null);
    assert.equal(teammate(makeDirectSession(user.id, '外人'), '小李'), null);
    assert.throws(() => updateProjectMember(user, d.id, wang2.id, { roleTitle: '小王' }), /已经有/);

    // exactly one lead, whoever it is
    const leads = () => getProjectDetail(user, d.id).members.filter((m) => m.lead).map((m) => m.roleTitle);
    updateProjectMember(user, d.id, wang.id, { lead: true, roleKeys: ['dev'], canBroadcast: true });
    assert.deepEqual(leads(), ['小王']);
    assert.deepEqual(getProjectDetail(user, d.id).members[0].roleKeys, ['dev']);
    assert.equal(agentBroadcast(sess(wang.id), '通知').sent, 2);
    await broadcastProject(user, d.id, { mode: 'docs', text: '', memberIds: [li.id] });
    assert.match(last(li.id), /主联系人（PM）是「小王」/);
    await removeProjectMember(user, d.id, wang.id);
    assert.deepEqual(leads(), ['小李'], 'who manages the project is next');

    assert.equal(updateProjectMember(user, d.id, li.id, { duty: '管进度' }).members.find((m) => m.id === li.id)!.canBroadcast, true, 'the rest stays');
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('a team of one lead: it takes on whom it needs, as asked or on its own, no freer than itself', async () => {
  installMockSessions();
  const user = makeUser();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-proj-auto-'));
  try {
    const make = (args: string) => createProject(user, { name: '自动', hostId: localHostId, cwd: workDir, members: [{ ...getProjectPresets().templates[0].members[0], args, canStaff: true }] });
    const d = await make('--dangerously-skip-permissions --model opus');
    const lead = q.sessionById.get(d.members[0].sessionId!)!;
    assert.match((db.prepare('select text from agent_mail where to_id = ?').get(lead.id) as { text: string }).text, /团队由你组建[^]*tw hire[^]*--agent claude/);
    const hire = async (o: object) => (await agentHire(q.sessionById.get(lead.id)!, { why: '要', ...o })).member;
    const dev = await hire({ role: '开发' });
    assert.deepEqual([dev.roleTitle, dev.agent, dev.args.includes('--model opus'), dev.subagents, !!dev.worktreeBranch], ['开发', 'claude', true, true, true]);
    assert.equal((await hire({ role: '开发' })).roleTitle, '开发 2');
    const info = await hire({ role: '信息管理', agent: 'agy' });
    assert.deepEqual([info.roleKeys, info.agent, info.args, info.subagents, info.worktreeBranch], [['info'], 'agy', '--dangerously-skip-permissions', false, '']);
    const cx = await hire({ role: '调研', agent: 'codex' });
    assert.deepEqual([cx.agent, cx.args], ['codex', '--yolo']);
    // whoever keeps the information is told so, and everybody else who that is
    const told = (id: number | null) => (db.prepare('select text from agent_mail where to_id = ? order by rowid desc limit 1').get(id) as { text: string }).text;
    assert.match(told(info.sessionId), /信息看板由你维护/);
    await broadcastProject(user, d.id, { mode: 'docs', text: '', memberIds: [dev.id] });
    assert.match(told(dev.sessionId), /信息看板由「信息管理」维护/);

    // releases are the lead's until somebody has that duty
    assert.match((db.prepare('select text from agent_mail where to_id = ? order by rowid limit 1').get(lead.id) as { text: string }).text, /发布由你负责/);
    const rel = await hire({ role: '发布', agent: 'codex' });
    assert.deepEqual([rel.roleKeys, rel.roleTitle, rel.worktreeBranch, rel.subagents], [['release'], '发布', '', false]);
    assert.match(told(rel.sessionId), /发布由你负责/);
    await broadcastProject(user, d.id, { mode: 'docs', text: '', memberIds: [d.members[0].id] });
    assert.match(told(lead.id), /发布由「发布」负责/);

    // a duty more for one who is there: it shows in the settings, and it is told what goes with it
    const roles = (id: number) => getProjectDetail(user, d.id).members.find((m) => m.id === id)!;
    const infoWas = roles(info.id);
    agentRole(q.sessionById.get(lead.id)!, { member: '信息管理', add: '发布工作', duty: '每周五发一次' });
    assert.deepEqual(roles(info.id).roleKeys, ['info', 'release']);
    assert.match(roles(info.id).duty, /每周五发一次$/);
    assert.deepEqual([roles(info.id).canStaff, roles(info.id).subagents], [infoWas.canStaff, infoWas.subagents]);
    assert.match(told(info.sessionId), /现在是：信息管理、发布[^]*发布由你负责/);
    assert.equal((await broadcastProject(user, d.id, { mode: 'docs', text: '', memberIds: [info.id] })).same, 1, 'it has heard that');
    // on record even if it can't be told
    db.prepare('update sessions set agent_mail = 0 where id = ?').run(info.sessionId);
    assert.match(agentRole(q.sessionById.get(lead.id)!, { member: '信息管理', add: '测试' }).text, /已登记[^]*没能通知/);
    agentRole(q.sessionById.get(lead.id)!, { member: '信息管理', del: '测试' });
    db.prepare('update sessions set agent_mail = 1 where id = ?').run(info.sessionId);
    // members changing the team doesn't count as the person having looked
    assert.ok((db.prepare("select from_name f from project_events where project_id = ? and title in ('调整职责', '成员增员', '增加成员')").all(d.id) as { f: string }[]).every((e) => e.f === '成员'));
    assert.throws(() => updateProjectMember(user, d.id, info.id, { roleKeys: ['info', '没这项'] }), /没有「没这项」这项职责/);
    assert.throws(() => agentRole(q.sessionById.get(info.sessionId!)!, { member: '开发', add: '发布' }), /只能改自己的/);
    assert.throws(() => agentRole(q.sessionById.get(info.sessionId!)!, { add: '负责人' }), /只能选/);
    agentRole(q.sessionById.get(info.sessionId!)!, { del: '发布' });
    assert.deepEqual(roles(info.id).roleKeys, ['info']);

    // the board: the lead keeps it, everybody may look
    const at = (id: number) => q.sessionById.get(id)!;
    assert.throws(() => agentBoard(at(dev.sessionId!), { action: 'set', stage: 'x' }), /由主联系人「负责人」维护/);
    assert.throws(() => agentBoard(at(lead.id), { action: 'set', stage: ' ' }), /至少写一项/);
    agentBoard(at(lead.id), { action: 'set', stage: '开发中', now: '接口做完', risk: '缺测试机' });
    agentBoard(at(lead.id), { action: 'set', stage: '', next: '联调', risk: '无' });
    const task = createTask(user, d.id, { title: '导出接口', assigneeMemberId: dev.id, status: 'doing' });
    const b = getProjectDetail(user, d.id).board!;
    assert.deepEqual([b.stage, b.now, b.next, b.risk, b.by], ['开发中', '接口做完', '联调', '', '负责人']);
    // the plan: days of tasks, which the lead sets and the chart is drawn from
    assert.equal(task.startOn.length, 10); // work under way has a first day
    assert.match((db.prepare('select text from agent_mail where to_id = ? order by rowid limit 1').get(lead.id) as { text: string }).text, /把住项目目标[^]*甘特图不是必要的/);
    assert.throws(() => agentTasks(at(dev.sessionId!), 'update', { id: task.id, due: '2026-01-09' }), /排期由主联系人/);
    assert.throws(() => agentTasks(at(lead.id), 'update', { id: task.id, start: '2026-02-30' }), /看不懂/);
    assert.throws(() => agentTasks(at(lead.id), 'update', { id: task.id, start: '2026-01-09', due: '2026-01-05' }), /早于/);
    const planned = agentTasks(at(lead.id), 'update', { id: task.id, start: '2026-01-05', due: '2026/1/9' }).task!;
    assert.deepEqual([planned.startOn, planned.dueOn, planned.doneAt], ['2026-01-05', '2026-01-09', 0]);
    assert.ok(agentTasks(at(dev.sessionId!), 'done', { id: task.id }).task!.doneAt > 0);
    assert.deepEqual(((t) => [t.doneAt, t.dueOn])(agentTasks(at(dev.sessionId!), 'update', { id: task.id, status: 'doing' }).task!), [0, '2026-01-09']);
    // the goal is the person's: the old way of writing one says so, and keeps the rest that came with it
    db.prepare('update projects set goal = ?, board = json_set(board, \'$.aim\', \'以前写的\') where id = ?').run('\n# 先稳后快\n验收：全过', d.id);
    assert.throws(() => agentBoard(at(lead.id), { action: 'set', aim: '改方向' }), /没有保存。「总体方向」已经并到项目目标/);
    assert.match(agentBoard(at(lead.id), { action: 'set', aim: '改方向', next: '联调' }).text, /--aim 没有保存。[^]*现在依次显示/);
    assert.match(agentBoard(at(lead.id)).text, /目标：先稳后快\n/);
    assert.ok(!agentBoard(at(lead.id)).text.includes('以前写的'));
    assert.equal(getProjectDetail(user, d.id).board!.aim, '先稳后快');
    assert.equal(getProjectDetail(user, d.id).goal, '\n# 先稳后快\n验收：全过');
    // what is on it is the lead's choice: the parts, their order, blocks of its own
    assert.deepEqual(getProjectDetail(user, d.id).board!.show, ['概况', '任务']);
    assert.throws(() => agentBoard(at(dev.sessionId!), { action: 'add', name: '测速', text: 'x' }), /由主联系人/);
    assert.throws(() => agentBoard(at(lead.id), { action: 'set', show: '测速' }), /没有「测速」/);
    agentBoard(at(lead.id), { action: 'add', name: '测速', text: '|模型|速度|\n|-|-|\n|a|1|' });
    agentBoard(at(lead.id), { action: 'set', show: '测速，概况,甘特图' });
    const shown = getProjectDetail(user, d.id).board!;
    assert.deepEqual([shown.show, shown.blocks.length, shown.aim], [['测速', '概况', '甘特图'], 1, '先稳后快']);
    agentBoard(at(lead.id), { action: 'del', name: '测速' });
    assert.deepEqual(getProjectDetail(user, d.id).board!.show, ['概况', '甘特图']);
    const mine = setBoardParts(user, d.id, { show: ['成本', '任务'], block: { name: '成本', text: '本周 3 元' } }).board!;
    assert.deepEqual([mine.show, mine.blocks[0].text, mine.by, mine.stage], [['成本', '任务'], '本周 3 元', '负责人', '开发中']);
    assert.equal(JSON.parse(q.projectById.get(d.id)!.board!).aim, '以前写的', '旧的留着');
    assert.throws(() => setBoardParts(user, d.id, { block: { name: '任务', text: 'x' } }), /自带/);
    // the lead adds one while the person moves others about: both stay
    agentBoard(at(lead.id), { action: 'add', name: '测速', text: '42' });
    const both = setBoardParts(user, d.id, { show: ['任务', '成本'], was: ['成本', '任务'] }).board!;
    assert.deepEqual([both.show, both.blocks.map((x) => x.name)], [['任务', '成本', '测速'], ['成本', '测速']]);
    assert.deepEqual(setBoardParts(user, d.id, { block: { was: '成本', name: '花费', text: '5 元' }, show: ['任务', '花费', '测速'], was: both.show }).board!.blocks, [{ name: '花费', text: '5 元' }, { name: '测速', text: '42' }]);
    setBoardParts(user, d.id, { drop: '测速' });
    setBoardParts(user, d.id, { block: { was: '花费', name: '成本', text: '本周 3 元' }, show: ['成本', '任务'], was: ['任务', '花费'] });
    // an old task without days stays without when it is only edited
    db.prepare("update project_tasks set start_on = '', due_on = '' where id = ?").run(task.id);
    assert.equal(agentTasks(at(lead.id), 'update', { id: task.id, priority: 'high' }).task!.startOn, '');
    assert.throws(() => agentTasks(at(lead.id), 'update', { id: task.id, start: '1902-01-05' }), /看不懂/);
    assert.match(agentBoard(at(dev.sessionId!)).text, new RegExp(`当前阶段：开发中[^]*开发\\t.*#${task.id} 导出接口（进行中）`));
    await syncProjectDocs(d.id);
    assert.match(fs.readFileSync(path.join(workDir, '.tw-project', 'BOARD.md'), 'utf8'), /下一步：联调[^]*导出接口/);

    // one that has to ask first can't take on one that needn't
    const careful = await make('--model opus');
    await assert.rejects(() => agentHire(q.sessionById.get(careful.members[0].sessionId!)!, { why: '要', agent: 'codex' }), /不能用 codex/);
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("a duty of the person's own: in the lists, on members, for the lead to take on, renamed and deleted", async () => {
  installMockSessions();
  const user = makeUser();
  const other = makeUser();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-proj-own-'));
  try {
    for (const [b, re] of [
      [{ name: '', duty: 'x' }, /起个名字/],
      [{ name: '测试', duty: 'x' }, /自带的职责/],
      [{ name: 'QA', duty: 'x' }, /自带的职责/],
      [{ name: 'a,b', duty: 'x' }, /不能有空格或标点/],
      [{ name: '算法', duty: ' ' }, /负责什么/],
    ] as const)
      assert.throws(() => saveOwnRole(user, b), re);
    const role = saveOwnRole(user, { name: '算法', duty: '负责模型结构', agent: 'claude', worktree: true, subagents: false });
    assert.throws(() => saveOwnRole(user, { name: '算法', duty: 'x' }), /已经有/);
    assert.throws(() => saveOwnRole(other, { duty: 'x' }, role.own!.id), /没有这项职责/);
    assert.ok(getProjectPresets(user).roles.some((r) => r.key === '算法'));
    assert.ok(!getProjectPresets(other).roles.some((r) => r.key === '算法'));

    const lead0 = { ...getProjectPresets().templates[0].members[0], args: '--dangerously-skip-permissions', canStaff: true };
    const d = await createProject(user, { name: '自定', hostId: localHostId, cwd: workDir, members: [lead0, { roleKey: '算法', roleTitle: '小算', agent: 'claude' }] });
    const m = d.members[1];
    assert.deepEqual([m.roleKeys, m.duty, m.subagents, /^proj-\d+-role-2$/.test(m.worktreeBranch)], [['算法'], '负责模型结构', false, true]);
    // somebody else's duty means nothing here
    const theirs = await createProject(other, { name: '别人', hostId: localHostId, cwd: workDir, members: [{ roleKey: '算法', roleTitle: 'x', agent: 'agy' }] });
    assert.deepEqual(theirs.members[0].roleKeys, ['custom']);

    const lead = q.sessionById.get(d.members[0].sessionId!)!;
    assert.match((db.prepare('select text from agent_mail where to_id = ?').get(lead.id) as { text: string }).text, /用户自己定的职责[^]*算法（负责模型结构）/);
    const hired = (await agentHire(lead, { why: '要', role: '算法,测试', duty: '只做量化' })).member;
    assert.deepEqual([hired.roleKeys, hired.roleTitle, hired.duty], [['算法', 'qa'], '算法测试', '负责模型结构\n只做量化']);
    await assert.rejects(() => agentHire(lead, { why: '要', role: '厨师' }), /只能选：.*、算法/);

    saveOwnRole(user, { name: '算法研究' }, role.own!.id);
    assert.deepEqual(getProjectDetail(user, d.id).members.map((x) => x.roleKeys), [['pm'], ['算法研究'], ['算法研究', 'qa']]);
    removeRole(user, role.own!.id);
    // deleted: those who have it keep it, also when something else is changed
    assert.deepEqual(updateProjectMember(user, d.id, m.id, { roleKeys: ['算法研究', 'dev'] }).members[1].roleKeys, ['算法研究', 'dev']);
    assert.throws(() => updateProjectMember(user, d.id, d.members[0].id, { roleKeys: ['pm', '算法研究'] }), /没有「算法研究」/);
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('the document board: what is in .tw-project by itself, others by path, and nothing else can be read', async () => {
  installMockSessions();
  const user = makeUser();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw docs-'));
  const put = (f: string, text: string) => (fs.mkdirSync(path.dirname(path.join(workDir, f)), { recursive: true }), fs.writeFileSync(path.join(workDir, f), text));
  try {
    const d = await createProject(user, { name: '文档', hostId: localHostId, cwd: workDir, members: [{ roleKey: 'pm', roleTitle: '经理', agent: 'claude' }, { roleKey: 'info', roleTitle: '信息', agent: 'claude' }] });
    await docsSettled();
    assert.deepEqual(await listProjectDocs(user, d.id), [], 'not what the other boards show');
    put('.tw-project/性能 记录.md', '前言\n# **性能**记录\n正文');
    put('docs/方案.md', '# 方案\n内容');
    put('secret.txt', 'x');
    let docs = await listProjectDocs(user, d.id);
    assert.deepEqual(docs.map((x) => [x.id, x.where, x.title]), [[null, '.tw-project/性能 记录.md', '性能记录']]);
    docs = await addProjectDoc(user, d.id, { path: './docs/方案.md', note: '先看这个' });
    const plan = docs.find((x) => x.id !== null)!;
    assert.deepEqual([plan.where, plan.title, plan.note, plan.by, plan.missing], ['docs/方案.md', '方案', '先看这个', '用户', false]);
    assert.equal((await projectDocScope(user, d.id, plan.path)).cwd, workDir);
    await projectDocScope(user, d.id, path.join(workDir, '.tw-project/性能 记录.md'));
    await assert.rejects(() => projectDocScope(makeUser(), d.id, plan.path), /无权/);
    for (const f of ['secret.txt', '.tw-project/VAULT.md', '.tw-project/BOARD.md', '../x', '/etc/passwd', 'docs/../secret.txt']) await assert.rejects(() => projectDocScope(user, d.id, path.resolve(workDir, f)), /不在看板上/);
    await assert.rejects(() => addProjectDoc(user, d.id, { path: 'none.md' }), /没有找到文件/);
    await assert.rejects(() => addProjectDoc(user, d.id, { path: '.tw-project/VAULT.md' }), /别的看板/);
    await assert.rejects(() => addProjectDoc(user, d.id, { path: 'docs' }), /没有找到文件/);
    await assert.rejects(() => listProjectDocs(makeUser(), d.id), /无权/);

    const info = q.sessionById.get(d.members[1].sessionId!)!;
    await agentDoc(info, 'add', { path: path.join(workDir, 'docs/方案.md'), title: '总方案', note: '' });
    docs = await listProjectDocs(user, d.id);
    assert.deepEqual(docs.filter((x) => x.id !== null).map((x) => [x.title, x.note]), [['总方案', '先看这个']], 'updated, not twice');
    assert.match((await agentDoc(info, 'list')).text, /docs\/方案\.md\t总方案\t先看这个/);
    fs.rmSync(path.join(workDir, 'docs/方案.md'));
    docs = await listProjectDocs(user, d.id);
    assert.equal(docs.at(-1)!.missing, true);
    await agentDoc(info, 'del', { path: 'docs/方案.md' });
    await assert.rejects(() => removeProjectDoc(user, d.id, plan.id!), /不在看板上/);
    await assert.rejects(() => projectDocScope(user, d.id, plan.path), /不在看板上/);
    assert.equal((await listProjectDocs(user, d.id)).length, 1);
    const told = (n: number) => (db.prepare('select text from agent_mail where to_id = ?').get(d.members[n].sessionId) as { text: string }).text;
    assert.match(told(1), /文档看板由你维护/);
    assert.ok(!/文档看板由你维护/.test(told(0)));
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('alarms: the time is that of the machine, once or on days of the week', () => {
  const utc = (s: string) => Date.parse(`${s}:00Z`);
  // 18:57 in Tokyo is 17:57 in Beijing: seven there is the next morning
  const now = utc('2026-12-30T09:57');
  assert.equal(nextTime('07:00', '', 480, now), utc('2026-12-30T23:00'));
  assert.equal(nextTime('18:00', '', 480, now), utc('2026-12-30T10:00'));
  assert.equal(nextTime('17:57', '', 480, now), utc('2026-12-31T09:57'), 'not this very minute again');
  // 2026-12-30 is a Wednesday
  assert.equal(nextTime('07:00', '3', 480, now), utc('2027-01-05T23:00'));
  assert.equal(nextTime('18:00', '3', 480, now), utc('2026-12-30T10:00'));
  assert.equal(nextTime('07:00', '12345', 480, utc('2027-01-01T01:00')), utc('2027-01-03T23:00'));
  assert.deepEqual(parseWhen('7:00', '', 480, now), { time: '07:00', at: utc('2026-12-30T23:00') });
  assert.deepEqual(parseWhen('01-02 07:00', '', 480, now), { time: '07:00', at: utc('2027-01-01T23:00') });
  assert.deepEqual(parseWhen('+30m', '', 480, now), { time: '18:27', at: now + 1800_000 });
  assert.deepEqual(parseWhen('+2h', '', 480, now), { time: '19:57', at: now + 7200_000 });
  for (const bad of ['25:00', '7点', '', '02-30 07:00', '12-30 07:00', '2028-12-31 07:00', '+0m']) assert.throws(() => parseWhen(bad, '', 480, now), undefined, bad);
  assert.throws(() => parseWhen('+30m', '1234567', 480, now), /几点几分/);
});

test('alarms: the lead sets them for anybody, others for themselves; each goes off once and falls to the lead', async () => {
  installMockSessions();
  const user = makeUser();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-proj-alarm-'));
  try {
    const d = await createProject(user, {
      name: '闹钟',
      hostId: localHostId,
      cwd: workDir,
      members: [
        { roleKey: 'pm', roleTitle: '经理', agent: 'claude', lead: true },
        { roleKey: 'dev', roleTitle: '开发', agent: 'claude', useWorktree: false },
      ],
    });
    const mem = (t: string) => getProjectDetail(user, d.id).members.find((m) => m.roleTitle === t)!;
    const row = (t: string) => q.sessionById.get(mem(t).sessionId!)!;
    db.prepare('update sessions set agent_mail = 1 where owner_id = ?').run(user.id);
    const [boss, dev] = [row('经理'), row('开发')];
    const got = (id: number) => (db.prepare("select text from agent_mail where to_id = ? and text like '【定时任务】%' order by rowid").all(id) as { text: string }[]).map((x) => x.text);
    const list = async () => (await listProjectAlarms(user, d.id)).alarms;

    assert.match((await agentAlarm(boss, 'add', { when: '07:00', text: '开始下载', to: '开发', days: 'daily' })).text, /每天 07:00.*「开发」/);
    await agentAlarm(dev, 'add', { when: '+30m', text: '看结果' });
    await assert.rejects(() => agentAlarm(dev, 'add', { when: '+30m', text: 'x', to: '经理' }), /只能给自己/);
    await assert.rejects(() => agentAlarm(boss, 'add', { when: '+30m', text: ' ' }), /要做什么/);
    await addProjectAlarm(user, d.id, { when: '+30m', text: '我定的', memberId: mem('开发').id });
    assert.deepEqual((await list()).map((a) => [a.to, a.by]).sort(), [['开发', '开发'], ['开发', '用户'], ['开发', '经理']].sort());
    await assert.rejects(() => listProjectAlarms(makeUser(), d.id), /无权访问/);

    const daily = (await list()).find((a) => a.days)!;
    assert.equal(runAlarms(Date.now()), 0);
    // paused: held back
    const soon = Date.now() + 31 * 60_000;
    db.prepare('update project_alarms set next_at = ? where id = ?').run(soon + 86400_000 * 2, daily.id);
    db.prepare("update projects set status = 'paused' where id = ?").run(d.id);
    assert.equal(runAlarms(soon), 0);
    db.prepare("update projects set status = 'active' where id = ?").run(d.id);
    assert.equal(runAlarms(soon), 2);
    assert.equal(runAlarms(soon), 0, 'only once');
    assert.equal(got(dev.id).length, 2);
    assert.deepEqual((await list()).filter((a) => !a.days).map((a) => [a.on, a.nextAt, a.lastErr]), [[false, 0, ''], [false, 0, '']]);

    // again tomorrow, late when the server was off, not at all when much too late
    db.prepare('update project_alarms set next_at = ? where id = ?').run(soon - 40 * 60_000, daily.id);
    assert.equal(runAlarms(soon), 1);
    assert.match(got(dev.id)[2], /每天 07:00 到了（晚了 40 分钟[^]*开始下载[^]*tw alarm del/);
    assert.ok((await list()).find((a) => a.id === daily.id)!.nextAt > soon);
    db.prepare('update project_alarms set next_at = ? where id = ?').run(soon - 13 * 3600_000, daily.id);
    assert.equal(runAlarms(soon), 0);
    assert.equal((await list()).find((a) => a.id === daily.id)!.lastErr, '错过了');

    // one every so often to a member that has ended: not kept waiting for it to get idle, and it says why
    await addProjectAlarm(user, d.id, { every: 30, text: '看一眼', memberId: mem('开发').id } as any);
    const ev = (await list()).find((a) => a.every)!;
    const n = got(dev.id).length;
    assert.equal(runAlarms(ev.nextAt, () => 'busy'), 0);
    assert.equal((await list()).find((a) => a.id === ev.id)!.nextAt, ev.nextAt, '在忙就等着');
    assert.equal(runAlarms(ev.nextAt, () => 'dead'), 0);
    assert.match((await list()).find((a) => a.id === ev.id)!.lastErr, /已退出，没有发/);
    assert.ok((await list()).find((a) => a.id === ev.id)!.nextAt > ev.nextAt);
    assert.equal(got(dev.id).length, n);
    db.prepare('delete from project_alarms where id = ?').run(ev.id);

    // off and on, changed; its member gone, the lead gets it
    await updateProjectAlarm(user, d.id, daily.id, { on: false });
    assert.equal((await list()).find((a) => a.id === daily.id)!.on, false);
    await assert.rejects(() => agentAlarm(dev, 'del', { id: '999' }), /没有定时任务/);
    const ed = (await updateProjectAlarm(user, d.id, daily.id, { when: '08:30', days: '1,3', text: '改了' })).alarms.find((a) => a.id === daily.id)!;
    assert.deepEqual([ed.on, ed.time, ed.days, ed.text], [true, '08:30', '13', '改了']);
    await removeProjectMember(user, d.id, mem('开发').id);
    assert.equal((await list()).find((a) => a.id === daily.id)!.to, '经理');
    db.prepare('update project_alarms set next_at = 1000 + ? where id = ?').run(Date.now(), daily.id);
    assert.equal(runAlarms(Date.now() + 2000), 1);
    assert.match(got(boss.id)[0], /已离队/);
    await agentAlarm(boss, 'off', { id: `#${daily.id}` });
    await removeProjectAlarm(user, d.id, daily.id);
    assert.ok(!(await list()).some((a) => a.id === daily.id));

    // every so often: only when its member is idle, and not all at once afterwards
    const idle = () => 'idle' as const;
    for (const a of await list()) await removeProjectAlarm(user, d.id, a.id);
    const every = (await addProjectAlarm(user, d.id, { every: 30, patrol: true })).alarms.find((a) => a.every)!;
    assert.deepEqual([every.to, every.every, every.patrol, every.time, every.days], ['经理', 30, true, '', '']);
    const t0 = every.nextAt + 1000;
    const sent = got(boss.id).length;
    assert.equal(runAlarms(t0, idle), 0, 'no task');
    const patrol = async () => (await list()).find((a) => a.id === every.id)!;
    assert.match((await patrol()).lastErr, /没有任务在进行/);
    // only while something is being worked on
    const taskNo = () => (db.prepare('select max(id) id from project_tasks where project_id = ?').get(d.id) as { id: number }).id;
    createTask(user, d.id, { title: '以后做' });
    const todo = taskNo();
    assert.equal(runAlarms(t0 + 31 * 60_000, idle), 0, 'only to do');
    updateTask(user, d.id, todo, { status: 'blocked' });
    assert.equal(runAlarms(t0 + 62 * 60_000, idle), 0, 'only blocked');
    assert.deepEqual([(await patrol()).sent, (await patrol()).on, got(boss.id).length], [0, true, sent], 'not counted, still on');
    updateTask(user, d.id, todo, { status: 'review' });
    assert.equal(runAlarms(t0 + 93 * 60_000, idle), 1, 'waiting to be checked');
    assert.equal((await patrol()).lastErr, '');
    assert.match(got(boss.id).at(-1)!, /\[待验收\] 以后做/);
    updateTask(user, d.id, todo, { status: 'todo' });
    createTask(user, d.id, { title: '卡住的', status: 'blocked' });
    createTask(user, d.id, { title: '活', status: 'doing' });
    const t1 = t0 + 124 * 60_000;
    assert.equal(runAlarms(t1, () => 'busy'), 0);
    assert.equal(runAlarms(t1 + 14 * 3600_000, idle), 1, 'never too late');
    assert.equal((await list()).find((a) => a.id === every.id)!.nextAt, t1 + 14 * 3600_000 + 30 * 60_000);
    assert.equal(got(boss.id).length, sent + 2);
    assert.match(got(boss.id).at(-1)!, /每 30 分钟一次，巡查进度：\n成员：经理 [^]*\[进行中\] 活（未指派）\n另有待办 1 项，阻塞 1 项。[^]*简短确认[^]*tw alarm del/);
    assert.doesNotMatch(got(boss.id).at(-1)!, /以后做|卡住的/);
    // for what follows: one open task, as before
    for (const t of db.prepare('select id, title from project_tasks where project_id = ?').all(d.id) as { id: number; title: string }[]) if (['以后做', '卡住的', '活'].includes(t.title)) updateTask(user, d.id, t.id, { status: t.title === '活' ? 'todo' : 'done' });
    const was = (await list()).find((a) => a.id === every.id)!.nextAt;
    assert.equal((await updateProjectAlarm(user, d.id, every.id, { every: 30, patrol: true, text: '看测试' })).alarms.find((a) => a.id === every.id)!.nextAt, was, 'keeps its pace');
    await assert.rejects(() => updateProjectAlarm(user, d.id, every.id, { patrol: false, text: '' }), /要做什么/);
    const daily2 = (await updateProjectAlarm(user, d.id, every.id, { every: 0, when: '09:00', days: 'daily', patrol: true })).alarms.find((a) => a.id === every.id)!;
    assert.deepEqual([daily2.every, daily2.time, daily2.days, daily2.patrol], [0, '09:00', '1234567', true]);
    await assert.rejects(() => agentAlarm(boss, 'add', { every: '1m', text: 'x' }), /5 分钟/);
    await assert.rejects(() => agentAlarm(boss, 'add', { every: '30m', when: '07:00', text: 'x' }), /不用再写/);
    assert.match((await agentAlarm(boss, 'add', { every: '2h', patrol: '1' })).text, /每 2 小时，下次.*巡查进度/);
    assert.match((await agentAlarm(boss, 'list')).text, /每 2 小时\t给 经理\t下次.*巡查进度/);

    // when something happens: once each time it begins
    for (const a of await list()) await removeProjectAlarm(user, d.id, a.id);
    const dev2 = (await addProjectMember(user, d.id, { roleKeys: ['dev'], roleTitle: '开发二', agent: 'claude', useWorktree: false })).members.find((m) => m.roleTitle === '开发二')!;
    db.prepare('update sessions set agent_mail = 1 where owner_id = ?').run(user.id);
    const world = { err: {} as Record<number, string>, stats: parseStats(''), st: 'idle' as any, left: 50 as number | null };
    const look = {
      statusOf: () => world.st,
      errorOf: (id: number) => world.err[id] ?? '',
      stats: async () => world.stats,
      quota: async () => {
        if (world.left === null) throw new Error('查询太频繁');
        return [{ window: 'week' as const, label: '本周', left: world.left, resetsAt: '2027-01-03T00:00:00Z' }, { window: '5h' as const, label: '5 小时', left: 95, resetsAt: null }];
      },
    };
    const conds = () => (db.prepare("select text from agent_mail where to_id = ? and text like '【条件触发】%' order by rowid").all(boss.id) as { text: string }[]).map((x) => x.text);
    // an API error: every so often to the one that stopped, until it has recovered
    const min = 60_000;
    const t = Date.now();
    const plain = (id: number) => (db.prepare("select count(*) n from agent_mail where to_id = ? and text = '继续'").get(id) as { n: number }).n;
    const arrived = () => db.prepare("update agent_mail set status = 'sent' where status = 'queued' and to_id in (select session_id from project_members where project_id = ?)").run(d.id);
    assert.match((await agentAlarm(boss, 'add', { onError: 'any' })).text, /有成员遇到 API 错误时每 30 分钟一次，直到恢复，发给出错的成员自己/);
    await assert.rejects(() => agentAlarm(boss, 'add', { onError: '没这人', text: 'x' }), /没这人/);
    await assert.rejects(() => agentAlarm(row('开发二'), 'add', { onError: 'any' }), /只能给自己/);
    const D2 = dev2.sessionId!;
    arrived();
    world.err[D2] = 'API Error: 529';
    assert.equal(await runConditions(false, look, t), 0);
    assert.equal(await runConditions(false, look, t + 29 * min), 0);
    assert.equal(await runConditions(false, look, t + 30 * min), 1);
    assert.deepEqual([plain(D2), plain(boss.id)], [1, 0]);
    assert.match((await list())[0].now, /开发二正出错，已发 1 次/);
    assert.equal(await runConditions(false, look, t + 60 * min), 0, 'the last one is not delivered yet');
    arrived();
    world.err = {};
    world.st = 'busy';
    assert.equal(await runConditions(false, look, t + 61 * min), 0);
    world.err[D2] = 'API Error: 529';
    assert.equal(await runConditions(false, look, t + 62 * min), 1, 'tried again, the same trouble');
    arrived();
    // one that names it and one for all: just one of them speaks
    const two = (await addProjectAlarm(user, d.id, { cond: { kind: 'error', memberId: dev2.id, every: 30, self: true }, text: '接着做' })).alarms;
    const named = two.find((x) => x.text === '接着做')!;
    const both = (id: number) => (db.prepare("select text from agent_mail where to_id = ? and text in ('继续', '接着做') order by rowid").all(id) as { text: string }[]).map((x) => x.text);
    const had = both(D2).length;
    for (let i = 93; i <= 153; i++) {
      await runConditions(false, look, t + i * min);
      arrived();
    }
    assert.deepEqual(both(D2).slice(had), ['接着做', '接着做'], '一次错误每 30 分钟只发一遍，按指定成员的那条');
    await removeProjectAlarm(user, d.id, named.id);
    world.err = {};
    world.st = 'idle';
    await runConditions(false, look, t + 154 * min);
    assert.equal((await list())[0].now, '');
    world.err[boss.id] = 'API Error: 500';
    assert.equal(await runConditions(false, look, t + 155 * min), 0, 'from the start again');
    assert.equal(await runConditions(false, look, t + 185 * min), 1);
    assert.equal(plain(boss.id), 1, 'the lead too');
    world.err = {};
    await runConditions(false, look, t + 186 * min);
    arrived();
    // to somebody else, just once
    await addProjectAlarm(user, d.id, { cond: { kind: 'error', memberId: dev2.id, every: 0 }, text: '看一下' });
    world.err[D2] = 'API Error: 529';
    assert.equal(await runConditions(false, look, t + 187 * min), 1);
    arrived();
    assert.match(conds()[0], /「开发二」遇到 API 错误（API Error: 529）：\n看一下/);
    world.err[D2] = 'API Error: 529';
    assert.equal(await runConditions(false, look, t + 188 * min), 0);
    world.err = {};

    // a number of times, then it stops
    for (const x of await list()) await removeProjectAlarm(user, d.id, x.id);
    const thrice = (await addProjectAlarm(user, d.id, { every: 30, times: 2, text: '数数' })).alarms[0];
    assert.equal(runAlarms(thrice.nextAt, idle) + runAlarms(thrice.nextAt + 31 * min, idle) + runAlarms(thrice.nextAt + 62 * min, idle), 2);
    assert.deepEqual((await list()).map((x) => [x.on, x.sent, x.max]), [[false, 2, 2]]);
    assert.match((await agentAlarm(boss, 'list')).text, /已发完 2 次/);
    assert.deepEqual((await updateProjectAlarm(user, d.id, thrice.id, { on: true })).alarms.map((x) => [x.on, x.sent]), [[true, 0]]);
    await assert.rejects(() => addProjectAlarm(user, d.id, { when: '+30m', times: 2, text: 'x' }), /不用写次数/);
    await removeProjectAlarm(user, d.id, thrice.id);
    await agentAlarm(boss, 'add', { onError: 'any', times: '1' });
    world.err[D2] = 'API Error: 529';
    for (const m of [200, 230, 260, 290]) await runConditions(false, look, t + m * min), arrived();
    assert.match((await list())[0].now, /已发 [12]\/1 次/);
    world.err = {};
    for (const x of await list()) await removeProjectAlarm(user, d.id, x.id);

    // the ready-made ones: once it lasts, once each time
    const n0 = conds().length;
    const st = (avail: number, ccd: number) => parseStats(`DF /dev/a 500000000 1 ${avail * 1024 * 1024} 1% /\nTEMP cpu 108000 Tctl\nTEMP cpu ${ccd}000 Tccd1\nMEM MemTotal: 1000 kB\nMEM MemAvailable: 300 kB`);
    assert.equal(st(1, 58).temps.cpu, 58, "not the fans' figure");
    await agentAlarm(boss, 'add', { what: 'disk', value: '50GB', text: '清理' });
    await agentAlarm(boss, 'add', { what: 'cputemp', text: '降温' });
    await agentAlarm(boss, 'add', { what: 'gpufree', text: '跑' });
    await assert.rejects(() => agentAlarm(boss, 'add', { what: 'moon', text: 'x' }), /没有「moon」/);
    await assert.rejects(() => agentAlarm(boss, 'add', { what: 'mem', value: '200', text: 'x' }), /1 到 99/);
    world.stats = st(60, 58);
    assert.equal(await runConditions(true, look, t), 0);
    assert.deepEqual((await list()).map((x) => x.now), ['/ 剩 60 GB', '现在 58°C', '没有读到显卡']);
    world.stats = st(40, 90);
    assert.equal(await runConditions(true, look, t + min), 1, 'the heat has to last');
    assert.equal(await runConditions(true, look, t + 2 * min), 1);
    assert.match(conds()[n0], /硬盘 \/ 只剩 40 GB。请现在做：\n清理/);
    assert.match(conds()[n0 + 1], /CPU 温度 90°C/);
    world.stats = st(60, 58);
    await runConditions(true, look, t + 3 * min);
    world.stats = st(40, 58);
    assert.equal(await runConditions(true, look, t + 4 * min), 0, 'up and down around the limit');
    world.stats = st(60, 58);
    await runConditions(true, look, t + 5 * min);
    await runConditions(true, look, t + 16 * min);
    world.stats = st(40, 58);
    assert.equal(await runConditions(true, look, t + 17 * min), 1);
    for (const x of await list()) await removeProjectAlarm(user, d.id, x.id);
    const task = createTask(user, d.id, { title: '难题', assigneeMemberId: dev2.id });
    for (const what of ['idle', 'blocked', 'alldone', 'dead']) await agentAlarm(boss, 'add', { what, text: what });
    assert.equal(await runConditions(false, look, t), 0);
    assert.equal(await runConditions(false, look, t + 31 * min), 1);
    assert.match(conds().at(-1)!, /「开发二」空闲超过 30 分钟，还有 1 项任务没做完/);
    db.prepare("update project_tasks set status = 'blocked' where id = ?").run(task.id);
    assert.equal(await runConditions(false, look, t + 32 * min), 1);
    assert.match(conds().at(-1)!, /「难题」受阻/);
    db.prepare("update project_tasks set status = 'done' where project_id = ?").run(d.id);
    assert.equal(await runConditions(false, look, t + 33 * min), 1);
    assert.match(conds().at(-1)!, /项任务全部完成/);
    world.st = 'dead';
    await runConditions(false, look, t + 34 * min);
    assert.equal(await runConditions(false, look, t + 35 * min), 1);
    world.st = 'idle';
    void task;
    for (const x of await list()) await removeProjectAlarm(user, d.id, x.id);
    const q0 = conds().length;

    assert.match((await agentAlarm(boss, 'add', { quota: 'claude', below: '20%', text: '存进度' })).text, /Claude 额度剩余低于 20% 时/);
    await addProjectAlarm(user, d.id, { cond: { kind: 'quota', agent: 'claude', window: 'week', op: 'above', pct: 90 }, text: '继续干' });
    for (const b of [{ quota: 'claude' }, { quota: 'gpt', below: '20' }, { quota: 'claude', below: '0' }, { quota: 'claude', below: '20', when: '07:00' }]) await assert.rejects(() => agentAlarm(boss, 'add', { ...b, text: 'x' }));
    world.left = 95;
    assert.equal(await runConditions(true, look), 0, 'full from the start is not coming back');
    world.left = 18;
    assert.equal(await runConditions(false, look), 0, 'not read this time');
    assert.equal(await runConditions(true, look), 1);
    assert.match(conds()[q0], /Claude 的额度（本周）只剩 18%，\d\d-\d\d \d\d:\d\d 重置。请现在做：\n存进度/);
    world.left = null;
    assert.equal(await runConditions(true, look), 0);
    assert.match((await agentAlarm(boss, 'list')).text, /查询太频繁/);
    world.left = 17;
    assert.equal(await runConditions(true, look), 0, 'still the same');
    world.left = 100;
    assert.equal(await runConditions(true, look), 1);
    assert.match(conds()[q0 + 1], /恢复到 100%[^]*继续干/);
    const back = (await list()).find((a) => a.cond?.kind === 'quota' && a.cond.op === 'above')!;
    assert.equal(back.now, '现在剩 100%');
    const timed = (await updateProjectAlarm(user, d.id, back.id, { cond: null, every: 0, days: '', when: '+30m' })).alarms.find((a) => a.id === back.id)!;
    assert.deepEqual([timed.cond, timed.on, timed.nextAt > Date.now()], [null, true, true]);
    assert.equal(runAlarms(Date.now(), idle), 0, 'conditions have no time');

    // a lead from before hears of it once
    const told = () => (db.prepare("select count(*) n from agent_mail where to_id = ? and text like '新功能%'").get(boss.id) as { n: number }).n;
    tellAlarms();
    assert.equal(told(), 0, 'its instructions said so');
    db.prepare("update project_members set told = '{\"goal\":\"\"}' where session_id = ?").run(boss.id);
    tellAlarms();
    tellAlarms();
    assert.equal(told(), 1);
    // only said in other words by now: it knows
    const knows = () => JSON.parse((db.prepare('select told from project_members where session_id = ?').get(boss.id) as { told: string }).told);
    const setTold = (o: object) => db.prepare('update project_members set told = ? where session_id = ?').run(JSON.stringify(o), boss.id);
    setTold({ goal: knows().goal, alarm: '旧的说法', every: '旧的说法', cond: '旧的说法' });
    tellAlarms();
    assert.equal(told(), 1, '措辞变了不发');
    // from before it was noted: its instructions, in the words of then
    setTold({});
    db.prepare("update project_members set told = '' where session_id = ?").run(boss.id);
    db.prepare("update agent_mail set text = replace(text, '可以定闹钟', '你能设闹钟') where to_id = ?").run(boss.id);
    db.prepare("update agent_mail set status = 'sent' where to_id = ? and text like '%你已加入多 Agent 协作项目%'").run(boss.id);
    tellAlarms();
    assert.equal(told(), 1, '旧说明里已经有这些命令');
    setTold({ goal: '', alarm: '旧的说法', every: '旧的说法', cond: '旧的说法', 'cond#v': '0' });
    tellAlarms();
    tellAlarms();
    assert.equal(told(), 2, '功能有了新版本，说一次');
    const said = db.prepare("select text from agent_mail where to_id = ? and text like '新功能%' order by rowid desc limit 1").get(boss.id) as { text: string };
    assert.ok(said.text.includes('--on-error') && !said.text.includes('--patrol'), '只说变了的那项');
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('uploads: plain names only, into .tw-project/docs, nothing overwritten unasked, and only those can be deleted', async () => {
  assert.equal(uploadName('../../etc/passwd'), 'passwd');
  assert.equal(uploadName('C:\\Users\\x\\报告 终稿.docx'), '报告 终稿.docx');
  assert.equal(uploadName('..'), 'file');
  assert.equal(uploadName('.bashrc'), 'bashrc');
  assert.equal(uploadName('a\n\tb\0:*?"<>|.txt'), 'ab_______.txt');
  assert.equal(uploadName('e\u0301.png'), '\u00e9.png', 'as other systems write it, not as macOS does');
  assert.equal(uploadName('照\u202egnp.exe'), '照gnp.exe');
  const long = uploadName('长'.repeat(300) + '.xlsx');
  assert.ok(Buffer.byteLength(long) <= 200 && long.endsWith('长.xlsx'));

  installMockSessions();
  const user = makeUser();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tw up'load-"));
  const dir = path.join(workDir, '.tw-project/docs');
  const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8');
  const up = (name: string, text: string, same: '' | 'replace' | 'keep' = '', who = user) => uploadProjectDoc(who, d.id, name, Buffer.from(text), same);
  const d = await createProject(user, { name: '上传', hostId: localHostId, cwd: workDir, members: [{ roleKey: 'pm', roleTitle: '经理', agent: 'claude' }] });
  try {
    await docsSettled();
    const mails = () => (db.prepare('select count(*) n from agent_mail').get() as { n: number }).n;
    const before = mails();
    assert.deepEqual(await checkUpload(user, d.id, '../图 $(id)`x`.png'), { name: '图 $(id)`x`.png', exists: false });
    const first = await up('../图 $(id)`x`.png', 'one');
    assert.equal(first.path, path.join(dir, '图 $(id)`x`.png'));
    assert.equal(read('图 $(id)`x`.png'), 'one');
    assert.deepEqual(first.docs.map((x) => [x.title, x.uploaded]), [['图 $(id)`x`.png', true]], 'a picture too, without anyone putting it there');
    assert.equal(read('.gitignore'), '*\n');
    assert.equal(mails(), before, 'nobody is told');

    // the same name again
    await up('a.tar.gz', '1');
    assert.equal((await checkUpload(user, d.id, 'a.tar.gz')).exists, true);
    await assert.rejects(() => up('a.tar.gz', '2'), (e: any) => e.status === 409);
    assert.equal(read('a.tar.gz'), '1');
    assert.equal((await up('a.tar.gz', '2', 'keep')).path, path.join(dir, 'a.tar-2.gz'));
    await up('a.tar.gz', '3', 'keep');
    assert.deepEqual([read('a.tar.gz'), read('a.tar-2.gz'), read('a.tar-3.gz')], ['1', '2', '3']);
    const rows = (await up('a.tar.gz', '4', 'replace')).docs;
    assert.equal(read('a.tar.gz'), '4');
    assert.equal(rows.filter((x) => x.path.endsWith('/a.tar.gz')).length, 1);
    fs.mkdirSync(path.join(dir, 'sub'));
    await assert.rejects(() => up('sub', 'x'), /同名/);
    await assert.rejects(() => up('sub', 'x', 'replace'));
    assert.deepEqual(fs.readdirSync(path.join(dir, 'sub')), []);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('.up')), [], 'nothing half done is left');

    // other people, and other files
    const stranger = makeUser();
    await assert.rejects(() => up('x.txt', 'x', '', stranger), /无权/);
    await assert.rejects(() => checkUpload(stranger, d.id, 'x.txt'), /无权/);
    await assert.rejects(() => removeProjectDoc(stranger, d.id, rows[0].id!, true), /无权/);
    fs.writeFileSync(path.join(workDir, 'mine.md'), 'keep me');
    const mine = (await addProjectDoc(user, d.id, { path: 'mine.md' })).find((x) => x.where === 'mine.md')!;
    assert.equal(mine.uploaded, false);
    await assert.rejects(() => removeProjectDoc(user, d.id, mine.id!, true), /只能删除在这里上传/);
    assert.ok(fs.existsSync(path.join(workDir, 'mine.md')));
    db.prepare('update project_docs set added_by = ? where id = ?').run('用户上传', mine.id);
    await assert.rejects(() => removeProjectDoc(user, d.id, mine.id!, true), /只能删除在这里上传/, 'outside the folder, whatever the row says');
    assert.ok(fs.existsSync(path.join(workDir, 'mine.md')));
    const gone = rows.find((x) => x.path.endsWith('/a.tar.gz'))!;
    await removeProjectDoc(user, d.id, gone.id!, true);
    assert.ok(!fs.existsSync(gone.path));

    // the folder is a link to somewhere else
    fs.rmSync(dir, { recursive: true });
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-else-'));
    fs.symlinkSync(elsewhere, dir);
    await assert.rejects(() => up('x.txt', 'x'), /链接/);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    fs.rmSync(elsewhere, { recursive: true });
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("自动继续 of a session's own rests while it is in a project, and is as it was when it leaves", async () => {
  installMockSessions();
  const user = makeUser();
  const own = { enabled: true, intervalMin: 7, prompt: '接着干', maxRetries: 3 };
  /** One stopped at an API error, with a sending of its own planned. */
  const stopped = (name: string) => {
    const s = makeDirectSession(user.id, name);
    q.setAutoContinue.run(JSON.stringify(own), s.id);
    const l = new LiveSession(q.sessionById.get(s.id)!);
    (l as any).stream = { close() {} };
    l.status = 'idle';
    setLiveForTest(l);
    l.handleAutoContinue('idle', 'API Error: 529');
    assert.ok(l.autoContinueState().nextAt, '单独会话：已排好');
    return l;
  };
  const kept = (l: LiveSession) => JSON.parse(q.sessionById.get(l.row.id)!.auto_continue);
  const off = async (l: LiveSession, what: string) => {
    let st = l.autoContinueState();
    assert.deepEqual([st.nextAt, st.enabled, st.inProject, st.apiError], [null, false, true, 'API Error: 529'], what);
    l.handleAutoContinue('idle', 'API Error: 529 again');
    st = l.autoContinueState();
    assert.deepEqual([st.nextAt, st.apiError], [null, 'API Error: 529 again'], `${what}：再出错也不排，仍看得到错误`);
    assert.equal(await l.fireAutoContinue(), false);
    assert.equal(updateSessionAutoContinue(l.row.id, { enabled: false, prompt: '改掉' }), null);
    assert.deepEqual(kept(l), own, `${what}：原来的设置没动`);
    l.handleAutoContinue('idle', 'API Error: 529');
  };
  const back = (l: LiveSession, what: string) => {
    const st = l.autoContinueState();
    assert.deepEqual([st.enabled, st.intervalMin, st.prompt, st.maxRetries, st.inProject, st.attempts], [true, 7, '接着干', 3, false, 0], what);
    assert.ok(st.nextAt! > Date.now() + 6 * 60_000, `${what}：从头等一个间隔`);
  };
  const [lead, dev, next] = ['负责', '开发', '接班'].map(stopped);
  try {
    // with a new project, as an added member, in another's place
    const p = await createProject(user, { name: '进出', hostId: localHostId, cwd: '/tmp', members: [{ roleKey: 'pm', roleTitle: '负责人', sessionId: lead.row.id, lead: true }] });
    await off(lead, '新建项目');
    const team = await addProjectMember(user, p.id, { roleKeys: ['dev'], roleTitle: '开发', sessionId: dev.row.id });
    await off(dev, '拉进团队');
    const seat = team.members.find((m) => m.roleTitle === '开发')!.id;
    await replaceProjectMember(user, p.id, seat, next.row.id);
    await off(next, '接替');
    back(dev, '被接替');

    // the page says whether an alarm sees to it
    const said: (boolean | undefined)[] = [];
    next.on('state', (s: any) => said.push(s.autoContinue.alarmSet));
    const forLead = (await addProjectAlarm(user, p.id, { cond: { kind: 'error', memberId: p.members[0].id, every: 30, self: true }, text: '继续' })).alarms[0];
    assert.equal(said.at(-1), false, '只管别人的不算');
    await updateProjectAlarm(user, p.id, forLead.id, { cond: { kind: 'error', memberId: 0, every: 30, self: true } });
    assert.equal(said.at(-1), true);
    await updateProjectAlarm(user, p.id, forLead.id, { on: false });
    assert.equal(said.at(-1), false, '停用的不算');

    await removeProjectMember(user, p.id, seat);
    back(next, '离队');

    // due, and waiting for its turn to type, when it is taken into the team again
    let typed = 0;
    let turn = () => {};
    Object.assign(next as any, { screen: { flush: async () => {}, analyze: () => ({ status: 'idle', apiError: 'API Error: 529' }), hasPromptInput: () => false, dispose() {} }, clearPromptInput: async () => void typed++, transcriptPath: async () => null });
    const before = next.serializeInput(undefined, () => new Promise<void>((r) => (turn = r)));
    await new Promise((r) => setTimeout(r, 5));
    const due = next.fireAutoContinue();
    await new Promise((r) => setTimeout(r, 20));
    await addProjectMember(user, p.id, { roleKeys: ['dev'], roleTitle: '回来', sessionId: next.row.id });
    turn();
    await before;
    assert.deepEqual([await due, typed], [false, 0], '正要发的那次也不发了');
    (next as any).screen = null;
    await deleteProject(user, p.id);
    back(lead, '项目删除');
  } finally {
    for (const l of [lead, dev, next]) l.stop();
    setProjectSessionOpsForTest();
  }
});

test('several projects in one directory: each has a folder of its own, decided once, and sees and writes only that', async () => {
  installMockSessions();
  const user = makeUser();
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), 'tw same-')));
  const workDir = path.join(base, 'work');
  fs.mkdirSync(workDir);
  fs.symlinkSync(workDir, path.join(base, 'link'));
  spawnSync('git', ['init', '-q', workDir]);
  const make = (name: string, cwd: string, hostId = localHostId) => createProject(user, { name, goal: `${name}的目标`, hostId, cwd, members: [{ roleKey: 'pm', roleTitle: '经理', agent: 'claude' }] });
  const at = (...f: string[]) => path.join(workDir, ...f);
  const text = (...f: string[]) => fs.readFileSync(at(...f), 'utf8');
  const dirOf = (id: number) => q.projectById.get(id)!.doc_dir;
  const where = async (id: number) => (await listProjectDocs(user, id)).map((d) => d.where).sort();
  const mails = (sid: number) => (db.prepare('select text from agent_mail where to_id = ? order by rowid').all(sid) as { text: string }[]).map((m) => m.text);
  try {
    // the same place, however it is written; the same machine, whatever it is called
    const again = Number(db.prepare("insert into hosts (name, kind, address, ssh_user, created_at) values ('也是本机', 'local', '127.0.0.1', '', 1)").run().lastInsertRowid);
    const a = await make('甲', workDir);
    const b = await make('乙', `~/${path.relative(os.homedir(), workDir)}`);
    const c = await make('丙', path.join(base, 'link'));
    const other = await make('别处', base);
    const e = await make('戊', `${workDir}/`);
    assert.deepEqual([a, b, c, other, e].map((p) => dirOf(p.id)), [FIRST, `${FIRST}-${b.id}`, `${FIRST}-${c.id}`, FIRST, `${FIRST}-${e.id}`]);
    db.prepare('update projects set host_id = ? where id = ?').run(again, a.id);
    const f = await make('己', workDir);
    assert.equal(dirOf(f.id), `${FIRST}-${f.id}`);
    db.prepare('update projects set host_id = ? where id = ?').run(localHostId, a.id);
    const [B, C] = [dirOf(b.id), dirOf(c.id)];

    // the three files
    await docsSettled();
    for (const [p, dir] of [[a, FIRST], [b, B], [c, C]] as const) {
      await syncProjectDocs(p.id);
      for (const file of ['PROJECT.md', 'BOARD.md', 'VAULT.md']) assert.ok(text(dir, file).includes(p.name), `${dir}/${file}`);
      assert.ok(text(dir, 'PROJECT.md').includes(`\`${dir}/BOARD.md\``));
      assert.equal(fs.statSync(at(dir, 'VAULT.md')).mode & 0o777, 0o600);
    }
    assert.equal(spawnSync('git', ['-C', workDir, 'status', '--porcelain'], { encoding: 'utf8' }).stdout, '', '都不进 Git');

    // documents: written there, put on the list, uploaded
    fs.writeFileSync(at(FIRST, 'a.md'), '# 甲的');
    fs.writeFileSync(at(B, 'b.md'), '# 乙的');
    fs.writeFileSync(at('plan.md'), '# 方案');
    await addProjectDoc(user, b.id, { path: 'plan.md' });
    const up = await uploadProjectDoc(user, b.id, '图.png', Buffer.from('b'), '');
    await uploadProjectDoc(user, a.id, '图.png', Buffer.from('a'), '');
    assert.equal(up.path, at(B, 'docs/图.png'));
    assert.deepEqual([text(FIRST, 'docs/图.png'), text(B, 'docs/图.png')], ['a', 'b'], '同名也不互相覆盖');
    assert.deepEqual(await where(a.id), [`${FIRST}/a.md`, `${FIRST}/docs/图.png`]);
    assert.deepEqual(await where(b.id), [`${B}/b.md`, `${B}/docs/图.png`, 'plan.md']);
    assert.deepEqual(await where(c.id), []);
    await assert.rejects(() => projectDocScope(user, c.id, at(B, 'b.md')), /不在看板上/);
    for (const dir of [FIRST, B]) await assert.rejects(() => addProjectDoc(user, c.id, { path: `${dir}/VAULT.md` }), /别的看板/);
    const row = (id: number) => q.projectDocs.all(id).find((d) => d.path.endsWith('图.png'))!;
    await removeProjectDoc(user, b.id, row(b.id).id, true);
    assert.deepEqual([fs.existsSync(at(B, 'docs/图.png')), fs.existsSync(at(FIRST, 'docs/图.png'))], [false, true]);

    // what members are told
    const lead = (p: { members: { sessionId: number | null }[] }) => q.sessionById.get(p.members[0].sessionId!)!;
    assert.ok(mails(lead(b).id)[0].includes(`${B}/PROJECT.md`) && !mails(lead(b).id)[0].includes(`- ${FIRST}/`));
    assert.ok(mails(lead(a).id)[0].includes(`${FIRST}/PROJECT.md`) && !mails(lead(a).id)[0].includes('同一目录里还有别的项目'));
    assert.ok((await agentDoc(lead(b), 'list')).text.includes(`写在 ${B}/ 里的`));
    tellFolders();
    assert.equal(mails(lead(b).id).length, 1, '进队时已经说过');

    // the first one goes: the others stay where they are, its files stay, and nobody takes them over
    await deleteProject(user, a.id);
    await settleFolders(true);
    assert.deepEqual([dirOf(b.id), dirOf(c.id)], [B, C]);
    const g = await make('庚', workDir);
    assert.equal(dirOf(g.id), `${FIRST}-${g.id}`);
    assert.equal(text(FIRST, 'a.md'), '# 甲的');
    // an id that is used again does not get what the one before left
    await docsSettled();
    fs.writeFileSync(at(dirOf(g.id), 'g.md'), '# 庚的');
    await deleteProject(user, g.id);
    const h = await make('辛', workDir);
    assert.equal(h.id, g.id);
    assert.equal(dirOf(h.id), `${FIRST}-${h.id}-2`);
    assert.deepEqual(await where(h.id), []);
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('projects that shared a folder: the oldest keeps it and has its files written anew, the others move, and hear of it once', async () => {
  installMockSessions();
  const user = makeUser();
  const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-shared-')));
  const members = [{ roleKey: 'pm' as const, roleTitle: '经理', agent: 'claude' as const }, { roleKey: 'dev' as const, roleTitle: '开发', agent: 'claude' as const, useWorktree: false }];
  const make = (name: string) => createProject(user, { name, hostId: localHostId, cwd: workDir, members });
  const at = (...f: string[]) => path.join(workDir, ...f);
  const count = (sid: number | null) => (db.prepare("select count(*) n from agent_mail where to_id = ? and text like '本项目的文件夹换了%'").get(sid) as { n: number }).n;
  try {
    const [a, b, c] = [await make('一号'), await make('二号'), await make('三号')];
    await docsSettled();
    // as it was before: one folder, last written by the third
    const docs = at(FIRST, 'docs');
    fs.mkdirSync(docs);
    for (const p of [b, c]) fs.rmSync(at(q.projectById.get(p.id)!.doc_dir), { recursive: true });
    for (const f of ['PROJECT.md', 'BOARD.md', 'VAULT.md']) fs.writeFileSync(at(FIRST, f), '三号');
    fs.writeFileSync(at(FIRST, '谁写的.md'), '# 不知道');
    fs.writeFileSync(path.join(docs, '二号传的.png'), 'x');
    fs.writeFileSync(path.join(docs, '都登记了.png'), 'x');
    const put = (id: number, f: string) => q.saveProjectDoc.run({ project_id: id, path: path.join(docs, f), title: '', note: '', added_by: '用户上传', created_at: 1 });
    put(b.id, '二号传的.png');
    put(b.id, '都登记了.png');
    put(c.id, '都登记了.png');
    db.prepare("update projects set doc_dir = '' where id in (?, ?, ?)").run(a.id, b.id, c.id);
    // told of the old one: noted, and (the third's) only by what it was sent
    for (const p of [b, c]) for (const m of p.members) {
      const told = JSON.parse(q.projectMemberById.get(m.id)!.told);
      delete told.files;
      q.setMemberTold.run(p === b ? JSON.stringify(told) : '', m.id);
      db.prepare("update agent_mail set status = 'sent', text = replace(text, ?, ?) where to_id = ?").run(`.tw-project-${p.id}`, FIRST, m.sessionId);
    }
    const before = fs.readdirSync(at(FIRST), { recursive: true }).sort();

    // its machine is away: nothing is decided, and nothing written over
    const away = Number(db.prepare("insert into hosts (name, kind, address, ssh_user, created_at) values ('连不上', 'ssh', '127.0.0.1', '', 1)").run().lastInsertRowid);
    db.prepare('update projects set host_id = ? where id in (?, ?)').run(away, b.id, c.id);
    await assert.rejects(() => settleFolder(b.id));
    await syncProjectDocs(b.id);
    assert.equal(q.projectById.get(b.id)!.doc_dir, '');
    assert.equal(fs.readFileSync(at(FIRST, 'PROJECT.md'), 'utf8'), '三号');
    db.prepare('update projects set host_id = ? where id in (?, ?)').run(localHostId, b.id, c.id);

    await settleFolders(true);
    assert.deepEqual([a, b, c].map((p) => q.projectById.get(p.id)!.doc_dir), [FIRST, `${FIRST}-${b.id}`, `${FIRST}-${c.id}`]);
    for (const p of [a, b, c]) for (const f of ['PROJECT.md', 'BOARD.md', 'VAULT.md']) assert.ok(fs.readFileSync(at(q.projectById.get(p.id)!.doc_dir, f), 'utf8').includes(p.name), `${p.name} ${f}`);
    assert.deepEqual(fs.readdirSync(at(FIRST), { recursive: true }).sort(), before, '旧文件夹里一个没少也没多');

    // whose is not known: the first one's. What another uploaded is still that one's
    const list = async (id: number) => (await listProjectDocs(user, id)).map((d) => [path.basename(d.path), d.uploaded]).sort();
    assert.deepEqual(await list(a.id), [['谁写的.md', false]]);
    assert.deepEqual(await list(b.id), [['二号传的.png', true], ['都登记了.png', true]]);
    const mine = (f: string) => q.projectDocs.all(b.id).find((d) => d.path.endsWith(f))!.id;
    await assert.rejects(() => removeProjectDoc(user, b.id, mine('都登记了.png'), true), /另一个项目/);
    assert.ok(fs.existsSync(path.join(docs, '都登记了.png')));
    await removeProjectDoc(user, b.id, mine('二号传的.png'), true);
    assert.ok(!fs.existsSync(path.join(docs, '二号传的.png')));

    // each member of the two that moved hears of it, once
    tellFolders();
    tellFolders();
    assert.deepEqual([a, b, c].map((p) => p.members.map((m) => count(m.sessionId))), [[0, 0], [1, 1], [1, 1]]);
    // one that had left before, and comes back, too
    await removeProjectMember(user, b.id, b.members[1].id);
    db.prepare("delete from agent_mail where to_id = ? and text like '本项目的文件夹换了%'").run(b.members[1].sessionId);
    await addProjectMember(user, b.id, { sessionId: b.members[1].sessionId!, roleKeys: ['dev'], roleTitle: '开发' }, undefined, true);
    tellFolders();
    tellFolders();
    assert.equal(count(b.members[1].sessionId), 1);
    // decided: not again
    await settleFolders(true);
    assert.equal(q.projectById.get(c.id)!.doc_dir, `${FIRST}-${c.id}`);
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("a folder's name from a project's: safe anywhere, and still readable", () => {
  for (const [raw, name] of [
    ['推理加速重构', '推理加速重构'],
    [' 商城 改版/二期 ', '商城-改版-二期'],
    ['../../etc', 'etc'],
    ['.git', 'git'],
    ['-rf ~', 'rf'],
    ['a$(id)`x`"b\'\n;c', 'a-id-x-b-c'],
    ['v1.2_final', 'v1.2_final'],
    ['🚀🚀', ''],
    ['..', ''],
    ['cafe\u0301', 'café'],
    ['长'.repeat(60), '长'.repeat(40)],
  ]) assert.equal(dirName(raw), name, raw);
});

test('a new project gets a directory of its own, made when it is created: never one that is there, and gone again when that fails', async () => {
  installMockSessions();
  const user = makeUser();
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), 'tw new-')));
  const at = (...f: string[]) => path.join(base, ...f);
  const host = q.hostById.get(localHostId)!;
  const members = [{ roleKey: 'pm' as const, agent: 'claude' as const }, { roleKey: 'dev' as const, agent: 'claude' as const }];
  const make = (name: string, newDir: { parent?: string; name?: string }, hostId = localHostId) => createProject(user, { name, hostId, newDir, members });
  const count = () => ['projects', 'session_folders', 'sessions'].map((t) => (db.prepare(`select count(*) n from ${t}`).get() as { n: number }).n);
  try {
    // looked at: nothing is made
    assert.deepEqual(await lookAtNew(host, { parent: base, name: '商城 改版' }), { path: at('商城-改版') });
    assert.deepEqual(fs.readdirSync(base), []);
    const a = await make('商城 改版', { parent: `~/${path.relative(os.homedir(), base)}/` });
    assert.equal(a.cwd, at('商城-改版'));
    assert.ok(fs.statSync(a.cwd).isDirectory());
    // no branches in there, though a developer has one by default
    assert.deepEqual(a.members.map((m) => [m.worktreeBranch, q.sessionById.get(m.sessionId!)!.cwd]), [['', a.cwd], ['', a.cwd]]);

    // taken: by a folder, a file, or a link to nowhere
    fs.writeFileSync(at('商城-改版-2'), '别人的');
    fs.symlinkSync('/nowhere', at('商城-改版-3'));
    assert.deepEqual(await lookAtNew(host, { parent: base, name: '商城 改版' }), { path: at('商城-改版-4'), taken: '商城-改版' });
    assert.equal((await make('商城 改版', { parent: base })).cwd, at('商城-改版-4'));
    const both = await Promise.all([make('同时', { parent: base }), make('同时', { parent: base })]);
    assert.deepEqual(both.map((p) => p.cwd).sort(), [at('同时'), at('同时-2')]);
    // the folder above is made too; a name that leads elsewhere doesn't
    assert.equal((await lookAtNew(host, { parent: at('x/y'), name: 'z' })).parentMissing, true);
    assert.equal((await make('甲', { parent: at('x/y'), name: '../../z' })).cwd, at('x/y/z'));
    await docsSettled();

    // it can't be made: says why, and nothing is left
    const was = count();
    const there = () => fs.readdirSync(base, { recursive: true }).sort();
    fs.mkdirSync(at('锁住'), { mode: 0o500 });
    const before = there();
    if (process.getuid?.() !== 0) {
      assert.match((await lookAtNew(host, { parent: at('锁住'), name: 'a' })).error!, /没有权限/);
      await assert.rejects(() => make('乙', { parent: at('锁住') }), /没有创建：没有权限/);
      await assert.rejects(() => make('乙', { parent: at('锁住/里面') }), /没有创建：没有权限/);
    }
    await assert.rejects(() => make('乙', { parent: at('商城-改版-2') }), /没有创建：.*不是文件夹/);
    await assert.rejects(() => make('乙', { parent: 'a\nb' }), /不能用的字符/);
    const away = Number(db.prepare("insert into hosts (name, kind, address, ssh_user, created_at) values ('连不上的', 'ssh', '127.0.0.1', '', 1)").run().lastInsertRowid);
    db.prepare('update hosts set port = 1 where id = ?').run(away);
    db.prepare("update users set role = 'admin' where id = ?").run(user.id);
    await assert.rejects(() => createProject(q.userById.get(user.id)!, { name: '丙', hostId: away, newDir: {}, members }), /连不上「连不上的」/);
    assert.deepEqual([count(), there()], [was, before]);

    // a session doesn't start: what was made goes, also above it; but not once something is in there
    const ok = { ...sessionOps };
    let put = '';
    let n = 0;
    setProjectSessionOpsForTest({
      ...ok,
      createSession: async (owner, input) => {
        if (++n % 2) return ok.createSession(owner, input);
        if (put) fs.writeFileSync(path.join(input.cwd!, put), '有用');
        throw new Error('起不来');
      },
    });
    await assert.rejects(() => make('丁', { parent: at('新/的') }), (e: Error) => /起不来/.test(e.message) && !/没有删掉/.test(e.message));
    await assert.rejects(() => make('商城 改版', { parent: base }), /起不来/);
    assert.deepEqual([count(), there()], [was, before]);
    put = '笔记.md';
    await assert.rejects(() => make('戊', { parent: at('新') }), /没有删掉，里面可能已经有文件：.*戊$/);
    assert.equal(fs.readFileSync(at('新/戊/笔记.md'), 'utf8'), '有用');
    assert.deepEqual(count(), was);
    // one that is there is never taken away, empty or not
    fs.mkdirSync(at('空的'));
    put = '';
    await assert.rejects(() => createProject(user, { name: '己', hostId: localHostId, cwd: at('空的'), members }), /起不来/);
    assert.ok(fs.existsSync(at('空的')));
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    if (fs.existsSync(at('锁住'))) fs.chmodSync(at('锁住'), 0o700);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a directory that is there: who works in it already, and whether it is a repository', async () => {
  installMockSessions();
  const [user, other] = [makeUser(), makeUser()];
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-there-')));
  const host = q.hostById.get(localHostId)!;
  const dir = path.join(base, 'a');
  fs.mkdirSync(dir);
  fs.symlinkSync(dir, path.join(base, 'link'));
  try {
    assert.deepEqual(await lookAtDir(user, host, dir), { path: dir, git: false, shared: [] });
    for (const [who, name, cwd] of [[user, '一号', dir], [other, '秘密', path.join(base, 'link')]] as const) await createProject(who, { name, hostId: localHostId, cwd, members: [{ roleKey: 'pm', agent: 'claude' }] });
    spawnSync('git', ['init', '-q', dir]);
    assert.equal((await lookAtDir(user, host, dir)).git, false, '还没有提交，开不了分支');
    spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x']);
    assert.deepEqual(await lookAtDir(user, host, `${path.join(base, 'link')}/`), { path: dir, git: true, shared: ['「一号」', '别人的项目'] });
    assert.deepEqual((await lookAtDir(user, host, base)).shared, []);
    assert.equal((await lookAtDir(user, host, path.join(base, 'no'))).missing, true);
    assert.ok(!fs.existsSync(path.join(base, 'no')));
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a member is set in its project: messages on and off, its name in the list, and found again after it left', async () => {
  installMockSessions();
  const user = makeUser();
  const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-set-')));
  try {
    const p = await createProject(user, { name: '设置', hostId: localHostId, cwd: workDir, members: [{ roleKey: 'pm', roleTitle: '头儿', agent: 'claude' }, { roleKey: 'qa', roleTitle: '小测', agent: 'claude' }] });
    const [lead, qa] = p.members;
    const [leadSess, sess] = [lead, qa].map((m) => q.sessionById.get(m.sessionId!)!);
    const seen = () => sessionView(user).find((s) => s.id === sess.id)!;
    assert.deepEqual([seen().name, seen().member], [sess.name, { title: '小测', project: '设置' }]);
    updateProjectMember(user, p.id, qa.id, { roleTitle: '老测' });
    updateProject(user, p.id, { name: '新名' });
    assert.deepEqual([seen().name, seen().member], [sess.name, { title: '老测', project: '新名' }]);
    const write = (to: string) => sendMail({ ownerId: user.id, row: q.sessionById.get(leadSess.id)!, label: '' }, to, `给${to}`);
    assert.equal(write(sess.name).to_id, sess.id, '按会话名发仍然有效');

    // off: shown to the project, and on again from there; nothing else changes
    q.setAgentMail.run(0, sess.id);
    const off = getProjectDetail(user, p.id).members[1];
    assert.equal(off.agentMail, false);
    assert.throws(() => write(sess.name), /不接收/);
    const on = updateProjectMember(user, p.id, qa.id, { agentMail: true }).members[1];
    assert.deepEqual(on, { ...off, agentMail: true });
    assert.equal(write(sess.name).to_id, sess.id);
    assert.equal(updateProjectMember(user, p.id, qa.id, { agentMail: false }).members[1].agentMail, false);
    assert.throws(() => updateProjectMember(makeUser(), p.id, qa.id, { agentMail: true }));

    // put into another folder meanwhile: still among those who left, and can be called back
    const folder = Number(q.insertFolder.run(user.id, '别的', '', 9, 1).lastInsertRowid);
    q.assignFolder.run(user.id, sess.id, folder);
    await removeProjectMember(user, p.id, qa.id);
    assert.equal(seen().member, undefined);
    assert.equal(seen().folderId, q.projectById.get(p.id)!.folder_id);
    assert.deepEqual(formerOf(q.projectById.get(p.id)!).map((f) => f.title), ['老测']);
  } finally {
    setProjectSessionOpsForTest();
    await docsSettled();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
