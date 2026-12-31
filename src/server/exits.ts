import { q, type ProjectRow } from './db.js';
import { AGENT_NAME, getLive, hub, lowestMemory, type LiveSession } from './sessions.js';
import { push } from './notify.js';
import { dispatch, send as sendMail } from './mail.js';

/**
 * Agents that have ended (sessions.ts finds out): the lead of their project is told, once, about all that ended
 * together. The person is, where there is no lead to tell. Nobody is about one that was ended in the usual way.
 * Nothing is started again by itself: with the memory full it would only be killed again.
 */
const waiting = new Set<number>();

const clock = (at: number) => new Date(at).toTimeString().slice(0, 5);
const gb = (kb: number) => (kb / 1024 / 1024).toFixed(1);

/** What the machine had left then; it may be the reason, no more is known. */
function memoryLine(hostId: number, name: string): string {
  const m = lowestMemory(hostId);
  if (!m?.total) return '';
  const low = m.free / m.total < 0.1;
  return `${name}当时内存剩 ${gb(m.free)} GB，共 ${gb(m.total)} GB。${low ? '可能是内存不足被系统杀掉的，先等内存降下来再重启，不然可能又被杀。' : ''}`;
}

const when = (s: LiveSession) => (s.ended?.seen ? `约 ${clock(s.ended.at)} 退出` : `${clock(s.ended?.at ?? Date.now())} 发现已退出`);

function lineOf(s: LiveSession, proj: ProjectRow): string {
  const m = q.projectMemberBySession.get(s.row.id);
  const tasks = q.projectTasks.all(proj.id).filter((t) => m && t.assignee_member_id === m.id && t.status !== 'done');
  const held = q.mailQueued.all(s.row.id).length;
  return `- ${m?.role_title ?? ''}（${s.row.name}）：${when(s)}；${tasks.length ? `手上的任务 ${tasks.slice(0, 5).map((t) => `#${t.id} ${t.title.slice(0, 40)}`).join('、')}${tasks.length > 5 ? ` 等 ${tasks.length} 项` : ''}` : '手上没有任务'}；${held ? `压着 ${held} 条消息` : '没有压着的消息'}`;
}

/** Tells about one project's, or returns false to wait for the next look: another may just be found to have ended too. */
function tellProject(proj: ProjectRow, gone: LiveSession[]): boolean {
  const members = q.projectMembers.all(proj.id);
  if (members.some((m) => m.session_id && getLive(m.session_id)?.maybeGone())) return false;
  const place = (s: LiveSession) => members.findIndex((m) => m.session_id === s.row.id);
  gone.sort((a, b) => place(a) - place(b));
  const lead = members.find((m) => m.is_lead);
  const boss = lead?.session_id ? getLive(lead.session_id) : undefined;
  const hosts = new Map(gone.map((s) => [s.row.host_id, s.host?.row.name ?? '']));
  const memory = [...hosts].map(([id, name]) => memoryLine(id, `「${name}」`)).filter(Boolean);
  if (boss && boss.status !== 'dead' && boss.status !== 'offline' && proj.status === 'active') {
    const name = gone.length > 1 ? '<成员名>' : (q.projectMemberBySession.get(gone[0].row.id)?.role_title ?? gone[0].row.name);
    const text = [
      `有 ${gone.length} 名成员的程序退出了，消息已停止送给它们：`,
      ...gone.map((s) => lineOf(s, proj)),
      ...memory,
      '系统不会自动重启，由你决定：',
      `- 重启，对话接着来：tw restart "${name}"；重启前压下的旧消息先不送，用 tw held "${name}" 看过再定`,
      `- 换人接手：tw task update <编号> --to <成员>`,
      `- 不再需要：tw dismiss "${name}"（只能裁你自己加的人）`,
    ].join('\n');
    void dispatch(sendMail({ ownerId: proj.owner_id, row: null, label: `项目「${proj.name}」` }, boss.row.name, text));
  } else {
    const first = gone.find((s) => s.row.id === lead?.session_id) ?? gone[0];
    push({
      sessionId: first.row.id,
      projectId: proj.id,
      kind: 'waiting',
      title: `项目「${proj.name}」有 ${gone.length} 名成员退出了`,
      text: `${gone.map((s) => `${q.projectMemberBySession.get(s.row.id)?.role_title ?? s.row.name}${s.row.id === lead?.session_id ? '（主联系人）' : ''}${when(s)}`).join('；')}。打开会话可以重启。${memory.join('')}`,
    });
  }
  return true;
}

export function tellExits() {
  const byProject = new Map<number, LiveSession[]>();
  for (const id of [...waiting]) {
    const s = getLive(id);
    // started again meanwhile, or deleted
    if (!s || s.status !== 'dead') {
      waiting.delete(id);
      continue;
    }
    const pid = q.projectMemberBySession.get(id)?.project_id ?? 0;
    byProject.set(pid, [...(byProject.get(pid) ?? []), s]);
  }
  for (const [pid, gone] of byProject) {
    const proj = q.projectById.get(pid);
    if (proj) {
      if (!tellProject(proj, gone)) continue;
    } else
      for (const s of gone) push({ sessionId: s.row.id, kind: 'waiting', title: `${AGENT_NAME[s.row.agent]} 已退出`, text: `${when(s)}。发给它的消息会先留着，打开会话可以重启，对话会接着来。${memoryLine(s.row.host_id, '机器')}` });
    for (const s of gone) {
      waiting.delete(s.row.id);
      s.toldOfEnd();
    }
  }
}

export function watchExits() {
  hub.on('agentGone', (id: number) => void waiting.add(id));
  hub.on('agentsLooked', tellExits);
}
