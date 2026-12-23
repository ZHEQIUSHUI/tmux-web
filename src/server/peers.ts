import os from 'node:os';
import { config } from './config.js';
import { createApiToken } from './auth.js';
import { instanceId, q, type PeerRow, type UserRow } from './db.js';
import { MailError, peerFetch, pumpPeer } from './mail.js';

/**
 * Pairing two tmux-webs, once, from either side: each keeps the other's address and a token of the
 * account there. Then `tw send device/session` works both ways.
 */

const NAME = /^[^\s/'"\\]{1,30}$/;
export const checkName = (name: unknown, what: string) => {
  const n = String(name ?? '').trim();
  if (!NAME.test(n)) throw new MailError(400, `${what}：1 到 30 个字，不能有空格、斜杠和引号`);
  return n;
};

export function normalizeUrl(s: string): string {
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(s.trim()) ? s.trim() : `http://${s.trim()}`);
  } catch {
    throw new MailError(400, '地址不对，应该像 10.0.0.2:8080');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new MailError(400, '地址不对，应该像 10.0.0.2:8080');
  return u.origin;
}

/** Which tmux-web answers there, or null. */
export async function instanceAt(url: string, ms = 5000): Promise<string | null> {
  try {
    const res = await fetch(`${url}/_tw/api/agent/ping`, { signal: AbortSignal.timeout(ms), redirect: 'error' });
    return /^tmux-web (\w+)$/.exec((await res.text()).slice(0, 100))?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Addresses another machine might reach this server at; it tries them all. */
function ownUrls(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces()))
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push(`http://${a.address}:${config.port}`);
  return out;
}

async function tokenFrom(url: string, username: string, password: string, label: string): Promise<string> {
  const post = async (path: string, body: unknown, cookie = '') => {
    const res = await fetch(`${url}/_tw/api/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new MailError(400, `对方设备：${data.error || `HTTP ${res.status}`}`);
    return { data, cookie: res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') };
  };
  const { cookie } = await post('login', { username, password });
  const { token } = (await post('tokens', { name: label }, cookie)).data;
  await post('logout', {}, cookie).catch(() => {});
  return token;
}

export async function pair(user: UserRow, b: { url?: unknown; name?: unknown; myName?: unknown; username?: unknown; password?: unknown }) {
  const name = checkName(b.name, '那台设备的名字');
  const myName = checkName(b.myName, '这台设备的名字');
  const url = normalizeUrl(String(b.url ?? ''));
  const instance = await instanceAt(url);
  if (!instance) throw new MailError(502, '那个地址连不上，或者那边的 tmux-web 还没有更新');
  if (instance === instanceId) throw new MailError(400, '这就是本机');
  freeDevice(user.id, name, instance);
  const token = await tokenFrom(url, String(b.username ?? ''), String(b.password ?? ''), `设备配对：${myName}`);
  const own = createApiToken(user, `设备配对：${name}`);
  try {
    await peerFetch({ url, token }, 'POST', 'peers/accept', { name: myName, myName: name, urls: ownUrls(), token: own.token, tokenId: own.id, instance: instanceId }, 30_000);
  } catch (e: any) {
    q.deleteApiToken.run(own.id, user.id);
    throw new MailError(400, `对方设备：${e.message}`);
  }
  save(user, { name, my_name: myName, url, token, own_token_id: own.id, instance });
}

function freeDevice(ownerId: number, name: string, instance: string) {
  if (q.peersOf.all(ownerId).some((p) => p.name.toLowerCase() === name.toLowerCase() && p.instance !== instance)) throw new MailError(409, `已经有叫「${name}」的设备了`);
}

function save(user: UserRow, p: Omit<PeerRow, 'id' | 'owner_id' | 'created_at'>) {
  const old = q.peersOf.all(user.id).find((x) => x.instance === p.instance);
  if (old?.own_token_id && old.own_token_id !== p.own_token_id) q.deleteApiToken.run(old.own_token_id, user.id);
  q.insertPeer.run({ ...p, owner_id: user.id, created_at: Date.now() });
  const now = q.peersOf.all(user.id).find((x) => x.instance === p.instance);
  if (now) void pumpPeer(now.id);
}

/** The other side of pair(): find an address of the caller that works from here. */
export async function accept(user: UserRow, b: { name?: unknown; myName?: unknown; urls?: unknown; token?: unknown; instance?: unknown }, callerIp: string, callerToken: number | null) {
  const name = checkName(b.name, '设备名');
  const instance = String(b.instance ?? '');
  freeDevice(user.id, name, instance);
  const offered = (Array.isArray(b.urls) ? b.urls : []).slice(0, 30).map((u) => normalizeUrl(String(u)));
  // the address the call came from is the likeliest
  offered.sort((x, y) => Number(new URL(y).hostname === callerIp) - Number(new URL(x).hostname === callerIp));
  const found = await Promise.all(offered.map(async (u) => ((await instanceAt(u, 4000)) === instance ? u : null)));
  const url = found.find((u) => u);
  if (!url) throw new MailError(400, '从这边连不回去（两台设备要能互相访问）');
  save(user, { name, my_name: checkName(b.myName, '设备名'), url, token: String(b.token ?? ''), own_token_id: callerToken, instance });
}

export async function unpair(user: UserRow, id: number) {
  const p = q.peerById.get(id);
  if (!p || p.owner_id !== user.id) throw new MailError(404, '没有这个设备');
  await peerFetch(p, 'POST', 'peers/forget', { instance: instanceId }, 5000).catch(() => {});
  forget(user, p.instance);
}

export function forget(user: UserRow, instance: string) {
  const p = q.peersOf.all(user.id).find((x) => x.instance === instance);
  if (!p) return;
  if (p.own_token_id) q.deleteApiToken.run(p.own_token_id, user.id);
  q.deletePeer.run(p.id, user.id);
}

export interface FarSession {
  name: string;
  agent: string;
  host: string;
  cwd: string;
  note: string;
  status: string;
}
/** The sessions on the user's other devices; null: not reachable. */
export function farSessions(ownerId: number): Promise<{ peer: PeerRow; list: FarSession[] | null }[]> {
  return Promise.all(
    q.peersOf.all(ownerId).map(async (peer) => ({
      peer,
      list: await peerFetch(peer, 'GET', 'agent/sessions?here=1', undefined, 5000).then(
        (l) => (Array.isArray(l) ? l : null),
        () => null,
      ),
    })),
  );
}
