import './helpers.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { api } from '../src/web/api';
import { tellFault } from '../src/web/fault';
import { isRetryableSendError, SendQueue } from '../src/web/send-queue';

// An answer that breaks off midway, as on a phone that is put away or has a poor connection.
let how: 'whole' | 'half' | 'empty' | 'slow' = 'whole';
const body = JSON.stringify({ id: 1, members: [], text: 'x'.repeat(5000) });
const server = http.createServer((req, res) => {
  if (req.url === '/refused') return void res.writeHead(409, { 'content-type': 'application/json' }).end('{"error":"忙","code":"busy"}');
  if (req.url === '/gateway') return void res.writeHead(502).end('<html>');
  res.writeHead(200, { 'content-type': 'application/json', ...(how !== 'empty' && { 'content-length': Buffer.byteLength(body) }) });
  if (how === 'whole') return void res.end(body);
  if (how === 'empty') return void res.end();
  res.write(body.slice(0, 2000));
  if (how === 'half') setTimeout(() => res.destroy(), 20);
});
let at = '';
before(() => new Promise<void>((r) => server.listen(0, '127.0.0.1', () => ((at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`), r()))));
after(() => (server.closeAllConnections(), server.close()));

test('an answer that broke off is an error, not an empty answer', async () => {
  how = 'whole';
  assert.equal((await api('GET', at)).id, 1);
  for (how of ['half', 'empty'] as const) {
    await assert.rejects(() => api('GET', at), { status: 0, code: 'cut', message: '连接中断，内容没有收全' });
    // done it is: said so, for nobody to do it twice
    await assert.rejects(() => api('POST', at, {}), { status: 0, code: 'cut', message: /已经办好了/ });
  }
  how = 'slow';
  await assert.rejects(() => api('GET', at, undefined, { timeoutMs: 80 }), { name: 'TimeoutError' });
  await assert.rejects(() => api('GET', `${at}/refused`), { status: 409, code: 'busy', message: '忙' });
  await assert.rejects(() => api('GET', `${at}/gateway`), { status: 502, message: 'HTTP 502' });
});

test('a message whose answer broke off is asked for again under the same id', async () => {
  how = 'half';
  assert.equal(isRetryableSendError(await api('POST', at, {}).catch((e) => e)), true);
  const ids: string[] = [];
  const end = await new Promise((done) => {
    const queue = new SendQueue({
      retryDelaysMs: [5, 5],
      transport: (_, b) => {
        ids.push(b.clientMsgId);
        if (ids.length === 2) how = 'whole';
        return api('POST', at, b);
      },
    });
    queue.enqueue({ sessionId: 1, key: 1, clientMsgId: 'same', text: 'x', onPhase: (p) => (p === 'sent' || p === 'failed') && done(p) });
  });
  assert.deepEqual([end, ids], ['sent', ['same', 'same']]);
});

test('what an error tells: its kind and where, never what the data was', () => {
  const of = (name: string, message: string, stack: string) => tellFault({ name, message, stack });
  assert.equal(
    of('TypeError', "Cannot read properties of undefined (reading 'map')", "TypeError: Cannot read properties of undefined (reading 'map')\n    at https://10.0.0.1:9/_tw/assets/main-AB12CD34.js:12:27\n    at S.P [as constructor] (https://10.0.0.1:9/_tw/assets/main-AB12CD34.js:13:5)\n    at Array.find (<anonymous>)"),
    "TypeError: Cannot read properties of undefined (reading 'map')\nmain-AB12CD34.js:12:27\nS.P main-AB12CD34.js:13:5",
  );
  // the iPhone's
  assert.equal(
    of('TypeError', "undefined is not an object (evaluating 'e.members.map')", 'q@https://box.example/_tw/assets/main-AB12CD34.js:12:27\n@https://box.example/_tw/assets/chunk-EF56GH78.js:1:2\n[native code]'),
    "TypeError: undefined is not an object (evaluating 'e.members.map')\nq main-AB12CD34.js:12:27\nchunk-EF56GH78.js:1:2",
  );
  const secret = 'hunter2';
  const at = '\n    at f (https://h/_tw/assets/main-AB12CD34.js:1:9)';
  for (const [name, message] of [
    ['SyntaxError', `Unexpected token 'h', "${secret}" is not valid JSON`],
    ['TypeError', `Cannot use 'in' operator to search for 'a' in ${secret}`],
    ['TypeError', `Cannot create property 'a' on string '${secret}'`],
    ['TypeError', `"${secret}" is not an object (evaluating 'a.b')`],
    ['TypeError', `x is not a function. (In 'x()', 'x' is "${secret}")`],
    ['InvalidCharacterError', `Failed to execute 'createElement' on 'Document': The tag name provided ('${secret}') is not a valid name.`],
    ['Error', `a\n    at ${secret} (https://h/_tw/assets/${secret}.js:1:2)\nb`],
    [secret + ' ' + secret, secret],
  ]) {
    const told = of(name, message, `${name}: ${message}${at}`);
    assert.ok(!told.includes(secret), told);
    assert.ok(told.endsWith('\nf main-AB12CD34.js:1:9'), told);
  }
  for (const odd of [null, undefined, secret, { message: 5 }]) assert.ok(tellFault(odd).startsWith('错误（'));
});
