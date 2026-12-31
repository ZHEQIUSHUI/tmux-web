import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectApiError } from '../src/server/screen.js';
import { LiveSession, normalizeAutoContinue, parseAutoContinue } from '../src/server/sessions.js';
import { resolveJumpItemId, type ChatItem } from '../src/web/api.js';
import type { SessionRow } from '../src/server/db.js';

test('auto-continue: detectApiError catches real AGY/Claude/Codex API failures and rejects normal completions', () => {
  // Real API / provider / transport errors
  assert.ok(detectApiError(['● Ran 1 command', '✗ API error: 503 UNAVAILABLE']));
  assert.ok(detectApiError(['API Error: 529 {"type":"overloaded_error","message":"Overloaded"}']));
  assert.ok(detectApiError(['■ stream disconnected before completion']));
  assert.ok(detectApiError(['Error: fetch failed (ECONNRESET)', '  Please try again later.']));
  assert.ok(detectApiError(['✗ Rate limit exceeded (HTTP 429)']));
  // Real AGY 4-line wrapped 403 error from narrow tmux pane (with Error ID footer)
  assert.match(
    detectApiError([
      '● Explored 4 files (axera_...) (ctrl+o to expand)',
      '⚠ request failed (code 403): HTML response "Error',
      '403 (Forbidden)!!1"',
      'Error ID: a6fe2f1f-177a-4e2d-a328-e4e4a2b4da5e-',
      '30809',
    ]),
    /request failed \(code 403\)/,
  );
  // AGY names the error by its code: that is what the person reads, not the id under it
  const e404 = ['● Ran 2 commands', '⚠ NOT_FOUND (code 404): Requested entity was not found.', 'Error ID: 0f1e2d3c-0000-4000-8000-00000000abcd-', '123'];
  assert.match(detectApiError(e404), /NOT_FOUND \(code 404\): Requested entity/);
  assert.equal(detectApiError([...e404, '  已经恢复，继续做完了。']), '');
  assert.equal(detectApiError(['  接口返回 NOT_FOUND (code 404) 时要提示用户。']), '');
  // AGY 403 recovered below with normal Chinese reply -> MUST NOT trigger
  assert.equal(
    detectApiError([
      '⚠ request failed (code 403): HTML response "Error',
      '403 (Forbidden)!!1"',
      'Error ID: a6fe2f1f-177a-4e2d-a328-e4e4a2b4da5e-',
      '30809',
      '最新进度汇报：已经恢复继续跑完。',
    ]),
    '',
  );

  // Normal completed turns — MUST NEVER trigger!
  assert.equal(detectApiError(['所有测试已经通过，服务重启完成。']), '');
  assert.equal(detectApiError(['Done! Everything built cleanly with 0 errors.']), '');
  // Assistant discussing API errors in Chinese or Markdown backticks — MUST NEVER trigger!
  assert.equal(detectApiError(['检测到 API error 时会自动重试，比如 `API Error: 503`。']), '');
  assert.equal(detectApiError(['- Handle `RESOURCE_EXHAUSTED` and `503` gracefully']), '');
  // Agent hit a transient error earlier, auto-reconnected, and finished answering below — MUST NEVER trigger!
  assert.equal(detectApiError(['✗ API error: 503 UNAVAILABLE', '已自动重连并完成全部代码修改。']), '');
  assert.equal(detectApiError(['API Error: 529 Overloaded', '● Explored 3 files', '修复完成了。']), '');
});

test('auto-continue: normalizeAutoContinue clamps ranges and defaults blank prompt', () => {
  assert.deepEqual(parseAutoContinue(''), { enabled: false, intervalMin: 30, prompt: '继续', maxRetries: 16 });
  assert.deepEqual(normalizeAutoContinue({ enabled: true, intervalMin: 0, prompt: '   ', maxRetries: 999 }), {
    enabled: true,
    intervalMin: 1,
    prompt: '继续',
    maxRetries: 200,
  });
  assert.deepEqual(normalizeAutoContinue({ enabled: true, intervalMin: 45, prompt: '请继续刚才未完成的训练任务', maxRetries: 0 }), {
    enabled: true,
    intervalMin: 45,
    prompt: '请继续刚才未完成的训练任务',
    maxRetries: 0,
  });
});

test('auto-continue: watchdog only arms on API error, cancels on auto-reconnect/user input, and respects dismiss', () => {
  const row = {
    id: 999,
    host_id: 1,
    owner_id: 1,
    group_id: null,
    share: 'none',
    name: 'agy-night',
    agent: 'agy',
    cwd: '/tmp',
    args: '',
    agent_session_id: null,
    transcript_path: null,
    tmux_name: null,
    tmux_socket: null,
    adopted: 0,
    note: '',
    auto_continue: JSON.stringify({ enabled: true, intervalMin: 30, prompt: '继续', maxRetries: 16 }),
    created_at: 0,
  } as SessionRow;

  const live = new LiveSession(row);
  // Pretend stream is alive so armAutoContinue can arm timers
  (live as any).stream = { close() {} };
  try {
    // 1. Healthy idle turn -> never arms
    live.status = 'idle';
    live.handleAutoContinue('idle', '');
    assert.equal(live.autoContinueState().nextAt, null);

    // 2. Idle with real API error -> arms ~30 min ahead
    live.handleAutoContinue('idle', '✗ API error: 503 UNAVAILABLE');
    const armed = live.autoContinueState();
    assert.ok(armed.nextAt && armed.nextAt > Date.now() + 25 * 60_000);

    // 3. Agent auto-reconnects and becomes busy -> immediately cancels countdown
    live.status = 'busy';
    live.handleAutoContinue('busy', '');
    assert.equal(live.autoContinueState().nextAt, null);
    assert.equal(live.autoContinueState().apiError, '');

    // 4. Re-arms on another API error, then user cancels this occurrence -> stays unarmed for same error
    live.status = 'idle';
    live.handleAutoContinue('idle', 'API Error: 529 Overloaded');
    assert.ok(live.autoContinueState().nextAt !== null);
    live.cancelAutoContinuePending();
    assert.equal(live.autoContinueState().nextAt, null);
    live.handleAutoContinue('idle', 'API Error: 529 Overloaded');
    assert.equal(live.autoContinueState().nextAt, null);

    // 5. Manual user input clears dismissed state & cancels any timer
    live.onUserInput();
    live.handleAutoContinue('idle', 'API Error: 529 Overloaded');
    assert.ok(live.autoContinueState().nextAt !== null);
    live.onUserInput();
    assert.equal(live.autoContinueState().nextAt, null);
  } finally {
    live.stop();
  }
});

test('auto-continue: resolveJumpItemId locates exact messageId, falls back to user prompt at offset, and defers when older pages needed', () => {
  const items: ChatItem[] = [
    { id: '1000:0', role: 'user', text: '先跑测试' },
    { id: '1200:0', role: 'assistant', text: '好的，开始跑测试' },
    { id: '2000:0', role: 'meta', text: 'system notice' },
    { id: '2100:0', role: 'user', text: '继续' },
    { id: '2400:0', role: 'assistant', text: '已恢复继续执行' },
  ];

  // Exact messageId match
  assert.equal(resolveJumpItemId(items, { messageId: '2100:0', offset: 2000 }), '2100:0');

  // Offset-only fallback skips non-rendered meta item and picks the first user message at >= offset
  assert.equal(resolveJumpItemId(items, { offset: 2000 }), '2100:0');

  // Offset pointing past the last user message falls back to assistant reply at >= offset
  assert.equal(resolveJumpItemId(items, { offset: 2200 }), '2400:0');

  // Offset beyond current items returns null (waiting for SSE catch-up)
  assert.equal(resolveJumpItemId(items, { offset: 3000 }), null);

  // Target older than current pageStart with hasMore=true returns null so caller loads older pages first
  assert.equal(resolveJumpItemId(items, { messageId: '500:0', offset: 500 }, { pageStart: 1000, hasMore: true }), null);
  assert.equal(resolveJumpItemId(items, { offset: 500 }, { pageStart: 1000, hasMore: true }), null);

  // Once hasMore=false, falls back to earliest user item >= offset
  assert.equal(resolveJumpItemId(items, { offset: 500 }, { pageStart: 1000, hasMore: false }), '1000:0');
});
