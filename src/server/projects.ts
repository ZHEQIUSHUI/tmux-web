import {
  db,
  freeName,
  q,
  type MailRow,
  type ProjectEventKind,
  type ProjectEventRow,
  type ProjectKvRow,
  type ProjectMemberRow,
  type ProjectRoleKey,
  type ProjectRow,
  type ProjectStatus,
  type ProjectTaskPriority,
  type ProjectTaskRow,
  type ProjectTaskStatus,
  type SessionRow,
  type UserRow,
} from './db.js';
import { ownRoles, saveRole, type OwnRole } from './roles.js';
import { heldFiles, putUpload, withFiles, type HeldFile } from './attach.js';
import { getHost, type Host } from './host.js';
import { config } from './config.js';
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

// ---------- public view types (mirror src/web/api.ts) ----------

export interface ProjectRolePreset {
  key: ProjectRoleKey;
  title: string;
  badge: string;
  defaultAgent: 'agy' | 'claude' | 'codex';
  defaultWorktree: boolean;
  duty: string;
  /** one the person added */
  own?: { id: number; subagents: boolean };
}

export interface ProjectTemplate {
  id: string;
  name: string;
  desc: string;
  members: {
    roleKey: ProjectRoleKey;
    roleTitle: string;
    agent: 'agy' | 'claude' | 'codex';
    useWorktree: boolean;
    /** left out: as the role has it */
    subagents?: boolean;
    worktreeBranch?: string;
    duty: string;
  }[];
}

export interface ProjectMemberInfo {
  id: number;
  projectId: number;
  sessionId: number | null;
  sessionName: string;
  roleKey: ProjectRoleKey;
  /** all its duties, roleKey being the first */
  roleKeys: ProjectRoleKey[];
  roleTitle: string;
  duty: string;
  agent: 'agy' | 'claude' | 'codex';
  args: string;
  worktreeBranch: string;
  subagents: boolean;
  /** the name of the member that took it on; '' if the person did */
  hiredBy: string;
  lead: boolean;
  canStaff: boolean;
  canBroadcast: boolean;
  status: AgentStatus;
  activityAt: number;
  position: number;
}

export interface ProjectTask {
  id: number;
  projectId: number;
  title: string;
  description: string;
  status: ProjectTaskStatus;
  priority: ProjectTaskPriority;
  assigneeMemberId: number | null;
  assigneeTitle: string;
  branch: string;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  /** the plan, as YYYY-MM-DD ('' = none) */
  startOn: string;
  dueOn: string;
  /** 0: not done */
  doneAt: number;
}

export interface ProjectEvent {
  id: number;
  projectId: number;
  kind: ProjectEventKind;
  title: string;
  content: string;
  fromName: string;
  targets: string[];
  createdAt: number;
}

export interface ProjectTimelineEntry {
  key: string;
  source: 'event' | 'mail';
  kind: ProjectEventKind | 'mail';
  title: string;
  from: string;
  fromId?: number | null;
  /** sent by tmux-web itself (instructions, reminders), not by a member */
  system?: boolean;
  to?: string;
  toId?: number | null;
  targets?: string[];
  text: string;
  status?: string;
  ask?: boolean;
  at: number;
}

export interface ProjectKvEntry {
  id: number;
  projectId: number;
  key: string;
  value: string;
  category: string;
  note: string;
  sensitive: boolean;
  updatedBy: string;
  updatedAt: number;
}

export interface ProjectSummary {
  id: number;
  name: string;
  goal: string;
  hostId: number;
  hostName: string;
  cwd: string;
  baseBranch: string;
  folderId: number | null;
  status: ProjectStatus;
  maxRounds: number;
  devLimit: number;
  createdAt: number;
  updatedAt: number;
  memberCount: number;
  busyCount: number;
  waitingCount: number;
  openTasks: number;
  doneTasks: number;
  taskCounts: Record<ProjectTaskStatus, number>;
  /** where it stands, in the lead's words */
  stage: string;
  members: { id: number; sessionId: number | null; roleKey: ProjectRoleKey; roleTitle: string; lead: boolean; status: AgentStatus; agent: ProjectMemberRow['agent']; task: string }[];
}

export interface ProjectDetail extends Omit<ProjectSummary, 'members'> {
  members: ProjectMemberInfo[];
  tasks: ProjectTask[];
  kv: ProjectKvEntry[];
  timeline: ProjectTimelineEntry[];
  /** kept by the lead (`tw board set`) */
  board: ProjectBoard | null;
  roundsUsed: number;
  budgetPaused: boolean;
}

export interface ProjectBoard {
  /** where the whole thing is heading, in a sentence */
  aim: string;
  stage: string;
  now: string;
  next: string;
  risk: string;
  /** what the board is made of, in order: BOARD_PARTS and names of blocks; the lead picks what suits the project */
  show: string[];
  /** the lead's own: figures, tables, lists, in Markdown */
  blocks: { name: string; text: string }[];
  by: string;
  at: number;
}
/** the parts that draw themselves */
const BOARD_PARTS = ['概况', '任务', '甘特图'];
const BOARD_ZH = { aim: '总体方向', stage: '当前阶段', now: '进展', next: '下一步', risk: '风险与阻塞' } as const;
function boardOf(proj: ProjectRow): ProjectBoard | null {
  try {
    return proj.board ? { aim: '', show: ['概况', '任务'], blocks: [], ...(JSON.parse(proj.board) as Partial<ProjectBoard>) } as ProjectBoard : null;
  } catch {
    return null;
  }
}
const boardLines = (b: ProjectBoard) => [
  ...(Object.keys(BOARD_ZH) as (keyof typeof BOARD_ZH)[]).filter((k) => b[k]).map((k) => `${BOARD_ZH[k]}：${b[k]}`),
  ...b.blocks.map((x) => `${x.name}：\n${x.text}`),
];

// ---------- presets & templates ----------

export const ROLE_PRESETS: ProjectRolePreset[] = [
  {
    key: 'pm',
    title: '项目/产品经理',
    badge: 'PM',
    defaultAgent: 'agy',
    defaultWorktree: false,
    duty: '负责需求拆解、进度统筹、看板维护（tw task）、风险预警与向用户阶段性汇报（tw report）。原则上不直接修改业务代码，而是协调开发与测试、组织讨论收敛方案，并确保每项任务都有明确验收标准。',
  },
  {
    key: 'architect',
    title: '架构师/Reviewer',
    badge: '架构',
    defaultAgent: 'claude',
    defaultWorktree: false,
    duty: '负责系统架构设计、关键接口契约、代码 Review 与技术方案把关。发现高风险设计或潜在缺陷时，通过 tw send 给出可执行修改建议，必要时通过 tw broadcast 同步技术规范。',
  },
  {
    key: 'dev',
    title: '开发工程师',
    badge: '开发',
    defaultAgent: 'claude',
    defaultWorktree: true,
    duty: '负责在独立 Git Worktree 分支上按任务看板实现功能与修复缺陷。开工前确认需求与接口契约，完成后自测并更新任务状态为 review，主动通过 tw send 通知架构师/QA 验收。',
  },
  {
    key: 'qa',
    title: '测试工程师',
    badge: '测试',
    defaultAgent: 'codex',
    defaultWorktree: false,
    duty: '负责编写测试用例、执行回归验证、复现并定位 Bug。验收通过后通过 tw task done 结单并告知主联系人；发现缺陷时附带复现步骤与关键日志通过 tw send 反馈给对应开发。',
  },
  {
    key: 'ui',
    title: 'UI/交互体验',
    badge: 'UI',
    defaultAgent: 'agy',
    defaultWorktree: true,
    duty: '负责前端页面结构、视觉层次、交互细节与响应式体验打磨，在独立分支完成实现并确保构建与样式无回归，完成后通知 QA 与主联系人验收。',
  },
  {
    key: 'ops',
    title: '运维/实验监控',
    badge: '运维',
    defaultAgent: 'codex',
    defaultWorktree: false,
    duty: '负责构建部署、环境配置、训练/实验任务监控、日志与资源排查。发现异常指标、OOM 或失败任务时第一时间定位原因并通过 tw send 通知相关成员与主联系人。',
  },
  {
    key: 'research',
    title: '调研员',
    badge: '调研',
    defaultAgent: 'agy',
    defaultWorktree: false,
    duty: '负责资料检索、竞品/文献分析、技术选型对比与实验方案调研，将结构化结论沉淀到项目文档并通过 tw send 同步给主联系人与架构师。',
  },
  {
    key: 'info',
    title: '信息管理员',
    badge: '信息库',
    defaultAgent: 'agy',
    defaultWorktree: false,
    duty: '负责维护项目的关键持久化信息（IP、端口、主机名、API Key/Token、账号密码、环境路径、接口约定与踩坑记录），通过 tw info set/get/list/del 及时沉淀到项目信息库；当其他成员经历 /compact 或重启丢失上下文时，快速准确地回复他们的查询，并提醒团队不要把密钥提交到 Git。',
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
    defaultAgent: 'agy',
    defaultWorktree: false,
    duty: '按项目目标与分配的任务协作推进工作，使用 tw team 查看队友、tw task 更新进度、tw info 查阅项目共享信息，遇到阻塞及时通过 tw send 同步主联系人。',
  },
];

const presetByKey = new Map<ProjectRoleKey, ProjectRolePreset>(ROLE_PRESETS.map((r) => [r.key, r]));
const presetDuty = (key: ProjectRoleKey) => presetByKey.get(key)!.duty;
const presetOfOwn = (r: OwnRole): ProjectRolePreset => ({ key: r.name, title: r.name, badge: r.name, defaultAgent: r.agent, defaultWorktree: !!r.worktree, duty: r.duty, own: { id: r.id, subagents: !!r.subagents } });
/** The built-in duties and those the person added; 'custom' (none of them) comes last. */
const presetsFor = (ownerId: number): ProjectRolePreset[] => [...ROLE_PRESETS.filter((r) => r.key !== 'custom'), ...ownRoles(ownerId).map(presetOfOwn), presetByKey.get('custom')!];

/** What every team lead owes the person: added to that role's duty in the templates below. */
const LEAD =
  '用 tw task 维护看板，自己不抢开发的活。有阶段结果、受阻或需要用户拿主意时，主动用 tw report 汇报，不等用户来问：先说结论，再说依据和下一步，用平常话，分清已验证和推测。公开发布、删除数据、占用共用设备前先征得用户同意。';

// No branch names here: left out, each project gets its own, so a second project in the same repository doesn't collide.
export const PROJECT_TEMPLATES: ProjectTemplate[] = [
  {
    id: 'auto',
    name: '自动组队',
    desc: '只有一个负责人，你给目标就行：要加开发、测试还是信息管理，叫什么名字，都由它按任务决定，做完自己裁掉。也可以直接跟它说「加个测试」',
    members: [
      { roleKey: 'pm', roleTitle: '负责人', agent: 'claude', useWorktree: false, duty: `用户只给目标，团队由你组建和管理：先看清目标和工作目录的现状，拆出任务和验收标准，再决定要不要加人、加哪几种人。开发做完由你安排独立验证，再合并各自的分支，合并后确认能用；做完的人及时裁掉。${LEAD}` },
    ],
  },
  {
    id: 'infer-backend',
    name: '推理后端优化组',
    desc: '负责人 + 算子开发 + 图优化与调度 + 独立验证 + 板端实测，适合 NPU/GPU 后端、算子和性能优化',
    members: [
        { roleKey: 'pm', roleTitle: '技术负责人', agent: 'claude', useWorktree: false, duty: `负责定目标和优先级：先看性能数据里最大的瓶颈，再拆成可以单独验证的小任务分给开发；决定哪些提交可以合入。验证没有通过、或者没有说明覆盖范围的提交不合入。${LEAD}` },
        { roleKey: 'dev', roleTitle: '算子开发', agent: 'claude', useWorktree: true, duty: '负责算子实现、量化格式和指令生成。每次提交只做一件事，提交后用 tw send 告诉「独立验证」：提交号、改了什么、预期影响哪些模型、有没有新开关。收到不通过时先复现再改，不靠放宽标准过关。' },
        { roleKey: 'dev', roleTitle: '图优化与调度', agent: 'claude', useWorktree: true, duty: '负责融合、切分、内存规划和运行时调度，减少启动次数和搬运。改动前先记下当前的计划和耗时作基线，提交说明里写清改动前后的差别。与「算子开发」改到同一个文件时先互相打招呼。' },
        { roleKey: 'qa', roleTitle: '独立验证', agent: 'codex', useWorktree: false, duty: '只验证，不改业务代码。每个提交编一个号，跑单元测试、数值对比和计划对比，用固定格式回复：第几号、提交号、通过或不通过、与上一号的差别、哪些没有覆盖。只要有一项退步就算不通过，并附上能复现的命令。自己另写检查办法，不照搬开发的结论。' },
        { roleKey: 'ops', roleTitle: '板端实测', agent: 'codex', useWorktree: false, duty: '负责在真实设备上跑速度、内存和精度。同一块板同一时间只跑一个测试，先确认没有别人在用；每个数字都带上提交号、模型、参数和重复次数，波动大的要多跑几次。结果只记实测值，推算的要标明。长时间任务放后台，跑完主动通知。' },
    ],
  },
  {
    id: 'model-port',
    name: '模型移植发布组',
    desc: '负责人 + 转换量化 + 上板验证 + 文档发布，适合把开源模型转换、测试并发布到模型仓库',
    members: [
        { roleKey: 'pm', roleTitle: '移植负责人', agent: 'claude', useWorktree: false, duty: `负责确定要支持哪些模型和精度、每个模型的验收标准，并用看板逐个跟踪：下载、转换、验证、发布。${LEAD}` },
        { roleKey: 'dev', roleTitle: '转换与量化', agent: 'claude', useWorktree: true, duty: '负责下载权重、转换格式、量化和写转换脚本。下载前先查剩余空间，大文件只留一份，不重复复制；转换命令写成可以重跑的脚本，并记录原始模型版本和文件校验值。' },
        { roleKey: 'qa', roleTitle: '上板验证', agent: 'codex', useWorktree: false, duty: '负责在目标设备上验证：能不能加载、输出是否正常、与原始模型的精度差多少、首字延迟、生成速度和内存占用。多模态模型要单独测图片。每个模型给出通过或不通过，附测试命令。' },
        { roleKey: 'info', roleTitle: '文档与发布', agent: 'claude', useWorktree: false, duty: '负责模型说明、使用步骤和上传。说明里的数字只用「上板验证」给出的实测值，步骤要自己从头跑通一遍。上传前列出文件清单、仓库名、公开还是私有，经负责人转用户确认后再传；上传后核对文件是否齐全。不把密钥写进文件。' },
    ],
  },
  {
    id: 'multi-app',
    name: '多端应用组',
    desc: '负责人 + 服务端与网页 + 手机与桌面端 + 界面体验 + 真机验收，适合网页、iPhone、安卓、Mac/Windows 一起做',
    members: [
        { roleKey: 'pm', roleTitle: '产品负责人', agent: 'claude', useWorktree: false, duty: `负责把用户的一句话需求整理成具体改动，并确认各端是否都要做；每次更新写清哪些端已经更新、用户需要做什么（刷新网页还是重装应用）。${LEAD}` },
        { roleKey: 'dev', roleTitle: '服务端与网页', agent: 'claude', useWorktree: true, duty: '负责服务端接口、数据和网页。改接口时保持旧版应用还能用，并把变化用 tw send 告诉「手机与桌面端」。不在真实数据上试验，测试用单独的空数据目录。' },
        { roleKey: 'dev', roleTitle: '手机与桌面端', agent: 'claude', useWorktree: true, duty: '负责 iPhone、安卓、Mac 和 Windows 应用，以及打包、签名和自动更新。各端行为保持一致；注意断网、切换网络、切到后台再回来、重新打开应用这几种情况，不能要求用户反复登录。' },
        { roleKey: 'ui', roleTitle: '界面体验', agent: 'agy', useWorktree: true, duty: '负责布局、动效、深浅色和手机适配。少占地方、不抢眼、不挡内容；每次改动都在手机宽度和电脑宽度、浅色和深色下各看一遍，附截图。重要的界面先给方案再动手。' },
        { roleKey: 'qa', roleTitle: '真机验收', agent: 'codex', useWorktree: false, duty: '负责按用户的实际用法验收：真的打开、点击、滚动、切换，而不只是跑自动测试。优先测上次出过问题的地方。汇报时分清哪些亲自试过、哪些只看了代码、哪些没有设备测不了。' },
    ],
  },
  {
    id: 'vision-lab',
    name: '视觉算法研究组',
    desc: '负责人 + 调研 + 数据 + 训练 + 评测，适合检测、分割、三维重建等从选型到部署',
    members: [
        { roleKey: 'pm', roleTitle: '研究负责人', agent: 'claude', useWorktree: false, duty: `负责定问题、指标和最低要求，先用小规模试验筛掉不行的路线，再投入长时间训练。每轮实验写清：为什么做、结果如何、下一步。${LEAD}` },
        { roleKey: 'research', roleTitle: '论文与开源调研', agent: 'agy', useWorktree: false, duty: '负责查找论文、开源项目和公开数据集。每个方案列出：效果、速度、硬件要求、许可证能否商用、代码和权重是否真的放出来了，并附链接。分清论文自称的和别人复现的，最后给一个推荐。' },
        { roleKey: 'info', roleTitle: '数据工程', agent: 'claude', useWorktree: false, subagents: true, duty: '负责数据收集、清洗、标注检查和划分。训练、验证、测试之间不能有重复或同一场景的图片；记录来源、许可证和数量。改动数据集就换版本号，不覆盖旧版。' },
        { roleKey: 'dev', roleTitle: '训练与部署', agent: 'claude', useWorktree: true, duty: '负责模型实现、训练、导出和端上部署。开跑前确认显卡没有别人在用、磁盘够用，先小规模跑通再正式训练；每次实验保存配置和随机种子，长任务放后台，异常时尽早停下。' },
        { roleKey: 'qa', roleTitle: '独立评测', agent: 'codex', useWorktree: false, duty: '负责用固定的测试集和自己的评测脚本复核结果，不直接采用训练日志里的数字。除了总分，还要看难例、误报和漏报，并给出有代表性的失败图片；导出和量化后的模型要重新测一遍。' },
    ],
  },
  {
    id: 'parity',
    name: '对标复刻组',
    desc: '负责人 + 功能对标 + 两名开发 + 对照测试，适合参照成熟软件补齐功能和算子',
    members: [
        { roleKey: 'pm', roleTitle: '复刻负责人', agent: 'claude', useWorktree: false, duty: `负责维护差距清单：已有、部分有、缺失，按实际用处排先后，不追求数量。每一项写明做到什么程度算完成。${LEAD}` },
        { roleKey: 'research', roleTitle: '功能对标', agent: 'agy', useWorktree: false, duty: '负责根据公开文档、手册和教程整理对方的功能、参数、默认值和边界行为，附出处。只参考公开资料，不反编译、不抄代码和素材。查不到的标明「未知」，不猜。' },
        { roleKey: 'dev', roleTitle: '算法开发', agent: 'claude', useWorktree: true, duty: '负责算子和核心算法。参数名和行为按对标结果实现，与对方不同的地方写明原因；附带最小示例和测试，注意精度、速度和异常输入。' },
        { roleKey: 'ui', roleTitle: '界面与流程', agent: 'claude', useWorktree: true, duty: '负责流程编辑、参数面板、结果显示和示例工程，让没看过文档的人也能用起来。界面自己设计，不照搬对方的外观。' },
        { roleKey: 'qa', roleTitle: '对照测试', agent: 'codex', useWorktree: false, duty: '负责用同一批图片和参数对照结果：位置、尺寸、分数和耗时差多少，容差是多少。覆盖正常、模糊、反光、空图等情况，逐项给出通过或不通过，更新差距清单。' },
    ],
  },
  {
    id: 'article',
    name: '技术文章组',
    desc: '主编 + 数据核对 + 配图视频，适合公众号、知乎文章和效果展示，不需要代码仓库',
    members: [
        { roleKey: 'pm', roleTitle: '主编', agent: 'claude', useWorktree: false, duty: `负责定读者、标题、结构并亲自写稿。先讲读者能得到什么，再讲怎么做到；语言自然，不堆术语、不写空话。公众号和知乎的格式限制不同，分别给出可以直接粘贴的版本。用户或领导给了修改意见时，按意见改，不自己加内容。${LEAD}` },
        { roleKey: 'research', roleTitle: '数据核对', agent: 'codex', useWorktree: false, duty: '负责核对文中每个数字、型号、对比和链接：找到出处或实测记录，说明测试条件。没有依据的要求删掉或改成准确说法，拿不准的列给主编。同时检查有没有写进内部地址、未公开的型号或密钥。' },
        { roleKey: 'ui', roleTitle: '配图与视频', agent: 'agy', useWorktree: false, duty: '负责截图、动图、对比图和视频剪辑。素材用真实运行结果，不造假；控制文件大小，动图优先用 GIF，手机上也要看得清。每个素材注明放在哪一段、配什么说明。' },
    ],
  },
  {
    id: 'lean3',
    name: '精简 3 人组',
    desc: '项目经理 + 开发 + 测试，适合日常中小型功能迭代与快速闭环',
    members: [
      { roleKey: 'pm', roleTitle: '项目经理', agent: 'agy', useWorktree: false, duty: presetDuty('pm') },
      { roleKey: 'dev', roleTitle: '开发工程师', agent: 'claude', useWorktree: true, worktreeBranch: 'feat/dev', duty: presetDuty('dev') },
      { roleKey: 'qa', roleTitle: '测试工程师', agent: 'codex', useWorktree: false, duty: presetDuty('qa') },
    ],
  },
  {
    id: 'fullstack5',
    name: '全栈研发组',
    desc: '项目经理 + 架构师 + 前端开发 + 后端开发 + QA + 信息管理员，适合完整产品研发',
    members: [
      { roleKey: 'pm', roleTitle: '项目经理', agent: 'agy', useWorktree: false, duty: presetDuty('pm') },
      { roleKey: 'architect', roleTitle: '架构师', agent: 'claude', useWorktree: false, duty: presetDuty('architect') },
      { roleKey: 'ui', roleTitle: '前端开发', agent: 'agy', useWorktree: true, worktreeBranch: 'feat/frontend', duty: presetDuty('ui') },
      { roleKey: 'dev', roleTitle: '后端开发', agent: 'claude', useWorktree: true, worktreeBranch: 'feat/backend', duty: presetDuty('dev') },
      { roleKey: 'qa', roleTitle: '测试工程师', agent: 'codex', useWorktree: false, duty: presetDuty('qa') },
      { roleKey: 'info', roleTitle: '信息管理员', agent: 'agy', useWorktree: false, duty: presetDuty('info') },
    ],
  },
  {
    id: 'ml-lab',
    name: '模型/实验研发组',
    desc: '项目经理 + 算法开发 + 实验监控 + 调研员 + 信息管理员，适合训练调优与算法迭代',
    members: [
      { roleKey: 'pm', roleTitle: '实验统筹', agent: 'agy', useWorktree: false, duty: presetDuty('pm') },
      { roleKey: 'dev', roleTitle: '算法开发', agent: 'claude', useWorktree: true, worktreeBranch: 'exp/algo', duty: presetDuty('dev') },
      { roleKey: 'ops', roleTitle: '实验监控', agent: 'codex', useWorktree: false, duty: presetDuty('ops') },
      { roleKey: 'research', roleTitle: '调研员', agent: 'agy', useWorktree: false, duty: presetDuty('research') },
      { roleKey: 'info', roleTitle: '信息管理员', agent: 'agy', useWorktree: false, duty: presetDuty('info') },
    ],
  },
  {
    id: 'custom',
    name: '自定义空白团队',
    desc: '从空白开始，自由挑选角色、模型与 Worktree 配置',
    members: [],
  },
];

/** `projectId`: the duties its owner has, which are the ones that count there. */
export function getProjectPresets(user?: UserRow, projectId?: number) {
  const owner = user && projectId ? projectFor(user, projectId).owner_id : user?.id;
  return { roles: owner ? presetsFor(owner) : ROLE_PRESETS, templates: PROJECT_TEMPLATES, mine: owner === user?.id };
}

// ---------- testability hooks ----------

const PROGRAMS = ['claude', 'codex', 'agy'] as const;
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
let sessionOps = { ...defaultSessionOps };

/** Test-only hook to avoid spawning real tmux processes in unit tests. */
export function setProjectSessionOpsForTest(overrides?: Partial<typeof defaultSessionOps>) {
  sessionOps = overrides ? { ...defaultSessionOps, ...overrides } : { ...defaultSessionOps };
}

// ---------- may a member start subagents ----------

/** What takes the tools for it away. AGY has no such option: it is only told (see SUBAGENT_RULE). */
const NO_SUBAGENTS: Partial<Record<string, string>> = {
  claude: '--disallowedTools Agent,Task,Workflow',
  codex: '--disable multi_agent --disable multi_agent_v2',
};
const SUBAGENT_RULE = '用户不允许你开子 Agent（包括工作流和蜂群一类会再开 agent 的工具）：自己做，或者用 tw 找队友';

/** The same start options, with subagents allowed or not. */
export function argsWithSubagents(agent: string, args: string, allowed: boolean): string {
  const flag = NO_SUBAGENTS[agent];
  if (!flag) return args;
  const rest = ` ${args.trim().replace(/\s+/g, ' ')} `.replace(` ${flag} `, ' ').trim();
  if (allowed) return rest;
  // no options of its own means the server's defaults, which would no longer apply
  return `${rest || (agent === 'codex' ? config.codexArgs.trim() : '')} ${flag}`.trim();
}

/** The duties by name; the key 'custom' stands for none of them. */
const DUTY_ZH: Record<ProjectRoleKey, string> = { pm: '项目管理', architect: '架构', dev: '开发', qa: '测试', ui: '界面', ops: '运维', research: '调研', info: '信息管理', release: '发布', custom: '自定义' };
const rolesOf = (m: ProjectMemberRow): ProjectRoleKey[] => (m.role_keys ? (m.role_keys.split(',') as ProjectRoleKey[]) : [m.role_key]);
const dutiesOf = (m: ProjectMemberRow) => rolesOf(m).map((k) => DUTY_ZH[k] ?? k).join('、');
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

/** Whom the person's messages go to by default and who answers for the team: one that can be reached. */
export const leadOf = <T extends ProjectMemberRow>(members: T[]): T | undefined => {
  const here = members.filter((m) => m.session_id !== null);
  return here.find((m) => m.is_lead) ?? here.find((m) => rolesOf(m).includes('pm')) ?? here[0];
};
/** Who keeps the information board: the first with that duty. */
const keeperOf = <T extends ProjectMemberRow>(members: T[]): T | undefined => members.find((m) => m.session_id !== null && rolesOf(m).includes('info'));
/** There is always one: after it left, the next in line. */
function ensureLead(projectId: number) {
  const members = q.projectMembers.all(projectId);
  if (members.length && !members.some((m) => m.is_lead)) q.setProjectLead.run((leadOf(members) ?? members[0]).id, projectId);
}

/** What a member may take on; not another manager. */
const HIREABLE: ProjectRoleKey[] = ['dev', 'ui', 'qa', 'ops', 'research', 'info', 'architect', 'release'];
const ROLE_WORDS: Record<string, ProjectRoleKey> = { 前端: 'ui', 信息: 'info', 信息管理员: 'info', 架构师: 'architect', 开发员: 'dev', 开发人员: 'dev', 监控: 'ops', 发布管理员: 'release', 发布管理: 'release', 发布工作: 'release', 信息管理工作: 'info', 设计: 'ui', 后端: 'dev', 算法: 'dev', 验证: 'qa' };
/** Adds or changes a duty of the person's own. */
export const saveOwnRole = (user: UserRow, b: Record<string, unknown>, id?: unknown) =>
  presetOfOwn(saveRole(user, b, (n) => VALID_ROLES.has(n.toLowerCase()) || Object.values(DUTY_ZH).includes(n), id));
/** How many the members may have taken on at a time, in the whole team. */
const devLimitOf = (proj: ProjectRow) => proj.dev_limit || 5;

/** These coordinate and keep records rather than build: no subagents unless the person allows it. */
const COORDINATORS = new Set<ProjectRoleKey>(['pm', 'info', 'release']);

function maySpawn(m: ProjectMemberRow, sess: SessionRow | undefined): boolean {
  const flag = NO_SUBAGENTS[m.agent];
  return flag && sess ? !` ${sess.args} `.includes(` ${flag} `) : !!m.subagents;
}

// ---------- validation & formatting helpers ----------

const VALID_ROLES = new Set<ProjectRoleKey>(['pm', 'architect', 'dev', 'qa', 'ui', 'ops', 'research', 'info', 'release', 'custom']);
const VALID_AGENTS = new Set<'agy' | 'claude' | 'codex'>(['agy', 'claude', 'codex']);
const VALID_STATUSES = new Set<ProjectStatus>(['active', 'paused', 'archived']);
const VALID_TASK_STATUSES = new Set<ProjectTaskStatus>(['todo', 'doing', 'review', 'blocked', 'done']);
const VALID_TASK_PRIORITIES = new Set<ProjectTaskPriority>(['high', 'medium', 'low']);

const STATUS_ZH: Record<string, string> = {
  idle: '空闲',
  busy: '运行中',
  waiting: '等用户确认',
  offline: '离线',
  dead: '已结束',
  starting: '启动中',
};

const TASK_STATUS_ZH: Record<ProjectTaskStatus, string> = {
  todo: '待办',
  doing: '进行中',
  review: '待验收',
  blocked: '阻塞',
  done: '已完成',
};

const TASK_PRIORITY_ZH: Record<ProjectTaskPriority, string> = {
  high: '高',
  medium: '中',
  low: '低',
};

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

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

function formatTask(t: ProjectTaskRow, memberTitles: Map<number, string>): ProjectTask {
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

function formatKv(r: ProjectKvRow): ProjectKvEntry {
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

function maskSecret(v: string): string {
  if (v.length <= 6) return '******';
  return `${v.slice(0, 2)}***${v.slice(-2)}`;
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
const BY_MEMBER = '成员';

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

// ---------- onboarding prompt builder ----------

/** What a member may do and whom it answers to: in its instructions, and again when the documents changed. */
function permsOf(proj: ProjectRow, m: ProjectMemberRow, members: ProjectMemberRow[]): [string, string][] {
  const lead = leadOf(members);
  const keeper = keeperOf(members);
  // releases: whoever has the duty, else the lead
  const releaser = members.find((x) => x.session_id !== null && rolesOf(x).includes('release')) ?? lead;
  return [
    [
      'contact',
      lead && lead.id !== m.id
        ? `- 主联系人（PM）是「${lead.role_title}」：进展和问题告诉它，由它统一向用户汇报`
        : '- 你是主联系人（PM）：用户的消息默认发给你，日常进展由你汇总后用 tw report 向用户汇报',
    ],
    ...(!lead || lead.id === m.id
      ? ([
          ['lead', '- 用户没有找你说话时，你的本职是把住项目的总体方向，并让项目看板始终和实际一致。队友来消息、任务有变化时，先看看板要不要改，再安排下一步；发现大家做的事偏离目标，及时拉回来，要改方向先问用户'],
          ['board', `- 看板由你维护，用户随时会看：任务用 tw task 建好并指派给具体的人，开始、受阻、完成时及时改状态；概况有变化就更新：\`~/.local/bin/tw board set --aim "总体方向" --stage "当前阶段" --now "进展" --next "下一步" --risk "风险，没有就写无"\`，只写要改的几项，每项一句话，30 字以内，写给用户看，不要堆技术细节。一两步就能做完的小事不用建任务`],
          ['parts', `- 看板放哪些内容由你按项目决定，挑用户最该看到的，不要什么都放：\`~/.local/bin/tw board set --show "概况,任务"\` 选择显示哪几块和先后，自带的有概况、任务、甘特图；还可以自己加一块：\`~/.local/bin/tw board add "测速结果" "内容"\`（可用 Markdown 的表格、列表，再次 add 就是更新，\`tw board del "测速结果"\` 拿掉）。甘特图不是必要的，有明确工期、多项任务并行时才放；放了就给任务排日期并跟着实际改：\`~/.local/bin/tw task update <id> --start 01-05 --due 01-08\``],
        ] as [string, string][])
      : []),
    ...(!lead || lead.id === m.id ? ([['alarm', ALARMS], ['every', EVERY], ['cond', ON_COND]] as [string, string][]) : []),
    ...(keeper?.id === m.id
      ? [['info', KEEPS_INFO] as [string, string]]
      : keeper
        ? [['info', `- 信息看板由「${keeper.role_title}」维护：得到新的地址、账号、约定时直接用 tw info set 记下，不用专门发消息告诉它；要查先看 tw info list`] as [string, string]]
        : !lead || lead.id === m.id
          ? [['info', '- 现在没有信息管理员：重要的地址、账号、约定由你用 tw info set 记进信息看板'] as [string, string]]
          : []),
    ...((keeper ?? lead)?.id === m.id ? [['docs', KEEPS_DOCS] as [string, string]] : []),
    ...(releaser?.id === m.id || rolesOf(m).includes('release')
      ? [['release', RELEASES] as [string, string]]
      : releaser && lead?.id === m.id
        ? [['release', `- 发布由「${releaser.role_title}」负责：要发布时把已验证的提交号和改动告诉它，不用自己发`] as [string, string]]
        : []),
    [
      'role',
      `- 职责有变化要登记，用户在设置里看的就是它：用户让你兼任或不再担任某项职责时，用 \`~/.local/bin/tw role "成员名" --add 发布\`（去掉用 --del）${m.can_staff ? '；用户让你安排别人兼任时也用它，只口头告诉对方不算' : ''}`,
    ],
    ...(m.can_staff ? [['staff', `- 可以增减人员：${staffingRule(devLimitOf(proj), ownRoles(proj.owner_id))}`] as [string, string]] : []),
    ...(m.can_broadcast ? [['broadcast', '- 可以全员广播：`~/.local/bin/tw broadcast "内容"`，每人都要花一份额度，少用'] as [string, string]] : []),
  ];
}

/**
 * What members are told of how things work, by its version: raise one when the thing itself changed and they
 * should hear of it again. Saying it in other words is no reason to.
 */
const FEATURES: Record<string, number> = { lead: 1, board: 1, parts: 1, docs: 1, broadcast: 1, alarm: 1, every: 1, cond: 1, tidy: 1 };
const versionsOf = (parts: string[]) => Object.fromEntries(parts.filter((k) => FEATURES[k]).map((k) => [`${k}#v`, String(FEATURES[k])]));
/** Has it been told of this, as it is now? Noted without a version: that was the first. */
const knows = (was: Record<string, string>, k: string) => (was[k] || was[`${k}#v`] ? Number(was[`${k}#v`] ?? 1) >= FEATURES[k] : false);

/** All a member is told about its place, by part: noted as `told`, so that later only what changed is sent. */
const briefOf = (proj: ProjectRow, m: ProjectMemberRow, members: ProjectMemberRow[]): Record<string, string> => ({
  goal: proj.goal,
  name: `${m.role_title}（${dutiesOf(m)}）`,
  duty: m.duty,
  ...(m.worktree_branch ? { branch: `- 你的专属 Git Worktree 分支：${m.worktree_branch}` } : {}),
  ...(m.subagents ? {} : { alone: `- 限制：${SUBAGENT_RULE}` }),
  ...Object.fromEntries(permsOf(proj, m, members)),
});

const noteTold = (proj: ProjectRow, m: ProjectMemberRow, members: ProjectMemberRow[]) => {
  const brief = briefOf(proj, m, members);
  q.setMemberTold.run(JSON.stringify({ ...brief, ...versionsOf([...Object.keys(brief), ...(m.can_staff ? ['tidy'] : [])]) }), m.id);
};

/** What it was told so far. From before that was noted: what its last instructions say. */
function toldTo(m: ProjectMemberRow, now: Record<string, string>): Record<string, string> {
  try {
    if (m.told) return JSON.parse(m.told);
  } catch {
    /* as if not noted */
  }
  const last = m.session_id
    ? db
        .prepare<[number], { text: string }>(
          `select text from agent_mail where to_id = ? and from_id is null and status = 'sent' and (text like '%【项目文档有更新%' or text like '%你已加入多 Agent 协作项目%') order by created_at desc, rowid desc limit 1`,
        )
        .get(m.session_id)?.text
    : '';
  if (!last) return {};
  // by its command, whatever the words around it were
  const command: Record<string, string> = { alarm: 'tw alarm add', every: '--every', cond: '--on-error' };
  return Object.fromEntries(Object.entries(now).flatMap(([k, v]) => (command[k] ? (last.includes(command[k]) ? [[k, v]] : []) : k === 'goal' || k === 'name' || k === 'duty' ? (last.includes(v) ? [[k, v]] : []) : [[k, v.split('\n').filter((l) => last.includes(l.trim())).join('\n')]])));
}

const NO_LONGER: Record<string, string> = {
  alone: '- 现在可以开子 Agent 了',
  info: '- 信息看板不用你维护了',
  docs: '- 文档看板不用你维护了',
  release: '- 发布不用你负责了',
  alarm: '- 不用你给别人定闹钟了，给自己定还可以',
  staff: '- 你不能再增减人员了',
  broadcast: '- 你不能再全员广播了',
};

/** What is new for it since it was last told, a line each; nothing if all is as it knows it. */
function changesFor(proj: ProjectRow, m: ProjectMemberRow, members: ProjectMemberRow[]): string[] {
  const now = briefOf(proj, m, members);
  const was = toldTo(m, now);
  const out: string[] = [];
  for (const [k, v] of Object.entries(now)) {
    if (v === was[k] || (FEATURES[k] && knows(was, k))) continue;
    const had = (was[k] ?? '').split('\n').map((l) => l.trim());
    const lines = v.split('\n').filter((l) => l.trim());
    const added = lines.filter((l) => !had.includes(l.trim()));
    if (k === 'goal' || k === 'duty') {
      const what = k === 'goal' ? '项目目标' : '你的职责';
      // only added to: just that
      const grew = !!was[k] && had.every((l) => !l || lines.some((x) => x.trim() === l));
      if (grew && !added.length) continue;
      out.push(grew ? `${what}增加：${added.join('\n')}` : `${what}：${v || '（未填写）'}`);
    } else if (k === 'name') out.push(`你的名字和职责：${v}`);
    else out.push(...added);
  }
  for (const k of Object.keys(was)) if (was[k] && !(k in now) && NO_LONGER[k]) out.push(NO_LONGER[k]);
  return out;
}

const ALARMS =
  '- 可以定闹钟，到时间会自动发消息给你或指定的成员：`~/.local/bin/tw alarm add 07:00 "要做什么" [--to 成员名] [--daily|--weekdays]`，时间按你这台机器的钟；用户让你到某个时间再做、每天做，或要等限速、限额过去时就用它，不要自己等着或反复查看';
const EVERY =
  '- 闹钟和定时巡查现在是同一种「定时任务」，都用 tw alarm，用户在「定时看板」里看。每隔一段时间重复：`~/.local/bin/tw alarm add --every 30m "要做什么"`；定时巡查进度：加 `--patrol`（`tw alarm add --every 30m --patrol`），有任务在进行（进行中或待验收）才发，附上成员状态和这些任务；只剩待办或阻塞的不发，受阻另用条件触发 blocked。每次都花额度，间隔别太短，不需要了就删掉';
const ON_COND =
  '- 还可以定「条件触发」，某件事发生时才发，不用自己反复查看：成员遇到 API 错误时，每隔一段时间给它自己发一句，直到恢复：`~/.local/bin/tw alarm add --on-error any --every 30m "继续"`（any 是任何成员，也可以写成员名；--to 改为发给别人）；额度用到一定程度时 `tw alarm add --quota claude --below 20 "要做什么"`，恢复时把 --below 换成 --above，agent 可写 claude、codex、agy，可加 --window 5h 或 week；团队和机器的状况用 `tw alarm add --when disk --value 50 "要做什么"`，可选 idle 空闲太久、dead 会话退出、blocked 任务受阻、alldone 全部完成、disk 硬盘剩余 GB、mem 内存 %、cpu 占用 %、gpuidle 显卡空闲分钟、gpufree 空闲显存 GB、cputemp、gputemp、disktemp、ddrtemp 温度。循环的都可以加 --times 次数，发够就停。适合用来先存好进度，或额度恢复后继续';

/** What goes with a duty, told to whoever has it. */
const KEEPS_INFO =
  '- 信息看板由你维护，用户随时会看：把地址、端口、账号、路径、接口约定、踩过的坑用 `~/.local/bin/tw info set <名称> <内容> --category 类别 --note 用途` 记进去，密钥加 --secret；归好类、写清用途，合并重复的，过期的改掉或删掉。只记查证过的，不清楚就在备注里写明';
const KEEPS_DOCS =
  '- 文档看板由你维护，是给用户看的：写在项目目录 `.tw-project/` 里的文档会自动列出；别处值得看的（方案、报告、使用说明、测试结果）用 `~/.local/bin/tw doc add <文件> --title 标题 --note 用途` 放上去，过时的用 `tw doc del <文件>` 拿掉（不会删文件）。只放用户会看的，不要把所有文件都列上';
const RELEASES = '- 发布由你负责：测试通过才能发；写清版本号和更新说明；发完确认真的能用，并记下怎么退回上一版。对外公开发布、更新正在使用的服务之前，先用 tw report 征得用户同意';

/** What a member is told when it may size the team. */
const staffingRule = (limit: number, own: OwnRole[]) =>
  `团队由你组建，名字和职责你来定，不用问用户。用户说要加哪种人（如「加个信息管理」）就照做；没说就自己判断：任务能拆成互不依赖的几块、现有的人忙不过来，或缺某种能力时才加，简单任务自己或一个人做完，每个人都会多花额度。自己加的人同时最多 ${limit} 个。
  加人：\`~/.local/bin/tw hire "短名字" --role 开发 --duty "具体负责什么、交付什么" --why "原因"\`。--role 可选 ${HIREABLE.map((k) => DUTY_ZH[k]).join('、')}，可以用逗号写几个；前端选界面，算法选开发并在 --duty 里写清。用哪种 agent 用 --agent claude、codex 或 agy 指定，每个人可以不同：用户说了（如「信息管理用 codex，开发用 claude」）就照做，没说可以按任务挑，不写就和做同类事的队友一样；没安装的会提示你换。${own.length ? `\n  --role 还可选用户自己定的职责，合适时优先用：${own.map((r) => `${r.name}（${r.duty.replace(/\s+/g, ' ').slice(0, 60)}）`).join('、')}。` : ''}会改代码的人有自己的分支，做完由你验证并安排合并。
  兼任：不一定要加人，现有的人能兼就用 \`~/.local/bin/tw role "名字" --add 发布 --duty "补充说明"\` 登记，会自动通知它。
  裁人：你加的人做完、改动已提交后及时 \`~/.local/bin/tw dismiss "名字"\`，只移出团队，会话和代码保留。
  ${TIDYING}。要超过上限，先用 tw report 征得用户同意。`;

function buildOnboardingPrompt(
  proj: ProjectRow,
  me: ProjectMemberRow & { sessionName: string },
  roster: (ProjectMemberRow & { sessionName: string })[],
  handover: string[] = [],
): string {
  noteTold(proj, me, roster);
  const lead = leadOf(roster);
  const rosterLines = roster
    .map((r) => {
      const selfTag = `${r.id === lead?.id ? '（主联系人）' : ''}${r.id === me.id ? '（你自己）' : ''}`;
      const br = r.worktree_branch ? ` | 分支: ${r.worktree_branch}` : '';
      const cmd = r.id === me.id ? '' : ` | 联系: ~/.local/bin/tw send ${shq(r.role_title)} '内容'`;
      return `- ${r.role_title}${selfTag} [${dutiesOf(r)}] -> 会话「${r.sessionName}」(${r.agent}${br})${cmd}`;
    })
    .join('\n');


  const cmdLines = [
    '- `~/.local/bin/tw team` — 查看团队成员、在线状态与待办任务数',
    '- `~/.local/bin/tw send <成员名> "内容"` — 给指定队友发消息（异步送达）',
    '- `~/.local/bin/tw ask <成员名> "问题"` — 向队友提问并等待回复',
    '- `~/.local/bin/tw board` — 查看项目看板：概况、每个成员在做什么、任务数',
    '- `~/.local/bin/tw task list` / `add <标题> [--to 角色] [--priority high|medium|low] [--desc 说明] [--start 日期 --due 日期]` / `update <id> --status doing|review|blocked|done` / `done <id>` — 维护任务看板',
    '- `~/.local/bin/tw info list` / `get <key>` / `set <key> <value> [--category 类别] [--note 备注] [--secret]` / `del <key>` — 读写项目持久化信息库（IP、端口、密钥、路径等，/compact 或重启丢失上下文后随时查阅！）',
    '- `~/.local/bin/tw doc list` / `add <文件> [--title 标题] [--note 用途]` / `del <文件>` — 文档看板：写好了给用户看的文档就放上去',
    '- `~/.local/bin/tw alarm` / `add <时间> "要做什么" [--daily|--weekdays|--days 1,3,5]` / `add --every 30m "要做什么"` / `del <编号>` — 定时任务：到时间，或遇到 API 错误（--on-error）、额度变化（--quota）时自动给你发消息',
    '- `~/.local/bin/tw report --title "标题" "进展内容"` — 向用户发送重要阶段汇报或决策请求（会弹窗提醒用户）',
  ];

  return [
    `你已加入多 Agent 协作项目「${proj.name}」。`,
    '',
    `【项目目标】`,
    proj.goal || '（暂未填写具体目标，请先听取主联系人或用户的进一步指示）',
    '',
    `【共享项目文档】`,
    `- .tw-project/PROJECT.md（项目目标与团队分工）`,
    `- .tw-project/BOARD.md（实时任务看板）`,
    `- .tw-project/VAULT.md（项目持久信息库，已自动排除在 Git 外，严禁提交密钥到 Git）`,
    '',
    `【你的职责与权限】`,
    `- 你的名字：${me.role_title}（${dutiesOf(me)}）`,
    ...permsOf(proj, me, roster).map(([, text]) => text),
    ...(me.worktree_branch ? [`- 你的专属 Git Worktree 分支：${me.worktree_branch}`] : []),
    `- 职责：${me.duty}`,
    ...(me.subagents ? [] : [`- 限制：${SUBAGENT_RULE}`]),
    '',
    ...(handover.length ? ['【你是来接替的】', ...handover, ''] : []),
    `【团队花名册】`,
    rosterLines,
    '',
    `【可用协作命令】`,
    ...cmdLines,
    '',
    '提示：/compact 或重启后忘了配置，先运行 `tw info list` / `tw info get <名称>`。',
    '',
    `【协作规范与边界】`,
    '1. 严格围绕自身职责与任务看板推进，避免无意义的来回寒暄（系统设有连续消息熔断保护）。',
    '2. 涉及高风险/不可逆操作或关键产品决策时，不要擅自拍板，请汇总方案后通过主联系人或 `tw report` 请用户确认。',
    '   日常进展只由主联系人向用户汇报；其他成员更新看板、把结果发给主联系人即可，用户点名要你汇报时除外。消息只发给需要的人，每条都会消耗对方的额度。',
    '3. 请先确认你已理解项目目标与职责，并查看工作目录现状；如果你负责项目管理，请准备拆解任务并在看板建立初始任务。',
  ].join('\n');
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
function freeTitle(title: string, members: { role_title: string }[]): string {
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

const HIRED = '成员增员';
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
function formerOf(proj: ProjectRow): { sess: SessionRow; title: string }[] {
  if (!proj.folder_id) return [];
  return q.formerSessions.all(proj.owner_id, proj.folder_id).map((sess) => {
    const left = q.formerBySession.get(sess.id, proj.id);
    return { sess, title: (left ? (JSON.parse(left.member) as ProjectMemberRow).role_title : '') || /^\[[^\]]+\] (.+)$/.exec(sess.note)?.[1] || sess.name };
  });
}

/** One of them, by the full name only: sessions are deleted by it. */
function formerNamed(proj: ProjectRow, ref: string): { sess: SessionRow; title: string } | null {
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
async function deleteFormer(proj: ProjectRow, me: ProjectMemberRow, f: { sess: SessionRow; title: string }) {
  if (!madeHere(proj, f.sess)) throw new HttpError(403, `「${f.sess.name}」是用户自己的会话，不能删`);
  const status = memberStatus(f.sess.id);
  if (status === 'busy' || status === 'waiting') throw new HttpError(409, `「${f.title}」${STATUS_ZH[status] ?? status}，等它空闲再删`);
  const kept = await sessionOps.deleteSession(f.sess.id, { removeWorktree: 'clean' });
  const note = kept ? `；工作目录里有没提交的改动，已保留：${kept}` : '';
  q.insertProjectEvent.run({ project_id: proj.id, kind: 'system', title: '清理会话', content: `离队的 ${f.title}（${f.sess.name}）由「${me.role_title}」删除${note}`, from_name: BY_MEMBER, targets: '[]', created_at: Date.now() });
  q.touchProject.run(Date.now(), proj.id);
  hub.emit('list');
  return { ok: true, text: `已删除会话「${f.sess.name}」，对话记录文件和代码分支还在${note}` };
}

const TIDYING =
  '已离队的人也归你管，不用用户动手：有同类的活优先召回，`~/.local/bin/tw send "名字" "任务"` 派活就会自动归队（或 `tw recall "名字"`），不占每天的增员次数；确定不再需要的用 `~/.local/bin/tw dismiss "名字" --delete` 删掉会话，对话记录文件和代码分支会保留。`tw team` 里列着已离队的人';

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
  const status = memberStatus(m.session_id);
  if (status === 'busy' || status === 'waiting') throw new HttpError(409, `「${m.role_title}」${STATUS_ZH[status] ?? status}，等它空闲再裁`);
  const name = m.session_id ? (q.sessionById.get(m.session_id)?.name ?? '') : '';
  await removeProjectMember(owner, proj.id, m.id, false, BY_MEMBER);
  return { ok: true, text: `已把「${m.role_title}」移出团队${name ? `，会话「${name}」` : ''}${m.worktree_branch ? `和分支 ${m.worktree_branch} ` : ''}还保留着；以后派活会自动归队，确定不再需要就加 --delete 删掉` };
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
function planOf(was: Pick<ProjectTaskRow, 'start_on' | 'due_on' | 'done_at' | 'status'> | null, patch: { startOn?: unknown; dueOn?: unknown }, status: ProjectTaskStatus, now: number) {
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

export function agentTeam(senderRow: SessionRow) {
  const { proj, me } = requireSenderProject(senderRow);
  const members = q.projectMembers.all(proj.id);
  const tasks = q.projectTasks.all(proj.id);

  const items = members.map((m) => {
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
      if (!str('show') && !(Object.keys(BOARD_ZH) as (keyof typeof BOARD_ZH)[]).some((k) => str(k))) throw new HttpError(400, '至少写一项：--aim、--stage、--now、--next、--risk、--show');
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
    const board: ProjectBoard = { aim: pick('aim'), stage: pick('stage'), now: pick('now'), next: pick('next'), risk: pick('risk'), show, blocks, by: me.role_title, at: Date.now() };
    q.setProjectBoard.run(JSON.stringify(board), board.at, proj.id);
    void syncProjectDocs(proj.id);
    hub.emit('list');
    const undated = show.includes('甘特图') ? q.projectTasks.all(proj.id).filter((t) => t.status !== 'done' && !t.due_on).length : 0;
    return { board, text: `${said}。现在依次显示：${show.join('、')}${undated ? `。还有 ${undated} 项任务没排日期，甘特图上看不到：tw task update <id> --start 日期 --due 日期` : ''}` };
  }
  const board = boardOf(proj);
  const tasks = q.projectTasks.all(proj.id);
  const count = (st: ProjectTaskStatus) => tasks.filter((t) => t.status === st).length;
  const text = [
    `项目：${proj.name}`,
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
