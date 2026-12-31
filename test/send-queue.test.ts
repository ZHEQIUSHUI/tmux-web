import './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../src/web/api.js';
import { SendQueue, type SendPhase } from '../src/web/send-queue.js';
import { db } from '../src/server/db.js';
import { LiveSession } from '../src/server/sessions.js';
import type { SessionRow } from '../src/server/db.js';

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

test('send-queue: strictly preserves FIFO order across rapid sends and retries with same clientMsgId', async () => {
  const delivered: { text: string; clientMsgId: string }[] = [];
  let failFirstOnce = true;
  const phases1: SendPhase[] = [];
  const phases2: SendPhase[] = [];

  const q = new SendQueue({
    retryDelaysMs: [20, 20],
    transport: async (_sid, body) => {
      if (body.text === '第一句' && failFirstOnce) {
        failFirstOnce = false;
        throw new TypeError('Load failed');
      }
      await tick(15);
      delivered.push({ text: body.text, clientMsgId: body.clientMsgId });
    },
  });

  q.enqueue({ sessionId: 1, key: 1, clientMsgId: 'id-1', text: '第一句', onPhase: (p) => phases1.push(p) });
  q.enqueue({ sessionId: 1, key: 2, clientMsgId: 'id-2', text: '第二句', onPhase: (p) => phases2.push(p) });

  await tick(100);

  assert.deepEqual(delivered, [
    { text: '第一句', clientMsgId: 'id-1' },
    { text: '第二句', clientMsgId: 'id-2' },
  ]);
  assert.deepEqual(phases1, ['sending', 'retrying', 'sending', 'sent']);
  assert.deepEqual(phases2, ['queued', 'sending', 'sent']);
});

test('send-queue: poke immediately wakes retry backoff without reordering', async () => {
  const delivered: string[] = [];
  let attempts = 0;

  const q = new SendQueue({
    retryDelaysMs: [60_000],
    transport: async (_sid, body) => {
      attempts++;
      if (attempts === 1) throw new TypeError('Failed to fetch');
      delivered.push(body.text);
    },
  });

  q.enqueue({ sessionId: 2, key: 1, clientMsgId: 'a', text: 'msg-1' });
  q.enqueue({ sessionId: 2, key: 2, clientMsgId: 'b', text: 'msg-2' });
  await tick(15);
  assert.deepEqual(delivered, []);

  q.poke(2);
  await tick(25);
  assert.deepEqual(delivered, ['msg-1', 'msg-2']);
});

test('send-queue: permanent failure fails queued followers too so msg-2 never overtakes msg-1', async () => {
  const delivered: string[] = [];
  const failed: { key: number; error?: string }[] = [];

  const q = new SendQueue({
    retryDelaysMs: [10],
    transport: async (_sid, body) => {
      if (body.text === 'msg-1') throw new ApiError(409, 'session 已停止');
      delivered.push(body.text);
    },
  });

  q.enqueue({
    sessionId: 3,
    key: 1,
    clientMsgId: 'a',
    text: 'msg-1',
    onPhase: (p, err) => p === 'failed' && failed.push({ key: 1, error: err }),
  });
  q.enqueue({
    sessionId: 3,
    key: 2,
    clientMsgId: 'b',
    text: 'msg-2',
    onPhase: (p, err) => p === 'failed' && failed.push({ key: 2, error: err }),
  });

  await tick(30);
  assert.deepEqual(delivered, []);
  assert.equal(failed.length, 2);
  assert.equal(failed[0].key, 1);
  assert.equal(failed[1].key, 2);
});

test('send-queue: cancelling a retrying head advances queue to next message', async () => {
  const delivered: string[] = [];
  const q = new SendQueue({
    retryDelaysMs: [60_000],
    transport: async (_sid, body) => {
      if (body.text === 'msg-1') throw new TypeError('offline');
      delivered.push(body.text);
    },
  });

  q.enqueue({ sessionId: 4, key: 1, clientMsgId: 'a', text: 'msg-1' });
  q.enqueue({ sessionId: 4, key: 2, clientMsgId: 'b', text: 'msg-2' });
  await tick(15);
  assert.equal(q.cancel(4, 1), true);
  await tick(25);
  assert.deepEqual(delivered, ['msg-2']);
});

test('server LiveSession.serializeInput: serializes overlapping calls and deduplicates clientMsgId', async () => {
  const dummyRow = {
    id: 99,
    host_id: 1,
    owner_id: 1,
    group_id: null,
    share: 'none',
    name: 'test',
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
  // what was sent is noted with the session, so it has to be there
  db.exec("insert into users (id, username, password_hash, created_at) values (1, 'q', 'x', 1); insert into hosts (id, name, kind, address, ssh_user, created_at) values (1, 'q', 'local', '', '', 1)");
  db.prepare("insert into sessions (id, name, owner_id, share, agent, cwd, args, host_id, created_at) values (99, 'test', 1, 'none', 'agy', '/tmp', '', 1, 0)").run();
  const live = new LiveSession(dummyRow);
  const events: string[] = [];

  const p1 = live.serializeInput('dup-1', async (markSent) => {
    events.push('start-1');
    await tick(30);
    markSent();
    events.push('end-1');
  });
  const p2 = live.serializeInput('dup-1', async () => {
    events.push('should-not-run-dup');
  });
  const p3 = live.serializeInput('msg-2', async (markSent) => {
    events.push('start-2');
    await tick(10);
    markSent();
    events.push('end-2');
  });

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.deepEqual(r1, { dedup: false });
  assert.deepEqual(r2, { dedup: true });
  assert.deepEqual(r3, { dedup: false });
  assert.deepEqual(events, ['start-1', 'end-1', 'start-2', 'end-2']);
});

test('send-queue: not certain it got there: no retry by itself, and the page is told so', async () => {
  let tries = 0;
  const q = new SendQueue({
    retryDelaysMs: [5, 5],
    transport: async () => {
      if (++tries === 1) throw new TypeError('Failed to fetch'); // the server goes away
      throw new ApiError(409, '不确定有没有发出', 'unsure');
    },
  });
  const seen: unknown[] = [];
  q.enqueue({ sessionId: 7, key: 1, clientMsgId: 'u', text: '一', onPhase: (...a) => seen.push(a) });
  q.enqueue({ sessionId: 7, key: 2, clientMsgId: 'v', text: '二', onPhase: (p, e, unsure) => p === 'failed' && seen.push([p, unsure]) });
  await tick(60);
  assert.equal(tries, 2);
  assert.deepEqual(seen.slice(-2), [['failed', '不确定有没有发出', true], ['failed', false]]);
});
