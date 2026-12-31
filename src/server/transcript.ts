import path from 'node:path';
import type { Agent } from './db.js';
import type { Host } from './host.js';

/**
 * Chat items extracted from an agent's JSONL session log. `id` is "<line byte offset>:<index>",
 * so any item can be re-fetched in full later and pages can continue from an offset.
 */
export interface ChatItem {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'meta';
  text: string;
  /** for tool calls: the tool name */
  tool?: string;
  truncated?: boolean;
  /** when the line was written (ms since epoch), if the log says */
  at?: number;
  /** sent by another agent, not typed by the person (src/server/mail.ts) */
  from?: { name: string; id: number | null };
}

const LIMITS = { user: 4000, assistant: 6000, tool: 240, meta: 300 } as const;

/** An image embedded in a log line (base64), served separately so chat pages stay small. */
export interface LineImage {
  mime: string;
  data: string;
}
const DATA_IMAGE = /data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)/gi;

/** Replace embedded base64 images with `tw-img:<n>` references, collecting the data. */
function pullImages(text: string, images: LineImage[]): string {
  if (!text.includes('data:image/')) return text;
  return text.replace(DATA_IMAGE, (_, mime: string, data: string) => {
    images.push({ mime: mime.toLowerCase(), data: data.replace(/\s+/g, '') });
    return `tw-img:${images.length - 1}`;
  });
}

/** An image content block as Markdown (Claude: {source:{type:"base64"}}, Codex: image_url). */
function imageMarkdown(b: any): string {
  const src = b?.source;
  if (src?.type === 'base64' && src.data) return `![图片](data:${src.media_type || 'image/png'};base64,${src.data})`;
  const url = typeof b?.image_url === 'string' ? b.image_url : b?.image_url?.url;
  if (typeof url === 'string' && url) return `![图片](${url})`;
  return '[图片]';
}

function clip(item: Omit<ChatItem, 'id'>, full: boolean): Omit<ChatItem, 'id'> {
  const max = LIMITS[item.role];
  if (full || item.text.length <= max) return item;
  // tool output: the end usually matters more; prose: the beginning
  const text = item.role === 'tool' ? item.text.slice(0, max) : item.text.slice(0, max);
  return { ...item, text, truncated: true };
}

// ---------- Claude Code ----------

function toolSummary(name: string, input: Record<string, unknown> | undefined): string {
  if (!input) return '';
  if (name === 'invoke_subagent') {
    const role = typeof input.Role === 'string' ? input.Role.trim() : '';
    const type = typeof input.TypeName === 'string' ? input.TypeName.trim() : '';
    const prompt = typeof input.Prompt === 'string' ? input.Prompt.replace(/\s+/g, ' ').trim() : '';
    const head = role ? `${role}${type ? ` (${type})` : ''}` : type || 'subagent';
    return prompt ? `${head}: ${prompt.slice(0, 180)}` : head;
  }
  if (name === 'manage_subagents') {
    const action = typeof input.Action === 'string' ? input.Action : '';
    const ids = Array.isArray(input.ConversationIds) ? input.ConversationIds.length : 0;
    return ids ? `${action} (${ids})` : action || 'manage_subagents';
  }
  if (name === 'send_message') {
    const to = typeof input.Recipient === 'string' ? input.Recipient.slice(0, 8) : '';
    const msg = typeof input.Message === 'string' ? input.Message.replace(/\s+/g, ' ').trim().slice(0, 180) : '';
    return to ? `→ ${to}: ${msg}` : msg;
  }
  if (name === 'define_subagent') {
    const subName = typeof input.Name === 'string' ? input.Name : '';
    const desc = typeof input.Description === 'string' ? input.Description.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
    return subName ? `${subName}${desc ? `: ${desc}` : ''}` : desc;
  }
  const pick =
    input.command ??
    input.CommandLine ??
    input.file_path ??
    input.path ??
    input.Path ??
    input.pattern ??
    input.url ??
    input.Url ??
    input.query ??
    input.Query ??
    input.description ??
    input.Description ??
    input.toolSummary ??
    input.prompt ??
    input.Prompt;
  if (typeof pick === 'string') return pick;
  const s = JSON.stringify(input);
  return s.length > 400 ? s.slice(0, 400) + '…' : s;
}

function blockText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c))
    return c
      .map((b) => (b && typeof b === 'object' && (b as { type?: string }).type === 'text' ? (b as { text: string }).text : b && typeof b === 'object' && (b as { type?: string }).type === 'image' ? imageMarkdown(b) : ''))
      .filter(Boolean)
      .join('\n');
  return '';
}

/**
 * Claude Code logs pasted text wrapped as <pasted_content id="…">…</pasted_content id="…"> (the
 * page sends messages by pasting, so every multi-line one): show what was typed.
 */
const unwrapPasted = (s: string) =>
  s.includes('<pasted_content') ? s.replace(/<pasted_content(?: id="[^"]*")?>\n?([\s\S]*?)\n?<\/pasted_content(?: id="[^"]*")?>/g, '$1').replace(/^\s*\n/, '') : s;

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
const stripTags = (s: string) => stripAnsi(s.replace(/<\/?[a-z-]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const tagText = (s: string, tag: string) => stripAnsi(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(s)?.[1] ?? '').replace(/\s+/g, ' ').trim();

/**
 * A turn Claude Code wrote into the conversation for itself, not one the person typed: a subagent's
 * message (shown folded, like tool output, since it can be long) or a background-task notice.
 */
function notice(content: string): Omit<ChatItem, 'id'>[] {
  const peer = /^\s*<agent-message\b[^>]*>([\s\S]*?)(<\/agent-message>\s*)?$/.exec(content);
  if (peer) {
    const text = stripAnsi(peer[1]).trim();
    return text ? [{ role: 'tool', tool: '子任务消息', text }] : [];
  }
  const summary = tagText(content, 'summary').replace(/^Monitor event: "(.*)"$/, '监控「$1」');
  const event = tagText(content, 'event');
  const status = tagText(content, 'status');
  const text = [summary, event].filter(Boolean).join(' → ') || stripTags(content);
  return text ? [{ role: 'meta', text: `后台任务${status ? `（${status}）` : ''}：${text}` }] : [];
}

function parseClaude(o: Record<string, any>): Omit<ChatItem, 'id'>[] {
  // a message sent while Claude was busy: queued, then handed to the running turn as an
  // attachment (the queue-operation lines around it are bookkeeping and would duplicate it)
  if (o.type === 'attachment' && o.attachment?.type === 'queued_command' && !o.isSidechain) {
    const a = o.attachment;
    const text = unwrapPasted(typeof a.prompt === 'string' ? a.prompt : blockText(a.prompt));
    if (!text?.trim()) return [];
    // only what the person typed is theirs: the queue also carries background-task notices and
    // messages from subagents ("peer"), which used to show up as if you had sent them
    const origin = a.origin?.kind as string | undefined;
    if ((origin && origin !== 'human') || a.isMeta || a.commandMode === 'task-notification') return notice(text);
    return a.commandMode && a.commandMode !== 'prompt' ? [{ role: 'meta', text: `${a.commandMode}: ${text}` }] : [{ role: 'user', text }];
  }
  if ((o.type !== 'user' && o.type !== 'assistant') || o.isSidechain) return [];
  const content = o.message?.content;
  if (o.type === 'assistant') {
    if (!Array.isArray(content)) return [];
    const out: Omit<ChatItem, 'id'>[] = [];
    for (const b of content) {
      if (b.type === 'text' && b.text?.trim()) out.push({ role: 'assistant', text: b.text });
      else if (b.type === 'tool_use') out.push({ role: 'tool', tool: b.name, text: toolSummary(b.name, b.input) });
    }
    return out;
  }
  // user
  if (o.isMeta) return [];
  if (o.isCompactSummary) return [{ role: 'meta', text: '（上下文已压缩）' }];
  if (typeof content === 'string') {
    // Claude Code injects notifications (background tasks, monitors) as user turns; only
    // origin.kind "human" is something the person actually typed
    const origin = o.origin?.kind as string | undefined;
    if ((origin && origin !== 'human') || o.promptSource === 'system' || /^\s*<(task-notification|agent-message)\b/.test(content)) return notice(content);
    if (/^\s*<(command-name|command-message|command-args)>/.test(content)) {
      const cmd = tagText(content, 'command-name') || `/${tagText(content, 'command-message')}`;
      const args = tagText(content, 'command-args');
      return [{ role: 'meta', text: `${cmd}${args ? ' ' + args : ''}` }];
    }
    if (/^\s*<(local-command-stdout|local-command-stderr|bash-input|bash-stdout|bash-stderr)>/.test(content)) {
      const cleaned = stripTags(content);
      return cleaned ? [{ role: 'meta', text: cleaned }] : [];
    }
    return [{ role: 'user', text: unwrapPasted(content) }];
  }
  if (Array.isArray(content)) {
    const out: Omit<ChatItem, 'id'>[] = [];
    for (const b of content) {
      if (b.type === 'tool_result') {
        const t = blockText(b.content).trim();
        if (t) out.push({ role: 'tool', tool: b.is_error ? 'error' : 'result', text: t });
      } else if (b.type === 'text' && b.text?.trim()) {
        out.push({ role: 'user', text: unwrapPasted(b.text) });
      } else if (b.type === 'image') {
        out.push({ role: 'user', text: imageMarkdown(b) });
      }
    }
    return out;
  }
  return [];
}

// ---------- Codex ----------

const CODEX_HIDDEN_USER = /^\s*(<(environment_context|user_instructions|permissions|user_shell_command|turn_aborted|developer)|# AGENTS\.md)/;

export function codexMessageText(p: Record<string, any>): string {
  return (p.content ?? [])
    .map((c: any) => (c.type === 'input_text' || c.type === 'output_text' ? c.text : c.type === 'input_image' ? imageMarkdown(c) : ''))
    .join('\n')
    .trim();
}

/** The text a person typed into Codex (hides its injected environment/instruction messages). */
export function codexUserText(p: Record<string, any>): string {
  if (p.role !== 'user') return '';
  const text = codexMessageText(p);
  return text && !CODEX_HIDDEN_USER.test(text) ? text : '';
}

function parseCodex(o: Record<string, any>): Omit<ChatItem, 'id'>[] {
  if (o.type !== 'response_item') return [];
  const p = o.payload ?? {};
  switch (p.type) {
    case 'message': {
      if (p.role !== 'user' && p.role !== 'assistant') return [];
      const text = codexMessageText(p);
      if (!text || (p.role === 'user' && CODEX_HIDDEN_USER.test(text))) return [];
      return [{ role: p.role, text }];
    }
    case 'function_call':
    case 'custom_tool_call': {
      let input: any = p.arguments ?? p.input;
      try {
        if (typeof input === 'string') input = JSON.parse(input);
      } catch {
        /* keep raw */
      }
      const cmd = Array.isArray(input?.command) ? input.command.join(' ') : undefined;
      return [{ role: 'tool', tool: p.name, text: cmd ?? (typeof input === 'string' ? input : toolSummary(p.name, input)) }];
    }
    case 'function_call_output':
    case 'custom_tool_call_output': {
      let out: any = p.output;
      try {
        if (typeof out === 'string' && out.startsWith('{')) out = JSON.parse(out).output ?? out;
      } catch {
        /* keep raw */
      }
      const t = (typeof out === 'string' ? out : blockText(out)).trim();
      return t ? [{ role: 'tool', tool: 'result', text: t }] : [];
    }
    default:
      return [];
  }
}

// ---------- AGY (Antigravity CLI) ----------

function unquoteAgyArg(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('[') && s.endsWith(']')) || (s.startsWith('{') && s.endsWith('}'))) {
    try {
      return JSON.parse(s);
    } catch {
      /* keep raw */
    }
  }
  return v;
}

/** Extract the user-typed text from an AGY USER_INPUT record (drops injected metadata tags). */
export function agyUserText(content: string): string {
  const req = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/.exec(content);
  if (req) return req[1].trim();
  return content
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim();
}

function parseAgy(o: Record<string, any>): Omit<ChatItem, 'id'>[] {
  const type = String(o.type || '');
  const source = String(o.source || '');
  if (type === 'USER_INPUT') {
    const raw = typeof o.content === 'string' ? o.content : blockText(o.content);
    if (source === 'SYSTEM') {
      if (!raw || /All your subagents and background tasks have been stopped/i.test(raw)) return [];
      const taskDone = /Task id "[^"]+" finished with result:[\s\S]*?(Command exited with code \d+|Duration:[^\n]+)/.exec(raw);
      if (taskDone) return [{ role: 'meta', text: `后台任务完成：${taskDone[1].trim()}` }];
      const subMsgs = extractAgyMessages(raw);
      if (subMsgs.length) {
        return subMsgs.map((m) => {
          const snippet = m.content.replace(/\s+/g, ' ').trim().slice(0, 160);
          return { role: 'meta', text: `子 Agent 回复${snippet ? `：${snippet}` : ''}` };
        });
      }
      return [];
    }
    const text = agyUserText(raw);
    return text ? [{ role: 'user', text }] : [];
  }
  if (type === 'PLANNER_RESPONSE') {
    const out: Omit<ChatItem, 'id'>[] = [];
    if (typeof o.content === 'string' && o.content.trim()) out.push({ role: 'assistant', text: o.content });
    if (Array.isArray(o.tool_calls)) {
      for (const tc of o.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const name = String(tc.name || 'tool');
        let args: Record<string, unknown> | undefined;
        if (tc.args && typeof tc.args === 'object') {
          args = {};
          for (const [k, v] of Object.entries(tc.args)) args[k] = unquoteAgyArg(v);
        }
        out.push({ role: 'tool', tool: name, text: toolSummary(name, args) });
      }
    }
    return out;
  }
  if (type === 'SYSTEM_MESSAGE') {
    const raw = typeof o.content === 'string' ? o.content : '';
    if (!raw || /All your subagents and background tasks have been stopped/i.test(raw)) return [];
    const taskDone = /Task id "[^"]+" finished with result:[\s\S]*?(Command exited with code \d+|Duration:[^\n]+)/.exec(raw);
    if (taskDone) return [{ role: 'meta', text: `后台任务完成：${taskDone[1].trim()}` }];
    const subMsgs = extractAgyMessages(raw);
    if (subMsgs.length) {
      return subMsgs.map((m) => {
        const snippet = m.content.replace(/\s+/g, ' ').trim().slice(0, 160);
        return { role: 'meta', text: `子 Agent 回复${snippet ? `：${snippet}` : ''}` };
      });
    }
    return [];
  }
  if (type === 'ERROR_MESSAGE') {
    const raw = typeof o.content === 'string' ? o.content.trim() : typeof o.error === 'string' ? o.error.trim() : '';
    return raw ? [{ role: 'tool', tool: 'error', text: raw }] : [];
  }
  if (type === 'GENERIC' || (source === 'MODEL' && typeof o.content === 'string')) {
    const raw = typeof o.content === 'string' ? o.content : blockText(o.content);
    const cleaned = raw
      .replace(/^(?:Created At:[^\n]*\n)?(?:Completed At:[^\n]*\n)?/, '')
      .replace(/\n*The following is a <SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>\s*$/g, '')
      .trim();
    if (!cleaned) return [];
    const isErr = (typeof o.exit_code === 'number' && o.exit_code !== 0) || o.status === 'ERROR';
    return [{ role: 'tool', tool: isErr ? 'error' : 'result', text: cleaned }];
  }
  return [];
}

export function parseLine(agent: Agent, line: string, offset: number, full = false, images: LineImage[] = []): ChatItem[] {
  if (!line.trim()) return [];
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(line);
  } catch {
    return [];
  }
  const items = agent === 'claude' ? parseClaude(o) : agent === 'codex' ? parseCodex(o) : agent === 'agy' ? parseAgy(o) : [];
  const rawAt = o.timestamp ?? o.created_at;
  const at = typeof rawAt === 'string' ? Date.parse(rawAt) : typeof rawAt === 'number' ? rawAt : NaN;
  return items.map((it, i) => ({ id: `${offset}:${i}`, ...clip({ ...it, text: pullImages(it.text, images) }, full), ...(at > 0 ? { at } : {}) }));
}

// ---------- reading (through the host, so remote machines work the same as local) ----------

/** Bytes fetched per round trip. Latency to a host matters far more than bytes here. */
const CHUNK = 256 * 1024;
/** At most this many items when reading back to a search hit. */
const UNTIL_MAX = 5000;

export interface Page {
  items: ChatItem[];
  /** offset of the earliest line included; pass as `before` for the next older page */
  start: number;
  /** offset just past the last complete line; live updates continue from here */
  end: number;
  hasMore: boolean;
}

/** Random access to a host file with one cached window, so a page usually costs one round trip. */
class HostFile {
  private winStart = 0;
  private win: Buffer = Buffer.alloc(0);
  constructor(
    private host: Host,
    private file: string,
  ) {}

  async tail(): Promise<number> {
    const { size, data } = await this.host.readTail(this.file, CHUNK);
    this.win = data;
    this.winStart = size - data.length;
    return size;
  }

  async read(from: number, to: number): Promise<Buffer> {
    if (from >= this.winStart && to <= this.winStart + this.win.length) return this.win.subarray(from - this.winStart, to - this.winStart);
    const start = Math.max(0, Math.min(from, to - CHUNK));
    this.win = await this.host.read(this.file, start, to);
    this.winStart = start;
    return this.win.subarray(from - start, to - start);
  }
}

/**
 * Read backwards from `before` (or the end) until `limit` items are collected, and further back
 * as far as `until` if given (to jump to an older message found by a search).
 */
export async function readPage(agent: Agent, host: Host, file: string, before: number | null, limit: number, until: number | null = null): Promise<Page> {
  const f = new HostFile(host, file);
  const size = await f.tail();
  let end = Math.min(before ?? size, size);
  if (before === null) {
    // the file may end with a line still being written: stop at the last newline
    let pos = end;
    end = 0;
    while (pos > 0) {
      const from = Math.max(0, pos - CHUNK);
      const nl = (await f.read(from, pos)).lastIndexOf(0x0a);
      if (nl !== -1) {
        end = from + nl + 1;
        break;
      }
      pos = from;
    }
  }

  const groups: ChatItem[][] = [];
  let count = 0;
  let start = end;
  let pos = end;
  // bytes [pos, pos + carry.length): the tail of a line that starts before pos
  let carry: Buffer = Buffer.alloc(0);
  const more = () => count < limit || (until !== null && start > until && count < UNTIL_MAX);
  while (pos > 0 && more()) {
    const from = Math.max(0, pos - CHUNK);
    const chunk = await f.read(from, pos);
    const buf = carry.length ? Buffer.concat([chunk, carry]) : chunk;
    const nls: number[] = [];
    for (let i = buf.indexOf(0x0a); i !== -1; i = buf.indexOf(0x0a, i + 1)) nls.push(i);
    // line k ends at nls[k]; the first one is only complete when we are at the file start
    const firstComplete = from === 0 ? 0 : 1;
    for (let k = nls.length - 1; k >= firstComplete && more(); k--) {
      const s = k === 0 ? 0 : nls[k - 1] + 1;
      start = from + s;
      const items = parseLine(agent, buf.subarray(s, nls[k]).toString('utf8'), start);
      if (items.length) {
        groups.push(items);
        count += items.length;
      }
    }
    carry = nls.length ? buf.subarray(0, nls[0] + 1) : Buffer.from(buf);
    pos = from;
  }
  return { items: groups.reverse().flat(), start, end, hasMore: start > 0 };
}

/**
 * What was said (no tool calls) from the first line that has one of `marks` to the end, however much was
 * done in between. Nothing if none has.
 */
export async function readTalk(agent: Agent, host: Host, file: string, marks: string[]): Promise<ChatItem[]> {
  if (!marks.length) return [];
  // only the line's offset is wanted, and the line may be long
  const at = (await host.shText(`f=$1; shift; for m; do LC_ALL=C grep -b -m 1 -F -e "$m" -- "$f" | head -c 20 | cut -d: -f1 | head -n 1; done | sort -n | head -n 1`, [file, ...marks])).trim();
  if (!/^\d+$/.test(at)) return [];
  const pages: ChatItem[][] = [];
  let before: number | null = null;
  do {
    const p: Page = await readPage(agent, host, file, before, 500);
    pages.push(p.items.filter((it) => (it.role === 'user' || it.role === 'assistant') && it.text.trim()));
    before = p.start;
    if (!p.hasMore) break;
  } while (before > Number(at));
  return pages.reverse().flat();
}

/** A search hit: the message it is in, with a bit of text around the match. */
export interface SearchHit {
  id: string;
  role: 'user' | 'assistant';
  at?: number;
  snippet: string;
}

/**
 * Messages (yours and the agent's replies, not tool output) containing `query`, newest first.
 * grep on the host finds the candidate lines, so a long log isn't fetched whole.
 */
export async function searchLog(agent: Agent, host: Host, file: string, query: string, limit = 50): Promise<SearchHit[]> {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  // as it is written inside the JSON line (quotes, backslashes, newlines escaped)
  const raw = JSON.stringify(query.trim()).slice(1, -1);
  // the newest few hundred matching lines; very long ones (tool output, images) are skipped
  const out = await host.sh(`grep -b -F -i -- "$2" "$1" | tail -n 400 | awk 'length($0) < 400000'`, [file, raw]);
  const hits: SearchHit[] = [];
  const lines = out.toString('utf8').split('\n').reverse();
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon < 1) continue;
    const items = parseLine(agent, line.slice(colon + 1), Number(line.slice(0, colon)), true);
    for (const it of items.reverse()) {
      if (it.role !== 'user' && it.role !== 'assistant') continue;
      const text = it.text.replace(/\s+/g, ' ');
      const at = text.toLowerCase().indexOf(needle);
      if (at === -1) continue;
      const from = Math.max(0, at - 30);
      const to = Math.min(text.length, at + needle.length + 80);
      hits.push({ id: it.id, role: it.role, ...(it.at ? { at: it.at } : {}), snippet: (from ? '…' : '') + text.slice(from, to) + (to < text.length ? '…' : '') });
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}

async function readLine(host: Host, file: string, offset: number): Promise<string> {
  const parts: Buffer[] = [];
  for (let pos = offset; ; pos += CHUNK) {
    const chunk = await host.read(file, pos, pos + CHUNK);
    const nl = chunk.indexOf(0x0a);
    parts.push(nl === -1 ? chunk : chunk.subarray(0, nl));
    if (nl !== -1 || chunk.length < CHUNK) break;
  }
  return Buffer.concat(parts).toString('utf8');
}

/** Read the single line at `offset` and return its items untruncated. */
export async function readFull(agent: Agent, host: Host, file: string, offset: number): Promise<ChatItem[]> {
  return parseLine(agent, await readLine(host, file, offset), offset, true);
}

/** The `n`th image embedded in the line at `offset` (see `tw-img:` references). */
export async function readImage(agent: Agent, host: Host, file: string, offset: number, n: number): Promise<LineImage | null> {
  const images: LineImage[] = [];
  parseLine(agent, await readLine(host, file, offset), offset, true, images);
  return images[n] ?? null;
}

/**
 * Follows a log from `offset` (tail -F on the host) and calls back with the items of each batch
 * of complete lines plus the offset just past them.
 */
export function followLog(agent: Agent, host: Host, file: string, offset: number, onItems: (items: ChatItem[], end: number) => void): () => void {
  const child = host.follow(file, offset);
  let pending: Buffer = Buffer.alloc(0);
  let pos = offset; // file offset of pending[0]
  child.stdout.on('data', (chunk: Buffer) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    const last = pending.lastIndexOf(0x0a);
    if (last === -1) return;
    const items: ChatItem[] = [];
    for (let i = 0; i <= last; ) {
      const nl = pending.indexOf(0x0a, i);
      items.push(...parseLine(agent, pending.subarray(i, nl).toString('utf8'), pos + i));
      i = nl + 1;
    }
    pos += last + 1;
    pending = Buffer.from(pending.subarray(last + 1));
    onItems(items, pos);
  });
  child.stderr.resume();
  child.on('error', () => {});
  return () => {
    child.stdin.end();
    setTimeout(() => child.kill(), 2000).unref();
  };
}

// ---------- locating session logs ----------

export async function claudeTranscript(host: Host, sessionId: string): Promise<string | null> {
  const out = await host.shText(`for f in "$HOME"/.claude/projects/*/"$1".jsonl; do [ -f "$f" ] && printf '%s' "$f" && break; done; true`, [sessionId]);
  return out || null;
}

/** Codex rollout for a known session id (the file name ends with the id). */
/**
 * The conversation (thread) a Codex log belongs to, from its name: `rollout-<time>-<thread>.jsonl`,
 * or a later part of a long conversation: `rollout-<time>-<thread>_<part>.jsonl`.
 */
export function codexThreadOf(file: string): string | null {
  return /rollout-.*?-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f-]{36})?\.jsonl$/.exec(file)?.[1] ?? null;
}

/** The log a Codex conversation is written to now: its newest part. */
export async function codexTranscript(host: Host, sessionId: string): Promise<string | null> {
  if (!/^[0-9a-f-]{36}$/.test(sessionId)) return null;
  const out = await host.shText(
    `d="$HOME/.codex/sessions"; [ -d "$d" ] || exit 0; ` +
      `f=$(find "$d" -type f \\( -name "*-$1.jsonl" -o -name "*-$1_*.jsonl" \\) 2>/dev/null); [ -n "$f" ] && ls -t $f | head -n 1; true`,
    [sessionId],
  );
  return out.trim() || null;
}

/**
 * Codex picks its own session id, so find the rollout file it created for our pane: same cwd, not
 * already claimed by another session, started after the pane. Codex writes it as it starts, so the
 * first one within a minute of the pane is ours; another Codex in the same directory (VS Code,
 * another terminal) that started earlier is still being written to and must not be taken for it.
 * Without one that close (an adopted pane, Codex restarted in it later): the newest.
 */
export async function findCodexRollout(host: Host, cwd: string, since: number, claimed: Set<string>): Promise<{ id: string; file: string } | null> {
  const minutes = Math.ceil((Date.now() - since) / 60000) + 1;
  const out = await host.shText(
    `d="$HOME/.codex/sessions"; [ -d "$d" ] || exit 0; ` +
      `find "$d" -name 'rollout-*.jsonl' -mmin -"$1" 2>/dev/null | while IFS= read -r f; do printf '%s\t' "$f"; head -n 1 "$f" | head -c 262144; echo; done`,
    [String(minutes)],
  );
  const candidates: { file: string; id: string; ts: string }[] = [];
  for (const line of out.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    const file = line.slice(0, tab);
    // a later part of a conversation already going is not one just started
    if (claimed.has(file) || /_[0-9a-f-]{36}\.jsonl$/.test(file)) continue;
    try {
      const meta = JSON.parse(line.slice(tab + 1));
      const p = meta.payload ?? {};
      if (meta.type === 'session_meta' && p.id && path.posix.resolve(p.cwd ?? '') === path.posix.resolve(cwd)) candidates.push({ file, id: p.id, ts: String(p.timestamp ?? meta.timestamp ?? '') });
    } catch {
      /* partial or unrelated file */
    }
  }
  return pickCodexRollout(candidates, since);
}

export function pickCodexRollout<T extends { ts: string }>(candidates: T[], since: number): T | null {
  const at = (c: T) => Date.parse(c.ts);
  const after = candidates.filter((c) => at(c) >= since - 5000).sort((a, b) => at(a) - at(b));
  return after.find((c) => at(c) <= since + 60_000) ?? after[after.length - 1] ?? null;
}

/** Extract the conversation UUID from an AGY transcript path. */
export function agyConversationOf(file: string): string | null {
  return /brain\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/.exec(file)?.[1] ?? null;
}

/** Unique log identifier for client caching (AGY transcripts all share the basename transcript_full.jsonl). */
export function transcriptLogKey(agent: Agent, file: string): string {
  if (agent === 'agy') {
    const id = agyConversationOf(file);
    if (id) return `${id}.jsonl`;
  }
  return path.posix.basename(file);
}

/** AGY transcript path for a known conversation ID (prefers transcript_full.jsonl). */
export async function agyTranscript(host: Host, sessionId: string): Promise<string | null> {
  if (!/^[0-9a-f-]{36}$/.test(sessionId)) return null;
  const out = await host.shText(
    `d="$HOME/.gemini/antigravity-cli/brain/$1/.system_generated/logs"; ` +
      `if [ -f "$d/transcript_full.jsonl" ]; then printf '%s' "$d/transcript_full.jsonl"; ` +
      `elif [ -f "$d/transcript.jsonl" ]; then printf '%s' "$d/transcript.jsonl"; fi; true`,
    [sessionId],
  );
  return out.trim() || null;
}

/**
 * Find the AGY conversation created for a new pane when /proc lookup isn't available yet:
 * matches workspace in history.jsonl (and recent brain/ transcripts) after `since`, unclaimed.
 */
export async function findAgyConversation(host: Host, cwd: string, since: number, claimed: Set<string>): Promise<{ id: string; file: string } | null> {
  const out = await host.shText(
    `f="$HOME/.gemini/antigravity-cli/history.jsonl"; [ -f "$f" ] && tail -n 200 "$f"; true`,
  );
  const targetCwd = path.posix.resolve(cwd);
  const candidates: { id: string; at: number }[] = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      const id = typeof o.conversationId === 'string' ? o.conversationId : '';
      const ws = typeof o.workspace === 'string' ? o.workspace : '';
      const ts = Number(o.timestamp) || 0;
      if (!id || !/^[0-9a-f-]{36}$/.test(id) || !ws || ts < since - 5000) continue;
      if (path.posix.resolve(ws) !== targetCwd) continue;
      if (!candidates.some((c) => c.id === id)) candidates.push({ id, at: ts });
    } catch {
      /* partial */
    }
  }
  candidates.sort((a, b) => a.at - b.at);
  const ordered = [
    ...candidates.filter((c) => c.at <= since + 120_000),
    ...candidates.filter((c) => c.at > since + 120_000).reverse(),
  ];
  for (const c of ordered) {
    const file = await agyTranscript(host, c.id).catch(() => null);
    if (file && !claimed.has(file)) return { id: c.id, file };
  }
  return null;
}

/** Read the end of an AGY transcript for the latest model and context token usage. */
export async function agyState(host: Host, file: string): Promise<ClaudeState> {
  const { data, size } = await host.readTail(file, 1024 * 1024);
  const text = data.toString('utf8');
  const lines = text.split('\n').slice(data.length < size ? 1 : 0);
  const st: ClaudeState = { model: '', contextTokens: 0, contextWindow: 200_000, permissionMode: '' };
  for (const line of lines) {
    if (!line || !line.includes('"PLANNER_RESPONSE"')) continue;
    try {
      const o = JSON.parse(line);
      if (o.type !== 'PLANNER_RESPONSE') continue;
      if (typeof o.model === 'string' && o.model) st.model = o.model;
      const inp = (Number(o.input_tokens) || 0) + (Number(o.cache_read_tokens) || 0);
      if (inp > 0) st.contextTokens = inp;
    } catch {
      /* partial */
    }
  }
  if (/^gemini-/i.test(st.model) || st.contextTokens > 200_000) st.contextWindow = 1_000_000;
  return st;
}

export interface AgySubagentStep {
  role: 'tool' | 'assistant' | 'error';
  tool?: string;
  text: string;
  at?: number;
}

export interface AgySubagent {
  id: string;
  role: string;
  type: string;
  model?: string;
  workspace?: string;
  status: 'running' | 'idle' | 'done' | 'error' | 'killed';
  prompt?: string;
  activity?: string;
  steps?: number;
  lastMessage?: string;
  startedAt?: number;
  updatedAt?: number;
  recent?: AgySubagentStep[];
}

const oneLine = (s: string, max: number) => s.replace(/\s+/g, ' ').trim().slice(0, max);
/** Text to read in full: its lines stay. */
const fullText = (s: string, max: number) => (s.trim().length > max ? s.trim().slice(0, max) + '…' : s.trim());
const SUB_TASK = 4000;
const SUB_REPORT = 12_000;
const SUB_STEP = 1200;
const SUB_STEPS = 30;

/** The list is polled every few seconds: only the one that is open (`full`) comes with its long texts. */
export function trimSubagents(list: AgySubagent[], full: string): AgySubagent[] {
  return list.map((s) =>
    s.id === full
      ? s
      : {
          ...s,
          prompt: s.prompt && oneLine(s.prompt, 260),
          lastMessage: s.lastMessage && oneLine(s.lastMessage, 600),
          recent: s.recent?.slice(-8).map((r) => ({ ...r, text: oneLine(r.text, 220) })),
        },
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractAgyMessages(raw: string): { at: number; sender: string; content: string }[] {
  if (!raw || !raw.includes('[Message]')) return [];
  const out: { at: number; sender: string; content: string }[] = [];
  const blockRe = /\[Message\]\s+([\s\S]*?)(?=\r?\n\[Message\]|\r?\n?<\/SYSTEM_MESSAGE>|$)/g;
  for (let m = blockRe.exec(raw); m; m = blockRe.exec(raw)) {
    const body = m[1];
    const sender = /(?:^|\s)sender=([^\s]+)/.exec(body)?.[1]?.trim() ?? '';
    if (!UUID_RE.test(sender)) continue;
    const ts = /(?:^|\s)timestamp=([^\s]+)/.exec(body)?.[1] ?? '';
    const content = /(?:^|\s)content=([\s\S]*)$/.exec(body)?.[1]?.trim() ?? '';
    out.push({ at: Date.parse(ts) || 0, sender, content });
  }
  return out;
}

function normalizeSubagentState(raw: string): AgySubagent['status'] {
  const s = raw.toLowerCase().trim();
  if (s === 'running' || s === 'working' || s === 'busy' || s === 'active' || s === 'starting') return 'running';
  if (s === 'error' || s === 'failed') return 'error';
  if (s === 'killed' || s === 'stopped' || s === 'terminated') return 'killed';
  if (s === 'done' || s === 'completed') return 'done';
  return 'idle';
}

function sortSubagents(list: AgySubagent[]): AgySubagent[] {
  const rank: Record<AgySubagent['status'], number> = { running: 0, error: 1, idle: 2, done: 3, killed: 4 };
  return [...list].sort((a, b) => rank[a.status] - rank[b.status] || (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0));
}

/** Parse subagent launches, replies, list snapshots, and kills from an AGY parent transcript tail. */
export function parseAgySubagents(text: string, skipFirstLine = false): AgySubagent[] {
  const lines = text.split('\n').slice(skipFirstLine ? 1 : 0);
  const map = new Map<string, AgySubagent>();
  const pendingLaunches: { role: string; type: string; model?: string; workspace?: string; prompt?: string; startedAt?: number }[] = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    if (
      !line.includes('subagent') &&
      !line.includes('send_message') &&
      !line.includes('[Message]') &&
      !line.includes('SYSTEM_MESSAGE') &&
      !line.includes('conversationId') &&
      !line.includes('Killed roles')
    ) {
      continue;
    }
    let o: Record<string, any>;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const type = String(o.type || '');
    const source = String(o.source || '');
    const rawAt = o.timestamp ?? o.created_at;
    const at = typeof rawAt === 'string' ? Date.parse(rawAt) : typeof rawAt === 'number' ? rawAt : 0;

    if (type === 'PLANNER_RESPONSE' && Array.isArray(o.tool_calls)) {
      for (const tc of o.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const name = String(tc.name || '');
        const args: Record<string, unknown> = {};
        if (tc.args && typeof tc.args === 'object') {
          for (const [k, v] of Object.entries(tc.args)) args[k] = unquoteAgyArg(v);
        }
        if (name === 'invoke_subagent') {
          pendingLaunches.push({
            role: typeof args.Role === 'string' && args.Role.trim() ? args.Role.trim() : typeof args.TypeName === 'string' ? args.TypeName.trim() : 'Subagent',
            type: typeof args.TypeName === 'string' && args.TypeName.trim() ? args.TypeName.trim() : 'subagent',
            model: typeof args.Model === 'string' && args.Model !== 'inherit' ? args.Model : undefined,
            workspace: typeof args.Workspace === 'string' && args.Workspace !== 'inherit' ? args.Workspace : undefined,
            prompt: typeof args.Prompt === 'string' ? fullText(args.Prompt, SUB_TASK) : undefined,
            startedAt: at || undefined,
          });
        } else if (name === 'send_message') {
          const to = typeof args.Recipient === 'string' ? args.Recipient.trim() : '';
          if (UUID_RE.test(to)) {
            const cur = map.get(to);
            if (cur && cur.status !== 'killed') {
              cur.status = 'running';
              if (at) cur.updatedAt = at;
              const msg = typeof args.Message === 'string' ? args.Message.replace(/\s+/g, ' ').trim().slice(0, 140) : '';
              if (msg) cur.activity = `收到新指令：${msg}`;
            }
          }
        } else if (name === 'manage_subagents') {
          const action = typeof args.Action === 'string' ? args.Action : '';
          if (action === 'kill_all') {
            for (const sub of map.values()) {
              if (sub.status !== 'killed') {
                sub.status = 'killed';
                if (at) sub.updatedAt = at;
              }
            }
          } else if (action === 'kill' && Array.isArray(args.ConversationIds)) {
            for (const rawId of args.ConversationIds) {
              const cid = typeof rawId === 'string' ? rawId.trim() : '';
              const cur = map.get(cid);
              if (cur) {
                cur.status = 'killed';
                if (at) cur.updatedAt = at;
              }
            }
          }
        }
      }
      continue;
    }

    const raw = typeof o.content === 'string' ? o.content : blockText(o.content);
    if (!raw) continue;

    // Reactive subagent wakeups when parent is idle arrive as USER_INPUT (source: SYSTEM) with <SYSTEM_MESSAGE>.
    const isSystemLike =
      type === 'GENERIC' ||
      type === 'SYSTEM_MESSAGE' ||
      (type === 'USER_INPUT' && (source === 'SYSTEM' || raw.includes('<SYSTEM_MESSAGE>') || raw.includes('[Message]')));
    if (isSystemLike) {
      if (/All your subagents and background tasks have been stopped/i.test(raw)) {
        for (const sub of map.values()) {
          if (sub.status !== 'killed') {
            sub.status = 'killed';
            if (at) sub.updatedAt = at;
          }
        }
      }

      // invoke_subagent result
      const created = /Created the following subagent:\s*(\{[\s\S]*?\})/.exec(raw);
      if (created) {
        try {
          const info = JSON.parse(created[1]);
          const cid = typeof info.conversationId === 'string' ? info.conversationId.trim() : '';
          if (UUID_RE.test(cid)) {
            const launch = pendingLaunches.shift();
            const existing = map.get(cid);
            map.set(cid, {
              id: cid,
              role: launch?.role ?? existing?.role ?? 'Subagent',
              type: launch?.type ?? existing?.type ?? 'subagent',
              model: launch?.model ?? existing?.model,
              workspace: launch?.workspace ?? existing?.workspace,
              prompt: launch?.prompt ?? existing?.prompt,
              status: 'running',
              startedAt: launch?.startedAt ?? existing?.startedAt ?? (at || undefined),
              updatedAt: at || launch?.startedAt || existing?.updatedAt,
              activity: '已启动，执行中…',
            });
          }
        } catch {
          /* ignore malformed JSON */
        }
      }

      // manage_subagents(list) result
      const listed = /You have \d+ active subagent\(s\):\s*\r?\n(\[[^\n]*\])/.exec(raw);
      if (listed) {
        try {
          const arr = JSON.parse(listed[1]);
          if (Array.isArray(arr)) {
            const activeIds = new Set<string>();
            for (const entry of arr) {
              const cid = typeof entry?.conversationId === 'string' ? entry.conversationId.trim() : '';
              if (!UUID_RE.test(cid)) continue;
              activeIds.add(cid);
              const existing = map.get(cid);
              const stepAt = typeof entry.lastStepTime === 'string' ? Date.parse(entry.lastStepTime) || 0 : 0;
              map.set(cid, {
                ...(existing ?? { id: cid, role: 'Subagent', type: 'subagent', status: 'idle' }),
                role: typeof entry.role === 'string' && entry.role.trim() ? entry.role.trim() : existing?.role ?? 'Subagent',
                type: typeof entry.type === 'string' && entry.type.trim() ? entry.type.trim() : existing?.type ?? 'subagent',
                status: typeof entry.state === 'string' ? normalizeSubagentState(entry.state) : existing?.status ?? 'idle',
                updatedAt: Math.max(existing?.updatedAt ?? 0, stepAt, at) || undefined,
              });
            }
            for (const [cid, sub] of map) {
              if (!activeIds.has(cid) && sub.status !== 'killed') {
                sub.status = 'killed';
                if (at) sub.updatedAt = Math.max(sub.updatedAt ?? 0, at);
              }
            }
          }
        } catch {
          /* ignore malformed JSON */
        }
      }

      // manage_subagents(kill) fallback by role name when the tool call was outside the tail window
      const killedRoles = /Killed roles:\s*([^\n]+)/.exec(raw);
      if (killedRoles) {
        const names = new Set(
          killedRoles[1]
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        );
        for (const sub of map.values()) {
          if (names.has(sub.role) && sub.status !== 'killed') {
            sub.status = 'killed';
            if (at) sub.updatedAt = Math.max(sub.updatedAt ?? 0, at);
          }
        }
      }

      // Subagent replies delivered as [Message] inside SYSTEM_MESSAGE or appended to GENERIC
      for (const msg of extractAgyMessages(raw)) {
        const existing = map.get(msg.sender);
        const ts = msg.at || at || undefined;
        const snippet = msg.content.replace(/\s+/g, ' ').trim().slice(0, 260);
        if (existing) {
          if (existing.status !== 'killed') existing.status = 'done';
          if (snippet) {
            existing.lastMessage = fullText(msg.content, SUB_REPORT);
            existing.activity = snippet;
          }
          if (ts) existing.updatedAt = Math.max(existing.updatedAt ?? 0, ts);
        } else {
          map.set(msg.sender, {
            id: msg.sender,
            role: `Subagent ${msg.sender.slice(0, 6)}`,
            type: 'subagent',
            status: 'done',
            lastMessage: fullText(msg.content, SUB_REPORT) || undefined,
            activity: snippet || undefined,
            updatedAt: ts,
          });
        }
      }
    }
  }

  return sortSubagents([...map.values()]);
}

/** Merge live progress, recent steps, and refined status from a subagent's own transcript tail. */
export function enrichAgySubagent(sub: AgySubagent, tailText: string, mtimeMs: number, skipFirstLine = false, now = Date.now()): AgySubagent {
  const lines = tailText.split('\n').slice(skipFirstLine ? 1 : 0);
  const recent: AgySubagentStep[] = [];
  let maxStep = 0;
  let model = sub.model;
  let lastRecordType = '';
  let lastRecordStatus = '';
  let lastHadTools = false;
  let lastTool = '';
  let lastFinalText = '';
  let lastActivity = '';
  let lastRecordAt = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    let o: Record<string, any>;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const stepIdx = Number(o.step_index);
    if (Number.isFinite(stepIdx) && stepIdx + 1 > maxStep) maxStep = stepIdx + 1;
    const type = String(o.type || '');
    const source = String(o.source || '');
    const rawAt = o.timestamp ?? o.created_at;
    const at = typeof rawAt === 'string' ? Date.parse(rawAt) : typeof rawAt === 'number' ? rawAt : 0;
    if (at > lastRecordAt) lastRecordAt = at;

    if (type === 'PLANNER_RESPONSE') {
      if (typeof o.model === 'string' && o.model) model = o.model;
      const calls = Array.isArray(o.tool_calls) ? o.tool_calls.filter((tc: any) => tc && typeof tc === 'object') : [];
      const text = typeof o.content === 'string' ? fullText(o.content, SUB_STEP) : '';
      lastRecordType = type;
      lastRecordStatus = String(o.status || '');
      lastHadTools = calls.length > 0;
      if (text) {
        recent.push({ role: 'assistant', text, ...(at ? { at } : {}) });
        if (!calls.length) {
          lastActivity = oneLine(text, 160);
          lastFinalText = fullText(o.content, SUB_REPORT);
        }
      }
      for (const tc of calls) {
        const name = String(tc.name || 'tool');
        lastTool = name;
        let args: Record<string, unknown> | undefined;
        if (tc.args && typeof tc.args === 'object') {
          args = {};
          for (const [k, v] of Object.entries(tc.args)) args[k] = unquoteAgyArg(v);
        }
        const sum = toolSummary(name, args).replace(/\s+/g, ' ').trim();
        const label = sum ? `${name}: ${sum.slice(0, 140)}` : name;
        recent.push({ role: 'tool', tool: name, text: sum.slice(0, SUB_STEP) || name, ...(at ? { at } : {}) });
        lastActivity = label;
      }
    } else if (type === 'ERROR_MESSAGE') {
      const err = (typeof o.content === 'string' ? o.content : typeof o.error === 'string' ? o.error : '').trim();
      lastRecordType = type;
      lastRecordStatus = 'ERROR';
      lastHadTools = false;
      if (err) {
        recent.push({ role: 'error', text: fullText(err, SUB_STEP), ...(at ? { at } : {}) });
        lastActivity = oneLine(err, 160);
      }
    } else if (type === 'GENERIC') {
      lastRecordType = type;
      lastRecordStatus = String(o.status || '');
      lastHadTools = false;
      if (typeof o.exit_code === 'number' && o.exit_code !== 0) {
        const raw = typeof o.content === 'string' ? fullText(o.content, SUB_STEP) : '';
        if (raw) recent.push({ role: 'error', tool: 'error', text: raw, ...(at ? { at } : {}) });
      }
    } else if (type === 'USER_INPUT') {
      const raw = typeof o.content === 'string' ? o.content : blockText(o.content);
      if (source === 'SYSTEM' && !raw.includes('[Message]')) continue;
      lastRecordType = type;
      lastRecordStatus = String(o.status || '');
      lastHadTools = false;
      if (!lastActivity) lastActivity = '正在分析任务…';
    }
  }

  const latestAt = Math.max(sub.updatedAt ?? 0, lastRecordAt, mtimeMs) || undefined;
  let status = sub.status;
  let lastMessage = sub.lastMessage;
  if (status !== 'killed') {
    if (lastRecordType === 'ERROR_MESSAGE' && (status === 'running' || lastRecordAt >= (sub.updatedAt ?? 0))) {
      status = 'error';
    } else if (status === 'running') {
      const finishedFinalTurn =
        lastRecordType === 'PLANNER_RESPONSE' && !lastHadTools && lastRecordStatus !== 'RUNNING' && (lastRecordStatus === 'DONE' || (!!latestAt && now - latestAt > 5_000));
      const finishedSendMsg = lastRecordType === 'GENERIC' && lastTool === 'send_message' && lastRecordStatus !== 'RUNNING' && !!latestAt && now - latestAt > 5_000;
      if (finishedFinalTurn || finishedSendMsg) {
        status = 'done';
        if (!lastMessage && lastFinalText) lastMessage = lastFinalText;
      }
    } else if (status === 'done' || status === 'idle') {
      // Only re-promote on a genuinely newer step timestamp (not trailing file mtime or send_message GENERIC)
      const freshAfterReply = lastRecordAt > (sub.updatedAt ?? 0) + 3000 && now - lastRecordAt < 90_000;
      const activeNewTurn =
        lastRecordType === 'USER_INPUT' ||
        (lastRecordType === 'PLANNER_RESPONSE' && (lastRecordStatus === 'RUNNING' || (lastHadTools && lastTool !== 'send_message')));
      if (freshAfterReply && activeNewTurn) status = 'running';
    }
  }

  let activity = sub.activity;
  if (status === 'running' && lastActivity) {
    activity = lastRecordType === 'GENERIC' && lastActivity ? `${lastActivity}（继续推理中…）` : lastActivity;
  } else if (status === 'error' && lastActivity) {
    activity = lastActivity;
  } else if (status === 'done' && lastMessage && (!activity || activity === '已启动，执行中…')) {
    activity = oneLine(lastMessage, 160);
  } else if (!activity && lastActivity) {
    activity = lastActivity;
  }

  return {
    ...sub,
    model,
    status,
    lastMessage,
    steps: maxStep || sub.steps,
    activity,
    updatedAt: latestAt,
    recent: recent.slice(-SUB_STEPS),
  };
}

/** Read AGY subagents for a parent transcript and enrich active/recent ones from their own logs in one round trip. */
export async function agySubagents(host: Host, parentFile: string): Promise<AgySubagent[]> {
  const { data, size } = await host.readTail(parentFile, 4 * 1024 * 1024);
  const parsed = parseAgySubagents(data.toString('utf8'), data.length < size);
  if (!parsed.length) return [];

  const toInspect = parsed.filter((s) => s.status !== 'killed' && UUID_RE.test(s.id)).slice(0, 12);
  if (!toInspect.length) return parsed;

  const out = await host
    .shText(
      `for id in "$@"; do ` +
        `d="$HOME/.gemini/antigravity-cli/brain/$id/.system_generated/logs"; ` +
        `f=""; ` +
        `if [ -f "$d/transcript_full.jsonl" ]; then f="$d/transcript_full.jsonl"; ` +
        `elif [ -f "$d/transcript.jsonl" ]; then f="$d/transcript.jsonl"; fi; ` +
        `if [ -n "$f" ]; then ` +
        `m=$(stat -c '%Y %s' "$f" 2>/dev/null || stat -f '%m %z' "$f" 2>/dev/null || echo "0 0"); ` +
        `printf '\\n@SUB %s %s\\n' "$id" "$m"; ` +
        `tail -c 131072 "$f" 2>/dev/null; ` +
        `fi; ` +
        `done; true`,
      toInspect.map((s) => s.id),
    )
    .catch(() => '');

  const tails = new Map<string, { mtimeMs: number; size: number; text: string }>();
  if (out) {
    for (const part of out.split('\n@SUB ')) {
      const cleaned = part.startsWith('@SUB ') ? part.slice(5) : part;
      const nl = cleaned.indexOf('\n');
      if (nl === -1) continue;
      const head = cleaned.slice(0, nl).trim().split(/\s+/);
      const id = head[0];
      if (!id || !UUID_RE.test(id)) continue;
      const mtimeMs = (Number(head[1]) || 0) * 1000;
      const fileSize = Number(head[2]) || 0;
      tails.set(id, { mtimeMs, size: fileSize, text: cleaned.slice(nl + 1) });
    }
  }

  const now = Date.now();
  return sortSubagents(
    parsed.map((sub) => {
      const t = tails.get(sub.id);
      if (!t) return sub;
      return enrichAgySubagent(sub, t.text, t.mtimeMs, t.size > 131072, now);
    }),
  );
}

// ---------- Claude Code subagents ----------

/**
 * One of Claude Code's subagents, from its own log (`tail`: the end of it, `first`: the start of its first
 * line, which holds the task) and its .meta.json. `startedAt`: when the Claude process that has this
 * conversation open started, 0 if none has. Agents of an earlier process are gone.
 */
export function parseClaudeSubagent(id: string, meta: Record<string, any>, first: string, tail: string, mtimeMs: number, steps: number, startedAt: number, now: number): AgySubagent {
  const recent: AgySubagentStep[] = [];
  let last: 'turn' | 'end' | 'error' | 'stopped' = 'turn';
  let model = '';
  let activity = '';
  let report = '';
  let lastAt = 0;
  for (const line of tail.split('\n')) {
    let o: Record<string, any>;
    try {
      o = JSON.parse(line);
    } catch {
      continue; // blank, or cut at the start
    }
    if (o?.type !== 'assistant' && o?.type !== 'user') continue;
    const at = Date.parse(o.timestamp) || 0;
    if (at > lastAt) lastAt = at;
    const when = at ? { at } : {};
    const content = o.message?.content;
    const blocks: any[] = Array.isArray(content) ? content : typeof content === 'string' ? [{ type: 'text', text: content }] : [];
    if (o.type === 'user') {
      last = blocks.some((b) => b?.type === 'text' && /^\[Request interrupted by user/.test(b.text)) ? 'stopped' : 'turn';
      for (const b of blocks)
        if (b?.type === 'tool_result' && b.is_error && last !== 'stopped') {
          const text = fullText(blockText(b.content), SUB_STEP);
          if (text) recent.push({ role: 'error', tool: 'error', text, ...when });
        }
      continue;
    }
    if (o.message?.model && o.message.model !== '<synthetic>') model = o.message.model;
    const stop = o.message?.stop_reason;
    last = o.isApiErrorMessage || stop === 'refusal' ? 'error' : stop && stop !== 'tool_use' ? 'end' : 'turn';
    for (const b of blocks) {
      if (b?.type === 'text' && b.text?.trim()) {
        recent.push({ role: last === 'error' ? 'error' : 'assistant', text: fullText(b.text, SUB_STEP), ...when });
        activity = oneLine(b.text, 160);
        if (last === 'end') report = fullText(b.text, SUB_REPORT);
      } else if (b?.type === 'tool_use' && b.name === 'SubagentHandback') {
        // how newer versions hand in the result
        if (typeof b.input?.message === 'string') report = fullText(b.input.message, SUB_REPORT);
      } else if (b?.type === 'tool_use') {
        const sum = oneLine(toolSummary(b.name, b.input), SUB_STEP);
        recent.push({ role: 'tool', tool: b.name, text: sum || b.name, ...when });
        activity = sum ? `${b.name}: ${sum.slice(0, 140)}` : b.name;
      }
    }
  }
  const at = lastAt || mtimeMs;
  // `finished` is there from the end of a run until it is sent on with another message; older versions don't write it
  const status: AgySubagent['status'] =
    last === 'stopped' ? 'killed' : last === 'error' ? 'error' : meta.finished || (last === 'end' && now - at > 12_000) ? 'done' : !startedAt || at < startedAt ? 'killed' : 'running';
  let prompt = '';
  const task = /"role":"user","content":"((?:[^"\\]|\\.)*)/.exec(first)?.[1];
  if (task) {
    try {
      prompt = fullText(unwrapPasted(JSON.parse(`"${task}"`)), SUB_TASK);
    } catch {
      /* cut inside an escape */
    }
  }
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const done = status === 'done' ? report : '';
  return {
    id,
    role: str(meta.description) || str(meta.agentType) || '子 Agent',
    type: str(meta.agentType) || 'subagent',
    model: model || (str(meta.model) === 'inherit' ? undefined : str(meta.model)) || undefined,
    workspace: str(meta.worktreePath) || undefined,
    status,
    prompt: prompt || undefined,
    activity: (done ? oneLine(done, 160) : activity) || (status === 'running' ? '正在分析任务…' : undefined),
    steps: steps || undefined,
    lastMessage: done || undefined,
    startedAt: Date.parse(/"timestamp":"([^"]+)"/.exec(first)?.[1] ?? '') || undefined,
    updatedAt: at,
    recent: recent.slice(-SUB_STEPS),
  };
}

/** Claude Code's subagents of the last day (the 12 latest), which it logs next to the conversation: <session>/subagents/. */
export async function claudeSubagents(host: Host, parentFile: string): Promise<AgySubagent[]> {
  const base = parentFile.replace(/\.jsonl$/, '');
  const out = await host.shText(
    // api-request lines repeat the whole request; a line with a huge tool result only tells that the turn goes on
    `cd "$1/subagents" 2>/dev/null || exit 0; export LC_ALL=C; started=0; ` +
      `for s in $(grep -ls "\\"sessionId\\":\\"$2\\"" "\${1%/projects/*}"/sessions/*.json 2>/dev/null | tr ' ' '?'); do ` +
      `p=$(sed -n 's/^{"pid":\\([0-9]*\\).*/\\1/p' "$s"); [ -n "$p" ] && ps -p "$p" >/dev/null 2>&1 && started=$(sed -n 's/.*"startedAt":\\([0-9]*\\).*/\\1/p' "$s"); done; ` +
      `printf '%s %s\\n' "$(date +%s)" "\${started:-0}"; ` +
      `for m in $(ls -t agent-*.jsonl 2>/dev/null | head -n 12); do [ -n "$(find "$m" -mmin -1440)" ] || break; j="\${m%.jsonl}.meta.json"; [ -f "$j" ] || continue; ` +
      `printf '\\n@SUB %s %s %s\\n' "\${m%.jsonl}" "$(stat -c %Y "$m" 2>/dev/null || stat -f %m "$m")" "$(grep -v '^{"type":"api-request' "$m" | grep -c '"type":"tool_use"')"; ` +
      `tr -d '\\n' < "$j"; echo; head -c 12000 "$m" | head -n 1; echo; ` +
      `tail -c 300000 "$m" | grep -v '^{"type":"api-request' | awk 'length($0) < 30000 { print; next } /"type":"tool_result"/ { print "{\\"type\\":\\"user\\"}" }' | tail -n 90; done; true`,
    [base, base.slice(base.lastIndexOf('/') + 1)],
  );
  const [head, ...parts] = out.split('\n@SUB ');
  const [clock, started] = head.trim().split(' ').map(Number);
  const now = clock * 1000 || Date.now();
  const list = parts.flatMap((part) => {
    const [info, meta, first, ...tail] = part.split('\n');
    const [name, mtime, steps] = info.split(' ');
    try {
      return [parseClaudeSubagent(name.slice(6), JSON.parse(meta), first, tail.join('\n'), Number(mtime) * 1000, Number(steps), started || 0, now)];
    } catch {
      return []; // its .meta.json is being written
    }
  });
  return sortSubagents(list);
}

// ---------- Codex state (model, permission/sandbox policy, context usage) ----------

/** Map Codex approval + sandbox + collaboration mode to a normalized permission mode key. */
export function codexPermissionMode(approval = '', sandbox = '', collab = ''): string {
  const a = approval.toLowerCase();
  const s = sandbox.toLowerCase();
  const c = collab.toLowerCase();
  if (c === 'plan') return 'plan';
  if (s === 'danger-full-access' && a === 'never') return 'bypassPermissions';
  if (s === 'danger-full-access') return 'fullAccess';
  if (s === 'workspace-write' && a === 'never') return 'auto';
  if (s === 'workspace-write') return 'workspaceWrite';
  if (s === 'read-only') return 'readOnly';
  if (a === 'never') return 'auto';
  if (a === 'on-request') return 'onRequest';
  if (a === 'on-failure') return 'onFailure';
  if (a === 'untrusted') return 'untrusted';
  return '';
}

/** Fallback model & permission state parsed from Codex launch arguments before turn_context arrives. */
export function codexArgsState(args = ''): ClaudeState {
  const st: ClaudeState = { model: '', contextTokens: 0, contextWindow: 0, permissionMode: '' };
  if (!args.trim()) return st;
  let approval = '';
  let sandbox = '';
  if (/(?:^|\s)(?:--yolo|--dangerously-bypass-approvals-and-sandbox)(?:\s|$)/.test(args)) {
    approval = 'never';
    sandbox = 'danger-full-access';
  } else if (/(?:^|\s)--full-auto(?:\s|$)/.test(args)) {
    approval = 'on-request';
    sandbox = 'workspace-write';
  }
  const sMatch = /(?:^|\s)(?:-s|--sandbox)(?:=|\s+)([^\s'"]+)/.exec(args);
  if (sMatch) sandbox = sMatch[1];
  const aMatch = /(?:^|\s)(?:-a|--ask-for-approval)(?:=|\s+)([^\s'"]+)/.exec(args);
  if (aMatch) approval = aMatch[1];
  const mMatch = /(?:^|\s)(?:-m|--model)(?:=|\s+)([^\s'"]+)/.exec(args) ?? /(?:^|\s)-c\s+model=(?:"([^"]+)"|'([^']+)'|([^\s]+))/.exec(args);
  if (mMatch) st.model = mMatch[1] || mMatch[2] || mMatch[3] || '';
  const eMatch = /(?:^|\s)-c\s+model_reasoning_effort=(?:"([^"]+)"|'([^']+)'|([^\s]+))/.exec(args);
  if (eMatch) st.effort = eMatch[1] || eMatch[2] || eMatch[3] || '';
  const pMatch = /(?:^|\s)-c\s+model_provider=(?:"([^"]+)"|'([^']+)'|([^\s]+))/.exec(args);
  if (pMatch) st.provider = pMatch[1] || pMatch[2] || pMatch[3] || '';
  st.permissionMode = codexPermissionMode(approval, sandbox);
  if (approval) st.approvalPolicy = approval;
  if (sandbox) st.sandboxPolicy = sandbox;
  return st;
}

/** Parse Codex model, effort, permission/sandbox policy and context usage from rollout JSONL text. */
export function parseCodexState(text: string, args = '', skipFirstLine = false): ClaudeState {
  const base = codexArgsState(args);
  const st: ClaudeState = { ...base };
  const lines = text.split('\n').slice(skipFirstLine ? 1 : 0);
  let approval = st.approvalPolicy ?? '';
  let sandbox = st.sandboxPolicy ?? '';
  let collab = '';
  for (const line of lines) {
    if (!line) continue;
    if (!line.includes('"turn_context"') && !line.includes('"token_count"') && !line.includes('"session_meta"')) continue;
    try {
      const o = JSON.parse(line);
      const p = o?.payload;
      if (!p || typeof p !== 'object') continue;
      if (o.type === 'session_meta') {
        if (typeof p.model_provider === 'string' && p.model_provider) st.provider = p.model_provider;
      } else if (o.type === 'turn_context') {
        const model = (typeof p.model === 'string' && p.model) || (typeof p.collaboration_mode?.settings?.model === 'string' && p.collaboration_mode.settings.model) || '';
        if (model) st.model = model;
        const effort =
          (typeof p.effort === 'string' && p.effort) ||
          (typeof p.collaboration_mode?.settings?.reasoning_effort === 'string' && p.collaboration_mode.settings.reasoning_effort) ||
          '';
        if (effort) st.effort = effort;
        if (typeof p.approval_policy === 'string' && p.approval_policy) approval = p.approval_policy;
        else if (p.approval_policy && typeof p.approval_policy === 'object') approval = Object.keys(p.approval_policy)[0] || approval;
        if (typeof p.sandbox_policy === 'string' && p.sandbox_policy) sandbox = p.sandbox_policy;
        else if (typeof p.sandbox_policy?.type === 'string' && p.sandbox_policy.type) sandbox = p.sandbox_policy.type;
        if (typeof p.collaboration_mode?.mode === 'string') collab = p.collaboration_mode.mode;
      } else if (o.type === 'event_msg' && p.type === 'token_count') {
        const at = Date.parse(o.timestamp) || 0;
        const limits = [p.rate_limits?.primary, p.rate_limits?.secondary]
          .filter((w) => typeof w?.used_percent === 'number' && Number(w.window_minutes) > 0)
          .map((w) => {
            const end = Number(w.resets_at) ? Number(w.resets_at) * 1000 : Number(w.resets_in_seconds) && at ? at + Number(w.resets_in_seconds) * 1000 : 0;
            return { pct: w.used_percent as number, minutes: Number(w.window_minutes), resetsAt: end ? new Date(end).toISOString() : null };
          });
        if (limits.length) {
          st.limits = limits;
          st.limitsAt = at;
        }
        if (!p.info) continue;
        const u = p.info.last_token_usage ?? p.info.total_token_usage;
        const used = Number(u?.input_tokens) || Number(u?.total_tokens) || 0;
        if (used > 0) st.contextTokens = used;
        const win = Number(p.info.model_context_window) || 0;
        if (win > 0) st.contextWindow = win;
      }
    } catch {
      /* partial */
    }
  }
  const mode = codexPermissionMode(approval, sandbox, collab);
  if (mode) st.permissionMode = mode;
  if (approval) st.approvalPolicy = approval;
  if (sandbox) st.sandboxPolicy = sandbox;
  return st;
}

/** Read the end of a Codex rollout log for the latest model, permission policy and context usage. */
export async function codexState(host: Host, file: string, args = ''): Promise<ClaudeState> {
  const { data, size } = await host.readTail(file, 1024 * 1024);
  return parseCodexState(data.toString('utf8'), args, data.length < size);
}

// ---------- Claude Code state (model, context usage) ----------

export interface ClaudeState {
  model: string;
  /** tokens in the context at the last request: input + cache reads + cache writes */
  contextTokens: number;
  /** best guess of the window: 1M when the session evidently uses it, else 200k */
  contextWindow: number;
  permissionMode: string;
  /** Codex reasoning effort (e.g. low/medium/high) */
  effort?: string;
  /** Codex approval_policy (e.g. never/on-request/untrusted) */
  approvalPolicy?: string;
  /** Codex sandbox_policy (e.g. danger-full-access/workspace-write/read-only) */
  sandboxPolicy?: string;
  /** Codex model_provider (e.g. openai/axera/zai) */
  provider?: string;
  /** Codex with a ChatGPT login: its plan limits (percent used) and when they were noted; none over an API */
  limits?: { pct: number; minutes: number; resetsAt: string | null }[];
  limitsAt?: number;
}

/**
 * The model a /model switch names: "Set model to `Opus 5.5 (1M context) (default)` and saved as …",
 * "Kept model as Fable 5.1", "Set model to claude-fable-5[1m]" (bold escapes in older versions).
 * Shown at once, before any reply has used it.
 */
export function switchedModel(stdout: string): { model: string; oneM: boolean } | null {
  const m = /(?:Set model to|Kept model as) ([^\n<]*)/.exec(stdout.replace(/(?:\\x1b|\x1b)\[\d+m/g, ''));
  if (!m) return null;
  const raw = m[1].replace(/ and saved as .*| with \w+ effort.*/, '').replace(/[`\\]/g, '').trim();
  const oneM = /\(1M context\)|\[1m\]/i.test(raw);
  const model = raw.replace(/\((?:1M context|default)\)|\[1m\]/gi, '').trim();
  return model ? { model, oneM } : null;
}

/** Read the end of the log for the latest model and token usage. */
export async function claudeState(host: Host, file: string): Promise<ClaudeState> {
  const { data, size } = await host.readTail(file, 1024 * 1024);
  const text = data.toString('utf8');
  // the first line is probably cut off unless we have the whole file
  const lines = text.split('\n').slice(data.length < size ? 1 : 0);
  const st: ClaudeState = { model: '', contextTokens: 0, contextWindow: 200_000, permissionMode: '' };
  let oneM = /\(1M context\)|\[1m\]/i.test(text);
  /** the window the last /model switch chose (it outranks the guess from the whole log) */
  let switched: boolean | undefined;
  for (const line of lines) {
    if (!line) continue;
    if (line.includes('<local-command-stdout>') && /Set model to|Kept model as/.test(line)) {
      try {
        const o = JSON.parse(line);
        const c = o.message?.content;
        const sw = typeof c === 'string' && !o.isSidechain ? switchedModel(c) : null;
        if (sw) {
          st.model = sw.model;
          switched = sw.oneM;
        }
      } catch {
        /* partial */
      }
    } else if (line.includes('"permission-mode"')) {
      try {
        st.permissionMode = JSON.parse(line).permissionMode ?? st.permissionMode;
      } catch {
        /* partial */
      }
    } else if (line.includes('"compact_boundary"')) {
      // /compact (or auto-compact): the context is now the summary; no reply has measured it yet
      try {
        const o = JSON.parse(line);
        if (o.subtype !== 'compact_boundary' || o.isSidechain) continue;
        const m = o.compactMetadata ?? {};
        if (m.preTokens > 200_000) oneM = true;
        st.contextTokens = Number(m.postTokens) || 0;
      } catch {
        /* partial */
      }
    } else if (line.includes('"usage"') && line.includes('"assistant"')) {
      try {
        const o = JSON.parse(line);
        const u = o.message?.usage;
        if (o.type !== 'assistant' || !u || o.isSidechain) continue;
        st.model = o.message.model || st.model;
        st.contextTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      } catch {
        /* partial */
      }
    }
  }
  if (switched !== undefined) oneM = switched;
  if (st.contextTokens > 200_000) oneM = true;
  if (oneM) st.contextWindow = 1_000_000;
  return st;
}
