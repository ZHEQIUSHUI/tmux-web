import './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Host } from '../src/server/host.js';
import { claudeSubagents, parseClaudeSubagent, trimSubagents } from '../src/server/transcript.js';

const at = (s: number) => new Date(1_800_000_000_000 + s * 1000).toISOString();
const line = (type: 'user' | 'assistant', s: number, content: unknown, more: Record<string, unknown> = {}, msg: Record<string, unknown> = {}) =>
  JSON.stringify({ parentUuid: null, type, message: { ...(type === 'assistant' ? { model: 'claude-haiku-5-5' } : {}), role: type, content, ...msg }, timestamp: at(s), ...more });
const task = line('user', 0, '看看 "日志"\n第二行');
const bash = line('assistant', 2, [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test', description: 'x' } }], {}, { stop_reason: 'tool_use' });
const result = line('user', 5, [{ type: 'tool_result', tool_use_id: 't1', content: 'boom', is_error: true }]);
const report = line('assistant', 6, [{ type: 'tool_use', id: 't2', name: 'SubagentHandback', input: { message: '都好了' } }], {}, { stop_reason: 'tool_use' });
const meta = { agentType: 'general-purpose', description: '查日志', model: 'haiku' };
const NOW = 1_800_000_000_000 + 600_000;
const parse = (tail: string[], m: object = meta, started = 1, now = NOW) => parseClaudeSubagent('a1', m, task, tail.join('\n'), NOW, 2, started, now);

test('claude subagent: what it is doing and how it ended', () => {
  const run = parse([task, bash]);
  assert.equal(run.status, 'running'); // a command may take long
  assert.deepEqual([run.role, run.type, run.model, run.prompt, run.activity], ['查日志', 'general-purpose', 'claude-haiku-5-5', '看看 "日志"\n第二行', 'Bash: npm test']);
  // the Claude process it ran in is gone, or was started again since
  assert.equal(parse([task, bash], meta, 0).status, 'killed');
  assert.equal(parse([task, bash], meta, NOW).status, 'killed');

  const done = parse([task, bash, result, report], { ...meta, finished: true }, 0);
  assert.deepEqual([done.status, done.lastMessage, done.activity], ['done', '都好了', '都好了']);
  assert.deepEqual(done.recent?.map((r) => [r.role, r.text]), [['tool', 'npm test'], ['error', 'boom']]);
  // sent on with another message: `finished` is taken away again
  assert.equal(parse([task, report, line('user', 9, '再来一次')]).status, 'running');
  // versions that don't write `finished`
  const end = line('assistant', 7, [{ type: 'text', text: '完成' }], {}, { stop_reason: 'end_turn' });
  assert.equal(parse([task, end]).status, 'done');
  assert.equal(parse([task, end]).lastMessage, '完成');

  assert.equal(parse([task, bash, line('user', 8, [{ type: 'text', text: '[Request interrupted by user for tool use]' }])]).status, 'killed');
  const limit = parse([task, line('assistant', 8, [{ type: 'text', text: 'You hit your limit' }], { isApiErrorMessage: true }, { model: '<synthetic>', stop_reason: 'stop_sequence' })], { ...meta, finished: true });
  assert.deepEqual([limit.status, limit.activity, limit.model], ['error', 'You hit your limit', 'haiku']);
});

test('claude subagents: read from the files next to the conversation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tw sub-'));
  const sid = '55555555-5555-4555-8555-555555555555';
  const dir = path.join(root, 'projects/-x', sid, 'subagents');
  const parent = path.join(root, 'projects/-x', `${sid}.jsonl`);
  const local = new Host({ id: 1, name: 'l', kind: 'local', address: '', port: 22, ssh_user: '' } as any);
  try {
    assert.deepEqual(await claudeSubagents(local, parent), []);
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(root, 'sessions'));
    const now = Date.now();
    const write = (id: string, lines: string[], m: object, ageMs = 0) => {
      const f = path.join(dir, `agent-${id}.jsonl`);
      fs.writeFileSync(f, lines.join('\n') + '\n');
      fs.writeFileSync(f.replace('.jsonl', '.meta.json'), JSON.stringify(m));
      fs.utimesSync(f, (now - ageMs) / 1000, (now - ageMs) / 1000);
    };
    const live = (l: string) => JSON.stringify({ ...JSON.parse(l), timestamp: new Date(now).toISOString() });
    const huge = live(line('user', 0, [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(50_000) }]));
    write('a1', [task, live(bash), '{"type":"api-request","params":{"x":"\\"type\\":\\"tool_use\\""}}'], meta);
    write('a2', [task, bash, result, report], { ...meta, finished: true });
    write('a3', [task, live(report), huge], meta);
    write('old', [task, report], { ...meta, finished: true }, 3 * 24 * 3600_000);
    assert.deepEqual((await claudeSubagents(local, parent)).map((s) => [s.id, s.status]).sort(), [['a1', 'killed'], ['a2', 'done'], ['a3', 'killed']]);
    fs.writeFileSync(path.join(root, 'sessions', '1.json'), JSON.stringify({ pid: process.pid, sessionId: sid, startedAt: now - 60_000 }));
    const subs = await claudeSubagents(local, parent);
    assert.deepEqual(subs.map((s) => [s.id, s.status, s.steps]).sort(), [['a1', 'running', 1], ['a2', 'done', 2], ['a3', 'running', 1]]);
    assert.equal(subs.find((s) => s.id === 'a1')?.prompt, '看看 "日志"\n第二行');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('subagents: only the open one comes with its long texts', () => {
  const long = '第一行\n' + '字'.repeat(3000);
  const steps = Array.from({ length: 20 }, (_, i) => line('assistant', 10 + i, [{ type: 'text', text: long }], {}, { stop_reason: i < 19 ? 'tool_use' : 'end_turn' }));
  const sub = parse(steps, { ...meta, finished: true });
  assert.equal(sub.lastMessage, long);
  const [open] = trimSubagents([sub], 'a1');
  assert.deepEqual([open.lastMessage, open.recent!.length], [long, 20]);
  const [shut] = trimSubagents([sub], '');
  assert.deepEqual([shut.lastMessage!.length, shut.recent!.length, shut.recent![0].text.length], [600, 8, 220]);
});
