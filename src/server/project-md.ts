// PROJECT.md, BOARD.md and VAULT.md in the project's folder, written anew after each change.
import { type ProjectKvRow, type ProjectMemberRow, type ProjectRow, type ProjectTaskRow, type ProjectTaskStatus, q } from './db.js';
import { getHost } from './host.js';
import { folderOf, settleFolder } from './project-folder.js';
import type { ProjectBoard } from './project-types.js';
import { dutiesOf, TASK_PRIORITY_ZH, TASK_STATUS_ZH } from './project-roles.js';

/** the parts that draw themselves */
export const BOARD_PARTS = ['概况', '任务', '甘特图'];
export const BOARD_ZH = { stage: '当前阶段', now: '进展', next: '下一步', risk: '风险与阻塞' } as const;
export function boardOf(proj: ProjectRow): ProjectBoard | null {
  try {
    return proj.board ? { aim: '', show: ['概况', '任务'], blocks: [], ...(JSON.parse(proj.board) as Partial<ProjectBoard>) } as ProjectBoard : null;
  } catch {
    return null;
  }
}
/** The goal in a line, for where there is room for no more. */
export const goalLine = (proj: ProjectRow) => (proj.goal.split('\n').find((l) => l.trim()) ?? '').replace(/^\s*(#+|[-*>])\s+/, '').trim();
export const boardLines = (b: ProjectBoard) => [
  ...(Object.keys(BOARD_ZH) as (keyof typeof BOARD_ZH)[]).filter((k) => b[k]).map((k) => `${BOARD_ZH[k]}：${b[k]}`),
  ...b.blocks.map((x) => `${x.name}：\n${x.text}`),
];

// ---------- docs rendering & host sync ----------

export function renderProjectMd(proj: ProjectRow, members: (ProjectMemberRow & { sessionName?: string })[]): string {
  const dir = folderOf(proj);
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
    `- \`tw task list | add | update | done\` — 读写项目任务看板（自动同步 \`${dir}/BOARD.md\`）`,
    `- \`tw info list | get <key> | set <key> <val> | del <key>\` — 读写项目持久信息库（自动同步 \`${dir}/VAULT.md\`）`,
    `- \`tw doc list | add <文件> | del <文件>\` — 文档看板，给用户看的文档；写在 \`${dir}/\` 里的自动列出`,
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
  const dir = folderOf(proj);
  const lines = [
    `# 信息看板 (VAULT)：${proj.name}`,
    '',
    `> **安全提示**：本文件由 Banyan 自动维护，包含项目共享的 IP、端口、路径、API Key/Token 等持久化信息。\`${dir}/\` 已自动加入 \`.git/info/exclude\`，**严禁**强制提交或推送到 Git 仓库。`,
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
 * Best-effort sync of {PROJECT.md,BOARD.md,VAULT.md} in the project's folder on the project host.
 * Ensures the folder is excluded in `.git/info/exclude` and `VAULT.md` is chmod 600.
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
  // not known which is its own: nothing is written, or it would be over another's
  const folder = await settleFolder(projId);

  const members = q.projectMembers.all(proj.id);
  const tasks = q.projectTasks.all(proj.id);
  const kvRows = q.projectKv.all(proj.id);

  const projB64 = Buffer.from(renderProjectMd(proj, members), 'utf8').toString('base64');
  const boardB64 = Buffer.from(renderBoardMd(proj, members, tasks), 'utf8').toString('base64');
  const vaultB64 = Buffer.from(renderVaultMd(proj, kvRows), 'utf8').toString('base64');

  const script = [
    'p=$1',
    'case $p in "~") p=$HOME;; "~/"*) p="$HOME/${p#??}";; esac',
    'mkdir -p "$p/$5" || exit 1',
    'd="$p/$5"',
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
    '  if [ -w "$gd/info" ] && ! grep -qxF "$5/" "$ex" 2>/dev/null; then',
    '    printf "\\n%s/\\n" "$5" >> "$ex"',
    '  fi',
    'fi',
  ].join('\n');

  try {
    await host.shText(script, [proj.cwd, projB64, boardB64, vaultB64, folder]);
  } catch {
    /* host offline or unavailable: best-effort, never fail callers */
  }
}
