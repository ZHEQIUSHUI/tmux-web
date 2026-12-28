import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmp } from './helpers.js';
import { Host } from '../src/server/host.js';
import { agentCommand, parseAgyHistory } from '../src/server/sessions.js';
import { agyConversationOf, agyState, agySubagents, agyTranscript, enrichAgySubagent, parseAgySubagents, parseLine, transcriptLogKey } from '../src/server/transcript.js';
import { parseAgyUsage } from '../src/server/agy-usage.js';
import { Screen, findChoices, steadyPreview } from '../src/server/screen.js';

const id = 'e2e5d29f-b173-4f93-a5a9-33f6f47bb960';
const local = new Host({ id: 0, name: 'local', kind: 'local', address: '', port: 0, ssh_user: '', owner_id: null, created_at: 0 });

test('agy: parses USER_INPUT, PLANNER_RESPONSE, GENERIC tool outputs and SYSTEM_MESSAGE', () => {
  const userLine = JSON.stringify({
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-12-12T10:15:15Z',
    content: '<USER_REQUEST>\n加上 agy 支持\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nTime\n</ADDITIONAL_METADATA>',
  });
  const u = parseLine('agy', userLine, 0);
  assert.equal(u.length, 1);
  assert.equal(u[0].role, 'user');
  assert.equal(u[0].text, '加上 agy 支持');
  assert.equal(u[0].at, Date.parse('2026-12-12T10:15:15Z'));

  const plannerLine = JSON.stringify({
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-12T10:15:20Z',
    model: 'gemini-4-neon-high',
    input_tokens: 9942,
    cache_read_tokens: 1200,
    output_tokens: 300,
    thinking: 'private reasoning',
    content: '好的，我先检查项目结构。',
    tool_calls: [
      { name: 'run_command', args: { CommandLine: '"ls -la"', toolSummary: '"List files"' } },
      { name: 'read_file', args: { Path: '"/home/me/package.json"' } },
    ],
  });
  const p = parseLine('agy', plannerLine, 100);
  assert.deepEqual(
    p.map((x) => [x.role, x.tool, x.text]),
    [
      ['assistant', undefined, '好的，我先检查项目结构。'],
      ['tool', 'run_command', 'ls -la'],
      ['tool', 'read_file', '/home/me/package.json'],
    ],
  );

  const okOut = JSON.stringify({
    step_index: 2,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'DONE',
    exit_code: 0,
    created_at: '2026-12-12T10:15:22Z',
    content: 'Created At: 2026-12-12T18:15:21+08:00\nCompleted At: 2026-12-12T18:15:22+08:00\nCommand exited with code 0.\n\nok',
  });
  const o1 = parseLine('agy', okOut, 200);
  assert.equal(o1[0].role, 'tool');
  assert.equal(o1[0].tool, 'result');
  assert.equal(o1[0].text, 'Command exited with code 0.\n\nok');

  const errOut = JSON.stringify({
    step_index: 3,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'DONE',
    exit_code: 1,
    created_at: '2026-12-12T10:15:23Z',
    content: 'command failed',
  });
  assert.equal(parseLine('agy', errOut, 300)[0].tool, 'error');

  const sysRestart = JSON.stringify({
    step_index: 4,
    source: 'SYSTEM',
    type: 'SYSTEM_MESSAGE',
    content: 'All your subagents and background tasks have been stopped due to server restart.',
  });
  assert.deepEqual(parseLine('agy', sysRestart, 400), []);
});

test('agy: transcript path, unique log key, and agyState context/model detection', async () => {
  const home = path.join(tmp, 'agy-home');
  const logDir = path.join(home, `.gemini/antigravity-cli/brain/${id}/.system_generated/logs`);
  fs.mkdirSync(logDir, { recursive: true });
  const fullPath = path.join(logDir, 'transcript_full.jsonl');
  fs.writeFileSync(
    fullPath,
    [
      JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 12000, cache_read_tokens: 30000 }),
      JSON.stringify({ type: 'GENERIC', content: 'done' }),
    ].join('\n') + '\n',
  );
  assert.equal(agyConversationOf(fullPath), id);
  assert.equal(transcriptLogKey('agy', fullPath), `${id}.jsonl`);

  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    assert.equal(await agyTranscript(local, id), fullPath);
    const st = await agyState(local, fullPath);
    assert.equal(st.model, 'gemini-4-neon-high');
    assert.equal(st.contextTokens, 42000);
    assert.equal(st.contextWindow, 1_000_000);
  } finally {
    process.env.HOME = oldHome;
  }
});

test('agy: history parses summaries, history prompts, and running locks', () => {
  const other = '04995bac-7a26-4bf5-871b-54fd32d2afc0';
  const out = [
    '@SUM',
    `${id}\tAdd AGY Support\t["file:///home/junda/tmux-web-dev"]\t2026-12-12 10:18:41.293969+00:00\t123456`,
    '@BRAIN',
    `${other}\t1797070000 4096`,
    '@HIST',
    JSON.stringify({ display: '加上 agy 支持', timestamp: 1797070515633, workspace: '/home/junda/tmux-web-dev', conversationId: id }),
    JSON.stringify({ display: '测试对话', timestamp: 1797070000000, workspace: '/tmp/a', conversationId: other }),
    '@RUN',
    id,
  ].join('\n');
  const list = parseAgyHistory(out);
  assert.equal(list.length, 2);
  assert.equal(list[0].id, id);
  assert.equal(list[0].title, 'Add AGY Support');
  assert.equal(list[0].cwd, '/home/junda/tmux-web-dev');
  assert.equal(list[0].lastPrompt, '加上 agy 支持');
  assert.equal(list[0].size, 123456);
  assert.deepEqual(list[0].running, {});
  assert.equal(list[1].id, other);
  assert.equal(list[1].cwd, '/tmp/a');
  assert.equal(list[1].lastPrompt, '测试对话');
  assert.equal(list[1].running, undefined);
});

test('agy: agentCommand builds new and resumed launch commands', () => {
  const base = { id: 1, name: 'x', owner_id: 1, group_id: null, share: 'none', cwd: '/x', transcript_path: null, host_id: 1, tmux_socket: null, tmux_name: null, adopted: 0, note: '', created_at: 0 } as const;
  const fresh = agentCommand({ ...base, agent: 'agy', agent_session_id: null, args: '--mode auto' } as any, false);
  assert.match(fresh, /agy --mode auto/);
  assert.match(fresh, /\.local\/bin/);
  const resumed = agentCommand({ ...base, agent: 'agy', agent_session_id: id, args: '--effort high' } as any, true);
  assert.match(resumed, new RegExp(`agy --conversation ${id} --effort high`));
});

test('agy: parseAgyUsage converts remaining_fraction into used pct', () => {
  const sample = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.91, reset_time: '2026-12-16T09:28:33Z' },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.75, reset_time: '2026-12-12T15:15:17Z' },
            ],
          },
        ],
      },
    },
  });
  const u = parseAgyUsage(sample, 1000);
  assert.equal(u.error, undefined);
  assert.equal(u.groups?.[0].buckets[0].pct, 9);
  assert.equal(u.groups?.[0].buckets[0].remainingPct, 91);
  assert.equal(u.groups?.[0].buckets[1].pct, 25);
});

test('agy: screen recognizes busy, footer modes, arrow trust prompt, and ignores slash completion', async () => {
  const s = new Screen(120, 20);
  const bar = '─'.repeat(60);
  s.write(
    Buffer.from(
      `\r\n> Reply with hi\r\n⣷  Generating...\r\n${bar}\r\n> \x1b[2mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m\r\n${bar}\r\nesc to cancel                                                              auto · Gemini 4 Neon · low`,
    ),
  );
  await s.flush();
  const a = s.analyze();
  assert.equal(a.status, 'busy');
  assert.equal(a.mode, 'auto');
  assert.equal(s.hasPromptInput(), false);
  assert.equal(s.claudeReady(), true);
  assert.equal(steadyPreview('⣷  Generating...'), '⠋  Generating...');
  s.dispose();

  const trust = findChoices([
    'Accessing workspace:',
    '/tmp',
    'Do you trust the contents of this project?',
    '',
    '> Yes, I trust this folder',
    '  No, exit',
    '',
    '  ↑/↓ Navigate · enter Confirm',
  ]);
  assert.deepEqual(trust, {
    question: 'Do you trust the contents of this project?',
    arrow: true,
    options: [
      { n: 1, label: 'Yes, I trust this folder', selected: true },
      { n: 2, label: 'No, exit', selected: false },
    ],
  });

  // slash autocomplete menu is NOT a confirmation prompt
  const slashMenu = findChoices([
    '> /',
    '─'.repeat(40),
    '> /add-dir            Add a directory',
    '  /agents             List agents',
    '  ↑/↓ Navigate · enter Select · tab Complete',
  ]);
  assert.equal(slashMenu, null);

  // idle AGY screen whose previous assistant reply mentions "esc to cancel" must NOT stay stuck busy,
  // and an empty ">" input box must NOT walk up into an echoed user prompt above it
  const idle = new Screen(100, 20);
  const sep = '─'.repeat(50);
  idle.write(
    Buffer.from(
      `\r\n${sep}\r\n> 之前的用户消息\r\n\r\n  已修复 esc to cancel 和 esc to interrupt 识别。\r\n\r\n${sep}\r\n>\r\n${sep}\r\n? for shortcuts`,
    ),
  );
  await idle.flush();
  assert.equal(idle.analyze().status, 'idle');
  assert.equal(idle.analyze().explicitIdle, true);
  assert.equal(idle.hasPromptInput(), false);
  idle.dispose();

  // AGY live preview immediately shows spinner right under echoed user prompt (no blank line between them)
  const gen = new Screen(80, 20);
  gen.write(
    Buffer.from(
      `\r\n${sep}\r\n> Run echo hi with\r\n  BypassSandbox true\r\n⣾  Generating...\r\n└ Tip: Use /btw\r\n${sep}\r\n>\r\n${sep}\r\nesc to cancel                             auto · Gemini 4 Neon · low`,
    ),
  );
  await gen.flush();
  const ga = gen.analyze();
  assert.equal(ga.status, 'busy');
  assert.match(ga.preview, /Generating\.\.\./);
  gen.dispose();

  // AGY command permission prompt with column-0 wrapped option lines is detected as waiting + choices
  const perm = new Screen(80, 25);
  perm.write(
    Buffer.from(
      [
        '',
        sep,
        '> Run command: ls /tmp',
        '',
        'Command',
        sep,
        '',
        'Requesting permission for:',
        '   ls /tmp',
        '',
        'Run this command?',
        '> 1. Yes, run command',
        "  2. Yes, and always allow in this conversation for commands that start with",
        "'ls'",
        "  3. Yes, and always allow for commands that start with 'ls' (Persist to",
        'settings.json)',
        '  4. No, cancel',
        '',
        '  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command',
        'esc to cancel                                 accept-edits · Gemini 4 Neon · low',
      ].join('\r\n'),
    ),
  );
  await perm.flush();
  const pa = perm.analyze();
  assert.equal(pa.status, 'waiting');
  assert.equal(pa.choices?.arrow, true);
  assert.equal(pa.choices?.question, 'Run this command?（ls /tmp）');
  assert.equal(pa.choices?.options.length, 4);
  assert.equal(pa.choices?.options[0].selected, true);
  assert.match(pa.choices?.options[1].label ?? '', /start with 'ls'$/);
  assert.match(pa.choices?.options[2].label ?? '', /Persist to settings\.json\)$/);
  perm.dispose();

  // multi-select checkbox prompt + Other custom option
  const multi = findChoices([
    'Which optimizations should we include?',
    '> [x] 1. Filter bar fix',
    '  [ ] 2. Keyboard shortcuts',
    '  [ ] 3. Other (type custom answer)',
    '',
    '  ↑/↓ Navigate · space Toggle · enter Confirm',
  ]);
  assert.deepEqual(multi, {
    question: 'Which optimizations should we include?',
    arrow: true,
    multi: true,
    options: [
      { n: 1, label: 'Filter bar fix', selected: true, checked: true },
      { n: 2, label: 'Keyboard shortcuts', selected: false, checked: false },
      { n: 3, label: 'Other (type custom answer)', selected: false, checked: false, custom: true },
    ],
  });
});

test('agy: parseAgySubagents tracks launch, reply, follow-up message, list sync, and kill; ignores task messages', () => {
  const subA = '11111111-1111-4111-8111-111111111111';
  const subB = '22222222-2222-4222-8222-222222222222';
  const parentLines = [
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-25T03:10:00Z',
      tool_calls: [
        { name: 'invoke_subagent', args: { TypeName: '"research"', Role: '"Codebase Researcher"', Model: '"flash"', Prompt: '"Inspect chat.tsx"' } },
        { name: 'invoke_subagent', args: { TypeName: '"self"', Role: '"Test Runner"', Prompt: '"Run unit tests"' } },
      ],
    }),
    JSON.stringify({
      type: 'GENERIC',
      created_at: '2026-12-25T03:10:01Z',
      content: `Created the following subagent:\n{\n  "conversationId": "${subA}",\n  "logAbsoluteUri": "file:///tmp/${subA}.jsonl"\n}\nThe subagent will send you a message.`,
    }),
    JSON.stringify({
      type: 'GENERIC',
      created_at: '2026-12-25T03:10:02Z',
      content: `Created the following subagent:\n{\n  "conversationId": "${subB}"\n}`,
    }),
    // Background task message with /task- must be ignored as a subagent
    JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-25T03:10:10Z',
      content: `[Message] timestamp=2026-12-25T03:10:10Z sender=${id}/task-99 priority=MESSAGE_PRIORITY_HIGH content=Task finished`,
    }),
    // Subagent A replies inside a GENERIC tool result's appended <SYSTEM_MESSAGE>
    JSON.stringify({
      type: 'GENERIC',
      created_at: '2026-12-25T03:10:20Z',
      content: `You have 2 active subagent(s):\n[{"role":"Codebase Researcher","type":"research","conversationId":"${subA}","state":"idle","lastStepTime":"2026-12-25T03:10:19Z"},{"role":"Test Runner","type":"self","conversationId":"${subB}","state":"running","lastStepTime":"2026-12-25T03:10:18Z"}]\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-25T03:10:20Z sender=${subA} priority=MESSAGE_PRIORITY_HIGH content=Found 3 files\n</SYSTEM_MESSAGE>`,
    }),
  ];

  const mid = parseAgySubagents(parentLines.join('\n'));
  assert.equal(mid.length, 2);
  // Running subagent B sorts ahead of done subagent A
  assert.equal(mid[0].id, subB);
  assert.equal(mid[0].role, 'Test Runner');
  assert.equal(mid[0].status, 'running');
  assert.equal(mid[1].id, subA);
  assert.equal(mid[1].role, 'Codebase Researcher');
  assert.equal(mid[1].model, 'flash');
  assert.equal(mid[1].status, 'done');
  assert.equal(mid[1].lastMessage, 'Found 3 files');

  // Follow-up send_message wakes A back to running; kill marks B killed
  parentLines.push(
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-25T03:11:00Z',
      tool_calls: [
        { name: 'send_message', args: { Recipient: `"${subA}"`, Message: '"Check style.css too"' } },
        { name: 'manage_subagents', args: { Action: '"kill"', ConversationIds: `["${subB}"]` } },
      ],
    }),
  );
  const after = parseAgySubagents(parentLines.join('\n'));
  const aAfter = after.find((s) => s.id === subA)!;
  const bAfter = after.find((s) => s.id === subB)!;
  assert.equal(aAfter.status, 'running');
  assert.match(aAfter.activity ?? '', /Check style\.css too/);
  assert.equal(bAfter.status, 'killed');

  // Timeline parseLine formats invoke_subagent cleanly and shows subagent reply meta line
  const launchItems = parseLine('agy', parentLines[0], 0);
  assert.equal(launchItems[0].tool, 'invoke_subagent');
  assert.match(launchItems[0].text, /Codebase Researcher \(research\): Inspect chat\.tsx/);
  const replyMeta = parseLine(
    'agy',
    JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-25T03:12:00Z',
      content: `[Message] timestamp=2026-12-25T03:12:00Z sender=${subA} priority=MESSAGE_PRIORITY_HIGH content=All clean`,
    }),
    500,
  );
  assert.deepEqual(replyMeta.map((x) => [x.role, x.text]), [['meta', '子 Agent 回复：All clean']]);
});

test('agy: enrichAgySubagent & agySubagents pull live progress from subagent transcripts', async () => {
  const home = path.join(tmp, 'agy-sub-home');
  const parentId = '33333333-3333-4333-8333-333333333333';
  const subId = '44444444-4444-4444-8444-444444444444';
  const parentDir = path.join(home, `.gemini/antigravity-cli/brain/${parentId}/.system_generated/logs`);
  const subDir = path.join(home, `.gemini/antigravity-cli/brain/${subId}/.system_generated/logs`);
  fs.mkdirSync(parentDir, { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });

  const parentFile = path.join(parentDir, 'transcript_full.jsonl');
  fs.writeFileSync(
    parentFile,
    [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-25T03:20:00Z',
        tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"research"', Role: '"Log Inspector"', Prompt: '"Check errors"' } }],
      }),
      JSON.stringify({
        type: 'GENERIC',
        created_at: '2026-12-25T03:20:01Z',
        content: `Created the following subagent:\n{"conversationId":"${subId}"}`,
      }),
    ].join('\n') + '\n',
  );

  const subFile = path.join(subDir, 'transcript_full.jsonl');
  fs.writeFileSync(
    subFile,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-25T03:20:01Z', content: 'Check errors' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon-high',
        created_at: '2026-12-25T03:20:03Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }],
      }),
    ].join('\n') + '\n',
  );

  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const subs = await agySubagents(local, parentFile);
    assert.equal(subs.length, 1);
    assert.equal(subs[0].id, subId);
    assert.equal(subs[0].status, 'running');
    assert.equal(subs[0].model, 'gemini-4-neon-high');
    assert.equal(subs[0].steps, 2);
    assert.equal(subs[0].activity, 'run_command: npm test');
    assert.equal(subs[0].recent?.length, 1);
  } finally {
    process.env.HOME = oldHome;
  }

  // Error detection and never resurrecting killed subagents
  const errored = enrichAgySubagent(
    { id: subId, role: 'Log Inspector', type: 'research', status: 'running', updatedAt: 1000 },
    JSON.stringify({ step_index: 2, type: 'ERROR_MESSAGE', created_at: '2026-12-25T03:21:00Z', content: 'API 503' }),
    2000,
    false,
    5000,
  );
  assert.equal(errored.status, 'error');
  assert.equal(errored.activity, 'API 503');

  const staysKilled = enrichAgySubagent(
    { id: subId, role: 'Log Inspector', type: 'research', status: 'killed', updatedAt: 1000 },
    JSON.stringify({ step_index: 2, type: 'USER_INPUT', created_at: '2026-12-25T03:21:00Z', content: 'hi' }),
    Date.now(),
  );
  assert.equal(staysKilled.status, 'killed');
});

test('agy: finished subagents delivered via USER_INPUT(SYSTEM) or final PLANNER_RESPONSE do not stay running', () => {
  const subA = '55555555-5555-4555-8555-555555555555';
  const subB = '66666666-6666-4666-8666-666666666666';
  const parentLines = [
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-28T12:00:00Z',
      tool_calls: [
        { name: 'invoke_subagent', args: { TypeName: '"research"', Role: '"Idle Wakeup Sub"', Prompt: '"Scan repo"' } },
        { name: 'invoke_subagent', args: { TypeName: '"self"', Role: '"Stop On Restart Sub"', Prompt: '"Build"' } },
      ],
    }),
    JSON.stringify({ type: 'GENERIC', created_at: '2026-12-28T12:00:01Z', content: `Created the following subagent:\n{"conversationId":"${subA}"}` }),
    JSON.stringify({ type: 'GENERIC', created_at: '2026-12-28T12:00:02Z', content: `Created the following subagent:\n{"conversationId":"${subB}"}` }),
    // Reactive wakeup when parent was idle: arrives as USER_INPUT with source=SYSTEM (array content blocks, without priority=)
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'SYSTEM',
      created_at: '2026-12-28T12:01:00Z',
      content: [{ type: 'text', text: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-28T12:01:00Z sender=${subA} content=Scan complete: 0 issues\n</SYSTEM_MESSAGE>` }],
    }),
  ];

  const parsed = parseAgySubagents(parentLines.join('\n'));
  const a = parsed.find((s) => s.id === subA)!;
  const b = parsed.find((s) => s.id === subB)!;
  assert.equal(a.status, 'done');
  assert.equal(a.lastMessage, 'Scan complete: 0 issues');
  assert.equal(b.status, 'running');

  // Timeline parseLine also shows reactive USER_INPUT(SYSTEM) subagent reply
  const metaItems = parseLine('agy', parentLines[3], 900);
  assert.deepEqual(metaItems.map((x) => [x.role, x.text]), [['meta', '子 Agent 回复：Scan complete: 0 issues']]);

  // Done subagent with trailing GENERIC / newer mtime must NOT flip back to running
  const replyTs = Date.parse('2026-12-28T12:01:00Z');
  const staysDone = enrichAgySubagent(
    a,
    [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-28T12:00:59Z', tool_calls: [{ name: 'send_message', args: {} }] }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2026-12-28T12:01:01Z', content: 'Message sent' }),
    ].join('\n'),
    replyTs + 4000,
    false,
    replyTs + 10_000,
  );
  assert.equal(staysDone.status, 'done');

  // Running subagent whose own transcript ends with a final DONE PLANNER_RESPONSE (no tool_calls) flips to done immediately
  const finishedInOwnLog = enrichAgySubagent(
    b,
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-28T12:02:00Z', content: 'Build succeeded.' }),
    Date.parse('2026-12-28T12:02:00Z'),
    false,
    Date.parse('2026-12-28T12:02:01Z'),
  );
  assert.equal(finishedInOwnLog.status, 'done');
  assert.equal(finishedInOwnLog.lastMessage, 'Build succeeded.');

  // Running subagent whose own transcript ends with send_message + GENERIC(>5s old) also flips to done
  const finishedSendMsg = enrichAgySubagent(
    b,
    [
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-28T12:02:00Z', tool_calls: [{ name: 'send_message', args: { Message: '"Done"' } }] }),
      JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'DONE', created_at: '2026-12-28T12:02:01Z', content: 'Sent' }),
    ].join('\n'),
    Date.parse('2026-12-28T12:02:01Z'),
    false,
    Date.parse('2026-12-28T12:02:08Z'),
  );
  assert.equal(finishedSendMsg.status, 'done');

  // Stop notice delivered in USER_INPUT(SYSTEM) kills remaining running subagents
  parentLines.push(
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'SYSTEM',
      created_at: '2026-12-28T12:05:00Z',
      content: 'All your subagents and background tasks have been stopped due to server restart.',
    }),
  );
  assert.equal(parseAgySubagents(parentLines.join('\n')).find((s) => s.id === subB)?.status, 'killed');
});
