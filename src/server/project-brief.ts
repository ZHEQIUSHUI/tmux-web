// What a member is told about its place in the team: all of it when it joins, later only what changed.
// Other words alone are not sent again; for that a thing's version goes up (FEATURES).
import { type ProjectMemberRow, type ProjectRow, q } from './db.js';
import { FIRST, folderOf } from './project-folder.js';
import { type OwnRole, ownRoles } from './roles.js';
import { devLimitOf, dutiesOf, DUTY_ZH, HIREABLE, keeperOf, leadOf, rolesOf, SUBAGENT_RULE } from './project-roles.js';

export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** How members write to each other: nothing else holds them back, there is no limit. */
export const TALK =
  '- 给队友发消息：只发对方必须知道、或需要对方做事的内容，只发给需要的人，一次说全；不发客套、确认收到和重复的进展。不需要回复就写明「不用回」，收到不用回的就不回。每条都会消耗对方的额度';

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
          ['lead', '- 用户没有找你说话时，你的本职是把住项目目标，并让项目看板始终和实际一致。队友来消息、任务有变化时，先看看板要不要改，再安排下一步；发现大家做的事偏离目标，及时拉回来，要改方向先问用户'],
          ['board', `- 看板由你维护，用户随时会看：任务用 tw task 建好并指派给具体的人，开始、受阻、完成时及时改状态；概况有变化就更新：\`~/.local/bin/tw board set --stage "当前阶段" --now "进展" --next "下一步" --risk "风险，没有就写无"\`，只写要改的几项，每项一句话，30 字以内，写给用户看，不要堆技术细节。一两步就能做完的小事不用建任务`],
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
    ...((keeper ?? lead)?.id === m.id ? [['docs', keepsDocs(folderOf(proj))] as [string, string]] : []),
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
export const FEATURES: Record<string, number> = { lead: 1, board: 1, parts: 1, docs: 1, broadcast: 1, alarm: 1, every: 1, cond: 1, tidy: 1, talk: 1 };
export const versionsOf = (parts: string[]) => Object.fromEntries(parts.filter((k) => FEATURES[k]).map((k) => [`${k}#v`, String(FEATURES[k])]));

/** Has it been told of this, as it is now? Noted without a version: that was the first. */
export const knows = (was: Record<string, string>, k: string) => (was[k] || was[`${k}#v`] ? Number(was[`${k}#v`] ?? 1) >= FEATURES[k] : false);

/** For those in a directory with other projects. */
export const ownFolder = (folder: string) => `- 本项目的文件夹是项目目录下的 \`${folder}/\`，给用户看的文档写在这里；同一目录里还有别的项目，不要往它们的 \`.tw-project\` 文件夹里写`;

/** All a member is told about its place, by part: noted as `told`, so that later only what changed is sent. */
export const briefOf = (proj: ProjectRow, m: ProjectMemberRow, members: ProjectMemberRow[]): Record<string, string> => ({
  goal: proj.goal,
  name: `${m.role_title}（${dutiesOf(m)}）`,
  duty: m.duty,
  ...(m.worktree_branch ? { branch: `- 你的专属 Git Worktree 分支：${m.worktree_branch}` } : {}),
  ...(folderOf(proj) === FIRST ? {} : { files: ownFolder(folderOf(proj)) }),
  ...(m.subagents ? {} : { alone: `- 限制：${SUBAGENT_RULE}` }),
  talk: TALK,
  ...Object.fromEntries(permsOf(proj, m, members)),
});

export const noteTold = (proj: ProjectRow, m: ProjectMemberRow, members: ProjectMemberRow[]) => {
  const brief = briefOf(proj, m, members);
  q.setMemberTold.run(JSON.stringify({ ...brief, ...versionsOf([...Object.keys(brief), ...(m.can_staff ? ['tidy'] : [])]) }), m.id);
};

/** What it was told so far. */
export function toldTo(m: Pick<ProjectMemberRow, 'told'>): Record<string, string> {
  try {
    return JSON.parse(m.told || '{}');
  } catch {
    return {};
  }
}

/** One that comes back knows its place, but of how things work only what it knew when it left: the rest is news to it. */
export const noteBack = (proj: ProjectRow, m: ProjectMemberRow, members: ProjectMemberRow[], had: Record<string, string>) => {
  noteTold(proj, m, members);
  const then = Object.keys(FEATURES).filter((k) => had[k] || had[`${k}#v`]).map((k) => [`${k}#v`, had[`${k}#v`] ?? '1']);
  const now = toldTo(q.projectMemberById.get(m.id)!);
  q.setMemberTold.run(JSON.stringify({ ...now, files: had.files ?? '', 'talk#v': '0', ...Object.fromEntries(then) }), m.id);
};

/** What was raised in FEATURES since it was told of it, by part. */
export function newsFor(proj: ProjectRow, m: ProjectMemberRow, members: ProjectMemberRow[]): Record<string, string> {
  const was = toldTo(m);
  const now: Record<string, string> = { ...briefOf(proj, m, members), ...(m.can_staff ? { tidy: `- ${TIDYING}` } : {}) };
  return Object.fromEntries(Object.keys(FEATURES).filter((k) => now[k] && (was[k] || was[`${k}#v`]) && !knows(was, k)).map((k) => [k, now[k]]));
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
export function changesFor(proj: ProjectRow, m: ProjectMemberRow, members: ProjectMemberRow[]): string[] {
  const now = briefOf(proj, m, members);
  const was = toldTo(m);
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

export const ALARMS =
  '- 可以定闹钟，到时间会自动发消息给你或指定的成员：`~/.local/bin/tw alarm add 07:00 "要做什么" [--to 成员名] [--daily|--weekdays]`，时间按你这台机器的钟；用户让你到某个时间再做、每天做，或要等限速、限额过去时就用它，不要自己等着或反复查看';
export const EVERY =
  '- 闹钟和定时巡查现在是同一种「定时任务」，都用 tw alarm，用户在「定时看板」里看。每隔一段时间重复：`~/.local/bin/tw alarm add --every 30m "要做什么"`；定时巡查进度：加 `--patrol`（`tw alarm add --every 30m --patrol`），有任务在进行（进行中或待验收）才发，附上成员状态和这些任务；只剩待办或阻塞的不发，受阻另用条件触发 blocked。每次都花额度，间隔别太短，不需要了就删掉';
export const ON_COND =
  '- 还可以定「条件触发」，某件事发生时才发，不用自己反复查看：成员遇到 API 错误时，每隔一段时间给它自己发一句，直到恢复：`~/.local/bin/tw alarm add --on-error any --every 30m "继续"`（any 是任何成员，也可以写成员名；--to 改为发给别人）；额度用到一定程度时 `tw alarm add --quota claude --below 20 "要做什么"`，恢复时把 --below 换成 --above，agent 可写 claude、codex、agy，可加 --window 5h 或 week；团队和机器的状况用 `tw alarm add --when disk --value 50 "要做什么"`，可选 idle 空闲太久、dead 会话退出、blocked 任务受阻、alldone 全部完成、disk 硬盘剩余 GB、mem 内存 %、cpu 占用 %、gpuidle 显卡空闲分钟、gpufree 空闲显存 GB、cputemp、gputemp、disktemp、ddrtemp 温度。循环的都可以加 --times 次数，发够就停。适合用来先存好进度，或额度恢复后继续';

/** What goes with a duty, told to whoever has it. */
const KEEPS_INFO =
  '- 信息看板由你维护，用户随时会看：把地址、端口、账号、路径、接口约定、踩过的坑用 `~/.local/bin/tw info set <名称> <内容> --category 类别 --note 用途` 记进去，密钥加 --secret；归好类、写清用途，合并重复的，过期的改掉或删掉。只记查证过的，不清楚就在备注里写明';
const keepsDocs = (folder: string) =>
  `- 文档看板由你维护，是给用户看的：写在项目目录 \`${folder}/\` 里的文档会自动列出；别处值得看的（方案、报告、使用说明、测试结果）用 \`~/.local/bin/tw doc add <文件> --title 标题 --note 用途\` 放上去，过时的用 \`tw doc del <文件>\` 拿掉（不会删文件）。只放用户会看的，不要把所有文件都列上`;
const RELEASES = '- 发布由你负责：测试通过才能发；写清版本号和更新说明；发完确认真的能用，并记下怎么退回上一版。对外公开发布、更新正在使用的服务之前，先用 tw report 征得用户同意';

/** What a member is told when it may size the team. */
const staffingRule = (limit: number, own: OwnRole[]) =>
  `团队由你组建，名字和职责你来定，不用问用户。用户说要加哪种人（如「加个信息管理」）就照做；没说就自己判断：任务能拆成互不依赖的几块、现有的人忙不过来，或缺某种能力时才加，简单任务自己或一个人做完，每个人都会多花额度。自己加的人同时最多 ${limit} 个。
  加人：\`~/.local/bin/tw hire "短名字" --role 开发 --duty "具体负责什么、交付什么" --why "原因"\`。--role 可选 ${HIREABLE.map((k) => DUTY_ZH[k]).join('、')}，可以用逗号写几个；前端选界面，算法选开发并在 --duty 里写清。用哪种 agent 用 --agent claude、codex 或 agy 指定，每个人可以不同：用户说了（如「信息管理用 codex，开发用 claude」）就照做，没说可以按任务挑，不写就和做同类事的队友一样；没安装的会提示你换。${own.length ? `\n  --role 还可选用户自己定的职责，合适时优先用：${own.map((r) => `${r.name}（${r.duty.replace(/\s+/g, ' ').slice(0, 60)}）`).join('、')}。` : ''}会改代码的人有自己的分支，做完由你验证并安排合并。
  兼任：不一定要加人，现有的人能兼就用 \`~/.local/bin/tw role "名字" --add 发布 --duty "补充说明"\` 登记，会自动通知它。
  裁人：你加的人做完、改动已提交后及时 \`~/.local/bin/tw dismiss "名字"\`，只移出团队，会话和代码保留。
  ${TIDYING}。要超过上限，先用 tw report 征得用户同意。`;

export function buildOnboardingPrompt(
  proj: ProjectRow,
  me: ProjectMemberRow & { sessionName: string },
  roster: (ProjectMemberRow & { sessionName: string })[],
  handover: string[] = [],
): string {
  noteTold(proj, me, roster);
  const folder = folderOf(proj);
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
    '- `~/.local/bin/tw send <成员名> "内容"` — 给指定队友发消息（异步送达）；还没送到的可以用 `tw unsend <成员名>` 撤回，或 `tw send --replace` 换成新的',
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
    `- ${folder}/PROJECT.md（项目目标与团队分工）`,
    `- ${folder}/BOARD.md（实时任务看板）`,
    `- ${folder}/VAULT.md（项目持久信息库，已自动排除在 Git 外，严禁提交密钥到 Git）`,
    ...(folder === FIRST ? [] : [ownFolder(folder)]),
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
    '1. 严格围绕自身职责与任务看板推进。',
    '2. 涉及高风险/不可逆操作或关键产品决策时，不要擅自拍板，请汇总方案后通过主联系人或 `tw report` 请用户确认。',
    '   日常进展只由主联系人向用户汇报；其他成员更新看板、把结果发给主联系人即可，用户点名要你汇报时除外。',
    '3. 请先确认你已理解项目目标与职责，并查看工作目录现状；如果你负责项目管理，请准备拆解任务并在看板建立初始任务。',
    TALK.replace('- ', '4. '),
  ].join('\n');
}

// ---------- members sizing the team ----------

export const TIDYING =
  '已离队的人也归你管，不用用户动手：有同类的活优先召回，`~/.local/bin/tw send "名字" "任务"` 派活就会自动归队（或 `tw recall "名字"`），不占每天的增员次数；确定不再需要的用 `~/.local/bin/tw dismiss "名字" --delete` 删掉会话，对话记录文件和代码分支会保留。`tw team` 里列着已离队的人';
