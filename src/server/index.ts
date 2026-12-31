import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { holdFile, plainName, putUpload, uploadName } from './attach.js';
import { config } from './config.js';
import { freeName, instanceId, db, groupIdsOf, q, type Agent, type FolderRow, type HostRow, type Role, type SessionRow, type Share, type UserRow, type MailRow, type PeerRow } from './db.js';
import { createApiToken, clientIp, currentUser, endSession, isSecureRequest, hashPassword, renewSession, loginLockedFor, recordLogin, sameOrigin, startSession, tokenIdOf, verifyLogin, verifyPassword } from './auth.js';
import { HttpError, readJson, readText, sendBody, sendJson, serveStatic, Sse } from './http.js';
import { ensureSshKey, forgetHost, getHost, publicKey, type Host } from './host.js';
import {
  accessOf,
  adoptSession,
  agyHistoryCached,
  backend,
  canManageSession,
  claudeHistoryCached,
  codexHistoryCached,
  codexProfiles,
  listExistingTmux,
  createSession,
  deleteSession,
  dropRecord,
  goingAway,
  keepSession,
  canUseHost,
  deleteSessionsOf,
  getLive,
  hub,
  inspectGitWorktree,
  normalizeSessionCwd,
  restartSession,
  restoreAll,
  sessionView,
  typedOut,
  suggestDirs,
  updateSession,
  updateSessionAutoContinue,
  type Access,
  type LiveSession,
} from './sessions.js';
import { lookAtDir, lookAtNew } from './project-dir.js';
import { agyUsage } from './agy-usage.js';
import { claudeUsage } from './claude-usage.js';
import { agyState, agySubagents, claudeState, claudeSubagents, trimSubagents, codexArgsState, codexState, followLog, readFull, readImage, readPage, searchLog, transcriptLogKey } from './transcript.js';
import { changes, diff, fileSize, imageFile, insideCwd, listDir, readPart, search, streamFile, streamPart } from './files.js';
import { shrink, thumbWidth } from './thumb.js';
import { hostStats } from './stats.js';
import { latestVersion, releaseFile } from './app-updates.js';
import { notices, noticesFor, visible, visible as visibleNotice, type Notice } from './notify.js';
import { allowMore, awaitAnswer, dispatch, HOLD_SAY, holdOf, takeBack, MailError, markMail, send as sendMail, sendNow, peerFetch, resumeMail, sessionOfThread, sessionOfToken, waitingFor, whatPeerSaid } from './mail.js';
import { deleteDoc, listDocs, readDoc, saveDoc } from './docs.js';
import { accept, farSessions, forget, pair, unpair } from './peers.js';
import {
  addProjectMember,
  formerMate,
  recallMember,
  startFolders,
  tellAlarms,
  tellTalk,
  tellTidying,
  setBoardParts,
  broadcastProject,
  sayToMember,
  createProject,
  createTask,
  deleteProject,
  deleteProjectKv,
  deleteTask,
  getProjectDetail,
  getProjectTalk,
  getProjectPresets,
  saveOwnRole,
  listProjects,
  removeProjectMember,
  replaceProjectMember,
  setMemberSubagents,
  setProjectStatus,
  successor,
  teammate,
  updateProject,
  updateProjectMember,
  updateTask,
  upsertProjectKv,
  projectFor,
} from './projects.js';
import {
  recalledBy,
  agentRecall,
  agentRestart,
  agentHeld,
  agentBroadcast,
  agentInfo,
  agentReport,
  agentTasks,
  agentTeam,
  agentBoard,
  agentDismiss,
  agentHire,
  agentRole,
} from './project-cli.js';
import { addProjectAlarm, agentAlarm, alarmReadings, listProjectAlarms, removeProjectAlarm, startAlarms, updateProjectAlarm } from './project-alarms.js';
import { addProjectDoc, agentDoc, checkUpload, listProjectDocs, projectDocScope, removeProjectDoc, uploadProjectDoc } from './project-docs.js';
import { removeRole } from './roles.js';
import { watchExits } from './exits.js';
import { watchHeld } from './held.js';
import { parsePreviewPath, previewCookie, proxyHttp, proxyUpgrade, readPreviewCookie, type ProxyTarget } from './proxy.js';

// ---------- helpers ----------

const USERNAME = /^[a-z][a-z0-9_-]{1,30}$/;
const ALLOWED_KEYS = new Set(['Enter', 'Escape', 'Tab', 'BTab', 'Up', 'Down', 'Left', 'Right', 'Space', 'BSpace', 'C-c', 'C-d', 'C-l', 'M-m', 'y', 'n', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9']);

function folderView(f: FolderRow) {
  return { id: f.id, name: f.name, note: f.note, position: f.position };
}

function publicUser(u: UserRow) {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    disabled: !!u.disabled,
    seeAllSessions: !!u.see_all_sessions,
    groups: groupIdsOf(u.id),
    defaults: { codexArgs: config.codexArgs, agyArgs: config.agyArgs },
    prefs: readPrefs(u),
  };
}

/** View settings kept per account (so every device has them): name → check of the value. */
const PREFS: Record<string, (v: unknown) => boolean> = {
  recentMin: (v) => typeof v === 'number' && v > 0 && v <= 24 * 60,
  recentOff: (v) => typeof v === 'boolean',
  mailRounds: (v) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 1000,
};
function readPrefs(u: UserRow): Record<string, unknown> {
  try {
    const o = JSON.parse(u.prefs || '{}');
    return o && typeof o === 'object' ? o : {};
  } catch {
    return {};
  }
}

function requireUser(req: IncomingMessage): UserRow {
  const u = currentUser(req);
  if (!u) throw new HttpError(401, '未登录');
  return u;
}

function requireAdmin(req: IncomingMessage): UserRow {
  const u = requireUser(req);
  if (u.role !== 'admin') throw new HttpError(403, '需要管理员权限');
  return u;
}

function sessionFor(user: UserRow, idStr: string, need: Access) {
  const row = q.sessionById.get(Number(idStr));
  const access = row ? accessOf(user, row) : 'none';
  if (!row || access === 'none') throw new HttpError(404, 'session 不存在');
  if (need === 'control' && access !== 'control') throw new HttpError(403, '只读权限');
  const live = getLive(row.id);
  if (!live) throw new HttpError(404, 'session 不存在');
  return { row, live, access };
}

function validPassword(p: unknown): string {
  if (typeof p !== 'string' || p.length < 6) throw new HttpError(400, '密码至少 6 位');
  return p;
}

// ---------- routes ----------

type Handler = (req: IncomingMessage, res: ServerResponse, params: string[], url: URL) => Promise<void> | void;
const routes: { method: string; re: RegExp; handler: Handler }[] = [];
const route = (method: string, pattern: string, handler: Handler) =>
  routes.push({ method, re: new RegExp('^' + pattern.replace(/:\w+/g, '([^/]+)') + '$'), handler });

route('POST', '/_tw/api/login', async (req, res) => {
  const { username, password } = await readJson(req);
  const name = String(username || '').trim().toLowerCase();
  const ip = clientIp(req);
  const wait = loginLockedFor(name, ip);
  if (wait > 0) throw new HttpError(429, `尝试次数过多，请 ${Math.ceil(wait / 60000)} 分钟后再试`);
  const user = verifyLogin(name, String(password || ''));
  recordLogin(name, ip, !!user);
  if (!user) throw new HttpError(401, '账号或密码错误');
  startSession(req, res, user);
  sendJson(req, res, 200, publicUser(user));
});

route('POST', '/_tw/api/logout', (req, res) => {
  endSession(req, res);
  sendJson(req, res, 200, { ok: true });
});

route('GET', '/_tw/api/me', (req, res) => {
  const user = requireUser(req);
  renewSession(req, res);
  sendJson(req, res, 200, publicUser(user));
});

route('PUT', '/_tw/api/me/prefs', async (req, res) => {
  const user = requireUser(req);
  const b = await readJson(req);
  const prefs = readPrefs(user);
  for (const [k, ok] of Object.entries(PREFS)) if (k in b && ok(b[k])) prefs[k] = b[k];
  q.setPrefs.run(JSON.stringify(prefs), user.id);
  sendJson(req, res, 200, prefs);
});

route('POST', '/_tw/api/me/password', async (req, res) => {
  const user = requireUser(req);
  const { oldPassword, newPassword } = await readJson(req);
  if (!verifyPassword(String(oldPassword || ''), user.password_hash)) throw new HttpError(400, '原密码错误');
  const hash = hashPassword(validPassword(newPassword));
  qUpdatePassword(user.id, hash);
  sendJson(req, res, 200, { ok: true });
});

// --- sessions ---

route('GET', '/_tw/api/sessions', (req, res) => {
  sendJson(req, res, 200, sessionView(requireUser(req)));
});

route('POST', '/_tw/api/sessions', async (req, res) => {
  const user = requireUser(req);
  const b = await readJson(req);
  const agent = b.agent as Agent;
  if (!['claude', 'codex', 'agy', 'bash'].includes(agent)) throw new HttpError(400, 'agent 无效');
  const host = q.hostById.get(Number(b.hostId));
  if (!host || !canUseHost(user, host)) throw new HttpError(400, '主机无效');
  const share = (['none', 'view', 'control'].includes(b.share) ? b.share : 'none') as Share;
  const groupId = b.groupId ? Number(b.groupId) : null;
  if (groupId !== null && user.role !== 'admin' && !groupIdsOf(user.id).includes(groupId)) throw new HttpError(400, '不在该分组');
  const args = String(b.args || '').replace(/[\r\n]/g, ' ').slice(0, 500);
  const resumeId = b.resumeId ? String(b.resumeId) : undefined;
  if (resumeId && (agent === 'bash' || !/^[0-9a-f-]{36}$/.test(resumeId))) throw new HttpError(400, '历史会话无效');
  const worktree =
    b.worktree && typeof b.worktree === 'object' && typeof b.worktree.branch === 'string' && b.worktree.branch.trim()
      ? { branch: b.worktree.branch.trim(), base: typeof b.worktree.base === 'string' ? b.worktree.base.trim() : undefined }
      : undefined;
  try {
    const row = await createSession(user, {
      resumeId,
      fork: !!b.fork,
      name: String(b.name || '').trim().slice(0, 60),
      agent,
      hostId: host.id,
      cwd: normalizeSessionCwd(typeof b.cwd === 'string' ? b.cwd : undefined),
      args,
      groupId,
      share,
      worktree,
    });
    sendJson(req, res, 200, { id: row.id });
  } catch (e: any) {
    throw new HttpError(500, `创建失败：${e.message}`);
  }
});

route('PATCH', '/_tw/api/sessions/:id', async (req, res, [id]) => {
  const user = requireUser(req);
  const { row } = sessionFor(user, id, 'control');
  const b = await readJson(req);
  // anyone who can operate a session may annotate it or adjust its launch options
  if (typeof b.note === 'string') {
    q.setNote.run(b.note.trim().slice(0, 500), row.id);
    hub.emit('list');
  }
  if (typeof b.agentMail === 'boolean') {
    q.setAgentMail.run(b.agentMail ? 1 : 0, row.id);
    row.agent_mail = b.agentMail ? 1 : 0;
    const live = getLive(row.id);
    if (live) live.row.agent_mail = row.agent_mail;
    hub.emit('list');
  }
  if (typeof b.args === 'string') {
    updateSession(row.id, { args: b.args.replace(/[\r\n]/g, ' ').trim().slice(0, 500) });
  }
  if (b.autoContinue && typeof b.autoContinue === 'object' && row.agent !== 'bash') {
    updateSessionAutoContinue(row.id, b.autoContinue);
  }
  const changesMore = b.name !== undefined || b.groupId !== undefined || b.share !== undefined;
  if (!changesMore) return sendJson(req, res, 200, { ok: true });
  if (!canManageSession(user, row)) throw new HttpError(403, '只有创建者可以修改');
  const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 60) : undefined;
  // agents address each other by name; a session of the user's may already have this one
  if (name && freeName(row.owner_id, name, row.id) !== name.replace(/\s+/g, ' ')) throw new HttpError(409, `已经有叫「${name}」的会话了，换个名字`);
  updateSession(row.id, {
    name: name?.replace(/\s+/g, ' '),
    groupId: b.groupId === undefined ? undefined : b.groupId ? Number(b.groupId) : null,
    share: ['none', 'view', 'control'].includes(b.share) ? b.share : undefined,
  });
  sendJson(req, res, 200, { ok: true });
});

/** Put a session into one of your folders (folderId null: take it out). */
route('PUT', '/_tw/api/sessions/:id/folder', async (req, res, [id]) => {
  const user = requireUser(req);
  const { row } = sessionFor(user, id, 'view');
  const { folderId } = await readJson(req);
  if (folderId === null || folderId === undefined) q.unassignFolder.run(user.id, row.id);
  else {
    const f = q.folderById.get(Number(folderId));
    if (!f || f.owner_id !== user.id) throw new HttpError(404, '文件夹不存在');
    q.assignFolder.run(user.id, row.id, f.id);
  }
  hub.emit('list');
  sendJson(req, res, 200, { ok: true });
});

/** Take a session out of 最近 (hidden: true) until it is used again, or put it back. */
route('PUT', '/_tw/api/sessions/:id/recent', async (req, res, [id]) => {
  const user = requireUser(req);
  const { row, live } = sessionFor(user, id, 'view');
  const { hidden } = await readJson(req);
  if (hidden) q.hideRecent.run(user.id, row.id, live.activityAt || row.created_at);
  else q.unhideRecent.run(user.id, row.id);
  hub.emit('list');
  sendJson(req, res, 200, { ok: true });
});

// --- folders (personal) ---

route('GET', '/_tw/api/folders', (req, res) => {
  sendJson(req, res, 200, q.foldersOf.all(requireUser(req).id).map(folderView));
});

route('POST', '/_tw/api/folders', async (req, res) => {
  const user = requireUser(req);
  const b = await readJson(req);
  const name = String(b.name || '').trim().slice(0, 40);
  if (!name) throw new HttpError(400, '文件夹名不能为空');
  const position = Math.max(0, ...q.foldersOf.all(user.id).map((f) => f.position + 1));
  const info = q.insertFolder.run(user.id, name, String(b.note || '').trim().slice(0, 500), position, Date.now());
  hub.emit('list');
  sendJson(req, res, 200, folderView(q.folderById.get(Number(info.lastInsertRowid))!));
});

route('PATCH', '/_tw/api/folders/:id', async (req, res, [id]) => {
  const user = requireUser(req);
  const f = q.folderById.get(Number(id));
  if (!f || f.owner_id !== user.id) throw new HttpError(404, '文件夹不存在');
  const b = await readJson(req);
  const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 40) : f.name;
  const note = typeof b.note === 'string' ? b.note.trim().slice(0, 500) : f.note;
  const position = Number.isFinite(b.position) ? Number(b.position) : f.position;
  q.updateFolder.run(name, note, position, f.id);
  hub.emit('list');
  sendJson(req, res, 200, folderView(q.folderById.get(f.id)!));
});

route('DELETE', '/_tw/api/folders/:id', (req, res, [id]) => {
  const user = requireUser(req);
  const f = q.folderById.get(Number(id));
  if (!f || f.owner_id !== user.id) throw new HttpError(404, '文件夹不存在');
  // its sessions just become unfiled
  q.deleteFolder.run(f.id);
  hub.emit('list');
  sendJson(req, res, 200, { ok: true });
});

route('GET', '/_tw/api/sessions/:id/worktree', async (req, res, [id]) => {
  const { row, live } = sessionFor(requireUser(req), id, 'view');
  if (row.adopted || !live.host) return sendJson(req, res, 200, { isWorktree: false });
  sendJson(req, res, 200, await inspectGitWorktree(live.host, row.cwd));
});

route('DELETE', '/_tw/api/sessions/:id', async (req, res, [id], url) => {
  const user = requireUser(req);
  const { row } = sessionFor(user, id, 'control');
  if (!canManageSession(user, row)) throw new HttpError(403, '只有创建者可以删除');
  // its machine won't come back: only the record here (of one already waiting to be deleted)
  if (url.searchParams.get('recordOnly') === '1') await dropRecord(row.id);
  else {
    const keptWorktree = await deleteSession(row.id, { removeWorktree: url.searchParams.get('removeWorktree') === '1' });
    return sendJson(req, res, 200, { ok: true, ...(keptWorktree ? { keptWorktree } : {}) });
  }
  sendJson(req, res, 200, { ok: true });
});

/** Not to be deleted after all. */
route('POST', '/_tw/api/sessions/:id/keep', async (req, res, [id]) => {
  const user = requireUser(req);
  const { row } = sessionFor(user, id, 'control');
  if (!canManageSession(user, row)) throw new HttpError(403, '只有创建者可以取消删除');
  await keepSession(row.id);
  sendJson(req, res, 200, { ok: true });
});

/** Restart just the claude/agy process (keeps the tmux session and the conversation). */
route('POST', '/_tw/api/sessions/:id/restart-agent', async (req, res, [id]) => {
  const { live } = sessionFor(requireUser(req), id, 'control');
  const b = await readJson(req).catch(() => ({}));
  const args = typeof b.args === 'string' ? b.args.replace(/[\r\n]/g, ' ').trim().slice(0, 500) : undefined;
  try {
    // it has ended: nothing there to restart, so all of it is started again (one taken over is the person's own tmux: 404, the page asks)
    if (!live.adopted && (await live.isGone())) await restartSession(live.row.id, args);
    else await live.restartAgent(!!b.force, args);
  } catch (e: any) {
    // 409: background tasks are running; repeat with {"force": true} to restart anyway
    // 404: it isn't running in the pane
    throw e instanceof HttpError ? e : new HttpError(e.code === 'BACKGROUND' ? 409 : 400, e.message);
  }
  sendJson(req, res, 200, { ok: true });
});

route('POST', '/_tw/api/sessions/:id/restart', async (req, res, [id]) => {
  const { row } = sessionFor(requireUser(req), id, 'control');
  const b = await readJson(req).catch(() => ({}));
  const args = typeof b.args === 'string' ? b.args.replace(/[\r\n]/g, ' ').trim().slice(0, 500) : undefined;
  await restartSession(row.id, args);
  sendJson(req, res, 200, { ok: true });
});

route('GET', '/_tw/api/sessions/:id/messages', async (req, res, [id], url) => {
  const { row, live } = sessionFor(requireUser(req), id, 'view');
  await live.syncAgentSession();
  const file = row.agent === 'bash' ? null : await live.transcriptPath().catch(() => null);
  if (!file || !live.host) return sendJson(req, res, 200, { items: [], start: 0, end: 0, hasMore: false, pending: row.agent !== 'bash' });
  const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : null;
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 30)));
  const until = url.searchParams.has('until') ? Number(url.searchParams.get('until')) : null;
  try {
    // log: which conversation this is (a /clear starts a new log), so a client cache can tell
    const page = await readPage(row.agent, live.host, file, before, limit, until);
    sendJson(req, res, 200, { ...page, items: markMail(row.id, page.items), log: transcriptLogKey(row.agent, file) });
  } catch (e: any) {
    // the log was deleted (Claude Code removes logs unused for cleanupPeriodDays, 30 by default):
    // say so instead of an error; anything the agent writes from now on shows up as usual
    const gone = await live.host.shText('[ -e "$1" ] && echo y || echo n', [file]).then((o) => o.trim() === 'n', () => false);
    if (gone) return sendJson(req, res, 200, { items: [], start: 0, end: 0, hasMore: false, gone: true, log: transcriptLogKey(row.agent, file) });
    throw new HttpError(502, `读取对话记录失败：${e.message}`);
  }
});

route('GET', '/_tw/api/sessions/:id/search', async (req, res, [id], url) => {
  const { row, live } = sessionFor(requireUser(req), id, 'view');
  const q = (url.searchParams.get('q') || '').slice(0, 200);
  const file = row.agent === 'bash' ? null : await live.transcriptPath().catch(() => null);
  if (!file || !live.host || !q.trim()) return sendJson(req, res, 200, { hits: [] });
  try {
    sendJson(req, res, 200, { hits: await searchLog(row.agent, live.host, file, q) });
  } catch (e: any) {
    throw new HttpError(502, `搜索失败：${e.message}`);
  }
});

route('GET', '/_tw/api/sessions/:id/message', async (req, res, [id], url) => {
  const { row, live } = sessionFor(requireUser(req), id, 'view');
  const file = await live.transcriptPath();
  if (!file || !live.host) throw new HttpError(404, 'no transcript');
  sendJson(req, res, 200, markMail(row.id, await readFull(row.agent, live.host, file, Number(url.searchParams.get('off')))));
});

// ---------- files (read-only) ----------
// The same routes under a session (relative to its working directory; viewers stay inside it) and
// under a host (the global file browser: from the home directory, for anyone who may use the host).
// Under a project's documents only single files are read, those on its board.

type FileScope = (req: IncomingMessage, id: string, p: string) => { host: Host; cwd: string } | Promise<{ host: Host; cwd: string }>;
const FILE_SCOPES: [string, FileScope, 'files only'?][] = [
  [
    '/_tw/api/sessions/:id',
    (req, id, p) => {
      const { row, live } = sessionFor(requireUser(req), id, insideCwd(p) ? 'view' : 'control');
      if (!live.host) throw new HttpError(502, '主机不可用');
      return { host: live.host, cwd: row.cwd };
    },
  ],
  [
    '/_tw/api/hosts/:id',
    (req, id) => {
      const h = q.hostById.get(Number(id));
      if (!h || !canUseHost(requireUser(req), h)) throw new HttpError(404, '主机不存在');
      return { host: getHost(h.id)!, cwd: '~' };
    },
  ],
  ['/_tw/api/projects/:id/docs', (req, id, p) => projectDocScope(requireUser(req), Number(id), p), 'files only'],
];
const fileError = (e: any): never => {
  throw new HttpError(e.code === 3 ? 404 : e.code === 5 ? 404 : 502, e.code === 3 ? '文件或目录不存在' : e.code === 5 ? '工作目录不存在' : `读取失败：${e.message}`);
};

// Images: served on their own (lazily, cacheable) so message pages stay small.
// types browsers can play themselves (mkv/mov only when the codecs inside are ones they know)
const MEDIA_TYPES: Record<string, string> = {
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', ogv: 'video/ogg', mkv: 'video/x-matroska',
};
const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', avif: 'image/avif' };
function sendImage(res: ServerResponse, type: string, body: Buffer, cache: string, etag?: string, original?: number) {
  res.writeHead(200, {
    ...(etag ? { ETag: etag } : {}),
    // a smaller version was sent: the page can say how big the original is
    ...(original ? { 'X-Original-Size': String(original) } : {}),
    'Content-Type': type,
    'Content-Length': body.length,
    'Cache-Control': cache,
    'X-Content-Type-Options': 'nosniff',
    // an SVG opened directly must not run scripts on our origin
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  });
  res.end(body);
}

for (const [prefix, scope, single] of FILE_SCOPES) {
  const at = async (req: IncomingMessage, id: string, url: URL, key = 'path') => {
    const p = url.searchParams.get(key) || '';
    return { p, ...(await scope(req, id, p)) };
  };

  /** Part of a file (text view loads it in pieces): raw bytes, with the file size in X-File-Size. */
  route('GET', `${prefix}/files/read`, async (req, res, [id], url) => {
    const { p, host, cwd } = await at(req, id, url);
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    const length = Math.min(1 << 20, Math.max(1, Number(url.searchParams.get('length')) || 65536));
    const { size, data } = await readPart(host, cwd, p, offset, length).catch(fileError);
    sendBody(req, res, 200, data, { 'Content-Type': 'application/octet-stream', 'X-File-Size': String(size) });
  });

  // the name may end the address: old Android downloaders take it from there, not from the header
  const download: Handler = async (req, res, [id], url) => {
    const { p, host, cwd } = await at(req, id, url);
    const size = await fileSize(host, cwd, p).catch(fileError);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': size,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(p.split('/').pop() || 'file')}`,
      'Cache-Control': 'no-store',
    });
    const child = streamFile(host, cwd, p);
    child.stdout.pipe(res);
    child.stderr.resume();
    child.on('error', () => res.destroy());
    res.on('close', () => child.kill());
  };
  route('GET', `${prefix}/files/download`, download);
  route('GET', `${prefix}/files/download/:name`, download);

  /** An audio or video file, e.g. `![](out/demo.mp4)`. Answers Range requests, so the player can seek. */
  route('GET', `${prefix}/file-media`, async (req, res, [id], url) => {
    const { p, host, cwd } = await at(req, id, url);
    const type = MEDIA_TYPES[p.split('.').pop()!.toLowerCase()];
    if (!type) throw new HttpError(400, '不是音频或视频文件');
    const size = await fileSize(host, cwd, p).catch(fileError);
    let start = 0;
    let end = size - 1;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(Number(range[2]), size - 1);
      } else start = Math.max(0, size - Number(range[2]));
      if (start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        return void res.end();
      }
    }
    res.writeHead(range ? 206 : 200, {
      'Content-Type': type,
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
      // the file's own name when saved (right-click → save, or ?download=1: the 下载 link)
      'Content-Disposition': `${url.searchParams.get('download') ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(path.posix.basename(p))}`,
      'Cache-Control': 'private, no-cache',
    });
    if (end < start) return void res.end();
    const child = streamPart(host, cwd, p, start, end - start + 1);
    child.stdout.pipe(res);
    child.stderr.resume();
    child.on('error', () => res.destroy());
    // seeking drops the request for the old position: stop reading it
    res.on('close', () => {
      child.stdout.destroy();
      child.kill();
    });
  });

  /** An image file, e.g. `![](out/plot.png)` written by the agent. */
  route('GET', `${prefix}/file-image`, async (req, res, [id], url) => {
    const { p, host, cwd } = await at(req, id, url);
    const type = IMAGE_TYPES[p.split('.').pop()!.toLowerCase()];
    if (!type) throw new HttpError(400, '不是图片文件');
    // ?w=: a smaller version for the screen (see thumb.ts); without it, the original
    const w = thumbWidth(url.searchParams.get('w'));
    // agents overwrite their output images: revalidate by mtime+size, which costs one tiny round
    // trip (the file is only sent when it changed). The tag of a smaller version ends in -w<width>;
    // the host compares the file's own part.
    const known = String(req.headers['if-none-match'] || '');
    const knownFile = known.replace(/-w\d+"$/, '"');
    let out: Buffer;
    try {
      out = await imageFile(host, cwd, p, knownFile);
    } catch {
      throw new HttpError(404, '图片不存在或太大');
    }
    const nl = out.indexOf(0x0a);
    const tag = out.subarray(0, nl).toString();
    if (`"${tag}"` === knownFile && nl === out.length - 1) {
      res.writeHead(304, { ETag: known, 'Cache-Control': 'private, no-cache' });
      return void res.end();
    }
    const body = out.subarray(nl + 1);
    const small = await shrink(`${prefix}${id}:${cwd}:${p}:${tag}`, body, type, w);
    if (small) sendImage(res, 'image/webp', small, 'private, no-cache', `"${tag}-w${w}"`, body.length);
    else sendImage(res, type, body, 'private, no-cache', `"${tag}"`);
  });

  // whole directories
  if (single) continue;

  route('GET', `${prefix}/files`, async (req, res, [id], url) => {
    const { p, host, cwd } = await at(req, id, url);
    sendJson(req, res, 200, await listDir(host, cwd, p).catch(fileError));
  });

  /** File names containing q, below the directory `dir`. */
  route('GET', `${prefix}/files/search`, async (req, res, [id], url) => {
    const { p, host, cwd } = await at(req, id, url, 'dir');
    const text = (url.searchParams.get('q') || '').trim();
    if (!text) return sendJson(req, res, 200, []);
    sendJson(req, res, 200, await search(host, cwd, p, text).catch(fileError));
  });

  /** git status of the repository that `dir` is in: what the agent changed. */
  route('GET', `${prefix}/files/changes`, async (req, res, [id], url) => {
    const { p, host, cwd } = await at(req, id, url, 'dir');
    sendJson(req, res, 200, await changes(host, cwd, p).catch(fileError));
  });

  route('GET', `${prefix}/files/diff`, async (req, res, [id], url) => {
    const { p, host, cwd } = await at(req, id, url, 'dir');
    const text = await diff(host, cwd, p, url.searchParams.get('path') || '').catch(fileError);
    sendBody(req, res, 200, Buffer.from(text), { 'Content-Type': 'text/plain; charset=utf-8' });
  });
}

/** The `n`th image embedded in the log line at `off` (chat items reference it as `tw-img:<n>`). */
route('GET', '/_tw/api/sessions/:id/image', async (req, res, [id], url) => {
  const { row, live } = sessionFor(requireUser(req), id, 'view');
  const file = await live.transcriptPath();
  if (!file || !live.host) throw new HttpError(404, 'no transcript');
  const img = await readImage(row.agent, live.host, file, Number(url.searchParams.get('off')), Number(url.searchParams.get('n')));
  if (!img || !Object.values(IMAGE_TYPES).includes(img.mime)) throw new HttpError(404, '图片不存在');
  // log lines never change once written
  const body = Buffer.from(img.data, 'base64');
  const w = thumbWidth(url.searchParams.get('w'));
  const small = await shrink(`log:${file}:${url.searchParams.get('off')}:${url.searchParams.get('n')}`, body, img.mime, w);
  if (small) sendImage(res, 'image/webp', small, 'private, max-age=604800, immutable', undefined, body.length);
  else sendImage(res, img.mime, body, 'private, max-age=604800, immutable');
});

/** Plan limits (5-hour and weekly) of the Claude account the session's machine is logged in to. */
route('GET', '/_tw/api/sessions/:id/claude-usage', async (req, res, [id], url) => {
  const { row, live } = sessionFor(requireUser(req), id, 'view');
  if (row.agent !== 'claude' || !live.host) return sendJson(req, res, 200, null);
  sendJson(req, res, 200, await claudeUsage(live.host, url.searchParams.get('refresh') === '1'));
});

/** Account quota usage of the AGY account on the session's host (`agy usage --json`). */
route('GET', '/_tw/api/sessions/:id/agy-usage', async (req, res, [id], url) => {
  const { row, live } = sessionFor(requireUser(req), id, 'view');
  if (row.agent !== 'agy' || !live.host) return sendJson(req, res, 200, null);
  sendJson(req, res, 200, await agyUsage(live.host, { socket: live.target.socket, name: live.target.name }, url.searchParams.get('refresh') === '1'));
});

/** Claude Code's model and context usage, from the end of its log. */
route('GET', '/_tw/api/sessions/:id/claude-state', async (req, res, [id]) => {
  const { row, live } = sessionFor(requireUser(req), id, 'view');
  if (row.agent !== 'claude') return sendJson(req, res, 200, null);
  await live.syncAgentSession();
  // for driving it from elsewhere: name (other Claude sessions message it by that), claude --resume <sessionId>, tmux
  const ids = { mode: live.mode, sessionId: row.agent_session_id || '', name: live.claudeName, tmux: { socket: live.target.socket, name: live.target.name } };
  const file = await live.transcriptPath().catch(() => null);
  if (!file || !live.host) return sendJson(req, res, 200, ids);
  try {
    sendJson(req, res, 200, { ...(await claudeState(live.host, file)), ...ids });
  } catch (e: any) {
    throw new HttpError(502, e.message);
  }
});

/** AGY's model and context usage, from the end of its transcript. */
route('GET', '/_tw/api/sessions/:id/agy-state', async (req, res, [id]) => {
  const { row, live } = sessionFor(requireUser(req), id, 'view');
  if (row.agent !== 'agy') return sendJson(req, res, 200, null);
  await live.syncAgentSession();
  const ids = { mode: live.mode, sessionId: row.agent_session_id || '', name: '', tmux: { socket: live.target.socket, name: live.target.name } };
  const file = await live.transcriptPath().catch(() => null);
  if (!file || !live.host) return sendJson(req, res, 200, ids);
  try {
    sendJson(req, res, 200, { ...(await agyState(live.host, file)), ...ids });
  } catch (e: any) {
    throw new HttpError(502, e.message);
  }
});

/** AGY's and Claude Code's subagents and live progress, from the parent's and their own transcripts. */
route('GET', '/_tw/api/sessions/:id/subagents', async (req, res, [id]) => {
  const { row, live } = sessionFor(requireUser(req), id, 'view');
  if ((row.agent !== 'agy' && row.agent !== 'claude') || !live.host) return sendJson(req, res, 200, { subagents: [], at: Date.now() });
  const file = await live.transcriptPath().catch(() => null);
  if (!file) return sendJson(req, res, 200, { subagents: [], at: Date.now() });
  try {
    const list = (await (row.agent === 'agy' ? agySubagents : claudeSubagents)(live.host, file)).filter((s) => s.status !== 'killed');
    const full = new URL(req.url ?? '/', 'http://x').searchParams.get('full') ?? '';
    sendJson(req, res, 200, { subagents: trimSubagents(list, full), at: Date.now() });
  } catch (e: any) {
    throw new HttpError(502, e.message);
  }
});

/** Codex's model, permission/sandbox policy and context usage, from the end of its rollout log. */
route('GET', '/_tw/api/sessions/:id/codex-state', async (req, res, [id]) => {
  const { row, live } = sessionFor(requireUser(req), id, 'view');
  if (row.agent !== 'codex') return sendJson(req, res, 200, null);
  await live.syncAgentSession();
  const ids = { mode: live.mode, sessionId: row.agent_session_id || '', name: '', tmux: { socket: live.target.socket, name: live.target.name } };
  const file = await live.transcriptPath().catch(() => null);
  if (!file || !live.host) return sendJson(req, res, 200, { ...codexArgsState(row.args), ...ids });
  try {
    sendJson(req, res, 200, { ...(await codexState(live.host, file, row.args)), ...ids });
  } catch (e: any) {
    throw new HttpError(502, e.message);
  }
});

/**
 * Live stream for one session: new chat items (event id = byte offset, so EventSource's
 * automatic reconnect resumes exactly where it left off), plus status/preview of the screen.
 * Chat items are pushed by `tail -F` on the host, not polled.
 */
/**
 * Follow one session for a page: its screen state, and new chat items pushed by `tail -F` on the
 * host from `offset` on. `log` is the conversation the page's offsets belong to (a /clear starts a
 * new one: then it is told to start over). Returns the cleanup.
 */
/** How far behind a page may be for the stream to send it everything since (bytes of log). */
const GAP_MAX = 1024 * 1024;
function followSession(row: SessionRow, live: LiveSession, offset: number, log: string | null, send: (event: string, data: unknown, end?: number) => void): () => void {
  let stopFollow: (() => void) | null = null;
  let timer: NodeJS.Timeout | null = null;
  let following: string | null = null;
  let closed = false;
  const onState = (st: unknown) => send('state', st);
  // the agent may switch conversations (/clear, Codex's /new): then the page starts over from the new log
  const watchSwitch = setInterval(async () => {
    if (!following) return;
    await live.syncAgentSession();
    const file = await live.transcriptPath().catch(() => null);
    if (file && file !== following) send('reset', 0);
  }, 10000);
  send('state', live.stateView());
  live.on('state', onState);
  // the log appears only after the agent's first message: look for it until it exists
  const waitForLog = async () => {
    if (closed) return;
    const file = await live.transcriptPath().catch(() => null);
    const host = live.host;
    if (closed) return;
    if (!file || !host) {
      timer = setTimeout(waitForLog, 2000);
      return;
    }
    if (log && log !== transcriptLogKey(row.agent, file)) return send('reset', 0);
    // far behind (a page left open on a machine not used for a while): don't stream everything
    // since; the page shows the latest messages and fills the gap only when scrolled up
    const size = await host
      .readTail(file, 0)
      .then((t) => t.size)
      .catch(() => 0);
    if (closed) return;
    if (size - offset > GAP_MAX) return send('behind', 0);
    // the log was deleted and has been started again: the page's offsets are from the old one
    if (size && size < offset) return send('reset', 0);
    following = file;
    stopFollow = followLog(row.agent, host, file, offset, (items, end) => {
      const maxAt = items.reduce((m, it) => (it.at && it.at > m ? it.at : m), 0);
      if (maxAt) live.touch(maxAt);
      send('msg', markMail(row.id, items), end);
    });
  };
  if (row.agent !== 'bash') void waitForLog();
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    clearInterval(watchSwitch);
    stopFollow?.();
    live.off('state', onState);
  };
}

/**
 * Live stream for one session: new chat items (event id = byte offset, so EventSource's
 * automatic reconnect resumes exactly where it left off), plus status/preview of the screen.
 */
route('GET', '/_tw/api/sessions/:id/stream', (req, res, [id], url) => {
  const { row, live } = sessionFor(requireUser(req), id, 'view');
  const offset = Number(req.headers['last-event-id'] ?? url.searchParams.get('from') ?? 0) || 0;
  const sse = new Sse(req, res, () => stop());
  const stop = followSession(row, live, offset, url.searchParams.get('log'), (event, data, end) => sse.send(event, data, end));
});

/**
 * Several sessions on one connection (the page's split view: browsers allow only ~6 open
 * connections per site over http). ?s=<id>:<from>:<log>,… ; every event carries {sid, data, end}.
 * No event ids: the page reconnects with the offsets it has reached.
 */
route('GET', '/_tw/api/streams', (req, res, _p, url) => {
  const user = requireUser(req);
  const stops: (() => void)[] = [];
  const sse = new Sse(req, res, () => stops.forEach((f) => f()));
  for (const spec of (url.searchParams.get('s') || '').split(',').filter(Boolean).slice(0, 8)) {
    const [sid, from, log] = spec.split(':');
    try {
      const { row, live } = sessionFor(user, sid, 'view');
      stops.push(followSession(row, live, Number(from) || 0, log ? decodeURIComponent(log) : null, (event, data, end) => sse.send(event, { sid: row.id, data, end })));
    } catch {
      sse.send('gone', { sid: Number(sid) });
    }
  }
});

route('POST', '/_tw/api/sessions/:id/auto-continue/action', async (req, res, [id]) => {
  const { row, live } = sessionFor(requireUser(req), id, 'control');
  if (row.agent === 'bash') throw new HttpError(400, 'Shell 会话不支持自动继续');
  if (live.autoContinueState().inProject) throw new HttpError(409, '项目成员由项目的定时看板处理');
  const { action } = await readJson(req);
  if (action === 'cancel') {
    live.cancelAutoContinuePending();
    return sendJson(req, res, 200, { ok: true, autoContinue: live.autoContinueState() });
  }
  if (action === 'send-now') {
    const sent = await live.fireAutoContinue(true);
    return sendJson(req, res, 200, { ok: sent, autoContinue: live.autoContinueState() });
  }
  throw new HttpError(400, 'invalid action');
});

route('POST', '/_tw/api/sessions/:id/input', async (req, res, [id]) => {
  const { live } = sessionFor(requireUser(req), id, 'control');
  const { text, submit = true, now = false, clientMsgId } = await readJson(req);
  if (goingAway(live.row.id)) throw new HttpError(409, '这个会话正在等待删除，没有发出去');
  if (typeof text !== 'string') throw new HttpError(400, 'text required');
  if (clientMsgId !== undefined && (typeof clientMsgId !== 'string' || clientMsgId.length > 128)) throw new HttpError(400, 'invalid clientMsgId');
  if (!live.alive) throw new HttpError(409, 'session 已停止');
  if (!text && submit) await live.refuseHint();
  live.onUserInput();
  const { dedup } = await live.serializeInput(clientMsgId, async (_, typing) => {
    if (!live.alive) throw new HttpError(409, 'session 已停止');
    await live.mustRun();
    if (text) await live.clearPromptInput();
    if (text && submit) {
      await live.submitText(text, now, typing);
    } else if (text) {
      await typing(() => live.typeIn(text, []));
    } else if (submit) {
      await typing(() => live.typeIn(null, ['Enter']));
    }
  });
  sendJson(req, res, 200, dedup ? { ok: true, dedup: true } : { ok: true });
});

// --- messages between agents (the `tw` command; docs/API.md) ---

route('GET', '/_tw/api/agent/ping', (_req, res) => void res.end(`tmux-web ${instanceId}`));

/** Who asks: an agent, by its session's token, or a script or the page, by the user's login. */
async function mailSender(req: IncomingMessage) {
  const token = req.headers['x-tw-session'];
  if (typeof token === 'string') {
    let row = sessionOfToken(token);
    if (!row) throw new HttpError(401, '这个会话已经不在 Banyan 里了');
    const thread = req.headers['x-tw-thread'];
    if (typeof thread === 'string') row = await sessionOfThread(row, thread);
    if (!row) throw new HttpError(404, '没有认出这是哪个会话');
    return { ownerId: row.owner_id, row, label: row.name };
  }
  return { ownerId: requireUser(req).id, row: null, label: '脚本' };
}
/** `tw` prints what comes back, so it gets plain text; others get JSON. */
function mailAnswer(req: IncomingMessage, res: ServerResponse, status: number, text: string, data: object) {
  if (!req.headers['x-tw-session']) return sendJson(req, res, status, data);
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(text);
}
async function mailRoute(req: IncomingMessage, res: ServerResponse, fn: () => Promise<void>) {
  try {
    await fn();
  } catch (e: any) {
    if (!(e instanceof MailError || e instanceof HttpError)) throw e;
    mailAnswer(req, res, e.status, e.message, { error: e.message });
  }
}

const MAIL_STATUS: Record<string, string> = { idle: '空闲', busy: '运行中', waiting: '等用户确认', offline: '离线', dead: '已退出', starting: '连接中' };

route('GET', '/_tw/api/agent/whoami', (req, res) =>
  mailRoute(req, res, async () => {
    const { row } = await mailSender(req);
    mailAnswer(req, res, 200, 'ok', { id: row?.id ?? null, name: row?.name ?? null });
  }),
);

route('GET', '/_tw/api/agent/sessions', (req, res, _p, url) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    const hosts = new Map(q.hosts.all().map((h) => [h.id, h.name]));
    const here = q.sessions
      .all()
      .filter((s) => s.owner_id === me.ownerId && s.agent !== 'bash' && s.agent_mail)
      .map((s) => ({ name: s.name, agent: s.agent as string, host: hosts.get(s.host_id) ?? '', cwd: s.cwd, note: s.note, status: (getLive(s.id)?.status ?? 'dead') as string, self: s.id === me.row?.id }));
    // here=1: another device asks, which has its own way to the rest
    const far = url.searchParams.has('here') ? [] : await farSessions(me.ownerId);
    const list = [...here, ...far.flatMap((f) => (f.list ?? []).map((s) => ({ name: `${f.peer.name}/${s.name}`, agent: s.agent, host: s.host, cwd: s.cwd, note: s.note, status: s.status, self: false })))];
    const lines = list.map((s) => `${s.name}${s.self ? '（你自己）' : ''}\t${s.agent}\t${s.host}\t${MAIL_STATUS[s.status] ?? s.status}\t${s.cwd}${s.note ? `\t${String(s.note).replace(/\s+/g, ' ').slice(0, 80)}` : ''}`);
    for (const f of far) if (!f.list) lines.push(`${f.peer.name}/…\t现在连不上，发过去的消息会等它恢复后送达`);
    mailAnswer(req, res, 200, `会话名\tagent\t主机\t状态\t目录\t备注\n${lines.join('\n')}`, list);
  }),
);

/** Send it on its way, and say how that went: a free session gets it right away. */
async function sendAndTell(m: MailRow) {
  await Promise.race([dispatch(m), new Promise((r) => setTimeout(r, 4000))]);
  const now = q.mailByUid.get(m.uid)!;
  const far = whatPeerSaid(m.uid);
  const status = now.status === 'sent' && far ? far.status : now.status;
  let why = far?.why ?? '';
  if (now.status === 'queued') why = now.to_id ? ((await waitingFor(now.to_id)).find((w) => w.uid === m.uid)?.why ?? '') : '设备连不上，恢复后送达';
  // not just at work: the sender should know, and not count on it
  const live = now.status === 'queued' && now.to_id ? getLive(now.to_id) : undefined;
  const h = live && (await holdOf(live, now));
  const blocked = !h || h.hold === 'soon' ? '' : h.hold === 'paused' || h.hold === 'rounds' ? h.why.replace('你', '用户') : HOLD_SAY[h.hold];
  return { id: m.uid, to: now.to_name, status, why, blocked: blocked || (now.status === 'queued' && now.to_peer ? '那台设备现在连不上' : ''), error: now.error };
}

route('POST', '/_tw/api/agent/send', (req, res) =>
  mailRoute(req, res, async () => {
    const from = await mailSender(req);
    let b: Record<string, unknown>;
    if (String(req.headers['content-type']).startsWith('application/x-www-form-urlencoded')) {
      b = Object.fromEntries(new URLSearchParams(await readText(req)));
      b.now = b.now === '1';
      b.ask = b.ask === '1';
    } else b = await readJson(req);
    const ask = b.ask === true;
    const asked = String(b.to ?? '');
    const mate = teammate(from.row, asked);
    const now = mate ? null : successor(from.row, asked);
    const replace = b.replace === true || b.replace === '1';
    if (replace && !from.row) throw new HttpError(400, '只有会话能替换自己发过的消息');
    const mail = sendMail(from, mate ?? now ?? formerMate(from.row, asked) ?? asked, String(b.text ?? ''), { urgent: b.now === true, ask });
    // in one go with it: nothing can be typed in between
    const gone = replace ? takeBack(from.row!, '', mail).length : 0;
    const told = await sendAndTell(mail);
    if (told.status === 'failed') throw new HttpError(502, `没有送达：${told.error}`);
    // a question is no new work; the message is out either way
    const back = ask ? '' : await recalledBy(from.row, mail.to_id).catch((e) => (console.error('recall', e), ''));
    const text = `${now ? `「${asked.trim()}」已由「${told.to}」接替，以后直接发给它。` : ''}${told.status === 'sent' ? `已送达「${told.to}」` : told.blocked ? `「${told.to}」现在收不到：${told.blocked}。消息在等，能收时自动送达，不用重发${from.row ? `；不想送了就 tw unsend "${asked.trim()}"` : ''}` : `已排队，之后自动送达「${told.to}」（${told.why || '前面还有消息'}）`}${replace ? (gone ? `\n之前没送到的 ${gone} 条已换成这一条` : '\n之前没有还没送到的消息，这条照常发出') : ''}${back ? `\n${back}` : ''}`;
    // (`tw ask` doesn't wait for the answer then)
    mailAnswer(req, res, 200, ask ? `${told.id}${told.blocked ? ' blocked' : ''}\n${text}` : text, { id: told.id, to: told.to, status: told.status, why: told.why, blocked: told.blocked, ...(replace && { replaced: gone }) });
  }),
);

/** The sender takes back what has not got there yet. */
route('POST', '/_tw/api/agent/unsend', (req, res) =>
  mailRoute(req, res, async () => {
    const { row } = await mailSender(req);
    if (!row) throw new HttpError(400, '只有会话能撤回自己发过的消息');
    const asked = String((await readFormOrJson(req)).to ?? '');
    if (!asked.trim()) throw new HttpError(400, '没有写撤回发给谁的');
    const out = takeBack(row, teammate(row, asked) ?? successor(row, asked) ?? formerMate(row, asked) ?? asked);
    const text = out.length ? `已撤回发给「${out[0].to_name}」、还没送到的 ${out.length} 条：\n${out.map((m) => `- ${m.text.replace(/\s+/g, ' ').slice(0, 60)}`).join('\n')}` : '没有还没送到的消息；已经送到的撤不回，需要更正就再发一条';
    mailAnswer(req, res, 200, text, { count: out.length });
  }),
);

/** The answer to a question sent with ask, waiting for it up to `wait` seconds. */
route('GET', '/_tw/api/agent/answer/:uid', (req, res, [uid], url) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    const m = q.mailByUid.get(uid);
    if (!m || !m.ask || m.owner_id !== me.ownerId || (me.row && m.from_id !== me.row.id)) throw new HttpError(404, '没有这个问题');
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const answer = await awaitAnswer(uid, Math.min(60, Math.max(0, Number(url.searchParams.get('wait')) || 0)) * 1000, gone.signal);
    if (gone.signal.aborted) return;
    const now = q.mailByUid.get(uid)!;
    if (answer === null && now.status === 'cancelled') throw new HttpError(409, '这个问题已经撤回');
    if (answer === null && now.status === 'failed') throw new HttpError(502, `没有送达：${now.error}`);
    const why = now.status === 'queued' && now.to_id ? ((await waitingFor(now.to_id)).find((w) => w.uid === uid)?.why ?? '') : now.to_id && getLive(now.to_id)?.status === 'waiting' ? '对方正在等用户确认' : '';
    mailAnswer(req, res, 200, answer !== null ? `answer\n${answer}` : `waiting\n「${now.to_name}」还没有回答${why ? `（${why}）` : ''}。不用再等，也不用再问，答案会作为新消息发给你。`, { answer, why });
  }),
);

/** From a paired device: a message of one of its sessions to one of ours. */
route('POST', '/_tw/api/agent/relay', (req, res) =>
  mailRoute(req, res, async () => {
    const user = requireUser(req);
    const b = await readJson(req);
    const peer = q.peersOf.all(user.id).find((p) => p.instance === b.instance);
    if (!peer) throw new HttpError(403, '两台设备的配对已经解除');
    if (!/^[a-z0-9]{8}$/.test(String(b.uid))) throw new HttpError(400, '消息编号不对');
    const m = sendMail({ ownerId: user.id, row: null, label: String(b.from ?? '').slice(0, 80), peer }, String(b.to ?? ''), String(b.text ?? ''), {
      uid: b.uid,
      urgent: b.now === true,
      ask: b.ask === true,
      answers: typeof b.answers === 'string' ? b.answers : null,
      at: Number(b.at) || undefined,
    });
    const told = await sendAndTell(m);
    sendJson(req, res, 200, { status: told.status === 'failed' ? 'queued' : told.status, why: told.blocked || told.why });
  }),
);

const peerView = (p: PeerRow) => ({ id: p.id, name: p.name, myName: p.my_name, url: p.url, waiting: q.mailForPeer.all(p.id).length });
route('GET', '/_tw/api/peers', (req, res) => sendJson(req, res, 200, q.peersOf.all(requireUser(req).id).map(peerView)));
route('POST', '/_tw/api/peers', (req, res) =>
  mailRoute(req, res, async () => {
    const user = requireUser(req);
    await pair(user, await readJson(req));
    sendJson(req, res, 200, q.peersOf.all(user.id).map(peerView));
  }),
);
route('POST', '/_tw/api/peers/accept', (req, res) =>
  mailRoute(req, res, async () => {
    const user = requireUser(req);
    await accept(user, await readJson(req), (req.socket.remoteAddress ?? '').replace(/^::ffff:/, ''), tokenIdOf(req));
    sendJson(req, res, 200, { ok: true });
  }),
);
route('POST', '/_tw/api/peers/forget', async (req, res) => {
  forget(requireUser(req), String((await readJson(req)).instance));
  sendJson(req, res, 200, { ok: true });
});
route('GET', '/_tw/api/peers/:id/status', async (req, res, [id]) => {
  const p = q.peerById.get(Number(id));
  if (!p || p.owner_id !== requireUser(req).id) throw new HttpError(404, '没有这个设备');
  const ok = await peerFetch(p, 'GET', 'agent/sessions?here=1', undefined, 6000).then(
    (l) => ({ ok: true, sessions: Array.isArray(l) ? l.length : 0 }),
    (e) => ({ ok: false, error: e instanceof MailError && e.status === 401 ? '令牌失效，请重新配对' : '现在连不上' }),
  );
  sendJson(req, res, 200, ok);
});
route('DELETE', '/_tw/api/peers/:id', (req, res, [id]) =>
  mailRoute(req, res, async () => {
    await unpair(requireUser(req), Number(id));
    sendJson(req, res, 200, { ok: true });
  }),
);

/** What the user's agents have written to each other, newest first. */
route('GET', '/_tw/api/agent/history', (req, res, _p, url) => {
  const user = requireUser(req);
  const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
  const rows = q.mailHistory.all(user.id, before, 50);
  sendJson(req, res, 200, rows.map((m) => ({ uid: m.uid, from: m.from_name, fromId: m.from_id, to: m.to_name, toId: m.to_id, text: m.text, ask: !!m.ask, answered: m.answer !== null, isAnswer: !!m.answers, status: m.status, error: m.error, at: m.created_at, sentAt: m.sent_at })));
});

// --- the library of things to give agents ---

route('GET', '/_tw/api/docs', (req, res, _p, url) => sendJson(req, res, 200, listDocs(requireUser(req), url.searchParams.get('q') ?? '')));
route('POST', '/_tw/api/docs', async (req, res) => sendJson(req, res, 200, saveDoc(requireUser(req), await readJson(req))));
route('GET', '/_tw/api/docs/:id', (req, res, [id]) => sendJson(req, res, 200, readDoc(requireUser(req), id)));
route('PUT', '/_tw/api/docs/:id', async (req, res, [id]) => sendJson(req, res, 200, saveDoc(requireUser(req), await readJson(req), id)));
route('POST', '/_tw/api/docs/:id/use', (req, res, [id]) => sendJson(req, res, 200, readDoc(requireUser(req), id, true)));
route('DELETE', '/_tw/api/docs/:id', (req, res, [id]) => {
  deleteDoc(requireUser(req), id);
  sendJson(req, res, 200, { ok: true });
});

// --- multi-agent team projects (web API & agent CLI) ---

async function readFormOrJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (String(req.headers['content-type'] || '').startsWith('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(await readText(req)));
  }
  return await readJson(req);
}

route('GET', '/_tw/api/projects/presets', (req, res, _, url) => sendJson(req, res, 200, getProjectPresets(requireUser(req), Number(url.searchParams.get('project')) || undefined)));
// duties the person adds to the built-in ones
route('POST', '/_tw/api/project-roles', async (req, res) => sendJson(req, res, 200, saveOwnRole(requireUser(req), await readJson(req))));
route('PUT', '/_tw/api/project-roles/:id', async (req, res, [id]) => sendJson(req, res, 200, saveOwnRole(requireUser(req), await readJson(req), id)));
route('DELETE', '/_tw/api/project-roles/:id', (req, res, [id]) => {
  removeRole(requireUser(req), id);
  sendJson(req, res, 200, { ok: true });
});

route('GET', '/_tw/api/projects', (req, res) => {
  sendJson(req, res, 200, listProjects(requireUser(req)));
});

route('POST', '/_tw/api/projects', async (req, res) => {
  const user = requireUser(req);
  sendJson(req, res, 200, await createProject(user, await readJson(req)));
});

route('GET', '/_tw/api/projects/:id', (req, res, [id]) => {
  sendJson(req, res, 200, getProjectDetail(requireUser(req), Number(id)));
});

route('GET', '/_tw/api/projects/:id/timeline', (req, res, [id], url) => {
  sendJson(req, res, 200, getProjectTalk(requireUser(req), Number(id), Number(url.searchParams.get('before')), url.searchParams.get('key') ?? ''));
});

route('PATCH', '/_tw/api/projects/:id', async (req, res, [id]) => {
  sendJson(req, res, 200, updateProject(requireUser(req), Number(id), await readJson(req)));
});

route('DELETE', '/_tw/api/projects/:id', async (req, res, [id], url) => {
  sendJson(req, res, 200, await deleteProject(requireUser(req), Number(id), url.searchParams.get('deleteSessions') === '1'));
});

route('POST', '/_tw/api/projects/:id/members', async (req, res, [id]) => {
  sendJson(req, res, 200, await addProjectMember(requireUser(req), Number(id), await readJson(req)));
});

route('POST', '/_tw/api/projects/:id/recall', async (req, res, [id]) => {
  sendJson(req, res, 200, await recallMember(requireUser(req), Number(id), Number((await readJson(req)).sessionId)));
});

route('PATCH', '/_tw/api/projects/:id/members/:memberId', async (req, res, [id, memberId]) => {
  const user = requireUser(req);
  const b = await readJson(req);
  let detail = updateProjectMember(user, Number(id), Number(memberId), b);
  if (typeof b.subagents === 'boolean') detail = await setMemberSubagents(user, Number(id), Number(memberId), b.subagents);
  sendJson(req, res, 200, detail);
});

route('POST', '/_tw/api/projects/:id/members/:memberId/replace', async (req, res, [id, memberId]) => {
  sendJson(req, res, 200, await replaceProjectMember(requireUser(req), Number(id), Number(memberId), Number((await readJson(req)).sessionId)));
});

route('DELETE', '/_tw/api/projects/:id/members/:memberId', async (req, res, [id, memberId], url) => {
  sendJson(req, res, 200, await removeProjectMember(requireUser(req), Number(id), Number(memberId), url.searchParams.get('deleteSession') === '1'));
});

route('POST', '/_tw/api/projects/:id/broadcast', async (req, res, [id]) => {
  sendJson(req, res, 200, await broadcastProject(requireUser(req), Number(id), await readJson(req)));
});

// a file for the next message to the members, named by its id in `files` there
route('POST', '/_tw/api/projects/:id/attach', async (req, res, [id]) => {
  const user = requireUser(req);
  const proj = projectFor(user, Number(id)); // before taking the file in
  const { name, data } = await readUpload(req);
  sendJson(req, res, 200, holdFile(proj.id, user.id, name, data));
});

route('POST', '/_tw/api/projects/:id/say', async (req, res, [id]) => {
  sendJson(req, res, 200, await sayToMember(requireUser(req), Number(id), await readJson(req)));
});

route('POST', '/_tw/api/projects/:id/status', async (req, res, [id]) => {
  const { status } = await readJson(req);
  sendJson(req, res, 200, await setProjectStatus(requireUser(req), Number(id), status));
});

route('PUT', '/_tw/api/projects/:id/board', async (req, res, [id]) => {
  sendJson(req, res, 200, setBoardParts(requireUser(req), Number(id), await readJson(req)));
});

route('POST', '/_tw/api/projects/:id/tasks', async (req, res, [id]) => {
  sendJson(req, res, 200, createTask(requireUser(req), Number(id), await readJson(req)));
});

route('PATCH', '/_tw/api/projects/:id/tasks/:taskId', async (req, res, [id, taskId]) => {
  sendJson(req, res, 200, updateTask(requireUser(req), Number(id), Number(taskId), await readJson(req)));
});

route('DELETE', '/_tw/api/projects/:id/tasks/:taskId', (req, res, [id, taskId]) => {
  sendJson(req, res, 200, deleteTask(requireUser(req), Number(id), Number(taskId)));
});

route('POST', '/_tw/api/projects/:id/kv', async (req, res, [id]) => {
  sendJson(req, res, 200, upsertProjectKv(requireUser(req), Number(id), await readJson(req)));
});

route('DELETE', '/_tw/api/projects/:id/kv/:kvId', (req, res, [id, kvId]) => {
  sendJson(req, res, 200, deleteProjectKv(requireUser(req), Number(id), Number(kvId)));
});

route('GET', '/_tw/api/projects/:id/alarms', async (req, res, [id]) => {
  sendJson(req, res, 200, await listProjectAlarms(requireUser(req), Number(id)));
});
route('GET', '/_tw/api/projects/:id/alarms/now', async (req, res, [id]) => {
  sendJson(req, res, 200, await alarmReadings(requireUser(req), Number(id)));
});
route('POST', '/_tw/api/projects/:id/alarms', async (req, res, [id]) => {
  sendJson(req, res, 200, await addProjectAlarm(requireUser(req), Number(id), await readJson(req)));
});
route('PATCH', '/_tw/api/projects/:id/alarms/:alarmId', async (req, res, [id, alarmId]) => {
  sendJson(req, res, 200, await updateProjectAlarm(requireUser(req), Number(id), Number(alarmId), await readJson(req)));
});
route('DELETE', '/_tw/api/projects/:id/alarms/:alarmId', async (req, res, [id, alarmId]) => {
  sendJson(req, res, 200, await removeProjectAlarm(requireUser(req), Number(id), Number(alarmId)));
});

route('GET', '/_tw/api/projects/:id/docs', async (req, res, [id]) => {
  sendJson(req, res, 200, await listProjectDocs(requireUser(req), Number(id)));
});

route('GET', '/_tw/api/projects/:id/docs/upload', async (req, res, [id], url) => {
  sendJson(req, res, 200, await checkUpload(requireUser(req), Number(id), url.searchParams.get('name') ?? ''));
});
/** A file from this device into docs/ in the project's folder. Raw body, name in X-File-Name; ?same=replace|keep when it exists. */
route('POST', '/_tw/api/projects/:id/docs/upload', async (req, res, [id], url) => {
  const user = requireUser(req);
  projectFor(user, Number(id)); // before taking the file in
  const { name, data } = await readUpload(req);
  const same = url.searchParams.get('same');
  sendJson(req, res, 200, await uploadProjectDoc(user, Number(id), name, data, same === 'replace' || same === 'keep' ? same : ''));
});

route('POST', '/_tw/api/projects/:id/docs', async (req, res, [id]) => {
  sendJson(req, res, 200, await addProjectDoc(requireUser(req), Number(id), await readJson(req)));
});

route('DELETE', '/_tw/api/projects/:id/docs/:docId', async (req, res, [id, docId], url) => {
  sendJson(req, res, 200, await removeProjectDoc(requireUser(req), Number(id), Number(docId), url.searchParams.get('file') === '1'));
});

route('GET', '/_tw/api/agent/team', (req, res) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    if (!me.row) throw new HttpError(400, '请在项目成员会话中运行 tw team');
    const out = await agentTeam(me.row);
    mailAnswer(req, res, 200, out.text, out);
  }),
);

route('POST', '/_tw/api/agent/broadcast', (req, res) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    if (!me.row) throw new HttpError(400, '请在项目成员会话中运行 tw broadcast');
    const b = await readFormOrJson(req);
    const urgent = b.now === true || b.now === '1' || b.urgent === true || b.urgent === '1';
    const out = agentBroadcast(me.row, String(b.text ?? ''), urgent);
    mailAnswer(req, res, 200, out.text, out);
  }),
);

route('POST', '/_tw/api/agent/hire', (req, res) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    if (!me.row) throw new HttpError(400, '请在项目成员会话中运行 tw hire');
    const out = await agentHire(me.row, await readFormOrJson(req));
    mailAnswer(req, res, 200, out.text, out);
  }),
);

route('POST', '/_tw/api/agent/role', (req, res) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    if (!me.row) throw new HttpError(400, '请在项目成员会话中运行 tw role');
    const out = agentRole(me.row, await readFormOrJson(req));
    mailAnswer(req, res, 200, out.text, out);
  }),
);

route('POST', '/_tw/api/agent/dismiss', (req, res) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    if (!me.row) throw new HttpError(400, '请在项目成员会话中运行 tw dismiss');
    const b = await readFormOrJson(req);
    const out = await agentDismiss(me.row, String(b.member ?? ''), b.delete === '1' || b.delete === true);
    mailAnswer(req, res, 200, out.text, out);
  }),
);

route('POST', '/_tw/api/agent/restart', (req, res) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    if (!me.row) throw new HttpError(400, '请在项目成员会话中运行 tw restart');
    const out = await agentRestart(me.row, String((await readFormOrJson(req)).member ?? ''));
    mailAnswer(req, res, 200, out.text, out);
  }),
);

route('POST', '/_tw/api/agent/held', (req, res) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    if (!me.row) throw new HttpError(400, '请在项目成员会话中运行 tw held');
    const b = await readFormOrJson(req);
    const out = agentHeld(me.row, String(b.member ?? ''), String(b.action ?? ''));
    mailAnswer(req, res, 200, out.text, out);
  }),
);

route('POST', '/_tw/api/agent/recall', (req, res) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    if (!me.row) throw new HttpError(400, '请在项目成员会话中运行 tw recall');
    const out = await agentRecall(me.row, String((await readFormOrJson(req)).member ?? ''));
    mailAnswer(req, res, 200, out.text, out);
  }),
);

route('POST', '/_tw/api/agent/report', (req, res) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    if (!me.row) throw new HttpError(400, '请在项目成员会话中运行 tw report');
    const b = await readFormOrJson(req);
    const out = agentReport(me.row, String(b.text ?? ''), typeof b.title === 'string' ? b.title : undefined);
    mailAnswer(req, res, 200, out.text, out);
  }),
);

route('GET', '/_tw/api/agent/tasks', (req, res) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    if (!me.row) throw new HttpError(400, '请在项目成员会话中运行 tw task');
    const out = agentTasks(me.row, 'list', {});
    mailAnswer(req, res, 200, out.text, out);
  }),
);

route('POST', '/_tw/api/agent/board', (req, res) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    if (!me.row) throw new HttpError(400, '请在项目成员会话中运行 tw board');
    const out = agentBoard(me.row, await readFormOrJson(req));
    mailAnswer(req, res, 200, out.text, out);
  }),
);

route('POST', '/_tw/api/agent/tasks', (req, res) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    if (!me.row) throw new HttpError(400, '请在项目成员会话中运行 tw task');
    const b = await readFormOrJson(req);
    const out = agentTasks(me.row, String(b.action || 'list'), b);
    mailAnswer(req, res, 200, out.text, out);
  }),
);

route('GET', '/_tw/api/agent/info', (req, res, _p, url) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    if (!me.row) throw new HttpError(400, '请在项目成员会话中运行 tw info');
    const key = url.searchParams.get('key');
    const out = key ? agentInfo(me.row, 'get', { key }) : agentInfo(me.row, 'list', {});
    mailAnswer(req, res, 200, out.text, out);
  }),
);

route('POST', '/_tw/api/agent/doc', (req, res) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    if (!me.row) throw new HttpError(400, '请在项目成员会话中运行 tw doc');
    const b = await readFormOrJson(req);
    const out = await agentDoc(me.row, String(b.action || 'list'), b);
    mailAnswer(req, res, 200, out.text, out);
  }),
);

route('POST', '/_tw/api/agent/alarm', (req, res) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    if (!me.row) throw new HttpError(400, '请在项目成员会话中运行 tw alarm');
    const b = await readFormOrJson(req);
    const out = await agentAlarm(me.row, String(b.action || 'list'), b);
    mailAnswer(req, res, 200, out.text, out);
  }),
);

route('POST', '/_tw/api/agent/info', (req, res) =>
  mailRoute(req, res, async () => {
    const me = await mailSender(req);
    if (!me.row) throw new HttpError(400, '请在项目成员会话中运行 tw info');
    const b = await readFormOrJson(req);
    const out = agentInfo(me.row, String(b.action || 'list'), b);
    mailAnswer(req, res, 200, out.text, out);
  }),
);

/** Messages waiting to be typed into a session, for the page. */
route('GET', '/_tw/api/sessions/:id/mail', async (req, res, [id]) => {
  const { row } = sessionFor(requireUser(req), id, 'view');
  sendJson(req, res, 200, await waitingFor(row.id));
});
route('DELETE', '/_tw/api/sessions/:id/mail/:uid', (req, res, [id, uid]) => {
  const { row } = sessionFor(requireUser(req), id, 'control');
  q.cancelMail.run(uid, row.id);
  hub.emit('list');
  sendJson(req, res, 200, { ok: true });
});
/** Type waiting messages in now, even while the agent works: {uid}, or all. */
route('POST', '/_tw/api/sessions/:id/mail/now', async (req, res, [id]) => {
  const { row } = sessionFor(requireUser(req), id, 'control');
  const { uid } = await readJson(req);
  await sendNow(row.id, typeof uid === 'string' ? uid : '');
  sendJson(req, res, 200, await waitingFor(row.id));
});
/** Two agents have gone back and forth for long: let them go on. */
route('POST', '/_tw/api/sessions/:id/mail/continue', (req, res, [id]) => {
  const { row } = sessionFor(requireUser(req), id, 'control');
  allowMore(row.id);
  sendJson(req, res, 200, { ok: true });
});

/** An uploaded file: raw body, its name in X-File-Name (URI-encoded). The page knows the limit too (UPLOAD_MAX). */
async function readUpload(req: IncomingMessage): Promise<{ name: string; data: Buffer }> {
  const MAX = 25 * 1024 * 1024;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX) throw new HttpError(413, '文件太大（上限 25MB）');
    chunks.push(c);
  }
  if (!size) throw new HttpError(400, '空文件');
  let name = 'file';
  try {
    name = decodeURIComponent(String(req.headers['x-file-name'] || 'file'));
  } catch {
    /* not encoded as asked: a plain name then */
  }
  return { name, data: Buffer.concat(chunks) };
}

/**
 * Upload a file (an image from the phone, a screenshot...) to the session's host, for the agent to
 * read. Raw body; the file name comes in X-File-Name (URI-encoded). Returns its path on the host.
 */
route('POST', '/_tw/api/sessions/:id/upload', async (req, res, [id]) => {
  const { row, live } = sessionFor(requireUser(req), id, 'control');
  if (!live.host) throw new HttpError(409, '会话未连接');
  const { name: raw, data } = await readUpload(req);
  const base = plainName(raw);
  const file = uploadName(base);
  try {
    const path = await putUpload(live.host, row.cwd, file, data);
    sendJson(req, res, 200, { path, rel: `.tmux-web/uploads/${file}`, name: base, size: data.length });
  } catch (e: any) {
    throw new HttpError(502, `上传失败：${e.message}`);
  }
});

route('POST', '/_tw/api/sessions/:id/keys', async (req, res, [id]) => {
  const { live } = sessionFor(requireUser(req), id, 'control');
  const { keys } = await readJson(req);
  if (!Array.isArray(keys) || !keys.length || keys.length > 20 || !keys.every((k) => ALLOWED_KEYS.has(k))) throw new HttpError(400, 'invalid keys');
  await live.mustRun();
  if (keys.includes('Enter')) await live.refuseHint();
  live.onUserInput();
  await live.typeIn(null, keys);
  sendJson(req, res, 200, { ok: true });
});

/** Sidebar: session list + status changes. */
route('GET', '/_tw/api/events', (req, res, _p, url) => {
  const user = requireUser(req);
  let visible = new Set<number>();
  const sendList = () => {
    const fresh = q.userById.get(user.id);
    if (!fresh || fresh.disabled) return;
    const list = sessionView(fresh);
    visible = new Set(list.map((s) => s.id));
    sse.send('folders', q.foldersOf.all(fresh.id).map(folderView));
    sse.send('sessions', list);
  };
  const onStatus = (id: number, status: string) => {
    if (visible.has(id)) sse.send('status', { id, status });
  };
  const onActivity = (id: number, at: number) => {
    if (visible.has(id)) sse.send('activity', { id, at });
  };
  // notifications ride along (the page keeps fewer connections open); ?notices=1 asks for them
  const wantNotices = url.searchParams.get('notices') === '1';
  const onNotice = (n: Notice) => visibleNotice(user, n) && sse.send('notice', n);
  const sse = new Sse(req, res, () => {
    hub.off('list', sendList);
    hub.off('status', onStatus);
    hub.off('activity', onActivity);
    notices.off('notice', onNotice);
  });
  hub.on('list', sendList);
  hub.on('status', onStatus);
  hub.on('activity', onActivity);
  if (wantNotices) notices.on('notice', onNotice);
  sendList();
});

// --- admin: users & groups ---

route('GET', '/_tw/api/users', (req, res) => {
  requireAdmin(req);
  sendJson(req, res, 200, q.users.all().map(publicUser));
});

function setGroups(userId: number, groups: unknown) {
  if (!Array.isArray(groups)) return;
  q.clearUserGroups.run(userId);
  for (const g of groups) q.addUserGroup.run(userId, Number(g));
}

route('POST', '/_tw/api/users', async (req, res) => {
  requireAdmin(req);
  const b = await readJson(req);
  const username = String(b.username || '').trim().toLowerCase();
  if (!USERNAME.test(username)) throw new HttpError(400, '用户名需为小写字母开头，2-31 位字母数字 _ -');
  if (q.userByName.get(username)) throw new HttpError(400, '用户名已存在');
  const role = (b.role === 'admin' ? 'admin' : 'member') as Role;
  const info = q.insertUser.run(username, hashPassword(validPassword(b.password)), role, Date.now());
  const user = q.userById.get(Number(info.lastInsertRowid))!;
  setGroups(user.id, b.groups);
  sendJson(req, res, 200, publicUser(user));
});

route('PATCH', '/_tw/api/users/:id', async (req, res, [id]) => {
  const admin = requireAdmin(req);
  const user = q.userById.get(Number(id));
  if (!user) throw new HttpError(404, '用户不存在');
  const b = await readJson(req);
  if (b.password) {
    qUpdatePassword(user.id, hashPassword(validPassword(b.password)));
    q.deleteUserTokens.run(user.id);
  }
  if (b.role && user.id !== admin.id) {
    const role = b.role === 'admin' ? 'admin' : 'member';
    qSetRole(user.id, role);
    if (role !== 'admin') qSetSeeAllSessions(user.id, 0);
  }
  if (typeof b.seeAllSessions === 'boolean' && q.userById.get(user.id)!.role === 'admin') {
    qSetSeeAllSessions(user.id, b.seeAllSessions ? 1 : 0);
  }
  if (typeof b.disabled === 'boolean' && user.id !== admin.id) {
    qSetDisabled(user.id, b.disabled);
    if (b.disabled) q.deleteUserTokens.run(user.id);
  }
  setGroups(user.id, b.groups);
  hub.emit('list');
  sendJson(req, res, 200, publicUser(q.userById.get(user.id)!));
});

route('DELETE', '/_tw/api/users/:id', async (req, res, [id]) => {
  const admin = requireAdmin(req);
  const user = q.userById.get(Number(id));
  if (!user) throw new HttpError(404, '用户不存在');
  if (user.id === admin.id) throw new HttpError(400, '不能删除自己');
  await deleteSessionsOf(user.id);
  // their private hosts go with them (sessions on those are gone already)
  for (const h of q.hosts.all().filter((h) => h.owner_id === user.id)) forgetHost(h.id);
  q.deleteUser.run(user.id);
  sendJson(req, res, 200, { ok: true });
});

route('GET', '/_tw/api/groups', (req, res) => {
  requireUser(req);
  sendJson(req, res, 200, q.groups.all());
});

route('POST', '/_tw/api/groups', async (req, res) => {
  requireAdmin(req);
  const name = String((await readJson(req)).name || '').trim().slice(0, 40);
  if (!name) throw new HttpError(400, '分组名不能为空');
  try {
    q.insertGroup.run(name);
  } catch {
    throw new HttpError(400, '分组已存在');
  }
  sendJson(req, res, 200, q.groups.all());
});

route('DELETE', '/_tw/api/groups/:id', (req, res, [id]) => {
  requireAdmin(req);
  q.deleteGroup.run(Number(id));
  hub.emit('list');
  sendJson(req, res, 200, q.groups.all());
});

// --- notifications & global agents feed ---

route('GET', '/_tw/api/feed', (req, res) => {
  const user = requireUser(req);
  const visibleSessions = sessionView(user);
  const active = visibleSessions
    .filter((s) => s.status === 'waiting' || s.status === 'busy' || s.status === 'offline')
    .map((s) => {
      const live = getLive(s.id);
      const previewLines = (live?.preview || '')
        .split('\n')
        .map((l) => l.trimEnd())
        .filter(Boolean)
        .slice(-6)
        .join('\n');
      return {
        id: s.id,
        name: s.name,
        member: s.member,
        agent: s.agent,
        status: s.status,
        host: s.host,
        cwd: s.cwd,
        access: s.access,
        activityAt: s.activityAt,
        error: live?.error || '',
        preview: previewLines,
        choices: s.status === 'waiting' ? (live?.choices ?? null) : null,
      };
    });
  sendJson(req, res, 200, { active, notices: noticesFor(user, 0, 80) });
});

route('GET', '/_tw/api/notifications', (req, res, _p, url) => {
  const user = requireUser(req);
  sendJson(req, res, 200, noticesFor(user, Number(url.searchParams.get('after') || 0), Math.min(200, Number(url.searchParams.get('limit') || 50))));
});

/** Live notices; reconnect with Last-Event-ID (or ?after=) to receive what was missed. */
route('GET', '/_tw/api/notifications/stream', (req, res, _p, url) => {
  const user = requireUser(req);
  const after = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? 0) || 0;
  const onNotice = (n: Notice) => visible(user, n) && sse.send('notice', n, n.id);
  const sse = new Sse(req, res, () => notices.off('notice', onNotice));
  // without a starting point, only what happens from now on
  if (after) for (const n of noticesFor(user, after)) sse.send('notice', n, n.id);
  notices.on('notice', onNotice);
});

// --- API tokens (Authorization: Bearer ...) ---

route('GET', '/_tw/api/tokens', (req, res) => {
  sendJson(req, res, 200, q.apiTokensOf.all(requireUser(req).id));
});

route('POST', '/_tw/api/tokens', async (req, res) => {
  const user = requireUser(req);
  const name = String((await readJson(req)).name || '').trim().slice(0, 40);
  if (!name) throw new HttpError(400, '请给令牌起个名字，比如「我的手机」');
  sendJson(req, res, 200, { ...createApiToken(user, name), name });
});

route('DELETE', '/_tw/api/tokens/:id', (req, res, [id]) => {
  q.deleteApiToken.run(Number(id), requireUser(req).id);
  sendJson(req, res, 200, { ok: true });
});

// --- hosts ---

const HOST_NAME = /^[A-Za-z0-9._-]+$/;

function hostView(h: HostRow, withStatus: boolean) {
  const st = getHost(h.id)?.status;
  return {
    id: h.id,
    name: h.name,
    kind: h.kind,
    address: h.address,
    port: h.port,
    user: h.ssh_user,
    ownerId: h.owner_id,
    ...(withStatus && st ? { ok: st.ok, error: st.error, tmux: st.tmux, home: st.home, checkedAt: st.checkedAt } : {}),
  };
}

route('GET', '/_tw/api/hosts', (req, res) => {
  const user = requireUser(req);
  sendJson(req, res, 200, q.hosts.all().filter((h) => canUseHost(user, h)).map((h) => hostView(h, true)));
});

/** Admin management view: every host, without granting ordinary cross-account host access. */
route('GET', '/_tw/api/admin/hosts', (req, res) => {
  requireAdmin(req);
  sendJson(req, res, 200, q.hosts.all().map((h) => hostView(h, true)));
});

route('GET', '/_tw/api/hosts/:id/dirs', async (req, res, [id]) => {
  const user = requireUser(req);
  const h = q.hostById.get(Number(id));
  if (!h || !canUseHost(user, h)) throw new HttpError(404, '主机不存在');
  try {
    sendJson(req, res, 200, await suggestDirs(getHost(h.id)!));
  } catch (e: any) {
    throw new HttpError(502, e.message);
  }
});

/** Where a new project would go: `dir`, one that is there, or `parent` and `name` of one to be made. Makes nothing. */
route('GET', '/_tw/api/hosts/:id/project-dir', async (req, res, [id], url) => {
  const user = requireUser(req);
  const h = q.hostById.get(Number(id));
  if (!h || !canUseHost(user, h)) throw new HttpError(404, '主机不存在');
  const dir = url.searchParams.get('dir');
  sendJson(req, res, 200, dir === null ? await lookAtNew(h, { parent: url.searchParams.get('parent') ?? '', name: url.searchParams.get('name') ?? '' }) : await lookAtDir(user, h, dir));
});

/** Resource use of a host (CPU, memory, GPUs, disks, top processes), for the 服务器资源 panel. */
// ---- app updates (Mac / Android), relayed from the latest GitHub release; no login needed ----

route('GET', '/_tw/api/app/version.json', async (req, res) => {
  try {
    sendJson(req, res, 200, await latestVersion());
  } catch (e: any) {
    throw new HttpError(502, `取不到版本信息：${e.message}`);
  }
});

route('GET', '/_tw/api/app/download/:name', async (req, res, [name]) => {
  let f: { path: string; size: number };
  try {
    f = await releaseFile(decodeURIComponent(name));
  } catch (e: any) {
    throw new HttpError(e.status || 502, `下载失败：${e.message}`);
  }
  res.writeHead(200, {
    'Content-Type': name.endsWith('.apk') ? 'application/vnd.android.package-archive' : 'application/octet-stream',
    'Content-Length': f.size,
    'Content-Disposition': `attachment; filename="${name}"`,
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(f.path).pipe(res);
});

route('GET', '/_tw/api/hosts/:id/stats', async (req, res, [id]) => {
  const user = requireUser(req);
  const h = q.hostById.get(Number(id));
  if (!h || !canUseHost(user, h)) throw new HttpError(404, '主机不存在');
  try {
    sendJson(req, res, 200, await hostStats(getHost(h.id)!, h.id));
  } catch (e: any) {
    throw new HttpError(502, `读取失败：${e.message}`);
  }
});

route('GET', '/_tw/api/hosts/:id/ports', async (req, res, [id]) => {
  const user = requireUser(req);
  const h = q.hostById.get(Number(id));
  if (!h || !canUseHost(user, h)) throw new HttpError(404, '主机不存在');
  try {
    sendJson(req, res, 200, await getHost(h.id)!.listPorts());
  } catch (e: any) {
    throw new HttpError(502, e.message);
  }
});

/** Recent Claude Code conversations on a host, to continue one in a new session. */
route('GET', '/_tw/api/hosts/:id/claude-history', async (req, res, [id]) => {
  const user = requireUser(req);
  const h = q.hostById.get(Number(id));
  if (!h || !canUseHost(user, h)) throw new HttpError(404, '主机不存在');
  try {
    sendJson(req, res, 200, await claudeHistoryCached(getHost(h.id)!));
  } catch (e: any) {
    throw new HttpError(502, e.message);
  }
});

/** Recent Codex conversations on a host, to continue one in a new session. */
route('GET', '/_tw/api/hosts/:id/codex-history', async (req, res, [id]) => {
  const user = requireUser(req);
  const h = q.hostById.get(Number(id));
  if (!h || !canUseHost(user, h)) throw new HttpError(404, '主机不存在');
  try {
    sendJson(req, res, 200, await codexHistoryCached(getHost(h.id)!));
  } catch (e: any) {
    throw new HttpError(502, e.message);
  }
});

/** Recent AGY conversations on a host, to continue one in a new session. */
route('GET', '/_tw/api/hosts/:id/agy-history', async (req, res, [id]) => {
  const user = requireUser(req);
  const h = q.hostById.get(Number(id));
  if (!h || !canUseHost(user, h)) throw new HttpError(404, '主机不存在');
  try {
    sendJson(req, res, 200, await agyHistoryCached(getHost(h.id)!));
  } catch (e: any) {
    throw new HttpError(502, e.message);
  }
});

/** Config files below ~/.codex that can be selected with `codex --profile <name>`. */
route('GET', '/_tw/api/hosts/:id/codex-profiles', async (req, res, [id]) => {
  const user = requireUser(req);
  const h = q.hostById.get(Number(id));
  if (!h || !canUseHost(user, h)) throw new HttpError(404, '主机不存在');
  try {
    sendJson(req, res, 200, await codexProfiles(getHost(h.id)!));
  } catch (e: any) {
    throw new HttpError(502, e.message);
  }
});

/** The user's existing tmux sessions on a host, for adopting them into tmux-web. */
route('GET', '/_tw/api/hosts/:id/tmux', async (req, res, [id]) => {
  const user = requireUser(req);
  const h = q.hostById.get(Number(id));
  if (!h || !canUseHost(user, h)) throw new HttpError(404, '主机不存在');
  try {
    sendJson(req, res, 200, await listExistingTmux(getHost(h.id)!));
  } catch (e: any) {
    throw new HttpError(502, e.message);
  }
});

route('POST', '/_tw/api/hosts/:id/adopt', async (req, res, [id]) => {
  const user = requireUser(req);
  const h = q.hostById.get(Number(id));
  if (!h || !canUseHost(user, h)) throw new HttpError(404, '主机不存在');
  const b = await readJson(req);
  const name = String(b.name || '');
  const socket = String(b.socket || 'default');
  if (!/^[\w.@-]+$/.test(name) || !/^[\w.-]+$/.test(socket)) throw new HttpError(400, '名称无效');
  if (socket === config.tmuxSocket) throw new HttpError(400, '这是 Banyan 自己的会话');
  try {
    const row = await adoptSession(user, getHost(h.id)!, socket, name);
    sendJson(req, res, 200, { id: row.id });
  } catch (e: any) {
    throw new HttpError(400, e.message);
  }
});

route('POST', '/_tw/api/hosts/:id/check', async (req, res, [id]) => {
  requireAdmin(req);
  const host = getHost(Number(id));
  if (!host) throw new HttpError(404, '主机不存在');
  await host.check();
  sendJson(req, res, 200, hostView(host.row, true));
});

route('POST', '/_tw/api/hosts', async (req, res) => {
  requireAdmin(req);
  const b = await readJson(req);
  const name = String(b.name || '').trim().slice(0, 40);
  const address = String(b.address || '').trim();
  const sshUser = String(b.user || '').trim();
  const port = Number(b.port || 22);
  if (!name) throw new HttpError(400, '名称不能为空');
  if (!HOST_NAME.test(address)) throw new HttpError(400, '地址无效');
  if (!/^[a-z_][a-z0-9_.-]*$/i.test(sshUser)) throw new HttpError(400, 'SSH 用户名无效');
  if (!(port > 0 && port < 65536)) throw new HttpError(400, '端口无效');
  const ownerId = b.ownerId ? Number(b.ownerId) : null;
  if (ownerId !== null && !q.userById.get(ownerId)) throw new HttpError(400, '账号不存在');
  const info = q.insertHost.run(name, 'ssh', address, port, sshUser, ownerId, Date.now());
  const host = getHost(Number(info.lastInsertRowid))!;
  await host.check();
  sendJson(req, res, 200, hostView(host.row, true));
});

route('DELETE', '/_tw/api/hosts/:id', (req, res, [id]) => {
  requireAdmin(req);
  const hid = Number(id);
  if (q.hostSessionCount.get(hid)!.n > 0) throw new HttpError(400, '这台主机上还有会话，先删除它们');
  q.deleteHost.run(hid);
  forgetHost(hid);
  sendJson(req, res, 200, { ok: true });
});

route('GET', '/_tw/api/ssh-key', (req, res) => {
  requireAdmin(req);
  sendJson(req, res, 200, { publicKey: publicKey() });
});

const qUpdatePassword = (id: number, hash: string) => db.prepare('update users set password_hash = ? where id = ?').run(hash, id);
const qSetRole = (id: number, role: Role) => db.prepare('update users set role = ? where id = ?').run(role, id);
const qSetDisabled = (id: number, disabled: boolean) => db.prepare('update users set disabled = ? where id = ?').run(disabled ? 1 : 0, id);
const qSetSeeAllSessions = (id: number, seeAll: number) => db.prepare('update users set see_all_sessions = ? where id = ?').run(seeAll, id);

// ---------- app preview (reverse proxy to ports on hosts) ----------

/**
 * Which proxied app a request is for: an explicit /p/<host>/<port>/... path, or — for absolute
 * paths the app uses, which tmux-web doesn't own — the app last opened in this browser.
 */
function previewTarget(req: IncomingMessage, url: URL): (ProxyTarget & { hostId: number; explicit: boolean }) | null {
  const pv = parsePreviewPath(url.pathname, url.search);
  if (pv) return { ...pv, explicit: true, host: null!, prefix: `/p/${pv.hostId}/${pv.port}` };
  if (url.pathname.startsWith('/_tw/')) return null;
  // "/" is the tmux-web page itself, except when an app inside the preview frame navigates there
  if ((url.pathname === '/' || url.pathname === '/index.html') && req.headers['sec-fetch-dest'] !== 'iframe') return null;
  const ck = readPreviewCookie(req);
  if (!ck) return null;
  return { hostId: ck.hostId, port: ck.port, path: url.pathname + url.search, explicit: false, host: null!, prefix: `/p/${ck.hostId}/${ck.port}` };
}

/** Resolve the target's host and check the user may use it. */
function authorizePreview(req: IncomingMessage, t: ReturnType<typeof previewTarget>): ProxyTarget | null {
  const user = currentUser(req);
  if (!user || !t) return null;
  const row = q.hostById.get(t.hostId);
  if (!row || !canUseHost(user, row)) return null;
  return { ...t, host: getHost(row.id)! };
}

async function servePreview(req: IncomingMessage, res: ServerResponse, url: URL, t: NonNullable<ReturnType<typeof previewTarget>>) {
  const target = authorizePreview(req, t);
  if (!target) {
    res.writeHead(t.explicit ? 302 : 404, t.explicit ? { Location: '/' } : {});
    return void res.end();
  }
  // a navigation to /p/... makes this app the target of absolute-path requests
  const dest = req.headers['sec-fetch-dest'];
  const page = t.explicit && (!dest || dest === 'document' || dest === 'iframe');
  if (page) res.setHeader('Set-Cookie', previewCookie(t.hostId, t.port, isSecureRequest(req)));
  await proxyHttp(req, res, target, false, page);
}

// ---------- server ----------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  try {
    if (url.pathname.startsWith('/_tw/api/')) {
      if (req.method !== 'GET' && !sameOrigin(req)) throw new HttpError(403, 'cross-origin request rejected');
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.re.exec(url.pathname);
        if (m) return await r.handler(req, res, m.slice(1), url);
      }
      throw new HttpError(404, 'not found');
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && serveStatic(req, res, url.pathname)) return;
    const pt = previewTarget(req, url);
    if (pt) return await servePreview(req, res, url, pt);
    res.writeHead(404).end('not found');
  } catch (e: any) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) sendJson(req, res, status, { error: e.message || 'error', ...(e instanceof HttpError && e.code ? { code: e.code } : {}) });
    else res.end();
  }
});

// ---------- web terminal (WebSocket) ----------

const wss = new WebSocketServer({ noServer: true, perMessageDeflate: { threshold: 256 } });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', 'http://x');
  const m = /^\/_tw\/api\/sessions\/(\d+)\/term$/.exec(url.pathname);
  if (!m) {
    // websockets of a proxied app (e.g. dev-server hot reload)
    const target = sameOrigin(req) ? authorizePreview(req, previewTarget(req, url)) : null;
    if (!target) return socket.destroy();
    return void proxyUpgrade(req, socket, head, target);
  }
  const user = currentUser(req);
  if (!m || !user || !sameOrigin(req)) return socket.destroy();
  let ctx;
  try {
    ctx = sessionFor(user, m[1], 'view');
  } catch {
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => attachTerminal(ws, ctx.live, ctx.access === 'control'));
});

/**
 * Protocol: server → client binary frames are raw terminal output (the first one is a snapshot
 * of the current screen); text frames are JSON control messages. client → server: binary = input
 * bytes, text = JSON {type:'resize', cols, rows}.
 */
function attachTerminal(ws: WebSocket, live: NonNullable<ReturnType<typeof getLive>>, canWrite: boolean) {
  let queue: Buffer[] = [];
  let timer: NodeJS.Timeout | null = null;
  const flush = () => {
    timer = null;
    if (!queue.length || ws.readyState !== ws.OPEN) return;
    ws.send(Buffer.concat(queue));
    queue = [];
  };
  // coalesce output into ~30 fps frames
  const onData = (buf: Buffer) => {
    queue.push(buf);
    timer ??= setTimeout(flush, 33);
  };
  const onExit = () => ws.close(4000, 'exited');
  const onSize = (cols: number, rows: number) => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ type: 'size', cols, rows }));

  const begin = async () => {
    if (!live.screen) await live.start(true).catch(() => {});
    const screen = live.screen;
    if (!screen) return ws.close(4000, live.status === 'offline' ? 'offline' : 'exited');
    await screen.flush();
    // adopted sessions keep the size the user's own terminal gives them
    ws.send(JSON.stringify({ type: 'hello', cols: screen.cols, rows: screen.rows, canWrite, fixedSize: live.adopted }));
    ws.send(Buffer.from(screen.snapshot()));
    live.on('data', onData);
    live.on('exit', onExit);
    live.on('size', onSize);
  };
  begin();

  ws.on('message', (data, isBinary) => {
    if (isBinary) return canWrite && live.typed(data as Buffer);
    try {
      const msg = JSON.parse(String(data));
      // lets a phone coming back from sleep check whether this socket is still alive
      if (msg.type === 'ping') return ws.send(JSON.stringify({ type: 'pong' }));
      if (!canWrite) return;
      if (msg.type === 'resize') {
        const cols = Math.max(20, Math.min(400, Number(msg.cols) | 0));
        const rows = Math.max(5, Math.min(200, Number(msg.rows) | 0));
        live.resize(cols, rows);
      }
    } catch {
      /* ignore */
    }
  });
  ws.on('close', () => {
    live.off('data', onData);
    live.off('exit', onExit);
    live.off('size', onSize);
    if (timer) clearTimeout(timer);
  });
}

// ---------- boot ----------

function bootstrap() {
  if (q.userCount.get()!.n === 0) {
    if (!config.adminPassword) {
      console.error('No accounts yet: set ADMIN_USER / ADMIN_PASSWORD to create the first admin.');
      process.exit(1);
    }
    const name = config.adminUser.toLowerCase();
    q.insertUser.run(name, hashPassword(config.adminPassword), 'admin', Date.now());
    console.log(`created admin account "${name}"`);
  }
  if (q.hosts.all().length === 0) {
    const d = config.defaultHost;
    if (d.user) q.insertHost.run(d.name, 'ssh', d.address, d.port, d.user, null, Date.now());
    else q.insertHost.run(d.name, 'local', 'localhost', 0, '', null, Date.now());
    console.log(d.user ? `added host "${d.name}" (${d.user}@${d.address}:${d.port})` : `added host "${d.name}" (local, development mode)`);
  }
}

bootstrap();
const pub = ensureSshKey();
for (const h of q.hosts.all()) {
  const host = getHost(h.id)!;
  host.check().then((st) => {
    if (st.ok) console.log(`host ${host.label}: ok (${st.tmux})`);
    else console.warn(`host ${host.label}: ${st.error}${h.kind === 'ssh' ? `\n  add this key to ~/.ssh/authorized_keys of ${h.ssh_user} on ${h.address}:\n  ${pub}` : ''}`);
  });
}
watchExits();
watchHeld();
await restoreAll();
startAlarms();
startFolders();
setTimeout(() => (resumeMail(), tellTidying(), tellAlarms(), tellTalk()), 30_000).unref(); // the sessions are connected by then
server.listen(config.port, config.host, () => {
  console.log(`Banyan listening on http://${config.host}:${config.port}`);
});

const shutdown = () => {
  // tmux sessions keep running; only our control clients go away
  server.close();
  // what is being typed in right now is let in whole, and noted as sent
  void typedOut(1500).then(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
