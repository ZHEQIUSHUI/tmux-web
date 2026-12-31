import xtermHeadless from '@xterm/headless';
import serializePkg from '@xterm/addon-serialize';
import type { PaneCapture } from './backend/types.js';

const { Terminal } = xtermHeadless;
const { SerializeAddon } = serializePkg;

export type AgentStatus = 'starting' | 'idle' | 'busy' | 'waiting' | 'offline' | 'dead';

// Footer busy markers ("esc to interrupt", AGY's "esc to cancel", "Press up to edit queued messages"):
// only checked in the input-box/footer area so mentioning these phrases in assistant prose never leaves a session stuck busy.
const FOOTER_BUSY = /esc to interrupt|esc to cancel|Press up to edit queued messages/i;
// Active spinner lines right above the input box (narrow window where footer drops "esc to interrupt",
// Claude's "✻ Working… (12s · ↓ 1.2k tokens)", Codex's "Working (3s • ...)", AGY's "⣷  Generating..." / "⣟  Running command... 3s")
// its word can be anything ("Beboppin'…", "Fixing the tests…"), and the time only shows after a few seconds
const SPINNER_BUSY = /^\s*\S?\s*[A-Z][\w-]*…\s*\(\s*\d+[hms]|^\s*[·✢✳✶✻✽*]\s+\S[^\n]*…\s*\(\s*\d+[hms]|^[✢✳✶✻✽]\s+[A-Z][^\s…]*…\s*$|^\s*\S?\s*Working\s*\(\d+[hms]|^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]\s+\S/im;
// Claude's last line once a turn is over ("✻ Cooked for 1m 40s · done 4:53 PM", "✻ Waiting for 1 background agent to finish")
const TURN_OVER = /^\s*[·✢✳✶✻✽*]\s+(?:\S+ for \d+[hms]\b|Waiting for \d+ background )/;
// A confirmation without a numbered menu (for example a shell's y/n question, or AGY's "↑/↓ Navigate · ...").
// Only the very bottom of the screen counts: the conversation above can quote these words without asking us
// anything, which used to leave Codex sessions stuck on "等待确认".
// Slash-command autocomplete ("tab Complete") is excluded so typing "/" isn't treated as waiting.
const PLAIN_CONFIRM = /(?:\(y\/n\)|Press enter to continue|Enter to confirm|enter Confirm|Do you want to .*\?|↑\/↓\s*Navigate(?![^\n]*tab Complete))/i;
// A menu's last line says which keys work in it, and nothing else ("↑/↓ to navigate · space to toggle · esc to cancel").
const KEY_HINT = /^(?:press )?(?:(?:ctrl|alt|shift|cmd|opt|option)\s?[+-]\s?\S+|esc|escape|enter|return|space|tab|backspace|delete|pgup\/pgdn|(?:tab\/)?arrow keys|[↑↓←→](?:\/[↑↓←→])*|[a-z0-9/?]) (?:to )?[a-z][\w'’-]*(?: [\w'’-]+)*$/i;
const MENU_KEY = /^(?:press )?(?:(?:esc|escape) (?:to )?(?:cancel|close|go back|back|exit|skip|dismiss|return|quit|clear)\b|(?:enter|return|space) )/i;
/** Whether the screen ends in the keys of a menu; a narrow window breaks that line. Running agents say "esc to interrupt". */
function endsInMenuKeys(lines: string[]): boolean {
  const last = lines.filter((l) => l.trim()).slice(-3).map((l) => l.trim());
  return last.some((_, i) => {
    const line = last.slice(i).join(' ');
    if (/to interrupt|tab (?:to )?complete/i.test(line)) return false;
    const keys = line.split(/\s+·\s+|\s{3,}|\s+or\s+(?=esc|enter)/i);
    return keys.every((k) => KEY_HINT.test(k)) && keys.some((k) => MENU_KEY.test(k));
  });
}
/** AGY's "How's the CLI experience so far?": one row of keys where its input box was, until one is pressed. */
const SURVEY = /^\s*\[1\]\s+\S.*\s\[0\]\s+Skip\s*$/;
/** The line its question is on, -1 if it isn't up. */
function surveyAt(lines: string[]): number {
  let seen = 0;
  for (let i = lines.length - 1; i > 0 && seen < 3; i--) {
    if (!lines[i].trim()) continue;
    seen++;
    if (SURVEY.test(lines[i]) && /[?:]\s*$/.test(lines[i - 1])) return i - 1;
  }
  return -1;
}
const SKIP_SURVEY: Choices = { question: 'AGY 弹出了使用体验问卷，挡住了输入框，跳过后才收得到消息', options: [{ n: 0, label: '跳过', selected: false }] };
const MODES: [RegExp, string][] = [
  [/bypass permissions on/i, 'bypassPermissions'],
  [/accept edits on/i, 'acceptEdits'],
  [/plan mode on/i, 'plan'],
  [/auto mode on/i, 'auto'],
  // AGY right-aligned footer: "accept-edits", "plan", "auto · Gemini 4 Neon · low"
  [/(?:\s{4,}|^)(?:accept-edits)(?:\s+·|\s*$)/im, 'acceptEdits'],
  [/(?:\s{4,}|^)(?:plan)(?:\s+·|\s*$)/im, 'plan'],
  [/(?:\s{4,}|^)(?:auto)(?:\s+·|\s*$)/im, 'auto'],
];
const BACKGROUND = /\d+\s+(?:shells?|monitors?|bash(?:es)?|background tasks?)(?:,\s*\d+\s+(?:shells?|monitors?|bash(?:es)?|background tasks?))*/i;
/** A menu the agent shows (permission prompt, AskUserQuestion, AGY arrow confirm...). */
export interface Choices {
  question: string;
  options: { n: number; label: string; selected: boolean; checked?: boolean; custom?: boolean }[];
  /** true for non-numbered arrow menus (e.g. AGY trust/permission prompts): navigate with Up/Down + Enter */
  arrow?: boolean;
  /** true for multi-select checkbox menus: Space toggles, Enter confirms */
  multi?: boolean;
}

const OPTION = /^\s*([❯›>]\s*)?(?:(\[[ xX✓✔]\]|[☐☑☒])\s+)?(\d{1,2})[.)]\s+(.*\S)\s*$/;
const CHECKBOX = /^(\[[ xX✓✔]\]|[☐☑☒])\s+(.*)$/;
const CUSTOM_OPT = /^(?:Other\b|Type something|其他|自定义)/i;
const ARROW_HINT = /↑\/↓\s*Navigate(?:\s*·[^·\n]+)*\s*·\s*enter\s*(?:Confirm|Select)/i;
const ARROW_SEL = /^\s*[❯›>]\s+(.*\S)\s*$/;
const ARROW_ITEM = /^\s{2,}(.*\S)\s*$/;

function decorateOption(opt: { n: number; label: string; selected: boolean }): Choices['options'][number] {
  const cb = CHECKBOX.exec(opt.label);
  const label = cb ? cb[2].trim() : opt.label;
  const checked = cb ? !/^(\[ \]|☐)$/.test(cb[1]) : undefined;
  const custom = CUSTOM_OPT.test(label) || undefined;
  return {
    n: opt.n,
    label,
    selected: opt.selected,
    ...(checked !== undefined ? { checked } : {}),
    ...(custom ? { custom } : {}),
  };
}

/**
 * Read the menu at the bottom of the screen: the numbered options (the highlighted one carries
 * ❯) and the question line above them. Description lines under an option are indented; footer
 * hints below the menu are skipped. Only a run 1..k that contains the highlighted option counts,
 * so numbered lists in the agent's text above are never mistaken for a menu.
 * Also supports AGY's non-numbered arrow menus ("↑/↓ Navigate · enter Confirm").
 */
export function findChoices(lines: string[]): Choices | null {
  const options: Choices['options'] = [];
  let question = '';
  let questionIdx = -1;
  let optionEnd = -1;
  let wrapped: string[] = [];
  let wrappedCount = 0;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 40); i--) {
    const l = lines[i].replace(/^\s*│\s?/, '').replace(/\s?│\s*$/, '');
    const m = OPTION.exec(l);
    if (m) {
      if (optionEnd === -1) optionEnd = i;
      const suffix = wrapped.length ? ' ' + wrapped.join(' ') : '';
      wrapped = [];
      wrappedCount = 0;
      const prefix = m[2] ? `${m[2]} ` : '';
      options.unshift({ n: Number(m[3]), label: (prefix + m[4].trim() + suffix).trim(), selected: !!m[1] });
      continue;
    }
    if (!options.length) continue; // hints below the menu
    if (!l.trim() || SEPARATOR.test(l) || /^\s{3,}\S/.test(l)) continue; // option descriptions, rules
    // Before reaching option 1, short non-indented lines between options are terminal-wrapped
    // continuations of the option above (e.g. AGY's wrapped permission choices).
    if (options[0].n > 1 && wrappedCount < 4) {
      wrapped.unshift(l.trim());
      wrappedCount++;
      continue;
    }
    question = l.trim();
    questionIdx = i;
    break;
  }
  // the last run starting at 1
  const start = options.map((o) => o.n).lastIndexOf(1);
  const run = start === -1 ? [] : options.slice(start);
  const consecutive = run.every((o, i) => o.n === i + 1);
  if (run.length && consecutive && run.some((o) => o.selected)) {
    const below = lines.slice(optionEnd + 1);
    // Codex echoes old menus and user prompts above its live composer. A prompt/input line below
    // the options means this menu is history, not something waiting for a choice now.
    for (const l of below) {
      if (PROMPT_LINE.test(l) && !OPTION.test(l.replace(/^\s*│\s?/, '').replace(/\s?│\s*$/, ''))) return null;
    }
    // AGY's permission prompts show "Requesting permission for:\n  <cmd>" right above "Run this command?".
    // Pull that context into the question so the web card shows what is being approved.
    if (questionIdx > 0) {
      const ctx: string[] = [];
      for (let j = questionIdx - 1; j >= Math.max(0, questionIdx - 6); j--) {
        const raw = lines[j].replace(/^\s*│\s?/, '').replace(/\s?│\s*$/, '').trim();
        if (!raw) continue;
        if (SEPARATOR.test(raw)) break;
        if (/^Requesting permission for:/i.test(raw)) break;
        ctx.unshift(raw);
      }
      if (ctx.length && lines.slice(Math.max(0, questionIdx - 6), questionIdx).some((l) => /Requesting permission for:/i.test(l))) {
        question = `${question}（${ctx.join(' ')}）`;
      }
    }
    const agyNav = below.some((l) => /↑\/↓\s*Navigate/i.test(l) && !/tab Complete/i.test(l));
    const decorated = run.map(decorateOption);
    const multi = decorated.some((o) => o.checked !== undefined) || below.some((l) => /\bspace\b.*(?:toggle|select)/i.test(l));
    return {
      question,
      options: decorated,
      ...(agyNav ? { arrow: true } : {}),
      ...(multi ? { multi: true } : {}),
    };
  }

  // Non-numbered arrow menu (e.g. AGY workspace trust / tool approval): hint at the bottom,
  // options directly above it with one highlighted by ">". Skip slash-command autocomplete menus.
  let hintIdx = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 4); i--) {
    if (ARROW_HINT.test(lines[i])) {
      hintIdx = i;
      break;
    }
  }
  if (hintIdx <= 0) return null;
  if (/tab Complete/i.test(lines[hintIdx])) return null; // slash completion popup, not a confirmation prompt
  const arrowOpts: { label: string; selected: boolean }[] = [];
  let top = hintIdx - 1;
  while (top >= 0 && (!lines[top].trim() || /^\s*↓\s+\d+\s+more/i.test(lines[top]))) top--;
  let q = '';
  for (let i = top; i >= Math.max(0, top - 12); i--) {
    const l = lines[i].replace(/^\s*│\s?/, '').replace(/\s?│\s*$/, '');
    if (!l.trim()) {
      if (arrowOpts.length) {
        for (let j = i - 1; j >= Math.max(0, i - 8); j--) {
          const ql = lines[j].replace(/^\s*│\s?/, '').replace(/\s?│\s*$/, '').trim();
          if (ql && !SEPARATOR.test(ql) && /\?$/.test(ql)) {
            q = ql;
            break;
          }
          if (ql && !q && !SEPARATOR.test(ql)) q = ql;
        }
        break;
      }
      continue;
    }
    if (SEPARATOR.test(l)) break;
    const ms = ARROW_SEL.exec(l);
    if (ms) {
      arrowOpts.unshift({ label: ms[1].trim(), selected: true });
      continue;
    }
    const mi = ARROW_ITEM.exec(l);
    if (mi && arrowOpts.length <= 8) {
      arrowOpts.unshift({ label: mi[1].trim(), selected: false });
      continue;
    }
    if (arrowOpts.length) {
      q = l.trim();
      break;
    }
    break;
  }
  if (arrowOpts.length >= 2 && arrowOpts.some((o) => o.selected)) {
    const decorated = arrowOpts.map((o, idx) => decorateOption({ n: idx + 1, label: o.label, selected: o.selected }));
    const multi = decorated.some((o) => o.checked !== undefined) || /\bspace\b.*(?:toggle|select)/i.test(lines[hintIdx]);
    return {
      question: q,
      options: decorated,
      arrow: true,
      ...(multi ? { multi: true } : {}),
    };
  }
  return null;
}

const SEPARATOR = /^\s*[─━═╌┄\-]{10,}\s*$/;
/**
 * Claude Code writes the conversation's name into the top edge of its input box: "───── name ─". Where that is
 * too narrow the line in front goes first, then the end of the name: " a long na… ─".
 */
const NAMED_EDGE = /^(?:[─━]+ | )\S.* [─━]$/;
const BOX_EDGE = /^\s*[╭╰┌└][─━]+[╮╯┐┘]\s*$/;
const PROMPT_LINE = /^\s*[│|]?\s*[❯›>](\s|$)/;
// Lines where an agent turn's live output begins right after the echoed user prompt without a blank line (e.g. AGY).
const AGENT_LINE = /^\s*(?:[○●✻✶✳✢·✽*⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷└▸]|Working\s*\()/;
const NOISE = [/tmux detected · scroll with/];

// Strict API / provider / transport error patterns printed by AGY, Claude Code, and Codex when a
// turn aborts on a backend failure. Intentionally narrow so normal assistant replies discussing
// errors never false-positive.
const API_ERR_GLYPH =
  /^\s*[✗✕✖✘■⚠!]\s*(?:[A-Z][A-Z_]{3,}\s*\(code\s*\d+\)|(?:API|Model|Provider|Stream|Network|Connection|Request|Server|Gateway)\s+(?:error|failed|disconnected|timeout|timed out|unavailable|overloaded|reset|closed)|Error\s*[:(]|Rate\s*limit|Quota|Overloaded|Service\s+unavailable|HTTP\s*(?:429|5\d\d)\b|Failed\s+to\s+(?:fetch|connect|stream|send|call|generate)|Unable\s+to\s+reach)/i;
const API_ERR_EXPLICIT =
  /^\s*(?:[✗✕✖✘■⚠!•·-]\s*)?(?:API\s+Error|APIError|APIConnectionError|APIStatusError|InternalServerError|RateLimitError|OverloadedError|FetchError)\s*[:(\s]/i;
const API_ERR_PREFIX_NET =
  /^\s*(?:[✗✕✖✘■⚠!]\s*)?(?:Error|Failed|Request failed|Stream disconnected|Connection error|Network error|Rate limit(?:\s+reached|\s+exceeded)?|Service unavailable)\s*[:(\-].*(?:API|403|408|429|500|502|503|504|529|Forbidden|HTML response|overloaded|rate[\s_-]?limit|quota|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|UNAVAILABLE|INTERNAL|timeout|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_|socket hang up|fetch failed|connection reset|stream disconnected|stream closed|unexpected EOF|bad gateway|gateway timeout|service unavailable|network|TLS|SSL|proxy|server error|provider|model)/i;
const API_ERR_STANDALONE =
  /^\s*(?:[✗✕✖✘■⚠!]\s*)?(?:stream disconnected|connection reset by peer|socket hang up|fetch failed|request timed out|rate limit(?:ed| reached| exceeded)|overloaded(?:_error)?|service unavailable|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|HTTP\s*(?:403|408|429|500|502|503|504|529)\b)/i;
// AGY prints "Error ID: <uuid>-<step>" directly under its request-failed banner (often wrapped across 4+ lines in narrow panes).
const API_ERR_ID = /^\s*Error ID:\s*[0-9a-f-]{16,}/i;
// Lines that are clearly tool summaries, markdown prose/code, or Chinese explanation rather than TUI error banners.
const NON_API_ERR_LINE = /^\s*(?:[○●└▸#>`]|```|\d+\.\s|-\s+\S|[\u4e00-\u9fff])/;

/**
 * Detect whether the tail of an idle agent turn ended on a real API / provider / transport error
 * (as opposed to a normal completed reply or a bash tool error). Returns the matched error line
 * (trimmed, max 180 chars) or '' if healthy.
 */
export function detectApiError(turnNonEmpty: string[]): string {
  // Look only at the last 8 non-empty lines of the current turn (narrow panes wrap 1 error + Error ID to 4–6 lines).
  const tail = turnNonEmpty.slice(-8);
  if (!tail.length) return '';
  // Check from the bottom up; if normal assistant prose appeared below an earlier error
  // (e.g. the agent auto-reconnected and finished answering), return '' immediately.
  let wrapAfter = 0;
  let errorIdFallback = '';
  for (let i = tail.length - 1; i >= 0; i--) {
    const clean = tail[i].replace(/^\s*│\s?/, '').replace(/\s?│\s*$/, '').trim();
    if (!clean) continue;
    // Skip short hint footers like "(ctrl+o to expand)" or "Press Enter to retry"
    if (/^\(?(?:ctrl\+|esc |press |tip:|retrying\b)/i.test(clean)) continue;
    if (NON_API_ERR_LINE.test(clean) || /`[^`]*`/.test(clean)) {
      return errorIdFallback;
    }
    if (API_ERR_GLYPH.test(clean) || API_ERR_EXPLICIT.test(clean) || API_ERR_PREFIX_NET.test(clean) || API_ERR_STANDALONE.test(clean)) {
      return clean.slice(0, 180);
    }
    if (API_ERR_ID.test(clean)) {
      // Remember AGY's Error ID footer, but keep scanning upward to prefer the human-readable error header above it.
      if (!errorIdFallback) errorIdFallback = clean.slice(0, 180);
      continue;
    }
    // Allow up to 4 short wrapped continuation lines right below a multiline API error message
    wrapAfter++;
    if (wrapAfter > 4) return errorIdFallback;
  }
  return errorIdFallback;
}

/**
 * Server-side terminal emulator mirroring a pane. Gives us the exact current screen without
 * asking tmux, which feeds both the live preview of the chat view and the web terminal snapshot.
 */
/** Lines above the screen kept for the web terminal to scroll back to. */
export const SCROLLBACK = 1000;

export class Screen {
  private term;
  private serializer;

  constructor(cols: number, rows: number) {
    this.term = new Terminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true });
    this.serializer = new SerializeAddon();
    this.term.loadAddon(this.serializer);
  }

  get cols() {
    return this.term.cols;
  }
  get rows() {
    return this.term.rows;
  }

  /**
   * Start from what tmux currently shows (with the lines above it, written first so they scroll
   * into the scrollback); control mode only reports output from now on.
   */
  seed(cap: PaneCapture) {
    if (cap.cols !== this.cols || cap.rows !== this.rows) this.term.resize(cap.cols, cap.rows);
    const body = cap.text.replace(/\n$/, '').split('\n').join('\r\n');
    this.term.write(`\x1b[H\x1b[2J${body}\x1b[0m\x1b[${cap.cursorY + 1};${cap.cursorX + 1}H`);
  }

  write(data: Uint8Array) {
    this.term.write(data);
  }

  resize(cols: number, rows: number) {
    if (cols !== this.cols || rows !== this.rows) this.term.resize(cols, rows);
  }

  /** ANSI snapshot that a fresh xterm.js can render as-is: the screen and the lines above it. */
  snapshot(): string {
    return this.serializer.serialize({ scrollback: SCROLLBACK });
  }

  /** Writes are async in xterm; resolve once everything written so far is parsed. */
  flush(): Promise<void> {
    return new Promise((resolve) => this.term.write('', resolve));
  }

  lines(): string[] {
    const buf = this.term.buffer.active;
    const out: string[] = [];
    for (let y = 0; y < this.term.rows; y++) {
      out.push(this.textAt(y));
    }
    return out;
  }

  /**
   * What stands in a row of the screen. The top edge of an input box is a plain line here, also when it has a
   * name in it: everything that looks for the box goes by that. Such a row fills the width and has the prompt
   * right below; text that merely ends in a dash hasn't.
   */
  private textAt(y: number): string {
    const buf = this.term.buffer.active;
    const text = buf.getLine(buf.viewportY + y)?.translateToString(true) ?? '';
    if (!NAMED_EDGE.test(text)) return text;
    const below = buf.getLine(buf.viewportY + y + 1)?.translateToString(true) ?? '';
    if (!/^[❯>›](\s|$)/.test(below)) return text;
    // (an emoji may count for less here than it did when the line was made)
    const slack = 2 + (text.match(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu)?.length ?? 0);
    const line = buf.getLine(buf.viewportY + y)!;
    let end = this.cols;
    while (end > 0 && !line.getCell(end - 1)?.getChars().trim()) end--;
    return end >= this.cols - slack ? '─'.repeat(this.cols) : text;
  }

  /** Recent scrollback lines directly above the current viewport (up to `max` lines). */
  private scrollbackLines(max: number): string[] {
    const buf = this.term.buffer.active;
    const from = Math.max(0, buf.viewportY - max);
    const out: string[] = [];
    for (let y = from; y < buf.viewportY; y++) {
      out.push(buf.getLine(y)?.translateToString(true) ?? '');
    }
    return out;
  }

  /**
   * Whether Claude Code's input box holds text the user typed (or that an interrupt put back).
   * Placeholders and history suggestions are drawn dim, so only non-dim text counts.
   */
  hasPromptInput(): boolean {
    const buf = this.term.buffer.active;
    // the input box is just above the footer, which is at the end of the content (not
    // necessarily the bottom of the screen in a short session)
    let last = this.term.rows - 1;
    while (last > 0 && !this.textAt(last).trim()) last--;
    for (let y = last; y >= Math.max(0, last - 25); y--) {
      const line = buf.getLine(buf.viewportY + y);
      const text = line?.translateToString(true) ?? '';
      // Empty AGY box trims down to ">" with no trailing space: match both "> text" and bare ">",
      // so we stop at the live input box and never walk up into echoed earlier user prompts.
      if (!line || !/^[❯>](\s|$)/.test(text)) continue;
      // only the box itself (right under its top edge): queued messages above it start with ❯ too.
      // "Press up to edit queued messages" and AGY's mode placeholder hints in the box are not typed text.
      const above = this.textAt(y - 1);
      if (!SEPARATOR.test(above)) continue;
      if (/Press up to edit queued messages|\(shift\+tab to cycle\)/i.test(text)) return false;
      for (let x = 1; x < line.length; x++) {
        const cell = line.getCell(x);
        const ch = cell?.getChars();
        if (cell && ch && ch.trim()) return !cell.isDim();
      }
      return false;
    }
    return false;
  }

  /**
   * The agent's input box (Claude Code, AGY or Codex): empty, with something typed on any of its lines, or not
   * on screen: a menu covers it, or the agent has quit and a shell would run what is typed.
   */
  promptBox(): 'none' | 'empty' | 'draft' {
    const buf = this.term.buffer.active;
    const at = (y: number) => buf.getLine(buf.viewportY + y);
    const textAt = (y: number) => this.textAt(y);
    let last = this.term.rows - 1;
    while (last > 0 && !textAt(last).trim()) last--;
    for (let y = last; y >= Math.max(1, last - 25); y--) {
      if (!/^[❯>›](\s|$)/.test(textAt(y))) continue;
      let bottom = y + 1;
      if (SEPARATOR.test(textAt(y - 1))) {
        while (bottom <= last && !SEPARATOR.test(textAt(bottom))) bottom++;
        if (bottom > last) return 'none';
      } else if (textAt(y)[0] === '›') {
        // older Codex: no lines around the box, only its status line ("model · folder") below, the last thing on screen
        bottom = last;
        if (bottom <= y || !textAt(last).includes(' · ') || textAt(last - 1).trim() || /^›\s*\d+\. /.test(textAt(y)) || endsInMenuKeys([textAt(last)])) return 'none';
      } else continue;
      if (/Press up to edit queued messages|\(shift\+tab to cycle\)/i.test(textAt(y))) return 'empty';
      for (let yy = y; yy < bottom; yy++) {
        const line = at(yy);
        for (let x = yy === y ? 1 : 0; line && x < line.length; x++) {
          const cell = line.getCell(x);
          if (cell?.getChars().trim() && !cell.isDim()) return 'draft';
        }
      }
      return 'empty';
    }
    return 'none';
  }

  /**
   * Claude Code or AGY's UI is up: its input box (❯ or > under a box line) is on screen, below
   * the line where `launch` was typed if that is still visible (the old UI can linger above it).
   */
  claudeReady(launch = ''): boolean {
    const lines = this.lines();
    let from = 0;
    for (let i = lines.length - 1; launch && i >= 0; i--) {
      if (lines[i].includes(launch)) {
        from = i + 1;
        break;
      }
    }
    return lines.some((l, i) => i >= from && i > 0 && /^[❯>]/.test(l) && SEPARATOR.test(lines[i - 1]));
  }

  /**
   * Claude Code's suggested next message: drawn dim in the empty input box (it sends on Enter).
   * Only when the whole box is dim (nothing typed); the generic 'Try "..."' placeholder isn't one.
   */
  promptSuggestion(): string {
    const buf = this.term.buffer.active;
    let last = this.term.rows - 1;
    while (last > 0 && !this.textAt(last).trim()) last--;
    for (let y = last; y >= Math.max(0, last - 25); y--) {
      const line = buf.getLine(buf.viewportY + y);
      if (!line || !/^[❯>](\s|$)/.test(line.translateToString(true))) continue;
      const above = this.textAt(y - 1);
      if (y > 0 && !SEPARATOR.test(above)) continue;
      // the prompt line and any wrapped continuation, up to the box's bottom edge
      const parts: string[] = [];
      for (let yy = y; yy <= last; yy++) {
        const l = buf.getLine(buf.viewportY + yy);
        if (!l) break;
        const s = l.translateToString(true);
        if (yy > y && (/^\s*[─━]{3,}/.test(s) || !s.trim())) break;
        let text = '';
        for (let x = yy === y ? 1 : 0; x < l.length; x++) {
          const cell = l.getCell(x);
          const ch = cell?.getChars() ?? '';
          if (ch.trim() && !cell!.isDim()) return ''; // something typed
          text += ch || (cell?.getWidth() === 0 ? '' : ' ');
        }
        parts.push(text.trim());
      }
      const s = parts.join(' ').trim();
      return /^(?:Try "|(?:Accept-edits|Plan|Auto) mode:)/i.test(s) ? '' : s;
    }
    return '';
  }

  /** AGY's survey covers its input box. */
  survey(): boolean {
    return this.promptBox() === 'none' && surveyAt(this.lines()) >= 0;
  }

  /** Classify the agent's state and pull out the text it is producing right now. */
  analyze(): { status: AgentStatus; preview: string; mode: string; update: boolean; background: string; choices: Choices | null; suggestion: string; explicitIdle?: boolean; apiError: string; talk: string } {
    const lines = this.lines().filter((l) => !NOISE.some((re) => re.test(l)));
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    // Claude Code's footer shows the live permission mode ("⏵⏵ auto mode on", "⏸ plan mode on", ...)
    const footer = lines.slice(-4).join('\n');
    const mode = MODES.find(([re]) => re.test(footer))?.[1] ?? '';
    // "✔ Update installed · Restart to update" (newer: "· /restart to apply") in the footer: a new
    // version is waiting (shown just above the input box, so look a bit higher than the footer)
    const update = /(Update installed|·)\s*·?\s*\/?Restart to (update|apply)/i.test(lines.slice(-8).join('\n'));
    const survey = this.promptBox() === 'none' ? surveyAt(lines) : -1;
    // it can come up in the middle of a turn, which goes on behind it
    const atWork = survey >= 0 && (FOOTER_BUSY.test(lines[lines.length - 1]) || SPINNER_BUSY.test(lines.slice(Math.max(0, survey - 3), survey).join('\n')));
    const choices = survey >= 0 ? (atWork ? null : SKIP_SURVEY) : findChoices(lines);
    const bottom = lines.filter((l) => l.trim()).slice(-3).join('\n');
    // AGY has "esc to cancel" below its input box while it works: only without a box is it a menu's
    const waiting = choices !== null || PLAIN_CONFIRM.test(bottom) || (endsInMenuKeys(lines) && this.promptBox() === 'none');

    let end = atWork ? survey : lines.length;
    if (!waiting && !atWork) {
      // drop the input box at the bottom: find the prompt line, then cut at the frame above it
      for (let i = lines.length - 1; i >= Math.max(0, lines.length - 30); i--) {
        // further up (a long list of background agents below the box) only the framed box itself counts
        if (i < lines.length - 12 && !SEPARATOR.test(lines[i - 1] ?? '')) continue;
        if (PROMPT_LINE.test(lines[i]) && !OPTION.test(lines[i].replace(/^\s*│\s?/, '').replace(/\s?│\s*$/, ''))) {
          end = i;
          break;
        }
      }
    }
    // start after the last echoed user prompt (and its continuation lines) so only the current turn shows
    let begin = 0;
    if (!waiting) {
      for (let i = end - 1; i >= 0; i--) {
        if (PROMPT_LINE.test(lines[i]) && !OPTION.test(lines[i].replace(/^\s*│\s?/, '').replace(/\s?│\s*$/, ''))) {
          begin = i + 1;
          while (begin < end && lines[begin].trim() && !AGENT_LINE.test(lines[begin]) && !SEPARATOR.test(lines[begin])) begin++;
          break;
        }
      }
    }
    const footerArea = end < lines.length ? lines.slice(end).join('\n') : lines.slice(-5).join('\n');
    const turnNonEmpty = lines.slice(begin, end).filter((l) => l.trim() && !SEPARATOR.test(l) && !BOX_EDGE.test(l));
    const turnTail = turnNonEmpty.slice(-4).join('\n');
    const busy = FOOTER_BUSY.test(footerArea) || SPINNER_BUSY.test(turnTail);
    const status: AgentStatus = waiting ? 'waiting' : busy ? 'busy' : 'idle';
    // AGY's idle footer explicitly displays "? for shortcuts" once the turn finishes: no need to hold busy for 5s.
    // Claude's closing line says the same.
    const explicitIdle = status === 'idle' && (/\?\s*for shortcuts/i.test(footerArea) || TURN_OVER.test(turnNonEmpty[turnNonEmpty.length - 1] ?? ''));
    const kept: string[] = [];
    // Include recent scrollback above the viewport for the preview only (status/choices still use
    // only the live screen) so long builds/logs stay scrollable instead of cutting off at 20 lines.
    const sb = this.scrollbackLines(200).filter((l) => !NOISE.some((re) => re.test(l)));
    const allLines = [...sb, ...lines.slice(0, end)];
    let previewBegin = 0;
    if (!waiting) {
      for (let i = allLines.length - 1; i >= 0; i--) {
        if (PROMPT_LINE.test(allLines[i]) && !OPTION.test(allLines[i].replace(/^\s*│\s?/, '').replace(/\s?│\s*$/, ''))) {
          previewBegin = i + 1;
          while (previewBegin < allLines.length && allLines[previewBegin].trim() && !AGENT_LINE.test(allLines[previewBegin]) && !SEPARATOR.test(allLines[previewBegin])) previewBegin++;
          break;
        }
      }
    }
    for (const raw of allLines.slice(previewBegin)) {
      if (SEPARATOR.test(raw) || BOX_EDGE.test(raw)) {
        if (kept.length && kept[kept.length - 1] !== '') kept.push('');
        continue;
      }
      const clean = raw.replace(/^\s*│\s?/, '').replace(/\s?│\s*$/, '');
      if (!clean.trim() && kept.length && kept[kept.length - 1] === '') continue;
      kept.push(clean.trim() ? clean : '');
    }
    while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
    const tail = kept.slice(-150);
    while (tail.length && !tail[0].trim()) tail.shift();
    // background work Claude Code is keeping alive ("1 shell, 1 monitor"); "← 1 agent" is just a hint
    const background = BACKGROUND.exec(footer)?.[0] ?? '';
    const apiError = status === 'idle' ? detectApiError(turnNonEmpty) : '';
    return { status, preview: steadyPreview(tail.join('\n')), mode, update, background, choices: waiting ? choices : null, suggestion: status === 'idle' ? this.promptSuggestion() : '', explicitIdle, apiError, talk: turnNonEmpty.join('\n') };
  }

  dispose() {
    this.term.dispose();
  }
}

/**
 * The screen without its animation: Claude Code blinks the ● in front of a running tool and turns
 * its spinner glyph several times a second. Passed on as is, the chat redrew (and jumped) each time.
 */
export function steadyPreview(text: string): string {
  return text
    .replace(/^ {2}(?=[A-Z]\w*\()/gm, '● ')
    .replace(/^[·✢✳✶✻✽*] (?=\S[^\n]*…)/gm, '✻ ')
    .replace(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷](\s+)/gm, '⠋$1');
}
