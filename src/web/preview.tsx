import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api, type SessionInfo } from './api';
import { copyText, store } from './lib';
import { attachIframePicker, formatElementPrompt, type ElementSnapshot } from './preview-picker';
import { Icon } from './ui';

/** "5173", "5173/docs", ":5173/x", "localhost:5173/x?a=1", "http://127.0.0.1:5173/" → port + path */
export function parseTarget(input: string): { port: number; path: string } | null {
  const m = /^\s*(?:https?:\/\/)?(?:(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])?:)?(\d{1,5})(\/[^\s]*)?\s*$/.exec(input);
  if (!m) return null;
  const port = Number(m[1]);
  return port > 0 && port < 65536 ? { port, path: m[2] || '/' } : null;
}

export interface PortInfo {
  port: number;
  addr: string;
  proc?: string;
}

/** Shows a web app running on the session's host (served through tmux-web's /p/ proxy). */
export function PreviewView({ session, onInsert }: { session: SessionInfo; onInsert?: (text: string) => void }) {
  const key = `tw:pv:${session.id}`;
  const [input, setInput] = useState(() => store.get(key) || '');
  const [src, setSrc] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [ports, setPorts] = useState<PortInfo[] | null>(null);
  const [allPorts, setAllPorts] = useState(false);
  const [err, setErr] = useState('');
  // Design Mode: pick any element inside the same-origin proxied iframe to send DOM + CSS to chat
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [picking, setPicking] = useState(false);
  const [frameTick, setFrameTick] = useState(0);
  const [picked, setPicked] = useState<ElementSnapshot | null>(null);
  const [note, setNote] = useState('');
  const [copied, setCopied] = useState(false);

  const loadPorts = useCallback(() => {
    api<PortInfo[]>('GET', `/_tw/api/hosts/${session.hostId}/ports`).then(setPorts, (e) => {
      setPorts([]);
      setErr(e.message);
    });
  }, [session.hostId]);
  const open = (value: string) => {
    const t = parseTarget(value);
    if (!t) return setErr('请输入端口，可以带路径，例如 5173 或 5173/docs');
    setErr('');
    setPicking(false);
    setPicked(null);
    setNote('');
    setInput(value.trim());
    store.set(key, value.trim());
    setSrc(`/p/${session.hostId}/${t.port}${t.path}`);
    setNonce((n) => n + 1);
  };
  useEffect(() => {
    loadPorts();
    const saved = store.get(key);
    if (saved && parseTarget(saved)) open(saved);
  }, [session.id]);

  useEffect(() => {
    if (!picking || !src || !iframeRef.current) return;
    setErr('');
    return attachIframePicker(
      iframeRef.current,
      (snap) => {
        setPicked(snap);
        setNote('');
        setPicking(false);
      },
      () => setPicking(false),
      (msg) => {
        setErr(msg);
        setPicking(false);
      },
    );
  }, [picking, src, nonce, frameTick]);

  const sendPicked = () => {
    if (!picked || !onInsert) return;
    onInsert(formatElementPrompt(picked, note));
    setPicked(null);
    setNote('');
  };

  const copyPicked = async () => {
    if (!picked) return;
    if (await copyText(formatElementPrompt(picked, note))) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    }
  };

  return (
    <div class="preview">
      <form
        class="pv-bar"
        onSubmit={(e) => {
          e.preventDefault();
          open(input);
        }}
      >
        <span class="pv-host dim">{session.host}:</span>
        <input value={input} onInput={(e) => setInput((e.target as HTMLInputElement).value)} placeholder="端口/路径，如 5173/docs" autocapitalize="off" spellcheck={false} inputMode="url" />
        <button class="primary">打开</button>
        {src && (
          <>
            <button
              type="button"
              class={`pv-pick-btn${picking ? ' on' : ''}`}
              title="点选页面元素，把选择器、样式和 HTML 直接发给对话"
              onClick={() => {
                setPicked(null);
                setPicking((v) => !v);
              }}
            >
              <Icon.crosshair />
              <span>{picking ? '点选中…' : '点选元素'}</span>
            </button>
            <button
              type="button"
              title="回到端口列表"
              onClick={() => {
                setPicking(false);
                setPicked(null);
                setSrc(null);
                store.set(key, null);
                loadPorts();
              }}
            >
              端口
            </button>
            <button
              type="button"
              title="刷新"
              onClick={() => {
                setPicking(false);
                setNonce((n) => n + 1);
              }}
            >
              ↻
            </button>
            <a class="btn" href={src} target="_blank" rel="noopener" title="在新窗口打开">
              ↗
            </a>
          </>
        )}
      </form>
      {picking && (
        <div class="pv-pick-banner">
          <span>点一下预览页里的任意组件（按 Esc 退出点选）</span>
          <button type="button" class="ghost small" onClick={() => setPicking(false)}>
            取消
          </button>
        </div>
      )}
      {err && <div class="banner error">{err}</div>}
      {src ? (
        <div class="pv-stage">
          <iframe
            ref={iframeRef}
            key={nonce}
            class="pv-frame"
            src={src}
            title="预览"
            onLoad={() => setFrameTick((x) => x + 1)}
          />
          {picked && (
            <div class="pv-picked">
              <div class="pv-picked-head">
                <code class="pv-picked-sel">{picked.selector}</code>
                <span class="dim small">
                  {picked.rect.w}×{picked.rect.h} · {picked.pagePath}
                </span>
                <button type="button" class="icon-btn" aria-label="关闭" onClick={() => setPicked(null)}>
                  ✕
                </button>
              </div>
              {picked.html && <pre class="pv-picked-html">{picked.html}</pre>}
              <div class="pv-picked-row">
                <input
                  value={note}
                  onInput={(e) => setNote((e.target as HTMLInputElement).value)}
                  placeholder="补充修改要求（可选，如：把间距改大、改成圆角）"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && onInsert) {
                      e.preventDefault();
                      sendPicked();
                    }
                  }}
                />
                {onInsert && (
                  <button type="button" class="primary small-btn" onClick={sendPicked}>
                    发给对话
                  </button>
                )}
                <button type="button" class="ghost small" onClick={() => void copyPicked()}>
                  {copied ? '已复制' : '复制'}
                </button>
                <button
                  type="button"
                  class="ghost small"
                  onClick={() => {
                    setPicked(null);
                    setPicking(true);
                  }}
                >
                  重选
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div class="pv-empty">
          <p class="dim">输入 agent 启动的网页端口（可以带路径），会通过 tmux-web 转发显示在这里，不需要另外开放端口。</p>
          <div class="pv-ports">
            <span class="dim small">{session.host} 上正在监听的端口：</span>
            {ports === null && <span class="dim small">读取中…</span>}
            {ports?.length === 0 && <span class="dim small">没有</span>}
            {/* the process name is only visible for the SSH user's own processes: those are the agent's */}
            {ports?.filter((p) => allPorts || p.proc || !ports.some((x) => x.proc)).map((p) => (
              <button key={p.port} class="chip on" onClick={() => open(String(p.port))}>
                {p.port}
                {p.proc ? ` · ${p.proc}` : ''}
              </button>
            ))}
            {ports?.some((p) => !p.proc) && ports.some((p) => p.proc) && (
              <button class="link" onClick={() => setAllPorts((v) => !v)}>
                {allPorts ? '只看我的' : `全部 (${ports.length})`}
              </button>
            )}
            <button class="link" onClick={loadPorts}>
              刷新
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
