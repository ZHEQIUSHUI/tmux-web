import { Fragment } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  api,
  type AutoContinueConfig,
  type Me,
  type ProjectDetail,
  type ProjectEvent,
  type ProjectKvEntry,
  type ProjectMemberInfo,
  type ProjectRoleKey,
  type ProjectRolePreset,
  type ProjectTask,
  type ProjectTaskPriority,
  type ProjectTaskStatus,
  type ProjectTemplate,
  type ProjectTimelineEntry,
  type SessionInfo,
  type Status,
} from './api';
import { useHosts } from './dialogs';
import { AGENT_LABEL, STATUS_LABEL, ago, relTime, shortPath } from './lib';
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

const TASK_GROUPS: { status: ProjectTaskStatus; label: string }[] = [
  { status: 'doing', label: '进行中' },
  { status: 'review', label: '待测试' },
  { status: 'blocked', label: '阻塞' },
  { status: 'todo', label: '待办' },
  { status: 'done', label: '已完成' },
];

const PRIORITY_LABEL: Record<ProjectTaskPriority, string> = {
  high: '高',
  medium: '中',
  low: '低',
};

const HEARTBEAT_OPTIONS = [
  { value: 0, label: '关闭' },
  { value: 15, label: '每 15 分钟' },
  { value: 30, label: '每 30 分钟' },
  { value: 60, label: '每 60 分钟' },
];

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
  patrolMin: number;
  canStaff: boolean;
  canBroadcast: boolean;
  subagents: boolean;
}
const defaultPerms = (keys: ProjectRoleKey[]): Perms => ({
  lead: false,
  patrolMin: 0,
  canStaff: keys.includes('pm'), // who runs the project puts the team together
  canBroadcast: keys.includes('pm') || keys.includes('architect'),
  subagents: roleSpawns(keys),
});
const permsOf = (m: Perms): Perms => ({ lead: m.lead, patrolMin: m.patrolMin, canStaff: m.canStaff, canBroadcast: m.canBroadcast, subagents: m.subagents });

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
          <button type="button" class="chip proj-duty-add" aria-expanded={adding} onClick={() => setAdding((v) => !v)}>
            {own.length ? '＋ 添加 / 修改' : '＋ 自己加'}
          </button>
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
      setKnownRoles((await api<{ roles: ProjectRolePreset[] }>('GET', '/_tw/api/projects/presets')).roles);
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
        {check('lead', '主联系人', leadFixed ? '你的消息默认发给它，由它统一汇报。要换人，就在另一个成员那里勾上' : '你的消息默认发给它，由它统一汇报。每个团队只有一个', leadFixed)}
        <label class="proj-perm">
          <select aria-label="定时巡检" value={String(perms.patrolMin)} onChange={(e) => onChange({ patrolMin: Number((e.target as HTMLSelectElement).value) })}>
            {[...HEARTBEAT_OPTIONS, ...(HEARTBEAT_OPTIONS.some((o) => o.value === perms.patrolMin) ? [] : [{ value: perms.patrolMin, label: `每 ${perms.patrolMin} 分钟` }])].map((o) => (
              <option key={o.value} value={String(o.value)}>
                {o.label}
              </option>
            ))}
          </select>
          <span>
            定时巡检
            <small class="dim">有没完成的任务时提醒它去检查。每次都花额度，一个团队开一个人就够</small>
          </span>
        </label>
        {check('canStaff', '增减人员', '你跟它说「加个测试」，或由它自己判断；做完裁掉，只能裁它自己加的，人数有上限')}
        {check('canBroadcast', '全员广播', '每广播一次，每个成员都要处理一遍')}
        {agent && check('subagents', '开子 Agent', perms.subagents || agent !== 'agy' ? subagentNote(agent) : 'AGY 关不掉，只能写进要求里，不能强制')}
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

function buildAutoContinue(enabled: boolean): AutoContinueConfig | undefined {
  if (!enabled) return undefined;
  return { enabled: true, intervalMin: 30, prompt: '继续', maxRetries: 16 };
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
  autoContinue: boolean;
  duty: string;
  expanded: boolean;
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
    autoContinue: false,
    ...defaultPerms([src.roleKey]),
    ...(src.subagents === undefined ? {} : { subagents: src.subagents }),
    duty: src.duty,
    expanded,
  };
}

// ---------------- NewProjectModal ----------------

export function NewProjectModal({
  me,
  onClose,
  onCreated,
}: {
  me: Me;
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

  const [hosts] = useHosts();
  const [hostId, setHostId] = useState<number | null>(null);
  const [dirs, setDirs] = useState<string[]>([]);

  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [cwd, setCwd] = useState('');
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
    api<{ roles: ProjectRolePreset[]; templates: ProjectTemplate[] }>('GET', '/_tw/api/projects/presets').then(
      (res) => {
        if (off) return;
        setKnownRoles(res.roles);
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
      (list) => {
        if (off) return;
        setDirs(list);
        setCwd((prev) => (prev.trim() ? prev : list[0] || '~/workspace'));
      },
      () => {
        if (!off) setCwd((prev) => (prev.trim() ? prev : '~/workspace'));
      },
    );
    return () => {
      off = true;
    };
  }, [hostId]);

  const host = hosts?.find((h) => h.id === hostId);

  const members = useMemo(() => withLead(drafts), [drafts]);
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
    if (tpl) setMembers(tpl.members.map((m) => makeDraft(everyone ? { ...m, agent: everyone } : m)));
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
    const trimmedCwd = cwd.trim();
    if (!trimmedName) return setErr('请填写项目名称');
    if (hostId === null) return setErr('请选择运行主机');
    if (!trimmedCwd) return setErr('请填写工作目录');
    if (members.length === 0) return setErr('请至少添加一名团队成员');
    if (members.some((m) => !m.roleTitle.trim())) return setErr('请给每位成员起个名字');
    const names = members.map((m) => m.roleTitle.trim().toLowerCase());
    if (new Set(names).size < names.length) return setErr('成员名不能重复，队友之间靠名字发消息');
    const roundsNum = maxRounds.trim() === '' ? 30 : Number(maxRounds.trim());
    if (!Number.isFinite(roundsNum) || roundsNum < 0 || roundsNum > 999) return setErr('熔断上限请填写 0 到 999 之间的整数');

    setBusy(true);
    try {
      const res = await api<ProjectDetail>('POST', '/_tw/api/projects', {
        name: trimmedName,
        goal: goal.trim(),
        hostId,
        cwd: trimmedCwd,
        baseBranch: baseBranch.trim() || undefined,
        maxRounds: Math.floor(roundsNum),
        devLimit: Number(devLimit),
        members: members.map((m) => ({
          roleKeys: m.roleKeys,
          roleTitle: m.roleTitle.trim(),
          duty: m.duty.trim(),
          agent: m.agent,
          args: buildMemberArgs(m.agent, m.skipConfirm, m.extraArgs),
          useWorktree: m.useWorktree || undefined,
          worktreeBranch: m.useWorktree && m.worktreeBranch.trim() ? m.worktreeBranch.trim() : undefined,
          autoContinue: buildAutoContinue(m.autoContinue),
          ...permsOf(m),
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
          <div class="row2">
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
            {hosts && hosts.length > 1 ? (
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
            ) : (
              <label>
                基础分支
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
          </div>
          {host && host.ok === false && <p class="error small">当前主机离线：{host.error || '无法连接'}</p>}
          <div class={hosts && hosts.length > 1 ? 'row2' : ''}>
            <label>
              工作目录
              <input
                list="proj-dirs"
                class="mono"
                value={cwd}
                onInput={(e) => setCwd((e.target as HTMLInputElement).value)}
                placeholder="~/workspace/my-project"
                autocapitalize="off"
                spellcheck={false}
                required
              />
              <datalist id="proj-dirs">
                {dirs.map((d) => (
                  <option key={d} value={d} />
                ))}
              </datalist>
            </label>
            {hosts && hosts.length > 1 && (
              <label>
                基础分支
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
          </div>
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
              {members.some((m) => m.useWorktree) && '。开发成员各用独立分支，工作目录要是 Git 仓库'}
            </p>
          )}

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
                  <button
                    type="button"
                    class={`proj-mini-toggle${m.useWorktree ? ' on' : ''}`}
                    onClick={() => updateMember(m.uid, { useWorktree: !m.useWorktree })}
                    title={m.useWorktree ? '已启用独立 Git Worktree 分支' : '点击启用独立 Git Worktree 分支'}
                    aria-pressed={m.useWorktree}
                  >
                    <Svg.branch />
                    <span>分支</span>
                  </button>
                  <button
                    type="button"
                    class={`proj-mini-toggle proj-spawn${m.subagents ? ' on' : ''}`}
                    onClick={() => updateMember(m.uid, { subagents: !m.subagents })}
                    title={`${m.subagents ? '允许' : '不允许'}开子 Agent（点击切换）。${subagentNote(m.agent)}`}
                    aria-pressed={m.subagents}
                  >
                    <span>子 Agent</span>
                  </button>
                  <button
                    type="button"
                    class={`proj-icon-act${m.expanded ? ' on' : ''}`}
                    onClick={() => updateMember(m.uid, { expanded: !m.expanded })}
                    title="职责、权限与启动参数"
                    aria-label="职责、权限与启动参数"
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

                {m.expanded && (
                  <div class="proj-roster-detail">
                    <DutyFields keys={m.roleKeys} duty={m.duty} roles={roles} onChange={(roleKeys, duty) => updateMember(m.uid, { roleKeys, duty })} />
                    <PermFields perms={m} agent={m.agent} leadFixed={m.lead} onChange={(patch) => updateMember(m.uid, patch)} />
                    <div class="proj-draft-toggles">
                      <label class="proj-check" title={`自动附加 ${skipConfirmFlag(m.agent)}`}>
                        <input
                          type="checkbox"
                          checked={m.skipConfirm}
                          onChange={(e) => updateMember(m.uid, { skipConfirm: (e.target as HTMLInputElement).checked })}
                        />
                        <span>跳过确认</span>
                      </label>
                      <label class="proj-check">
                        <input
                          type="checkbox"
                          checked={m.autoContinue}
                          onChange={(e) => updateMember(m.uid, { autoContinue: (e.target as HTMLInputElement).checked })}
                        />
                        <span>API 报错自动继续（30m）</span>
                      </label>
                    </div>
                    {m.useWorktree && (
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
              熔断 {Number(maxRounds) === 0 ? '不限' : `${maxRounds || 30} 轮`}
              {members.some((m) => m.canStaff) && ` · 可自己加 ${devLimit} 人`}
              <Svg.chevron open={showGuards} />
            </span>
          </button>
          {showGuards && (
            <div class="row2 proj-guard-fields">
              <label>
                连续协作熔断上限（0 为不限）
                <input
                  type="number"
                  min={0}
                  max={999}
                  value={maxRounds}
                  onInput={(e) => setMaxRounds((e.target as HTMLInputElement).value)}
                />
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
  roles,
  onClose,
  onAdded,
}: {
  projectId: number;
  existingMembers: ProjectMemberInfo[];
  sessions: SessionInfo[];
  projectHostId: number;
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
  const [useWorktree, setUseWorktree] = useState(true);
  const [worktreeBranch, setWorktreeBranch] = useState('');
  const [autoContinue, setAutoContinue] = useState(false);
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
    setPerms((p) => ({ ...defaultPerms(keys), lead: p.lead, patrolMin: p.patrolMin, canStaff: p.canStaff }));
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
          useWorktree: useWorktree || undefined,
          worktreeBranch: useWorktree && worktreeBranch.trim() ? worktreeBranch.trim() : undefined,
          autoContinue: buildAutoContinue(autoContinue),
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
                <input type="checkbox" checked={useWorktree} onChange={(e) => setUseWorktree((e.target as HTMLInputElement).checked)} />
                <span>独立 Worktree 分支</span>
              </label>
              <label class="proj-check">
                <input type="checkbox" checked={autoContinue} onChange={(e) => setAutoContinue((e.target as HTMLInputElement).checked)} />
                <span>API 报错自动继续</span>
              </label>
            </div>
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

type MemberPatch = Partial<Perms> & { roleKeys?: ProjectRoleKey[]; roleTitle?: string; duty?: string; worktreeBranch?: string };

function MemberEditRow({
  member,
  roles,
  liveStatus,
  sessions,
  onReplace,
  onOpenSession,
  onSave,
  onRemove,
}: {
  member: ProjectMemberInfo;
  roles: ProjectRolePreset[];
  liveStatus: Status;
  onOpenSession: (sessionId: number) => void;
  sessions: SessionInfo[];
  onReplace: (memberId: number, sessionId: number) => Promise<void>;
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
        patrolMin: perms.patrolMin,
        canStaff: perms.canStaff,
        canBroadcast: perms.canBroadcast,
        ...(perms.lead && !member.lead ? { lead: true } : {}),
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
    <div class="proj-member-edit">
      <div class="proj-member-edit-head">
        <span class={`proj-dot ${liveStatus}`} title={STATUS_LABEL[liveStatus]} />
        <span class={`proj-role-dot role-${roleKeys[0]}`} aria-hidden="true" />
        <b>{member.roleTitle}</b>
        <span class="proj-subtle-tag">{AGENT_SHORT[member.agent] ?? member.agent}</span>
        {member.lead && <span class="proj-lead-tag">主联系人</span>}
        {member.hiredBy && <span class="proj-subtle-tag">{member.hiredBy}增加的</span>}
        {member.sessionId !== null ? (
          <button type="button" class="link small" onClick={() => onOpenSession(member.sessionId!)}>
            打开对话
          </button>
        ) : (
          <span class="dim small">未关联会话</span>
        )}
        <span class="dim small" style="margin-left:auto">
          {STATUS_LABEL[liveStatus]}
        </span>
      </div>
      <div class="row2">
        <label>
          成员名
          <input value={roleTitle} onInput={(e) => setRoleTitle((e.target as HTMLInputElement).value)} maxLength={40} />
        </label>
        <label>
          Worktree 分支标注
          <input
            class="mono"
            value={branch}
            onInput={(e) => setBranch((e.target as HTMLInputElement).value)}
            placeholder="未使用 Worktree 可留空"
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
  );
}

// ---------------- boards ----------------

/** How the project stands: the counts are the tasks', the words the lead's. */
function ProjectBoard({ detail, asking, onAsk }: { detail: ProjectDetail; asking: boolean; onAsk: (lead: ProjectMemberInfo) => void }) {
  const b = detail.board;
  const total = detail.tasks.length;
  const n = (st: ProjectTaskStatus) => detail.tasks.filter((t) => t.status === st).length;
  const done = n('done');
  const lead = detail.members.find((m) => m.lead);
  return (
    <section class="proj-settings-card" aria-label="项目看板">
      <div class="proj-group-bar">
        <h3 class="proj-card-h">项目</h3>
        {lead?.sessionId != null && (
          <button type="button" class="small-btn" disabled={asking} title={`让「${lead.roleTitle}」核对任务并更新概况`} onClick={() => onAsk(lead)}>
            {asking ? '已通知更新' : '让它更新'}
          </button>
        )}
      </div>
      {total > 0 && (
        <div class="proj-progress">
          <div class="proj-progress-bar" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
            <i style={`width:${(done / total) * 100}%`} />
          </div>
          <span class="small">
            完成 {done}/{total}
            <span class="dim">
              {' '}
              · 进行中 {n('doing')} · 待验收 {n('review')}
              {n('todo') > 0 && ` · 待办 ${n('todo')}`}
            </span>
            {n('blocked') > 0 && <b class="proj-blocked"> · 阻塞 {n('blocked')}</b>}
          </span>
        </div>
      )}
      {b ? (
        <dl class="proj-board">
          {(
            [
              ['当前阶段', b.stage],
              ['进展', b.now],
              ['下一步', b.next],
              ['风险与阻塞', b.risk],
            ] as const
          ).map(
            ([k, v]) =>
              v && (
                <div key={k} class={k === '风险与阻塞' ? 'risk' : ''}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ),
          )}
        </dl>
      ) : (
        <p class="dim small">还没有概况。{lead ? `由「${lead.roleTitle}」在推进中填写，也可以点右上角让它现在就写。` : ''}</p>
      )}
      {b && (
        <p class="dim small">
          {b.by} 更新于 {ago(b.at)}
        </p>
      )}
    </section>
  );
}

/** Who is on what: the state is that of the sessions, so it needs no upkeep. */
function AgentBoard({ detail, statusOf, activeAt, onOpenSession }: { detail: ProjectDetail; statusOf: (m: ProjectMemberInfo) => Status; activeAt: (m: ProjectMemberInfo) => number; onOpenSession: (sessionId: number) => void }) {
  if (!detail.members.length) return null;
  return (
    <section aria-label="成员看板">
      <h3 class="proj-card-h">成员</h3>
      <div class="proj-agents">
        {detail.members.map((m) => {
          const st = statusOf(m);
          const own = detail.tasks.filter((t) => t.assigneeMemberId === m.id && t.status !== 'done');
          const doing = own.filter((t) => t.status === 'doing');
          const blocked = own.filter((t) => t.status === 'blocked');
          const at = [...doing, ...blocked];
          const rest = own.length - at.length;
          return (
            <button type="button" key={m.id} class="proj-agent" disabled={m.sessionId === null} title="打开对话" onClick={() => m.sessionId !== null && onOpenSession(m.sessionId)}>
              <span class="proj-agent-top">
                <span class={`proj-dot ${st}`} />
                <b>{m.roleTitle}</b>
                {m.lead && <span class="proj-lead-tag">主联系人</span>}
                <span class="dim small">{STATUS_LABEL[st]}</span>
              </span>
              <span class="proj-agent-task">
                {at.length ? at.map((t) => <span key={t.id} class={t.status === 'blocked' ? 'proj-blocked' : ''}>{`${t.status === 'blocked' ? '阻塞：' : ''}#${t.id} ${t.title}`}</span>) : <span class="dim">{st === 'busy' ? '在忙，没有登记任务' : '手上没有进行中的任务'}</span>}
              </span>
              {doing.length > 0 && st === 'idle' && <span class="small proj-stalled">任务标着进行中，但它现在空闲</span>}
              <span class="dim small">
                {AGENT_SHORT[m.agent] ?? m.agent}
                {rest > 0 && ` · 还有 ${rest} 项排着`} · {ago(activeAt(m))}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

// ---------------- ProjectView ----------------

export function ProjectView({
  me: _me,
  projectId,
  sessions,
  narrow,
  onBack,
  onOpenSession,
  onDeleted,
  onChanged,
}: {
  me: Me;
  projectId: number;
  sessions: SessionInfo[];
  narrow?: boolean;
  onBack: () => void;
  onOpenSession: (sessionId: number) => void;
  onDeleted: () => void;
  onChanged?: () => void;
}) {
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const roles = useRoles();
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [tab, setTab] = useState<'collab' | 'tasks' | 'kv' | 'settings'>('collab');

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
  const [tlFilter, setTlFilter] = useState<'all' | 'report' | 'event' | 'mail'>('all');
  const [composeMode, setComposeMode] = useState<'broadcast' | 'report' | 'meeting'>('broadcast');
  const [meetingTitle, setMeetingTitle] = useState('');
  const [composeText, setComposeText] = useState('');
  // null: whoever this kind of message usually goes to. Each one it goes to spends a turn on it.
  const [picked, setPicked] = useState<'all' | number[] | null>(null);
  const [urgent, setUrgent] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendErr, setSendErr] = useState('');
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
  const [doneCollapsed, setDoneCollapsed] = useState(true);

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
  const [kvFilterCat, setKvFilterCat] = useState('');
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
  const [telling, setTelling] = useState(false);
  const [tellMsg, setTellMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [cfgErr, setCfgErr] = useState('');
  const settingsInitIdRef = useRef<number | null>(null);

  const reqSeqRef = useRef(0);

  const syncSettingsFromDetail = useCallback((d: ProjectDetail, force = false) => {
    if (!force && settingsInitIdRef.current === d.id) return;
    settingsInitIdRef.current = d.id;
    setCfgName(d.name);
    setCfgGoal(d.goal);
    setCfgBaseBranch(d.baseBranch);
    setCfgMaxRounds(String(d.maxRounds));
    setCfgDevLimit(String(d.devLimit));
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
        if (seq !== reqSeqRef.current) return;
        setDetail(res);
        setErr('');
        syncSettingsFromDetail(res, false);
      } catch (e: any) {
        if (seq !== reqSeqRef.current) return;
        if (!silent) setErr(e?.message || '加载团队项目失败');
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [projectId, syncSettingsFromDetail],
  );

  useEffect(() => {
    settingsInitIdRef.current = null;
    prevTlLenRef.current = 0;
    setDetail(null);
    setPicked(null);
    setTell([]);
    setTellNote('');
    setTellMsg(null);
    setRevealedKvIds([]);
    setKvEditingKey('');
    setKvFormOpen(false);
    setKvFilterCat('');
    setKvSearch('');
    load(false);
  }, [projectId, load]);

  useEffect(() => {
    let off = false;
    api<{ roles: ProjectRolePreset[] }>('GET', '/_tw/api/projects/presets').then(
      (res) => !off && setKnownRoles(res.roles),
      () => {},
    );
    return () => {
      off = true;
    };
  }, []);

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
    if (tlFilter === 'all') return sorted;
    if (tlFilter === 'report') return sorted.filter((e) => e.kind === 'report');
    if (tlFilter === 'mail') return sorted.filter((e) => e.source === 'mail' || e.kind === 'mail');
    return sorted.filter((e) => e.source === 'event' && e.kind !== 'report');
  }, [detail?.timeline, tlFilter]);

  useEffect(() => {
    const len = detail?.timeline?.length ?? 0;
    const prev = prevTlLenRef.current;
    prevTlLenRef.current = len;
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

  const recipients = useMemo(() => {
    const all = detail?.members ?? [];
    const chosen = Array.isArray(picked) ? all.filter((m) => picked.includes(m.id)) : [];
    if (chosen.length) return chosen.map((m) => m.id);
    if (picked === 'all' || composeMode === 'meeting') return all.map((m) => m.id);
    const lead = all.find((m) => m.lead && m.sessionId !== null) ?? all.find((m) => m.sessionId !== null);
    return lead ? [lead.id] : [];
  }, [detail?.members, picked, composeMode]);
  const chooseMode = (mode: 'broadcast' | 'report' | 'meeting') => {
    setComposeMode(mode);
    setPicked(null);
  };
  const toggleRecipient = (memberId: number) => {
    if (composeMode === 'report') return setPicked([memberId]);
    const next = !Array.isArray(picked) ? [memberId] : recipients.includes(memberId) ? recipients.filter((id) => id !== memberId) : [...recipients, memberId];
    setPicked(next.length ? next : null);
  };

  // to keep a board up to date: only the one that keeps it is asked
  const [asked, setAsked] = useState<('board' | 'info')[]>([]);
  const ask = async (what: 'board' | 'info', who: ProjectMemberInfo) => {
    if (asked.includes(what)) return;
    setAsked((a) => [...a, what]);
    try {
      await api('POST', `/_tw/api/projects/${projectId}/broadcast`, {
        mode: 'broadcast',
        title: what === 'board' ? '更新看板' : '整理信息看板',
        memberIds: [who.id],
        text:
          what === 'board'
            ? '请按现在的实际情况更新看板：用 tw task 核对任务的状态和执行人，再用 tw board set 更新概况。更新完不用汇报。'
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
    if ((!text && composeMode !== 'report') || !recipients.length) return;
    setSending(true);
    setSendErr('');
    try {
      const res = await api<{ ok: true; sent: number; event: ProjectEvent; detail: ProjectDetail }>(
        'POST',
        `/_tw/api/projects/${projectId}/broadcast`,
        {
          mode: composeMode,
          title: composeMode === 'meeting' && meetingTitle.trim() ? meetingTitle.trim() : undefined,
          text,
          memberIds: recipients,
          urgent: urgent || undefined,
        },
      );
      if (res.detail) setDetail(res.detail);
      else await load(true);
      setComposeText('');
      if (composeMode === 'meeting') setMeetingTitle('');
      setUrgent(false);
      setPicked((p) => (p === 'all' ? null : p)); // everybody only when asked for, each time
      onChanged?.();
      requestAnimationFrame(() => tlEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }));
    } catch (e: any) {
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
    patch: { status?: ProjectTaskStatus; priority?: ProjectTaskPriority; assigneeMemberId?: number | null },
  ) => {
    setTaskErr('');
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
      setTaskErr(e?.message || '更新任务失败');
      load(true);
    }
  };

  const deleteTask = async (taskId: number) => {
    setTaskErr('');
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
      setTaskErr(e?.message || '删除任务失败');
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
    if (!Number.isFinite(roundsNum) || roundsNum < 0 || roundsNum > 999) return setCfgErr('熔断上限请填写 0 到 999 之间的整数');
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
    const told = (m: ProjectMemberInfo) => JSON.stringify([m.roleKeys, m.roleTitle, m.duty, m.patrolMin, m.canStaff, m.canBroadcast]);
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
      const res = await api<{ sent: number; detail: ProjectDetail }>('POST', `/_tw/api/projects/${projectId}/broadcast`, { mode: 'docs', text: tellNote.trim(), memberIds: tell });
      setDetail(res.detail);
      setTellMsg({ ok: true, text: `已发给 ${res.sent} 人，在忙的会空闲后收到${res.sent < tell.length ? `；另外 ${tell.length - res.sent} 人关闭了接收消息或没有会话` : ''}` });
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

  const confirmRemoveMember = async () => {
    if (!removeTarget || removing) return;
    setRemoving(true);
    try {
      const q = removeSessionToo ? '?deleteSession=1' : '';
      const { keptWorktrees, ...updated } = await api<ProjectDetail & { keptWorktrees?: string[] }>('DELETE', `/_tw/api/projects/${projectId}/members/${removeTarget.id}${q}`);
      setDetail(updated);
      tellKept(keptWorktrees);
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
      const { keptWorktrees } = await api<{ ok: true; keptWorktrees?: string[] }>('DELETE', `/_tw/api/projects/${projectId}${q}`);
      setDeleteOpen(false);
      tellKept(keptWorktrees);
      onChanged?.();
      onDeleted();
    } catch (e: any) {
      setErr(e?.message || '删除项目失败');
      setDeleting(false);
    }
  };

  if (loading && !detail) {
    return (
      <div class="proj-view">
        <header class="proj-head">
          {narrow && (
            <button type="button" class="icon-btn" onClick={onBack} aria-label="返回">
              <Icon.back />
            </button>
          )}
          <div class="proj-head-main">
            <h2 class="proj-title-text">加载项目中…</h2>
          </div>
        </header>
        <div class="proj-empty-state dim">正在获取成员状态、任务看板与协作记录…</div>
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
  const statusKind = detail.budgetPaused ? 'warn' : detail.status === 'paused' ? 'paused' : detail.status === 'archived' ? 'archived' : 'active';
  const statusText = detail.budgetPaused ? '已熔断' : detail.status === 'paused' ? '已暂停' : detail.status === 'archived' ? '已归档' : '协作中';

  const groupedTasks = TASK_GROUPS.map((g) => ({
    ...g,
    items: detail.tasks.filter((t) => t.status === g.status),
  })).filter((g) => g.items.length > 0);

  const kvList = detail.kv ?? [];
  const kvCategories = Array.from(new Set([...KV_CATEGORIES, ...kvList.map((e) => e.category || '通用')]));
  const kvQuery = kvSearch.trim().toLowerCase();
  const filteredKv = kvList.filter((entry) => {
    if (kvFilterCat && (entry.category || '通用') !== kvFilterCat) return false;
    if (!kvQuery) return true;
    return `${entry.key} ${entry.category} ${entry.note} ${entry.sensitive ? '' : entry.value}`.toLowerCase().includes(kvQuery);
  });

  const reportCount = detail.timeline.filter((e) => e.kind === 'report').length;
  const targetCount = recipients.length;
  const keeper = detail.members.find((m) => m.sessionId !== null && m.roleKeys.includes('info'));
  const tell = picks.filter((id) => detail.members.some((m) => m.id === id));
  const tellAll = tell.length === detail.members.length;
  const inTeam = new Set(detail.members.map((m) => m.sessionId));
  const freeSessions = sessions
    .filter((s) => s.agent !== 'bash' && !inTeam.has(s.id))
    .sort((a, b) => Number(b.hostId === detail.hostId) - Number(a.hostId === detail.hostId) || b.activityAt - a.activityAt);
  const toAll = targetCount === detail.members.length;

  return (
    <div class="proj-view">
      {/* Slim Header */}
      <header class="proj-head">
        {narrow && (
          <button type="button" class="icon-btn" onClick={onBack} aria-label="返回">
            <Icon.back />
          </button>
        )}
        <div class="proj-head-main">
          <div class="proj-head-title">
            <h2 class="proj-title-text">{detail.name}</h2>
            <span class={`proj-status-tag ${statusKind}`}>
              <span class="proj-status-dot" aria-hidden="true" />
              {statusText}
            </span>
            {detail.maxRounds > 0 && detail.roundsUsed > 0 && (
              <span class="proj-rounds-text" title="成员间连续协作轮次 / 熔断上限">
                {detail.roundsUsed}/{detail.maxRounds}
              </span>
            )}
          </div>
          <div class="proj-head-sub">
            <span>{detail.hostName}</span>
            <span class="proj-sep" aria-hidden="true">/</span>
            <span class="mono" title={detail.cwd}>
              {narrow ? shortPath(detail.cwd) : detail.cwd}
            </span>
            {detail.baseBranch && (
              <span class="proj-branch-inline mono">
                <Svg.branch /> {detail.baseBranch}
              </span>
            )}
          </div>
        </div>

        <div class="proj-head-ops">
          <button
            type="button"
            class={`small-btn proj-pause-btn ${isPaused ? 'primary' : ''}`}
            disabled={statusBusy}
            onClick={togglePause}
            title={isPaused ? '恢复成员间协作与定时巡检' : '暂停成员间自动消息派发与定时巡检'}
          >
            {isPaused ? <Svg.play /> : <Svg.pause />}
            <span>{statusBusy ? '处理中' : isPaused ? '恢复' : '暂停'}</span>
          </button>
          <button type="button" class="icon-btn" onClick={() => load(false)} title="刷新" aria-label="刷新项目状态">
            <Svg.refresh />
          </button>
        </div>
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
                <b>协作轮次已达上限（{detail.roundsUsed}/{detail.maxRounds}）</b>：已暂停成员间自动派发。确认进展或指导成员后可恢复。
              </>
            ) : (
              <>
                <b>项目协作已暂停</b>：已停止成员间自动派发与定时巡检，点击下方成员仍可进入 1v1 对话。
              </>
            )}
          </div>
          <button type="button" class="primary small-btn" disabled={statusBusy} onClick={togglePause}>
            恢复协作
          </button>
        </div>
      )}

      {/* Compact Single-Line Member Presence Dock */}
      <div class="proj-dock" aria-label="项目团队成员">
        {detail.members.map((m) => {
          const live = m.sessionId !== null ? sessionMap.get(m.sessionId) : undefined;
          const liveStatus: Status = live?.status ?? m.status;
          const clickable = m.sessionId !== null;
          return (
            <button
              type="button"
              key={m.id}
              class={`proj-dock-chip ${liveStatus}${clickable ? '' : ' unbound'}`}
              onClick={() => clickable && onOpenSession(m.sessionId!)}
              disabled={!clickable}
              title={
                clickable
                  ? `${m.roleTitle}（${AGENT_LABEL[m.agent] ?? m.agent} · ${STATUS_LABEL[liveStatus]}${m.worktreeBranch ? ` · ${m.worktreeBranch}` : ''}）— 点击进入 1v1 对话`
                  : `${m.roleTitle}（未关联会话）`
              }
            >
              <span class={`proj-dot ${liveStatus}`} />
              <span class="proj-dock-name">{m.roleTitle}</span>
              <span class="proj-dock-cli">{AGENT_SHORT[m.agent] ?? m.agent}</span>
              {m.worktreeBranch && (
                <span class="proj-dock-br mono" aria-hidden="true">
                  <Svg.branch />
                </span>
              )}
            </button>
          );
        })}
        <button type="button" class="proj-dock-add" onClick={() => setAddMemberOpen(true)} title="添加或绑定成员">
          <Svg.plus />
          <span>成员</span>
        </button>
      </div>

      {/* Underline Navigation Tabs */}
      <div class="proj-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'collab'} class={`proj-tab ${tab === 'collab' ? 'on' : ''}`} onClick={() => setTab('collab')}>
          会议与协作
        </button>
        <button type="button" role="tab" aria-selected={tab === 'tasks'} class={`proj-tab ${tab === 'tasks' ? 'on' : ''}`} onClick={() => setTab('tasks')}>
          看板
          {detail.openTasks > 0 && <span class="proj-tab-count">{detail.openTasks}</span>}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'kv'} class={`proj-tab ${tab === 'kv' ? 'on' : ''}`} onClick={() => setTab('kv')}>
          信息看板
          {kvList.length > 0 && <span class="proj-tab-count">{kvList.length}</span>}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'settings'} class={`proj-tab ${tab === 'settings' ? 'on' : ''}`} onClick={() => setTab('settings')}>
          设置
        </button>
      </div>

      {/* Tab 1: 会议与协作 */}
      {tab === 'collab' && (
        <div class="proj-collab">
          <div class="proj-subbar">
            <div class="proj-seg" role="group" aria-label="动态筛选">
              <button type="button" class={tlFilter === 'all' ? 'on' : ''} onClick={() => setTlFilter('all')}>
                全部
              </button>
              <button type="button" class={tlFilter === 'report' ? 'on' : ''} onClick={() => setTlFilter('report')}>
                汇报{reportCount > 0 ? ` ${reportCount}` : ''}
              </button>
              <button type="button" class={tlFilter === 'event' ? 'on' : ''} onClick={() => setTlFilter('event')}>
                会议通知
              </button>
              <button type="button" class={tlFilter === 'mail' ? 'on' : ''} onClick={() => setTlFilter('mail')}>
                成员协作
              </button>
            </div>
          </div>

          <div class="proj-timeline" ref={tlWrapRef}>
            <div class="proj-timeline-inner">
              {timeline.length === 0 ? (
                <div class="proj-empty-state dim">
                  {detail.timeline.length === 0
                    ? '还没有协作记录。在下方群发指令或发起圆桌会议，成员间的沟通和汇报都会自动汇总到这里。'
                    : '当前筛选下没有记录。'}
                </div>
              ) : (
                timeline.map((entry) => <TimelineCard key={entry.key} entry={entry} onOpenSession={onOpenSession} />)
              )}
              <div ref={tlEndRef} />
            </div>
          </div>

          <form class="proj-composer" onSubmit={sendBroadcast}>
            <div class="proj-composer-bar">
              <div class="proj-seg compact" role="group" aria-label="发送模式">
                <button type="button" class={composeMode === 'broadcast' ? 'on' : ''} onClick={() => chooseMode('broadcast')}>
                  通知
                </button>
                <button type="button" class={composeMode === 'report' ? 'on' : ''} title="只让一个成员汇报，不惊动其他人" onClick={() => chooseMode('report')}>
                  要汇报
                </button>
                <button type="button" class={composeMode === 'meeting' ? 'on' : ''} onClick={() => chooseMode('meeting')}>
                  圆桌会议
                </button>
              </div>
              <div class="proj-rcpt-rail" aria-label="接收成员">
                {composeMode !== 'report' && (
                  <button type="button" class={`proj-rcpt ${toAll ? 'on' : ''}`} title="每个成员都会处理一遍，消耗也按人数算" onClick={() => setPicked('all')}>
                    全体
                  </button>
                )}
                {detail.members.map((m) => {
                  const on = recipients.includes(m.id) && (!toAll || targetCount === 1);
                  return (
                    <button type="button" key={m.id} class={`proj-rcpt ${on ? 'on' : ''}`} onClick={() => toggleRecipient(m.id)}>
                      @{m.roleTitle}
                    </button>
                  );
                })}
              </div>
            </div>

            <div class="proj-composer-box">
              {composeMode === 'meeting' && (
                <input
                  class="proj-meeting-title"
                  value={meetingTitle}
                  onInput={(e) => setMeetingTitle((e.target as HTMLInputElement).value)}
                  placeholder="会议议题（可选）"
                  maxLength={100}
                />
              )}
              <textarea
                class="proj-composer-input"
                rows={narrow ? 2 : 3}
                value={composeText}
                onInput={(e) => setComposeText((e.target as HTMLTextAreaElement).value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    sendBroadcast();
                  }
                }}
                placeholder={
                  composeMode === 'meeting'
                    ? '描述会议背景、要讨论的问题和期望结论（⌘/Ctrl + Enter 发起）'
                    : composeMode === 'report'
                      ? '想听什么？留空就是汇报目前进展'
                      : '输入消息或指令，默认只发给主联系人（⌘/Ctrl + Enter 发送）'
                }
              />
              {sendErr && <p class="error small proj-composer-err">{sendErr}</p>}
              <div class="proj-composer-foot">
                <label class="proj-check" title="不等成员空闲，立即插入当前对话">
                  <input type="checkbox" checked={urgent} onChange={(e) => setUrgent((e.target as HTMLInputElement).checked)} />
                  <span>加急插入</span>
                </label>
                <button
                  type="submit"
                  class="primary small-btn"
                  disabled={sending || (!composeText.trim() && composeMode !== 'report') || targetCount === 0}
                >
                  {sending
                    ? '发送中…'
                    : composeMode === 'meeting'
                      ? `发起会议（${targetCount}人）`
                      : composeMode === 'report'
                        ? '让它汇报'
                        : `发送给 ${toAll && targetCount > 1 ? `全体 ${targetCount} 人` : targetCount === 1 ? detail.members.find((m) => m.id === recipients[0])?.roleTitle : `${targetCount} 人`}`}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* Tab 2: 任务看板 */}
      {tab === 'tasks' && (
        <div class="proj-body-scroll">
          <div class="proj-content-wrap">
            <ProjectBoard detail={detail} asking={asked.includes('board')} onAsk={(lead) => ask('board', lead)} />
            <AgentBoard detail={detail} statusOf={(m) => (m.sessionId !== null ? sessionMap.get(m.sessionId)?.status : undefined) ?? m.status} activeAt={(m) => (m.sessionId !== null ? sessionMap.get(m.sessionId)?.activityAt : undefined) ?? m.activityAt} onOpenSession={onOpenSession} />
            <h3 class="proj-card-h">任务</h3>
            <form class="proj-task-create" onSubmit={createTask}>
              <div class="proj-task-create-row">
                <input
                  class="proj-task-title-in"
                  value={newTaskTitle}
                  onInput={(e) => setNewTaskTitle((e.target as HTMLInputElement).value)}
                  placeholder="输入任务标题，回车创建…"
                  maxLength={140}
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

            {detail.tasks.length === 0 ? (
              <div class="proj-empty-state dim">
                还没有任务。在上方输入标题即可创建，或让负责项目管理的成员拆解目标并通过 <code>tw task</code> 维护看板。
              </div>
            ) : (
              <div class="proj-task-board">
                {groupedTasks.map((g) => {
                  const isDoneGroup = g.status === 'done';
                  const collapsed = isDoneGroup && doneCollapsed;
                  return (
                    <section class={`proj-task-group status-${g.status}`} key={g.status}>
                      <div class="proj-task-group-head">
                        <span class={`proj-task-status-dot status-${g.status}`} />
                        <span class="proj-task-group-name">{g.label}</span>
                        <span class="proj-task-count">{g.items.length}</span>
                        {isDoneGroup && (
                          <button type="button" class="link small" style="margin-left:auto" onClick={() => setDoneCollapsed((v) => !v)}>
                            {collapsed ? '展开已完成' : '收起'}
                          </button>
                        )}
                      </div>
                      {!collapsed && (
                        <div class="proj-task-list">
                          {g.items.map((t) => (
                            <div class={`proj-task-row prio-${t.priority}`} key={t.id}>
                              <div class="proj-task-main">
                                <div class="proj-task-line">
                                  <span class={`proj-prio ${t.priority}`}>{PRIORITY_LABEL[t.priority]}</span>
                                  <span class="proj-task-title">{t.title}</span>
                                  <span class="dim small proj-task-time">{ago(t.updatedAt)}</span>
                                </div>
                                {t.description && <div class="proj-task-desc">{t.description}</div>}
                                {(t.branch || t.createdBy) && (
                                  <div class="proj-task-meta">
                                    {t.branch && (
                                      <span class="proj-branch-inline mono">
                                        <Svg.branch /> {t.branch}
                                      </span>
                                    )}
                                    {t.createdBy && <span class="dim small">{t.createdBy}</span>}
                                  </div>
                                )}
                              </div>
                              <div class="proj-task-ops">
                                <select
                                  aria-label="任务状态"
                                  value={t.status}
                                  onChange={(e) => updateTask(t.id, { status: (e.target as HTMLSelectElement).value as ProjectTaskStatus })}
                                >
                                  {TASK_GROUPS.map((opt) => (
                                    <option key={opt.status} value={opt.status}>
                                      {opt.label}
                                    </option>
                                  ))}
                                </select>
                                <select
                                  aria-label="执行人"
                                  value={t.assigneeMemberId === null ? '' : String(t.assigneeMemberId)}
                                  onChange={(e) => {
                                    const val = (e.target as HTMLSelectElement).value;
                                    updateTask(t.id, { assigneeMemberId: val ? Number(val) : null });
                                  }}
                                >
                                  <option value="">执行人：未指派</option>
                                  {detail.members.map((m) => (
                                    <option key={m.id} value={m.id}>
                                      {m.roleTitle}
                                    </option>
                                  ))}
                                </select>
                                <button
                                  type="button"
                                  class="proj-icon-act danger"
                                  onClick={() => deleteTask(t.id)}
                                  title="删除任务"
                                  aria-label="删除任务"
                                >
                                  <Svg.trash />
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Tab 3: 信息库 (Read-first) */}
      {tab === 'kv' && (
        <div class="proj-body-scroll">
          <div class="proj-content-wrap">
            <div class="proj-group-bar">
              <p class="dim small proj-keeper">
                {keeper ? (
                  <>
                    由「<b>{keeper.roleTitle}</b>」维护
                  </>
                ) : (
                  '还没有信息管理员。可以跟主联系人说「加个信息管理」，或给某个成员勾上「信息管理」职责'
                )}
                {kvList.length > 0 && ` · ${kvList.length} 条，最近更新 ${ago(Math.max(...kvList.map((e) => e.updatedAt)))}`}
              </p>
              {keeper && (
                <button type="button" class="small-btn" disabled={asked.includes('info')} title={`让「${keeper.roleTitle}」补全、归类并清理过期的信息`} onClick={() => ask('info', keeper)}>
                  {asked.includes('info') ? '已通知整理' : '让它整理'}
                </button>
              )}
            </div>
            <div class="proj-kv-top">
              <input
                class="proj-kv-search"
                value={kvSearch}
                onInput={(e) => setKvSearch((e.target as HTMLInputElement).value)}
                placeholder="搜索 Key、分类或备注…"
              />
              <button
                type="button"
                class={`small-btn ${kvFormOpen ? '' : 'primary'}`}
                onClick={() => (kvFormOpen ? resetKvForm(true) : openNewKvForm())}
              >
                {kvFormOpen ? '收起表单' : '+ 新增信息'}
              </button>
            </div>

            {kvList.length > 0 && (
              <div class="proj-kv-cats">
                <button type="button" class={`proj-rcpt ${kvFilterCat === '' ? 'on' : ''}`} onClick={() => setKvFilterCat('')}>
                  全部 {kvList.length}
                </button>
                {kvCategories
                  .filter((c) => kvList.some((e) => (e.category || '通用') === c))
                  .map((c) => (
                    <button type="button" key={c} class={`proj-rcpt ${kvFilterCat === c ? 'on' : ''}`} onClick={() => setKvFilterCat(c)}>
                      {c}
                    </button>
                  ))}
              </div>
            )}

            {kvFormOpen && (
              <form class="proj-kv-form" onSubmit={saveKvEntry}>
                <div class="proj-group-bar">
                  <span class="proj-group-title">{kvEditingKey ? `编辑：${kvEditingKey}` : '新增持久化信息'}</span>
                  <span class="dim small">自动写入 .tw-project/VAULT.md 并防 Git 提交</span>
                </div>
                <div class="row2">
                  <label>
                    名称 / Key
                    <input
                      ref={kvKeyInputRef}
                      class="mono"
                      value={kvKey}
                      onInput={(e) => setKvKey((e.target as HTMLInputElement).value)}
                      placeholder="如 TEST_HOST_IP / API_KEY"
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
                  内容 / Value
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
                  <button type="submit" class="primary small-btn" disabled={kvBusy || !kvKey.trim() || !kvValue.trim()}>
                    {kvBusy ? '保存中…' : kvEditingKey ? '更新' : '保存'}
                  </button>
                </div>
                {kvErr && <p class="error small">{kvErr}</p>}
              </form>
            )}

            {kvList.length === 0 ? (
              <div class="proj-empty-state dim">
                信息看板还是空的。保存 IP、API Key、账号密码或环境约定后，成员在 <code>/compact</code> 后可直接运行 <code>tw info</code> 查到。
              </div>
            ) : filteredKv.length === 0 ? (
              <div class="proj-empty-state dim">没有匹配当前筛选条件的信息条目。</div>
            ) : (
              <div class="proj-kv-list">
                {[...filteredKv].sort((a, b) => (a.category || '通用').localeCompare(b.category || '通用', 'zh')).map((entry, i, all) => {
                  const cat = entry.category || '通用';
                  const head = !kvFilterCat && (i === 0 || (all[i - 1].category || '通用') !== cat);
                  const revealed = !entry.sensitive || revealedKvIds.includes(entry.id);
                  return (
                    <Fragment key={entry.id}>
                    {head && (
                      <h3 class="proj-card-h proj-kv-cat">
                        {cat} <span class="dim small">{all.filter((e) => (e.category || '通用') === cat).length}</span>
                      </h3>
                    )}
                    <div class={`proj-kv-row${entry.sensitive ? ' sensitive' : ''}`}>
                      <div class="proj-kv-head">
                        <code class="proj-kv-key">{entry.key}</code>
                        {entry.sensitive && (
                          <span class="proj-kv-lock" title="敏感信息">
                            <Svg.lock />
                          </span>
                        )}
                        <div class="proj-kv-ops">
                          {entry.sensitive && (
                            <button
                              type="button"
                              class="proj-icon-act"
                              onClick={() => toggleRevealKv(entry.id)}
                              title={revealed ? '隐藏内容' : '显示内容'}
                              aria-label={revealed ? '隐藏内容' : '显示内容'}
                            >
                              {revealed ? <Svg.eyeOff /> : <Svg.eye />}
                            </button>
                          )}
                          <CopyBtn text={entry.value} title="复制内容" />
                          <button type="button" class="proj-icon-act" onClick={() => editKvEntry(entry)} title="编辑" aria-label="编辑条目">
                            <Svg.edit />
                          </button>
                          <button type="button" class="proj-icon-act danger" onClick={() => deleteKvEntry(entry.id)} title="删除" aria-label="删除条目">
                            <Svg.trash />
                          </button>
                        </div>
                      </div>
                      <div class={`proj-kv-val mono${revealed ? '' : ' masked'}`}>{revealed ? entry.value : '••••••••••••'}</div>
                      {(entry.note || entry.updatedBy) && (
                        <div class="proj-kv-foot">
                          {entry.note && <span class="proj-kv-note">{entry.note}</span>}
                          <span class="dim small" style="margin-left:auto">
                            {entry.updatedBy ? `${entry.updatedBy} · ` : ''}
                            {relTime(entry.updatedAt)}
                          </span>
                        </div>
                      )}
                    </div>
                    </Fragment>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Tab 4: 设置 */}
      {tab === 'settings' && (
        <div class="proj-body-scroll">
          <div class="proj-content-wrap proj-settings">
            <form class="proj-settings-card" onSubmit={saveSettings}>
              <h3 class="proj-card-h">项目信息与协作护栏</h3>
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
                    连续协作熔断上限（0 为不限）
                    <input
                      type="number"
                      min={0}
                      max={999}
                      value={cfgMaxRounds}
                      onInput={(e) => setCfgMaxRounds((e.target as HTMLInputElement).value)}
                    />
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

            <div class="proj-settings-card">
              <div class="proj-group-bar">
                <h3 class="proj-card-h">团队成员（{detail.members.length}）</h3>
                <button type="button" class="small-btn" onClick={() => setAddMemberOpen(true)}>
                  + 添加成员
                </button>
              </div>
              <div class="proj-member-edit-list">
                {detail.members.length === 0 ? (
                  <p class="dim small">当前没有成员。</p>
                ) : (
                  detail.members.map((m) => {
                    const live = m.sessionId !== null ? sessionMap.get(m.sessionId) : undefined;
                    return (
                      <MemberEditRow
                        key={m.id}
                        member={m}
                        roles={roles}
                        liveStatus={live?.status ?? m.status}
                        onOpenSession={onOpenSession}
                        sessions={freeSessions}
                        onReplace={replaceMember}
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
            </div>

            {detail.members.length > 0 && (
              <div class={`proj-settings-card${tell.length ? ' proj-tell-on' : ''}`}>
                <h3 class="proj-card-h">通知成员</h3>
                <p class="dim small">改完目标、职责或权限后，把保存好的最新内容发给要知道的人。每人只收到目标、自己的职责和权限；选几个人就花几份额度。</p>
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
              <p class="dim small">若不勾选，成员会话会保留在你的普通会话列表中，仅解除项目归属。</p>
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

function tellKept(dirs?: string[]) {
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

// ---------------- TimelineCard ----------------

function TimelineCard({
  entry,
  onOpenSession,
}: {
  entry: ProjectTimelineEntry;
  onOpenSession: (sessionId: number) => void;
}) {
  if (entry.kind === 'system') {
    return (
      <div class="proj-tl-system">
        <span class="proj-tl-sys-line" aria-hidden="true" />
        <span class="proj-tl-sys-text">{entry.text || entry.title}</span>
        <span class="proj-tl-sys-time">{relTime(entry.at)}</span>
        <span class="proj-tl-sys-line" aria-hidden="true" />
      </div>
    );
  }

  if (entry.source === 'mail' || entry.kind === 'mail') {
    return (
      <article class="proj-tl-item kind-mail">
        <div class="proj-tl-head">
          <span class="proj-tl-kind mail">
            <Svg.mail />
            <span>{entry.ask ? '提问' : '协作'}</span>
          </span>
          <span class="proj-tl-route">
            {entry.fromId ? (
              <button type="button" class="proj-tl-link" onClick={() => onOpenSession(entry.fromId!)}>
                {entry.from}
              </button>
            ) : (
              <b>{entry.from}</b>
            )}
            <span class="dim" aria-hidden="true">→</span>
            {entry.toId ? (
              <button type="button" class="proj-tl-link" onClick={() => onOpenSession(entry.toId!)}>
                {entry.to || '成员'}
              </button>
            ) : (
              <b>{entry.to || '成员'}</b>
            )}
          </span>
          {entry.status && entry.status !== 'sent' && <span class={`proj-subtle-tag ${entry.status === 'paused' ? 'warn' : ''}`}>{entry.status}</span>}
          <span class="proj-tl-time">{relTime(entry.at)}</span>
        </div>
        <div class="proj-tl-body">{entry.text}</div>
      </article>
    );
  }

  const meta: Record<string, { label: string; icon: () => any }> = {
    report: { label: '项目汇报', icon: Svg.report },
    meeting: { label: '圆桌会议', icon: Svg.meeting },
    broadcast: { label: '通知', icon: Svg.broadcast },
    decision: { label: '决策同步', icon: Svg.pin },
  };
  const info = meta[entry.kind] ?? { label: entry.kind, icon: Svg.broadcast };
  const KindIcon = info.icon;

  return (
    <article class={`proj-tl-item kind-${entry.kind}`}>
      <div class="proj-tl-head">
        <span class={`proj-tl-kind ${entry.kind}`}>
          <KindIcon />
          <span>{info.label}</span>
        </span>
        {entry.from &&
          (entry.fromId ? (
            <button type="button" class="proj-tl-link" onClick={() => onOpenSession(entry.fromId!)}>
              {entry.from}
            </button>
          ) : (
            <b class="proj-tl-from">{entry.from}</b>
          ))}
        {entry.targets && entry.targets.length > 0 && (
          <span class="proj-tl-targets">
            {entry.targets.map((t, idx) => (
              <span class="proj-subtle-tag" key={`${t}-${idx}`}>
                @{t}
              </span>
            ))}
          </span>
        )}
        <span class="proj-tl-time">{relTime(entry.at)}</span>
      </div>
      {entry.title && <div class="proj-tl-title">{entry.title}</div>}
      <div class="proj-tl-body">{entry.text}</div>
    </article>
  );
}
