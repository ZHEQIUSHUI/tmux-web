import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Host } from '../src/server/host.js';
import { agentCommand, createGitWorktree, inspectGitWorktree, removeCleanWorktree, removeGitWorktree, validateGitRef } from '../src/server/sessions.js';
import type { HostRow, SessionRow } from '../src/server/db.js';
import { formatDiffNotesPrompt, parseDiffLines, type DiffNote } from '../src/web/diff-notes.js';
import { appPathOf, formatElementPrompt, sanitizeOuterHtml, type ElementSnapshot } from '../src/web/preview-picker.js';

const localHost = new Host({
  id: 1,
  name: 'local',
  kind: 'local',
  address: '',
  port: 22,
  ssh_user: '',
  owner_id: null,
  created_at: 0,
} as HostRow);

test('agy: agentCommand disables auto-update and forces file token storage when headless', () => {
  const row = {
    id: 1,
    host_id: 1,
    owner_id: 1,
    group_id: null,
    share: 'none',
    name: 'a',
    agent: 'agy',
    cwd: '/tmp',
    args: '',
    agent_session_id: null,
    transcript_path: null,
    tmux_name: null,
    tmux_socket: null,
    adopted: 0,
    note: '',
    created_at: 0,
  } as SessionRow;
  const cmd = agentCommand(row, false);
  assert.match(cmd, /AGY_CLI_DISABLE_AUTO_UPDATE=1/);
  assert.match(cmd, /AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1/);
});

test('worktree: validates refs and creates, inspects, and safely removes a linked git worktree', async () => {
  assert.equal(validateGitRef('feat/demo-1'), 'feat/demo-1');
  assert.throws(() => validateGitRef('-bad'));
  assert.throws(() => validateGitRef('a..b'));
  assert.throws(() => validateGitRef('foo;rm -rf /'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-wt-test-'));
  const repo = path.join(tmp, 'myrepo');
  try {
    fs.mkdirSync(repo);
    // `git init -b` needs git 2.28; pointing HEAD at main works on older git too (Ubuntu 20.04 ships 2.25)
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

    const mainInfo = await inspectGitWorktree(localHost, repo);
    assert.equal(mainInfo.isWorktree, false);

    const created = await createGitWorktree(localHost, repo, 'feat/parallel');
    assert.equal(created.repoName, 'myrepo');
    assert.equal(created.branch, 'feat/parallel');
    assert.equal(fs.existsSync(created.path), true);

    const wtInfo = await inspectGitWorktree(localHost, created.path);
    assert.equal(wtInfo.isWorktree, true);
    assert.equal(wtInfo.branch, 'feat/parallel');
    assert.equal(wtInfo.dirty, false);

    fs.writeFileSync(path.join(created.path, 'dirty.txt'), 'x');
    const dirtyInfo = await inspectGitWorktree(localHost, created.path);
    assert.equal(dirtyInfo.dirty, true);

    // 'clean' removal keeps whatever would be lost: untracked, changed, or committed on no branch
    assert.equal(await removeCleanWorktree(localHost, created.path), false);
    assert.equal(fs.existsSync(path.join(created.path, 'dirty.txt')), true);
    fs.rmSync(path.join(created.path, 'dirty.txt'));
    fs.writeFileSync(path.join(created.path, 'README.md'), 'changed\n');
    assert.equal(await removeCleanWorktree(localHost, created.path), false);
    execFileSync('git', ['checkout', '-q', '--detach'], { cwd: created.path });
    execFileSync('git', ['commit', '-qam', 'loose'], { cwd: created.path });
    assert.equal(await removeCleanWorktree(localHost, created.path), false);
    assert.equal(fs.readFileSync(path.join(created.path, 'README.md'), 'utf8'), 'changed\n');
    assert.equal(await removeCleanWorktree(localHost, repo), true, 'a main repository is skipped');
    const clean = await createGitWorktree(localHost, repo, 'feat/clean');
    assert.equal(await removeCleanWorktree(localHost, clean.path), true);
    assert.equal(fs.existsSync(clean.path), false);
    assert.match(execFileSync('git', ['branch'], { cwd: repo, encoding: 'utf8' }), /feat\/clean/);

    await removeGitWorktree(localHost, created.path);
    assert.equal(fs.existsSync(created.path), false);
    // Main repo must remain completely untouched
    assert.equal(fs.existsSync(path.join(repo, 'README.md')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('diff-notes: parses unified diff line numbers and formats unresolved notes into batch prompt', () => {
  const sample = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 111..222 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -10,3 +10,4 @@ function f() {',
    ' const keep = 1;',
    '-const oldVal = 2;',
    '+const newVal = 2;',
    '+const extra = 3;',
    ' return newVal;',
  ].join('\n');

  const lines = parseDiffLines(sample);
  assert.equal(lines[0].kind, 'hunk');
  assert.deepEqual(
    lines.slice(1).map((l) => [l.kind, l.oldLine, l.newLine]),
    [
      ['ctx', 10, 10],
      ['del', 11, undefined],
      ['add', undefined, 11],
      ['add', undefined, 12],
      ['ctx', 12, 13],
    ],
  );

  const notes: DiffNote[] = [
    { id: '1', file: 'src/a.ts', startLine: 11, endLine: 12, side: 'new', snippet: '+const newVal = 2;\n+const extra = 3;', comment: '把 extra 合并到配置里', at: 1 },
    { id: '2', file: 'src/a.ts', startLine: 11, endLine: 11, side: 'old', snippet: '-const oldVal = 2;', comment: '已解决的不要发', resolved: true, at: 2 },
  ];
  const prompt = formatDiffNotesPrompt(notes);
  assert.match(prompt, /`src\/a\.ts:11-12`/);
  assert.match(prompt, /把 extra 合并到配置里/);
  assert.doesNotMatch(prompt, /已解决的不要发/);
});

test('preview-picker: strips proxy prefix, sanitizes base64 HTML, and formats prompt', () => {
  assert.equal(appPathOf('/p/2/5173/demo/chat', '?model=qwen', '#top'), '/demo/chat?model=qwen#top');
  assert.equal(appPathOf('/p/1/8080'), '/');

  const bigB64 = 'A'.repeat(80);
  const cleaned = sanitizeOuterHtml(`<img src="data:image/png;base64,${bigB64}"  alt="x">`);
  assert.match(cleaned, /data:\.\.\.base64\.\.\./);

  const snap: ElementSnapshot = {
    selector: 'button.submit-btn',
    tag: 'button',
    text: '生成回复',
    rect: { x: 120, y: 420, w: 96, h: 36 },
    styles: { color: 'rgb(255, 255, 255)', 'border-radius': '8px' },
    attrs: { 'data-testid': 'run' },
    html: '<button class="submit-btn" data-testid="run">生成回复</button>',
    pagePath: '/demo',
  };
  const prompt = formatElementPrompt(snap, '把按钮宽度改成 100%');
  assert.match(prompt, /`\/demo`/);
  assert.match(prompt, /`button\.submit-btn`/);
  assert.match(prompt, /96×36 @ \(120, 420\)/);
  assert.match(prompt, /修改要求：把按钮宽度改成 100%/);
});
