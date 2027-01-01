// What is said, as it is shown: a message, its pictures, the tools between two of them.
import { useEffect, useRef, useState } from 'preact/hooks';
import { api, type ChatItem } from './api';
import { downloadUrl, mediaKind, renderMarkdown, shown, splitImages } from './markdown';
import { parseAttachments } from './attachment';
import { ChatAttachments } from './attachments';
import { hydrateMermaid } from './mermaid-lazy';
import { CopyBtn } from './ui';

/** Thumbnails for images referenced from a plain-text item; tap opens the full image. */
function Images({ list }: { list: { url: string; alt: string }[] }) {
  if (!list.length) return null;
  return (
    <div class="msg-images">
      {list.map((im) => {
        const media = mediaKind(im.url);
        if (media)
          // tapping the player is for the player, not the message under it
          return (
            <span key={im.url} class={`md-media ${media}`} onClick={(e) => e.stopPropagation()}>
              {media === 'audio' ? <audio controls preload="metadata" src={im.url} title={im.alt} /> : <video controls preload="metadata" src={im.url} title={im.alt} />}
              <span class="md-media-alt">
                {im.alt && <span>{im.alt}</span>}
                <a class="md-media-dl" href={downloadUrl(im.url)} download>
                  下载
                </a>
              </span>
            </span>
          );
        return (
          <a key={im.url} class="md-img" href={im.url} target="_blank" rel="noopener noreferrer" title="点开查看">
            <img src={shown(im.url)} alt={im.alt} loading="lazy" decoding="async" />
          </a>
        );
      })}
    </div>
  );
}
const imageCtx = (sid: number, it: ChatItem) => ({ api: `/_tw/api/sessions/${sid}`, off: it.id.split(':')[0] });

/** A plain-text chat item: Markdown images first, then the file paths the composer inserted. */
export function ChatContent({ sid, text, id = '', md = false }: { sid: number; text: string; id?: string; md?: boolean }) {
  const off = id.split(':')[0];
  const media = splitImages(text, { api: `/_tw/api/sessions/${sid}`, off });
  const body = parseAttachments(media.text);
  return (
    <>
      {md ? <Markdown sid={sid} id={id} text={body.text} /> : body.text}
      <Images list={media.images} />
      <ChatAttachments sid={sid} list={body.attachments} />
    </>
  );
}

export function ToolGroup({ sid, items, onExpand }: { sid: number; items: ChatItem[]; onExpand: (it: ChatItem) => void }) {
  const last = items[items.length - 1];
  const calls = items.filter((i) => i.tool !== 'result' && i.tool !== 'error').length;
  const line = last.text.split('\n')[0] || '';
  // a dump of encoded data says nothing in one line
  const firstLine = /[A-Za-z0-9+/=]{60}/.test(line) && !/\s/.test(line.trim()) ? '（编码数据）' : line.slice(0, 90);
  return (
    <details class="tools">
      <summary>
        <span class="tool-badge">⚙ {calls || items.length}</span>
        <span class="tool-last">
          {last.tool && last.tool !== 'result' ? <b>{last.tool} </b> : null}
          {firstLine}
        </span>
        <Time at={last.at} />
      </summary>
      {items.map((it) => {
        const { text, images } = splitImages(it.text, imageCtx(sid, it));
        return (
          <div key={it.id} class={`tool-line ${it.tool === 'error' ? 'err' : ''}`}>
            {it.tool && it.tool !== 'result' && it.tool !== 'error' ? <b>{it.tool}</b> : <span class="dim">↳</span>}
            {text && <pre>{text}</pre>}
            {text && <CopyBtn class="tool-copy" text={it.truncated ? () => fullText(sid, it) : text} flash={(b) => b.parentElement?.querySelector('pre')} />}
            <Images list={images} />
            {it.truncated && (
              <button class="link" onClick={() => onExpand(it)}>
                展开全部
              </button>
            )}
          </div>
        );
      })}
    </details>
  );
}

/** The whole text of an item that came cut off. */
async function fullText(sid: number, it: ChatItem): Promise<string> {
  const full = await api<ChatItem[]>('GET', `/_tw/api/sessions/${sid}/message?off=${it.id.split(':')[0]}`);
  return full.find((f) => f.id === it.id)?.text ?? it.text;
}

export const mdCache = new Map<string, string>();
export function Markdown({ sid, id, text }: { sid: number; id: string; text: string }) {
  const key = `${sid}:${id}:${text.length}`;
  let html = mdCache.get(key);
  if (html === undefined) {
    html = renderMarkdown(text, { api: `/_tw/api/sessions/${sid}`, off: id.split(':')[0] });
    if (mdCache.size > 500) mdCache.clear();
    mdCache.set(key, html);
  }
  const ref = useRef<HTMLDivElement>(null);
  const diagrams = html.includes('class="mermaid-block"');
  useEffect(() => {
    if (diagrams && ref.current) hydrateMermaid(ref.current);
  }, [html]);
  return <div ref={ref} class="md" dangerouslySetInnerHTML={{ __html: html }} />;
}

/** When a message was written: just the time today, with the date before that; hover for the full one. */
export function Time({ at }: { at?: number }) {
  if (!at) return null;
  const d = new Date(at);
  const now = new Date();
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  const label = d.toDateString() === now.toDateString() ? hm : d.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}/${md} ${hm}`;
  return (
    <span class="msg-time" title={d.toLocaleString()}>
      {label}
    </span>
  );
}

export function Message({ sid, it, hit, onExpand, onRewind }: { sid: number; it: ChatItem; hit?: boolean; onExpand: (it: ChatItem) => void; onRewind?: () => void }) {
  const [actions, setActions] = useState(false);
  const [md, setMd] = useState(true);
  const more = it.truncated && (
    <button class="link" onClick={() => onExpand(it)}>
      展开全文
    </button>
  );
  if (it.role === 'user') {
    return (
      // tap (phones) or hover (desktop) shows what can be done with your own message
      <div class={`msg user ${it.from ? 'from-agent ' : ''}${actions ? 'show-actions' : ''}${hit ? ' hit' : ''}`} data-id={it.id} onClick={() => setActions((v) => !v)}>
        <div class="bubble">
          {it.from && <div class="from-name">来自 {it.from.name}</div>}
          <ChatContent sid={sid} text={it.text} id={it.id} md={md} />
          {more}
          <Time at={it.at} />
        </div>
        <div class="msg-actions">
          <CopyBtn class="link" label="复制" text={it.truncated ? () => fullText(sid, it) : it.text} flash={(b) => b.closest('.msg')?.querySelector('.bubble')} />
          <button
            class="link md-toggle"
            onClick={(e) => {
              e.stopPropagation();
              setMd((v) => !v);
            }}
          >
            {md ? '显示原文' : '按 Markdown 显示'}
          </button>
          {onRewind && (
            <button
              class="link"
              onClick={(e) => {
                e.stopPropagation();
                setActions(false);
                onRewind();
              }}
            >
              撤回到这之前…
            </button>
          )}
        </div>
      </div>
    );
  }
  if (it.role === 'meta') return <div class="msg meta">{it.text}</div>;
  return (
    <div class={`msg assistant${hit ? ' hit' : ''}`} data-id={it.id}>
      <Markdown sid={sid} id={it.id} text={it.text} />
      {more}
      <div class="msg-tools">
        <Time at={it.at} />
        <CopyBtn text={it.truncated ? () => fullText(sid, it) : it.text} title="复制这条回复（Markdown 原文）" flash={(b) => b.closest('.msg')?.querySelector('.md')} />
      </div>
    </div>
  );
}

export type Block = { kind: 'msg'; it: ChatItem } | { kind: 'tools'; items: ChatItem[] };
export function groupItems(items: ChatItem[]): Block[] {
  const out: Block[] = [];
  for (const it of items) {
    const prev = out[out.length - 1];
    if (it.role === 'tool') {
      if (prev?.kind === 'tools') prev.items.push(it);
      else out.push({ kind: 'tools', items: [it] });
    } else out.push({ kind: 'msg', it });
  }
  return out;
}
