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
    badge: 'ARCH',
    defaultAgent: 'claude',
    defaultWorktree: false,
    duty: '负责技术选型、接口契约与架构设计评审，避免实现分叉。',
  },
  {
    key: 'dev',
    title: '开发工程师',
    badge: 'DEV',
    defaultAgent: 'codex',
    defaultWorktree: true,
    duty: '在独立分支实现功能与单元测试，完成后提交并通知测试验收。',
  },
  {
    key: 'qa',
    title: '测试工程师',
    badge: 'QA',
    defaultAgent: 'claude',
    defaultWorktree: false,
    duty: '负责集成验证、边界用例测试与缺陷回归，追踪问题直至闭环。',
  },
  {
    key: 'ui',
    title: 'UI/前端设计',
    badge: 'UI',
    defaultAgent: 'agy',
    defaultWorktree: true,
    duty: '负责界面布局、交互细节、移动端适配与视觉一致性打磨。',
  },
  {
    key: 'ops',
    title: '运维监控',
    badge: 'OPS',
    defaultAgent: 'claude',
    defaultWorktree: false,
    duty: '负责构建部署、日志观测、性能与运行环境健康检查。',
  },
  {
    key: 'research',
    title: '调研分析',
    badge: 'RES',
    defaultAgent: 'agy',
    defaultWorktree: false,
    duty: '负责资料调研、方案对比、实验指标分析与结论沉淀。',
  },
  {
    key: 'info',
    title: '信息管理员',
    badge: 'INFO',
    defaultAgent: 'claude',
    defaultWorktree: false,
    duty: '负责沉淀和维护团队共享信息库（IP、端口、密钥、账号密码、环境路径与接口约定），协助成员随时检索并防止敏感信息误提交。',
  },
  {
    key: 'custom',
    title: '自定义角色',
    badge: 'CUSTOM',
    defaultAgent: 'claude',
    defaultWorktree: false,
    duty: '根据项目需要承担专项任务并及时同步进展。',
  },
];

const FALLBACK_TEMPLATES: ProjectTemplate[] = [
  {
    id: 'lean-3',
    name: '精简 3 人组',
    desc: 'PM + 开发 + 测试，适合中小型功能快速闭环',
    members: [
      { roleKey: 'pm', roleTitle: '项目经理', agent: 'agy', useWorktree: false, duty: FALLBACK_ROLES[0].duty },
      { roleKey: 'dev', roleTitle: '开发工程师', agent: 'codex', useWorktree: true, duty: FALLBACK_ROLES[2].duty },
      { roleKey: 'qa', roleTitle: '测试工程师', agent: 'claude', useWorktree: false, duty: FALLBACK_ROLES[3].duty },
    ],
  },
  {
    id: 'fullstack-5',
    name: '全栈研发 5 人组',
    desc: 'PM + 架构师 + 前后端开发 + 测试，适合复杂功能并行推进',
    members: [
      { roleKey: 'pm', roleTitle: '项目经理', agent: 'agy', useWorktree: false, duty: FALLBACK_ROLES[0].duty },
      { roleKey: 'architect', roleTitle: '架构师', agent: 'claude', useWorktree: false, duty: FALLBACK_ROLES[1].duty },
      { roleKey: 'dev', roleTitle: '后端开发', agent: 'codex', useWorktree: true, worktreeBranch: 'feat/backend', duty: '负责后端接口、数据模型与服务逻辑实现。' },
      { roleKey: 'ui', roleTitle: '前端开发', agent: 'agy', useWorktree: true, worktreeBranch: 'feat/frontend', duty: '负责前端页面、组件交互与响应式样式实现。' },
      { roleKey: 'qa', roleTitle: '测试工程师', agent: 'claude', useWorktree: false, duty: FALLBACK_ROLES[3].duty },
    ],
  },
  {
    id: 'research-3',
    name: '模型/实验研发组',
    desc: 'PM + 调研分析 + 实验开发，适合算法探索与评测迭代',
    members: [
      { roleKey: 'pm', roleTitle: '项目经理', agent: 'agy', useWorktree: false, duty: '统筹实验目标、阶段里程碑与结果汇报。' },
      { roleKey: 'research', roleTitle: '调研分析', agent: 'agy', useWorktree: false, duty: '负责方案调研、评测指标设计与实验结果分析。' },
      { roleKey: 'dev', roleTitle: '实验开发', agent: 'codex', useWorktree: true, worktreeBranch: 'exp/main', duty: '负责代码实现、实验脚本运行与数据记录。' },
    ],
  },
];

const QUICK_ADD_ROLES: { key: ProjectRoleKey; label: string }[] = [
  { key: 'dev', label: '+ 开发' },
  { key: 'qa', label: '+ 测试' },
  { key: 'architect', label: '+ 架构师' },
  { key: 'ui', label: '+ UI' },
  { key: 'ops', label: '+ 运维监控' },
  { key: 'research', label: '+ 调研' },
  { key: 'info', label: '+ 信息管理员' },
  { key: 'pm', label: '+ PM' },
  { key: 'custom', label: '+ 自定义' },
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
  { value: 0, label: '关闭 (0)' },
  { value: 15, label: '15 分钟' },
  { value: 30, label: '30 分钟' },
  { value: 60, label: '60 分钟' },
];

function roleBadge(key: ProjectRoleKey, roles?: ProjectRolePreset[]): string {
  const found = roles?.find((r) => r.key === key) ?? FALLBACK_ROLES.find((r) => r.key === key);
  return found?.badge ?? key.toUpperCase();
}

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

interface MemberDraft {
  uid: string;
  roleKey: ProjectRoleKey;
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
    duty: string;
  },
  expanded = false,
): MemberDraft {
  return {
    uid: `m-${draftSeq++}`,
    roleKey: src.roleKey,
    roleTitle: src.roleTitle,
    agent: src.agent,
    skipConfirm: true,
    extraArgs: '',
    useWorktree: src.useWorktree,
    worktreeBranch: src.worktreeBranch ?? '',
    autoContinue: false,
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
  const [roles, setRoles] = useState<ProjectRolePreset[]>(FALLBACK_ROLES);
  const [templates, setTemplates] = useState<ProjectTemplate[]>(FALLBACK_TEMPLATES);
  const [selectedTpl, setSelectedTpl] = useState<string>(FALLBACK_TEMPLATES[0].id);
  const [members, setMembers] = useState<MemberDraft[]>(() => FALLBACK_TEMPLATES[0].members.map((m) => makeDraft(m)));
  const touchedMembersRef = useRef(false);

  const [hosts] = useHosts();
  const [hostId, setHostId] = useState<number | null>(null);
  const [dirs, setDirs] = useState<string[]>([]);

  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [cwd, setCwd] = useState('');
  const [baseBranch, setBaseBranch] = useState('');
  const [maxRounds, setMaxRounds] = useState('30');
  const [pmHeartbeatMin, setPmHeartbeatMin] = useState('0');
  const [showGuards, setShowGuards] = useState(false);

  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    let off = false;
    api<{ roles: ProjectRolePreset[]; templates: ProjectTemplate[] }>('GET', '/_tw/api/projects/presets').then(
      (res) => {
        if (off) return;
        if (res.roles?.length) setRoles(res.roles);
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
    if (tpl) {
      setMembers(tpl.members.map((m) => makeDraft(m)));
    }
  };

  const addMember = (key: ProjectRoleKey) => {
    touchedMembersRef.current = true;
    setSelectedTpl('custom');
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
          agent: preset.defaultAgent,
          useWorktree: preset.defaultWorktree,
          duty: preset.duty,
        },
        key === 'custom',
      ),
    ]);
  };

  const updateMember = (uid: string, patch: Partial<MemberDraft>) => {
    touchedMembersRef.current = true;
    setMembers((prev) => prev.map((m) => (m.uid === uid ? { ...m, ...patch } : m)));
  };

  const changeMemberRole = (uid: string, key: ProjectRoleKey) => {
    touchedMembersRef.current = true;
    const preset = roles.find((r) => r.key === key) ?? FALLBACK_ROLES.find((r) => r.key === key);
    if (!preset) return;
    setMembers((prev) => {
      const others = prev.filter((x) => x.uid !== uid).map((x) => x.roleTitle);
      return prev.map((m) =>
        m.uid === uid
          ? {
              ...m,
              roleKey: key,
              roleTitle: nextUniqueTitle(preset.title, others),
              agent: preset.defaultAgent,
              useWorktree: preset.defaultWorktree,
              duty: preset.duty,
            }
          : m,
      );
    });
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
    if (!trimmedName) {
      setErr('请填写项目名称');
      return;
    }
    if (hostId === null) {
      setErr('请选择运行主机');
      return;
    }
    if (!trimmedCwd) {
      setErr('请填写工作目录');
      return;
    }
    if (members.length === 0) {
      setErr('请至少添加一名团队成员');
      return;
    }
    const emptyRole = members.find((m) => !m.roleTitle.trim());
    if (emptyRole) {
      setErr('请为每位团队成员填写角色名');
      return;
    }
    const roundsNum = maxRounds.trim() === '' ? 30 : Number(maxRounds.trim());
    if (!Number.isFinite(roundsNum) || roundsNum < 0 || roundsNum > 999) {
      setErr('连续协作熔断上限请填写 0 到 999 之间的整数');
      return;
    }

    setBusy(true);
    try {
      const res = await api<ProjectDetail>('POST', '/_tw/api/projects', {
        name: trimmedName,
        goal: goal.trim(),
        hostId,
        cwd: trimmedCwd,
        baseBranch: baseBranch.trim() || undefined,
        maxRounds: Math.floor(roundsNum),
        pmHeartbeatMin: Number(pmHeartbeatMin) || 0,
        members: members.map((m) => ({
          roleKey: m.roleKey,
          roleTitle: m.roleTitle.trim(),
          duty: m.duty.trim(),
          agent: m.agent,
          args: buildMemberArgs(m.agent, m.skipConfirm, m.extraArgs),
          useWorktree: m.useWorktree || undefined,
          worktreeBranch: m.useWorktree && m.worktreeBranch.trim() ? m.worktreeBranch.trim() : undefined,
          autoContinue: buildAutoContinue(m.autoContinue),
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
        {/* Section 1: 基本信息 */}
        <div class="proj-section">
          <div class="proj-section-head">
            <span class="proj-section-title">1. 基本信息</span>
            <span class="dim small">创建者：{me.username}</span>
          </div>
          <label>
            项目名称
            <input
              value={name}
              onInput={(e) => setName((e.target as HTMLInputElement).value)}
              placeholder="例如：多 Agent 协作系统 v2"
              maxLength={80}
              required
              autoFocus
            />
          </label>
          <label>
            项目目标与验收标准（可选）
            <textarea
              rows={2}
              value={goal}
              onInput={(e) => setGoal((e.target as HTMLTextAreaElement).value)}
              placeholder="说明项目核心目标、约束条件与验收标准，启动时将自动同步给全员"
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
          {host && host.ok === false && <p class="error small">当前主机离线：{host.error || '无法连接'}</p>}
          <div class="row2">
            <label>
              工作目录
              <input
                list="proj-dirs"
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
            <label>
              基础分支（可选）
              <input
                value={baseBranch}
                onInput={(e) => setBaseBranch((e.target as HTMLInputElement).value)}
                placeholder="默认当前分支"
                autocapitalize="off"
                spellcheck={false}
              />
            </label>
          </div>
        </div>

        {/* Section 2: 团队模板 & 成员角色配置 */}
        <div class="proj-section">
          <div class="proj-section-head">
            <span class="proj-section-title">2. 团队模板与成员角色</span>
            <span class="dim small">已选 {members.length} 名成员</span>
          </div>
          <div class="proj-tpl-row">
            {templates.map((t) => (
              <button
                type="button"
                key={t.id}
                class={`proj-tpl-chip ${selectedTpl === t.id ? 'on' : ''}`}
                title={t.desc}
                onClick={() => applyTemplate(t.id)}
              >
                <b>{t.name}</b>
                <span class="dim">{t.members.length} 人</span>
              </button>
            ))}
            <button
              type="button"
              class={`proj-tpl-chip ${selectedTpl === 'custom' ? 'on' : ''}`}
              onClick={() => applyTemplate('custom')}
            >
              <b>自定义</b>
            </button>
          </div>
          {selectedTpl !== 'custom' && (
            <p class="dim small proj-tpl-desc">{templates.find((t) => t.id === selectedTpl)?.desc}</p>
          )}

          <div class="proj-draft-list">
            {members.map((m) => (
              <div class="proj-draft-card" key={m.uid}>
                <div class="proj-draft-head">
                  <span class={`proj-role-badge role-${m.roleKey}`}>{roleBadge(m.roleKey, roles)}</span>
                  <select
                    class="proj-draft-role"
                    aria-label="角色预设"
                    value={m.roleKey}
                    onChange={(e) => changeMemberRole(m.uid, (e.target as HTMLSelectElement).value as ProjectRoleKey)}
                  >
                    {roles.map((r) => (
                      <option key={r.key} value={r.key}>
                        {r.title}
                      </option>
                    ))}
                  </select>
                  <input
                    class="proj-draft-title"
                    value={m.roleTitle}
                    onInput={(e) => updateMember(m.uid, { roleTitle: (e.target as HTMLInputElement).value })}
                    placeholder="角色名称"
                    maxLength={40}
                    required
                  />
                  <select
                    class="proj-draft-agent"
                    aria-label="Agent 类型"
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
                    class="ghost small-btn proj-draft-del"
                    onClick={() => removeMember(m.uid)}
                    title="移除该成员"
                    aria-label="移除该成员"
                  >
                    ✕
                  </button>
                </div>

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
                      checked={m.useWorktree}
                      onChange={(e) => updateMember(m.uid, { useWorktree: (e.target as HTMLInputElement).checked })}
                    />
                    <span>独立 Worktree 分支</span>
                  </label>
                  <label class="proj-check">
                    <input
                      type="checkbox"
                      checked={m.autoContinue}
                      onChange={(e) => updateMember(m.uid, { autoContinue: (e.target as HTMLInputElement).checked })}
                    />
                    <span>API 报错自动继续 (30m)</span>
                  </label>
                  <button
                    type="button"
                    class="link proj-draft-expand"
                    onClick={() => updateMember(m.uid, { expanded: !m.expanded })}
                  >
                    {m.expanded ? '收起职责 ▲' : '职责/参数 ▼'}
                  </button>
                </div>

                {m.useWorktree && (
                  <input
                    class="proj-draft-branch mono"
                    value={m.worktreeBranch}
                    onInput={(e) => updateMember(m.uid, { worktreeBranch: (e.target as HTMLInputElement).value })}
                    placeholder="Worktree 分支名（可选，留空自动按角色生成）"
                    autocapitalize="off"
                    spellcheck={false}
                  />
                )}

                {!m.expanded && m.duty && (
                  <div class="proj-draft-duty-preview" onClick={() => updateMember(m.uid, { expanded: true })}>
                    {m.duty}
                  </div>
                )}

                {m.expanded && (
                  <div class="proj-draft-more">
                    <label>
                      职责描述
                      <textarea
                        rows={2}
                        value={m.duty}
                        onInput={(e) => updateMember(m.uid, { duty: (e.target as HTMLTextAreaElement).value })}
                        placeholder="描述该角色负责的范围与协作边界"
                      />
                    </label>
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

          <div class="proj-add-bar">
            <span class="dim small">添加角色：</span>
            {QUICK_ADD_ROLES.map((r) => (
              <button type="button" key={r.key} class="chip" onClick={() => addMember(r.key)}>
                {r.label}
              </button>
            ))}
          </div>
        </div>

        {/* Section 3: 协作防跑偏设置 */}
        <div class="proj-guard-box">
          <button type="button" class="proj-guard-toggle" onClick={() => setShowGuards((v) => !v)}>
            <span>3. 协作防跑偏设置</span>
            <span class="dim small">
              熔断 {Number(maxRounds) === 0 ? '不限' : `${maxRounds || 30} 轮`} · PM 巡检{' '}
              {Number(pmHeartbeatMin) > 0 ? `每 ${pmHeartbeatMin} 分钟` : '关闭'} {showGuards ? '▲' : '▼'}
            </span>
          </button>
          {showGuards && (
            <div class="row2 proj-guard-fields">
              <label>
                连续协作熔断上限（0 = 不限）
                <input
                  type="number"
                  min={0}
                  max={999}
                  value={maxRounds}
                  onInput={(e) => setMaxRounds((e.target as HTMLInputElement).value)}
                />
              </label>
              <label>
                PM 定时巡检心跳
                <select value={pmHeartbeatMin} onChange={(e) => setPmHeartbeatMin((e.target as HTMLSelectElement).value)}>
                  {HEARTBEAT_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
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
            {busy ? '正在组建团队并启动会话…' : `创建团队项目（${members.length} 人）`}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------- AddMemberModal (inline helper for ProjectView) ----------------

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
  const [roleKey, setRoleKey] = useState<ProjectRoleKey>('dev');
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

  const onRoleChange = (key: ProjectRoleKey) => {
    setRoleKey(key);
    const preset = roles.find((r) => r.key === key) ?? FALLBACK_ROLES.find((r) => r.key === key);
    if (!preset) return;
    setRoleTitle(
      nextUniqueTitle(
        preset.title,
        existingMembers.map((m) => m.roleTitle),
      ),
    );
    setAgent(preset.defaultAgent);
    setUseWorktree(preset.defaultWorktree);
    setDuty(preset.duty);
  };

  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy) return;
    setErr('');
    if (!roleTitle.trim()) {
      setErr('请填写角色名称');
      return;
    }
    if (mode === 'existing' && !sessionId) {
      setErr('请选择要绑定的已有会话');
      return;
    }
    setBusy(true);
    try {
      let body: Record<string, unknown>;
      if (mode === 'existing') {
        const picked = availableSessions.find((s) => String(s.id) === sessionId);
        body = {
          sessionId: Number(sessionId),
          roleKey,
          roleTitle: roleTitle.trim(),
          duty: duty.trim(),
          agent: picked && picked.agent !== 'bash' ? picked.agent : agent,
        };
      } else {
        body = {
          roleKey,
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
          新建角色会话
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
              <p class="dim small">暂无可绑定的空闲 Agent 会话（已在项目中的会话及 Shell 会话已隐藏）。</p>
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

        <div class="row2">
          <label>
            角色预设
            <select value={roleKey} onChange={(e) => onRoleChange((e.target as HTMLSelectElement).value as ProjectRoleKey)}>
              {roles.map((r) => (
                <option key={r.key} value={r.key}>
                  {r.title}
                </option>
              ))}
            </select>
          </label>
          <label>
            角色名称
            <input
              value={roleTitle}
              onInput={(e) => setRoleTitle((e.target as HTMLInputElement).value)}
              placeholder="如：前端开发 2"
              maxLength={40}
              required
            />
          </label>
        </div>

        {mode === 'new' && (
          <>
            <label>
              Agent 类型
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
                <span>API 报错自动继续 (30m)</span>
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

        <label>
          职责描述
          <textarea
            rows={3}
            value={duty}
            onInput={(e) => setDuty((e.target as HTMLTextAreaElement).value)}
            placeholder="说明该成员的职责范围"
          />
        </label>

        {err && <p class="error">{err}</p>}
        <div class="proj-modal-foot">
          <button type="button" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" class="primary" disabled={busy || (mode === 'existing' && availableSessions.length === 0)}>
            {busy ? '正在加入团队…' : mode === 'existing' ? '绑定并同步上下文' : '创建并加入团队'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------- MemberEditRow (inline helper for Settings tab) ----------------

function MemberEditRow({
  member,
  roles,
  liveStatus,
  onOpenSession,
  onSave,
  onRemove,
}: {
  member: ProjectMemberInfo;
  roles: ProjectRolePreset[];
  liveStatus: Status;
  onOpenSession: (sessionId: number) => void;
  onSave: (memberId: number, patch: { roleKey?: ProjectRoleKey; roleTitle?: string; duty?: string; worktreeBranch?: string }) => Promise<void>;
  onRemove: (member: ProjectMemberInfo) => void;
}) {
  const [roleKey, setRoleKey] = useState<ProjectRoleKey>(member.roleKey);
  const [roleTitle, setRoleTitle] = useState(member.roleTitle);
  const [duty, setDuty] = useState(member.duty);
  const [branch, setBranch] = useState(member.worktreeBranch);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    setRoleKey(member.roleKey);
    setRoleTitle(member.roleTitle);
    setDuty(member.duty);
    setBranch(member.worktreeBranch);
  }, [member.id, member.roleKey, member.roleTitle, member.duty, member.worktreeBranch]);

  const dirty =
    roleKey !== member.roleKey ||
    roleTitle.trim() !== member.roleTitle ||
    duty.trim() !== member.duty ||
    branch.trim() !== member.worktreeBranch;

  const save = async () => {
    if (!roleTitle.trim()) {
      setErr('角色名不能为空');
      return;
    }
    setSaving(true);
    setErr('');
    try {
      await onSave(member.id, {
        roleKey,
        roleTitle: roleTitle.trim(),
        duty: duty.trim(),
        worktreeBranch: branch.trim(),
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
        <span class={`proj-role-badge role-${roleKey}`}>{roleBadge(roleKey, roles)}</span>
        <span class="tag">{AGENT_LABEL[member.agent] ?? member.agent}</span>
        {member.sessionId !== null ? (
          <button type="button" class="link" onClick={() => onOpenSession(member.sessionId!)}>
            会话：{member.sessionName || `#${member.sessionId}`} →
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
          角色预设
          <select value={roleKey} onChange={(e) => setRoleKey((e.target as HTMLSelectElement).value as ProjectRoleKey)}>
            {roles.map((r) => (
              <option key={r.key} value={r.key}>
                {r.title}
              </option>
            ))}
          </select>
        </label>
        <label>
          角色名称
          <input value={roleTitle} onInput={(e) => setRoleTitle((e.target as HTMLInputElement).value)} maxLength={40} />
        </label>
      </div>
      <label>
        Worktree 分支（仅标注）
        <input
          class="mono"
          value={branch}
          onInput={(e) => setBranch((e.target as HTMLInputElement).value)}
          placeholder="未使用 Worktree 可留空"
          autocapitalize="off"
          spellcheck={false}
        />
      </label>
      <label>
        职责描述
        <textarea rows={2} value={duty} onInput={(e) => setDuty((e.target as HTMLTextAreaElement).value)} />
      </label>
      {err && <p class="error small">{err}</p>}
      <div class="proj-member-edit-ops">
        <button type="button" class="primary small-btn" disabled={!dirty || saving} onClick={save}>
          {saving ? '保存中…' : saved ? '已保存 ✓' : '保存成员修改'}
        </button>
        <button type="button" class="danger small-btn" onClick={() => onRemove(member)}>
          移除成员
        </button>
      </div>
    </div>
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
  const [roles, setRoles] = useState<ProjectRolePreset[]>(FALLBACK_ROLES);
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

  // Header status toggle busy
  const [statusBusy, setStatusBusy] = useState(false);

  // Timeline & composer
  const [tlFilter, setTlFilter] = useState<'all' | 'report' | 'event' | 'mail'>('all');
  const [composeMode, setComposeMode] = useState<'broadcast' | 'meeting'>('broadcast');
  const [meetingTitle, setMeetingTitle] = useState('');
  const [composeText, setComposeText] = useState('');
  const [selectedMemberIds, setSelectedMemberIds] = useState<number[]>([]);
  const [urgent, setUrgent] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendErr, setSendErr] = useState('');
  const tlEndRef = useRef<HTMLDivElement | null>(null);
  const tlWrapRef = useRef<HTMLDivElement | null>(null);
  const prevTlLenRef = useRef(0);

  // Task creation
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskDesc, setNewTaskDesc] = useState('');
  const [showTaskDesc, setShowTaskDesc] = useState(false);
  const [newTaskPrio, setNewTaskPrio] = useState<ProjectTaskPriority>('medium');
  const [newTaskAssignee, setNewTaskAssignee] = useState<string>('');
  const [newTaskBranch, setNewTaskBranch] = useState('');
  const [taskBusy, setTaskBusy] = useState(false);
  const [taskErr, setTaskErr] = useState('');
  const [doneCollapsed, setDoneCollapsed] = useState(false);

  // KV info store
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

  // Settings form
  const [cfgName, setCfgName] = useState('');
  const [cfgGoal, setCfgGoal] = useState('');
  const [cfgBaseBranch, setCfgBaseBranch] = useState('');
  const [cfgMaxRounds, setCfgMaxRounds] = useState('30');
  const [cfgHeartbeat, setCfgHeartbeat] = useState('0');
  const [cfgSaving, setCfgSaving] = useState(false);
  const [cfgSaved, setCfgSaved] = useState(false);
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
    setCfgHeartbeat(String(d.pmHeartbeatMin));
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

  // Initial load & projectId change
  useEffect(() => {
    settingsInitIdRef.current = null;
    prevTlLenRef.current = 0;
    setDetail(null);
    setSelectedMemberIds([]);
    setRevealedKvIds([]);
    setKvEditingKey('');
    setKvFilterCat('');
    setKvSearch('');
    load(false);
  }, [projectId, load]);

  // Load role presets for labels/badges
  useEffect(() => {
    let off = false;
    api<{ roles: ProjectRolePreset[] }>('GET', '/_tw/api/projects/presets').then(
      (res) => !off && res.roles?.length && setRoles(res.roles),
      () => {},
    );
    return () => {
      off = true;
    };
  }, []);

  // Poll every 5s while visible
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

  // Live session map for instant status dots & debounced refresh on member session changes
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

  // Timeline ordering & gentle auto-scroll when new entries arrive near bottom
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

  // Prune selectedMemberIds if a member was removed
  useEffect(() => {
    if (!detail) return;
    const valid = new Set(detail.members.map((m) => m.id));
    setSelectedMemberIds((prev) => {
      const next = prev.filter((id) => valid.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [detail]);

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

  const toggleRecipient = (memberId: number) => {
    setSelectedMemberIds((prev) => (prev.includes(memberId) ? prev.filter((id) => id !== memberId) : [...prev, memberId]));
  };

  const sendBroadcast = async (e?: Event) => {
    e?.preventDefault();
    if (!detail || sending) return;
    const text = composeText.trim();
    if (!text) return;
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
          memberIds: selectedMemberIds.length > 0 ? selectedMemberIds : undefined,
          urgent: urgent || undefined,
        },
      );
      if (res.detail) setDetail(res.detail);
      else await load(true);
      setComposeText('');
      if (composeMode === 'meeting') setMeetingTitle('');
      setUrgent(false);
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
      setShowTaskDesc(false);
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

  const resetKvForm = () => {
    setKvKey('');
    setKvValue('');
    setKvNote('');
    setKvSensitive(false);
    setKvEditingKey('');
    setKvErr('');
  };

  const editKvEntry = (entry: ProjectKvEntry) => {
    setKvKey(entry.key);
    setKvCategory(entry.category || '通用');
    setKvValue(entry.value);
    setKvNote(entry.note || '');
    setKvSensitive(entry.sensitive);
    setKvEditingKey(entry.key);
    setKvErr('');
    requestAnimationFrame(() => kvKeyInputRef.current?.focus());
  };

  const saveKvEntry = async (e: Event) => {
    e.preventDefault();
    if (kvBusy) return;
    const key = kvKey.trim();
    const value = kvValue.trim();
    if (!key) {
      setKvErr('请填写条目名称 / Key');
      return;
    }
    if (!value) {
      setKvErr('请填写条目内容 / Value');
      return;
    }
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
      resetKvForm();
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
    if (!cfgName.trim()) {
      setCfgErr('项目名称不能为空');
      return;
    }
    const roundsNum = cfgMaxRounds.trim() === '' ? 30 : Number(cfgMaxRounds.trim());
    if (!Number.isFinite(roundsNum) || roundsNum < 0 || roundsNum > 999) {
      setCfgErr('熔断上限请填写 0 到 999 之间的整数');
      return;
    }
    setCfgSaving(true);
    setCfgErr('');
    try {
      const updated = await api<ProjectDetail>('PATCH', `/_tw/api/projects/${projectId}`, {
        name: cfgName.trim(),
        goal: cfgGoal.trim(),
        baseBranch: cfgBaseBranch.trim(),
        maxRounds: Math.floor(roundsNum),
        pmHeartbeatMin: Number(cfgHeartbeat) || 0,
      });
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
    patch: { roleKey?: ProjectRoleKey; roleTitle?: string; duty?: string; worktreeBranch?: string },
  ) => {
    const updated = await api<ProjectDetail>('PATCH', `/_tw/api/projects/${projectId}/members/${memberId}`, patch);
    setDetail(updated);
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
        <div class="proj-head">
          {narrow && (
            <button type="button" class="icon-btn" onClick={onBack} aria-label="返回">
              <Icon.back />
            </button>
          )}
          <div class="proj-head-main">
            <h2 class="proj-title-text">加载团队项目中…</h2>
          </div>
        </div>
        <div class="proj-empty-state dim">正在拉取项目成员、任务看板与协作时间线…</div>
      </div>
    );
  }

  if (!detail) {
    return (
      <div class="proj-view">
        <div class="proj-head">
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
        </div>
        <div class="proj-empty-state">
          <p class="error">{err || '项目不存在或已被删除'}</p>
        </div>
      </div>
    );
  }

  const isPaused = detail.status === 'paused' || detail.budgetPaused;
  const statusPillClass = detail.budgetPaused ? 'warn' : detail.status === 'paused' ? 'paused' : detail.status === 'archived' ? 'archived' : 'active';
  const statusPillText = detail.budgetPaused ? '触发熔断' : detail.status === 'paused' ? '已暂停' : detail.status === 'archived' ? '已归档' : '协作中';

  const groupedTasks = TASK_GROUPS.map((g) => ({
    ...g,
    items: detail.tasks.filter((t) => t.status === g.status),
  }));

  const kvList = detail.kv ?? [];
  const kvCategories = Array.from(new Set([...KV_CATEGORIES, ...kvList.map((e) => e.category || '通用')]));
  const kvQuery = kvSearch.trim().toLowerCase();
  const filteredKv = kvList.filter((entry) => {
    if (kvFilterCat && (entry.category || '通用') !== kvFilterCat) return false;
    if (!kvQuery) return true;
    return `${entry.key} ${entry.category} ${entry.note} ${entry.sensitive ? '' : entry.value}`.toLowerCase().includes(kvQuery);
  });

  const targetCount = selectedMemberIds.length > 0 ? selectedMemberIds.length : detail.members.length;

  return (
    <div class="proj-view">
      {/* Header */}
      <div class="proj-head">
        {narrow && (
          <button type="button" class="icon-btn" onClick={onBack} aria-label="返回">
            <Icon.back />
          </button>
        )}
        <div class="proj-head-main">
          <div class="proj-head-title">
            <h2 class="proj-title-text">{detail.name}</h2>
            <span class={`proj-status-pill ${statusPillClass}`}>{statusPillText}</span>
            {detail.maxRounds > 0 && (
              <span class="proj-rounds-pill" title="成员间连续协作轮次 / 熔断上限">
                {detail.roundsUsed}/{detail.maxRounds} 轮
              </span>
            )}
          </div>
          <div class="proj-head-sub">
            <span>{detail.hostName}</span>
            <span>·</span>
            <span class="mono" title={detail.cwd}>
              {narrow ? shortPath(detail.cwd) : detail.cwd}
            </span>
            {detail.baseBranch && (
              <>
                <span>·</span>
                <span class="mono">🌿 {detail.baseBranch}</span>
              </>
            )}
          </div>
        </div>

        <div class="proj-head-ops">
          <button
            type="button"
            class={`small-btn ${isPaused ? 'primary' : ''}`}
            disabled={statusBusy}
            onClick={togglePause}
            title={isPaused ? '恢复成员间协作与定时巡检' : '暂停成员间自动消息派发与定时巡检'}
          >
            {statusBusy ? '处理中…' : isPaused ? '▶ 恢复协作' : '⏸ 一键全员暂停'}
          </button>
          <button type="button" class="small-btn" onClick={() => setAddMemberOpen(true)}>
            + 加成员
          </button>
          <button type="button" class="ghost small-btn" onClick={() => load(false)} title="刷新项目状态" aria-label="刷新">
            ↻
          </button>
          <button type="button" class="danger small-btn" onClick={() => setDeleteOpen(true)}>
            删除
          </button>
        </div>
      </div>

      {err && (
        <div class="proj-err-bar">
          <span>{err}</span>
          <button type="button" class="ghost small-btn" onClick={() => setErr('')}>
            ✕
          </button>
        </div>
      )}

      {/* Budget / Pause Banner */}
      {isPaused && (
        <div class={`proj-banner ${detail.budgetPaused ? 'warn' : 'paused'}`}>
          <div class="proj-banner-text">
            {detail.budgetPaused ? (
              <>
                <b>已触发协作熔断（{detail.roundsUsed}/{detail.maxRounds} 轮）</b>：为防止团队跑偏或持续空转，系统已暂停成员间的自动派发。你可以先检查最新进展或单独指导成员，再恢复协作。
              </>
            ) : (
              <>
                <b>项目协作已暂停</b>：成员间消息派发与 PM 定时巡检已暂停，你仍可点击下方成员卡片进入 1v1 对话。
              </>
            )}
          </div>
          <button type="button" class="primary small-btn" disabled={statusBusy} onClick={togglePause}>
            ▶ 恢复协作
          </button>
        </div>
      )}

      {/* Member Strip */}
      <div class="proj-members" aria-label="项目团队成员">
        {detail.members.length === 0 ? (
          <div class="dim small">暂无团队成员，点击右上角「+ 加成员」组建团队。</div>
        ) : (
          detail.members.map((m) => {
            const live = m.sessionId !== null ? sessionMap.get(m.sessionId) : undefined;
            const liveStatus: Status = live?.status ?? m.status;
            const liveAt = live?.activityAt ?? m.activityAt;
            const clickable = m.sessionId !== null;
            return (
              <button
                type="button"
                key={m.id}
                class={`proj-member-card ${liveStatus} ${clickable ? '' : 'unbound'}`}
                onClick={() => clickable && onOpenSession(m.sessionId!)}
                disabled={!clickable}
                title={clickable ? `点击进入 ${m.roleTitle} 的 1v1 对话` : '该成员尚未关联会话'}
              >
                <div class="proj-member-top">
                  <span class={`proj-dot ${liveStatus}`} />
                  <span class={`proj-role-badge role-${m.roleKey}`}>{roleBadge(m.roleKey, roles)}</span>
                  <span class="proj-member-name">{m.roleTitle}</span>
                  <span class="proj-agent-tag">{AGENT_LABEL[m.agent] ?? m.agent}</span>
                </div>
                <div class="proj-member-meta">
                  <span class={`proj-member-state ${liveStatus}`}>{STATUS_LABEL[liveStatus]}</span>
                  {liveAt > 0 && <span class="dim">{ago(liveAt)}</span>}
                  {m.worktreeBranch && (
                    <span class="proj-branch-chip mono" title={`Worktree 分支：${m.worktreeBranch}`}>
                      🌿 {m.worktreeBranch}
                    </span>
                  )}
                  <span class="proj-member-go">{clickable ? '1v1 对话 →' : '未绑定'}</span>
                </div>
              </button>
            );
          })
        )}
      </div>

      {/* Tabs */}
      <div class="proj-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'collab'} class={`proj-tab ${tab === 'collab' ? 'on' : ''}`} onClick={() => setTab('collab')}>
          会议与协作
        </button>
        <button type="button" role="tab" aria-selected={tab === 'tasks'} class={`proj-tab ${tab === 'tasks' ? 'on' : ''}`} onClick={() => setTab('tasks')}>
          任务看板
          {detail.openTasks > 0 && <span class="proj-tab-badge">{detail.openTasks}</span>}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'kv'} class={`proj-tab ${tab === 'kv' ? 'on' : ''}`} onClick={() => setTab('kv')}>
          信息库
          {kvList.length > 0 && <span class="proj-tab-badge">{kvList.length}</span>}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'settings'} class={`proj-tab ${tab === 'settings' ? 'on' : ''}`} onClick={() => setTab('settings')}>
          团队与设置
        </button>
      </div>

      {/* Tab 1: 会议与协作 */}
      {tab === 'collab' && (
        <div class="proj-collab">
          <div class="proj-tl-filters">
            <button type="button" class={`chip ${tlFilter === 'all' ? 'on' : ''}`} onClick={() => setTlFilter('all')}>
              全部（{detail.timeline.length}）
            </button>
            <button type="button" class={`chip ${tlFilter === 'report' ? 'on' : ''}`} onClick={() => setTlFilter('report')}>
              📋 汇报（{detail.timeline.filter((e) => e.kind === 'report').length}）
            </button>
            <button type="button" class={`chip ${tlFilter === 'event' ? 'on' : ''}`} onClick={() => setTlFilter('event')}>
              🤝 会议与通知
            </button>
            <button type="button" class={`chip ${tlFilter === 'mail' ? 'on' : ''}`} onClick={() => setTlFilter('mail')}>
              💬 成员协作
            </button>
          </div>

          <div class="proj-timeline" ref={tlWrapRef}>
            {timeline.length === 0 ? (
              <div class="proj-empty-state dim">
                {detail.timeline.length === 0
                  ? '暂无协作动态。在下方发起群发通知或圆桌会议，团队汇报与成员间的 tw send / tw ask 协作记录都会汇总在这里。'
                  : '当前筛选条件下暂无记录。'}
              </div>
            ) : (
              timeline.map((entry) => <TimelineCard key={entry.key} entry={entry} onOpenSession={onOpenSession} />)
            )}
            <div ref={tlEndRef} />
          </div>

          <form class="proj-composer" onSubmit={sendBroadcast}>
            <div class="proj-composer-top">
              <div class="proj-mode-switch">
                <button
                  type="button"
                  class={`proj-mode-btn ${composeMode === 'broadcast' ? 'on' : ''}`}
                  onClick={() => setComposeMode('broadcast')}
                >
                  📢 群发通知
                </button>
                <button
                  type="button"
                  class={`proj-mode-btn ${composeMode === 'meeting' ? 'on' : ''}`}
                  onClick={() => setComposeMode('meeting')}
                >
                  🤝 发起圆桌会议
                </button>
              </div>
              <div class="proj-rcpt-row">
                <button
                  type="button"
                  class={`chip ${selectedMemberIds.length === 0 ? 'on' : ''}`}
                  onClick={() => setSelectedMemberIds([])}
                >
                  全体成员
                </button>
                {detail.members.map((m) => {
                  const on = selectedMemberIds.includes(m.id);
                  return (
                    <button
                      type="button"
                      key={m.id}
                      class={`chip ${on ? 'on' : ''}`}
                      onClick={() => toggleRecipient(m.id)}
                    >
                      @{m.roleTitle}
                    </button>
                  );
                })}
              </div>
            </div>

            {composeMode === 'meeting' && (
              <input
                class="proj-meeting-title"
                value={meetingTitle}
                onInput={(e) => setMeetingTitle((e.target as HTMLInputElement).value)}
                placeholder="会议议题（可选，例如：接口契约与并行开发分工）"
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
                  ? '输入需要团队共同讨论的议题、上下文和期望输出…（Ctrl/⌘ + Enter 发起）'
                  : '输入要发送给团队的指令或最新同步…（Ctrl/⌘ + Enter 发送）'
              }
            />

            {sendErr && <p class="error small">{sendErr}</p>}

            <div class="proj-composer-foot">
              <label class="proj-check" title="不等成员进入空闲状态，立即插入当前会话">
                <input type="checkbox" checked={urgent} onChange={(e) => setUrgent((e.target as HTMLInputElement).checked)} />
                <span>加急 (--now)</span>
              </label>
              <span class="dim small">
                发送给 {selectedMemberIds.length === 0 ? `全体 ${targetCount} 人` : `已选 ${targetCount} 人`}
              </span>
              <button
                type="submit"
                class="primary small-btn"
                disabled={sending || !composeText.trim() || detail.members.length === 0}
              >
                {sending ? '发送中…' : composeMode === 'meeting' ? '发起会议' : '发送通知'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Tab 2: 任务看板 */}
      {tab === 'tasks' && (
        <div class="proj-tasks">
          <form class="proj-task-create" onSubmit={createTask}>
            <div class="proj-task-create-main">
              <input
                class="proj-task-title-in"
                value={newTaskTitle}
                onInput={(e) => setNewTaskTitle((e.target as HTMLInputElement).value)}
                placeholder="+ 新建任务标题…"
                maxLength={140}
                required
              />
              <select
                aria-label="优先级"
                value={newTaskPrio}
                onChange={(e) => setNewTaskPrio((e.target as HTMLSelectElement).value as ProjectTaskPriority)}
              >
                <option value="high">高优先级</option>
                <option value="medium">中优先级</option>
                <option value="low">低优先级</option>
              </select>
              <select
                aria-label="负责人"
                value={newTaskAssignee}
                onChange={(e) => setNewTaskAssignee((e.target as HTMLSelectElement).value)}
              >
                <option value="">未指派</option>
                {detail.members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.roleTitle}
                  </option>
                ))}
              </select>
              <input
                class="proj-task-branch-in mono"
                value={newTaskBranch}
                onInput={(e) => setNewTaskBranch((e.target as HTMLInputElement).value)}
                placeholder="分支（可选）"
                autocapitalize="off"
                spellcheck={false}
              />
              <button type="button" class="ghost small-btn" onClick={() => setShowTaskDesc((v) => !v)}>
                {showTaskDesc ? '收起描述' : '+ 描述'}
              </button>
              <button type="submit" class="primary small-btn" disabled={taskBusy || !newTaskTitle.trim()}>
                {taskBusy ? '添加中…' : '+ 新建任务'}
              </button>
            </div>
            {showTaskDesc && (
              <textarea
                rows={2}
                value={newTaskDesc}
                onInput={(e) => setNewTaskDesc((e.target as HTMLTextAreaElement).value)}
                placeholder="补充验收标准、依赖说明或上下文（可选）"
              />
            )}
            {taskErr && <p class="error small">{taskErr}</p>}
          </form>

          <div class="proj-task-board">
            {detail.tasks.length === 0 ? (
              <div class="proj-empty-state dim">
                还没有任务。在上方快速新建任务，或者让 PM 拆解目标并自动维护看板。
              </div>
            ) : (
              groupedTasks.map((g) => {
                const isDoneGroup = g.status === 'done';
                const collapsed = isDoneGroup && doneCollapsed;
                return (
                  <section class={`proj-task-group status-${g.status}`} key={g.status}>
                    <div class="proj-task-group-head">
                      <span class={`proj-task-status-dot status-${g.status}`} />
                      <b>{g.label}</b>
                      <span class="proj-task-count">{g.items.length}</span>
                      {isDoneGroup && g.items.length > 0 && (
                        <button type="button" class="link" style="margin-left:auto" onClick={() => setDoneCollapsed((v) => !v)}>
                          {collapsed ? '展开' : '收起'}
                        </button>
                      )}
                    </div>
                    {!collapsed && (
                      <div class="proj-task-list">
                        {g.items.length === 0 ? (
                          <div class="proj-task-empty dim small">暂无</div>
                        ) : (
                          g.items.map((t) => (
                            <div class={`proj-task-card prio-${t.priority}`} key={t.id}>
                              <div class="proj-task-card-top">
                                <span class={`proj-prio ${t.priority}`}>{PRIORITY_LABEL[t.priority]}</span>
                                <span class="proj-task-card-title">{t.title}</span>
                                <span class="dim small proj-task-time">{ago(t.updatedAt)}</span>
                              </div>
                              {t.description && <div class="proj-task-card-desc">{t.description}</div>}
                              <div class="proj-task-meta">
                                {t.branch && <span class="proj-branch-chip mono">🌿 {t.branch}</span>}
                                {t.createdBy && <span class="dim small">由 {t.createdBy} 创建</span>}
                              </div>
                              <div class="proj-task-ops">
                                <select
                                  aria-label="任务状态"
                                  value={t.status}
                                  onChange={(e) =>
                                    updateTask(t.id, { status: (e.target as HTMLSelectElement).value as ProjectTaskStatus })
                                  }
                                >
                                  {TASK_GROUPS.map((opt) => (
                                    <option key={opt.status} value={opt.status}>
                                      {opt.label}
                                    </option>
                                  ))}
                                </select>
                                <select
                                  aria-label="任务负责人"
                                  value={t.assigneeMemberId === null ? '' : String(t.assigneeMemberId)}
                                  onChange={(e) => {
                                    const val = (e.target as HTMLSelectElement).value;
                                    updateTask(t.id, { assigneeMemberId: val ? Number(val) : null });
                                  }}
                                >
                                  <option value="">未指派</option>
                                  {detail.members.map((m) => (
                                    <option key={m.id} value={m.id}>
                                      {m.roleTitle}
                                    </option>
                                  ))}
                                </select>
                                <select
                                  aria-label="任务优先级"
                                  value={t.priority}
                                  onChange={(e) =>
                                    updateTask(t.id, { priority: (e.target as HTMLSelectElement).value as ProjectTaskPriority })
                                  }
                                >
                                  <option value="high">高</option>
                                  <option value="medium">中</option>
                                  <option value="low">低</option>
                                </select>
                                <button
                                  type="button"
                                  class="ghost danger small-btn proj-task-del"
                                  onClick={() => deleteTask(t.id)}
                                  title="删除任务"
                                  aria-label="删除任务"
                                >
                                  ✕
                                </button>
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </section>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Tab 3: 信息库 */}
      {tab === 'kv' && (
        <div class="proj-kv">
          <div class="proj-kv-hint">
            持久化保存 IP、端口、API Key、账号密码、环境约定等关键信息（自动防 Git 提交）；任意成员 <code>/compact</code> 后可直接通过 <code>tw info</code> 或问信息管理员获取。
          </div>

          <form class="proj-kv-form" onSubmit={saveKvEntry}>
            <div class="proj-section-head">
              <span class="proj-section-title">{kvEditingKey ? `更新条目：${kvEditingKey}` : '+ 添加 / 更新信息条目'}</span>
              {kvEditingKey && (
                <button type="button" class="link" onClick={resetKvForm}>
                  取消编辑
                </button>
              )}
            </div>
            <div class="proj-kv-form-row">
              <label>
                名称 / Key
                <input
                  ref={kvKeyInputRef}
                  class="mono"
                  value={kvKey}
                  onInput={(e) => setKvKey((e.target as HTMLInputElement).value)}
                  placeholder="例如：测试机 IP / OPENAI_API_KEY"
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
                placeholder="输入 IP、端口、Token、账号密码、路径或配置片段"
                required
              />
            </label>
            <div class="proj-kv-form-foot">
              <input
                class="proj-kv-note-in"
                value={kvNote}
                onInput={(e) => setKvNote((e.target as HTMLInputElement).value)}
                placeholder="备注说明（可选，如用途、过期时间、使用方式）"
                maxLength={200}
              />
              <label class="proj-check">
                <input
                  type="checkbox"
                  checked={kvSensitive}
                  onChange={(e) => setKvSensitive((e.target as HTMLInputElement).checked)}
                />
                <span>敏感信息（默认隐藏）</span>
              </label>
              <button type="submit" class="primary small-btn" disabled={kvBusy || !kvKey.trim() || !kvValue.trim()}>
                {kvBusy ? '保存中…' : kvEditingKey ? '更新条目' : '保存条目'}
              </button>
            </div>
            {kvErr && <p class="error small">{kvErr}</p>}
          </form>

          {kvList.length > 0 && (
            <div class="proj-kv-toolbar">
              <div class="proj-kv-cats">
                <button type="button" class={`chip ${kvFilterCat === '' ? 'on' : ''}`} onClick={() => setKvFilterCat('')}>
                  全部（{kvList.length}）
                </button>
                {kvCategories
                  .filter((c) => kvList.some((e) => (e.category || '通用') === c))
                  .map((c) => (
                    <button
                      type="button"
                      key={c}
                      class={`chip ${kvFilterCat === c ? 'on' : ''}`}
                      onClick={() => setKvFilterCat(c)}
                    >
                      {c}
                    </button>
                  ))}
              </div>
              <input
                class="proj-kv-search"
                value={kvSearch}
                onInput={(e) => setKvSearch((e.target as HTMLInputElement).value)}
                placeholder="搜索 Key、分类或备注…"
              />
            </div>
          )}

          <div class="proj-kv-list">
            {kvList.length === 0 ? (
              <div class="proj-empty-state dim">
                信息库为空。添加服务器 IP、API Key、账号密码或环境约定，团队成员即可随时通过 <code>tw info</code> 安全读取。
              </div>
            ) : filteredKv.length === 0 ? (
              <div class="proj-empty-state dim">没有匹配当前筛选条件的信息条目。</div>
            ) : (
              filteredKv.map((entry) => {
                const revealed = !entry.sensitive || revealedKvIds.includes(entry.id);
                return (
                  <div class={`proj-kv-item ${entry.sensitive ? 'sensitive' : ''}`} key={entry.id}>
                    <div class="proj-kv-item-head">
                      <span class="proj-kv-cat">{entry.category || '通用'}</span>
                      <b class="proj-kv-key mono">{entry.key}</b>
                      {entry.sensitive && <span class="tag warn">敏感</span>}
                      <div class="proj-kv-item-ops">
                        {entry.sensitive && (
                          <button
                            type="button"
                            class="ghost small-btn"
                            onClick={() => toggleRevealKv(entry.id)}
                          >
                            {revealed ? '隐藏' : '显示'}
                          </button>
                        )}
                        <CopyBtn text={entry.value} title="复制内容" />
                        <button type="button" class="ghost small-btn" onClick={() => editKvEntry(entry)}>
                          编辑
                        </button>
                        <button
                          type="button"
                          class="ghost danger small-btn"
                          onClick={() => deleteKvEntry(entry.id)}
                          title="删除条目"
                          aria-label="删除条目"
                        >
                          删除
                        </button>
                      </div>
                    </div>
                    <div class={`proj-kv-val mono ${revealed ? '' : 'masked'}`}>
                      {revealed ? entry.value : '••••••••••••'}
                    </div>
                    <div class="proj-kv-meta">
                      {entry.note && <span class="proj-kv-note">{entry.note}</span>}
                      <span class="dim small" style="margin-left:auto">
                        {entry.updatedBy ? `${entry.updatedBy} · ` : ''}
                        {relTime(entry.updatedAt)}
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Tab 4: 团队与设置 */}
      {tab === 'settings' && (
        <div class="proj-settings">
          <form class="proj-settings-card" onSubmit={saveSettings}>
            <div class="proj-section-head">
              <h3>项目基本信息与协作护栏</h3>
            </div>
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
                  工作目录（只读）
                  <input class="mono" value={`${detail.hostName} · ${detail.cwd}`} readOnly disabled />
                </label>
              </div>
              <div class="row2">
                <label>
                  连续协作熔断上限（0 = 不限）
                  <input
                    type="number"
                    min={0}
                    max={999}
                    value={cfgMaxRounds}
                    onInput={(e) => setCfgMaxRounds((e.target as HTMLInputElement).value)}
                  />
                </label>
                <label>
                  PM 定时巡检心跳
                  <select value={cfgHeartbeat} onChange={(e) => setCfgHeartbeat((e.target as HTMLSelectElement).value)}>
                    {HEARTBEAT_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {cfgErr && <p class="error small">{cfgErr}</p>}
              <div class="row-actions">
                <button type="submit" class="primary" disabled={cfgSaving}>
                  {cfgSaving ? '保存中…' : cfgSaved ? '已保存 ✓' : '保存项目设置'}
                </button>
              </div>
            </div>
          </form>

          <div class="proj-settings-card">
            <div class="proj-section-head">
              <h3>团队成员（{detail.members.length}）</h3>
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
              确定删除团队项目「<b>{detail.name}</b>」吗？项目的任务看板与会议时间线将被清除。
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
                {deleting ? '删除中…' : '确认删除项目'}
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
        <span>{entry.text || entry.title}</span>
        <span class="dim">{relTime(entry.at)}</span>
      </div>
    );
  }

  if (entry.source === 'mail' || entry.kind === 'mail') {
    return (
      <div class="proj-tl-card kind-mail">
        <div class="proj-tl-head">
          <span class="proj-tl-badge mail">{entry.ask ? '❓ 提问 (ask)' : '💬 协作消息'}</span>
          <span class="proj-tl-route">
            {entry.fromId ? (
              <button type="button" class="proj-tl-link" onClick={() => onOpenSession(entry.fromId!)}>
                {entry.from}
              </button>
            ) : (
              <b>{entry.from}</b>
            )}
            <span class="dim"> → </span>
            {entry.toId ? (
              <button type="button" class="proj-tl-link" onClick={() => onOpenSession(entry.toId!)}>
                {entry.to || '成员'}
              </button>
            ) : (
              <b>{entry.to || '成员'}</b>
            )}
          </span>
          {entry.status && <span class={`tag ${entry.status === 'paused' ? 'warn' : ''}`}>{entry.status}</span>}
          <span class="proj-tl-time">{relTime(entry.at)}</span>
        </div>
        <div class="proj-tl-body">{entry.text}</div>
      </div>
    );
  }

  const badgeMap: Record<string, string> = {
    report: '📋 项目汇报',
    meeting: '🤝 圆桌会议',
    broadcast: '📢 群发通知',
    decision: '📌 决策同步',
  };

  return (
    <div class={`proj-tl-card kind-${entry.kind}`}>
      <div class="proj-tl-head">
        <span class={`proj-tl-badge ${entry.kind}`}>{badgeMap[entry.kind] ?? entry.kind}</span>
        {entry.from && (
          entry.fromId ? (
            <button type="button" class="proj-tl-link" onClick={() => onOpenSession(entry.fromId!)}>
              {entry.from}
            </button>
          ) : (
            <b class="proj-tl-from">{entry.from}</b>
          )
        )}
        {entry.targets && entry.targets.length > 0 && (
          <span class="proj-tl-targets">
            {entry.targets.map((t, idx) => (
              <span class="tag" key={`${t}-${idx}`}>
                @{t}
              </span>
            ))}
          </span>
        )}
        <span class="proj-tl-time">{relTime(entry.at)}</span>
      </div>
      {entry.title && <div class="proj-tl-title">{entry.title}</div>}
      <div class="proj-tl-body">{entry.text}</div>
    </div>
  );
}
