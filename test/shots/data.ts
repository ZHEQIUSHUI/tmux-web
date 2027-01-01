// What the pages are filled with, made up. The types are the page's own: when the API changes, tsc says so here.
import type { AgySubagent, AutoContinueState, ChatItem, Folder, Group, HostInfo, Me, Page, ProjectAlarms, ProjectDetail, ProjectDoc, ProjectMemberInfo, ProjectSummary, ProjectTask, SessionInfo, Status, WaitingMail } from '../../src/web/api';
import type { AgyUsage, Choices, ClaudeState, ClaudeUsage } from '../../src/web/agent-state';

/** 2026-03-18 14:30 in Shanghai: the time it is on every page */
export const NOW = Date.UTC(2026, 2, 18, 6, 30);
const MIN = 60_000;
const ago = (minutes: number) => NOW - minutes * MIN;

const me: Me = { id: 1, username: 'demo', role: 'admin', disabled: false, seeAllSessions: false, groups: [], defaults: {}, prefs: {} };
const hosts: HostInfo[] = [
  { id: 1, name: '本机', kind: 'local', address: 'localhost', port: 22, user: 'demo', ownerId: null, ok: true, tmux: '3.4', home: '/home/demo' },
  { id: 2, name: '训练机', kind: 'ssh', address: '10.0.0.8', port: 22, user: 'demo', ownerId: null, ok: false, error: 'Connection refused' },
];
const session = (id: number, name: string, status: Status, minutes: number, more: Partial<SessionInfo> = {}): SessionInfo => ({
  id, name, agent: 'claude', cwd: `/home/demo/shop`, hostId: 1, host: '本机', owner: 'demo', groupId: null, share: 'none', adopted: false, args: '', note: '',
  agentMail: true, mailWaiting: 0, folderId: null, recentHiddenAt: null, canManage: true, tmux: null, access: 'control', status, activityAt: ago(minutes), title: '', ...more,
});
const sessions: SessionInfo[] = [
  session(1, '商城重构', 'idle', 2, { title: '把结算页改成两步', folderId: 1, groupId: 1, share: 'control' }),
  session(2, '接口文档', 'busy', 0, { agent: 'codex', cwd: '/home/demo/api', note: '整理 v2 的接口说明' }),
  session(3, '需要确认的任务', 'waiting', 5, { agent: 'agy', folderId: 1 }),
  session(4, '名字特别特别长的会话，用来看列表里放不下的时候是怎么省略的', 'idle', 60 * 26, { mailWaiting: 1 }),
  session(5, '训练脚本', 'offline', 90, { hostId: 2, host: '训练机', cwd: '/srv/train', deleting: { error: '没删掉：「训练机」连不上，agent 可能还在跑（ssh: connect to host 10.0.0.8 port 22: Connection refused）', at: ago(80) } }),
  session(6, '终端', 'idle', 60 * 24 * 3, { agent: 'bash' }),
  session(7, '选一个', 'waiting', 6, { folderId: 1 }),
  session(8, '选几个', 'waiting', 8, { folderId: 1 }),
  session(11, '商城·负责人', 'busy', 1, { member: { title: '负责人', project: '商城改版' }, inProject: true }),
  session(12, '商城·前端', 'idle', 12, { member: { title: '前端', project: '商城改版' }, inProject: true }),
  session(13, '商城·测试', 'waiting', 7, { member: { title: '测试', project: '商城改版' }, agent: 'codex' }),
  session(21, '正在改代码', 'busy', 60 * 24 * 5, { mailWaiting: 4 }),
  session(22, '派了子 Agent', 'idle', 60 * 24 * 6),
  session(23, '等着重试', 'idle', 60 * 24 * 7),
  session(24, '离线的会话', 'offline', 60 * 24 * 8, { hostId: 2, host: '训练机' }),
];
const folders: Folder[] = [{ id: 1, name: '商城', note: '', position: 0 }, { id: 2, name: '空文件夹', note: '', position: 1 }];

const item = (n: number, role: ChatItem['role'], text: string, more: Partial<ChatItem> = {}): ChatItem => ({ id: `${n * 1000}:0`, role, text, at: ago(40 - n), ...more });
const chat: Page = {
  start: 0, end: 20_000, hasMore: false, log: 'a',
  items: [
    item(1, 'user', '结算页太长了，帮我改成两步：先填地址，再付款'),
    item(2, 'assistant', '好的，我先看一下现在的结构。'),
    item(3, 'tool', 'src/pages/checkout.tsx', { tool: 'Read' }),
    item(4, 'tool', 'grep -rn "useCheckout" src', { tool: 'Bash' }),
    item(5, 'tool', 'src/pages/checkout.tsx', { tool: 'Edit' }),
    item(6, 'assistant', ['改好了，主要有三处：', '', '1. **地址**和**付款**分成两步，上面有进度', '2. 返回上一步不会丢已经填的内容', '3. 付款失败时留在原地并说明原因', '', '```ts', 'export function useCheckout() {', "  const [step, setStep] = useState<'address' | 'pay'>('address');", '  return { step, next: () => setStep(\'pay\') };', '}', '```', '', '| 页面 | 改前 | 改后 |', '| --- | ---: | ---: |', '| 地址 | 1.8 s | 0.9 s |', '| 付款 | 2.4 s | 1.1 s |', '', '> 还没有在真手机上试过。', '', '改动在 `src/pages/checkout.tsx`，详见 [说明](https://example.com/checkout)。'].join('\n')),
    item(7, 'user', '订单接口改名了，字段从 `addr` 变成 `address`，你那边也要跟着改', { from: { name: '接口文档', id: 2 } }),
    item(8, 'assistant', '收到，已经跟着改了，测试都通过。'),
    item(9, 'meta', '/compact'),
    item(10, 'user', '很好，提交吧'),
    item(11, 'assistant', '已提交：`3f2a91c 结算分成两步`。'),
  ],
};
const claude: ClaudeState = { model: 'claude-opus', contextTokens: 84_000, contextWindow: 200_000, permissionMode: 'default', mode: 'default' };
const usage: ClaudeUsage = { fiveHour: { pct: 42, resetsAt: new Date(NOW + 130 * MIN).toISOString() }, week: { pct: 73, resetsAt: new Date(NOW + 3 * 24 * 60 * MIN).toISOString() }, at: ago(6) };
const bucket = (id: string, window: string, remainingPct: number, minutes: number) => ({ id, name: id, window, pct: 100 - remainingPct, remainingPct, resetsAt: new Date(NOW + minutes * MIN).toISOString() });
/** one nearly used up, one with plenty left */
const agyUsage: AgyUsage = { groups: [{ name: 'Gemini models', buckets: [bucket('w', 'weekly', 80, 4 * 24 * 60), bucket('h', '5h', 8, 95)] }], at: ago(6) };

const member = (id: number, sessionId: number, roleKey: string, roleTitle: string, duty: string, more: Partial<ProjectMemberInfo> = {}): ProjectMemberInfo => {
  const s = sessions.find((x) => x.id === sessionId)!;
  return { id, projectId: 1, sessionId, sessionName: s.name, roleKey, roleTitle, duty, agent: s.agent as 'claude', args: '', worktreeBranch: '', subagents: false, roleKeys: [roleKey], hiredBy: '', lead: false, canStaff: false, canBroadcast: false, agentMail: true, status: s.status, activityAt: s.activityAt, position: id, ...more };
};
const members = [
  member(1, 11, 'pm', '负责人', '把住方向，安排和验收', { lead: true, canStaff: true }),
  member(2, 12, 'dev', '前端', '结算页和商品页', { worktreeBranch: 'feat/checkout' }),
  member(3, 13, 'qa', '测试', '每次改动后回归', { hiredBy: '负责人', agentMail: false }),
];
const task = (id: number, title: string, status: ProjectTask['status'], who: number, startOn: string, dueOn: string, more: Partial<ProjectTask> = {}): ProjectTask => ({
  id, projectId: 1, title, description: '', status, priority: 'medium', assigneeMemberId: who, assigneeTitle: members[who - 1].roleTitle, branch: '', createdBy: '负责人', createdAt: ago(3000 - id), updatedAt: ago(200 - id), startOn, dueOn, doneAt: status === 'done' ? ago(300) : 0, ...more,
});
const tasks = [
  task(1, '结算页分成两步', 'doing', 2, '2026-03-16', '2026-03-19', { priority: 'high', branch: 'feat/checkout' }),
  task(2, '回归测试：下单到付款', 'review', 3, '2026-03-18', '2026-03-20'),
  task(3, '等支付方开通测试账号', 'blocked', 1, '2026-03-17', '2026-03-18', { description: '已经催过一次' }),
  task(4, '商品页图片加载慢', 'todo', 2, '2026-03-20', '2026-03-24', { priority: 'low' }),
  task(5, '整理接口清单', 'done', 1, '2026-03-12', '2026-03-13'),
];
const summary: ProjectSummary = {
  id: 1, name: '商城改版', goal: '两周内上线新的结算流程', hostId: 1, hostName: '本机', cwd: '/home/demo/shop', docDir: '.tw-project', baseBranch: 'main', folderId: null, status: 'active', devLimit: 3,
  createdAt: ago(9000), updatedAt: ago(1), memberCount: 3, busyCount: 1, waitingCount: 1, openTasks: 4, doneTasks: 1, taskCounts: { todo: 1, doing: 1, review: 1, blocked: 1, done: 1 }, stage: '开发和联调',
  members: members.map(({ id, sessionId, roleKey, roleTitle, lead, status, agent }) => ({ id, sessionId, roleKey, roleTitle, lead, status, agent, task: id === 2 ? '结算页分成两步' : '' })),
};
const project: ProjectDetail = {
  ...summary, goal: '两周内上线新的结算流程\n\n验收：\n- 手机和电脑都能付款\n- 付款失败时说明原因', members, tasks,
  kv: [
    { id: 1, projectId: 1, key: '测试地址', value: 'http://10.0.0.5:3000', category: '地址', note: '每晚更新', sensitive: false, updatedBy: '负责人', updatedAt: ago(400) },
    { id: 2, projectId: 1, key: '支付密钥', value: '', category: '账号', note: '只用于测试', sensitive: true, unread: true, updatedBy: '用户', updatedAt: ago(800) },
  ],
  timelineMore: true,
  timeline: [
    { key: 'e1', source: 'event', kind: 'report', title: '汇报', from: '负责人', text: '结算页两步已经能走通，等支付方开通测试账号。', at: ago(30) },
    { key: 'e2', source: 'event', kind: 'broadcast', title: '通知', from: '用户', targets: ['负责人', '前端'], text: '周五前先上线结算页，其余往后放。', at: ago(90) },
    { key: 'e3', source: 'event', kind: 'decision', title: '1v1 决策同步给主联系人', from: '用户（来自 前端(商城·前端)）', targets: ['商城·负责人'], text: '付款页先不做优惠券。', at: ago(45) },
    { key: 'm1', source: 'mail', kind: 'mail', title: '', from: '商城·负责人', fromId: 11, to: '商城·前端', toId: 12, text: '付款失败时要说明原因，不要只写「出错了」。', status: 'sent', at: ago(60) },
  ],
  board: { aim: '两周内上线新的结算流程', show: ['概况', '任务', '甘特图', '测速结果'], blocks: [{ name: '测速结果', text: '| 页面 | 改前 | 改后 |\n| --- | ---: | ---: |\n| 地址 | 1.8 s | 0.9 s |' }], stage: '开发和联调', now: '两步结算已能走通', next: '接入支付测试账号', risk: '支付方还没开通账号', by: '负责人', at: ago(20) },
};
const doc = (id: number | null, path: string, title: string, size: number, minutes: number, more: Partial<ProjectDoc> = {}): ProjectDoc => ({ id, path: `/home/demo/shop/${path}`, where: path, title, note: '', by: id ? '负责人' : '', size, updatedAt: ago(minutes), missing: false, uploaded: false, ...more });
const docs = [doc(1, 'docs/plan.md', '改版方案', 5200, 300, { note: '范围和排期' }), doc(2, '.tw-project/docs/需求.pdf', '需求.pdf', 820_000, 2000, { uploaded: true, by: '用户' }), doc(null, '.tw-project/测试结果.md', '测试结果', 1800, 45)];
const alarm = { memberId: 1, to: '负责人', time: '', days: '', every: 0, patrol: false, cond: null, waits: '', max: 0, sent: 0, now: '', on: true, by: '用户', lastAt: 0, lastErr: '' };
const alarms: ProjectAlarms = {
  offset: 480,
  alarms: [
    { ...alarm, id: 1, text: '汇总昨天的进展', time: '09:00', days: '12345', nextAt: NOW + 18.5 * 60 * MIN, sent: 6, lastAt: ago(330) },
    { ...alarm, id: 2, text: '', every: 30, patrol: true, nextAt: NOW + 12 * MIN, sent: 20, lastAt: ago(18) },
    { ...alarm, id: 3, text: '先存好进度', cond: { kind: 'quota', agent: 'claude', window: 'week', op: 'below', pct: 20 }, now: '现在剩 27%', nextAt: 0 },
  ],
  watches: [],
};

const entry = (name: string, type: 'd' | 'f', size = 0, minutes = 100) => ({ name, type, link: false, size, mtime: ago(minutes) });
const files = { dir: '/home/demo/shop', truncated: false, entries: [entry('src', 'd'), entry('public', 'd', 0, 5000), entry('README.md', 'f', 2400, 3000), entry('package.json', 'f', 900, 700), entry('checkout.tsx', 'f', 15_300, 4), entry('首页设计.png', 'f', 1_250_000, 9000)] };
/** what is in every file */
export const FILE_TEXT = "import { useState } from 'preact/hooks';\n\n// 结算：先填地址，再付款\nexport function useCheckout() {\n  const [step, setStep] = useState<'address' | 'pay'>('address');\n  return { step, next: () => setStep('pay') };\n}\n";
/** what is in every PDF: two empty pages */
export const PDF = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 2/Kids[3 0 R 4 0 R]>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]>>endobj\n4 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n';
/** what is in every terminal */
export const TERMINAL = ['$ npm test', '# tests 48', '# pass 48', '# fail 0', '$ git status --short', ' M src/pages/checkout.tsx', '?? src/pages/address.tsx', '$ '].join('\r\n');
const GB = 2 ** 30;
const stats = {
  at: NOW, hostname: 'demo', uptime: 12 * 86400, cpu: { usage: 37, cores: 16, load: [2.1, 1.8, 1.5] }, mem: { total: 64 * GB, available: 14 * GB, swapTotal: 8 * GB, swapFree: 8 * GB },
  gpus: [{ index: 0, name: 'NVIDIA GeForce RTX 4090', util: 92, memUsed: 20 * GB, memTotal: 24 * GB, temp: 71 }],
  disks: [{ mount: '/', size: 1000 * GB, used: 610 * GB, avail: 390 * GB }, { mount: '/data', size: 4000 * GB, used: 3750 * GB, avail: 250 * GB }],
  procs: [{ pid: 4211, cpu: 180, mem: 12, rss: 7.6 * GB, name: 'python train.py', user: 'demo' }, { pid: 993, cpu: 12, mem: 1, rss: 0.4 * GB, name: 'node server.js', user: 'demo' }],
};
const groups: Group[] = [{ id: 1, name: '前端组' }];

/** GET path (without /_tw/api/ and the query; the first that fits) → what it answers. */
export const ANSWERS: [RegExp, unknown][] = [
  [/^me$/, me],
  [/^hosts$/, hosts],
  [/^hosts\/\d+\/stats$/, stats],
  [/^hosts\/\d+\/dirs$/, []],
  [
    /^hosts\/\d+\/project-dir$/,
    (q: URLSearchParams) => {
      const dir = q.get('dir');
      if (dir !== null) return { path: dir, git: true, shared: dir === '/home/demo/shop' ? ['「商城改版」'] : [] };
      const name = q.get('name');
      return name === '商城-改版-二期' ? { path: `/home/demo/workspace/${name}-2`, taken: name } : { path: `/home/demo/workspace/${name}` };
    },
  ],
  [/^hosts\/\d+\/tmux$/, []],
  [/^hosts\/\d+\/(codex-profiles|\w+-history)$/, []],
  [
    /^agent\/history$/,
    [
      { uid: 'h1', from: '商城重构', fromId: 1, to: '接口文档', toId: 2, text: '结算接口的返回里多了 reason，文档里补一句。', ask: false, answered: false, isAnswer: false, status: 'sent', error: '', at: ago(25) },
      { uid: 'h2', from: '接口文档', fromId: 2, to: '商城重构', toId: 1, text: 'v2 的地址从哪天开始用？', ask: true, answered: false, isAnswer: false, status: 'sent', error: '', at: ago(70) },
    ],
  ],
  [/^groups$/, groups],
  [/^peers$/, []],
  [/^users$/, [me]],
  [/^projects\/presets$/, { roles: [], templates: [], mine: true }],
  [/^projects$/, [summary]],
  [/^projects\/1$/, project],
  // first a page with nothing to show
  [
    /^projects\/1\/timeline$/,
    (q: URLSearchParams) =>
      q.get('key') === 'n1'
        ? { items: [{ key: 'm0', source: 'mail', kind: 'mail', title: '', from: '商城·测试', fromId: 13, to: '商城·负责人', toId: 11, text: '上一版的回归都过了。', status: 'sent', at: ago(1520) }, ...Array.from({ length: 8 }, (_, i) => ({ key: `o${i}`, source: 'mail', kind: 'mail', title: '', from: '商城·前端', fromId: 12, to: '商城·负责人', toId: 11, text: `第 ${i + 1} 个页面改好了。`, status: 'sent', at: ago(1510 - i) }))], more: false }
        : { items: [{ key: 'n1', source: 'mail', kind: 'mail', title: '', from: '项目「商城改版」', fromId: null, system: true, to: '商城·前端', toId: 12, text: '欢迎加入', status: 'sent', at: ago(1400) }], more: true },
  ],
  [/^projects\/1\/docs$/, docs],
  [/^projects\/1\/alarms$/, alarms],
  [/^projects\/1\/alarms\/now$/, {}],
  [/^sessions\/1\/messages$/, chat],
  [/^sessions\/\d+\/messages$/, { items: [], start: 0, end: 0, hasMore: false } satisfies Page],
  [/^sessions\/4\/mail$/, [{ uid: 'a1', from: '商城·负责人', text: '结算页改完了吗？改完先跑一遍测试。', at: ago(3), why: '一直没看到输入框，消息打不进去。可能被菜单或别的界面盖住了，也可能 agent 已经退出。请到「终端」里看一下：关掉菜单，或重新启动 agent，输入框出来后会自动送达', stuck: true, paused: false, sent: false } satisfies WaitingMail]],
  [
    /^sessions\/21\/mail$/,
    [
      { uid: 'b1', from: '接口文档', text: '返回里多了 reason。', at: ago(1), why: '', sent: true, paused: false },
      { uid: 'b2', from: '商城·测试', text: '回归都过了。', at: ago(0), why: '', sent: false, paused: false },
      { uid: 'b3', from: '商城·前端', text: '按钮改成蓝色了，你看看。', at: ago(6), why: '两边来回很久了，要你点继续', sent: false, paused: true },
      { uid: 'b4', from: '商城·负责人', text: '改完告诉我。', at: ago(2), why: '等它忙完这一步', sent: false, paused: false },
    ] satisfies WaitingMail[],
  ],
  [
    /^sessions\/22\/subagents$/,
    {
      subagents: [
        { id: 's1', role: '查资料', type: 'research', status: 'running', activity: '正在读 checkout.tsx', steps: 12, prompt: '找出所有用到 useCheckout 的地方', startedAt: ago(4), updatedAt: ago(0) },
        { id: 's2', role: '跑测试', type: 'general', status: 'running', startedAt: ago(2), updatedAt: ago(0) },
        { id: 's3', role: '写文档', type: 'general', status: 'done', steps: 8, lastMessage: '写好了。', startedAt: ago(20), updatedAt: ago(9) },
      ] satisfies AgySubagent[],
    },
  ],
  [/^sessions\/\d+\/(mail|subagents)$/, []],
  [/^sessions\/\d+\/\w+-state$/, claude],
  [/^sessions\/\d+\/agy-usage$/, agyUsage],
  [/^sessions\/\d+\/\w+-usage$/, usage],
  [/^sessions\/\d+\/worktree$/, { isWorktree: false }],
  [/^sessions\/\d+\/files$/, files],
  [/^sessions\/\d+\/files\/changes$/, { root: '/home/demo/shop', cwd: '/home/demo/shop', files: [{ path: 'checkout.tsx', status: ' M', added: 48, removed: 17 }] }],
];

/** menus the server made out: with one to fill in, and one to tick */
const menus: Record<number, Choices> = {
  7: { question: '付款失败时怎么提示？', options: [{ n: 1, label: '留在原地并说明原因', selected: true }, { n: 2, label: '回到上一步', selected: false }, { n: 3, label: 'Type something.', selected: false, custom: true }] },
  8: { question: '这次要回归哪些页面？', multi: true, options: [{ n: 1, label: '结算页', selected: true, checked: true }, { n: 2, label: '商品页', selected: false, checked: false }, { n: 3, label: '订单页', selected: false, checked: false }] },
};

/** a menu the server didn't make out: its text only */
const unknownMenu = `  Teach auto mode about your environment?

    How you use Claude here     Mixed
  ❯ Also scan shell history     on
    Also scan your other repos  off

    Continue

  ↑/↓ to navigate · space to toggle · esc to cancel`;

/** what an agent at work has on its screen: more than fits */
const atWork = Array.from({ length: 40 }, (_, i) => `● 第 ${i + 1} 步：改 src/pages/checkout.tsx`).join('\n');
const retry = { enabled: true, intervalMin: 30, prompt: '继续', maxRetries: 16, apiError: 'API Error: 529 Overloaded', nextAt: NOW + 12 * MIN, attempts: 2, lastSentAt: ago(18), paused: false } satisfies AutoContinueState;
/** more of what a session is at */
const more: Record<number, object> = { 21: { preview: atWork }, 23: { autoContinue: retry }, 24: { error: 'Connection refused' } };

/** what has just changed, with the lists still as they were: one that has ended, one with AGY's survey up */
const now: Record<number, Status> = { 13: 'dead', 11: 'waiting' };
menus[11] = { question: 'AGY 弹出了使用体验问卷，挡住了输入框，跳过后才收得到消息', options: [{ n: 0, label: '跳过', selected: false }] };

/** What a live stream says when it opens. */
export function live(path: string, query: URLSearchParams): [string, unknown][] {
  if (path === 'events') return [['folders', folders], ['sessions', sessions]];
  return (query.get('s') ?? '').split(',').flatMap((s): [string, unknown][] => {
    const sid = Number(s.split(':')[0]);
    const row = sessions.find((x) => x.id === sid);
    const stopped = sid === 12 && { autoContinue: { enabled: false, intervalMin: 30, prompt: '继续', maxRetries: 16, apiError: 'API Error: 529 Overloaded', nextAt: null, attempts: 0, lastSentAt: null, paused: false, inProject: true, alarmSet: false } satisfies AutoContinueState };
    return row ? [['state', { sid, data: { status: now[sid] ?? row.status, preview: sid === 3 ? unknownMenu : '', error: '', ...stopped, ...more[sid], ...(menus[sid] && { choices: menus[sid] }) } }]] : [];
  });
}
