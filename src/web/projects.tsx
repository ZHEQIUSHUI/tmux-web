import { Fragment } from 'preact';
import { BoardCard, Coming, ProjectBoard } from './project-board';
import { keepProject, peekProject } from './project-store';
import { leadFirst, LeftTeam, leftTeam, MemberRow, spoken, Talk, type TaskPatch } from './project-parts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  api,
  type Me,
  type ProjectDetail, type ProjectSummary,
  type ProjectKvEntry,
  type ProjectMemberInfo,
  type ProjectRoleKey,
  type ProjectRolePreset,
  type ProjectTask,
  type ProjectTaskPriority,
  type ProjectTemplate,
  type ProjectTimelineEntry,
  type SessionInfo,
  type Status,
} from './api';
import { useHosts } from './dialogs';
import { freeSessions } from './free-sessions';
import { pastedFiles } from './paste';
import { isUnsure, newClientMsgId } from './send-queue';
import { onFileDrop } from './upload';
import { UploadChips, useUploads } from './uploads';
import { Quota } from './quota';
import { AlarmBoard } from './project-alarms';
import { type DirChoice, DirField, lookAt, NEW_DIR, newDirName, useDirLook } from './project-dir';
import { DocBoard } from './project-docs';
import { AGENT_LABEL, STATUS_LABEL, ago, relTime, shortPath } from './lib';
import { PinchZoom } from './pinch';
import { CopyBtn, Icon, Modal } from './ui';

type ProjectAgent = 'agy' | 'claude' | 'codex';

const PROJECT_AGENTS: { value: ProjectAgent; label: string }[] = [
  { value: 'agy', label: 'AGY' },
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
];

const AGENT_SHORT: Record<string, string> = {
  agy: 'AGY',
  claude: 'Claude',
  codex: 'Codex',
};

const FALLBACK_ROLES: ProjectRolePreset[] = [
  {
    key: 'pm',
    title: '项目经理',
    badge: 'PM',
    defaultAgent: 'agy',
    defaultWorktree: false,
    duty: '负责拆解需求、维护任务看板、协调成员协作、把控进度并定期向用户汇报。',
  },
  {
    key: 'architect',
    title: '架构师',
    badge: '架构',
    defaultAgent: 'claude',
    defaultWorktree: false,
    duty: '负责技术选型、接口契约与架构设计评审，避免实现分叉。',
  },
  {
    key: 'dev',
    title: '开发工程师',
    badge: '开发',
    defaultAgent: 'codex',
    defaultWorktree: true,
    duty: '在独立分支实现功能与单元测试，完成后提交并通知测试验收。',
  },
  {
    key: 'qa',
    title: '测试工程师',
    badge: '测试',
    defaultAgent: 'claude',
    defaultWorktree: false,
    duty: '负责集成验证、边界用例测试与缺陷回归，追踪问题直至闭环。',
  },
  {
    key: 'ui',
    title: 'UI/前端设计',
    badge: '设计',
    defaultAgent: 'agy',
    defaultWorktree: true,
    duty: '负责界面布局、交互细节、移动端适配与视觉一致性打磨。',
  },
  {
    key: 'ops',
    title: '运维监控',
    badge: '运维',
    defaultAgent: 'claude',
    defaultWorktree: false,
    duty: '负责构建部署、日志观测、性能与运行环境健康检查。',
  },
  {
    key: 'research',
    title: '调研分析',
    badge: '调研',
    defaultAgent: 'agy',
    defaultWorktree: false,
    duty: '负责资料调研、方案对比、实验指标分析与结论沉淀。',
  },
  {
    key: 'info',
    title: '信息管理员',
    badge: '信息库',
    defaultAgent: 'claude',
    defaultWorktree: false,
    duty: '负责沉淀和维护团队共享信息库（IP、端口、密钥、账号密码、环境路径与接口约定），协助成员随时检索并防止敏感信息误提交。',
  },
  {
    key: 'release',
    title: '发布管理员',
    badge: '发布',
    defaultAgent: 'codex',
    defaultWorktree: false,
    duty: '负责发布和部署：测试通过后打包、写版本号和更新说明、上传或上线，发完确认真的能用，并记下退回上一版的办法。不改业务代码，发现问题退回给开发。',
  },
  {
    key: 'custom',
    title: '自定义角色',
    badge: '自定义',
    defaultAgent: 'claude',
    defaultWorktree: false,
    duty: '根据项目需要承担专项任务并及时同步进展。',
  },
];

const FALLBACK_TEMPLATES: ProjectTemplate[] = [
  {
    id: 'auto',
    name: '自动组队',
    desc: '只有一个负责人，由它按任务决定加哪些人',
    members: [{ roleKey: 'pm', roleTitle: '负责人', agent: 'claude', useWorktree: false, duty: FALLBACK_ROLES[0].duty }],
  },
  {
    id: 'lean3',
    name: '精简 3 人组',
    desc: '项目经理 + 开发 + 测试，适合中小型功能快速闭环',
    members: [
      { roleKey: 'pm', roleTitle: '项目经理', agent: 'agy', useWorktree: false, duty: FALLBACK_ROLES[0].duty },
      { roleKey: 'dev', roleTitle: '开发工程师', agent: 'codex', useWorktree: true, duty: FALLBACK_ROLES[2].duty },
      { roleKey: 'qa', roleTitle: '测试工程师', agent: 'claude', useWorktree: false, duty: FALLBACK_ROLES[3].duty },
    ],
  },
  {
    id: 'fullstack5',
    name: '全栈研发 5 人组',
    desc: '项目经理 + 架构师 + 前后端开发 + 测试，适合复杂功能并行推进',
    members: [
      { roleKey: 'pm', roleTitle: '项目经理', agent: 'agy', useWorktree: false, duty: FALLBACK_ROLES[0].duty },
      { roleKey: 'architect', roleTitle: '架构师', agent: 'claude', useWorktree: false, duty: FALLBACK_ROLES[1].duty },
      { roleKey: 'dev', roleTitle: '后端开发', agent: 'codex', useWorktree: true, worktreeBranch: 'feat/backend', duty: '负责后端接口、数据模型与服务逻辑实现。' },
      { roleKey: 'ui', roleTitle: '前端开发', agent: 'agy', useWorktree: true, worktreeBranch: 'feat/frontend', duty: '负责前端页面、组件交互与响应式样式实现。' },
      { roleKey: 'qa', roleTitle: '测试工程师', agent: 'claude', useWorktree: false, duty: FALLBACK_ROLES[3].duty },
    ],
  },
  {
    id: 'ml-lab',
    name: '模型/实验研发组',
    desc: '项目经理 + 算法开发 + 实验监控 + 调研分析 + 信息管理员',
    members: [
      { roleKey: 'pm', roleTitle: '项目经理', agent: 'agy', useWorktree: false, duty: '统筹实验目标、阶段里程碑与结果汇报。' },
      { roleKey: 'dev', roleTitle: '算法开发', agent: 'codex', useWorktree: true, worktreeBranch: 'exp/main', duty: '负责代码实现、实验脚本运行与数据记录。' },
      { roleKey: 'ops', roleTitle: '实验监控', agent: 'claude', useWorktree: false, duty: FALLBACK_ROLES[5].duty },
      { roleKey: 'research', roleTitle: '调研分析', agent: 'agy', useWorktree: false, duty: FALLBACK_ROLES[6].duty },
      { roleKey: 'info', roleTitle: '信息管理员', agent: 'agy', useWorktree: false, duty: FALLBACK_ROLES[7].duty },
    ],
  },
];

const KV_CATEGORIES = ['服务器/IP', '密钥/Token', '账号密码', '环境与路径', '接口与约定', '通用'];





// Uniform stroke vector icons (no emojis as structural chrome)
const Svg = {
  branch: () => (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <circle cx="4.5" cy="3.5" r="1.7" />
      <circle cx="4.5" cy="12.5" r="1.7" />
      <circle cx="11.5" cy="6.5" r="1.7" />
      <path d="M4.5 5.2v5.6M11.5 8.2c0 2.1-1.6 3-7 3.2" />
    </svg>
  ),
  pause: () => (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true">
      <rect x="3.5" y="3" width="3" height="10" rx="0.8" />
      <rect x="9.5" y="3" width="3" height="10" rx="0.8" />
    </svg>
  ),
  play: () => (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true">
      <path d="M4.5 3.1a.6.6 0 0 1 .9-.52l7.4 4.9a.6.6 0 0 1 0 1.04l-7.4 4.9a.6.6 0 0 1-.9-.52V3.1Z" />
    </svg>
  ),
  refresh: () => (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M13.5 8a5.5 5.5 0 1 1-1.5-3.8M13.5 2.8v2.7h-2.7" />
    </svg>
  ),
  plus: () => (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
      <path d="M8 3.2v9.6M3.2 8h9.6" />
    </svg>
  ),
  close: () => (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true">
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  ),
  report: () => (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="3" y="2.2" width="10" height="11.6" rx="1.6" />
      <path d="M5.5 6h5M5.5 8.8h5M5.5 11.4h3" />
    </svg>
  ),
  meeting: () => (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <circle cx="5.5" cy="5.5" r="2.1" />
      <circle cx="10.8" cy="6" r="1.7" />
      <path d="M2.2 13c.4-2.1 1.7-3.2 3.3-3.2s2.9 1.1 3.3 3.2M9.8 10c1.4.2 2.5 1.1 2.9 3" />
    </svg>
  ),
  broadcast: () => (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M2.5 9.5V6.5h2.6l5.4-3v9l-5.4-3H2.5Z" />
      <path d="M12.6 5.6a3.4 3.4 0 0 1 0 4.8" />
    </svg>
  ),
  mail: () => (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M2.5 4.2h11v7.2H7l-3 2v-2H2.5z" />
    </svg>
  ),
  pin: () => (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M5.2 2.8h5.6l-.8 4.2 1.8 1.8H4.2L6 7zM8 8.8v4.7" />
    </svg>
  ),
  eye: () => (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M1.8 8s2.3-4 6.2-4 6.2 4 6.2 4-2.3 4-6.2 4-6.2-4-6.2-4Z" />
      <circle cx="8" cy="8" r="1.7" />
    </svg>
  ),
  eyeOff: () => (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M2 2l12 12M6.7 6.7a1.8 1.8 0 0 0 2.6 2.6M4.2 4.6C2.7 5.7 1.8 8 1.8 8s2.3 4 6.2 4c1.3 0 2.5-.4 3.5-1M6.4 4.2c.5-.1 1-.2 1.6-.2 3.9 0 6.2 4 6.2 4s-.7 1.3-2 2.4" />
    </svg>
  ),
  lock: () => (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="3.2" y="7" width="9.6" height="6.8" rx="1.4" />
      <path d="M5.4 7V5.2a2.6 2.6 0 0 1 5.2 0V7" />
    </svg>
  ),
  edit: () => (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M11.2 2.4l2.4 2.4-7.6 7.6H3.6V10z" />
    </svg>
  ),
  trash: () => (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3 4.2h10M6.2 4.2V2.8h3.6v1.4M4.6 4.2l.6 9h5.6l.6-9" />
    </svg>
  ),
  sliders: () => (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
      <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
      <circle cx="5.5" cy="4.5" r="1.4" fill="var(--panel)" />
      <circle cx="10.5" cy="8" r="1.4" fill="var(--panel)" />
      <circle cx="7" cy="11.5" r="1.4" fill="var(--panel)" />
    </svg>
  ),
  chevron: ({ open }: { open: boolean }) => (
    <svg
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      style={{ transform: open ? 'rotate(180deg)' : undefined, transition: 'transform 0.15s ease' }}
      aria-hidden="true"
    >
      <path d="M4 6l4 4 4-4" />
    </svg>
  ),
};

function skipConfirmFlag(agent: ProjectAgent): string {
  return agent === 'codex' ? '--yolo' : '--dangerously-skip-permissions';
}

function buildMemberArgs(agent: ProjectAgent, skipConfirm: boolean, extraArgs: string): string | undefined {
  const flag = skipConfirmFlag(agent);
  const parts = extraArgs
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (skipConfirm && !parts.includes(flag)) {
    parts.unshift(flag);
  }
  const joined = parts.join(' ').trim();
  return joined || undefined;
}

const devLimitOptions = (now: string) => [...new Set(['1', '2', '3', '5', '8', '12', now])].sort((a, b) => Number(a) - Number(b));

/** The duties there are, the person's own among them: one list for every form, as any of them can add to it. */
let knownRoles: ProjectRolePreset[] = FALLBACK_ROLES;
const roleForms = new Set<(r: ProjectRolePreset[]) => void>();
function useRoles(): ProjectRolePreset[] {
  const [roles, setRoles] = useState(knownRoles);
  useEffect(() => {
    setRoles(knownRoles);
    roleForms.add(setRoles);
    return () => void roleForms.delete(setRoles);
  }, []);
  return roles;
}
/** Where the duties come from: a project's are those of its owner, who alone changes them. */
let rolesFrom = '/_tw/api/projects/presets';
let rolesMine = true;
async function fetchRoles<T extends { roles: ProjectRolePreset[]; mine?: boolean }>(project?: number): Promise<T> {
  const from = `/_tw/api/projects/presets${project ? `?project=${project}` : ''}`;
  rolesFrom = from;
  const res = await api<T>('GET', from);
  if (rolesFrom === from) {
    rolesMine = res.mine !== false;
    setKnownRoles(res.roles);
  }
  return res;
}
/** told when a duty was renamed, or deleted (now: null) */
const roleMoves = new Set<(was: string, now: string | null) => void>();
function setKnownRoles(roles?: ProjectRolePreset[]) {
  if (!roles?.length) return;
  knownRoles = roles;
  roleForms.forEach((f) => f(roles));
}

/** Those who build may start subagents; who only manages or keeps records has no need to (the server has the same rule). */
const roleSpawns = (keys: ProjectRoleKey[]) => keys.some((k) => knownRoles.find((r) => r.key === k)?.own?.subagents ?? (k !== 'pm' && k !== 'info' && k !== 'release'));

const DUTIES: { key: ProjectRoleKey; label: string }[] = [
  { key: 'pm', label: '项目管理' },
  { key: 'architect', label: '架构' },
  { key: 'dev', label: '开发' },
  { key: 'qa', label: '测试' },
  { key: 'ui', label: '界面' },
  { key: 'ops', label: '运维' },
  { key: 'research', label: '调研' },
  { key: 'release', label: '发布' },
  { key: 'info', label: '信息管理' },
];

/** What a member may do. */
interface Perms {
  lead: boolean;
  canStaff: boolean;
  canBroadcast: boolean;
  subagents: boolean;
}
const defaultPerms = (keys: ProjectRoleKey[]): Perms => ({
  lead: false,
  canStaff: keys.includes('pm'), // who runs the project puts the team together
  canBroadcast: keys.includes('pm') || keys.includes('architect'),
  subagents: roleSpawns(keys),
});
const permsOf = (m: Perms): Perms => ({ lead: m.lead, canStaff: m.canStaff, canBroadcast: m.canBroadcast, subagents: m.subagents });

/** Its duties, any number of them. The text under it follows: each one brings its own part, and takes it away again. */
function DutyFields({ keys, duty, roles, onChange }: { keys: ProjectRoleKey[]; duty: string; roles: ProjectRolePreset[]; onChange: (keys: ProjectRoleKey[], duty: string) => void }) {
  const textOf = (k: ProjectRoleKey) => (roles.find((r) => r.key === k) ?? FALLBACK_ROLES.find((r) => r.key === k))?.duty ?? '';
  const toggle = (k: ProjectRoleKey) => {
    const own = textOf(k);
    if (keys.includes(k)) {
      const rest = keys.filter((x) => x !== k);
      return onChange(rest.length ? rest : ['custom'], own ? duty.replace(own, '').replace(/\n{2,}/g, '\n').trim() : duty);
    }
    const base = keys.includes('custom') && duty.trim() === textOf('custom') ? '' : duty.trim();
    onChange([...keys.filter((x) => x !== 'custom'), k], own && !base.includes(own) ? `${base}\n${own}`.trim() : base);
  };
  const makes = keys.some((k) => k === 'dev' || k === 'ui');
  const [adding, setAdding] = useState(false);
  const own = roles.filter((r) => r.own);
  // (one that was deleted stays with those who have it)
  const chips = [...DUTIES, ...own.map((r) => ({ key: r.key, label: r.title })), ...keys.filter((k) => k !== 'custom' && !DUTIES.some((d) => d.key === k) && !own.some((r) => r.key === k)).map((k) => ({ key: k, label: k }))];
  const saved = (now: ProjectRolePreset | null, was: ProjectRolePreset | null) => {
    setAdding(false);
    if (!now) return;
    if (!was) {
      const base = keys.includes('custom') && duty.trim() === textOf('custom') ? '' : duty.trim();
      onChange([...keys.filter((x) => x !== 'custom'), now.key], `${base}\n${now.duty}`.trim());
    } else if (keys.includes(was.key)) onChange(keys.map((k) => (k === was.key ? now.key : k)), duty.replace(was.duty, () => now.duty));
  };
  return (
    <>
      <div class="proj-field" role="group" aria-label="职责">
        <span>职责（可多选）</span>
        <div class="proj-duties">
          {chips.map((d) => (
            <button type="button" key={d.key} class={`chip${keys.includes(d.key) ? ' on' : ''}`} aria-pressed={keys.includes(d.key)} onClick={() => toggle(d.key)}>
              {d.label}
            </button>
          ))}
          {rolesMine && (
            <button type="button" class="chip proj-duty-add" aria-expanded={adding} onClick={() => setAdding((v) => !v)}>
              {own.length ? '＋ 添加 / 修改' : '＋ 自己加'}
            </button>
          )}
        </div>
        {adding && <OwnRoleForm own={own} onDone={saved} />}
        {makes && keys.includes('qa') && <p class="dim small">又开发又测试，等于自己检查自己，容易漏问题，建议分给两个人。</p>}
      </div>
      <label>
        职责说明
        <textarea
          rows={Math.min(6, 2 + Math.max(0, keys.length - 1))}
          value={duty}
          onInput={(e) => onChange(keys, (e.target as HTMLTextAreaElement).value)}
          placeholder="负责什么、不负责什么"
        />
      </label>
    </>
  );
}

/** A duty of the person's own: a new one, or one of those there are. No <form>: it sits inside one. */
function OwnRoleForm({ own, onDone }: { own: ProjectRolePreset[]; onDone: (now: ProjectRolePreset | null, was: ProjectRolePreset | null) => void }) {
  const BLANK = { name: '', duty: '', agent: 'claude' as ProjectAgent, worktree: false, subagents: true };
  const [was, setWas] = useState<ProjectRolePreset | null>(null);
  const [d, setD] = useState(BLANK);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const pick = (r: ProjectRolePreset | null) => {
    setWas(r);
    setErr('');
    setD(r ? { name: r.title, duty: r.duty, agent: r.defaultAgent, worktree: r.defaultWorktree, subagents: r.own!.subagents } : BLANK);
  };
  const act = async (f: () => Promise<ProjectRolePreset | null>) => {
    if (busy) return;
    setBusy(true);
    setErr('');
    try {
      const now = await f();
      await fetchRoles();
      if (was && now?.key !== was.key) roleMoves.forEach((f) => f(was.key, now?.key ?? null));
      onDone(now, was);
    } catch (e: any) {
      setErr(e?.message || '保存失败');
      setBusy(false);
    }
  };
  const save = () => act(() => api<ProjectRolePreset>(was ? 'PUT' : 'POST', `/_tw/api/project-roles${was ? `/${was.own!.id}` : ''}`, d));
  const remove = () => {
    if (!confirm(`删除职责「${was!.title}」？已经有这项职责的成员不受影响。`)) return;
    void act(async () => {
      await api('DELETE', `/_tw/api/project-roles/${was!.own!.id}`);
      return null;
    });
  };
  return (
    <div class="proj-own-role" role="group" aria-label="自己加职责">
      {own.length > 0 && (
        <div class="proj-duties">
          <button type="button" class={`chip${was ? '' : ' on'}`} onClick={() => pick(null)}>
            新职责
          </button>
          {own.map((r) => (
            <button type="button" key={r.key} class={`chip${was?.key === r.key ? ' on' : ''}`} onClick={() => pick(r)}>
              改「{r.title}」
            </button>
          ))}
        </div>
      )}
      <label>
        职责名称
        <input
          value={d.name}
          maxLength={12}
          placeholder="例如：算法、数据标注"
          onInput={(e) => setD({ ...d, name: (e.target as HTMLInputElement).value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.preventDefault(); // (it would send the form around this)
          }}
        />
      </label>
      <label>
        职责描述
        <textarea rows={3} value={d.duty} maxLength={1500} placeholder="负责什么、不负责什么、做完交给谁" onInput={(e) => setD({ ...d, duty: (e.target as HTMLTextAreaElement).value })} />
      </label>
      <details class="proj-own-more">
        <summary class="dim small">更多（可不填）</summary>
        <label>
          默认用
          <select value={d.agent} onChange={(e) => setD({ ...d, agent: (e.target as HTMLSelectElement).value as ProjectAgent })}>
            <option value="claude">Claude Code</option>
            <option value="codex">Codex</option>
            <option value="agy">AGY</option>
          </select>
        </label>
        <label class="proj-check">
          <input type="checkbox" checked={d.worktree} onChange={(e) => setD({ ...d, worktree: (e.target as HTMLInputElement).checked })} />
          <span>会改代码，给它单独的分支</span>
        </label>
        <label class="proj-check">
          <input type="checkbox" checked={d.subagents} onChange={(e) => setD({ ...d, subagents: (e.target as HTMLInputElement).checked })} />
          <span>允许开子 Agent</span>
        </label>
      </details>
      {err && <p class="error small">{err}</p>}
      <div class="proj-own-foot">
        {was && (
          <button type="button" class="small-btn danger" disabled={busy} onClick={remove}>
            删除
          </button>
        )}
        <button type="button" class="small-btn" onClick={() => onDone(null, null)}>
          取消
        </button>
        <button type="button" class="small-btn primary" disabled={busy || !d.name.trim() || !d.duty.trim()} onClick={() => void save()}>
          {was ? '保存' : '添加'}
        </button>
      </div>
    </div>
  );
}

/** `agent` null: a session that joins, which keeps the start options it has. */
function PermFields({ perms, agent, leadFixed, onChange }: { perms: Perms; agent: ProjectAgent | null; leadFixed: boolean; onChange: (patch: Partial<Perms>) => void }) {
  const check = (key: 'lead' | 'canStaff' | 'canBroadcast' | 'subagents', label: string, note: string, disabled = false) => (
    <label class={`proj-perm${disabled ? ' fixed' : ''}`}>
      <input type="checkbox" checked={perms[key]} disabled={disabled} onChange={(e) => onChange({ [key]: (e.target as HTMLInputElement).checked })} />
      <span>
        {label}
        <small class="dim">{note}</small>
      </span>
    </label>
  );
  return (
    <div class="proj-field" role="group" aria-label="权限">
      <span>权限</span>
      <div class="proj-perms">
        {check('lead', '主联系人', leadFixed ? '你的消息默认发给它，由它统一汇报。要换人，就在另一个成员那里打开' : '你的消息默认发给它，由它统一汇报。每个团队只有一个', leadFixed)}
        {check('canStaff', '增减人员', '你跟它说「加个测试」，或由它自己判断；做完裁掉，只能裁它自己加的，人数有上限')}
        {check('canBroadcast', '全员广播', '每广播一次，每个成员都要处理一遍')}
        {agent && check('subagents', '开子 Agent', perms.subagents || agent !== 'agy' ? subagentNote(agent) : 'AGY 关不掉，只能写进要求里，不能强制')}
        <p class="dim small proj-perm-more">定时提醒和巡查进度，在项目的「定时看板」里设。</p>
      </div>
    </div>
  );
}

/** One lead in every team: the one chosen, else whoever manages the project, else the first. */
function withLead(members: MemberDraft[]): MemberDraft[] {
  if (!members.length || members.filter((m) => m.lead).length === 1) return members;
  const lead = members.find((m) => m.lead) ?? members.find((m) => m.roleKeys.includes('pm')) ?? members[0];
  return members.map((m) => ({ ...m, lead: m === lead }));
}

/** How firmly "no subagents" holds. */
function subagentNote(agent: ProjectAgent): string {
  return agent === 'agy' ? 'AGY 没有关闭子 Agent 的开关：不允许时写进它的职责，不能强制' : '不允许时，会从它手里拿掉开子 Agent 的工具';
}

function nextUniqueTitle(base: string, existing: string[]): string {
  const used = new Set(existing.map((s) => s.trim()));
  if (!used.has(base)) return base;
  let i = 2;
  while (used.has(`${base} ${i}`)) i++;
  return `${base} ${i}`;
}

interface MemberDraft extends Perms {
  uid: string;
  roleKeys: ProjectRoleKey[];
  roleTitle: string;
  agent: ProjectAgent;
  skipConfirm: boolean;
  extraArgs: string;
  useWorktree: boolean;
  worktreeBranch: string;
  duty: string;
  expanded: boolean;
  /** a session that is there already, instead of a new one: it keeps its agent, options and directory */
  sessionId: number | null;
}

let draftSeq = 1;
function makeDraft(
  src: {
    roleKey: ProjectRoleKey;
    roleTitle: string;
    agent: ProjectAgent;
    useWorktree: boolean;
    worktreeBranch?: string;
    subagents?: boolean;
    duty: string;
  },
  expanded = false,
): MemberDraft {
  return {
    uid: `m-${draftSeq++}`,
    roleKeys: [src.roleKey],
    roleTitle: src.roleTitle,
    agent: src.agent,
    skipConfirm: true,
    extraArgs: '',
    useWorktree: src.useWorktree,
    worktreeBranch: src.worktreeBranch ?? '',
    ...defaultPerms([src.roleKey]),
    ...(src.subagents === undefined ? {} : { subagents: src.subagents }),
    duty: src.duty,
    expanded,
    sessionId: null,
  };
}

/** How many messages members may exchange before they wait for the person: 0 is no limit. */
const noLimit = (v: string) => v.trim() !== '' && Number(v) === 0;
function LimitNote({ value }: { value: string }) {
  return noLimit(value) ? (
    <span class="proj-no-limit small">填 0 就不会停，成员会一直互发消息，也会一直花额度。</span>
  ) : (
    <span class="dim small">全队合计。你跟任何成员说句话就重新算。项目成员之间只看这个上限，不看个人设置里的。</span>
  );
}

// ---------------- NewProjectModal ----------------

export function NewProjectModal({
  me,
  sessions,
  projects,
  onClose,
  onCreated,
}: {
  me: Me;
  sessions: SessionInfo[];
  projects: ProjectSummary[];
  onClose: () => void;
  onCreated: (projectId: number) => void;
}) {
  const roles = useRoles();
  const [templates, setTemplates] = useState<ProjectTemplate[]>(FALLBACK_TEMPLATES);
  const [selectedTpl, setSelectedTpl] = useState<string>(FALLBACK_TEMPLATES[0].id);
  const [drafts, setMembers] = useState<MemberDraft[]>(() => FALLBACK_TEMPLATES[0].members.map((m) => makeDraft(m)));
  const touchedMembersRef = useRef(false);
  // one CLI for everybody ('' = as the template has it): not every machine has all of them
  const [everyone, setEveryone] = useState<ProjectAgent | ''>('');
  useEffect(() => {
    const moved = (was: string, now: string | null) =>
      setMembers((all) =>
        all.map((m) => {
          if (!m.roleKeys.includes(was)) return m;
          const keys = [...new Set(m.roleKeys.flatMap((k) => (k !== was ? [k] : now ? [now] : [])))];
          return { ...m, roleKeys: keys.length ? keys : ['custom'] };
        }),
      );
    roleMoves.add(moved);
    return () => void roleMoves.delete(moved);
  }, []);

  const [hosts] = useHosts();
  const [hostId, setHostId] = useState<number | null>(null);
  const [dirs, setDirs] = useState<string[]>([]);

  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [where, setWhere] = useState<DirChoice>(NEW_DIR);
  const [baseBranch, setBaseBranch] = useState('');
  const [maxRounds, setMaxRounds] = useState('30');
  const [devLimit, setDevLimit] = useState('5');
  const [showGuards, setShowGuards] = useState(false);
  const [roleMenuOpen, setRoleMenuOpen] = useState(false);
  const roleMenuRef = useRef<HTMLDivElement | null>(null);

  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    let off = false;
    fetchRoles<{ roles: ProjectRolePreset[]; templates: ProjectTemplate[] }>().then(
      (res) => {
        if (off) return;
        if (res.templates?.length) {
          setTemplates(res.templates);
          if (!touchedMembersRef.current) {
            setSelectedTpl(res.templates[0].id);
            setMembers(res.templates[0].members.map((m) => makeDraft(m)));
          }
        }
      },
      () => {},
    );
    return () => {
      off = true;
    };
  }, []);

  useEffect(() => {
    if (!roleMenuOpen) return;
    const onDown = (e: Event) => {
      if (roleMenuRef.current && !roleMenuRef.current.contains(e.target as Node)) setRoleMenuOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [roleMenuOpen]);

  useEffect(() => {
    if (hosts?.length && hostId === null) {
      setHostId((hosts.find((h) => h.ok) ?? hosts[0]).id);
    }
  }, [hosts, hostId]);

  useEffect(() => {
    if (hostId === null) return;
    let off = false;
    setDirs([]);
    api<string[]>('GET', `/_tw/api/hosts/${hostId}/dirs`).then(
      (list) => !off && setDirs(list),
      () => {},
    );
    return () => {
      off = true;
    };
  }, [hostId]);

  const host = hosts?.find((h) => h.id === hostId);
  const newName = newDirName(where, name);
  const look = useDirLook(hostId, where.use ? (where.dir.trim() ? { dir: where.dir.trim() } : null) : name.trim() || newName ? { parent: where.parent.trim(), name: newName } : null);

  const members = useMemo(() => withLead(drafts), [drafts]);
  const free = useMemo(() => freeSessions(sessions, projects, hostId), [sessions, projects, hostId]);
  const applyTemplate = (tplId: string) => {
    touchedMembersRef.current = true;
    setSelectedTpl(tplId);
    if (tplId === 'custom') {
      if (members.length === 0) {
        const pm = roles.find((r) => r.key === 'pm') ?? FALLBACK_ROLES[0];
        setMembers([makeDraft({ roleKey: pm.key, roleTitle: pm.title, agent: pm.defaultAgent, useWorktree: pm.defaultWorktree, duty: pm.duty }, true)]);
      }
      return;
    }
    const tpl = templates.find((t) => t.id === tplId);
    if (!tpl) return;
    const lead = members.find((m) => m.lead)?.sessionId ?? null; // who leads was chosen, whatever the team
    setMembers(withLead(tpl.members.map((m) => makeDraft(everyone ? { ...m, agent: everyone } : m))).map((m) => (m.lead ? { ...m, sessionId: lead } : m)));
  };

  const useEverywhere = (agent: ProjectAgent | '') => {
    touchedMembersRef.current = true;
    setEveryone(agent);
    // back to the template's own: by title, as members may have been added, renamed or removed
    const own = templates.find((t) => t.id === selectedTpl)?.members ?? [];
    setMembers((prev) =>
      prev.map((m) => ({
        ...m,
        agent: agent || (own.find((o) => o.roleTitle === m.roleTitle) ?? own.find((o) => o.roleKey === m.roleKeys[0]))?.agent || roles.find((r) => r.key === m.roleKeys[0])?.defaultAgent || m.agent,
        extraArgs: '', // options of another CLI would keep it from starting
      })),
    );
  };

  const addMember = (key: ProjectRoleKey) => {
    touchedMembersRef.current = true;
    setSelectedTpl('custom');
    setRoleMenuOpen(false);
    const preset = roles.find((r) => r.key === key) ?? FALLBACK_ROLES.find((r) => r.key === key) ?? FALLBACK_ROLES[FALLBACK_ROLES.length - 1];
    const title = nextUniqueTitle(
      preset.title,
      members.map((m) => m.roleTitle),
    );
    setMembers((prev) => [
      ...prev,
      makeDraft(
        {
          roleKey: preset.key,
          roleTitle: title,
          agent: everyone || preset.defaultAgent,
          useWorktree: preset.defaultWorktree,
          duty: preset.duty,
        },
        key === 'custom',
      ),
    ]);
  };

  const updateMember = (uid: string, patch: Partial<MemberDraft>) => {
    touchedMembersRef.current = true;
    setMembers((prev) => withLead(prev).map((m) => (m.uid === uid ? { ...m, ...patch } : patch.lead ? { ...m, lead: false } : m)));
  };

  const removeMember = (uid: string) => {
    touchedMembersRef.current = true;
    setSelectedTpl('custom');
    setMembers((prev) => prev.filter((m) => m.uid !== uid));
  };

  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy) return;
    setErr('');

    const trimmedName = name.trim();
    const dir = where.dir.trim();
    if (!trimmedName) return setErr('请填写项目名称');
    if (hostId === null) return setErr('请选择运行主机');
    if (where.use && !dir) return setErr('请选择工作目录，或切到「新建目录」');
    if (members.length === 0) return setErr('请至少添加一名团队成员');
    if (members.some((m) => !m.roleTitle.trim())) return setErr('请给每位成员起个名字');
    const names = members.map((m) => m.roleTitle.trim().toLowerCase());
    if (new Set(names).size < names.length) return setErr('成员名不能重复，队友之间靠名字发消息');
    const lost = members.find((m) => m.sessionId !== null && !free.list.some((s) => s.id === m.sessionId));
    if (lost) return setErr(`「${lost.roleTitle.trim()}」选的会话已经不能用了，请重新选`);
    const roundsNum = maxRounds.trim() === '' ? 30 : Number(maxRounds.trim());
    if (!Number.isFinite(roundsNum) || roundsNum < 0 || roundsNum > 999) return setErr('连续互发的条数请填写 0 到 999 之间的整数');

    setBusy(true);
    try {
      if (where.use) {
        // (can't be asked: then creating it says why)
        const now = await lookAt(hostId, { dir }).catch(() => null);
        if (now?.missing) return setErr(`没有「${dir}」这个目录。要新建，请切到「新建目录」`);
        if (now?.error) return setErr(now.error);
      }
      const res = await api<ProjectDetail>('POST', '/_tw/api/projects', {
        name: trimmedName,
        goal: goal.trim(),
        hostId,
        ...(where.use ? { cwd: dir, baseBranch: baseBranch.trim() || undefined } : { newDir: { parent: where.parent.trim(), name: newName } }),
        maxRounds: Math.floor(roundsNum),
        devLimit: Number(devLimit),
        members: members.map((m) => ({
          roleKeys: m.roleKeys,
          roleTitle: m.roleTitle.trim(),
          duty: m.duty.trim(),
          ...permsOf(m),
          ...(m.sessionId !== null
            ? { sessionId: m.sessionId, subagents: undefined }
            : {
                agent: m.agent,
                args: buildMemberArgs(m.agent, m.skipConfirm, m.extraArgs),
                useWorktree: where.use && m.useWorktree, // (one just made is no repository)
                worktreeBranch: where.use && m.useWorktree && m.worktreeBranch.trim() ? m.worktreeBranch.trim() : undefined,
              }),
        })),
      });
      onCreated(res.id);
    } catch (e: any) {
      setErr(e?.message || '创建项目失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="新建团队项目" onClose={onClose} class="proj-modal">
      <form onSubmit={submit} class="form proj-form">
        <div class="proj-modal-group">
          <div class={hosts && hosts.length > 1 ? 'row2' : ''}>
            <label>
              项目名称
              <input
                value={name}
                onInput={(e) => setName((e.target as HTMLInputElement).value)}
                placeholder="例如：推理加速重构"
                maxLength={80}
                required
                autoFocus
              />
            </label>
            {hosts && hosts.length > 1 && (
              <label>
                运行主机
                <select value={String(hostId ?? '')} onChange={(e) => setHostId(Number((e.target as HTMLSelectElement).value))}>
                  {hosts.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.name}
                      {h.ok === false ? '（离线）' : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          {host && host.ok === false && <p class="error small">当前主机离线：{host.error || '无法连接'}</p>}
          <DirField choice={where} onChange={setWhere} look={look} project={name} dirs={dirs} />
          {where.use && (
            <label>
              基础分支（可选）
              <input
                class="mono"
                value={baseBranch}
                onInput={(e) => setBaseBranch((e.target as HTMLInputElement).value)}
                placeholder="默认当前分支"
                autocapitalize="off"
                spellcheck={false}
              />
            </label>
          )}
          <label>
            项目目标与验收标准（可选）
            <textarea
              rows={2}
              value={goal}
              onInput={(e) => setGoal((e.target as HTMLTextAreaElement).value)}
              placeholder="简述目标、范围和验收标准，创建后自动同步给全员"
            />
          </label>
        </div>

        <div class="proj-modal-group">
          <div class="proj-group-bar">
            <span class="proj-group-title">团队成员（{members.length} 人）</span>
            <div class="proj-role-add-wrap" ref={roleMenuRef}>
              <button
                type="button"
                class="small-btn proj-add-role-btn"
                onClick={() => setRoleMenuOpen((v) => !v)}
                aria-expanded={roleMenuOpen}
              >
                <Svg.plus /> 添加成员
              </button>
              {roleMenuOpen && (
                <div class="proj-role-menu" role="menu">
                  {roles.map((r) => (
                    <button type="button" key={r.key} class="proj-role-menu-item" role="menuitem" onClick={() => addMember(r.key)}>
                      <b>{r.title}</b>
                      <span class="dim small">{AGENT_SHORT[r.defaultAgent]}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div class="proj-tpl-strip" role="group" aria-label="团队模板">
            {templates.filter((t) => t.id !== 'custom').map((t) => (
              <button
                type="button"
                key={t.id}
                class={`proj-tpl-item ${selectedTpl === t.id ? 'on' : ''}`}
                title={t.desc}
                onClick={() => applyTemplate(t.id)}
              >
                <span class="proj-tpl-name">{t.name}</span>
                <span class="proj-tpl-count">{t.members.length}</span>
              </button>
            ))}
            <button type="button" class={`proj-tpl-item ${selectedTpl === 'custom' ? 'on' : ''}`} onClick={() => applyTemplate('custom')}>
              <span class="proj-tpl-name">自定义</span>
            </button>
          </div>
          {selectedTpl !== 'custom' && (
            <p class="dim small proj-tpl-desc">
              {templates.find((t) => t.id === selectedTpl)?.desc}
            </p>
          )}
          {members.some((m) => m.useWorktree && m.sessionId === null) &&
            (!where.use ? (
              <p class="dim small proj-tpl-desc">新目录还不是 Git 仓库，成员先在同一个目录里干活，不开独立分支。建好仓库并提交后，新加的成员可以用独立分支。</p>
            ) : look?.git === false ? (
              <p class="warn small proj-tpl-desc">这个目录不是 Git 仓库（或还没有提交），开不了独立分支。请先关掉成员的「分支」。</p>
            ) : (
              <p class="dim small proj-tpl-desc">开了「分支」的成员各用独立分支，工作目录要是 Git 仓库。</p>
            ))}

          <div class="proj-everyone" role="group" aria-label="全员使用">
            <span class="dim small">全员使用</span>
            {[{ value: '' as const, label: '按预设' }, ...PROJECT_AGENTS].map((a) => (
              <button type="button" key={a.value} class={`chip${everyone === a.value ? ' on' : ''}`} aria-pressed={everyone === a.value} onClick={() => useEverywhere(a.value)}>
                {a.label}
              </button>
            ))}
          </div>

          <div class="proj-roster-list">
            {members.map((m) => (
              <div class={`proj-roster-row${m.expanded ? ' expanded' : ''}`} key={m.uid}>
                <div class="proj-roster-main">
                  <span class={`proj-role-dot role-${m.roleKeys[0]}`} aria-hidden="true" />
                  <input
                    class="proj-roster-title"
                    value={m.roleTitle}
                    onInput={(e) => updateMember(m.uid, { roleTitle: (e.target as HTMLInputElement).value })}
                    placeholder="成员名"
                    maxLength={40}
                    required
                  />
                  {m.lead && (
                    <span class="proj-lead-tag" title="你的消息默认发给它，由它统一向你汇报">
                      主联系人
                    </span>
                  )}
                  <select
                    class={`proj-roster-from${m.sessionId !== null ? ' on' : ''}`}
                    aria-label={`「${m.roleTitle}」用哪个会话`}
                    value={m.sessionId ?? ''}
                    onChange={(e) => updateMember(m.uid, { sessionId: Number((e.target as HTMLSelectElement).value) || null })}
                  >
                    <option value="">新开会话</option>
                    <optgroup label="用现有会话">
                      {m.sessionId !== null && !free.list.some((s) => s.id === m.sessionId) && <option value={m.sessionId}>已经不能用了，请重新选</option>}
                      {free.list
                        .filter((s) => s.id === m.sessionId || !members.some((x) => x.sessionId === s.id))
                        .map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}（{s.host}：{shortPath(s.cwd)}）
                          </option>
                        ))}
                      {free.none && <option disabled>{free.none}</option>}
                    </optgroup>
                  </select>
                  {m.sessionId === null && (
                    <>
                    <select
                      class="proj-roster-agent"
                      aria-label="Agent CLI"
                      value={m.agent}
                      onChange={(e) => updateMember(m.uid, { agent: (e.target as HTMLSelectElement).value as ProjectAgent })}
                    >
                      {PROJECT_AGENTS.map((a) => (
                        <option key={a.value} value={a.value}>
                          {a.label}
                        </option>
                      ))}
                    </select>
                    {where.use && <button
                      type="button"
                      class={`proj-mini-toggle${m.useWorktree ? ' on' : ''}`}
                      onClick={() => updateMember(m.uid, { useWorktree: !m.useWorktree })}
                      title={m.useWorktree ? '已启用独立 Git Worktree 分支' : '点击启用独立 Git Worktree 分支'}
                      aria-pressed={m.useWorktree}
                    >
                      <Svg.branch />
                      <span>分支</span>
                    </button>}
                    </>
                  )}
                  <button
                    type="button"
                    class={`proj-icon-act${m.expanded ? ' on' : ''}`}
                    onClick={() => updateMember(m.uid, { expanded: !m.expanded })}
                    title={m.sessionId === null ? '职责、权限与启动参数' : '职责与权限'}
                    aria-label={m.sessionId === null ? '职责、权限与启动参数' : '职责与权限'}
                    aria-expanded={m.expanded}
                  >
                    <Svg.sliders />
                  </button>
                  <button
                    type="button"
                    class="proj-icon-act danger"
                    onClick={() => removeMember(m.uid)}
                    title="移除该成员"
                    aria-label="移除该成员"
                  >
                    <Svg.close />
                  </button>
                </div>

                {((s) =>
                  s && (
                    <p class="dim small proj-roster-dir">
                      <span>
                        它自己的目录不变：<span class="mono">{s.cwd}</span>
                      </span>
                      {m.lead &&
                        (where.use && where.dir.trim() === s.cwd && hostId === s.hostId ? (
                          <span>项目也用这个目录</span>
                        ) : (
                          hosts?.some((h) => h.id === s.hostId) && (
                            <button
                              type="button"
                              class="small-btn"
                              onClick={() => {
                                setHostId(s.hostId);
                                setWhere({ ...where, use: true, dir: s.cwd });
                              }}
                            >
                              用这个会话的目录{s.hostId !== hostId && `（在「${s.host}」）`}
                            </button>
                          )
                        ))}
                    </p>
                  ))(m.sessionId !== null && free.list.find((x) => x.id === m.sessionId))}

                {m.expanded && (
                  <div class="proj-roster-detail">
                    <DutyFields keys={m.roleKeys} duty={m.duty} roles={roles} onChange={(roleKeys, duty) => updateMember(m.uid, { roleKeys, duty })} />
                    <PermFields perms={m} agent={m.sessionId === null ? m.agent : null} leadFixed={m.lead} onChange={(patch) => updateMember(m.uid, patch)} />
                    {m.sessionId === null && (
                      <>
                      <div class="proj-draft-toggles">
                        <label class="proj-check" title={`自动附加 ${skipConfirmFlag(m.agent)}`}>
                          <input
                            type="checkbox"
                            checked={m.skipConfirm}
                            onChange={(e) => updateMember(m.uid, { skipConfirm: (e.target as HTMLInputElement).checked })}
                          />
                          <span>跳过确认</span>
                        </label>
                      </div>
                      {where.use && m.useWorktree && (
                        <label>
                          Worktree 分支名（留空自动生成）
                          <input
                            class="mono"
                            value={m.worktreeBranch}
                            onInput={(e) => updateMember(m.uid, { worktreeBranch: (e.target as HTMLInputElement).value })}
                            placeholder="如 feat/backend"
                            autocapitalize="off"
                            spellcheck={false}
                          />
                        </label>
                      )}
                      <label>
                        额外启动参数（可选）
                        <input
                          class="mono"
                          value={m.extraArgs}
                          onInput={(e) => updateMember(m.uid, { extraArgs: (e.target as HTMLInputElement).value })}
                          placeholder={
                            m.agent === 'codex' && me.defaults?.codexArgs
                              ? `默认：${me.defaults.codexArgs}`
                              : m.agent === 'agy' && me.defaults?.agyArgs
                                ? `默认：${me.defaults.agyArgs}`
                                : '如 --model opus 或自定义参数'
                          }
                          autocapitalize="off"
                          spellcheck={false}
                        />
                      </label>
                      </>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>

        <div class="proj-guard-box">
          <button type="button" class="proj-guard-toggle" onClick={() => setShowGuards((v) => !v)} aria-expanded={showGuards}>
            <span>协作护栏</span>
            <span class="proj-guard-summary">
              {noLimit(maxRounds) ? '互发消息不会停' : `互发 ${maxRounds || 30} 条后停下等你`}
              {members.some((m) => m.canStaff) && ` · 可自己加 ${devLimit} 人`}
              <Svg.chevron open={showGuards} />
            </span>
          </button>
          {showGuards && (
            <div class="row2 proj-guard-fields">
              <label>
                成员连续互发几条后停下等你（0 为不限）
                <input
                  type="number"
                  min={0}
                  max={999}
                  value={maxRounds}
                  onInput={(e) => setMaxRounds((e.target as HTMLInputElement).value)}
                />
                <LimitNote value={maxRounds} />
              </label>
              <label>
                成员自己最多加几个人
                <select value={devLimit} onChange={(e) => setDevLimit((e.target as HTMLSelectElement).value)}>
                  {devLimitOptions(devLimit).map((n) => (
                    <option key={n} value={n}>
                      {`${n} 人`}
                    </option>
                  ))}
                </select>
                <span class="dim small">全队合计，裁掉就空出名额；只管有「增减人员」权限的成员，你自己加人不算</span>
              </label>
            </div>
          )}
        </div>

        {err && <p class="error">{err}</p>}

        <div class="proj-modal-foot">
          <button type="button" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" class="primary" disabled={busy || hostId === null || members.length === 0}>
            {busy ? '正在组建团队…' : `创建项目（${members.length} 人）`}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------- AddMemberModal ----------------

function AddMemberModal({
  projectId,
  existingMembers,
  sessions,
  projectHostId,
  projectDir,
  roles,
  onClose,
  onAdded,
}: {
  projectId: number;
  existingMembers: ProjectMemberInfo[];
  sessions: SessionInfo[];
  projectHostId: number;
  projectDir: string;
  roles: ProjectRolePreset[];
  onClose: () => void;
  onAdded: (detail: ProjectDetail) => void;
}) {
  const [mode, setMode] = useState<'new' | 'existing'>('new');
  const [roleKeys, setRoleKeys] = useState<ProjectRoleKey[]>(['dev']);
  const [perms, setPerms] = useState<Perms>(() => defaultPerms(['dev']));
  const [roleTitle, setRoleTitle] = useState(() =>
    nextUniqueTitle(
      '开发工程师',
      existingMembers.map((m) => m.roleTitle),
    ),
  );
  const [agent, setAgent] = useState<ProjectAgent>('codex');
  const [skipConfirm, setSkipConfirm] = useState(true);
  const [extraArgs, setExtraArgs] = useState('');
  const [wantsWorktree, setUseWorktree] = useState(true);
  const noRepo = useDirLook(projectHostId, { dir: projectDir })?.git === false;
  const useWorktree = wantsWorktree && !noRepo;
  const [worktreeBranch, setWorktreeBranch] = useState('');
  const [duty, setDuty] = useState(() => (roles.find((r) => r.key === 'dev') ?? FALLBACK_ROLES[2]).duty);

  const boundSessionIds = useMemo(() => new Set(existingMembers.map((m) => m.sessionId).filter((id): id is number => id !== null)), [existingMembers]);
  const availableSessions = useMemo(() => {
    const list = sessions.filter((s) => !boundSessionIds.has(s.id) && s.agent !== 'bash');
    return list.sort((a, b) => Number(b.hostId === projectHostId) - Number(a.hostId === projectHostId) || b.activityAt - a.activityAt);
  }, [sessions, boundSessionIds, projectHostId]);

  const [sessionId, setSessionId] = useState<string>(() => (availableSessions[0] ? String(availableSessions[0].id) : ''));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (mode === 'existing' && !sessionId && availableSessions[0]) {
      setSessionId(String(availableSessions[0].id));
    }
  }, [mode, sessionId, availableSessions]);

  const presetOf = (key: ProjectRoleKey) => roles.find((r) => r.key === key) ?? FALLBACK_ROLES.find((r) => r.key === key);
  const autoTitle = (key: ProjectRoleKey) =>
    nextUniqueTitle(
      presetOf(key)?.title ?? '成员',
      existingMembers.map((m) => m.roleTitle),
    );
  const onDuties = (keys: ProjectRoleKey[], text: string) => {
    setDuty(text);
    if (keys === roleKeys) return;
    setRoleKeys(keys);
    setPerms((p) => ({ ...defaultPerms(keys), lead: p.lead, canStaff: p.canStaff }));
    const preset = presetOf(keys[0]);
    if (keys[0] === roleKeys[0] || !preset) return;
    // the first duty says what kind of member it is
    if (roleTitle === autoTitle(roleKeys[0])) setRoleTitle(autoTitle(keys[0]));
    setAgent(preset.defaultAgent);
    setUseWorktree(preset.defaultWorktree);
  };

  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy) return;
    setErr('');
    if (!roleTitle.trim()) return setErr('请给成员起个名字');
    if (mode === 'existing' && !sessionId) return setErr('请选择要绑定的已有会话');
    setBusy(true);
    try {
      let body: Record<string, unknown>;
      if (mode === 'existing') {
        const picked = availableSessions.find((s) => String(s.id) === sessionId);
        body = {
          sessionId: Number(sessionId),
          roleKeys,
          ...permsOf(perms),
          subagents: undefined, // as its options have it
          roleTitle: roleTitle.trim(),
          duty: duty.trim(),
          agent: picked && picked.agent !== 'bash' ? picked.agent : agent,
        };
      } else {
        body = {
          roleKeys,
          ...permsOf(perms),
          roleTitle: roleTitle.trim(),
          duty: duty.trim(),
          agent,
          args: buildMemberArgs(agent, skipConfirm, extraArgs),
          useWorktree,
          worktreeBranch: useWorktree && worktreeBranch.trim() ? worktreeBranch.trim() : undefined,
        };
      }
      const detail = await api<ProjectDetail>('POST', `/_tw/api/projects/${projectId}/members`, body);
      onAdded(detail);
    } catch (e: any) {
      setErr(e?.message || '添加成员失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="添加团队成员" onClose={onClose}>
      <div class="tabs mode-tabs">
        <button type="button" class={mode === 'new' ? 'on' : ''} onClick={() => setMode('new')}>
          新建会话
        </button>
        <button type="button" class={mode === 'existing' ? 'on' : ''} onClick={() => setMode('existing')}>
          绑定已有会话
        </button>
      </div>
      <form onSubmit={submit} class="form">
        {mode === 'existing' && (
          <label>
            选择已有会话
            {availableSessions.length === 0 ? (
              <p class="dim small">暂无可绑定的空闲 Agent 会话。</p>
            ) : (
              <select value={sessionId} onChange={(e) => setSessionId((e.target as HTMLSelectElement).value)} required>
                {availableSessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}（{AGENT_LABEL[s.agent]} · {s.host} · {STATUS_LABEL[s.status]}）
                  </option>
                ))}
              </select>
            )}
          </label>
        )}

        <label>
          成员名
          <input value={roleTitle} onInput={(e) => setRoleTitle((e.target as HTMLInputElement).value)} placeholder="如：小王、前端 2" maxLength={40} required />
        </label>

        {mode === 'new' && (
          <>
            <label>
              Agent CLI
              <select value={agent} onChange={(e) => setAgent((e.target as HTMLSelectElement).value as ProjectAgent)}>
                {PROJECT_AGENTS.map((a) => (
                  <option key={a.value} value={a.value}>
                    {a.label}
                  </option>
                ))}
              </select>
            </label>
            <div class="proj-draft-toggles">
              <label class="proj-check" title={`自动附加 ${skipConfirmFlag(agent)}`}>
                <input type="checkbox" checked={skipConfirm} onChange={(e) => setSkipConfirm((e.target as HTMLInputElement).checked)} />
                <span>跳过确认</span>
              </label>
              <label class="proj-check">
                <input type="checkbox" checked={useWorktree} disabled={noRepo} onChange={(e) => setUseWorktree((e.target as HTMLInputElement).checked)} />
                <span>独立 Worktree 分支</span>
              </label>
            </div>
            {noRepo && <p class="dim small">项目目录还不是 Git 仓库（或还没有提交），暂时开不了独立分支。</p>}
            {useWorktree && (
              <label>
                Worktree 分支名（可选）
                <input
                  class="mono"
                  value={worktreeBranch}
                  onInput={(e) => setWorktreeBranch((e.target as HTMLInputElement).value)}
                  placeholder="留空自动生成，如 feat/dev-2"
                  autocapitalize="off"
                  spellcheck={false}
                />
              </label>
            )}
            <label>
              额外启动参数（可选）
              <input
                class="mono"
                value={extraArgs}
                onInput={(e) => setExtraArgs((e.target as HTMLInputElement).value)}
                placeholder="如 --model sonnet"
                autocapitalize="off"
                spellcheck={false}
              />
            </label>
          </>
        )}

        <DutyFields keys={roleKeys} duty={duty} roles={roles} onChange={onDuties} />
        <PermFields perms={perms} agent={mode === 'new' ? agent : null} leadFixed={false} onChange={(patch) => setPerms((p) => ({ ...p, ...patch }))} />

        {err && <p class="error">{err}</p>}
        <div class="proj-modal-foot">
          <button type="button" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" class="primary" disabled={busy || (mode === 'existing' && availableSessions.length === 0)}>
            {busy ? '正在加入团队…' : mode === 'existing' ? '绑定成员' : '创建并加入'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------- MemberEditRow ----------------

type MemberPatch = Partial<Perms> & { agentMail?: boolean; roleKeys?: ProjectRoleKey[]; roleTitle?: string; duty?: string; worktreeBranch?: string };

function MemberEditRow({
  member,
  detail,
  at,
  roles,
  liveStatus,
  sessions,
  openNow,
  onOpened,
  onReplace,
  onOpenSession,
  onSave,
  onRemove,
}: {
  member: ProjectMemberInfo;
  detail: ProjectDetail;
  at: number;
  roles: ProjectRolePreset[];
  liveStatus: Status;
  onOpenSession: (sessionId: number) => void;
  sessions: SessionInfo[];
  onReplace: (memberId: number, sessionId: number) => Promise<void>;
  /** somebody comes for its settings */
  openNow: boolean;
  onOpened?: () => void;
  onSave: (memberId: number, patch: MemberPatch) => Promise<void>;
  onRemove: (member: ProjectMemberInfo) => void;
}) {
  const [roleKeys, setRoleKeys] = useState(member.roleKeys);
  const [perms, setPerms] = useState<Perms>(() => permsOf(member));
  const [roleTitle, setRoleTitle] = useState(member.roleTitle);
  const [duty, setDuty] = useState(member.duty);
  const [branch, setBranch] = useState(member.worktreeBranch);
  const [swapTo, setSwapTo] = useState<string | null>(null); // null: not replacing it
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState(false);
  const [mail, setMail] = useState(member.agentMail);
  useEffect(() => setMail(member.agentMail), [member.id, member.agentMail]);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!openNow) return;
    setOpen(true);
    onOpened?.();
    // (after the board, which comes into view first)
    requestAnimationFrame(() => requestAnimationFrame(() => box.current?.scrollIntoView({ block: 'start' })));
  }, [openNow]);

  useEffect(() => {
    setRoleKeys(member.roleKeys);
    setPerms(permsOf(member));
    setRoleTitle(member.roleTitle);
    setDuty(member.duty);
    setBranch(member.worktreeBranch);
  }, [member.id, member.roleKeys.join(), member.roleTitle, member.duty, member.worktreeBranch, JSON.stringify(permsOf(member))]);

  const dirty =
    roleKeys.join() !== member.roleKeys.join() ||
    roleTitle.trim() !== member.roleTitle ||
    duty.trim() !== member.duty ||
    branch.trim() !== member.worktreeBranch ||
    mail !== member.agentMail ||
    JSON.stringify(permsOf(perms)) !== JSON.stringify(permsOf(member));

  const save = async () => {
    if (!roleTitle.trim()) return setErr('成员名不能为空');
    if (
      perms.subagents !== member.subagents &&
      member.agent !== 'agy' &&
      member.sessionId !== null &&
      !confirm(`${perms.subagents ? '允许' : '禁止'}「${member.roleTitle}」开子 Agent，要重启它的会话才能生效。${liveStatus === 'busy' ? '它正在忙，手头的事会中断。' : ''}对话会自动恢复。继续？`)
    )
      return;
    setSaving(true);
    setErr('');
    try {
      await onSave(member.id, {
        roleKeys,
        roleTitle: roleTitle.trim(),
        duty: duty.trim(),
        worktreeBranch: branch.trim(),
        canStaff: perms.canStaff,
        canBroadcast: perms.canBroadcast,
        ...(perms.lead && !member.lead ? { lead: true } : {}),
        ...(mail !== member.agentMail ? { agentMail: mail } : {}),
        ...(perms.subagents !== member.subagents ? { subagents: perms.subagents } : {}),
      });
      setSaved(true);
      setTimeout(() => setSaved(false), 1800);
    } catch (e: any) {
      setErr(e?.message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div ref={box} class={`proj-member-edit${open ? ' open' : ''}`}>
      <MemberRow member={member} detail={detail} status={liveStatus} at={at} open={open} onEdit={() => setOpen(!open)} onOpenSession={onOpenSession} />
      {!member.agentMail && (
        <p class="crew-deaf small">
          已关掉互发消息，队友和项目的消息都到不了它。
          <button
            type="button"
            class="small-btn"
            disabled={saving}
            onClick={() => {
              setSaving(true);
              setErr('');
              onSave(member.id, { agentMail: true }).then(() => setSaving(false), (e) => (setSaving(false), setErr(e?.message || '没有打开'), setOpen(true)));
            }}
          >
            打开
          </button>
        </p>
      )}
      {open && (
      <div class="mem-body">
      <div class="row2">
        <label>
          成员名
          <input value={roleTitle} onInput={(e) => setRoleTitle((e.target as HTMLInputElement).value)} maxLength={40} />
        </label>
        <label>
          代码分支
          <input
            class="mono"
            value={branch}
            onInput={(e) => setBranch((e.target as HTMLInputElement).value)}
            placeholder="没有单独分支可留空"
            autocapitalize="off"
            spellcheck={false}
          />
        </label>
      </div>
      <DutyFields
        keys={roleKeys}
        duty={duty}
        roles={roles}
        onChange={(keys, text) => {
          setRoleKeys(keys);
          setDuty(text);
        }}
      />
      <PermFields perms={perms} agent={member.agent} leadFixed={member.lead} onChange={(patch) => setPerms((p) => ({ ...p, ...patch }))} />
      {member.sessionId !== null && (
        <div class="proj-perms">
          <label class="proj-perm">
            <input type="checkbox" checked={mail} onChange={(e) => setMail((e.target as HTMLInputElement).checked)} />
            <span>
              和队友互发消息
              <small class="dim">关掉后，队友和项目的消息都到不了它</small>
            </span>
          </label>
        </div>
      )}
      {err && <p class="error small">{err}</p>}
      <div class="proj-member-edit-ops">
        <button type="button" class="primary small-btn" disabled={!dirty || saving} onClick={save}>
          {saving ? '保存中…' : saved ? '已保存' : '保存更改'}
        </button>
        <button type="button" class="ghost small-btn" style="margin-left:auto" aria-expanded={swapTo !== null} onClick={() => setSwapTo(swapTo === null ? '' : null)}>
          换人
        </button>
        <button type="button" class="ghost danger small-btn" onClick={() => onRemove(member)}>
          移除成员
        </button>
      </div>
      {swapTo !== null && (
        <div class="proj-swap">
          <label>
            由哪个会话接替
            <select value={swapTo} onChange={(e) => setSwapTo((e.target as HTMLSelectElement).value)}>
              <option value="">{sessions.length ? '选择会话' : '没有可用的会话'}</option>
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}（{AGENT_LABEL[s.agent]} · {s.host} · {STATUS_LABEL[s.status]}）
                </option>
              ))}
            </select>
          </label>
          <p class="dim small">
            名字、职责、权限和名下任务都不变。现在的会话退出团队，但不会关闭{liveStatus === 'busy' ? '；它正在忙，手头的事会继续做完，不想要的话先停下它' : ''}。
          </p>
          <button
            type="button"
            class="primary small-btn"
            disabled={!swapTo || saving}
            onClick={async () => {
              setSaving(true);
              setErr('');
              try {
                await onReplace(member.id, Number(swapTo));
                setSwapTo(null);
              } catch (e: any) {
                setErr(e?.message || '换人失败');
              } finally {
                setSaving(false);
              }
            }}
          >
            确认接替
          </button>
        </div>
      )}
      </div>
      )}
    </div>
  );
}

// ---------------- ProjectView ----------------

/** the boards someone can be asked to bring up to date */
type Keep = 'board' | 'info' | 'docs';

export function ProjectView({
  me: _me,
  projectId,
  summary,
  innerBack,
  sessions,
  narrow,
  onBack,
  onOpenSession,
  onDeleted,
  onChanged,
  toAlarms = null,
  onAtAlarms,
  toMember = null,
  onAtMember,
}: {
  me: Me;
  projectId: number;
  /** what the list knows of it: shown while the rest is on its way */
  summary?: ProjectSummary;
  /** filled with the way back while a page of its own is open over the boards */
  innerBack?: { current: (() => void) | null };
  sessions: SessionInfo[];
  narrow?: boolean;
  onBack: () => void;
  onOpenSession: (sessionId: number) => void;
  onDeleted: () => void;
  onChanged?: () => void;
  /** to its 定时看板 first; said back once it is there */
  toAlarms?: { add: boolean } | null;
  onAtAlarms?: () => void;
  /** to the settings of the member with this session, likewise */
  toMember?: { sessionId: number } | null;
  onAtMember?: () => void;
}) {
  // as it was when last seen, until the server answers
  const [detail, setDetail] = useState<ProjectDetail | null>(() => peekProject(projectId));
  const roles = useRoles();
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [tab, setTab] = useState<'over' | 'collab' | 'settings'>('over');
  useEffect(() => void ((toAlarms || toMember) && setTab('over')), [toAlarms, toMember]);
  const [wide, setWide] = useState(!narrow);
  const watch = useRef<ResizeObserver | null>(null);
  const root = useCallback((el: HTMLDivElement | null) => {
    watch.current?.disconnect();
    if (!el) return;
    watch.current = new ResizeObserver(() => setWide(el.clientWidth >= 900));
    watch.current.observe(el);
    setWide(el.clientWidth >= 900);
  }, []);

  // Modals
  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteSessions, setDeleteSessions] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<ProjectMemberInfo | null>(null);
  const [removeSessionToo, setRemoveSessionToo] = useState(false);
  const [removing, setRemoving] = useState(false);

  const [statusBusy, setStatusBusy] = useState(false);

  // Timeline & composer
  // off: to the lead. A meeting: with those picked.
  const [meeting, setMeeting] = useState(false);
  const [composeText, setComposeText] = useState('');
  const [picked, setPicked] = useState<number[]>([]);
  const [sentTo, setSentTo] = useState<{ text: string; sessionId?: number } | null>(null);
  /** the same words sent again after an error count as one message */
  const sayId = useRef({ text: '', id: '' });
  const [urgent, setUrgent] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendErr, setSendErr] = useState('');
  const up = useUploads<{ id: string }>(`/_tw/api/projects/${projectId}/attach`);
  const addFiles = useRef(up.add);
  addFiles.current = up.add;
  const sayForm = useRef<HTMLFormElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const canSay = !!detail && tab !== 'settings';
  useEffect(() => {
    const pane = sayForm.current?.closest<HTMLElement>('.proj-view');
    if (pane) return onFileDrop(pane, (files, folders) => addFiles.current(files, folders));
  }, [projectId, canSay]);
  const tlEndRef = useRef<HTMLDivElement | null>(null);
  const tlWrapRef = useRef<HTMLDivElement | null>(null);
  const prevTlLenRef = useRef(0);

  // Tasks
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskDesc, setNewTaskDesc] = useState('');
  const [showTaskMore, setShowTaskMore] = useState(false);
  const [newTaskPrio, setNewTaskPrio] = useState<ProjectTaskPriority>('medium');
  const [newTaskAssignee, setNewTaskAssignee] = useState<string>('');
  const [newTaskBranch, setNewTaskBranch] = useState('');
  const [taskBusy, setTaskBusy] = useState(false);
  const [taskErr, setTaskErr] = useState('');

  // Info Vault (read-first, form toggled on demand)
  const [kvFormOpen, setKvFormOpen] = useState(false);
  const [kvKey, setKvKey] = useState('');
  const [kvCategory, setKvCategory] = useState(KV_CATEGORIES[0]);
  const [kvValue, setKvValue] = useState('');
  const [kvNote, setKvNote] = useState('');
  const [kvSensitive, setKvSensitive] = useState(false);
  const [kvEditingKey, setKvEditingKey] = useState('');
  const [kvBusy, setKvBusy] = useState(false);
  const [kvErr, setKvErr] = useState('');
  const [kvSearch, setKvSearch] = useState('');
  const [revealedKvIds, setRevealedKvIds] = useState<number[]>([]);
  const kvKeyInputRef = useRef<HTMLInputElement | null>(null);

  // Settings
  const [cfgName, setCfgName] = useState('');
  const [cfgGoal, setCfgGoal] = useState('');
  const [cfgBaseBranch, setCfgBaseBranch] = useState('');
  const [cfgMaxRounds, setCfgMaxRounds] = useState('30');
  const [cfgDevLimit, setCfgDevLimit] = useState('5');
  const [cfgSaving, setCfgSaving] = useState(false);
  const [cfgSaved, setCfgSaved] = useState(false);
  // who is to hear of changed documents: whom a change concerns is picked already
  const [picks, setTell] = useState<number[]>([]);
  const [tellNote, setTellNote] = useState('');
  // whom to tell, picked in the settings and not sent: dropped on the way out, else it would stand on the board
  const lastTab = useRef(tab);
  useEffect(() => {
    if (lastTab.current === 'settings' && tab !== 'settings') {
      setTell([]);
      setTellNote('');
      setTellMsg(null);
    }
    lastTab.current = tab;
  }, [tab]);
  // swiped back from the settings or the messages: to the boards first
  useEffect(() => {
    if (!innerBack) return;
    innerBack.current = tab === 'over' ? null : () => setTab('over');
    return () => void (innerBack.current = null);
  }, [tab, innerBack]);
  const [telling, setTelling] = useState(false);
  const [tellMsg, setTellMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [cfgErr, setCfgErr] = useState('');
  const settingsInitIdRef = useRef<number | null>(null);

  const reqSeqRef = useRef(0);
  const shownSeqRef = useRef(0);
  const openRef = useRef(projectId);

  /** `typed`: keep the fields changed since they were last filled in */
  const filledRef = useRef<ProjectDetail | null>(null);
  const syncSettingsFromDetail = useCallback((d: ProjectDetail, force = false, typed = false) => {
    if (!force && settingsInitIdRef.current === d.id) return;
    settingsInitIdRef.current = d.id;
    const was = typed ? filledRef.current : null;
    filledRef.current = d;
    const fill = (set: (f: (cur: string) => string) => void, of: (d: ProjectDetail) => string) => set((cur) => (was && cur !== of(was) ? cur : of(d)));
    fill(setCfgName, (d) => d.name);
    fill(setCfgGoal, (d) => d.goal);
    fill(setCfgBaseBranch, (d) => d.baseBranch);
    fill(setCfgMaxRounds, (d) => String(d.maxRounds));
    fill(setCfgDevLimit, (d) => String(d.devLimit));
  }, []);

  const load = useCallback(
    async (silent = false) => {
      const seq = ++reqSeqRef.current;
      if (!silent) {
        setLoading(true);
        setErr('');
      }
      try {
        const res = await api<ProjectDetail>('GET', `/_tw/api/projects/${projectId}`);
        // over a slow line the next question goes out before this answer is in: only an older one than shown is dropped
        if (seq < shownSeqRef.current || projectId !== openRef.current) return;
        // the form was filled in from what was remembered: once more from the first real answer
        const first = shownSeqRef.current === 0;
        shownSeqRef.current = seq;
        setDetail(res);
        setErr('');
        syncSettingsFromDetail(res, first, first);
      } catch (e: any) {
        if (projectId !== openRef.current || seq < shownSeqRef.current) return;
        if (!silent) setErr(e?.message || '加载团队项目失败');
      } finally {
        if (projectId === openRef.current && !silent) setLoading(false);
      }
    },
    [projectId, syncSettingsFromDetail],
  );

  useEffect(() => {
    settingsInitIdRef.current = null;
    prevTlLenRef.current = 0;
    shownSeqRef.current = 0;
    reqSeqRef.current = 0;
    openRef.current = projectId;
    const seen = peekProject(projectId);
    setDetail(seen);
    if (seen) syncSettingsFromDetail(seen, true);
    setPicked([]);
    setTell([]);
    setTellNote('');
    setTellMsg(null);
    setRevealedKvIds([]);
    setKvEditingKey('');
    setKvFormOpen(false);
    setKvSearch('');
    load(false);
  }, [projectId, load]);

  useEffect(() => {
    if (detail?.id === projectId) keepProject(detail);
  }, [detail]);

  useEffect(() => void fetchRoles(projectId).catch(() => {}), [projectId]);

  useEffect(() => {
    const tick = () => {
      if (!document.hidden) load(true);
    };
    const iv = window.setInterval(tick, 5000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(iv);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [load]);

  const sessionMap = useMemo(() => {
    const map = new Map<number, SessionInfo>();
    for (const s of sessions) map.set(s.id, s);
    return map;
  }, [sessions]);

  const memberStatusSig = useMemo(() => {
    if (!detail) return '';
    return detail.members
      .map((m) => {
        const s = m.sessionId !== null ? sessionMap.get(m.sessionId) : undefined;
        return `${m.id}:${s?.status ?? m.status}:${s?.activityAt ?? m.activityAt}`;
      })
      .join('|');
  }, [detail, sessionMap]);

  const lastSigRef = useRef('');
  useEffect(() => {
    if (!memberStatusSig || memberStatusSig === lastSigRef.current) return;
    const hadPrev = !!lastSigRef.current;
    lastSigRef.current = memberStatusSig;
    if (!hadPrev) return;
    const t = window.setTimeout(() => load(true), 600);
    return () => clearTimeout(t);
  }, [memberStatusSig, load]);

  const timeline = useMemo(() => {
    if (!detail?.timeline) return [];
    const sorted = [...detail.timeline].sort((a, b) => a.at - b.at);
    return sorted.filter(spoken);
  }, [detail?.timeline]);

  useEffect(() => {
    const len = detail?.timeline?.length ?? 0;
    const prev = prevTlLenRef.current;
    prevTlLenRef.current = tab === 'collab' ? len : 0; // opened: at its end
    if (tab !== 'collab' || len <= prev) return;
    const wrap = tlWrapRef.current;
    const nearBottom = !wrap || wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 140 || prev === 0;
    if (nearBottom) {
      requestAnimationFrame(() => tlEndRef.current?.scrollIntoView({ behavior: prev === 0 ? 'auto' : 'smooth', block: 'end' }));
    }
  }, [detail?.timeline?.length, tab]);


  const togglePause = async () => {
    if (!detail || statusBusy) return;
    const isPaused = detail.status === 'paused' || detail.budgetPaused;
    setStatusBusy(true);
    setErr('');
    try {
      const next = await api<ProjectDetail>('POST', `/_tw/api/projects/${projectId}/status`, {
        status: isPaused ? 'active' : 'paused',
      });
      setDetail(next);
      onChanged?.();
    } catch (e: any) {
      setErr(e?.message || '切换项目状态失败');
    } finally {
      setStatusBusy(false);
    }
  };

  const members = detail?.members ?? [];
  const lead = members.find((m) => m.lead && m.sessionId !== null) ?? members.find((m) => m.sessionId !== null);
  const recipients = meeting ? members.filter((m) => m.sessionId !== null && picked.includes(m.id)).map((m) => m.id) : lead ? [lead.id] : [];
  const ready = (!!composeText.trim() || up.list.length > 0) && !up.busy && !up.failed && recipients.length >= (meeting ? 2 : 1);

  // to keep a board up to date: only the one that keeps it is asked
  const [asked, setAsked] = useState<Keep[]>([]);
  const ask = async (what: Keep, who: ProjectMemberInfo) => {
    if (asked.includes(what)) return;
    setAsked((a) => [...a, what]);
    try {
      await api('POST', `/_tw/api/projects/${projectId}/say`, {
        title: { board: '更新看板', info: '整理信息看板', docs: '整理文档看板' }[what],
        memberId: who.id,
        text:
          what === 'board'
            ? '请按现在的实际情况更新看板：核对任务的状态和执行人，更新概况；再看看放的内容适不适合这个项目，用 tw board set --show 和 tw board add/del 增减。更新完不用汇报。'
            : what === 'docs'
              ? '请整理文档看板（给用户看的）：先看 ~/.local/bin/tw doc list，再到工作目录里找值得用户看的文档（方案、报告、使用说明、测试结果），用 tw doc add <文件> --title 标题 --note 用途 放上去；已经列出的也补上看得懂的标题和用途；过时的用 tw doc del 拿掉（不会删文件）。只放用户会看的，不要全列。整理完不用汇报。'
              : '请整理信息看板：先看 tw info list，再对照项目文档和工作目录，补上缺的地址、账号、路径和约定，归好类、写清用途，合并重复的，过期的改掉或删掉。只记查证过的，不要去问每个队友。整理完不用汇报。',
      });
    } catch (e: any) {
      alert(e?.message || '发送失败');
    } finally {
      setTimeout(() => setAsked((a) => a.filter((x) => x !== what)), 60_000);
    }
  };

  const sendBroadcast = async (e?: Event) => {
    e?.preventDefault();
    if (!detail || sending) return;
    const text = composeText.trim();
    if (!ready) return;
    setSending(true);
    setSendErr('');
    try {
      const files = up.list.map((f) => f.done!.id);
      const key = `${lead?.sessionId}:${files}:${text}`;
      if (sayId.current.text !== key) sayId.current = { text: key, id: newClientMsgId() };
      const res = meeting
        ? await api<{ detail: ProjectDetail }>('POST', `/_tw/api/projects/${projectId}/broadcast`, { mode: 'meeting', text, files, memberIds: recipients })
        : await api<{ detail: ProjectDetail }>('POST', `/_tw/api/projects/${projectId}/say`, {
            memberId: lead!.id,
            text,
            files,
            urgent: urgent || undefined,
            clientMsgId: sayId.current.id,
          });
      sayId.current = { text: '', id: '' };
      if (res.detail) setDetail(res.detail);
      else await load(true);
      setComposeText('');
      up.clear();
      const done = meeting ? { text: `${recipients.length} 人开会，结论会出现在消息记录里` } : { text: `已发给「${lead!.roleTitle}」，点这里看它的回复`, sessionId: lead!.sessionId! };
      setSentTo(done);
      setTimeout(() => setSentTo((s) => (s === done ? null : s)), 20_000);
      setMeeting(false);
      setUrgent(false);
      setPicked([]);
      onChanged?.();
      requestAnimationFrame(() => tlEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }));
    } catch (e: any) {
      if (isUnsure(e)) sayId.current = { text: '', id: '' }; // sent again, it is meant
      setSendErr(e?.message || '发送失败');
    } finally {
      setSending(false);
    }
  };

  const createTask = async (e: Event) => {
    e.preventDefault();
    if (taskBusy || !newTaskTitle.trim()) return;
    setTaskBusy(true);
    setTaskErr('');
    try {
      await api<ProjectTask>('POST', `/_tw/api/projects/${projectId}/tasks`, {
        title: newTaskTitle.trim(),
        description: newTaskDesc.trim() || undefined,
        priority: newTaskPrio,
        assigneeMemberId: newTaskAssignee ? Number(newTaskAssignee) : undefined,
        branch: newTaskBranch.trim() || undefined,
      });
      setNewTaskTitle('');
      setNewTaskDesc('');
      setNewTaskBranch('');
      setShowTaskMore(false);
      await load(true);
      onChanged?.();
    } catch (e: any) {
      setTaskErr(e?.message || '创建任务失败');
    } finally {
      setTaskBusy(false);
    }
  };

  const updateTask = async (
    taskId: number,
    patch: TaskPatch,
  ) => {
    setErr('');
    try {
      const updated = await api<ProjectTask>('PATCH', `/_tw/api/projects/${projectId}/tasks/${taskId}`, patch);
      setDetail((prev) => {
        if (!prev) return prev;
        const tasks = prev.tasks.map((t) => (t.id === taskId ? updated : t));
        const doneTasks = tasks.filter((t) => t.status === 'done').length;
        return { ...prev, tasks, doneTasks, openTasks: tasks.length - doneTasks };
      });
      onChanged?.();
    } catch (e: any) {
      await load(true); // which clears the last error
      setErr(e?.message || '更新任务失败');
    }
  };

  const deleteTask = async (taskId: number) => {
    if (!confirm('删除这项任务？')) return;
    setErr('');
    try {
      await api<{ ok: true }>('DELETE', `/_tw/api/projects/${projectId}/tasks/${taskId}`);
      setDetail((prev) => {
        if (!prev) return prev;
        const tasks = prev.tasks.filter((t) => t.id !== taskId);
        const doneTasks = tasks.filter((t) => t.status === 'done').length;
        return { ...prev, tasks, doneTasks, openTasks: tasks.length - doneTasks };
      });
      onChanged?.();
    } catch (e: any) {
      setErr(e?.message || '删除任务失败');
    }
  };

  const resetKvForm = (close = false) => {
    setKvKey('');
    setKvValue('');
    setKvNote('');
    setKvSensitive(false);
    setKvEditingKey('');
    setKvErr('');
    if (close) setKvFormOpen(false);
  };

  const openNewKvForm = () => {
    resetKvForm(false);
    setKvFormOpen(true);
    requestAnimationFrame(() => kvKeyInputRef.current?.focus());
  };

  const editKvEntry = (entry: ProjectKvEntry) => {
    setKvKey(entry.key);
    setKvCategory(entry.category || '通用');
    setKvValue(entry.value);
    setKvNote(entry.note || '');
    setKvSensitive(entry.sensitive);
    setKvEditingKey(entry.key);
    setKvErr('');
    setKvFormOpen(true);
    requestAnimationFrame(() => kvKeyInputRef.current?.focus());
  };

  const saveKvEntry = async (e: Event) => {
    e.preventDefault();
    if (kvBusy) return;
    const key = kvKey.trim();
    const value = kvValue.trim();
    if (!key) return setKvErr('请填写名称 / Key');
    if (!value) return setKvErr('请填写内容 / Value');
    setKvBusy(true);
    setKvErr('');
    try {
      const saved = await api<ProjectKvEntry>('POST', `/_tw/api/projects/${projectId}/kv`, {
        key,
        value,
        category: kvCategory.trim() || '通用',
        note: kvNote.trim(),
        sensitive: kvSensitive,
      });
      setDetail((prev) => {
        if (!prev) return prev;
        const list = prev.kv ?? [];
        const idx = list.findIndex((x) => x.id === saved.id || x.key === saved.key);
        const nextKv = idx >= 0 ? list.map((x, i) => (i === idx ? saved : x)) : [saved, ...list];
        return { ...prev, kv: nextKv };
      });
      resetKvForm(true);
      await load(true);
      onChanged?.();
    } catch (e: any) {
      setKvErr(e?.message || '保存信息条目失败');
    } finally {
      setKvBusy(false);
    }
  };

  const deleteKvEntry = async (entryId: number) => {
    setKvErr('');
    try {
      await api<{ ok: true }>('DELETE', `/_tw/api/projects/${projectId}/kv/${entryId}`);
      setDetail((prev) => (prev ? { ...prev, kv: (prev.kv ?? []).filter((x) => x.id !== entryId) } : prev));
      setRevealedKvIds((prev) => prev.filter((id) => id !== entryId));
      onChanged?.();
    } catch (e: any) {
      setKvErr(e?.message || '删除信息条目失败');
    }
  };

  const toggleRevealKv = (entryId: number) => {
    setRevealedKvIds((prev) => (prev.includes(entryId) ? prev.filter((id) => id !== entryId) : [...prev, entryId]));
  };

  const saveSettings = async (e: Event) => {
    e.preventDefault();
    if (!detail || cfgSaving) return;
    if (!cfgName.trim()) return setCfgErr('项目名称不能为空');
    const roundsNum = cfgMaxRounds.trim() === '' ? 30 : Number(cfgMaxRounds.trim());
    if (!Number.isFinite(roundsNum) || roundsNum < 0 || roundsNum > 999) return setCfgErr('连续互发的条数请填写 0 到 999 之间的整数');
    setCfgSaving(true);
    setCfgErr('');
    try {
      const updated = await api<ProjectDetail>('PATCH', `/_tw/api/projects/${projectId}`, {
        name: cfgName.trim(),
        goal: cfgGoal.trim(),
        baseBranch: cfgBaseBranch.trim(),
        maxRounds: Math.floor(roundsNum),
        devLimit: Number(cfgDevLimit),
      });
      const lead = updated.members.find((m) => m.lead);
      if (lead && updated.goal !== detail.goal) {
        setTell((t) => [...new Set([...t, lead.id])]);
        setTellMsg(null);
      }
      setDetail(updated);
      syncSettingsFromDetail(updated, true);
      setCfgSaved(true);
      setTimeout(() => setCfgSaved(false), 1800);
      onChanged?.();
    } catch (e: any) {
      setCfgErr(e?.message || '保存项目设置失败');
    } finally {
      setCfgSaving(false);
    }
  };

  const saveMember = async (
    memberId: number,
    patch: MemberPatch,
  ) => {
    const updated = await api<ProjectDetail>('PATCH', `/_tw/api/projects/${projectId}/members/${memberId}`, patch);
    const was = detail?.members.find((m) => m.id === memberId);
    const is = updated.members.find((m) => m.id === memberId);
    const told = (m: ProjectMemberInfo) => JSON.stringify([m.roleKeys, m.roleTitle, m.duty, m.canStaff, m.canBroadcast]);
    if (was && is && (told(was) !== told(is) || was.lead !== is.lead)) {
      // a new lead concerns everybody: it is whom they report to
      setTell((t) => [...new Set([...t, ...(was.lead !== is.lead ? updated.members.map((m) => m.id) : [memberId])])]);
      setTellMsg(null);
    }
    setDetail(updated);
    onChanged?.();
  };

  const tellDocs = async () => {
    const tell = picks.filter((id) => detail?.members.some((m) => m.id === id));
    if (telling || !tell.length) return;
    setTelling(true);
    setTellMsg(null);
    try {
      const res = await api<{ sent: number; same: number; detail: ProjectDetail }>('POST', `/_tw/api/projects/${projectId}/broadcast`, { mode: 'docs', text: tellNote.trim(), memberIds: tell });
      setDetail(res.detail);
const missed = tell.length - res.sent - res.same;
      setTellMsg({
        ok: true,
        text: [res.sent ? `已发给 ${res.sent} 人，在忙的会空闲后收到` : '', res.same ? `${res.same} 人没有变化，没有发` : '', missed > 0 ? `${missed} 人关闭了接收消息或没有会话` : ''].filter(Boolean).join('；'),
      });
      setTell([]);
      setTellNote('');
      onChanged?.();
    } catch (e: any) {
      setTellMsg({ ok: false, text: e?.message || '通知失败' });
    } finally {
      setTelling(false);
    }
  };

  const replaceMember = async (memberId: number, sessionId: number) => {
    setDetail(await api<ProjectDetail>('POST', `/_tw/api/projects/${projectId}/members/${memberId}/replace`, { sessionId }));
    onChanged?.();
  };

  const recall = async (sessionId: number) => {
    try {
      setDetail(await api<ProjectDetail>('POST', `/_tw/api/projects/${projectId}/recall`, { sessionId }));
      onChanged?.();
    } catch (e: any) {
      setErr(e.message);
    }
  };

  const deleteLeft = async (sessionId: number) => {
    try {
      await api('DELETE', `/_tw/api/sessions/${sessionId}`);
      onChanged?.();
    } catch (e: any) {
      setErr(e.message);
    }
  };

  const confirmRemoveMember = async () => {
    if (!removeTarget || removing) return;
    setRemoving(true);
    try {
      const q = removeSessionToo ? '?deleteSession=1' : '';
      const { keptWorktrees, notDeleted, ...updated } = await api<ProjectDetail & { keptWorktrees?: string[]; notDeleted?: string[] }>('DELETE', `/_tw/api/projects/${projectId}/members/${removeTarget.id}${q}`);
      setDetail(updated);
      tellKept(keptWorktrees, notDeleted);
      setRemoveTarget(null);
      setRemoveSessionToo(false);
      onChanged?.();
    } catch (e: any) {
      setErr(e?.message || '移除成员失败');
    } finally {
      setRemoving(false);
    }
  };

  const confirmDeleteProject = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      const q = deleteSessions ? '?deleteSessions=1' : '';
      const { keptWorktrees, notDeleted } = await api<{ ok: true; keptWorktrees?: string[]; notDeleted?: string[] }>('DELETE', `/_tw/api/projects/${projectId}${q}`);
      setDeleteOpen(false);
      tellKept(keptWorktrees, notDeleted);
      onChanged?.();
      onDeleted();
    } catch (e: any) {
      setErr(e?.message || '删除项目失败');
      setDeleting(false);
    }
  };

  if (!detail && (loading || !err)) {
    return (
      <div class="proj-view" ref={root}>
        <header class="team-head">
          {narrow && (
            <button type="button" class="icon-btn" onClick={onBack} aria-label="返回">
              <Icon.back />
            </button>
          )}
          <div class="team-name">
            <h2>{summary?.name ?? '项目'}</h2>
          </div>
        </header>
        <div class={`deck${wide ? ' wide' : ''}`} aria-busy="true">{summary ? <Coming p={summary} /> : <p class="board-none">正在打开…</p>}</div>
      </div>
    );
  }

  if (!detail) {
    return (
      <div class="proj-view">
        <header class="proj-head">
          {narrow && (
            <button type="button" class="icon-btn" onClick={onBack} aria-label="返回">
              <Icon.back />
            </button>
          )}
          <div class="proj-head-main">
            <h2 class="proj-title-text">无法打开项目</h2>
          </div>
          <div class="proj-head-ops">
            <button type="button" class="small-btn" onClick={() => load(false)}>
              重试
            </button>
          </div>
        </header>
        <div class="proj-empty-state">
          <p class="error">{err || '项目不存在或已被删除'}</p>
        </div>
      </div>
    );
  }

  const isPaused = detail.status === 'paused' || detail.budgetPaused;
  const statusText = detail.budgetPaused ? '等你确认' : detail.status === 'paused' ? '已暂停' : detail.status === 'archived' ? '已归档' : '协作中';

  const stateOf = (m: ProjectMemberInfo) => {
    const live = m.sessionId !== null ? sessionMap.get(m.sessionId) : undefined;
    return { status: live?.status ?? m.status, at: live?.activityAt ?? m.activityAt };
  };

  const states = detail.members.map((m) => stateOf(m).status);
  const nOf = (st: Status) => states.filter((x) => x === st).length;
  const crewLine = [`${detail.members.length} 人`, nOf('waiting') && `${nOf('waiting')} 人在等你`, nOf('busy') && `${nOf('busy')} 人在忙`, nOf('idle') && `${nOf('idle')} 人空闲`].filter(Boolean).join('，');

  const kvList = detail.kv ?? [];
  const kvCategories = Array.from(new Set([...KV_CATEGORIES, ...kvList.map((e) => e.category || '通用')]));
  const kvQuery = kvSearch.trim().toLowerCase();
  const filteredKv = kvList.filter((entry) => {
    if (!kvQuery) return true;
    return `${entry.key} ${entry.category} ${entry.note} ${entry.sensitive ? '' : entry.value}`.toLowerCase().includes(kvQuery);
  });

  const lastReport = detail.timeline.reduce<ProjectTimelineEntry | null>((a, e) => (e.kind === 'report' && (!a || e.at > a.at) ? e : a), null);
  const keeper = detail.members.find((m) => m.sessionId !== null && m.roleKeys.includes('info'));
  const tell = picks.filter((id) => detail.members.some((m) => m.id === id));
  const tellAll = tell.length === detail.members.length;
  const inTeam = new Set(detail.members.map((m) => m.sessionId));
  const swappable = sessions
    .filter((s) => s.agent !== 'bash' && !inTeam.has(s.id))
    .sort((a, b) => Number(b.hostId === detail.hostId) - Number(a.hostId === detail.hostId) || b.activityAt - a.activityAt);


  const taskForm = (
            <form class="proj-task-create" onSubmit={createTask}>
              <div class="proj-task-create-row">
                <input
                  class="proj-task-title-in"
                  value={newTaskTitle}
                  onInput={(e) => setNewTaskTitle((e.target as HTMLInputElement).value)}
                  placeholder="加一项任务"
                  maxLength={140}
                  autoFocus
                  required
                />
                <button
                  type="button"
                  class={`proj-icon-act${showTaskMore ? ' on' : ''}`}
                  onClick={() => setShowTaskMore((v) => !v)}
                  title="指派成员、优先级与分支"
                  aria-label="展开任务选项"
                  aria-expanded={showTaskMore}
                >
                  <Svg.sliders />
                </button>
                <button type="submit" class="primary small-btn" disabled={taskBusy || !newTaskTitle.trim()}>
                  {taskBusy ? '添加中…' : '创建'}
                </button>
              </div>
              {showTaskMore && (
                <div class="proj-task-create-more">
                  <div class="proj-task-create-opts">
                    <select aria-label="优先级" value={newTaskPrio} onChange={(e) => setNewTaskPrio((e.target as HTMLSelectElement).value as ProjectTaskPriority)}>
                      <option value="high">高优先级</option>
                      <option value="medium">中优先级</option>
                      <option value="low">低优先级</option>
                    </select>
                    <select aria-label="执行人" value={newTaskAssignee} onChange={(e) => setNewTaskAssignee((e.target as HTMLSelectElement).value)}>
                      <option value="">执行人：未指派</option>
                      {detail.members.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.roleTitle}
                        </option>
                      ))}
                    </select>
                    <input
                      class="mono"
                      value={newTaskBranch}
                      onInput={(e) => setNewTaskBranch((e.target as HTMLInputElement).value)}
                      placeholder="关联分支（可选）"
                      autocapitalize="off"
                      spellcheck={false}
                    />
                  </div>
                  <textarea
                    rows={2}
                    value={newTaskDesc}
                    onInput={(e) => setNewTaskDesc((e.target as HTMLTextAreaElement).value)}
                    placeholder="补充验收标准或依赖说明（可选）"
                  />
                </div>
              )}
              {taskErr && <p class="error small">{taskErr}</p>}
            </form>
  );
  const tellCard = detail.members.length > 0 && (
              <div class={`proj-settings-card${tell.length ? ' proj-tell-on' : ''}`}>
                <h3 class="proj-card-h">把最新安排通知成员</h3>
                <p class="dim small">改完目标、职责或权限后，把保存好的最新内容发给要知道的人。每人只收到和自己有关、有变化的几条；没有变化的人不会被打扰。</p>
                <div class="proj-everyone" role="group" aria-label="通知哪些成员">
                  <button type="button" class={`chip${tellAll ? ' on' : ''}`} aria-pressed={tellAll} onClick={() => setTell(tellAll ? [] : detail.members.map((m) => m.id))}>
                    全体
                  </button>
                  {detail.members.map((m) => (
                    <button
                      type="button"
                      key={m.id}
                      class={`chip${tell.includes(m.id) ? ' on' : ''}`}
                      aria-pressed={tell.includes(m.id)}
                      onClick={() => setTell((t) => (t.includes(m.id) ? t.filter((id) => id !== m.id) : [...t, m.id]))}
                    >
                      {m.roleTitle}
                    </button>
                  ))}
                </div>
                {tell.length > 0 && <input value={tellNote} onInput={(e) => setTellNote((e.target as HTMLInputElement).value)} maxLength={500} placeholder="补充说明（可选），例如：改了什么" />}
                {tellMsg && <p class={`small ${tellMsg.ok ? 'dim' : 'error'}`}>{tellMsg.text}</p>}
                <div class="row-actions">
                  {tell.length > 0 && (
                    <button type="button" onClick={() => setTell([])}>
                      不通知
                    </button>
                  )}
                  <button type="button" class="primary" disabled={!tell.length || telling} onClick={tellDocs}>
                    {telling ? '发送中…' : tell.length ? `通知 ${tellAll && tell.length > 1 ? '全体 ' : ''}${tell.length} 人` : '通知'}
                  </button>
                </div>
              </div>
  );

  return (
    <div class="proj-view" ref={root}>
      <header class="team-head">
        {(narrow || tab !== 'over') && (
          <button type="button" class="icon-btn" onClick={() => (tab === 'over' ? onBack() : setTab('over'))} aria-label="返回">
            <Icon.back />
          </button>
        )}
        <div class="team-name">
          <h2 title={`${detail.hostName}：${detail.cwd}`}>{tab === 'collab' ? '消息记录' : tab === 'settings' ? '项目设置' : detail.name}</h2>
          {isPaused && <span class="team-paused">{statusText}</span>}
        </div>
        {!narrow && (
          <button
            type="button"
            class={`small-btn team-pause${isPaused ? ' primary' : ''}`}
            disabled={statusBusy}
            onClick={togglePause}
            title={isPaused ? '恢复成员间协作与定时任务' : '暂停成员间自动消息派发与定时任务'}
          >
            {isPaused ? <Svg.play /> : <Svg.pause />}
            <span>{statusBusy ? '处理中' : isPaused ? '恢复' : '暂停'}</span>
          </button>
        )}
        <button type="button" class={`icon-btn${tab === 'collab' ? ' on' : ''}`} onClick={() => setTab(tab === 'collab' ? 'over' : 'collab')} aria-pressed={tab === 'collab'} aria-label="消息记录" title="消息记录：汇报、你发的消息、队友之间的沟通">
          <Icon.chat />
        </button>
        <button type="button" class={`icon-btn team-gear${tab === 'settings' ? ' on' : ''}`} onClick={() => setTab(tab === 'settings' ? 'over' : 'settings')} aria-pressed={tab === 'settings'} aria-label="项目设置" title="项目设置">
          <Icon.gear />
        </button>
      </header>

      {err && (
        <div class="proj-err-bar" role="alert">
          <span>{err}</span>
          <button type="button" class="proj-icon-act" onClick={() => setErr('')} aria-label="关闭错误提示">
            <Svg.close />
          </button>
        </div>
      )}

      {isPaused && (
        <div class={`proj-banner ${detail.budgetPaused ? 'warn' : 'paused'}`}>
          <div class="proj-banner-text">
            {detail.budgetPaused ? (
              <>
                <b>成员连续互发消息到上限了（{detail.roundsUsed}/{detail.maxRounds} 条）</b>：之后的消息先等着。看过进展后点恢复，或直接跟成员说一句。
              </>
            ) : (
              <>
                <b>项目协作已暂停</b>：已停止成员间自动派发与定时任务，你仍可以跟每个成员对话。
              </>
            )}
          </div>
          <button type="button" class="primary small-btn" disabled={statusBusy} onClick={togglePause}>
            恢复协作
          </button>
        </div>
      )}

      {tab === 'over' && <PinchZoom of={projectId} inside />}
      {tab === 'over' && (
        <div class={`deck${wide ? ' wide' : ''}`}>
          <ProjectBoard
            detail={detail}
            wide={wide}
            asking={asked.includes('board')}
            onAsk={(lead) => ask('board', lead)}
            onArrange={async (change) => setDetail(await api<ProjectDetail>('PUT', `/_tw/api/projects/${projectId}/board`, change))}
            taskForm={taskForm}
            onUpdate={updateTask}
            onDelete={deleteTask}
          />
          <BoardCard
            project={projectId}
            name="成员看板"
            show={toMember}
            note={crewLine}
            ops={
              <button type="button" class="icon-btn" onClick={() => setAddMemberOpen(true)} aria-label="添加成员" title="添加成员">
                <Icon.plus />
              </button>
            }
          >
            <div class="crew-list">
                {detail.members.length === 0 ? (
                  <p class="dim small">还没有成员。</p>
                ) : (
                  leadFirst(detail).map((m) => {
                    const live = m.sessionId !== null ? sessionMap.get(m.sessionId) : undefined;
                    return (
                      <MemberEditRow
                        key={m.id}
                        member={m}
                        detail={detail}
                        at={stateOf(m).at}
                        roles={roles}
                        liveStatus={live?.status ?? m.status}
                        onOpenSession={onOpenSession}
                        sessions={swappable}
                        onReplace={replaceMember}
                        openNow={toMember !== null && toMember.sessionId === m.sessionId}
                        onOpened={onAtMember}
                        onSave={saveMember}
                        onRemove={(target) => {
                          setRemoveTarget(target);
                          setRemoveSessionToo(false);
                        }}
                      />
                    );
                  })
                )}
            </div>
            <LeftTeam project={projectId} list={leftTeam(detail, sessions)} onOpen={onOpenSession} onBack={recall} onDelete={deleteLeft} />
            <Quota detail={detail} sessions={sessions} />
          </BoardCard>
          <BoardCard
            project={projectId}
            name="信息看板"
            note={kvList.length ? `${kvList.length} 条` : ''}
            ops={
              <>
                {keeper && (
                  <button type="button" class="link small" disabled={asked.includes('info')} title={`让「${keeper.roleTitle}」补全、归类并清理过期的信息`} onClick={() => ask('info', keeper)}>
                    {asked.includes('info') ? '已通知' : '让它整理'}
                  </button>
                )}
                <button type="button" class="icon-btn" onClick={openNewKvForm} aria-label="新增信息" title="新增信息">
                  <Icon.plus />
                </button>
              </>
            }
          >
            {kvList.length > 8 && <input type="search" class="proj-kv-search" value={kvSearch} onInput={(e) => setKvSearch((e.target as HTMLInputElement).value)} placeholder="搜索" />}
            {kvFormOpen && (
              <form class="proj-kv-form" onSubmit={saveKvEntry}>
                <div class="proj-group-bar">
                  <span class="proj-group-title">{kvEditingKey ? `编辑：${kvEditingKey}` : '新增信息'}</span>
                  <span class="dim small">成员都能查到，不会提交到 Git</span>
                </div>
                <div class="row2">
                  <label>
                    名称
                    <input
                      ref={kvKeyInputRef}
                      class="mono"
                      value={kvKey}
                      onInput={(e) => setKvKey((e.target as HTMLInputElement).value)}
                      placeholder="例如：测试板地址"
                      maxLength={100}
                      required
                    />
                  </label>
                  <label>
                    分类
                    <select value={kvCategory} onChange={(e) => setKvCategory((e.target as HTMLSelectElement).value)}>
                      {kvCategories.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <label>
                  内容
                  <textarea
                    rows={2}
                    class="mono"
                    value={kvValue}
                    onInput={(e) => setKvValue((e.target as HTMLTextAreaElement).value)}
                    placeholder="输入 IP、端口、Token、账号密码、路径或约定"
                    required
                  />
                </label>
                <div class="proj-kv-form-foot">
                  <input
                    class="proj-kv-note-in"
                    value={kvNote}
                    onInput={(e) => setKvNote((e.target as HTMLInputElement).value)}
                    placeholder="备注（可选）"
                    maxLength={200}
                  />
                  <label class="proj-check">
                    <input type="checkbox" checked={kvSensitive} onChange={(e) => setKvSensitive((e.target as HTMLInputElement).checked)} />
                    <span>敏感信息</span>
                  </label>
                  {kvEditingKey && (
                    <button
                      type="button"
                      class="link small danger-link"
                      onClick={() => {
                        const it = kvList.find((x) => x.key === kvEditingKey);
                        if (it && confirm(`删除「${it.key}」？`)) void deleteKvEntry(it.id).then(() => resetKvForm(true));
                      }}
                    >
                      删除
                    </button>
                  )}
                  <button type="button" class="small-btn" onClick={() => resetKvForm(true)}>
                    取消
                  </button>
                  <button type="submit" class="primary small-btn" disabled={kvBusy || !kvKey.trim() || !kvValue.trim()}>
                    {kvBusy ? '保存中…' : kvEditingKey ? '更新' : '保存'}
                  </button>
                </div>
                {kvErr && <p class="error small">{kvErr}</p>}
              </form>
            )}
            {!filteredKv.length && <p class="board-none">{kvList.length ? '没有匹配的信息。' : '还没有记录。地址、账号、路径、约定会放在这里。'}</p>}
            <div class="kv-list">
                {[...filteredKv].sort((a, b) => (a.category || '通用').localeCompare(b.category || '通用', 'zh')).map((entry, i, all) => {
                  const cat = entry.category || '通用';
                  const head = (i === 0 || (all[i - 1].category || '通用') !== cat);
                  const revealed = !entry.sensitive || revealedKvIds.includes(entry.id);
                  return (
                    <Fragment key={entry.id}>
                    {head && <h3 class="kv-cat">{cat}</h3>}
                    <div class={`kv-row${entry.sensitive ? ' sensitive' : ''}`} title={entry.updatedBy ? `${entry.updatedBy.replace(/\(.+\)$/, '')} 更新于 ${relTime(entry.updatedAt)}` : undefined}>
                      <span class="kv-key">
                        {entry.key}
                        {entry.sensitive && <Svg.lock />}
                      </span>
                      <span class="kv-what">
                        <span class={`kv-val mono${revealed ? '' : ' masked'}`}>{revealed ? entry.value : '••••••••'}</span>
                        {entry.note && <span class="kv-note">{entry.note}</span>}
                      </span>
                      <span class="kv-ops">
                        {entry.unread && <span class="dim small">读取中…</span>}
                        {entry.sensitive && !entry.unread && (
                          <button type="button" class="proj-icon-act" onClick={() => toggleRevealKv(entry.id)} title={revealed ? '隐藏内容' : '显示内容'} aria-label={revealed ? '隐藏内容' : '显示内容'}>
                            {revealed ? <Svg.eyeOff /> : <Svg.eye />}
                          </button>
                        )}
                        {!entry.unread && <CopyBtn text={entry.value} title="复制内容" />}
                        {!entry.unread && (
                          <button type="button" class="proj-icon-act" onClick={() => editKvEntry(entry)} title="编辑" aria-label="编辑条目">
                            <Svg.edit />
                          </button>
                        )}
                      </span>
                    </div>
                    </Fragment>
                  );
                })}
            </div>
          </BoardCard>
          <AlarmBoard key={`alarms${projectId}`} detail={detail} to={toAlarms} onAt={onAtAlarms} />
          <DocBoard
            key={projectId}
            detail={detail}
            back={innerBack}
            ops={
              (keeper ?? lead) && (
                <button type="button" class="link small" disabled={asked.includes('docs')} title={`让「${(keeper ?? lead)!.roleTitle}」挑出值得看的文档，写清标题和用途`} onClick={() => ask('docs', (keeper ?? lead)!)}>
                  {asked.includes('docs') ? '已通知' : '让它整理'}
                </button>
              )
            }
          />
          {tell.length > 0 && tellCard}
        </div>
      )}

      {tab === 'collab' && (
        <div class="proj-collab">
          <div class="proj-timeline" ref={tlWrapRef}>
            <div class="proj-timeline-inner">
              {timeline.length === 0 ? (
                <div class="proj-empty-state dim">
                  还没有消息。你发的、负责人的汇报、队友之间的沟通都会记在这里。
                </div>
              ) : (
                timeline.map((entry) => <Talk key={entry.key} entry={entry} detail={detail} onOpenSession={onOpenSession} />)
              )}
              <div ref={tlEndRef} />
            </div>
          </div>

        </div>
      )}

      {tab !== 'settings' && (
        <form class={`say${meeting ? ' meeting' : ''}`} ref={sayForm} onSubmit={sendBroadcast}>
          {!meeting && (sentTo || (tab === 'over' && lastReport)) && (
            <button type="button" class={`say-last${sentTo ? ' sent' : ''}`} onClick={() => (sentTo?.sessionId ? onOpenSession(sentTo.sessionId) : setTab('collab'))}>
              {sentTo ? (
                <span>{sentTo.text}</span>
              ) : (
                <>
                  <span>最近汇报：{lastReport!.title || lastReport!.text.split('\n')[0]}</span>
                  <time>{ago(lastReport!.at)}</time>
                </>
              )}
            </button>
          )}
          {meeting && (
            <div class="say-who" role="group" aria-label="谁来开会">
              <span>谁来开会</span>
              {members
                .filter((m) => m.sessionId !== null)
                .map((m) => (
                  <button type="button" key={m.id} class={`chip${picked.includes(m.id) ? ' on' : ''}`} aria-pressed={picked.includes(m.id)} onClick={() => setPicked((p) => (p.includes(m.id) ? p.filter((x) => x !== m.id) : [...p, m.id]))}>
                    {m.roleTitle}
                  </button>
                ))}
            </div>
          )}
          <UploadChips up={up} />
          <div class="say-box">
            <button type="button" class={`say-mode${meeting ? ' on' : ''}`} aria-pressed={meeting} title={meeting ? '不开会，只跟负责人说' : '会议模式：自己选几个成员一起讨论'} onClick={() => (setMeeting(!meeting), setPicked(lead ? [lead.id] : []))}>
              <Svg.meeting />
              <span>会议</span>
            </button>
            <button type="button" class="icon-btn say-clip" aria-label="添加图片或文件" title="添加图片或文件，也可以直接粘贴截图、拖进来" onMouseDown={(e) => e.preventDefault()} onClick={() => fileInput.current?.click()}>
              <Icon.clip />
            </button>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const el = e.target as HTMLInputElement;
                if (el.files?.length) up.add(el.files);
                el.value = '';
              }}
            />
            <textarea
              rows={1}
              value={composeText}
              ref={(el) => {
                if (!el) return;
                el.style.height = 'auto';
                el.style.height = `${Math.min(el.scrollHeight, 150)}px`;
              }}
              onInput={(e) => setComposeText((e.target as HTMLTextAreaElement).value)}
              onPaste={(e) => {
                const files = pastedFiles(e.clipboardData);
                if (!files.length) return;
                e.preventDefault();
                up.add(files);
              }}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void sendBroadcast();
                }
              }}
              placeholder={meeting ? '要讨论什么' : lead ? `跟「${lead.roleTitle}」说` : '还没有负责人'}
            />
            <button type="submit" class="primary" disabled={sending || !ready} title={up.busy ? '等附件传完' : up.failed ? '有附件没传上去：重试或移除' : meeting && recipients.length < 2 ? '至少选两个人' : 'Ctrl 或 ⌘ + Enter'}>
              {sending ? '发送中' : meeting ? `开会（${recipients.length} 人）` : '发送'}
            </button>
          </div>
          {!meeting && lead?.agent === 'claude' && stateOf(lead).status === 'busy' && (composeText.trim() || up.list.length > 0) && (
            <label class="proj-check">
              <input type="checkbox" checked={urgent} onChange={(e) => setUrgent((e.target as HTMLInputElement).checked)} />
              <span>它正在忙，不等它忙完，现在就告诉它</span>
            </label>
          )}
          {sendErr && <p class="error small">{sendErr}</p>}
        </form>
      )}

      {tab === 'settings' && (
        <div class="proj-body-scroll">
          <div class="proj-content-wrap proj-settings">
            <form class="proj-settings-card" onSubmit={saveSettings}>
              <h3 class="proj-card-h">项目</h3>
              <div class="form">
                <label>
                  项目名称
                  <input value={cfgName} onInput={(e) => setCfgName((e.target as HTMLInputElement).value)} maxLength={80} required />
                </label>
                <label>
                  项目目标与验收标准
                  <textarea rows={3} value={cfgGoal} onInput={(e) => setCfgGoal((e.target as HTMLTextAreaElement).value)} />
                </label>
                <div class="row2">
                  <label>
                    基础分支
                    <input
                      class="mono"
                      value={cfgBaseBranch}
                      onInput={(e) => setCfgBaseBranch((e.target as HTMLInputElement).value)}
                      placeholder="默认当前分支"
                      autocapitalize="off"
                      spellcheck={false}
                    />
                  </label>
                  <label>
                    工作目录
                    <input class="mono" value={`${detail.hostName} · ${detail.cwd}`} readOnly disabled />
                  </label>
                </div>
                <div class="row2">
                  <label>
                    成员连续互发几条后停下等你（0 为不限）
                    <input
                      type="number"
                      min={0}
                      max={999}
                      value={cfgMaxRounds}
                      onInput={(e) => setCfgMaxRounds((e.target as HTMLInputElement).value)}
                    />
                    <LimitNote value={cfgMaxRounds} />
                  </label>
                  <label>
                    成员自己最多加几个人
                    <select value={cfgDevLimit} onChange={(e) => setCfgDevLimit((e.target as HTMLSelectElement).value)}>
                      {devLimitOptions(cfgDevLimit).map((n) => (
                        <option key={n} value={n}>
                          {`${n} 人`}
                        </option>
                      ))}
                    </select>
                    <span class="dim small">全队合计，裁掉就空出名额；只管有「增减人员」权限的成员，你自己加人不算</span>
                  </label>
                </div>
                {cfgErr && <p class="error small">{cfgErr}</p>}
                <div class="row-actions">
                  <button type="submit" class="primary" disabled={cfgSaving}>
                    {cfgSaving ? '保存中…' : cfgSaved ? '已保存' : '保存更改'}
                  </button>
                </div>
              </div>
            </form>

            {tellCard}

            {narrow && (
              <div class="proj-settings-card">
                <div class="proj-danger-row">
                  <div>
                    <h3 class="proj-card-h">{isPaused ? '协作已暂停' : '暂停协作'}</h3>
                    <p class="dim small">成员之间不再自动发消息，定时任务也停下；你仍可以跟每个成员对话。</p>
                  </div>
                  <button type="button" class="small-btn" disabled={statusBusy} onClick={togglePause}>
                    {isPaused ? '恢复' : '暂停'}
                  </button>
                </div>
              </div>
            )}

            <div class="proj-settings-card danger-zone">
              <div class="proj-danger-row">
                <div>
                  <h3 class="proj-card-h">删除项目</h3>
                  <p class="dim small" style="margin:4px 0 0">
                    清除项目看板、信息看板与协作记录，可选择保留或一并删除成员会话。
                  </p>
                </div>
                <button type="button" class="danger small-btn" onClick={() => setDeleteOpen(true)}>
                  删除项目
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Add Member Modal */}
      {addMemberOpen && (
        <AddMemberModal
          projectId={projectId}
          existingMembers={detail.members}
          sessions={sessions}
          projectHostId={detail.hostId}
          projectDir={detail.cwd}
          roles={roles}
          onClose={() => setAddMemberOpen(false)}
          onAdded={(next) => {
            setDetail(next);
            setAddMemberOpen(false);
            onChanged?.();
          }}
        />
      )}

      {/* Remove Member Confirm Modal */}
      {removeTarget && (
        <Modal title="移除团队成员" onClose={() => !removing && setRemoveTarget(null)}>
          <div class="form">
            <p>
              确定将 <b>{removeTarget.roleTitle}</b> 从项目「{detail.name}」中移除吗？
            </p>
            {removeTarget.sessionId !== null && (
              <label class="proj-check">
                <input
                  type="checkbox"
                  checked={removeSessionToo}
                  onChange={(e) => setRemoveSessionToo((e.target as HTMLInputElement).checked)}
                />
                <span>同时删除该成员对应的 tmux 会话（{removeTarget.sessionName || `#${removeTarget.sessionId}`}）</span>
              </label>
            )}
            {removeSessionToo && <WorktreeNote members={[removeTarget]} />}
            <div class="proj-modal-foot">
              <button type="button" onClick={() => setRemoveTarget(null)} disabled={removing}>
                取消
              </button>
              <button type="button" class="danger" disabled={removing} onClick={confirmRemoveMember}>
                {removing ? '移除中…' : '确认移除'}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* Delete Project Confirm Modal */}
      {deleteOpen && (
        <Modal title="删除团队项目" onClose={() => !deleting && setDeleteOpen(false)}>
          <div class="form">
            <p>
              确定删除团队项目「<b>{detail.name}</b>」吗？项目的看板、信息看板与会议时间线将被清除。
            </p>
            <label class="proj-check">
              <input
                type="checkbox"
                checked={deleteSessions}
                onChange={(e) => setDeleteSessions((e.target as HTMLInputElement).checked)}
              />
              <span>同时删除项目关联的 {detail.members.filter((m) => m.sessionId !== null).length} 个成员会话</span>
            </label>
            {deleteSessions ? (
              <WorktreeNote members={detail.members} />
            ) : (
              <p class="dim small">不打开的话，成员会话会保留在你的普通会话列表中，仅解除项目归属。</p>
            )}
            <div class="proj-modal-foot">
              <button type="button" onClick={() => setDeleteOpen(false)} disabled={deleting}>
                取消
              </button>
              <button type="button" class="danger" disabled={deleting} onClick={confirmDeleteProject}>
                {deleting ? '删除中…' : '确认删除'}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ---------------- Worktrees of members about to be deleted ----------------

function tellKept(dirs?: string[], notDeleted?: string[]) {
  if (notDeleted?.length) alert(`这些会话还没删掉：\n\n${notDeleted.join('\n')}`);
  if (dirs?.length) alert(`下面的工作目录里有没提交的改动（或没能确认），已保留，没有删除：\n\n${dirs.join('\n')}`);
}

/** Says, before deleting, which members' own worktrees still hold uncommitted work. */
function WorktreeNote({ members }: { members: ProjectMemberInfo[] }) {
  const own = members.filter((m) => m.sessionId !== null && m.worktreeBranch);
  const [dirty, setDirty] = useState<string[]>([]);
  const key = own.map((m) => m.sessionId).join(',');
  useEffect(() => {
    let off = false;
    setDirty([]);
    void Promise.all(
      own.map((m) =>
        api<{ isWorktree: boolean; dirty?: boolean }>('GET', `/_tw/api/sessions/${m.sessionId}/worktree`)
          .then((w) => (w.dirty ? `${m.roleTitle}（${m.worktreeBranch}）` : ''))
          .catch(() => ''),
      ),
    ).then((all) => !off && setDirty(all.filter(Boolean)));
    return () => {
      off = true;
    };
  }, [key]);
  if (!own.length) return null;
  return (
    <>
      {dirty.length > 0 && <p class="error small">有没提交的改动：{dirty.join('、')}。这些工作目录会保留。</p>}
      <p class="dim small">成员的独立工作目录会一起删除，但有没提交改动的会保留；已提交的内容都在各自分支里。</p>
    </>
  );
}
