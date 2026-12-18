export interface ElementSnapshot {
  selector: string;
  tag: string;
  text: string;
  rect: { x: number; y: number; w: number; h: number };
  styles: Record<string, string>;
  attrs: Record<string, string>;
  html: string;
  pagePath: string;
}

const KEEP_ATTRS = ['data-testid', 'data-component', 'role', 'aria-label', 'name', 'type', 'placeholder', 'href'];
const KEEP_STYLES = ['display', 'position', 'color', 'background-color', 'font-size', 'font-weight', 'padding', 'margin', 'border-radius', 'gap', 'z-index'];

function cssIdent(s: string): string {
  return s.replace(/([^\w-])/g, '\\$1');
}

/** Build a compact, readable CSS selector path (up to 4 ancestors) for an element. */
export function buildSelector(el: Element): string {
  const parts: string[] = [];
  let cur: Element | null = el;
  for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++) {
    const tag = cur.tagName.toLowerCase();
    if (tag === 'html' || tag === 'body') {
      parts.unshift(tag);
      break;
    }
    const id = cur.getAttribute('id')?.trim();
    if (id && !/^\d/.test(id)) {
      parts.unshift(`#${cssIdent(id)}`);
      break;
    }
    const testId = cur.getAttribute('data-testid')?.trim();
    if (testId) {
      parts.unshift(`${tag}[data-testid="${testId.replace(/"/g, '\\"')}"]`);
      break;
    }
    const classes = (cur.getAttribute('class') || '')
      .trim()
      .split(/\s+/)
      .filter((c) => c && c.length <= 36 && !/^(hover:|focus:|active:)/.test(c))
      .slice(0, 2);
    let seg = tag + (classes.length ? '.' + classes.map(cssIdent).join('.') : '');
    const parent: Element | null = cur.parentElement;
    if (parent) {
      const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
      if (sameTag.length > 1 && !classes.length) {
        seg += `:nth-of-type(${sameTag.indexOf(cur) + 1})`;
      }
    }
    parts.unshift(seg);
    cur = parent;
  }
  return parts.join(' > ') || el.tagName.toLowerCase();
}

/** Strip huge inline data URLs and normalize whitespace in outerHTML snippets. */
export function sanitizeOuterHtml(raw: string, maxLen = 480): string {
  const cleaned = raw
    .replace(/data:[a-z0-9+/.-]+;base64,[a-zA-Z0-9+/=]{40,}/gi, 'data:...base64...')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

/** Strip /p/<hostId>/<port> prefix so the agent sees the app's own route path. */
export function appPathOf(pathname: string, search = '', hash = ''): string {
  const stripped = pathname.replace(/^\/p\/\d+\/\d+(?=\/|$)/, '') || '/';
  return `${stripped}${search}${hash}`;
}

export function describeElement(el: Element, pagePath = '/'): ElementSnapshot {
  const win = el.ownerDocument?.defaultView;
  const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
  const rect = { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
  const styles: Record<string, string> = {};
  if (win && typeof win.getComputedStyle === 'function') {
    const cs = win.getComputedStyle(el);
    for (const prop of KEEP_STYLES) {
      const v = cs.getPropertyValue(prop).trim();
      if (!v) continue;
      if (prop === 'background-color' && (v === 'rgba(0, 0, 0, 0)' || v === 'transparent')) continue;
      if ((prop === 'padding' || prop === 'margin' || prop === 'border-radius') && v === '0px') continue;
      if (prop === 'position' && v === 'static') continue;
      if (prop === 'z-index' && v === 'auto') continue;
      if (prop === 'gap' && v === 'normal') continue;
      styles[prop] = v;
    }
  }
  const attrs: Record<string, string> = {};
  for (const k of KEEP_ATTRS) {
    const v = el.getAttribute(k);
    if (v) attrs[k] = v.slice(0, 120);
  }
  const text = ((el as HTMLElement).innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return {
    selector: buildSelector(el),
    tag: el.tagName.toLowerCase(),
    text,
    rect,
    styles,
    attrs,
    html: sanitizeOuterHtml(el.outerHTML || ''),
    pagePath,
  };
}

/** Format an inspected preview element (+ optional user note) as a ready-to-send prompt block. */
export function formatElementPrompt(snap: ElementSnapshot, note = ''): string {
  const lines: string[] = [`页面元素上下文（\`${snap.pagePath}\`）：`];
  lines.push(`- 选择器：\`${snap.selector}\``);
  if (snap.rect.w || snap.rect.h) lines.push(`- 尺寸位置：${snap.rect.w}×${snap.rect.h} @ (${snap.rect.x}, ${snap.rect.y})`);
  if (snap.text) lines.push(`- 文本：${snap.text}`);
  const attrPairs = Object.entries(snap.attrs).map(([k, v]) => `${k}="${v}"`);
  if (attrPairs.length) lines.push(`- 属性：${attrPairs.join(' ')}`);
  const stylePairs = Object.entries(snap.styles).map(([k, v]) => `${k}: ${v}`);
  if (stylePairs.length) lines.push(`- 样式：\`${stylePairs.join('; ')}\``);
  if (snap.html) lines.push(`- HTML：\n\`\`\`html\n${snap.html}\n\`\`\``);
  if (note.trim()) lines.push(`修改要求：${note.trim()}`);
  return lines.join('\n');
}

/**
 * Attach a hover-highlight & click-to-pick overlay onto a same-origin proxied preview iframe.
 * Returns a cleanup callback that removes all listeners and injected overlay nodes.
 */
export function attachIframePicker(
  iframe: HTMLIFrameElement,
  onPick: (snap: ElementSnapshot) => void,
  onCancel: () => void,
  onError: (msg: string) => void,
): () => void {
  let doc: Document | null = null;
  let win: Window | null = null;
  try {
    doc = iframe.contentDocument;
    win = iframe.contentWindow;
  } catch {
    onError('无法访问预览页面 DOM（可能是跨域页面）');
    return () => {};
  }
  if (!doc || !win || !doc.documentElement) {
    onError('预览页面尚未加载完成，请稍后再试');
    return () => {};
  }

  const box = doc.createElement('div');
  box.setAttribute('data-tw-picker', '1');
  Object.assign(box.style, {
    position: 'fixed',
    pointerEvents: 'none',
    zIndex: '2147483647',
    border: '2px solid #2563eb',
    background: 'rgba(37, 99, 235, 0.12)',
    borderRadius: '3px',
    boxSizing: 'border-box',
    display: 'none',
  });
  const tag = doc.createElement('div');
  tag.setAttribute('data-tw-picker', '1');
  Object.assign(tag.style, {
    position: 'fixed',
    pointerEvents: 'none',
    zIndex: '2147483647',
    background: '#1e293b',
    color: '#fff',
    font: '11px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace',
    padding: '2px 6px',
    borderRadius: '4px',
    whiteSpace: 'nowrap',
    maxWidth: '80vw',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    display: 'none',
  });
  doc.documentElement.appendChild(box);
  doc.documentElement.appendChild(tag);

  const prevCursor = doc.documentElement.style.cursor;
  doc.documentElement.style.cursor = 'crosshair';

  const highlight = (el: Element | null) => {
    if (!el || el.hasAttribute('data-tw-picker') || el === doc!.documentElement) {
      box.style.display = 'none';
      tag.style.display = 'none';
      return;
    }
    const r = el.getBoundingClientRect();
    box.style.display = 'block';
    box.style.left = `${r.left}px`;
    box.style.top = `${r.top}px`;
    box.style.width = `${Math.max(2, r.width)}px`;
    box.style.height = `${Math.max(2, r.height)}px`;
    const cls = (el.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean).slice(0, 2);
    const id = el.getAttribute('id');
    const label = `${el.tagName.toLowerCase()}${id ? `#${id}` : cls.length ? `.${cls.join('.')}` : ''} · ${Math.round(r.width)}×${Math.round(r.height)}`;
    tag.textContent = label;
    tag.style.display = 'block';
    const top = r.top >= 24 ? r.top - 22 : Math.min(win!.innerHeight - 24, r.bottom + 4);
    tag.style.left = `${Math.max(4, Math.min(win!.innerWidth - 160, r.left))}px`;
    tag.style.top = `${Math.max(4, top)}px`;
  };

  const onMove = (e: Event) => {
    const t = e.target as Element | null;
    highlight(t);
  };
  const onClick = (e: Event) => {
    const t = e.target as Element | null;
    if (!t || t.hasAttribute('data-tw-picker')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const loc = win!.location;
    onPick(describeElement(t, appPathOf(loc.pathname, loc.search, loc.hash)));
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    }
  };

  doc.addEventListener('pointermove', onMove, true);
  doc.addEventListener('click', onClick, true);
  doc.addEventListener('keydown', onKey, true);

  return () => {
    try {
      doc!.removeEventListener('pointermove', onMove, true);
      doc!.removeEventListener('click', onClick, true);
      doc!.removeEventListener('keydown', onKey, true);
      doc!.documentElement.style.cursor = prevCursor;
      box.remove();
      tag.remove();
    } catch {}
  };
}
