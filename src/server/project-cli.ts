// What members do with `tw` in a project: team, board, task, info, report, broadcast, role, hire, recall, dismiss.
import {
  db,
  type ProjectMemberRow,
  type ProjectRoleKey,
  type ProjectRow,
  type ProjectTaskPriority,
  type ProjectTaskStatus,
  q,
  type SessionRow,
  type UserRow,
} from './db.js';
import { ownRoles } from './roles.js';
import { getHost } from './host.js';
import { config } from './config.js';
import { HttpError } from './http.js';
import { dispatch, parked, pump, send as sendMail, waitingFor } from './mail.js';
import { push } from './notify.js';
import { getLive, hub } from './sessions.js';
import {
  addProjectMember,
  BY_MEMBER,
  formatKv,
  formatTask,
  formerNamed,
  formerOf,
  freeTitle,
  HIRED,
  memberStatus,
  planOf,
  PROGRAMS,
  recallMember,
  removeProjectMember,
  requireSenderProject,
  resolveMemberRef,
  sessionOps,
  updateProjectMember,
  VALID_TASK_PRIORITIES,
  VALID_TASK_STATUSES,
} from './projects.js';
import {
  devLimitOf,
  dutiesOf,
  DUTY_ZH,
  HIREABLE,
  leadOf,
  maySpawn,
  ROLE_WORDS,
  rolesOf,
  STATUS_ZH,
  TASK_STATUS_ZH,
} from './project-roles.js';
import { changesFor, noteTold } from './project-brief.js';
import { BOARD_PARTS, BOARD_ZH, boardLines, boardOf, goalLine, syncProjectDocs } from './project-md.js';
import type { ProjectBoard } from './project-types.js';

function maskSecret(v: string): string {
  if (v.length <= 6) return '******';
  return `${v.slice(0, 2)}***${v.slice(-2)}`;
}

// ---------- members sizing the team ----------

/** Those let go keep their sessions, so taking on again and again would pile them up. */
const HIRES_A_DAY = 10;
const hiring = new Map<number, number>();

function requireStaffing(senderRow: SessionRow): { proj: ProjectRow; me: ProjectMemberRow; owner: UserRow } {
  const { proj, me } = requireSenderProject(senderRow);
  if (!me.can_staff) throw new HttpError(403, '用户没有允许你增减人员；确实需要的话，用 tw report 说明原因，请用户来加');
  const owner = q.userById.get(proj.owner_id);
  if (!owner) throw new HttpError(404, '项目不存在');
  return { proj, me, owner };
}

/** The duties an agent names, by the words people use for them. */
function dutiesNamed(ownerId: number, words: unknown, option: string): ProjectRoleKey[] {
  const own = ownRoles(ownerId);
  const keys = String(words || '')
    .split(/[,，、+\s]+/)
    .filter(Boolean)
    .map((w) => own.find((r) => r.name.toLowerCase() === w.toLowerCase())?.name ?? HIREABLE.find((k) => k === w.toLowerCase() || DUTY_ZH[k] === w) ?? ROLE_WORDS[w]);
  if (keys.some((k) => !k)) throw new HttpError(400, `${option} 只能选：${[...HIREABLE.map((k) => `${DUTY_ZH[k]}(${k})`), ...own.map((r) => r.name)].join('、')}，可以用逗号写几个`);
  return [...new Set(keys)] as ProjectRoleKey[];
}

/** A member takes on a duty or gives one up: its own, or anyone's for who may size the team. Its permissions stay. */
export function agentRole(senderRow: SessionRow, input: { member?: unknown; add?: unknown; del?: unknown; duty?: unknown }) {
  const { proj, me } = requireSenderProject(senderRow);
  const owner = q.userById.get(proj.owner_id);
  if (!owner) throw new HttpError(404, '项目不存在');
  const members = q.projectMembers.all(proj.id);
  const ref = String(input.member || '').trim();
  const m = ref ? resolveMemberRef(members, ref) : me;
  if (!m) throw new HttpError(404, `团队里没有「${ref}」，用 tw team 看有谁`);
  if (m.id !== me.id && !me.can_staff) throw new HttpError(403, `只能改自己的职责；别人的请「${leadOf(members)?.role_title ?? '主联系人'}」或用户来改`);
  const add = dutiesNamed(proj.owner_id, input.add, '--add');
  const del = dutiesNamed(proj.owner_id, input.del, '--del');
  const more = String(input.duty || '').trim();
  if (!add.length && !del.length && !more) throw new HttpError(400, '请用 --add 或 --del 写明职责，或用 --duty 补充具体负责什么');
  const had = rolesOf(m);
  const keys = [...new Set([...had, ...add])].filter((k) => !del.includes(k));
  const duty = more && !m.duty.includes(more) ? [m.duty, more].filter(Boolean).join('\n') : m.duty;
  if (duty.length > 2000) throw new HttpError(400, '职责说明太长，请写短一点');
  updateProjectMember(owner, proj.id, m.id, { roleKeys: keys.length ? keys : ['custom'], duty });
  const now = q.projectMemberById.get(m.id)!;
  const what = rolesOf(now).map((k) => DUTY_ZH[k] ?? k).join('、');
  if (rolesOf(now).join() !== had.join())
    q.insertProjectEvent.run({ project_id: proj.id, kind: 'system', title: '调整职责', content: `「${m.role_title}」的职责现在是：${what}${m.id === me.id ? '' : `，由「${me.role_title}」调整`}`, from_name: BY_MEMBER, targets: '[]', created_at: Date.now() });
  const roster = q.projectMembers.all(proj.id);
  const news = changesFor(proj, now, roster);
  const say = `已登记：「${m.role_title}」的职责现在是 ${what}`;
  if (m.id === me.id) {
    noteTold(proj, now, roster);
    return { ok: true, text: [say, ...news].join('\n') };
  }
  const sess = m.session_id ? q.sessionById.get(m.session_id) : undefined;
  let told = false;
  if (sess && news.length) {
    // it is on record either way: a full inbox, or one that is closed, only means it has to hear it otherwise
    try {
      void dispatch(sendMail({ ownerId: proj.owner_id, row: null, label: `项目「${proj.name}」` }, sess.name, [`「${me.role_title}」调整了你的职责，现在是：${what}。不用回复。`, ...news].join('\n')));
      noteTold(proj, now, roster);
      told = true;
    } catch {
      /* said below */
    }
  }
  return { ok: true, text: `${say}${told ? '，已通知它' : news.length ? '；但没能通知到它（没有会话，或关闭了接收消息）' : ''}` };
}

export async function agentHire(senderRow: SessionRow, input: { title?: unknown; role?: unknown; duty?: unknown; why?: unknown; agent?: unknown }) {
  const { proj, me, owner } = requireStaffing(senderRow);
  if (proj.status !== 'active') throw new HttpError(409, '项目已暂停，暂时不能增员');
  const why = String(input.why || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!why) throw new HttpError(400, '请用 --why 写明为什么要加人，用户会看到');

  const own = ownRoles(proj.owner_id);
  const label = (k: string) => DUTY_ZH[k] ?? k;
  const roleKeys = dutiesNamed(proj.owner_id, input.role, '--role');
  if (!roleKeys.length) roleKeys.push('dev');

  const members = q.projectMembers.all(proj.id);
  const hired = members.filter((m) => m.by_pm).length;
  const coming = hiring.get(proj.id) ?? 0;
  const limit = devLimitOf(proj);
  if (hired + coming >= limit) throw new HttpError(409, `成员自己加的已有 ${hired + coming} 人，到了上限 ${limit} 人。先裁掉做完的，或用 tw report 请用户调高上限`);
  const today = db.prepare<[number, string, number], { n: number }>('select count(*) n from project_events where project_id = ? and title = ? and created_at > ?').get(proj.id, HIRED, Date.now() - 86_400_000)!.n;
  if (today + coming >= HIRES_A_DAY) throw new HttpError(429, `一天最多增员 ${HIRES_A_DAY} 次，今天已经用完，请用 tw report 告诉用户`);

  hiring.set(proj.id, coming + 1);
  try {
    const host = getHost(proj.host_id);
    const there = await (host ? sessionOps.lookAround(host, proj.cwd) : Promise.reject(new Error())).catch(() => ({ git: false, agents: [] as string[] }));

    // It works the way a colleague already does: same program, same options, so nothing the person hasn't allowed
    let want = String(input.agent || '').trim().toLowerCase();
    const others = members.filter((m) => m.id !== me.id);
    const same = others.filter((m) => rolesOf(m).some((k) => roleKeys.includes(k)));
    const theirs = own.filter((r) => roleKeys.includes(r.name));
    // the program the person chose for that duty, where it is in use here already
    if (!want && !same.length && theirs[0] && members.some((m) => m.agent === theirs[0].agent)) want = theirs[0].agent;
    const like = [...same, ...others, me].find((m) => !want || m.agent === want);
    const likeSess = like?.session_id ? q.sessionById.get(like.session_id) : undefined;
    let agent = like?.agent;
    let args = likeSess?.args ?? like?.args ?? '';
    if (!agent) {
      // a program nobody here uses yet: if it is installed, and only as free as the one asking already is
      const own = senderRow.args.trim() || (senderRow.agent === 'codex' ? config.codexArgs : senderRow.agent === 'agy' ? config.agyArgs : '');
      const free = own.split(/\s+/).some((a) => a === '--yolo' || a === '--dangerously-skip-permissions' || a === '--dangerously-bypass-approvals-and-sandbox');
      const can = [...new Set([...members.map((m) => m.agent), ...(free ? there.agents : [])])];
      agent = PROGRAMS.find((a) => a === want && can.includes(a));
      if (!agent) throw new HttpError(400, `这里不能用 ${want}，只能选：${can.join('、')}`);
      args = agent === 'codex' ? '--yolo' : '--dangerously-skip-permissions';
    }

    // names may have been taken meanwhile
    const title = freeTitle(String(input.title || '').replace(/\s+/g, ' ').trim().slice(0, 36) || roleKeys.map(label).join(''), q.projectMembers.all(proj.id));
    // those who change code get a branch of their own, so they don't write over each other
    const useWorktree = there.git && (roleKeys.some((k) => k === 'dev' || k === 'ui') || theirs.some((r) => r.worktree));
    const detail = await addProjectMember(
      owner,
      proj.id,
      {
        roleKeys,
        roleTitle: title,
        // that of the role, if none is given; what the person wrote for a duty of theirs always counts
        duty: input.duty && String(input.duty).trim() ? [...theirs.map((r) => r.duty), String(input.duty).trim()].join('\n') : undefined,
        agent,
        args,
        subagents: like && same.includes(like) ? maySpawn(like, likeSess) : undefined, // else as the role has it
        useWorktree,
        // its own name each time: the branch of one let go earlier is still there
        worktreeBranch: useWorktree ? `proj-${proj.id}-${/^[a-z]+$/.test(roleKeys[0]) ? roleKeys[0] : 'role'}-${Date.now().toString(36)}` : undefined,
      },
      { by: me, why },
    );
    const added = detail.members.reduce((a, b) => (b.id > a.id ? b : a)); // two at once may want one name
    push({ sessionId: senderRow.id, projectId: proj.id, kind: 'report', title: `「${proj.name}」增加了成员：${added.roleTitle}`, text: `${roleKeys.map(label).join('、')}，原因：${why}` });
    return {
      ok: true,
      member: added,
      text: `已增加「${added.roleTitle}」（${roleKeys.map(label).join('、')}，会话 ${added.sessionName}，${added.agent}${added.worktreeBranch ? `，分支 ${added.worktreeBranch}` : ''}），自己加的现有 ${hired + 1}/${limit} 人。用 tw task add … --to "${added.roleTitle}" 派活，并用 tw send 告诉它`,
    };
  } finally {
    const left = (hiring.get(proj.id) ?? 1) - 1;
    if (left > 0) hiring.set(proj.id, left);
    else hiring.delete(proj.id);
  }
}

/** Right after it was let go, a word to it is a goodbye, not new work. */
const GOODBYE_MS = 5 * 60_000;

/** Whoever may size the team wrote to a former member: it has work again, so it is in the team again. */
export async function recalledBy(sender: SessionRow | null, sessionId: number | null): Promise<string> {
  const me = sender && q.projectMemberBySession.get(sender.id);
  const proj = me && q.projectById.get(me.project_id);
  if (!me?.can_staff || !proj?.folder_id || proj.status !== 'active' || !sessionId) return '';
  const sess = q.formerSessions.all(proj.owner_id, proj.folder_id).find((s) => s.id === sessionId);
  if (!sess) return '';
  const members = q.projectMembers.all(proj.id);
  if (members.some((m) => m.was.split('\n').includes(sess.name))) return ''; // another has its place; it is only asked about things
  if (Date.now() - (q.formerBySession.get(sess.id, proj.id)?.left_at ?? 0) < GOODBYE_MS) return '';
  const limit = devLimitOf(proj);
  if (members.filter((m) => m.by_pm).length + (hiring.get(proj.id) ?? 0) >= limit) return `它已离队，你加的人已到上限 ${limit} 人，所以没有归队；先裁掉做完的再给它派活`;
  const owner = q.userById.get(proj.owner_id);
  if (!owner) return '';
  const detail = await recallMember(owner, proj.id, sess.id, me);
  const m = detail.members.find((x) => x.sessionId === sess.id)!;
  return `它已离队，现在自动归队为「${m.roleTitle}」（不占每天的增员次数），做完用 tw dismiss 裁掉`;
}

export async function agentRecall(senderRow: SessionRow, ref: string) {
  const { proj, me, owner } = requireStaffing(senderRow);
  const f = formerNamed(proj, ref);
  if (!f) throw new HttpError(404, `离队的成员里没有「${ref.trim()}」，用 tw team 看有谁`);
  const members = q.projectMembers.all(proj.id);
  const limit = devLimitOf(proj);
  if (members.filter((m) => m.by_pm).length + (hiring.get(proj.id) ?? 0) >= limit) throw new HttpError(409, `成员自己加的人到了上限 ${limit} 人，先裁掉做完的`);
  const detail = await recallMember(owner, proj.id, f.sess.id, me);
  return { ok: true, text: `「${detail.members.find((m) => m.sessionId === f.sess.id)!.roleTitle}」已归队，用 tw send 给它派活` };
}

/** Whether the project started this session itself: one the person brought in is never for a member to delete. */
function madeHere(proj: ProjectRow, sess: SessionRow): boolean {
  if (sess.adopted || sess.owner_id !== proj.owner_id || sess.created_at < proj.created_at - 60_000) return false;
  return db
    .prepare<[number, string], { targets: string }>("select targets from project_events where project_id = ? and title in (?, '项目创建')")
    .all(proj.id, HIRED)
    .some((e) => (JSON.parse(e.targets || '[]') as string[]).includes(sess.name));
}

/** A session nobody needs any more goes for good; its log and its branch stay. */
const statusNow = async (id: number | null) => (id && (await getLive(id)?.nowStatus())) || memberStatus(id);

async function deleteFormer(proj: ProjectRow, me: ProjectMemberRow, f: { sess: SessionRow; title: string }) {
  if (!madeHere(proj, f.sess)) throw new HttpError(403, `「${f.sess.name}」是用户自己的会话，不能删`);
  const status = await statusNow(f.sess.id);
  if (status === 'busy' || status === 'waiting') throw new HttpError(409, `「${f.title}」${STATUS_ZH[status] ?? status}，等它空闲再删`);
  const kept = await sessionOps.deleteSession(f.sess.id, { removeWorktree: 'clean' });
  const note = kept ? `；工作目录里有没提交的改动，已保留：${kept}` : '';
  q.insertProjectEvent.run({ project_id: proj.id, kind: 'system', title: '清理会话', content: `离队的 ${f.title}（${f.sess.name}）由「${me.role_title}」删除${note}`, from_name: BY_MEMBER, targets: '[]', created_at: Date.now() });
  q.touchProject.run(Date.now(), proj.id);
  hub.emit('list');
  return { ok: true, text: `已删除会话「${f.sess.name}」，对话记录文件和代码分支还在${note}` };
}

export async function agentDismiss(senderRow: SessionRow, ref: string, gone = false): Promise<{ ok: boolean; text: string }> {
  const { proj, me, owner } = requireStaffing(senderRow);
  if (gone) {
    const f = formerNamed(proj, String(ref || ''));
    if (f) return deleteFormer(proj, me, f);
    // still in the team: only by its full name, and only if its session may go
    const name = String(ref || '').trim().toLowerCase();
    const m = q.projectMembers.all(proj.id).find((x) => name && (x.role_title.toLowerCase() === name || (x.session_id && q.sessionById.get(x.session_id)?.name.toLowerCase() === name)));
    const sess = m?.session_id ? q.sessionById.get(m.session_id) : undefined;
    if (!m || !sess) throw new HttpError(404, `没有叫「${ref}」的成员，要写完整的名字，用 tw team 看有谁`);
    if (!madeHere(proj, sess)) throw new HttpError(403, `「${sess.name}」是用户自己的会话，不能删；只移出团队就不要加 --delete`);
    await agentDismiss(senderRow, String(m.id));
    return deleteFormer(proj, me, { sess, title: m.role_title });
  }
  const m = resolveMemberRef(q.projectMembers.all(proj.id), String(ref || ''));
  if (!m) throw new HttpError(400, '请写明要裁掉谁');
  if (!m.by_pm) throw new HttpError(403, `「${m.role_title}」是用户安排的，你只能裁掉自己增加的人`);
  const by = q.projectMemberById.get(m.hired_by);
  if (by && by.id !== me.id && by.project_id === proj.id) throw new HttpError(403, `「${m.role_title}」是「${by.role_title}」增加的，由它来裁`);
  const open = q.projectTasks.all(proj.id).filter((t) => t.assignee_member_id === m.id && t.status !== 'done');
  if (open.length) throw new HttpError(409, `「${m.role_title}」还有 ${open.length} 项没完成的任务（${open.map((t) => `#${t.id}`).join('、')}），先完成或转给别人`);
  const status = await statusNow(m.session_id);
  if (status === 'busy' || status === 'waiting') throw new HttpError(409, `「${m.role_title}」${STATUS_ZH[status] ?? status}，等它空闲再裁`);
  const name = m.session_id ? (q.sessionById.get(m.session_id)?.name ?? '') : '';
  await removeProjectMember(owner, proj.id, m.id, false, BY_MEMBER);
  return { ok: true, text: `已把「${m.role_title}」移出团队${name ? `，会话「${name}」` : ''}${m.worktree_branch ? `和分支 ${m.worktree_branch} ` : ''}还保留着；以后派活会自动归队，确定不再需要就加 --delete 删掉` };
}

// ---------- members whose program has ended ----------

const mayRestart = (me: ProjectMemberRow) => !!me.can_staff;

function memberToRevive(senderRow: SessionRow, ref: string): { proj: ProjectRow; me: ProjectMemberRow; m: ProjectMemberRow; sess: SessionRow } {
  const { proj, me } = requireSenderProject(senderRow);
  if (!mayRestart(me)) throw new HttpError(403, '用户没有允许你增减人员，不能重启成员；确实需要的话，用 tw report 请用户来');
  const m = resolveMemberRef(q.projectMembers.all(proj.id), ref);
  const sess = m?.session_id ? q.sessionById.get(m.session_id) : undefined;
  if (!m || !sess) throw new HttpError(404, `团队里没有「${ref}」，用 tw team 看有谁`);
  return { proj, me, m, sess };
}

const heldList = (sessionId: number) => q.mailQueued.all(sessionId).filter(parked);
const heldText = (name: string, list: ReturnType<typeof heldList>) =>
  [`「${name}」有 ${list.length} 条重启前压下的旧消息，没有自动送：`, ...list.map((m) => `- ${m.from_name}，${Math.floor((Date.now() - m.created_at) / 60_000)} 分钟前：${m.text.replace(/\s+/g, ' ').slice(0, 80)}`), `还有用就 tw held "${name}" --send 全部送出，过时了就 tw held "${name}" --drop 全部撤回`].join('\n');

/** The program of a member has ended: start it again, on with its conversation. */
export async function agentRestart(senderRow: SessionRow, ref: string): Promise<{ ok: boolean; text: string }> {
  const { proj, me, m, sess } = memberToRevive(senderRow, ref);
  const status = await statusNow(sess.id);
  if (status !== 'dead') throw new HttpError(409, `「${m.role_title}」${STATUS_ZH[status] ?? ''}，没有退出，不用重启`);
  if (sess.adopted) throw new HttpError(403, `「${sess.name}」是用户接管进来的 tmux 会话，请用户来重启`);
  await sessionOps.restartSession(sess.id);
  q.insertProjectEvent.run({ project_id: proj.id, kind: 'system', title: '重启成员', content: `${m.role_title}（${sess.name}）已退出，由「${me.role_title}」重启`, from_name: BY_MEMBER, targets: JSON.stringify([sess.name]), created_at: Date.now() });
  q.touchProject.run(Date.now(), proj.id);
  const list = heldList(sess.id);
  return { ok: true, text: `已重启「${m.role_title}」，对话接着来${list.length ? `\n${heldText(m.role_title, list)}` : ''}` };
}

/** What waited for a member before it was started again: all of it goes, or none. */
export function agentHeld(senderRow: SessionRow, ref: string, action: string): { ok: boolean; text: string } {
  const { m, sess } = memberToRevive(senderRow, ref);
  const list = heldList(sess.id);
  if (!list.length) return { ok: true, text: `「${m.role_title}」没有等着决定的旧消息` };
  if (!action) return { ok: true, text: heldText(m.role_title, list) };
  if (action !== 'send' && action !== 'drop') throw new HttpError(400, '写 --send 或 --drop');
  if (action === 'send') {
    q.unparkMail.run(sess.id);
    void pump(sess.id);
  } else for (const x of list) q.cancelMail.run(x.uid, sess.id);
  hub.emit('list');
  return { ok: true, text: action === 'send' ? `${list.length} 条旧消息会送给「${m.role_title}」` : `已撤回 ${list.length} 条旧消息` };
}

// ---------- agent CLI handlers (`tw team/broadcast/report/task/info`) ----------

/** Messages that wait this long for a member are worth a word to the others. */
const HELD_MS = 3 * 60_000;

/** What has been waiting for a member for a while and why, '' if nothing. For agents: "you" in the reasons is the person. */
async function heldMail(sessionId: number | null): Promise<string> {
  const old = sessionId ? (await waitingFor(sessionId)).filter((w) => !w.sent && Date.now() - w.at >= HELD_MS) : [];
  if (!old.length) return '';
  const first = old.reduce((a, b) => (b.at < a.at ? b : a));
  return `${old.length} 条消息没送达，最久 ${Math.floor((Date.now() - first.at) / 60_000)} 分钟。原因：${(first.why || '马上送达').replaceAll('你', '用户')}`;
}

export async function agentTeam(senderRow: SessionRow) {
  const { proj, me } = requireSenderProject(senderRow);
  const members = q.projectMembers.all(proj.id);
  const tasks = q.projectTasks.all(proj.id);

  const held = await Promise.all(members.map((m) => heldMail(m.session_id)));
  const items = members.map((m, i) => {
    const sess = m.session_id ? q.sessionById.get(m.session_id) : undefined;
    const status = memberStatus(m.session_id);
    const openTasks = tasks.filter((t) => t.assignee_member_id === m.id && t.status !== 'done').length;
    return {
      id: m.id,
      roleKey: m.role_key,
      duties: dutiesOf(m),
      lead: !!m.is_lead,
      roleTitle: m.role_title,
      sessionId: m.session_id,
      sessionName: sess?.name ?? '',
      agent: m.agent,
      status,
      branch: m.worktree_branch,
      openTasks,
      held: held[i],
      self: m.id === me.id,
    };
  });

  const lines = [
    `项目：${proj.name}（状态：${proj.status}）`,
    ...(proj.goal ? [`目标：${proj.goal.replace(/\s+/g, ' ').slice(0, 160)}`] : []),
    '成员\t职责\t会话名\tAgent\t状态\t分支\t待办数',
    ...items.map(
      (i) =>
        `${i.roleTitle}${i.lead ? '（主联系人）' : ''}${i.self ? '（你自己）' : ''}\t${i.duties}\t${i.sessionName || '-'}\t${i.agent}\t${STATUS_ZH[i.status] ?? i.status}\t${i.branch || '-'}\t${i.openTasks}`,
    ),
  ];

  const ended = items.filter((i) => i.sessionId && i.status === 'dead');
  if (ended.length) lines.push('', `已退出的成员收不到消息：${ended.map((i) => i.roleTitle).join('、')}。${mayRestart(me) ? '用 tw restart "名字" 重启，对话会接着来；不再需要的用 tw dismiss "名字"' : '由负责增减人员的成员用 tw restart 重启'}`);
  const stuck = items.filter((i) => i.held);
  if (stuck.length) lines.push('', '压着的消息：', ...stuck.map((i) => `${i.roleTitle}：${i.held}`));

  const left = formerOf(proj);
  if (left.length) {
    lines.push('', `已离队（${me.can_staff ? '派活会自动归队；确定不再需要就 tw dismiss "名字" --delete' : '由负责增减人员的成员管理'}）：`);
    for (const x of left) lines.push(`${x.title}\t${x.sess.name}\t${x.sess.agent}\t${STATUS_ZH[memberStatus(x.sess.id)] ?? ''}`);
  }

  return {
    project: { id: proj.id, name: proj.name, goal: proj.goal, status: proj.status, cwd: proj.cwd, baseBranch: proj.base_branch },
    members: items,
    text: lines.join('\n'),
  };
}

const NO_AIM = '「总体方向」已经并到项目目标，不再单独写，以后不要带 --aim。项目目标由用户在项目设置里改；觉得方向要改，先用 tw report 问用户。';

/** `tw board`: how the project stands, who is on what; `set` is for the one who answers for it. */
export function agentBoard(senderRow: SessionRow, input: Record<string, unknown> = {}) {
  const { proj, me } = requireSenderProject(senderRow);
  const members = q.projectMembers.all(proj.id);
  const action = String(input.action || 'show');
  if (['set', 'add', 'del'].includes(action)) {
    if (leadOf(members)?.id !== me.id && !rolesOf(me).includes('pm')) throw new HttpError(403, `看板由主联系人「${leadOf(members)?.role_title}」维护，把情况告诉它`);
    const old = boardOf(proj);
    const str = (k: string) => (typeof input[k] === 'string' ? (input[k] as string).trim() : '');
    let show = old?.show ?? ['概况', '任务'];
    let blocks = old?.blocks ?? [];
    let said = '看板已更新';
    if (action === 'set') {
      if (str('aim')) said = `看板已更新，但 --aim 没有保存。${NO_AIM}`;
      if (!str('show') && !(Object.keys(BOARD_ZH) as (keyof typeof BOARD_ZH)[]).some((k) => str(k))) throw new HttpError(400, str('aim') ? `没有保存。${NO_AIM}` : '至少写一项：--stage、--now、--next、--risk、--show');
      if (str('show')) {
        const names = [...new Set(str('show').split(/[,，、]/).map((x) => x.trim()).filter(Boolean))];
        const known = [...BOARD_PARTS, ...blocks.map((b) => b.name)];
        const odd = names.find((n) => !known.includes(n));
        if (odd) throw new HttpError(400, `没有「${odd}」这块；可选：${known.join('、')}。要新的先用 tw board add "名称" "内容"`);
        if (!names.length) throw new HttpError(400, '至少留一块');
        show = names;
      }
    } else {
      const name = str('name').slice(0, 30);
      if (!name || /[,，、]/.test(name)) throw new HttpError(400, '请写这块内容的名称，不要带逗号或顿号');
      if (BOARD_PARTS.includes(name)) throw new HttpError(400, `「${name}」是自带的，用 tw board set --show 决定放不放`);
      if (action === 'del') {
        if (!blocks.some((b) => b.name === name)) throw new HttpError(404, `看板上没有「${name}」`);
        blocks = blocks.filter((b) => b.name !== name);
        show = show.filter((n) => n !== name);
        if (!show.length) show = ['概况', '任务'];
        said = `已从看板拿掉「${name}」`;
      } else {
        const text = str('text').slice(0, 4000);
        if (!text) throw new HttpError(400, '内容不能为空');
        const known = blocks.some((b) => b.name === name);
        if (!known && blocks.length >= 8) throw new HttpError(400, '自己加的最多 8 块，先用 tw board del 拿掉不需要的');
        blocks = known ? blocks.map((b) => (b.name === name ? { name, text } : b)) : [...blocks, { name, text }];
        if (!show.includes(name)) show = [...show, name];
        said = `看板上的「${name}」已${known ? '更新' : '加上'}`;
      }
    }
    const pick = (k: keyof typeof BOARD_ZH) => {
      const v = action === 'set' ? str(k).slice(0, 1000) : '';
      return v ? (/^(无|没有|-)[。.]?$/.test(v) ? '' : v) : (old?.[k] ?? '');
    };
    const board: ProjectBoard = { aim: old?.aim ?? '', stage: pick('stage'), now: pick('now'), next: pick('next'), risk: pick('risk'), show, blocks, by: me.role_title, at: Date.now() };
    q.setProjectBoard.run(JSON.stringify(board), board.at, proj.id);
    void syncProjectDocs(proj.id);
    hub.emit('list');
    const undated = show.includes('甘特图') ? q.projectTasks.all(proj.id).filter((t) => t.status !== 'done' && !t.due_on).length : 0;
    return { board, text: `${said.replace(/。$/, '')}。现在依次显示：${show.join('、')}${undated ? `。还有 ${undated} 项任务没排日期，甘特图上看不到：tw task update <id> --start 日期 --due 日期` : ''}` };
  }
  const board = boardOf(proj);
  const tasks = q.projectTasks.all(proj.id);
  const count = (st: ProjectTaskStatus) => tasks.filter((t) => t.status === st).length;
  const text = [
    `项目：${proj.name}`,
    ...(goalLine(proj) ? [`目标：${goalLine(proj)}`] : []),
    ...(board ? [`看板依次显示：${board.show.join('、')}`, ...boardLines(board)] : ['概况：还没有写']),
    `任务：进行中 ${count('doing')}，待验收 ${count('review')}，阻塞 ${count('blocked')}，待办 ${count('todo')}，已完成 ${count('done')}`,
    '',
    '成员\t状态\t手上的任务',
    ...members.map((m) => {
      const own = tasks.filter((t) => t.assignee_member_id === m.id && t.status !== 'done');
      const st = memberStatus(m.session_id);
      return `${m.role_title}\t${STATUS_ZH[st] ?? st}\t${own.map((t) => `#${t.id} ${t.title}（${TASK_STATUS_ZH[t.status]}）`).join('；') || '-'}`;
    }),
  ].join('\n');
  return { board, text };
}

export function agentBroadcast(senderRow: SessionRow, text: string, urgent = false) {
  const { proj, me } = requireSenderProject(senderRow);
  if (!me.can_broadcast) {
    throw new HttpError(403, '你没有全员广播的权限；用 tw send 发给需要的队友，或请主联系人转告');
  }
  const body = String(text || '').trim().slice(0, 10_000);
  if (!body) throw new HttpError(400, '广播内容不能为空');
  if (proj.status === 'paused') throw new HttpError(409, '项目已暂停，暂不允许全员广播');

  const members = q.projectMembers.all(proj.id);
  const targets = members
    .filter((m) => m.session_id !== null && m.session_id !== senderRow.id)
    .map((m) => ({ member: m, sess: q.sessionById.get(m.session_id!) }))
    .filter((x): x is { member: ProjectMemberRow; sess: SessionRow } => !!x.sess && !!x.sess.agent_mail);

  if (!targets.length) throw new HttpError(400, '项目中没有其他可接收广播的成员');

  const now = Date.now();
  const targetNames: string[] = [];
  for (const { sess } of targets) {
    const mail = sendMail(
      { ownerId: senderRow.owner_id, row: senderRow, label: senderRow.name },
      sess.name,
      `【来自 ${me.role_title} 的项目广播】\n${body}\n\n（不用回复确认；有结果或问题只告诉 ${me.role_title}。）`,
      { urgent },
    );
    void dispatch(mail);
    targetNames.push(sess.name);
  }

  q.insertProjectEvent.run({
    project_id: proj.id,
    kind: 'broadcast',
    title: `${me.role_title} 广播`,
    content: body,
    from_name: `${me.role_title}(${senderRow.name})`,
    targets: JSON.stringify(targetNames),
    created_at: now,
  });
  q.touchProject.run(now, proj.id);
  hub.emit('list');

  return {
    ok: true,
    sent: targetNames.length,
    targets: targetNames,
    text: `已向 ${targetNames.length} 名队友广播（${targetNames.join('、')}）`,
  };
}

export function agentReport(senderRow: SessionRow, text: string, title?: string) {
  const { proj, me } = requireSenderProject(senderRow);
  const body = String(text || '').trim().slice(0, 10_000);
  if (!body) throw new HttpError(400, '汇报内容不能为空');
  const reportTitle = String(title || '').trim().slice(0, 100) || `项目「${proj.name}」进展汇报`;
  const now = Date.now();

  q.insertProjectEvent.run({
    project_id: proj.id,
    kind: 'report',
    title: reportTitle,
    content: body,
    from_name: `${me.role_title}(${senderRow.name})`,
    targets: JSON.stringify(['用户']),
    created_at: now,
  });
  q.touchProject.run(now, proj.id);

  const notice = push({
    sessionId: senderRow.id,
    projectId: proj.id,
    kind: 'report',
    title: reportTitle,
    text: body.slice(0, 220),
  });
  hub.emit('list');

  return {
    ok: true,
    notice,
    text: `已向用户推送汇报「${reportTitle}」`,
  };
}

export function agentTasks(senderRow: SessionRow, action: string, payload: Record<string, unknown> = {}) {
  const { proj, me } = requireSenderProject(senderRow);
  const members = q.projectMembers.all(proj.id);
  const titles = new Map(members.map((m) => [m.id, m.role_title]));
  const act = (action || 'list').trim().toLowerCase();

  // the plan is the lead's to make
  const plan = { startOn: String(payload.start ?? '').trim() || undefined, dueOn: String(payload.due ?? '').trim() || undefined };
  if ((plan.startOn || plan.dueOn) && leadOf(members)?.id !== me.id && !rolesOf(me).includes('pm')) throw new HttpError(403, `排期由主联系人「${leadOf(members)?.role_title}」定，把需要的时间告诉它`);

  if (act === 'list' || act === 'ls') {
    const tasks = q.projectTasks.all(proj.id).map((t) => formatTask(t, titles));
    const lines = tasks.length
      ? [
          `ID\t状态\t优先级\t执行人\t开始\t截止\t分支\t标题`,
          ...tasks.map(
            (t) => `#${t.id}\t${t.status}\t${t.priority}\t${t.assigneeTitle || '-'}\t${t.startOn || '-'}\t${t.dueOn || '-'}\t${t.branch || '-'}\t${t.title}`,
          ),
        ]
      : ['当前项目看板暂无任务'];
    return { tasks, text: lines.join('\n') };
  }

  if (act === 'add') {
    const title = String(payload.title || '').trim().slice(0, 200);
    if (!title) throw new HttpError(400, '请提供任务标题');
    const description = String(payload.description ?? payload.desc ?? '').trim().slice(0, 4000);
    const rawStatus = String(payload.status || '').trim() as ProjectTaskStatus;
    const status: ProjectTaskStatus = rawStatus ? (VALID_TASK_STATUSES.has(rawStatus) ? rawStatus : (() => { throw new HttpError(400, `无效状态：${rawStatus}`); })()) : 'todo';
    const rawPrio = String(payload.priority || '').trim() as ProjectTaskPriority;
    const priority: ProjectTaskPriority = rawPrio ? (VALID_TASK_PRIORITIES.has(rawPrio) ? rawPrio : (() => { throw new HttpError(400, `无效优先级：${rawPrio}`); })()) : 'medium';
    const toRaw = String(payload.to ?? payload.assignee ?? '').trim();
    const assignee = toRaw ? resolveMemberRef(members, toRaw) : null;
    const branch = String(payload.branch || assignee?.worktree_branch || '').trim().slice(0, 100);
    const now = Date.now();

    const id = Number(
      q.insertProjectTask.run({
        project_id: proj.id,
        title,
        description,
        status,
        priority,
        assignee_member_id: assignee?.id ?? null,
        branch,
        created_by: `${me.role_title}(${senderRow.name})`,
        created_at: now,
        updated_at: now,
        ...planOf(null, plan, status, now),
      }).lastInsertRowid,
    );
    q.touchProject.run(now, proj.id);
    void syncProjectDocs(proj.id);
    hub.emit('list');
    const task = formatTask(q.projectTaskById.get(id)!, titles);
    return {
      task,
      text: `已创建任务 #${task.id} [${task.status}/${task.priority}] ${task.title}${task.assigneeTitle ? `（执行人：${task.assigneeTitle}）` : ''}`,
    };
  }

  if (act === 'update' || act === 'done') {
    const id = Number(payload.id);
    const existing = q.projectTaskById.get(id);
    if (!existing || existing.project_id !== proj.id) throw new HttpError(404, `任务 #${payload.id ?? ''} 不存在`);

    let status: ProjectTaskStatus = act === 'done' ? 'done' : existing.status;
    if (act === 'update' && payload.status !== undefined && String(payload.status).trim()) {
      const s = String(payload.status).trim() as ProjectTaskStatus;
      if (!VALID_TASK_STATUSES.has(s)) throw new HttpError(400, `无效状态：${s}（可选 todo/doing/review/blocked/done）`);
      status = s;
    }

    let priority: ProjectTaskPriority = existing.priority;
    if (act === 'update' && payload.priority !== undefined && String(payload.priority).trim()) {
      const p = String(payload.priority).trim() as ProjectTaskPriority;
      if (!VALID_TASK_PRIORITIES.has(p)) throw new HttpError(400, `无效优先级：${p}（可选 high/medium/low）`);
      priority = p;
    }

    let assigneeMemberId = existing.assignee_member_id;
    let assigneeBranch = existing.branch;
    const toVal = payload.to ?? payload.assignee;
    if (act === 'update' && toVal !== undefined && String(toVal).trim() !== '') {
      const resolved = resolveMemberRef(members, String(toVal));
      assigneeMemberId = resolved?.id ?? null;
      if (!payload.branch && resolved?.worktree_branch) assigneeBranch = resolved.worktree_branch;
    }

    const title = act === 'update' && typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim().slice(0, 200) : existing.title;
    const rawDesc = payload.description ?? payload.desc;
    const description = act === 'update' && typeof rawDesc === 'string' && rawDesc !== '' ? rawDesc.trim().slice(0, 4000) : existing.description;
    const branch = act === 'update' && typeof payload.branch === 'string' && payload.branch.trim() ? payload.branch.trim().slice(0, 100) : assigneeBranch;
    const now = Date.now();

    q.updateProjectTask.run({
      id: existing.id,
      title,
      description,
      status,
      priority,
      assignee_member_id: assigneeMemberId,
      branch,
      updated_at: now,
      ...planOf(existing, plan, status, now),
    });
    q.touchProject.run(now, proj.id);
    void syncProjectDocs(proj.id);
    hub.emit('list');
    const task = formatTask(q.projectTaskById.get(existing.id)!, titles);
    return {
      task,
      text: act === 'done' ? `已完成任务 #${task.id}：${task.title}` : `已更新任务 #${task.id} [${task.status}] ${task.title}${task.assigneeTitle ? `（执行人：${task.assigneeTitle}）` : ''}`,
    };
  }

  throw new HttpError(400, '不支持的 task 操作，请使用 list / add / update / done');
}

export function agentInfo(senderRow: SessionRow, action: string, payload: Record<string, unknown> = {}) {
  const { proj, me } = requireSenderProject(senderRow);
  const act = (action || 'list').trim().toLowerCase();

  if (act === 'list' || act === 'ls') {
    const rows = q.projectKv.all(proj.id);
    const items = rows.map(formatKv);
    if (!rows.length) {
      return { items, text: '项目信息库暂无条目。可使用 tw info set <key> <value> [--category 类别] [--note 备注] [--secret] 添加。' };
    }
    const lines = [
      '键名\t分类\t值\t备注\t更新者',
      ...rows.map((r) => {
        const displayVal = r.sensitive ? `${maskSecret(r.value)}（敏感，用 tw info get ${r.key} 查看）` : r.value.replace(/[\r\n\t]+/g, ' ').slice(0, 120);
        return `${r.key}\t${r.category}\t${displayVal}\t${r.note || '-'}\t${r.updated_by}`;
      }),
    ];
    return { items, text: lines.join('\n') };
  }

  if (act === 'get') {
    const key = String(payload.key || '').trim();
    if (!key) throw new HttpError(400, '请指定要查询的 key');
    const row = q.projectKvByKey.get(proj.id, key);
    if (!row) throw new HttpError(404, `信息库中没有「${key}」，运行 tw info list 查看已有条目`);
    const entry = formatKv(row);
    const header = [
      `key: ${row.key}`,
      `category: ${row.category}`,
      ...(row.note ? [`note: ${row.note}`] : []),
      ...(row.sensitive ? ['sensitive: true'] : []),
      row.value.includes('\n') ? `value:\n${row.value}` : `value: ${row.value}`,
    ];
    return { item: entry, text: header.join('\n') };
  }

  if (act === 'set') {
    const rawKey = String(payload.key || '').trim().slice(0, 120);
    if (!rawKey) throw new HttpError(400, '请提供键名（key）');
    if (payload.value === undefined || payload.value === null) throw new HttpError(400, '请提供值（value）');
    const value = String(payload.value).slice(0, 20_000);
    const existing = q.projectKvByKey.get(proj.id, rawKey);
    const canonicalKey = existing ? existing.key : rawKey;
    const category = String(payload.category || existing?.category || '通用').trim().slice(0, 40) || '通用';
    const note = payload.note !== undefined && String(payload.note).trim() !== '' ? String(payload.note).trim().slice(0, 500) : existing?.note ?? '';
    const sensitive =
      payload.sensitive === true || payload.sensitive === '1' || payload.secret === true || payload.secret === '1'
        ? 1
        : payload.sensitive === false || payload.sensitive === '0'
          ? 0
          : existing?.sensitive ?? 0;
    const now = Date.now();
    const updatedBy = `${me.role_title}(${senderRow.name})`;

    q.upsertProjectKv.run({
      project_id: proj.id,
      key: canonicalKey,
      value,
      category,
      note,
      sensitive,
      updated_by: updatedBy,
      updated_at: now,
    });
    q.touchProject.run(now, proj.id);
    void syncProjectDocs(proj.id);
    hub.emit('list');
    const saved = formatKv(q.projectKvByKey.get(proj.id, canonicalKey)!);
    return {
      item: saved,
      text: `已保存信息「${saved.key}」[${saved.category}]${saved.sensitive ? '（敏感）' : ''}`,
    };
  }

  if (act === 'del' || act === 'delete' || act === 'rm') {
    const key = String(payload.key || '').trim();
    if (!key) throw new HttpError(400, '请指定要删除的 key');
    const existing = q.projectKvByKey.get(proj.id, key);
    if (!existing) throw new HttpError(404, `信息库中没有「${key}」`);
    q.deleteProjectKvByKey.run(proj.id, key);
    q.touchProject.run(Date.now(), proj.id);
    void syncProjectDocs(proj.id);
    hub.emit('list');
    return { ok: true, key: existing.key, text: `已删除信息「${existing.key}」` };
  }

  throw new HttpError(400, '不支持的 info 操作，请使用 list / get / set / del');
}
