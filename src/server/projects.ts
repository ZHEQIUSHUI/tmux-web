import {
  db,
  freeName,
  type MailRow,
  type ProjectEventRow,
  type ProjectKvRow,
  type ProjectMemberRow,
  type ProjectRoleKey,
  type ProjectRow,
  type ProjectStatus,
  type ProjectTaskPriority,
  type ProjectTaskRow,
  type ProjectTaskStatus,
  q,
  type SessionRow,
  type UserRow,
} from './db.js';
import { ownRoles, saveRole } from './roles.js';
import { type HeldFile, heldFiles, putUpload, withFiles } from './attach.js';
import { getHost, type Host } from './host.js';
import { HttpError } from './http.js';
import { dispatch, pump, resumeSessionMail, send as sendMail } from './mail.js';
import { push } from './notify.js';
import type { AgentStatus } from './screen.js';
import {
  accessOf,
  backend,
  canManageSession,
  canUseHost,
  createSession,
  deleteSession,
  getLive,
  goingAway,
  hub,
  normalizeSessionCwd,
  resolveSessionCwd,
  restartSession,
  updateSessionAutoContinue,
} from './sessions.js';
import type {
  ProjectBoard,
  ProjectDetail,
  ProjectEvent,
  ProjectKvEntry,
  ProjectMemberInfo,
  ProjectSummary,
  ProjectTask,
  ProjectTimelineEntry,
} from './project-types.js';
import {
  argsWithSubagents,
  COORDINATORS,
  devLimitOf,
  dutiesOf,
  DUTY_ZH,
  leadOf,
  maySpawn,
  NO_SUBAGENTS,
  presetOfOwn,
  presetsFor,
  PROJECT_TEMPLATES,
  ROLE_PRESETS,
  rolesOf,
  STATUS_ZH,
  SUBAGENT_RULE,
  TASK_PRIORITY_ZH,
  TASK_STATUS_ZH,
  VALID_ROLES,
} from './project-roles.js';
import {
  ALARMS,
  briefOf,
  buildOnboardingPrompt,
  changesFor,
  EVERY,
  FEATURES,
  knows,
  noteTold,
  ON_COND,
  shq,
  TIDYING,
  toldTo,
  versionsOf,
} from './project-brief.js';

// ---------- public view types (mirror src/web/api.ts) ----------

/** the parts that draw themselves */
export const BOARD_PARTS = ['概况', '任务', '甘特图'];
export const BOARD_ZH = { aim: '总体方向', stage: '当前阶段', now: '进展', next: '下一步', risk: '风险与阻塞' } as const;
export function boardOf(proj: ProjectRow): ProjectBoard | null {
  try {
    return proj.board ? { aim: '', show: ['概况', '任务'], blocks: [], ...(JSON.parse(proj.board) as Partial<ProjectBoard>) } as ProjectBoard : null;
  } catch {
    return null;
  }
}
export const boardLines = (b: ProjectBoard) => [
  ...(Object.keys(BOARD_ZH) as (keyof typeof BOARD_ZH)[]).filter((k) => b[k]).map((k) => `${BOARD_ZH[k]}：${b[k]}`),
  ...b.blocks.map((x) => `${x.name}：\n${x.text}`),
];

// ---------- presets & templates ----------

/** `projectId`: the duties its owner has, which are the ones that count there. */
export function getProjectPresets(user?: UserRow, projectId?: number) {
  const owner = user && projectId ? projectFor(user, projectId).owner_id : user?.id;
  return { roles: owner ? presetsFor(owner) : ROLE_PRESETS, templates: PROJECT_TEMPLATES, mine: owner === user?.id };
}

// ---------- testability hooks ----------

export const PROGRAMS = ['claude', 'codex', 'agy'] as const;

/** What a new member could work with there: which agents are installed, and whether it can have a branch of its own. */
async function lookAround(host: Host, cwd: string): Promise<{ git: boolean; agents: string[] }> {
  const script = [
    'p=$1; case $p in "~") p=$HOME;; "~/"*) p="$HOME/${p#~/}";; esac',
    'git -C "$p" rev-parse --verify -q HEAD >/dev/null 2>&1 && echo HAS:git',
    // the way their sessions start: a login shell, and for agy also ~/.local/bin
    `bash -lc 'for a in claude codex; do command -v $a >/dev/null && echo HAS:$a; done; PATH="$HOME/.local/bin:$PATH"; command -v agy >/dev/null && echo HAS:agy; true' 2>/dev/null`,
  ].join('\n');
  const has = new Set((await host.shText(script, [cwd])).split('\n').map((l) => l.trim()));
  return { git: has.has('HAS:git'), agents: PROGRAMS.filter((a) => has.has(`HAS:${a}`)) };
}

/** The person's own words into a member's session, as if typed there. Refuses where Enter would do something else. */
async function typeInto(sess: SessionRow, text: string, urgent: boolean, clientMsgId?: string): Promise<{ dedup: boolean }> {
  const live = getLive(sess.id);
  const ready = async () => {
    if (!live?.alive || !live.screen) throw new HttpError(409, `会话「${sess.name}」没有连上，没有发出去`);
    if (live.status === 'waiting') throw new HttpError(409, '它正在等你确认，没有发出去。先打开它的对话处理一下');
    await live.screen.flush();
    if (live.screen?.promptBox() === 'none') throw new HttpError(409, '没有看到它的输入框，没有发出去。先打开它的对话看看');
    return live;
  };
  const l = await ready();
  const res = await l.serializeInput(clientMsgId, async (_, typing) => {
    await ready();
    l.onUserInput();
    await l.clearPromptInput();
    // AGY reads what is typed while it works only when told to; the others do at their next step
    await l.submitText(text, l.status === 'busy' && (urgent || sess.agent === 'agy'), typing);
  });
  return res;
}

const defaultSessionOps = {
  putUpload,
  typeInto,
  lookAround,
  createSession,
  deleteSession,
  resolveSessionCwd,
  restartSession,
  updateSessionAutoContinue,
};
export let sessionOps = { ...defaultSessionOps };

/** Test-only hook to avoid spawning real tmux processes in unit tests. */
export function setProjectSessionOpsForTest(overrides?: Partial<typeof defaultSessionOps>) {
  sessionOps = overrides ? { ...defaultSessionOps, ...overrides } : { ...defaultSessionOps };
}

// ---------- may a member start subagents ----------

/** `had`: what the member has already, among it duties that are deleted by now. */
function cleanRoles(ownerId: number, keys: unknown, key: unknown, had: ProjectRoleKey[] = []): ProjectRoleKey[] {
  const known = new Set<string>([...VALID_ROLES, ...had, ...ownRoles(ownerId).map((r) => r.name)]);
  const asked = [...new Set((Array.isArray(keys) && keys.length ? keys : [key]).map(String))];
  const gone = Array.isArray(keys) ? asked.find((k) => !known.has(k)) : undefined;
  if (gone) throw new HttpError(400, `没有「${gone}」这项职责，可能刚改名或删除了，请重新选`);
  const list = asked.filter((k) => known.has(k));
  const real = list.filter((k) => k !== 'custom');
  return real.length ? real : ['custom'];
}

/** There is always one: after it left, the next in line. */
function ensureLead(projectId: number) {
  const members = q.projectMembers.all(projectId);
  if (members.length && !members.some((m) => m.is_lead)) q.setProjectLead.run((leadOf(members) ?? members[0]).id, projectId);
}

/** Adds or changes a duty of the person's own. */
export const saveOwnRole = (user: UserRow, b: Record<string, unknown>, id?: unknown) =>
  presetOfOwn(saveRole(user, b, (n) => VALID_ROLES.has(n.toLowerCase()) || Object.values(DUTY_ZH).includes(n), id));

// ---------- validation & formatting helpers ----------

const VALID_AGENTS = new Set<'agy' | 'claude' | 'codex'>(['agy', 'claude', 'codex']);
const VALID_STATUSES = new Set<ProjectStatus>(['active', 'paused', 'archived']);
export const VALID_TASK_STATUSES = new Set<ProjectTaskStatus>(['todo', 'doing', 'review', 'blocked', 'done']);
export const VALID_TASK_PRIORITIES = new Set<ProjectTaskPriority>(['high', 'medium', 'low']);

function sanitizeShortProj(name: string): string {
  const s = name
    .replace(/[\r\n\t/\\]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 16);
  return s || 'proj';
}

function branchSlug(roleKey: string, idx: number): string {
  const s = roleKey.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `${s || 'role'}-${idx + 1}`;
}

function parseTargets(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map((x) => String(x)) : [];
  } catch {
    return [];
  }
}

export function memberStatus(sessionId: number | null): AgentStatus {
  if (!sessionId) return 'dead';
  return getLive(sessionId)?.status ?? 'dead';
}

function formatEvent(e: ProjectEventRow): ProjectEvent {
  return {
    id: e.id,
    projectId: e.project_id,
    kind: e.kind,
    title: e.title,
    content: e.content,
    fromName: e.from_name,
    targets: parseTargets(e.targets),
    createdAt: e.created_at,
  };
}

export function formatTask(t: ProjectTaskRow, memberTitles: Map<number, string>): ProjectTask {
  return {
    id: t.id,
    projectId: t.project_id,
    title: t.title,
    description: t.description,
    status: t.status,
    priority: t.priority,
    assigneeMemberId: t.assignee_member_id,
    assigneeTitle: t.assignee_member_id ? (memberTitles.get(t.assignee_member_id) ?? '') : '',
    branch: t.branch,
    createdBy: t.created_by,
    createdAt: t.created_at,
    updatedAt: t.updated_at,
    startOn: t.start_on,
    dueOn: t.due_on,
    doneAt: t.done_at,
  };
}

export function formatKv(r: ProjectKvRow): ProjectKvEntry {
  return {
    id: r.id,
    projectId: r.project_id,
    key: r.key,
    value: r.value,
    category: r.category,
    note: r.note,
    sensitive: !!r.sensitive,
    updatedBy: r.updated_by,
    updatedAt: r.updated_at,
  };
}

// ---------- access control ----------

export function projectFor(user: UserRow, id: number | string): ProjectRow {
  const row = q.projectById.get(Number(id));
  if (!row) throw new HttpError(404, '项目不存在');
  const allowed = row.owner_id === user.id || (user.role === 'admin' && !!user.see_all_sessions);
  if (!allowed) throw new HttpError(403, '无权访问该项目');
  return row;
}

// ---------- project budget / circuit breaker ----------

const budgetNotified = new Map<number, number>();

/** Who a system event is from when a member brought it about (hired, let go, took on a duty). */
export const BY_MEMBER = '成员';

function projectBudgetUsage(proj: ProjectRow, members = q.projectMembers.all(proj.id)): { since: number; count: number; sessionIds: number[] } {
  const sessionIds = members.map((m) => m.session_id).filter((id): id is number => id !== null);
  if (!sessionIds.length) return { since: 0, count: 0, sessionIds };

  let since = 0;
  for (const sid of sessionIds) {
    const h = q.sessionById.get(sid)?.human_at ?? 0;
    if (h > since) since = h;
  }
  const lastUserEv = db
    .prepare<[number], { t: number | null }>(
      `select max(created_at) as t from project_events
       where project_id = ? and (
         (kind = 'system' and from_name <> '${BY_MEMBER}')
         or (kind in ('meeting', 'broadcast') and from_name = '用户')
       )`,
    )
    .get(proj.id);
  if (lastUserEv?.t && lastUserEv.t > since) since = lastUserEv.t;

  const placeholders = sessionIds.map(() => '?').join(',');
  const row = db
    .prepare(
      `select count(*) as n from agent_mail
       where status = 'sent' and sent_at > ?
         and from_id in (${placeholders})
         and to_id in (${placeholders})`,
    )
    .get(since, ...sessionIds, ...sessionIds) as { n: number };

  return { since, count: row?.n ?? 0, sessionIds };
}

/**
 * Project-level pause and inter-agent round budget circuit breaker.
 * Called by mail.ts before delivering an inter-agent message.
 */
export function projectBudgetPause(fromSessionId: number | null, toSessionId: number): { paused: boolean; reason?: string; projectId?: number } {
  if (fromSessionId === null) return { paused: false };
  const toMember = q.projectMemberBySession.get(toSessionId);
  if (!toMember) return { paused: false };
  const fromMember = q.projectMemberBySession.get(fromSessionId);
  if (!fromMember || fromMember.project_id !== toMember.project_id) return { paused: false };

  const proj = q.projectById.get(toMember.project_id);
  if (!proj) return { paused: false };

  if (proj.status === 'paused') {
    return { paused: true, reason: `项目「${proj.name}」已暂停`, projectId: proj.id };
  }

  if (proj.max_rounds > 0) {
    const { since, count } = projectBudgetUsage(proj);
    if (count >= proj.max_rounds) {
      if (budgetNotified.get(proj.id) !== since) {
        budgetNotified.set(proj.id, since);
        push({
          sessionId: toSessionId,
          projectId: proj.id,
          kind: 'waiting',
          title: `项目「${proj.name}」触发协作轮次熔断`,
          text: `成员已连续互发 ${count} 条消息（上限 ${proj.max_rounds}），已暂停等待你确认继续`,
        });
      }
      return {
        paused: true,
        reason: `项目内连续协作已达 ${proj.max_rounds} 条上限，等待用户确认`,
        projectId: proj.id,
      };
    }
  }

  return { paused: false };
}

// When the user types in any member session, unblock queued mails for all members in that project.
hub.on('human', (id: number) => {
  const mem = q.projectMemberBySession.get(id);
  if (!mem) return;
  for (const m of q.projectMembers.all(mem.project_id)) {
    if (m.session_id && m.session_id !== id) resumeSessionMail(m.session_id);
  }
});

// ---------- queries: list & detail ----------

function buildSummary(proj: ProjectRow, hostNames: Map<number, string>): ProjectSummary {
  const members = q.projectMembers.all(proj.id);
  const tasks = q.projectTasks.all(proj.id);
  let busyCount = 0;
  let waitingCount = 0;
  const miniMembers = members.map((m) => {
    const status = memberStatus(m.session_id);
    if (status === 'busy') busyCount++;
    else if (status === 'waiting') waitingCount++;
    return {
      id: m.id,
      sessionId: m.session_id,
      roleKey: m.role_key,
      roleTitle: m.role_title,
      lead: !!m.is_lead,
      status,
      agent: m.agent,
      task: tasks.find((t) => t.assignee_member_id === m.id && t.status === 'doing')?.title ?? '',
    };
  });
  const taskCounts: Record<ProjectTaskStatus, number> = { todo: 0, doing: 0, review: 0, blocked: 0, done: 0 };
  for (const t of tasks) taskCounts[t.status] = (taskCounts[t.status] ?? 0) + 1;
  return {
    id: proj.id,
    name: proj.name,
    goal: proj.goal,
    hostId: proj.host_id,
    hostName: hostNames.get(proj.host_id) ?? '?',
    cwd: proj.cwd,
    baseBranch: proj.base_branch,
    folderId: proj.folder_id,
    status: proj.status,
    maxRounds: proj.max_rounds,
    devLimit: devLimitOf(proj),
    createdAt: proj.created_at,
    updatedAt: proj.updated_at,
    memberCount: members.length,
    busyCount,
    waitingCount,
    openTasks: tasks.length - taskCounts.done,
    doneTasks: taskCounts.done,
    taskCounts,
    stage: boardOf(proj)?.stage ?? '',
    members: miniMembers,
  };
}

export function listProjects(user: UserRow): ProjectSummary[] {
  const hostNames = new Map(q.hosts.all().map((h) => [h.id, h.name]));
  const rows = user.role === 'admin' && user.see_all_sessions ? q.projectsAll.all() : q.projectsOf.all(user.id);
  return rows.map((p) => buildSummary(p, hostNames));
}

export function getProjectDetail(user: UserRow, projectId: number): ProjectDetail {
  const proj = projectFor(user, projectId);
  const hostNames = new Map(q.hosts.all().map((h) => [h.id, h.name]));
  const summary = buildSummary(proj, hostNames);
  const memberRows = q.projectMembers.all(proj.id);
  const memberTitles = new Map(memberRows.map((m) => [m.id, m.role_title]));

  const members: ProjectMemberInfo[] = memberRows.map((m) => {
    const sess = m.session_id ? q.sessionById.get(m.session_id) : undefined;
    const live = m.session_id ? getLive(m.session_id) : undefined;
    return {
      id: m.id,
      projectId: m.project_id,
      sessionId: m.session_id,
      sessionName: sess?.name ?? '',
      roleKey: m.role_key,
      roleKeys: rolesOf(m),
      roleTitle: m.role_title,
      duty: m.duty,
      agent: m.agent,
      args: m.args,
      worktreeBranch: m.worktree_branch,
      subagents: maySpawn(m, sess),
      hiredBy: m.by_pm ? memberTitles.get(m.hired_by) || '已离队的成员' : '',
      lead: !!m.is_lead,
      canStaff: !!m.can_staff,
      canBroadcast: !!m.can_broadcast,
      status: live?.status ?? 'dead',
      activityAt: live?.activityAt || sess?.created_at || m.created_at,
      position: m.position,
    };
  });

  const tasks = q.projectTasks.all(proj.id).map((t) => formatTask(t, memberTitles));
  const kv = q.projectKv.all(proj.id).map(formatKv);

  const eventEntries: ProjectTimelineEntry[] = q.projectEvents.all(proj.id, 120).map((e) => ({
    key: `event-${e.id}`,
    source: 'event',
    kind: e.kind,
    title: e.title,
    from: e.from_name,
    targets: parseTargets(e.targets),
    text: e.content,
    at: e.created_at,
  }));

  const sessionIds = memberRows.map((m) => m.session_id).filter((id): id is number => id !== null);
  let mailEntries: ProjectTimelineEntry[] = [];
  if (sessionIds.length) {
    const placeholders = sessionIds.map(() => '?').join(',');
    const mailRows = db
      .prepare(
        `select * from agent_mail
         where from_id in (${placeholders}) or to_id in (${placeholders})
         order by created_at desc, rowid desc limit 120`,
      )
      .all(...sessionIds, ...sessionIds) as MailRow[];
    mailEntries = mailRows.map((m) => ({
      key: `mail-${m.uid}`,
      source: 'mail',
      kind: 'mail',
      title: '',
      from: m.from_name,
      fromId: m.from_id,
      system: m.from_id === null && /^项目(通知|会议|决策|巡检|闹钟|定时)?「/.test(m.from_name),
      to: m.to_name,
      toId: m.to_id,
      text: m.text,
      status: m.status,
      ask: !!m.ask,
      at: m.created_at,
    }));
  }

  const timeline = [...eventEntries, ...mailEntries]
    .sort((a, b) => (a.at !== b.at ? a.at - b.at : a.key.localeCompare(b.key)))
    .slice(-120);

  const { count } = projectBudgetUsage(proj, memberRows);
  const budgetPaused = proj.status === 'paused' || (proj.max_rounds > 0 && count >= proj.max_rounds);

  return {
    ...summary,
    members,
    tasks,
    kv,
    timeline,
    board: boardOf(proj),
    roundsUsed: count,
    budgetPaused,
  };
}

// ---------- docs rendering & host sync ----------

export function renderProjectMd(proj: ProjectRow, members: (ProjectMemberRow & { sessionName?: string })[]): string {
  const lines = [
    `# 项目：${proj.name}`,
    '',
    `- **状态**：${proj.status}`,
    `- **工作目录**：\`${proj.cwd}\``,
    ...(proj.base_branch ? [`- **基准分支**：\`${proj.base_branch}\``] : []),
    `- **协作熔断阈值**：${proj.max_rounds > 0 ? `连续 ${proj.max_rounds} 条消息` : '不限制'}`,
    '',
    '## 项目目标',
    '',
    proj.goal || '（暂未填写）',
    '',
    '## 团队成员',
    '',
    '| 成员 | 会话名 | Agent | 分支 | 职责 |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const m of members) {
    const sessName = m.sessionName ?? (m.session_id ? q.sessionById.get(m.session_id)?.name ?? '' : '');
    const dutyOne = m.duty.replace(/[\r\n|]+/g, ' ').trim();
    lines.push(`| ${m.role_title}（${dutiesOf(m)}）${m.is_lead ? '，主联系人' : ''} | \`${sessName || '-'}\` | ${m.agent}${m.subagents ? '' : '（不许开子 Agent）'} | ${m.worktree_branch ? `\`${m.worktree_branch}\`` : '-'} | ${dutyOne} |`);
  }
  lines.push(
    '',
    '## 协作工具（`~/.local/bin/tw`）',
    '',
    '- `tw team` — 查看团队成员、在线状态与待办数',
    '- `tw send <成员名> "内容"` — 给指定队友发消息',
    '- `tw ask <成员名> "问题"` — 提问并等待回复',
    '- `tw board` — 看项目方向、概况、成员在做什么和任务数；由主联系人用 `tw board set` 维护',
    '- `tw task list | add | update | done` — 读写项目任务看板（自动同步 `.tw-project/BOARD.md`）',
    '- `tw info list | get <key> | set <key> <val> | del <key>` — 读写项目持久信息库（自动同步 `.tw-project/VAULT.md`）',
    '- `tw doc list | add <文件> | del <文件>` — 文档看板，给用户看的文档；写在 `.tw-project/` 里的自动列出',
    '- `tw broadcast "内容"` — 全员广播（要有这项权限）',
    '- `tw report --title "标题" "进展"` — 向用户发送重要进展汇报（直接弹窗提醒）',
    '',
  );
  return lines.join('\n');
}

export function renderBoardMd(proj: ProjectRow, members: ProjectMemberRow[], tasks: ProjectTaskRow[]): string {
  const titles = new Map(members.map((m) => [m.id, m.role_title]));
  const counts: Record<ProjectTaskStatus, number> = { todo: 0, doing: 0, review: 0, blocked: 0, done: 0 };
  for (const t of tasks) counts[t.status] = (counts[t.status] ?? 0) + 1;

  const board = boardOf(proj);
  const lines = [
    `# 项目看板：${proj.name}`,
    '',
    ...(board ? [...boardLines(board).map((l) => `- ${l.replace(/\n/g, '\n  ')}`), ''] : []),
    `> 进行中 ${counts.doing} · 待验收 ${counts.review} · 阻塞 ${counts.blocked} · 待办 ${counts.todo} · 已完成 ${counts.done}`,
    '',
  ];

  const order: ProjectTaskStatus[] = ['doing', 'review', 'blocked', 'todo', 'done'];
  for (const st of order) {
    const group = tasks.filter((t) => t.status === st);
    lines.push(`## ${TASK_STATUS_ZH[st]} (${group.length})`, '');
    if (!group.length) {
      lines.push('_暂无_', '');
      continue;
    }
    for (const t of group) {
      const who = t.assignee_member_id ? titles.get(t.assignee_member_id) || `#${t.assignee_member_id}` : '未指派';
      const when = t.start_on || t.due_on ? ` · ${t.start_on || '?'} 至 ${t.due_on || '?'}` : '';
      const br = t.branch ? ` · 分支 \`${t.branch}\`` : '';
      const prio = TASK_PRIORITY_ZH[t.priority] ?? t.priority;
      lines.push(`- **#${t.id}** [${prio}] ${t.title} — 执行人：${who}${when}${br}`);
      if (t.description) lines.push(`  - ${t.description.replace(/\r?\n/g, '\n    ')}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function renderVaultMd(proj: ProjectRow, kvRows: ProjectKvRow[]): string {
  const lines = [
    `# 信息看板 (VAULT)：${proj.name}`,
    '',
    '> **安全提示**：本文件由 Banyan 自动维护，包含项目共享的 IP、端口、路径、API Key/Token 等持久化信息。`.tw-project/` 已自动加入 `.git/info/exclude`，**严禁**强制提交或推送到 Git 仓库。',
    '',
  ];
  if (!kvRows.length) {
    lines.push('_当前暂无持久化信息条目。使用 `tw info set <key> <value> [--category 类别] [--note 备注] [--secret]` 添加。_', '');
  } else {
    const byCat = new Map<string, ProjectKvRow[]>();
    for (const r of kvRows) {
      const cat = r.category || '通用';
      byCat.set(cat, [...(byCat.get(cat) ?? []), r]);
    }
    for (const [cat, list] of byCat) {
      lines.push(`## ${cat}`, '');
      for (const r of list) {
        const tag = r.sensitive ? ' `[敏感]`' : '';
        const note = r.note ? ` — ${r.note}` : '';
        if (r.value.includes('\n')) {
          lines.push(`- **${r.key}**${tag}${note} *(更新：${r.updated_by})*`, '```', r.value, '```');
        } else {
          lines.push(`- **${r.key}**${tag}: \`${r.value}\`${note} *(更新：${r.updated_by})*`);
        }
      }
      lines.push('');
    }
  }
  lines.push(
    '## 常用命令',
    '',
    '- `tw info list` — 查看所有信息条目（敏感值默认脱敏显示）',
    '- `tw info get <key>` — 获取某个条目的完整原文值',
    '- `tw info set <key> <value> [--category 类别] [--note 备注] [--secret]` — 新增或更新条目',
    '- `tw info del <key>` — 删除条目',
    '',
  );
  return lines.join('\n');
}

/**
 * Best-effort sync of `.tw-project/{PROJECT.md,BOARD.md,VAULT.md}` on the project host.
 * Ensures `.tw-project/` is excluded in `.git/info/exclude` and `VAULT.md` is chmod 600.
 */
export function syncProjectDocs(projId: number): Promise<void> {
  const cur = docSync.get(projId);
  // one write at a time, so an older one can't land last; whatever changes meanwhile goes into one more
  if (cur) return (cur.next ??= cur.running.then(() => startDocSync(projId)));
  return startDocSync(projId);
}

const docSync = new Map<number, { running: Promise<void>; next?: Promise<void> }>();

/** Resolves once no document is being written. */
export async function docsSettled(): Promise<void> {
  while (docSync.size) await Promise.all([...docSync.values()].map((e) => e.next ?? e.running));
}

function startDocSync(projId: number): Promise<void> {
  const entry: { running: Promise<void>; next?: Promise<void> } = {
    running: writeProjectDocs(projId)
      .catch(() => {})
      .then(() => {
        if (!entry.next) docSync.delete(projId);
      }),
  };
  docSync.set(projId, entry);
  return entry.running;
}

async function writeProjectDocs(projId: number): Promise<void> {
  const proj = q.projectById.get(projId);
  if (!proj) return;
  const host = getHost(proj.host_id);
  if (!host) return;

  const members = q.projectMembers.all(proj.id);
  const tasks = q.projectTasks.all(proj.id);
  const kvRows = q.projectKv.all(proj.id);

  const projB64 = Buffer.from(renderProjectMd(proj, members), 'utf8').toString('base64');
  const boardB64 = Buffer.from(renderBoardMd(proj, members, tasks), 'utf8').toString('base64');
  const vaultB64 = Buffer.from(renderVaultMd(proj, kvRows), 'utf8').toString('base64');

  const script = [
    'p=$1',
    'case $p in "~") p=$HOME;; "~/"*) p="$HOME/${p#~/}";; esac',
    'mkdir -p "$p/.tw-project" || exit 1',
    'd="$p/.tw-project"',
    'b64dec() { base64 -d 2>/dev/null || base64 -D; }',
    'printf "%s" "$2" | b64dec > "$d/PROJECT.md.tmp" && mv -f "$d/PROJECT.md.tmp" "$d/PROJECT.md"',
    'printf "%s" "$3" | b64dec > "$d/BOARD.md.tmp" && mv -f "$d/BOARD.md.tmp" "$d/BOARD.md"',
    'umask 077',
    'printf "%s" "$4" | b64dec > "$d/VAULT.md.tmp" && chmod 600 "$d/VAULT.md.tmp" && mv -f "$d/VAULT.md.tmp" "$d/VAULT.md"',
    'gd=$(git -C "$p" rev-parse --git-common-dir 2>/dev/null || ([ -d "$p/.git" ] && printf "%s" "$p/.git"))',
    'if [ -n "$gd" ]; then',
    '  case "$gd" in /*) ;; *) gd="$p/$gd" ;; esac',
    '  mkdir -p "$gd/info" 2>/dev/null || true',
    '  ex="$gd/info/exclude"',
    '  if [ -w "$gd/info" ] && ! grep -qxF ".tw-project/" "$ex" 2>/dev/null; then',
    '    printf "\\n.tw-project/\\n" >> "$ex"',
    '  fi',
    'fi',
  ].join('\n');

  try {
    await host.shText(script, [proj.cwd, projB64, boardB64, vaultB64]);
  } catch {
    /* host offline or unavailable: best-effort, never fail callers */
  }
}

// ---------- project CRUD ----------

export interface CreateProjectMemberInput {
  roleKey?: ProjectRoleKey;
  /** several duties; roleKey is then left out */
  roleKeys?: ProjectRoleKey[];
  /** the one the person talks to by default; without any, whoever manages the project */
  lead?: boolean;
  canStaff?: boolean;
  /** left out: as the role has it (a PM or architect may) */
  canBroadcast?: boolean;
  roleTitle?: string;
  duty?: string;
  agent?: 'agy' | 'claude' | 'codex';
  args?: string;
  useWorktree?: boolean;
  worktreeBranch?: string;
  /** may start subagents; left out: yes, unless it only manages or keeps records */
  subagents?: boolean;
  autoContinue?: unknown;
}

export interface CreateProjectInput {
  name: string;
  goal?: string;
  hostId: number;
  cwd?: string;
  baseBranch?: string;
  maxRounds?: number;
  devLimit?: number;
  members: CreateProjectMemberInput[];
}

const cleanLimit = (v: unknown, was = 0) => (v !== undefined && Number.isFinite(Number(v)) ? Math.min(20, Math.max(0, Math.round(Number(v)))) : was);

/** Teammates are written to by name, so no two have the same. */
export function freeTitle(title: string, members: { role_title: string }[]): string {
  const taken = new Set(members.map((m) => m.role_title.toLowerCase()));
  let t = title;
  for (let i = 2; taken.has(t.toLowerCase()); i++) t = `${title.slice(0, 36)} ${i}`;
  return t;
}

function normalizeMemberInput(ownerId: number, m: CreateProjectMemberInput, idx: number, projId: number) {
  const roleKeys = cleanRoles(ownerId, m.roleKeys, m.roleKey);
  const roleKey = roleKeys[0];
  const known = new Map(presetsFor(ownerId).map((p) => [p.key, p]));
  const preset = known.get(roleKey)!;
  const roleTitle = String(m.roleTitle || preset.title).trim().slice(0, 40) || preset.title;
  const duty = String(m.duty !== undefined ? m.duty : roleKeys.map((k) => known.get(k)!.duty).join('\n')).trim().slice(0, 2000);
  const agent: 'agy' | 'claude' | 'codex' = VALID_AGENTS.has(m.agent as any) ? (m.agent as 'agy' | 'claude' | 'codex') : preset.defaultAgent;
  const subagents = typeof m.subagents === 'boolean' ? m.subagents : roleKeys.some((k) => known.get(k)!.own?.subagents ?? !COORDINATORS.has(k));
  const args = argsWithSubagents(agent, String(m.args || '').replace(/[\r\n]/g, ' ').trim().slice(0, 400), subagents);
  const useWorktree = typeof m.useWorktree === 'boolean' ? m.useWorktree : preset.defaultWorktree;
  const worktreeBranch = useWorktree ? String(m.worktreeBranch || '').trim().slice(0, 100) || `proj-${projId}-${branchSlug(roleKey, idx)}` : '';
  const perms = {
    role_keys: roleKeys.join(','),
    can_staff: Number(m.canStaff === true),
    can_broadcast: Number(typeof m.canBroadcast === 'boolean' ? m.canBroadcast : roleKeys.includes('pm') || roleKeys.includes('architect')),
  };
  return { roleKey, roleTitle, duty, agent, args, subagents, useWorktree, worktreeBranch, autoContinue: m.autoContinue, perms };
}

export async function createProject(user: UserRow, input: CreateProjectInput): Promise<ProjectDetail> {
  const name = String(input.name || '').trim().slice(0, 60);
  if (!name) throw new HttpError(400, '项目名称不能为空');
  const goal = String(input.goal || '').trim().slice(0, 4000);
  const hostRow = q.hostById.get(Number(input.hostId));
  if (!hostRow || !canUseHost(user, hostRow)) throw new HttpError(400, '主机无效');
  if (!Array.isArray(input.members) || input.members.length === 0) throw new HttpError(400, '请至少添加一名团队成员');
  if (input.members.length > 20) throw new HttpError(400, '团队成员最多 20 人');

  const rawCwd = normalizeSessionCwd(typeof input.cwd === 'string' ? input.cwd : undefined);
  const hostObj = getHost(hostRow.id);
  const cwd = hostObj ? await sessionOps.resolveSessionCwd(hostObj, rawCwd).catch(() => rawCwd) : rawCwd;
  const baseBranch = String(input.baseBranch || '').trim().slice(0, 100);
  const maxRounds = Number.isFinite(Number(input.maxRounds)) ? Math.min(1000, Math.max(0, Math.round(Number(input.maxRounds)))) : 30;

  const now = Date.now();
  const folderPos = Math.max(0, ...q.foldersOf.all(user.id).map((f) => f.position + 1));
  const folderName = `📁 ${name}`.slice(0, 40);
  const folderId = Number(q.insertFolder.run(user.id, folderName, goal.slice(0, 120), folderPos, now).lastInsertRowid);

  const projId = Number(
    q.insertProject.run({
      owner_id: user.id,
      name,
      goal,
      host_id: hostRow.id,
      cwd,
      base_branch: baseBranch,
      folder_id: folderId,
      status: 'active',
      max_rounds: maxRounds,
      dev_limit: cleanLimit(input.devLimit),
      created_at: now,
      updated_at: now,
    }).lastInsertRowid,
  );

  const shortProj = sanitizeShortProj(name);
  const createdSessions: { sessionId: number; removeWorktree: boolean }[] = [];
  const roster: (ProjectMemberRow & { sessionName: string })[] = [];

  try {
    for (let i = 0; i < input.members.length; i++) {
      const m = normalizeMemberInput(user.id, input.members[i], i, projId);
      m.roleTitle = freeTitle(m.roleTitle, roster);
      const sessName = freeName(user.id, `${shortProj}-${m.roleTitle}`.slice(0, 56));
      const sess = await sessionOps.createSession(user, {
        name: sessName,
        agent: m.agent,
        hostId: hostRow.id,
        cwd,
        args: m.args,
        groupId: null,
        share: 'none',
        worktree: m.useWorktree ? { branch: m.worktreeBranch, base: baseBranch || undefined } : undefined,
      });
      createdSessions.push({ sessionId: sess.id, removeWorktree: m.useWorktree });

      const note = `[${name}] ${m.roleTitle}`.slice(0, 500);
      q.setNote.run(note, sess.id);
      q.setAgentMail.run(1, sess.id);
      q.assignFolder.run(user.id, sess.id, folderId);
      const live = getLive(sess.id);
      if (live) {
        live.row.note = note;
        live.row.agent_mail = 1;
      }
      if (m.autoContinue && typeof m.autoContinue === 'object') {
        sessionOps.updateSessionAutoContinue(sess.id, m.autoContinue);
      }

      const memberId = Number(
        q.insertProjectMember.run({
          project_id: projId,
          session_id: sess.id,
          role_key: m.roleKey,
          role_title: m.roleTitle,
          duty: m.duty,
          agent: m.agent,
          args: m.args,
          worktree_branch: m.worktreeBranch,
          subagents: Number(m.subagents),
          position: i,
          created_at: now,
          is_lead: 0,
          ...m.perms,
        }).lastInsertRowid,
      );
      const memberRow = q.projectMemberById.get(memberId)!;
      roster.push({ ...memberRow, sessionName: sess.name });
    }
  } catch (e: any) {
    // Roll back partially created sessions, folder, and project row.
    for (const s of createdSessions) {
      await sessionOps.deleteSession(s.sessionId, { removeWorktree: s.removeWorktree && 'clean' }).catch(() => {});
    }
    q.deleteProject.run(projId);
    q.deleteFolder.run(folderId);
    throw new HttpError(500, `创建项目成员失败：${e?.message || e}`);
  }

  const chosen = input.members.findIndex((m) => m.lead === true);
  if (chosen >= 0) q.setProjectLead.run(roster[chosen].id, projId);
  ensureLead(projId);
  for (const r of roster) r.is_lead = q.projectMemberById.get(r.id)!.is_lead;

  const proj = q.projectById.get(projId)!;
  q.insertProjectEvent.run({
    project_id: projId,
    kind: 'system',
    title: '项目创建',
    content: `已创建项目「${name}」，共 ${roster.length} 名成员：${roster.map((r) => `${r.role_title}(${r.sessionName})`).join('、')}`,
    from_name: '系统',
    targets: JSON.stringify(roster.map((r) => r.sessionName)),
    created_at: now,
  });

  // Best-effort docs sync & async onboarding messages (never block HTTP response).
  void syncProjectDocs(projId);
  for (const member of roster) {
    try {
      const prompt = buildOnboardingPrompt(proj, member, roster);
      const mail = sendMail({ ownerId: user.id, row: null, label: `项目「${proj.name}」` }, member.sessionName, prompt);
      void dispatch(mail);
    } catch {
      /* ignore onboarding mail failure */
    }
  }

  hub.emit('list');
  return getProjectDetail(user, projId);
}

export function updateProject(
  user: UserRow,
  projectId: number,
  patch: {
    name?: string;
    goal?: string;
    baseBranch?: string;
    status?: ProjectStatus;
    maxRounds?: number;
    devLimit?: number;
  },
): ProjectDetail {
  const proj = projectFor(user, projectId);
  const name = typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim().slice(0, 60) : proj.name;
  const goal = typeof patch.goal === 'string' ? patch.goal.trim().slice(0, 4000) : proj.goal;
  const baseBranch = typeof patch.baseBranch === 'string' ? patch.baseBranch.trim().slice(0, 100) : proj.base_branch;
  const status: ProjectStatus = VALID_STATUSES.has(patch.status as ProjectStatus) ? (patch.status as ProjectStatus) : proj.status;
  const maxRounds =
    patch.maxRounds !== undefined && Number.isFinite(Number(patch.maxRounds))
      ? Math.min(1000, Math.max(0, Math.round(Number(patch.maxRounds))))
      : proj.max_rounds;
  const devLimit = cleanLimit(patch.devLimit, proj.dev_limit);

  const now = Date.now();
  q.updateProject.run({
    id: proj.id,
    name,
    goal,
    base_branch: baseBranch,
    status,
    max_rounds: maxRounds,
    dev_limit: devLimit,
    updated_at: now,
  });

  if (proj.folder_id && (name !== proj.name || goal !== proj.goal)) {
    const f = q.folderById.get(proj.folder_id);
    if (f) q.updateFolder.run(`📁 ${name}`.slice(0, 40), goal.slice(0, 120), f.position, f.id);
  }

  void syncProjectDocs(proj.id);
  hub.emit('list');
  return getProjectDetail(user, proj.id);
}

export async function deleteProject(user: UserRow, projectId: number, deleteSessions = false): Promise<{ ok: true; keptWorktrees: string[]; notDeleted: string[] }> {
  const proj = projectFor(user, projectId);
  const members = q.projectMembers.all(proj.id);
  const keptWorktrees: string[] = []; // hold work that isn't committed
  const notDeleted: string[] = []; // sessions whose machine is away: they stay in the list, waiting for it

  if (deleteSessions) {
    for (const m of members) {
      if (!m.session_id) continue;
      const sess = q.sessionById.get(m.session_id);
      if (sess && canManageSession(user, sess)) {
        const kept = await sessionOps.deleteSession(m.session_id, { removeWorktree: m.worktree_branch ? 'clean' : false }).catch((e) => void notDeleted.push(`${sess.name}：${e.message}`));
        if (kept) keptWorktrees.push(kept);
      }
    }
    if (proj.folder_id) {
      const f = q.folderById.get(proj.folder_id);
      if (f && f.owner_id === proj.owner_id) q.deleteFolder.run(f.id);
    }
  }

  q.deleteProject.run(proj.id);
  budgetNotified.delete(proj.id);
  hub.emit('list');
  return { ok: true, keptWorktrees, notDeleted };
}

// ---------- member management ----------

export interface AddMemberInput extends CreateProjectMemberInput {
  sessionId?: number;
}

/** `hired`: a member takes it on, for this reason. `back`: it was in the team before and knows its way around. */
export async function addProjectMember(user: UserRow, projectId: number, input: AddMemberInput, hired?: { by: ProjectMemberRow; why: string }, back = false): Promise<ProjectDetail> {
  const proj = projectFor(user, projectId);
  const existingMembers = q.projectMembers.all(proj.id);
  if (existingMembers.length >= 20) throw new HttpError(400, '团队成员已达上限（20 人）');
  const nextPos = existingMembers.length ? Math.max(...existingMembers.map((m) => m.position)) + 1 : 0;
  const now = Date.now();

  let sess: SessionRow;
  let roleKey: ProjectRoleKey;
  let roleTitle: string;
  let duty: string;
  let agent: 'agy' | 'claude' | 'codex';
  let args: string;
  let worktreeBranch: string;
  let subagents = true; // of a session that joins: as its options have it
  let perms: ReturnType<typeof normalizeMemberInput>['perms'];

  if (input.sessionId) {
    const found = q.sessionById.get(Number(input.sessionId));
    if (!found || accessOf(user, found) !== 'control') throw new HttpError(404, '会话不存在或无控制权限');
    if (goingAway(found.id)) throw new HttpError(409, '这个会话正在等待删除，先取消删除');
    if (found.agent === 'bash') throw new HttpError(400, '普通终端会话不能加入项目团队');
    const bound = q.projectMemberBySession.get(found.id);
    if (bound) {
      throw new HttpError(409, bound.project_id === proj.id ? '该会话已在当前项目团队中' : '该会话已属于其他项目');
    }
    const m = normalizeMemberInput(proj.owner_id, { ...input, agent: found.agent, useWorktree: false }, nextPos, proj.id);
    m.roleTitle = freeTitle(m.roleTitle, existingMembers);
    sess = found;
    roleKey = m.roleKey;
    perms = m.perms;
    roleTitle = m.roleTitle;
    duty = m.duty;
    agent = found.agent;
    args = found.args;
    worktreeBranch = String(input.worktreeBranch || '').trim().slice(0, 100);
    if (back && typeof input.subagents === 'boolean') subagents = input.subagents;

    q.setAgentMail.run(1, sess.id);
    if (proj.folder_id) q.assignFolder.run(proj.owner_id, sess.id, proj.folder_id);
    const live = getLive(sess.id);
    if (live) live.row.agent_mail = 1;
  } else {
    const m = normalizeMemberInput(proj.owner_id, input, nextPos, proj.id);
    m.roleTitle = freeTitle(m.roleTitle, existingMembers);
    const shortProj = sanitizeShortProj(proj.name);
    const sessName = freeName(proj.owner_id, `${shortProj}-${m.roleTitle}`.slice(0, 56));
    const owner = q.userById.get(proj.owner_id) ?? user;
    try {
      sess = await sessionOps.createSession(owner, {
        name: sessName,
        agent: m.agent,
        hostId: proj.host_id,
        cwd: proj.cwd,
        args: m.args,
        groupId: null,
        share: 'none',
        worktree: m.useWorktree ? { branch: m.worktreeBranch, base: proj.base_branch || undefined } : undefined,
      });
    } catch (e: any) {
      throw new HttpError(500, `创建成员会话失败：${e?.message || e}`);
    }
    const note = `[${proj.name}] ${m.roleTitle}`.slice(0, 500);
    q.setNote.run(note, sess.id);
    q.setAgentMail.run(1, sess.id);
    if (proj.folder_id) q.assignFolder.run(proj.owner_id, sess.id, proj.folder_id);
    const live = getLive(sess.id);
    if (live) {
      live.row.note = note;
      live.row.agent_mail = 1;
    }
    if (m.autoContinue && typeof m.autoContinue === 'object') {
      sessionOps.updateSessionAutoContinue(sess.id, m.autoContinue);
    }
    roleKey = m.roleKey;
    perms = m.perms;
    roleTitle = m.roleTitle;
    duty = m.duty;
    agent = m.agent;
    args = m.args;
    worktreeBranch = m.worktreeBranch;
    subagents = m.subagents;
  }

  const memberId = Number(
    q.insertProjectMember.run({
      project_id: proj.id,
      session_id: sess.id,
      role_key: roleKey,
      role_title: roleTitle,
      duty,
      agent,
      args,
      worktree_branch: worktreeBranch,
      subagents: Number(subagents),
      position: nextPos,
      created_at: now,
      is_lead: 0,
      ...perms,
    }).lastInsertRowid,
  );
  if (hired) q.setMemberHiredBy.run(hired.by.id, memberId);
  if (input.lead === true) q.setProjectLead.run(memberId, proj.id);
  ensureLead(proj.id);
  q.touchProject.run(now, proj.id);
  q.insertProjectEvent.run({
    project_id: proj.id,
    kind: 'system',
    title: back ? '成员归队' : hired ? HIRED : '新增成员',
    content: back
      ? `${roleTitle}（${sess.name}）回到团队${hired ? `，由「${hired.by.role_title}」召回` : ''}`
      : `新成员 ${roleTitle}（${sess.name}）已加入项目${hired ? `，由「${hired.by.role_title}」增加。原因：${hired.why}` : ''}`,
    from_name: hired ? BY_MEMBER : '系统',
    targets: JSON.stringify([sess.name]),
    created_at: now,
  });

  const allRoster = q.projectMembers.all(proj.id).map((r) => ({
    ...r,
    sessionName: r.session_id ? (q.sessionById.get(r.session_id)?.name ?? '') : '',
  }));
  const added = allRoster.find((r) => r.id === memberId);
  if (added && back) noteTold(proj, added, allRoster); // nothing new to it, so it isn't woken
  else if (added) {
    try {
      const mail = sendMail(
        { ownerId: proj.owner_id, row: null, label: `项目「${proj.name}」` },
        sess.name,
        buildOnboardingPrompt(proj, added, allRoster),
      );
      void dispatch(mail);
    } catch {
      /* best-effort onboarding */
    }
  }

  void syncProjectDocs(proj.id);
  hub.emit('list');
  return getProjectDetail(user, proj.id);
}

export function updateProjectMember(
  user: UserRow,
  projectId: number,
  memberId: number,
  patch: { roleKey?: ProjectRoleKey; roleKeys?: ProjectRoleKey[]; roleTitle?: string; duty?: string; worktreeBranch?: string; lead?: boolean; canStaff?: boolean; canBroadcast?: boolean },
): ProjectDetail {
  const proj = projectFor(user, projectId);
  const member = q.projectMemberById.get(memberId);
  if (!member || member.project_id !== proj.id) throw new HttpError(404, '成员不存在');

  const roleKeys = patch.roleKeys !== undefined || patch.roleKey !== undefined ? cleanRoles(proj.owner_id, patch.roleKeys, patch.roleKey, rolesOf(member)) : rolesOf(member);
  const roleTitle = typeof patch.roleTitle === 'string' && patch.roleTitle.trim() ? patch.roleTitle.trim().slice(0, 40) : member.role_title;
  if (roleTitle !== member.role_title && q.projectMembers.all(proj.id).some((m) => m.id !== member.id && m.role_title.toLowerCase() === roleTitle.toLowerCase())) throw new HttpError(409, `团队里已经有「${roleTitle}」了，换个名字`);
  const duty = typeof patch.duty === 'string' ? patch.duty.trim().slice(0, 2000) : member.duty;
  const worktreeBranch = typeof patch.worktreeBranch === 'string' ? patch.worktreeBranch.trim().slice(0, 100) : member.worktree_branch;

  q.updateProjectMember.run({
    id: member.id,
    role_key: roleKeys[0],
    role_keys: roleKeys.join(','),
    role_title: roleTitle,
    duty,
    worktree_branch: worktreeBranch,
    can_staff: typeof patch.canStaff === 'boolean' ? Number(patch.canStaff) : member.can_staff,
    can_broadcast: typeof patch.canBroadcast === 'boolean' ? Number(patch.canBroadcast) : member.can_broadcast,
  });
  if (patch.lead === true) q.setProjectLead.run(member.id, proj.id); // giving it up: by choosing another

  if (member.session_id && roleTitle !== member.role_title) {
    const note = `[${proj.name}] ${roleTitle}`.slice(0, 500);
    q.setNote.run(note, member.session_id);
    const live = getLive(member.session_id);
    if (live) live.row.note = note;
  }

  q.touchProject.run(Date.now(), proj.id);
  void syncProjectDocs(proj.id);
  hub.emit('list');
  return getProjectDetail(user, proj.id);
}

/**
 * Allows or forbids a member to start subagents. Its options only count from the start of the agent, so
 * its session is restarted (the conversation goes on); AGY is told instead.
 */
export async function setMemberSubagents(user: UserRow, projectId: number, memberId: number, allowed: boolean): Promise<ProjectDetail> {
  const proj = projectFor(user, projectId);
  const member = q.projectMemberById.get(memberId);
  if (!member || member.project_id !== proj.id) throw new HttpError(404, '成员不存在');
  const sess = member.session_id ? q.sessionById.get(member.session_id) : undefined;
  if (maySpawn(member, sess) === allowed) return getProjectDetail(user, proj.id);
  if (sess && accessOf(user, sess) !== 'control') throw new HttpError(403, '没有这个会话的控制权限');

  if (sess && NO_SUBAGENTS[member.agent]) {
    if (sess.adopted) throw new HttpError(400, `「${sess.name}」是接管的会话，请在它的会话设置里改启动参数`);
    const args = argsWithSubagents(member.agent, sess.args, allowed);
    if (args.length > 500) throw new HttpError(400, '启动参数太长');
    await sessionOps.restartSession(sess.id, args);
    q.setMemberSubagents.run(Number(allowed), args, member.id);
  } else {
    q.setMemberSubagents.run(Number(allowed), argsWithSubagents(member.agent, member.args, allowed), member.id);
    if (sess) void dispatch(sendMail({ ownerId: proj.owner_id, row: null, label: `项目「${proj.name}」` }, sess.name, allowed ? '用户现在允许你开子 Agent 了。不用回复。' : `从现在起：${SUBAGENT_RULE}。不用回复。`));
  }
  q.touchProject.run(Date.now(), proj.id);
  void syncProjectDocs(proj.id);
  hub.emit('list');
  return getProjectDetail(user, proj.id);
}

export async function removeProjectMember(user: UserRow, projectId: number, memberId: number, deleteSess = false, by = '系统'): Promise<ProjectDetail & { keptWorktrees: string[]; notDeleted: string[] }> {
  const proj = projectFor(user, projectId);
  const member = q.projectMemberById.get(memberId);
  if (!member || member.project_id !== proj.id) throw new HttpError(404, '成员不存在');

  const sess = member.session_id ? q.sessionById.get(member.session_id) : undefined;
  if (sess) q.saveFormer.run(sess.id, proj.id, JSON.stringify(member), Date.now());
  q.deleteProjectMember.run(member.id);
  ensureLead(proj.id);
  let kept: string | void = undefined;
  const notDeleted: string[] = [];

  if (deleteSess && member.session_id && sess && canManageSession(user, sess)) {
    kept = await sessionOps.deleteSession(member.session_id, { removeWorktree: member.worktree_branch ? 'clean' : false }).catch((e) => void notDeleted.push(`${sess.name}：${e.message}`));
  }

  const now = Date.now();
  q.touchProject.run(now, proj.id);
  q.insertProjectEvent.run({
    project_id: proj.id,
    kind: 'system',
    title: '移除成员',
    content: `已将 ${member.role_title}${sess ? `（${sess.name}）` : ''} 移出项目${kept ? `；工作目录里有没提交的改动，已保留：${kept}` : ''}${notDeleted.length ? `；会话${notDeleted[0]}` : ''}`,
    from_name: by,
    targets: JSON.stringify(sess ? [sess.name] : []),
    created_at: now,
  });

  void syncProjectDocs(proj.id);
  hub.emit('list');
  return { ...getProjectDetail(user, proj.id), keptWorktrees: kept ? [kept] : [], notDeleted };
}

/**
 * Another session takes a member's place: the role, duty and tasks stay, the one that had it leaves the
 * team but keeps running. Teammates aren't told (each would spend a turn on it): see `successor`.
 */
export async function replaceProjectMember(user: UserRow, projectId: number, memberId: number, sessionId: number): Promise<ProjectDetail> {
  const proj = projectFor(user, projectId);
  const member = q.projectMemberById.get(memberId);
  if (!member || member.project_id !== proj.id) throw new HttpError(404, '成员不存在');
  const sess = q.sessionById.get(Number(sessionId));
  if (!sess || accessOf(user, sess) !== 'control') throw new HttpError(404, '会话不存在或无控制权限');
  if (goingAway(sess.id)) throw new HttpError(409, '这个会话正在等待删除，先取消删除');
  if (sess.agent === 'bash') throw new HttpError(400, '普通终端会话不能加入项目团队');
  const bound = q.projectMemberBySession.get(sess.id);
  if (bound) throw new HttpError(409, bound.project_id === proj.id ? '该会话已在当前项目团队中' : '该会话已属于其他项目');

  const old = member.session_id ? q.sessionById.get(member.session_id) : undefined;
  const was = [...new Set([...member.was.split('\n'), old?.name ?? ''])].filter((n) => n && n !== sess.name);
  q.replaceMember.run({ id: member.id, session_id: sess.id, agent: sess.agent, args: sess.args, worktree_branch: '', was: was.join('\n') });
  const note = `[${proj.name}] ${member.role_title}`.slice(0, 500);
  q.setAgentMail.run(1, sess.id);
  if (!sess.note) q.setNote.run(note, sess.id);
  if (proj.folder_id) q.assignFolder.run(proj.owner_id, sess.id, proj.folder_id);
  const live = getLive(sess.id);
  if (live) {
    live.row.agent_mail = 1;
    if (!live.row.note) live.row.note = note;
  }
  // it no longer is what its note says
  if (old && old.note === note) {
    q.setNote.run('', old.id);
    const l = getLive(old.id);
    if (l) l.row.note = '';
  }

  const now = Date.now();
  q.touchProject.run(now, proj.id);
  q.insertProjectEvent.run({
    project_id: proj.id,
    kind: 'system',
    title: '成员换人',
    content: `${member.role_title} 由「${sess.name}」${old ? `接替「${old.name}」` : '担任'}，职责和任务不变`,
    from_name: '系统',
    targets: JSON.stringify([sess.name]),
    created_at: now,
  });

  const roster = q.projectMembers.all(proj.id).map((m) => ({ ...m, sessionName: m.session_id ? (q.sessionById.get(m.session_id)?.name ?? '') : '' }));
  const open = q.projectTasks.all(proj.id).filter((t) => t.assignee_member_id === member.id && t.status !== 'done');
  const handover = [
    old ? `- 你接替「${old.name}」担任 ${member.role_title}，它已退出团队，会话还在。需要了解之前的进展时问它：\`~/.local/bin/tw ask ${shq(old.name)} "问题"\`，一次问全` : `- 你来担任 ${member.role_title}。`,
    ...(old && member.worktree_branch ? [`- 它的代码在 ${old.cwd}，分支 ${member.worktree_branch}`] : []),
    `- 名下没完成的任务：${open.length ? open.map((t) => `#${t.id} ${t.title}`).join('；') : '没有'}`,
    '- 不用通知队友，发给它的团队消息会自动转给你',
  ];
  try {
    const label = `项目「${proj.name}」`;
    void dispatch(sendMail({ ownerId: proj.owner_id, row: null, label }, sess.name, buildOnboardingPrompt(proj, roster.find((m) => m.id === member.id)!, roster, handover)));
  } catch {
    /* best-effort onboarding */
  }
  void syncProjectDocs(proj.id);
  hub.emit('list');
  return getProjectDetail(user, proj.id);
}

/** The session of the teammate with this name: inside a team, members are written to by name. */
export function teammate(sender: SessionRow | null, to: string): string | null {
  const me = sender && q.projectMemberBySession.get(sender.id);
  if (!me) return null;
  const name = to.trim().replace(/^@/, '').toLowerCase();
  const mates = q.projectMembers.all(me.project_id).map((m) => ({ m, sess: m.session_id ? (q.sessionById.get(m.session_id)?.name ?? '') : '' }));
  if (!name || mates.some((x) => x.sess === to.trim())) return null;
  const hit = mates.filter((x) => x.sess && x.m.role_title.toLowerCase() === name);
  return hit.length === 1 ? hit[0].sess : null; // two from before names had to differ: by session name
}

/** Who has the place now of the session a teammate writes to, if that one has been replaced. */
export function successor(sender: SessionRow | null, to: string): string | null {
  const me = sender && q.projectMemberBySession.get(sender.id);
  if (!me) return null;
  const members = q.projectMembers.all(me.project_id);
  const names = new Map(members.map((m) => [m.id, m.session_id ? (q.sessionById.get(m.session_id)?.name ?? '') : '']));
  const name = to.trim();
  if ([...names.values()].includes(name)) return null; // back in the team
  const m = members.find((x) => x.was.split('\n').includes(name));
  // the one that took over may still ask it
  return m && m.id !== me.id ? names.get(m.id) || null : null;
}

// ---------- members sizing the team ----------

export const HIRED = '成员增员';

/** One that left the team comes back as what it was. */
export async function recallMember(user: UserRow, projectId: number, sessionId: number, by?: ProjectMemberRow): Promise<ProjectDetail> {
  const proj = projectFor(user, projectId);
  const sess = proj.folder_id ? q.formerSessions.all(proj.owner_id, proj.folder_id).find((s) => s.id === Number(sessionId)) : undefined;
  if (!sess) throw new HttpError(404, '它不是这个项目离队的成员，或已经在团队里了');
  const left = q.formerBySession.get(sess.id, proj.id);
  const was = left ? (JSON.parse(left.member) as ProjectMemberRow) : null;
  const known = new Set(presetsFor(proj.owner_id).map((p) => p.key)); // a duty of the person's own may be gone
  const roleKeys = was ? rolesOf(was).filter((k) => known.has(k)) : ['dev' as ProjectRoleKey];
  return addProjectMember(
    user,
    proj.id,
    {
      sessionId: sess.id,
      roleKeys: roleKeys.length ? roleKeys : ['custom'],
      roleTitle: was?.role_title ?? (/^\[[^\]]+\] (.+)$/.exec(sess.note)?.[1] || sess.name),
      duty: was?.duty,
      worktreeBranch: was?.worktree_branch,
      subagents: was ? !!was.subagents : undefined,
      // what the person allowed it comes back only when the person calls it back
      ...(was && !by ? { canStaff: !!was.can_staff } : {}),
      canBroadcast: was ? !by && !!was.can_broadcast : undefined,
    },
    by && { by, why: '' },
    true,
  );
}

/** Those who left the team, by the name they had in it. */
export function formerOf(proj: ProjectRow): { sess: SessionRow; title: string }[] {
  if (!proj.folder_id) return [];
  return q.formerSessions.all(proj.owner_id, proj.folder_id).map((sess) => {
    const left = q.formerBySession.get(sess.id, proj.id);
    return { sess, title: (left ? (JSON.parse(left.member) as ProjectMemberRow).role_title : '') || /^\[[^\]]+\] (.+)$/.exec(sess.note)?.[1] || sess.name };
  });
}

/** One of them, by the full name only: sessions are deleted by it. */
export function formerNamed(proj: ProjectRow, ref: string): { sess: SessionRow; title: string } | null {
  const name = ref.trim().replace(/^@/, '').toLowerCase();
  const all = formerOf(proj);
  const bySess = all.find((x) => x.sess.name.toLowerCase() === name);
  if (bySess) return bySess;
  const hit = all.filter((x) => x.title.toLowerCase() === name);
  if (hit.length > 1) throw new HttpError(409, `离队的有 ${hit.length} 个叫「${ref.trim()}」，请写会话名：${hit.map((x) => x.sess.name).join('、')}`);
  return hit[0] ?? null;
}

/** The session name of a former member, for writing to it. */
export function formerMate(sender: SessionRow | null, to: string): string | null {
  const me = sender && q.projectMemberBySession.get(sender.id);
  const proj = me && q.projectById.get(me.project_id);
  return proj ? (formerNamed(proj, to)?.sess.name ?? null) : null;
}

/** Leads from before they could do this are told once, where there is something to tidy up. */
export function tellTidying() {
  for (const proj of q.projectsAll.all()) {
    if (proj.status !== 'active') continue;
    const left = formerOf(proj);
    if (!left.length) continue;
    const members = q.projectMembers.all(proj.id);
    for (const m of members) {
      const sess = m.can_staff && m.session_id ? q.sessionById.get(m.session_id) : undefined;
      if (!sess) continue;
      const now = briefOf(proj, m, members);
      const was = toldTo(m, now);
      // noted without a version: by how it has begun since the first
      if (knows(was, 'tidy') || (FEATURES.tidy === 1 && was.staff?.includes('已离队的人也归你管'))) continue;
      try {
        void dispatch(
          sendMail({ ownerId: proj.owner_id, row: null, label: `项目「${proj.name}」` }, sess.name, `${TIDYING}。\n现在已离队的有：${left.map((x) => x.title).join('、')}。请整理一次：还在干活的召回，确定用不上的删掉，拿不准的留着。不用汇报。`),
        );
        q.setMemberTold.run(JSON.stringify({ ...was, staff: now.staff, ...versionsOf(['tidy']) }), m.id);
      } catch {
        /* it takes no messages */
      }
    }
  }
}

/** Leads from before there were alarms, or some kind of them, hear of it, once. */
export function tellAlarms() {
  for (const proj of q.projectsAll.all()) {
    if (proj.status !== 'active') continue;
    const members = q.projectMembers.all(proj.id);
    const lead = leadOf(members);
    const sess = lead?.session_id ? q.sessionById.get(lead.session_id) : undefined;
    if (!lead || !sess) continue;
    const was = toldTo(lead, briefOf(proj, lead, members));
    const news = Object.entries({ alarm: ALARMS, every: EVERY, cond: ON_COND }).filter(([k]) => !knows(was, k));
    if (!news.length) continue;
    try {
      void dispatch(sendMail({ ownerId: proj.owner_id, row: null, label: `项目「${proj.name}」` }, sess.name, `新功能，知道就行，不用回复：\n${news.map(([, v]) => v).join('\n')}`));
      q.setMemberTold.run(JSON.stringify({ ...was, ...Object.fromEntries(news), ...versionsOf(news.map(([k]) => k)) }), lead.id);
    } catch {
      /* it takes no messages */
    }
  }
}

// ---------- broadcast / meeting / status / sync-pm ----------

/** Each gets its own copy, on its machine and in its working directory. All or nothing: a member without the picture can't follow. */
async function giveFiles(files: HeldFile[], to: { member: ProjectMemberRow; sess: SessionRow }[]): Promise<Map<number, { name: string; path: string }[]>> {
  const got = await Promise.all(
    to.map(async ({ member, sess }) => {
      try {
        const host = files.length ? getHost(sess.host_id) : null;
        if (files.length && !host) throw new Error('找不到它的机器');
        const list: { name: string; path: string }[] = [];
        for (const f of files) list.push({ name: f.name, path: await sessionOps.putUpload(host!, sess.cwd, f.file, f.data) });
        return [sess.id, list] as const;
      } catch (e: any) {
        throw new HttpError(502, `附件没能放到「${member.role_title}」那里，消息没有发出去：${e.message}`);
      }
    }),
  );
  return new Map(got);
}

/** The person talks to one member: their words as they are, not wrapped as a notice and not queued. */
export async function sayToMember(
  user: UserRow,
  projectId: number,
  input: { memberId?: number; title?: string; text?: string; urgent?: boolean; clientMsgId?: string; files?: string[] },
): Promise<{ ok: true; detail: ProjectDetail }> {
  const proj = projectFor(user, projectId);
  const words = String(input.text || '').trim().slice(0, 10_000);
  const files = heldFiles(proj.id, user.id, input.files);
  if (!words && !files.length) throw new HttpError(400, '内容不能为空');
  const member = q.projectMembers.all(proj.id).find((m) => m.id === Number(input.memberId));
  const sess = member?.session_id ? q.sessionById.get(member.session_id) : undefined;
  if (!member || !sess) throw new HttpError(400, '没有可发送的成员会话');
  const clientMsgId = typeof input.clientMsgId === 'string' ? input.clientMsgId.slice(0, 128) : undefined;
  const text = withFiles(words, (await giveFiles(files, [{ member, sess }])).get(sess.id)!);
  const { dedup } = await sessionOps.typeInto(sess, text, !!input.urgent, clientMsgId);
  if (!dedup) {
    const now = Date.now();
    if (proj.status === 'paused') {
      q.setProjectStatus.run('active', now, proj.id);
      budgetNotified.delete(proj.id);
    } else q.touchProject.run(now, proj.id);
    q.insertProjectEvent.run({
      project_id: proj.id,
      kind: 'broadcast',
      title: String(input.title || '').trim().slice(0, 100) || `发给「${member.role_title}」`,
      content: text,
      from_name: '用户',
      targets: JSON.stringify([sess.name]),
      created_at: now,
    });
    hub.emit('list');
  }
  return { ok: true, detail: getProjectDetail(user, proj.id) };
}

export async function broadcastProject(
  user: UserRow,
  projectId: number,
  input: { mode?: 'meeting' | 'broadcast' | 'report' | 'docs'; title?: string; text: string; memberIds?: number[]; urgent?: boolean; files?: string[] },
): Promise<{ ok: true; sent: number; same: number; event: ProjectEvent | null; detail: ProjectDetail }> {
  const proj = projectFor(user, projectId);
  // 'report': one member reports to the person, nobody else is woken
  const wantReport = input.mode === 'report';
  // 'docs': the goal or duties changed; each gets its own part as it is now
  const docs = input.mode === 'docs';
  const mode: 'meeting' | 'broadcast' = input.mode === 'meeting' ? 'meeting' : 'broadcast';
  const title = String(input.title || '').trim().slice(0, 100);
  const text = String(input.text || '').trim().slice(0, 10_000);
  const files = heldFiles(proj.id, user.id, input.files);
  if (!text && !files.length && !wantReport && !docs) throw new HttpError(400, '内容不能为空');

  const members = q.projectMembers.all(proj.id);
  const idFilter = Array.isArray(input.memberIds) && input.memberIds.length > 0 ? new Set(input.memberIds.map(Number)) : null;
  const asked = members
    .filter((m) => m.session_id !== null && (!idFilter || idFilter.has(m.id)))
    .map((m) => ({ member: m, sess: q.sessionById.get(m.session_id!) }))
    .filter((x): x is { member: ProjectMemberRow; sess: SessionRow } => !!x.sess);

  if (!asked.length) throw new HttpError(400, '没有可发送的目标成员会话');
  // whoever knows it all already isn't woken for nothing
  const news = new Map(docs ? asked.map((t) => [t.member.id, changesFor(proj, t.member, members)] as const) : []);
  const targets = docs && !text ? asked.filter((t) => news.get(t.member.id)!.length) : asked;
  const same = asked.length - targets.length;
  if (!targets.length) return { ok: true, sent: 0, same, event: null, detail: getProjectDetail(user, proj.id) };
  if (docs) await syncProjectDocs(proj.id); // it is pointed to below
  if (wantReport && targets.length !== 1) throw new HttpError(400, '汇报只找一个成员');
  if (wantReport && !targets[0].sess.agent_mail) throw new HttpError(400, `「${targets[0].member.role_title}」关闭了接收消息，没法让它汇报`);

  const given = await giveFiles(files, targets.filter((t) => t.sess.agent_mail));

  const now = Date.now();
  for (const { sess } of targets) {
    q.setHuman.run(now, sess.id);
    hub.emit('human', sess.id);
  }
  if (proj.status === 'paused') {
    q.setProjectStatus.run('active', now, proj.id);
    budgetNotified.delete(proj.id);
  } else {
    q.touchProject.run(now, proj.id);
  }

  // Every message costs its reader a turn, so each says who answers whom: one collects, the others stay quiet.
  const reached = targets.filter((t) => t.sess.agent_mail);
  const first = leadOf(reached.map((t) => t.member));
  const chair = reached.find((t) => t.member === first);
  if (!chair) throw new HttpError(400, '选中的成员都关闭了接收消息');
  const chairName = `${chair.member.role_title}（会话「${chair.sess.name}」）`;
  const formatFor = (t: (typeof targets)[number]): string => {
    const words = withFiles(text, given.get(t.sess.id) ?? []);
    if (docs)
      return [
        '【项目安排有变化】',
        ...(words ? [`说明：${words}`] : []),
        ...news.get(t.member.id)!,
        '',
        `（其他安排不变，完整内容在 ${proj.cwd.replace(/\/$/, '')}/.tw-project/PROJECT.md。按新的继续做，不用回复确认，也不用转告别人。）`,
      ].join('\n');
    if (wantReport)
      return [
        '【请你单独汇报】',
        words || '说说目前的进展。',
        '',
        '（只有你收到这条。根据任务看板和你已经知道的情况写，不要为此去问队友或广播；不清楚的直接写不清楚。用 tw report 发给用户：先结论，再依据、问题和下一步，简短。）',
      ].join('\n');
    if (mode === 'meeting') {
      const how =
        reached.length === 1
          ? '用 tw report 把你的意见发给用户。'
          : t === chair
            ? `由你汇总：其他 ${reached.length - 1} 人会各发一条意见给你，收齐后形成结论、把任务拆到看板，只由你用 tw report 向用户汇报一次。不要转发或广播每个人的意见。`
            : `结合你的职责，用 tw send 发一条简短意见给${chairName}，由它汇总后汇报。不要发给其他人，也不用自己向用户汇报。`;
      return `【项目圆桌会议：${title || '专题讨论'}】\n议题：${words}\n\n（${how}）`;
    }
    const head = `【项目通知${title ? `：${title}` : ''}】\n${words}`;
    if (reached.length === 1) return `${head}\n\n（只发给了你。需要答复用户时用 tw report。）`;
    return `${head}\n\n（${t === chair ? '需要向用户汇报时，由你一个人统一汇报。' : `不用回复确认，也不用各自向用户汇报；有结果或问题只告诉${chairName}。`}）`;
  };

  // the first one's copy is what the page shows
  const targetNames = [...reached, ...targets.filter((t) => !t.sess.agent_mail)].map((t) => t.sess.name);
  const evId = Number(
    q.insertProjectEvent.run({
      project_id: proj.id,
      kind: mode,
      title: title || (docs ? '项目文档更新' : wantReport ? `请「${targets[0].member.role_title}」汇报` : mode === 'meeting' ? '圆桌会议' : targets.length === members.length ? '全员通知' : '通知'),
      content: withFiles(text, given.get(reached[0].sess.id) ?? []) || (docs ? '把有变化的安排发给了成员。' : '说说目前的进展。'),
      from_name: '用户',
      targets: JSON.stringify(targetNames),
      created_at: now,
    }).lastInsertRowid,
  );
  const evRow = db.prepare<[number], ProjectEventRow>('select * from project_events where id = ?').get(evId)!;

  let sent = 0;
  for (const t of targets) {
    const { sess } = t;
    if (!sess.agent_mail) continue;
    try {
      const mail = sendMail(
        { ownerId: proj.owner_id, row: null, label: mode === 'meeting' ? `项目会议「${proj.name}」` : `项目通知「${proj.name}」` },
        sess.name,
        formatFor(t),
        { urgent: !!input.urgent },
      );
      void dispatch(mail);
      if (docs) noteTold(proj, t.member, members);
      sent++;
    } catch {
      /* continue delivering to other members */
    }
  }

  hub.emit('list');
  return { ok: true, sent, same, event: formatEvent(evRow), detail: getProjectDetail(user, proj.id) };
}

export async function setProjectStatus(user: UserRow, projectId: number, status: ProjectStatus): Promise<ProjectDetail> {
  if (!VALID_STATUSES.has(status)) throw new HttpError(400, '无效的项目状态');
  const proj = projectFor(user, projectId);
  const members = q.projectMembers.all(proj.id);
  const memberSessionIds = new Set(members.map((m) => m.session_id).filter((id): id is number => id !== null));
  const now = Date.now();

  if (status === 'paused') {
    q.setProjectStatus.run('paused', now, proj.id);
    for (const sid of memberSessionIds) {
      for (const m of q.mailQueued.all(sid)) {
        if (m.from_id !== null && memberSessionIds.has(m.from_id)) {
          q.cancelMail.run(m.uid, sid);
        }
      }
    }
    await Promise.allSettled(
      [...memberSessionIds].map(async (sid) => {
        const live = getLive(sid);
        if (live?.alive && (live.status === 'busy' || live.status === 'waiting')) {
          await backend.keys(live.target, ['Escape']);
        }
      }),
    );
    q.insertProjectEvent.run({
      project_id: proj.id,
      kind: 'system',
      title: '项目已暂停',
      content: '用户暂停了项目协作：已取消排队中的内部消息，并向运行中的成员发送 Escape 中断信号。',
      from_name: '用户',
      targets: JSON.stringify([]),
      created_at: now,
    });
  } else if (status === 'active') {
    q.setProjectStatus.run('active', now, proj.id);
    budgetNotified.delete(proj.id);
    for (const sid of memberSessionIds) {
      q.setHuman.run(now, sid);
    }
    q.insertProjectEvent.run({
      project_id: proj.id,
      kind: 'system',
      title: '项目已恢复',
      content: '用户已恢复项目协作并重置连续轮次计数。',
      from_name: '用户',
      targets: JSON.stringify([]),
      created_at: now,
    });
    for (const sid of memberSessionIds) {
      if (q.mailQueued.all(sid).length) void pump(sid);
    }
  } else {
    q.setProjectStatus.run('archived', now, proj.id);
    q.insertProjectEvent.run({
      project_id: proj.id,
      kind: 'system',
      title: '项目已归档',
      content: '项目状态已设为已归档。',
      from_name: '用户',
      targets: JSON.stringify([]),
      created_at: now,
    });
  }

  void syncProjectDocs(proj.id);
  hub.emit('list');
  return getProjectDetail(user, proj.id);
}

export async function syncToPm(
  user: UserRow,
  projectId: number,
  input: { fromSessionId?: number | null; text: string },
): Promise<{ ok: true; pmSessionId: number; pmSessionName: string; detail: ProjectDetail }> {
  const proj = projectFor(user, projectId);
  const text = String(input.text || '').trim().slice(0, 10_000);
  if (!text) throw new HttpError(400, '同步内容不能为空');

  const members = q.projectMembers.all(proj.id);
  const withSess = members
    .filter((m) => m.session_id !== null)
    .map((m) => ({ member: m, sess: q.sessionById.get(m.session_id!) }))
    .filter((x): x is { member: ProjectMemberRow; sess: SessionRow } => !!x.sess);

  const lead = leadOf(withSess.map((x) => x.member));
  const pm = withSess.find((x) => x.member === lead);
  if (!pm) throw new HttpError(400, '项目中没有可用的成员会话');

  let fromLabel = '';
  if (input.fromSessionId) {
    const fm = withSess.find((x) => x.sess.id === Number(input.fromSessionId));
    if (fm) fromLabel = `${fm.member.role_title}(${fm.sess.name})`;
    else {
      const s = q.sessionById.get(Number(input.fromSessionId));
      if (s) fromLabel = s.name;
    }
  }

  const msg = [
    '【用户 1v1 决策同步】',
    ...(fromLabel ? [`来源：用户与「${fromLabel}」的 1v1 沟通`] : ['来源：用户直接同步']),
    `决议内容：\n${text}`,
    '',
    '（请同步更新项目计划与任务看板，必要时通过 tw send / tw broadcast 通知相关成员）',
  ].join('\n');

  const now = Date.now();
  q.setHuman.run(now, pm.sess.id);
  const mail = sendMail({ ownerId: proj.owner_id, row: null, label: `项目决策「${proj.name}」` }, pm.sess.name, msg);
  void dispatch(mail);

  q.insertProjectEvent.run({
    project_id: proj.id,
    kind: 'decision',
    title: '1v1 决策同步给主联系人',
    content: text,
    from_name: fromLabel ? `用户（来自 ${fromLabel}）` : '用户',
    targets: JSON.stringify([pm.sess.name]),
    created_at: now,
  });
  q.touchProject.run(now, proj.id);
  hub.emit('list');

  return {
    ok: true,
    pmSessionId: pm.sess.id,
    pmSessionName: pm.sess.name,
    detail: getProjectDetail(user, proj.id),
  };
}

// ---------- task CRUD ----------

const dayOf = (at: number) => {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** A day of the plan: 2026-01-31, or 01-31 for the nearest one; '无' or '' takes it away. */
function planDay(raw: unknown, now = Date.now()): string {
  const v = String(raw ?? '').trim();
  if (!v || /^(无|没有|-)$/.test(v)) return '';
  const m = v.match(/^(?:(\d{4})[-/.])?(\d{1,2})[-/.](\d{1,2})$/);
  const say = () => new HttpError(400, `日期「${v}」看不懂，写成 2026-01-31 或 01-31`);
  if (!m) throw say();
  const at = (y: number) => new Date(y, Number(m[2]) - 1, Number(m[3]));
  const year = new Date(now).getFullYear();
  if (m[1] && Math.abs(Number(m[1]) - year) > 50) throw say();
  const d = m[1] ? at(Number(m[1])) : [year - 1, year, year + 1].map(at).sort((a, b) => Math.abs(+a - now) - Math.abs(+b - now))[0];
  if (d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) throw say();
  return dayOf(+d);
}

/** The plan after a change; work that starts without a planned day starts today, so the chart shows it. */
export function planOf(was: Pick<ProjectTaskRow, 'start_on' | 'due_on' | 'done_at' | 'status'> | null, patch: { startOn?: unknown; dueOn?: unknown }, status: ProjectTaskStatus, now: number) {
  let start_on = patch.startOn === undefined ? (was?.start_on ?? '') : planDay(patch.startOn, now);
  const due_on = patch.dueOn === undefined ? (was?.due_on ?? '') : planDay(patch.dueOn, now);
  if (patch.startOn === undefined && !start_on && status !== 'todo' && (!was || was.status === 'todo')) start_on = due_on && due_on < dayOf(now) ? due_on : dayOf(now);
  if (start_on && due_on && due_on < start_on) throw new HttpError(400, `截止日期 ${due_on} 早于开始日期 ${start_on}`);
  return { start_on, due_on, done_at: status === 'done' ? was?.done_at || now : 0 };
}

export function createTask(
  user: UserRow,
  projectId: number,
  input: {
    title: string;
    description?: string;
    status?: ProjectTaskStatus;
    priority?: ProjectTaskPriority;
    assigneeMemberId?: number | null;
    branch?: string;
    createdBy?: string;
    startOn?: string;
    dueOn?: string;
  },
): ProjectTask {
  const proj = projectFor(user, projectId);
  const title = String(input.title || '').trim().slice(0, 200);
  if (!title) throw new HttpError(400, '任务标题不能为空');
  const description = String(input.description || '').trim().slice(0, 4000);
  const status: ProjectTaskStatus = VALID_TASK_STATUSES.has(input.status as ProjectTaskStatus) ? (input.status as ProjectTaskStatus) : 'todo';
  const priority: ProjectTaskPriority = VALID_TASK_PRIORITIES.has(input.priority as ProjectTaskPriority) ? (input.priority as ProjectTaskPriority) : 'medium';

  const members = q.projectMembers.all(proj.id);
  let assigneeMemberId: number | null = null;
  let assignee: ProjectMemberRow | undefined;
  if (input.assigneeMemberId !== undefined && input.assigneeMemberId !== null && input.assigneeMemberId !== ('' as any)) {
    assignee = members.find((m) => m.id === Number(input.assigneeMemberId));
    if (!assignee) throw new HttpError(400, '指派的成员不存在');
    assigneeMemberId = assignee.id;
  }
  const branch = String(input.branch || assignee?.worktree_branch || '').trim().slice(0, 100);
  const createdBy = String(input.createdBy || user.username || 'user').trim().slice(0, 60);
  const now = Date.now();

  const id = Number(
    q.insertProjectTask.run({
      project_id: proj.id,
      title,
      description,
      status,
      priority,
      assignee_member_id: assigneeMemberId,
      branch,
      created_by: createdBy,
      created_at: now,
      updated_at: now,
      ...planOf(null, input, status, now),
    }).lastInsertRowid,
  );
  q.touchProject.run(now, proj.id);
  void syncProjectDocs(proj.id);
  hub.emit('list');

  const row = q.projectTaskById.get(id)!;
  return formatTask(row, new Map(members.map((m) => [m.id, m.role_title])));
}

export function updateTask(
  user: UserRow,
  projectId: number,
  taskId: number,
  patch: {
    title?: string;
    description?: string;
    status?: ProjectTaskStatus;
    priority?: ProjectTaskPriority;
    assigneeMemberId?: number | null;
    branch?: string;
    startOn?: string;
    dueOn?: string;
  },
): ProjectTask {
  const proj = projectFor(user, projectId);
  const task = q.projectTaskById.get(taskId);
  if (!task || task.project_id !== proj.id) throw new HttpError(404, '任务不存在');

  const members = q.projectMembers.all(proj.id);
  const title = typeof patch.title === 'string' && patch.title.trim() ? patch.title.trim().slice(0, 200) : task.title;
  const description = typeof patch.description === 'string' ? patch.description.trim().slice(0, 4000) : task.description;
  const status: ProjectTaskStatus = VALID_TASK_STATUSES.has(patch.status as ProjectTaskStatus) ? (patch.status as ProjectTaskStatus) : task.status;
  const priority: ProjectTaskPriority = VALID_TASK_PRIORITIES.has(patch.priority as ProjectTaskPriority) ? (patch.priority as ProjectTaskPriority) : task.priority;

  let assigneeMemberId = task.assignee_member_id;
  if (patch.assigneeMemberId !== undefined) {
    if (patch.assigneeMemberId === null || patch.assigneeMemberId === ('' as any)) {
      assigneeMemberId = null;
    } else {
      const m = members.find((x) => x.id === Number(patch.assigneeMemberId));
      if (!m) throw new HttpError(400, '指派的成员不存在');
      assigneeMemberId = m.id;
    }
  }
  const branch = typeof patch.branch === 'string' ? patch.branch.trim().slice(0, 100) : task.branch;
  const now = Date.now();

  q.updateProjectTask.run({
    id: task.id,
    title,
    description,
    status,
    priority,
    assignee_member_id: assigneeMemberId,
    branch,
    updated_at: now,
    ...planOf(task, patch, status, now),
  });
  q.touchProject.run(now, proj.id);
  void syncProjectDocs(proj.id);
  hub.emit('list');

  return formatTask(q.projectTaskById.get(task.id)!, new Map(members.map((m) => [m.id, m.role_title])));
}

export function deleteTask(user: UserRow, projectId: number, taskId: number): { ok: true } {
  const proj = projectFor(user, projectId);
  const task = q.projectTaskById.get(taskId);
  if (!task || task.project_id !== proj.id) throw new HttpError(404, '任务不存在');
  q.deleteProjectTask.run(task.id);
  q.touchProject.run(Date.now(), proj.id);
  void syncProjectDocs(proj.id);
  hub.emit('list');
  return { ok: true };
}

// ---------- project KV vault CRUD ----------

export function upsertProjectKv(
  user: UserRow,
  projectId: number,
  input: { key: string; value: string; category?: string; note?: string; sensitive?: boolean },
): ProjectKvEntry {
  const proj = projectFor(user, projectId);
  const rawKey = String(input.key || '').trim().slice(0, 120);
  if (!rawKey) throw new HttpError(400, '信息键名（key）不能为空');
  if (typeof input.value !== 'string') throw new HttpError(400, '信息值（value）无效');
  const value = input.value.slice(0, 20_000);
  const category = String(input.category || '通用').trim().slice(0, 40) || '通用';
  const note = String(input.note || '').trim().slice(0, 500);
  const sensitive = input.sensitive ? 1 : 0;

  const existing = q.projectKvByKey.get(proj.id, rawKey);
  const canonicalKey = existing ? existing.key : rawKey;
  const now = Date.now();

  q.upsertProjectKv.run({
    project_id: proj.id,
    key: canonicalKey,
    value,
    category,
    note,
    sensitive,
    updated_by: user.username || 'user',
    updated_at: now,
  });
  q.touchProject.run(now, proj.id);
  void syncProjectDocs(proj.id);
  hub.emit('list');
  return formatKv(q.projectKvByKey.get(proj.id, canonicalKey)!);
}

export function deleteProjectKv(user: UserRow, projectId: number, kvId: number): { ok: true } {
  const proj = projectFor(user, projectId);
  const row = q.projectKvById.get(kvId);
  if (!row || row.project_id !== proj.id) throw new HttpError(404, '信息条目不存在');
  q.deleteProjectKv.run(kvId, proj.id);
  q.touchProject.run(Date.now(), proj.id);
  void syncProjectDocs(proj.id);
  hub.emit('list');
  return { ok: true };
}

// ---------- agent CLI handlers (`tw team/broadcast/report/task/info`) ----------

export function requireSenderProject(senderRow: SessionRow): { proj: ProjectRow; me: ProjectMemberRow } {
  const me = q.projectMemberBySession.get(senderRow.id);
  if (!me) throw new HttpError(404, '当前会话不属于任何项目团队');
  const proj = q.projectById.get(me.project_id);
  if (!proj) throw new HttpError(404, '项目不存在');
  return { proj, me };
}

/** The person arranges the board on the page: the parts and their order, blocks added, changed or taken away. */
/**
 * The person arranges the board. `was`: the parts it was showing when they did; what the lead added since stays.
 * One block at a time: `block` (with `was`, its name before, when it is changed) or `drop`.
 */
export function setBoardParts(
  user: UserRow,
  projectId: number,
  input: { show?: unknown; was?: unknown; block?: { was?: unknown; name?: unknown; text?: unknown }; drop?: unknown },
): ProjectDetail {
  const proj = projectFor(user, projectId);
  const old = boardOf(proj);
  let blocks = old?.blocks ?? [];
  if (input.block) {
    const block = { name: String(input.block.name ?? '').trim().slice(0, 30), text: String(input.block.text ?? '').trim().slice(0, 4000) };
    if (!block.name || !block.text) throw new HttpError(400, '名称和内容都要写');
    const at = input.block.was ? blocks.findIndex((b) => b.name === input.block!.was) : -1;
    blocks = at < 0 ? [...blocks, block] : blocks.map((b, i) => (i === at ? block : b));
  }
  if (input.drop) blocks = blocks.filter((b) => b.name !== input.drop);
  if (blocks.some((b) => /[,，、]/.test(b.name) || BOARD_PARTS.includes(b.name))) throw new HttpError(400, '名称不能带逗号或顿号，也不能和自带的「概况」「任务」「甘特图」相同');
  if (new Set(blocks.map((b) => b.name)).size < blocks.length) throw new HttpError(400, '已经有同名的一块');
  if (blocks.length > 8) throw new HttpError(400, '自己加的最多 8 块');
  const known = [...BOARD_PARTS, ...blocks.map((b) => b.name)];
  const shown = old?.show ?? ['概况', '任务'];
  const since = Array.isArray(input.was) ? shown.filter((n) => !(input.was as unknown[]).includes(n)) : [];
  const show = [...new Set([...(Array.isArray(input.show) ? input.show.map(String) : shown), ...since])].filter((n) => known.includes(n));
  const now = Date.now();
  const board: ProjectBoard = { aim: '', stage: '', now: '', next: '', risk: '', by: '', at: 0, ...old, show, blocks };
  q.setProjectBoard.run(JSON.stringify(board), now, proj.id);
  void syncProjectDocs(proj.id);
  hub.emit('list');
  return getProjectDetail(user, proj.id);
}

export function resolveMemberRef(members: ProjectMemberRow[], ref: string): ProjectMemberRow | null {
  const s = ref.trim();
  if (!s || s === '-' || s.toLowerCase() === 'none') return null;
  const num = Number(s);
  if (Number.isInteger(num) && num > 0) {
    const byId = members.find((m) => m.id === num);
    if (byId) return byId;
  }
  const lower = s.toLowerCase();
  const withSess = members.map((m) => ({
    m,
    sessName: m.session_id ? (q.sessionById.get(m.session_id)?.name ?? '') : '',
  }));
  const exact =
    withSess.find((x) => x.m.role_title.toLowerCase() === lower) ??
    withSess.find((x) => x.sessName.toLowerCase() === lower) ??
    withSess.find((x) => x.m.role_key.toLowerCase() === lower) ??
    withSess.find((x) => rolesOf(x.m).some((k) => k === lower));
  if (exact) return exact.m;

  const partial = withSess.filter(
    (x) => x.m.role_title.toLowerCase().includes(lower) || x.sessName.toLowerCase().includes(lower),
  );
  if (partial.length === 1) return partial[0].m;
  throw new HttpError(404, `未找到匹配的成员「${s}」，运行 tw team 查看成员列表；已离队的先用 tw send 给它派活，会自动归队`);
}

// ---------- patrols ----------

/**
 * What goes with a reminder to look after the team (see project-alarms.ts); null while nothing is being
 * worked on, as there is nothing to look after then. `any`: any open task will do (something happened).
 */
export function patrolNote(proj: ProjectRow, m: ProjectMemberRow, members: ProjectMemberRow[], any = false): string | null {
  const open = q.projectTasks.all(proj.id).filter((t) => t.status !== 'done');
  const active = open.filter((t) => t.status === 'doing' || t.status === 'review');
  if (!(any ? open : active).length) return null;
  const titles = new Map(members.map((x) => [x.id, x.role_title]));
  const lead = leadOf(members);
  const count = (s: ProjectTaskStatus) => open.filter((t) => t.status === s).length;
  const rest = [count('todo') && `待办 ${count('todo')} 项`, count('blocked') && `阻塞 ${count('blocked')} 项`].filter(Boolean).join('，');
  return [
    `成员：${members.map((x) => `${x.role_title} ${STATUS_ZH[memberStatus(x.session_id)] ?? memberStatus(x.session_id)}`).join('，')}`,
    ...(active.length ? ['进行中和待验收的任务：'] : []),
    ...active.slice(0, 20).map((t) => `- #${t.id} [${TASK_STATUS_ZH[t.status]}] ${t.title}（${(t.assignee_member_id && titles.get(t.assignee_member_id)) || '未指派'}）`),
    ...(active.length > 20 ? [`- 另有 ${active.length - 20} 项，用 tw task 查看`] : []),
    ...(rest ? [`${active.length ? '另有' : '现有'}${rest}。`] : []),
    `请跟进停滞的任务，${lead?.id === m.id ? '看板与实际不符就更新，需要用户知道或拍板的用 `tw report`' : `有结果或问题告诉主联系人「${lead?.role_title}」`}。一切正常就简短确认。`,
  ].join('\n');
}
