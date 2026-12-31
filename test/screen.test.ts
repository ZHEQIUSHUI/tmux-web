import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Screen, steadyPreview } from '../src/server/screen.js';

/** Draw lines (with optional SGR codes) on a fresh 100x20 screen. */
async function screen(lines: string[]) {
  const s = new Screen(100, 20);
  s.write(Buffer.from('\x1b[H\x1b[2J' + lines.join('\r\n')));
  await s.flush();
  return s;
}
const SEP = '─'.repeat(60);

test('idle Claude: footer mode, no update, no background', async () => {
  const s = await screen(['● done', SEP, '❯ ', SEP, '  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent']);
  const a = s.analyze();
  assert.equal(a.status, 'idle');
  assert.equal(a.mode, 'auto');
  assert.equal(a.update, false);
  assert.equal(a.background, '');
});

test('busy Claude with background tasks', async () => {
  const s = await screen(['✻ Working…', SEP, '❯ ', SEP, '  ⏵⏵ bypass permissions on · 1 shell, 1 monitor · esc to interrupt · ← 1 agent']);
  const a = s.analyze();
  assert.equal(a.status, 'busy');
  assert.equal(a.mode, 'bypassPermissions');
  assert.equal(a.background, '1 shell, 1 monitor');
});

test('permission prompt is "waiting"', async () => {
  const s = await screen(['Do you want to proceed?', '❯ 1. Yes', '  2. No']);
  assert.equal(s.analyze().status, 'waiting');
});

test('update notice above the input box', async () => {
  const s = await screen(['                     ✔ Update installed · Restart to update', SEP, '❯ ', SEP, '  ⏵⏵ auto mode on']);
  assert.equal(s.analyze().update, true);
  // newer Claude Code, also on the footer line itself
  const n = await screen(['                     ✔ Update installed · /restart to apply', SEP, '❯ ', SEP, '  ⏵⏵ auto mode on']);
  assert.equal(n.analyze().update, true);
  const f = await screen([SEP, '❯ ', SEP, '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent  ✔ Update installed · /restart to apply']);
  assert.equal(f.analyze().update, true);
  // talking about it in the conversation is not a notice
  const t = await screen(['❯ the docs say restart to update', '● ok', SEP, '❯ ', SEP, '  ⏵⏵ auto mode on']);
  assert.equal(t.analyze().update, false);
});

test('input box: typed text counts, dim placeholder does not', async () => {
  assert.equal((await screen([SEP, '❯ some draft', SEP])).hasPromptInput(), true);
  assert.equal((await screen([SEP, '❯ \x1b[2mTry "fix lint errors"\x1b[0m', SEP])).hasPromptInput(), false);
  assert.equal((await screen([SEP, '❯ ', SEP])).hasPromptInput(), false);
});

test('busy in a narrow window: footer has no "esc to interrupt", the spinner line still says so', async () => {
  const s = await screen(['  Inspecting files', '* Envisioning… (3m 36s · ↓ 18.3k tokens)', '  ⎿  Tip: Use /btw to ask', SEP, '❯ ', SEP, '  ⏵⏵ bypass permissions on · ← 1']);
  assert.equal(s.analyze().status, 'busy');
  // a finished turn is not busy
  const done = await screen(['● all done', '✻ Crunched for 4s · done 3:23 PM', SEP, '❯ ', SEP, '  ⏵⏵ bypass permissions on']);
  assert.equal(done.analyze().status, 'idle');
});

test('choices: AskUserQuestion with descriptions and an option after a rule', async () => {
  const s = await screen(['←  ☐ 颜色  ☐ 水果  ✔ Submit  →', '喜欢什么颜色？', '❯ 1. 红', '     红色', '  2. 蓝', '     蓝色', '  3. Type something.', SEP, '  4. Chat about this', 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel']);
  const a = s.analyze();
  assert.equal(a.status, 'waiting');
  assert.deepEqual(a.choices, {
    question: '喜欢什么颜色？',
    options: [
      { n: 1, label: '红', selected: true },
      { n: 2, label: '蓝', selected: false },
      { n: 3, label: 'Type something.', selected: false, custom: true },
      { n: 4, label: 'Chat about this', selected: false },
    ],
  });
});

test('choices: permission prompt; numbered text above is not a menu', async () => {
  const s = await screen(['Steps:', '1. build', '2. test', '', 'Do you want to proceed?', '❯ 1. Yes', '  2. Yes, and don\'t ask again', '  3. No', '', 'Esc to cancel']);
  const c = s.analyze().choices!;
  assert.equal(c.question, 'Do you want to proceed?');
  assert.deepEqual(c.options.map((o) => o.label), ['Yes', "Yes, and don't ask again", 'No']);
  // not waiting: no menu
  const idle = await screen(['1. build', '2. test', SEP, '❯ ', SEP, '  ⏵⏵ auto mode on']);
  assert.equal(idle.analyze().choices, null);
});

test('Codex: confirmation words in the conversation are not a live prompt', async () => {
  const s = await screen([
    '• Ran rg -n "Enter to confirm|Do you want to proceed?" src',
    '  └ Enter to confirm   ← only text that was searched for',
    '',
    '› Ask Codex to do anything',
    '',
    '  deepseek-flash high · ~/workspace · 接管当前项目',
    '  ? for shortcuts',
  ]);
  const a = s.analyze();
  assert.equal(a.status, 'idle');
  assert.equal(a.choices, null);
});

test('Codex: an old numbered menu above the live composer is not waiting', async () => {
  const s = await screen([
    '• Earlier question:',
    '  ❯ 1. Yes',
    '    2. No',
    '    3. Cancel',
    '',
    '› Ask Codex to do anything',
    '',
    '  deepseek-flash high · ~/workspace · 接管当前项目',
    '  ? for shortcuts',
  ]);
  assert.equal(s.analyze().status, 'idle');
  assert.equal(s.analyze().choices, null);
});

test('a confirmation without numbered options still counts when it is the live bottom line', async () => {
  const s = await screen(['Install it? (y/n)', '', '  ? for shortcuts']);
  assert.equal(s.analyze().status, 'waiting');
});

test('queued messages mean a turn is running even when a narrow footer drops the busy marker', async () => {
  const s = await screen(['  AIxF/z9t/3x/8AXo/4RiL', '', '❯ 感觉pid效果更好', '  ctrl+x ctrl+s to send now', SEP, '❯ Press up to edit queued messages', SEP, '  ⏵⏵ bypass permissions on · 1 shell, 1 monitor · …']);
  assert.equal(s.analyze().status, 'busy');
});

test("Claude's suggested next message: the dim text in an empty input box", async () => {
  const dim = (t: string) => `\x1b[2m${t}\x1b[0m`;
  const box = (prompt: string) => ['✻ Churned for 1m 11s', SEP, prompt, SEP, '  ⏵⏵ bypass permissions on (shift+tab to cycle)'];
  assert.equal((await screen(box('❯ ' + dim('还有什么要改的吗')))).analyze().suggestion, '还有什么要改的吗');
  // typed text is not a suggestion, and neither is the generic placeholder
  assert.equal((await screen(box('❯ 我自己打的字'))).analyze().suggestion, '');
  assert.equal((await screen(box('❯ ' + dim('Try "how does <filepath> work?"')))).analyze().suggestion, '');
});

test('Claude is back after a restart only when its box shows up below the launch line', async () => {
  const old = ['✻ Churned for 3s', SEP, '❯ ', SEP, '  ⏵⏵ bypass permissions on'];
  // the old UI lingers above the shell prompt where the command was typed: not ready yet
  assert.equal((await screen([...old, '$ claude --resume abc'])).claudeReady('claude --resume abc'), false);
  assert.equal((await screen([...old, '$ claude --resume abc', ' ▐▛███▜▌   Claude Code', SEP, '❯ ', SEP])).claudeReady('claude --resume abc'), true);
});

test('typed text in the box: not the queue hint, not queued messages above the box', async () => {
  const box = (rows: string[]) => screen(['✻ Working… (12s)', '', ...rows, '  ⏵⏵ bypass permissions on'].map((l) => l));
  // a queued message above the box and the queue hint inside it: nothing typed
  let s = await box(['❯ 感觉pid效果更好', SEP, '❯ Press up to edit queued messages', SEP]);
  assert.equal(s.hasPromptInput(), false);
  // something typed in the box
  s = await box([SEP, '❯ 还没发出去的字', SEP]);
  assert.equal(s.hasPromptInput(), true);
});

test('the live preview does not change with the blinking tool dot or the spinner glyph', () => {
  const a = '● Bash(sleep 3 && echo 1)\n  ⎿  Running…\n\n✢ Befuddling… (4s · ↓ 20 tokens)';
  const b = '  Bash(sleep 3 && echo 1)\n  ⎿  Running…\n\n· Befuddling… (4s · ↓ 20 tokens)';
  assert.equal(steadyPreview(a), steadyPreview(b));
  // indented output and plain text stay as they are
  assert.equal(steadyPreview('  ⎿  1\n  some output\n* a list item'), '  ⎿  1\n  some output\n* a list item');
});

test('live preview preserves scrollback lines from the current turn up to 150 lines', async () => {
  const s = new Screen(80, 20);
  const out = [
    '❯ earlier turn',
    'earlier output',
    '❯ current turn',
    '',
    ...Array.from({ length: 60 }, (_, i) => `log line ${i + 1}`),
    SEP,
    '❯ ',
    SEP,
    '  esc to interrupt',
  ];
  s.write(Buffer.from(out.join('\r\n')));
  await s.flush();
  const a = s.analyze();
  assert.equal(a.status, 'busy');
  assert.match(a.preview, /log line 1\b/);
  assert.match(a.preview, /log line 60\b/);
  assert.doesNotMatch(a.preview, /earlier output/);
  s.dispose();
});

test('a finished Claude turn is over even while background agents tick below the input box', async () => {
  const at = (end: string, clock: string, more: string[] = []) =>
    screen(['❯ go', '● All done.', end, SEP, '❯ ', SEP, '  ⏵⏵ bypass permissions on · 8 background tasks ·', '  ● main', `  ◯ general-purpose      6h 26m ${clock} · ↓ 327.1k toke…`, ...more]);
  const a = (await at('✻ Waiting for 1 background agent to finish', '40s')).analyze();
  const b = (await at('✻ Waiting for 1 background agent to finish', '41s')).analyze();
  assert.equal(a.status, 'idle');
  assert.equal(a.explicitIdle, true);
  assert.equal(a.talk, b.talk);
  assert.equal((await at('✻ Sautéed for 1m 40s · done 4:53 PM', '40s')).analyze().explicitIdle, true);
  // a long list of agents pushes the box further up
  const rows = Array.from({ length: 10 }, (_, i) => `  ◯ general-purpose      ${i}m 1s`);
  const c = (await at('✻ Waiting for 9 background agents to finish', '40s', rows)).analyze();
  assert.equal(c.explicitIdle, true);
  assert.equal(c.talk, a.talk.replace('1 background agent', '9 background agents'));
  // still working, or no closing line: not explicit
  assert.equal((await at('✶ Generating… (17s · ↓ 1.4k tokens · thinking)', '40s')).analyze().status, 'busy');
  for (const l of ["✶ Beboppin'… (1m 0s · ↓ 4.1k tokens)", "· Beboppin'… (45s · ↓ 3.3k tokens)", '✻ Fixing the tests… (12s)', '✻ Generating…']) assert.equal((await at(l, '40s')).analyze().status, 'busy', l);
});

/** As Claude Code draws it at that width: its name in the top edge, cut off once the line in front is used up. */
const boxed = async (cols: number, edge: string, box: string[], above = ['● 做完了', ''], below = ['  ⏵⏵ auto mode on (shift+tab to cycle)']) => {
  const s = new Screen(cols, 24);
  s.write(Buffer.from([...above, edge, ...box, '─'.repeat(cols), ...below].join('\r\n')));
  await s.flush();
  return s;
};
const EDGES: [string, number, string][] = [
  ['没有标题', 80, '─'.repeat(80)],
  ['有标题', 80, '─'.repeat(69) + ' 某某应用 ─'],
  ['横线只剩两格', 50, '── 某某应用的一个比较长的名字 demo project title ─'],
  ['窄屏，标题被截断', 40, ' 某某应用的一个比较长的名字 demo proj… ─'],
  ['更窄', 24, ' 某某应用的一个比较长… ─'],
  ['标题里有表情', 40, '─'.repeat(25) + ' 🚀 某某应用 ─'],
];

test('the input box is found with a name in its top edge, wide and narrow', async () => {
  for (const [what, cols, edge] of EDGES) {
    const empty = await boxed(cols, edge, ['❯ ']);
    assert.deepEqual([empty.promptBox(), empty.hasPromptInput(), empty.claudeReady(), empty.promptSuggestion()], ['empty', false, true, ''], what);
    const draft = await boxed(cols, edge, ['❯ 写到一半', '', '  第三行']);
    assert.deepEqual([draft.promptBox(), draft.hasPromptInput(), draft.promptSuggestion()], ['draft', true, ''], `${what}，有草稿`);
    const hint = await boxed(cols, edge, ['❯ \x1b[2m提交并推送\x1b[0m']);
    assert.deepEqual([hint.promptBox(), hint.hasPromptInput(), hint.promptSuggestion()], ['empty', false, '提交并推送'], `${what}，灰色建议`);
    const now = empty.analyze();
    assert.deepEqual([now.status, now.preview, now.talk], ['idle', '● 做完了', '● 做完了'], `${what}：边线不算正文`);
    const failed = await boxed(cols, edge, ['❯ '], ['❯ 开始', '', 'API Error: 529 Overloaded']);
    assert.match(failed.analyze().apiError, /529/, `${what}：看得到出错`);
  }
});

test('a menu over a box with a name, the agent gone, or a line of text that ends in a dash: no input box', async () => {
  const at = async (lines: string[], cols = 80) => {
    const s = new Screen(cols, 24);
    s.write(Buffer.from(lines.join('\r\n')));
    await s.flush();
    return s;
  };
  const none = async (what: string, lines: string[]) => {
    const s = await at(lines);
    assert.deepEqual([s.promptBox(), s.hasPromptInput(), s.claudeReady()], ['none', false, false], what);
  };
  const named = '─'.repeat(69) + ' 某某应用 ─';
  await none('菜单盖住', ['❯ 删掉它', '', '● Bash(rm x)', '─'.repeat(80), ' Bash command', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel']);
  await none('名字还在，下面是菜单', [named, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No']);
  await none('已经退出，只剩命令行', [named, '$ ']);
  assert.equal((await at([named, '❯ ', 'Resume this session with:', '$ '])).promptBox(), 'none', '没有下边线');
  await none('正文里短的一行，下面是以前说的话', ['● 分成两步 ─', '❯ 好的', '', '● 完成', '─'.repeat(80)]);
  await none('缩进的短行', [' 一 ─', '❯ 好的', '', '● 完成', '─'.repeat(80)]);
  await none('表格', ['┌────────────────────┬─────┐', '│ 页面               │ 改 ─', '❯ 好的', '└────────────────────┴─────┘', '─'.repeat(80)]);
  // what was said before is not taken for the box: the box is the one below
  const both = await at([' 小标题 ─', '❯ 以前说的', '', '● 做完了', '', named, '❯ ', '─'.repeat(80), '  ⏵⏵ auto mode on']);
  assert.deepEqual([both.promptBox(), both.hasPromptInput(), both.analyze().preview], ['empty', false, '● 做完了']);
});

test('a menu that only shows its keys at the bottom waits for the person; an agent at work does not', async () => {
  const over = (menu: string[], before = '✻ Brewed for 15s · done 2:30 PM') => screen([before, '', '❯ /cmd', '', SEP, ...menu]);
  const menus: [string, string[]][] = [
    ['auto-mode-setup', ['  Teach auto mode about your environment?', '', '    How you use Claude here     Mixed', '  ❯ Also scan shell history     on', '    Also scan your other repos  off', '', '    Continue', '', '  ↑/↓ to navigate · space to toggle · esc to cancel']],
    ['窄窗口折行', ['  ❯ Also scan shell history  on', '', '  ↑/↓ to navigate · space to toggle ·', '  esc to cancel']],
    ['export', ['  ❯ Copy to clipboard  Copy it', '    Save to file       Save it', '', '  ↑/↓ to navigate · enter to select · esc to cancel']],
    ['config', ['    Skip the /copy picker  off', '    ↓ 25 more', '', '  ↓ to navigate · ↑ to switch tabs · esc to go back']],
    ['permissions', ['  ❯ Add a new rule…', '', '  ↓ to navigate · ←/→ to switch · / to search · esc to close']],
    ['resume', ['  ⌕ type to search', '', '  ctrl+a to show all projects · ctrl+w to show all worktrees · esc to close']],
    ['help', ['  For more help: https://example.com', '', '  ←/→ to switch · esc to close']],
    ['hooks', ['  ❯ All events', '', '  enter to view · esc to close']],
  ];
  for (const [what, menu] of menus) {
    const a = (await over(menu)).analyze();
    assert.deepEqual([a.status, a.choices, a.suggestion], ['waiting', null, ''], what);
    assert.ok(a.preview.includes(menu[0].trim()), `${what}：看得到内容`);
  }
  // Codex' marker looks like its input box: nothing may be typed there
  const codex = await screen(['  Pick one', '', '› First', '  Second', '', '  enter to select · esc to go back']);
  assert.deepEqual([codex.analyze().status, codex.promptBox()], ['waiting', 'none']);

  const busy: [string, string[]][] = [
    ['AGY 输入框下面的 esc to cancel', ['⣷  Generating...', SEP, '> ', SEP, '  esc to cancel']],
    ['AGY 带模型名', ['⣷  Generating...', SEP, '> ', SEP, '  esc to cancel                    auto · Gemini 4 Neon · low']],
    ['Claude', ['✻ Working… (12s)', SEP, '❯ ', SEP, '  esc to interrupt']],
    ['没有输入框的 Claude', ['✻ Working… (12s · esc to interrupt)']],
  ];
  for (const [what, l] of busy) assert.equal((await screen(l)).analyze().status, 'busy', what);
  // the words in a reply, with the input box there, ask for nothing
  assert.equal((await screen(['● 菜单底部写着：', '  ↑/↓ to navigate · space to toggle · esc to cancel', SEP, '❯ ', SEP, '  ⏵⏵ auto mode on (shift+tab to cycle)'])).analyze().status, 'idle');
});

test("AGY's survey in place of its input box: a button to skip it, and not in the middle of a turn", async () => {
  const survey = ["\x1b[1m How's the CLI experience so far? Help us improve:\x1b[0m", ' [1] Good  [2] Fine  [3] Bad  [0] Skip'];
  const foot = (s: string) => `${s}${' '.repeat(40)}auto · Gemini Neon · high`;
  const idle = await screen(['> 跑一下测试', '', '  都过了。', '', ...survey, foot('? for shortcuts')]);
  const a = idle.analyze();
  assert.deepEqual([a.status, a.choices?.options, idle.survey()], ['waiting', [{ n: 0, label: '跳过', selected: false }], true]);
  const working = await screen(['> 跑一下测试', '', '  在跑。', '⣟ Loading...', ...survey, `${foot('esc to cancel')} · 1 task(s) · /tasks`]);
  assert.deepEqual([working.analyze().status, working.analyze().choices, working.survey()], ['busy', null, true]);
  assert.match(working.analyze().preview, /在跑/);
  // once it is gone, and where a reply only quotes it
  for (const l of [[], survey]) {
    const s = await screen(['> 跑一下测试', '', '  都过了。', ...l, SEP, '> ', SEP, foot('? for shortcuts')]);
    assert.deepEqual([s.analyze().status, s.survey()], ['idle', false]);
  }
});
