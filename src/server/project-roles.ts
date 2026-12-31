// The duties a member can have, what each says, and the teams to start from. What it says here is sent to members as it is.
import type { ProjectMemberRow, ProjectRoleKey, ProjectRow, ProjectTaskPriority, ProjectTaskStatus, SessionRow } from './db.js';
import { type OwnRole, ownRoles } from './roles.js';
import { config } from './config.js';
import type { ProjectRolePreset, ProjectTemplate } from './project-types.js';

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
export const presetOfOwn = (r: OwnRole): ProjectRolePreset => ({ key: r.name, title: r.name, badge: r.name, defaultAgent: r.agent, defaultWorktree: !!r.worktree, duty: r.duty, own: { id: r.id, subagents: !!r.subagents } });

/** The built-in duties and those the person added; 'custom' (none of them) comes last. */
export const presetsFor = (ownerId: number): ProjectRolePreset[] => [...ROLE_PRESETS.filter((r) => r.key !== 'custom'), ...ownRoles(ownerId).map(presetOfOwn), presetByKey.get('custom')!];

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

// ---------- may a member start subagents ----------

/** What takes the tools for it away. AGY has no such option: it is only told (see SUBAGENT_RULE). */
export const NO_SUBAGENTS: Partial<Record<string, string>> = {
  claude: '--disallowedTools Agent,Task,Workflow',
  codex: '--disable multi_agent --disable multi_agent_v2',
};
export const SUBAGENT_RULE = '用户不允许你开子 Agent（包括工作流和蜂群一类会再开 agent 的工具）：自己做，或者用 tw 找队友';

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
export const DUTY_ZH: Record<ProjectRoleKey, string> = { pm: '项目管理', architect: '架构', dev: '开发', qa: '测试', ui: '界面', ops: '运维', research: '调研', info: '信息管理', release: '发布', custom: '自定义' };
export const rolesOf = (m: ProjectMemberRow): ProjectRoleKey[] => (m.role_keys ? (m.role_keys.split(',') as ProjectRoleKey[]) : [m.role_key]);
export const dutiesOf = (m: ProjectMemberRow) => rolesOf(m).map((k) => DUTY_ZH[k] ?? k).join('、');

/** Whom the person's messages go to by default and who answers for the team: one that can be reached. */
export const leadOf = <T extends ProjectMemberRow>(members: T[]): T | undefined => {
  const here = members.filter((m) => m.session_id !== null);
  return here.find((m) => m.is_lead) ?? here.find((m) => rolesOf(m).includes('pm')) ?? here[0];
};

/** Who keeps the information board: the first with that duty. */
export const keeperOf = <T extends ProjectMemberRow>(members: T[]): T | undefined => members.find((m) => m.session_id !== null && rolesOf(m).includes('info'));

/** What a member may take on; not another manager. */
export const HIREABLE: ProjectRoleKey[] = ['dev', 'ui', 'qa', 'ops', 'research', 'info', 'architect', 'release'];
export const ROLE_WORDS: Record<string, ProjectRoleKey> = { 前端: 'ui', 信息: 'info', 信息管理员: 'info', 架构师: 'architect', 开发员: 'dev', 开发人员: 'dev', 监控: 'ops', 发布管理员: 'release', 发布管理: 'release', 发布工作: 'release', 信息管理工作: 'info', 设计: 'ui', 后端: 'dev', 算法: 'dev', 验证: 'qa' };

/** How many the members may have taken on at a time, in the whole team. */
export const devLimitOf = (proj: ProjectRow) => proj.dev_limit || 5;

/** These coordinate and keep records rather than build: no subagents unless the person allows it. */
export const COORDINATORS = new Set<ProjectRoleKey>(['pm', 'info', 'release']);

export function maySpawn(m: ProjectMemberRow, sess: SessionRow | undefined): boolean {
  const flag = NO_SUBAGENTS[m.agent];
  return flag && sess ? !` ${sess.args} `.includes(` ${flag} `) : !!m.subagents;
}

export const VALID_ROLES = new Set<ProjectRoleKey>(['pm', 'architect', 'dev', 'qa', 'ui', 'ops', 'research', 'info', 'release', 'custom']);

export const STATUS_ZH: Record<string, string> = {
  idle: '空闲',
  busy: '运行中',
  waiting: '等用户确认',
  offline: '离线',
  dead: '已退出',
  starting: '启动中',
};

export const TASK_STATUS_ZH: Record<ProjectTaskStatus, string> = {
  todo: '待办',
  doing: '进行中',
  review: '待验收',
  blocked: '阻塞',
  done: '已完成',
};

export const TASK_PRIORITY_ZH: Record<ProjectTaskPriority, string> = {
  high: '高',
  medium: '中',
  low: '低',
};
