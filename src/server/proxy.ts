import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { instanceId } from './db.js';
import type { Host } from './host.js';

/**
 * Reverse proxy for web apps that agents start on a host: /p/<hostId>/<port>/<path> is served
 * from 127.0.0.1:<port> on that host, through the existing SSH connection.
 *
 * Apps often reference absolute paths (/assets/app.js, /api/x). Those requests carry no /p/
 * prefix, so the last proxied target is remembered in a cookie and any path tmux-web doesn't own
 * itself (everything outside /_tw/ and /) goes there.
 */

// (named per server, like the login: see auth.ts)
export const PREVIEW_COOKIE = `tw_pv_${instanceId}`;
/** cookies of any tmux-web, this one or another on the same address: never passed on to an app */
const OURS = /^tw_(sid|pv)(_|=)/;

export interface ProxyTarget {
  host: Host;
  port: number;
  /** path (with query) on the target */
  path: string;
  /** URL prefix the app is mounted at in the browser, e.g. /p/1/5173 */
  prefix: string;
}

/** Parse /p/<hostId>/<port>/rest. */
export function parsePreviewPath(pathname: string, search: string): { hostId: number; port: number; path: string } | null {
  const m = /^\/p\/(\d+)\/(\d{1,5})(\/.*)?$/.exec(pathname);
  if (!m) return null;
  const port = Number(m[2]);
  if (!(port > 0 && port < 65536)) return null;
  return { hostId: Number(m[1]), port, path: (m[3] || '/') + search };
}

export function previewCookie(hostId: number, port: number, secure: boolean) {
  return `${PREVIEW_COOKIE}=${hostId}.${port}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
}

export function readPreviewCookie(req: IncomingMessage): { hostId: number; port: number } | null {
  const m = new RegExp(`(?:^|;\\s*)${PREVIEW_COOKIE}=(\\d+)\\.(\\d+)`).exec(req.headers.cookie || '');
  return m ? { hostId: Number(m[1]), port: Number(m[2]) } : null;
}

/**
 * Single-page apps route on location.pathname: under /p/<host>/<port>/ their router matches
 * nothing and the page stays blank. A script at the top of the page puts the address back to the
 * app's own path before the app runs; its absolute-path requests already reach it (the cookie).
 */
const UNPREFIX = `<script>(function(){var p=location.pathname.replace(/^\\/p\\/\\d+\\/\\d+/,'');history.replaceState(history.state,'',(p||'/')+location.search+location.hash)})()</script>`;

export function unprefixPage(html: string): string {
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + UNPREFIX + html.slice(head.index + head[0].length);
  const doc = /<!doctype[^>]*>|<html(\s[^>]*)?>/i.exec(html);
  return doc ? html.slice(0, doc.index + doc[0].length) + UNPREFIX + html.slice(doc.index + doc[0].length) : UNPREFIX + html;
}

/** Request headers for the app: our cookies removed, Host/Origin pointing at localhost. */
function upstreamHeaders(req: IncomingMessage, port: number): http.OutgoingHttpHeaders {
  const h: http.OutgoingHttpHeaders = { ...req.headers };
  const cookies = (req.headers.cookie || '')
    .split(';')
    .map((c) => c.trim())
    .filter((c) => c && !OURS.test(c));
  if (cookies.length) h.cookie = cookies.join('; ');
  else delete h.cookie;
  // dev servers (e.g. Vite) only accept localhost Host/Origin by default
  h.host = `localhost:${port}`;
  if (h.origin) h.origin = `http://localhost:${port}`;
  if (typeof h.referer === 'string') h.referer = h.referer.replace(/^https?:\/\/[^/]+(\/p\/\d+\/\d+)?/, `http://localhost:${port}`);
  h['x-forwarded-host'] = req.headers.host;
  h['x-forwarded-proto'] = (req.socket as { encrypted?: boolean }).encrypted ? 'https' : String(req.headers['x-forwarded-proto'] || 'http');
  return h;
}

/** Response headers for the browser: embeddable in our preview frame, redirects kept inside the prefix. */
function downstreamHeaders(headers: http.IncomingHttpHeaders, t: ProxyTarget): http.OutgoingHttpHeaders {
  const h: http.OutgoingHttpHeaders = { ...headers };
  delete h['x-frame-options'];
  const csp = h['content-security-policy'];
  if (typeof csp === 'string') h['content-security-policy'] = csp.replace(/frame-ancestors[^;]*;?/i, '');
  if (typeof h.location === 'string') {
    const loc = h.location.replace(new RegExp(`^https?://(localhost|127\\.0\\.0\\.1|\\[::1\\]):${t.port}`), '');
    h.location = loc.startsWith('/') && !loc.startsWith('//') ? t.prefix + loc : loc;
  }
  const sc = h['set-cookie'];
  if (sc) h['set-cookie'] = (Array.isArray(sc) ? sc : [sc]).map((c) => c.replace(/;\s*domain=[^;]*/i, ''));
  return h;
}

async function connectPort(t: ProxyTarget): Promise<number> {
  return t.host.forward(t.port);
}

/** `page`: a page opened at /p/... (its address gets unprefixed, see unprefixPage) */
export async function proxyHttp(req: IncomingMessage, res: ServerResponse, t: ProxyTarget, retried = false, page = false): Promise<void> {
  const localPort = await connectPort(t);
  const headers = upstreamHeaders(req, t.port);
  // the page itself uncompressed, so the script can go in
  if (page) headers['accept-encoding'] = 'identity';
  await new Promise<void>((resolve) => {
    const up = http.request({ host: '127.0.0.1', port: localPort, method: req.method, path: t.path, headers }, (ur) => {
      const h = downstreamHeaders(ur.headers, t);
      const html = page && /^text\/html/i.test(String(ur.headers['content-type'] || '')) && !ur.headers['content-encoding'] && req.method === 'GET';
      if (!html) {
        res.writeHead(ur.statusCode || 502, ur.statusMessage, h);
        ur.pipe(res);
        ur.on('end', resolve);
        ur.on('error', resolve);
        return;
      }
      const parts: Buffer[] = [];
      ur.on('data', (d: Buffer) => parts.push(d));
      ur.on('error', () => {
        fail(res, t);
        resolve();
      });
      ur.on('end', () => {
        const body = Buffer.from(unprefixPage(Buffer.concat(parts).toString('utf8')));
        delete h['content-length'];
        delete h['transfer-encoding'];
        delete h.etag;
        res.writeHead(ur.statusCode || 502, ur.statusMessage, { ...h, 'content-length': body.length });
        res.end(body);
        resolve();
      });
    });
    up.on('error', async (e: NodeJS.ErrnoException) => {
      // the SSH forward may have gone away with its master connection: re-add it once
      const replayable = req.method === 'GET' || req.method === 'HEAD';
      if (!retried && replayable && e.code === 'ECONNREFUSED' && t.host.row.kind === 'ssh' && !res.headersSent) {
        t.host.dropForward(t.port);
        try {
          await proxyHttp(req, res, t, true, page);
        } catch {
          fail(res, t);
        }
      } else fail(res, t);
      resolve();
    });
    req.pipe(up);
  });
}

function fail(res: ServerResponse, t: ProxyTarget) {
  if (res.headersSent) return void res.destroy();
  res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font:14px system-ui;padding:24px;color:#666">` +
      `<p>连不上 ${t.host.row.name} 上的端口 <b>${t.port}</b>。</p><p>确认服务已经启动，并且监听在 127.0.0.1 或 0.0.0.0。</p></body>`,
  );
}

/** WebSocket (and any other Upgrade) passthrough, e.g. dev-server hot reload. */
export async function proxyUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, t: ProxyTarget) {
  socket.on('error', () => {});
  try {
    const localPort = await connectPort(t);
    const up = http.request({ host: '127.0.0.1', port: localPort, method: req.method, path: t.path, headers: upstreamHeaders(req, t.port) });
    up.on('upgrade', (ur, upSocket, upHead) => {
      const lines = [`HTTP/1.1 ${ur.statusCode} ${ur.statusMessage}`];
      for (let i = 0; i < ur.rawHeaders.length; i += 2) lines.push(`${ur.rawHeaders[i]}: ${ur.rawHeaders[i + 1]}`);
      socket.write(lines.join('\r\n') + '\r\n\r\n');
      if (upHead.length) socket.write(upHead);
      if (head.length) upSocket.write(head);
      upSocket.on('error', () => socket.destroy());
      socket.on('error', () => upSocket.destroy());
      upSocket.pipe(socket).pipe(upSocket);
    });
    up.on('response', (ur) => {
      // no upgrade: relay the refusal
      socket.write(`HTTP/1.1 ${ur.statusCode} ${ur.statusMessage}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    });
    up.on('error', () => {
      t.host.dropForward(t.port);
      socket.destroy();
    });
    up.end();
  } catch {
    socket.destroy();
  }
}
