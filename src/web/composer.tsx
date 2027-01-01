// Where a message is written: the keys and commands on offer, files to send along, and what is typed.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api, type SessionInfo, type Status } from './api';
import { markdownForUpload, withoutLeadingImageBang } from './attachment';
import { newClientMsgId, sendQueue } from './send-queue';
import { coarsePointer, quotePath, store } from './lib';
import { FilesView } from './files-view';
import { DOC_INLINE, docText } from './doc-text';
import { DocShortcuts, DocsModal, type Doc } from './docs';
import { pastedFiles } from './paste';
import { onFileDrop } from './upload';
import { UploadChips, useUploads } from './uploads';
import { Icon, Modal } from './ui';
import { applySendPhase } from './chat-pending';

export const QUICK_KEYS: [string, string[], string][] = [
  ['1', ['1'], '选项 1'],
  ['2', ['2'], '选项 2'],
  ['3', ['3'], '选项 3'],
  ['↑', ['Up'], '上'],
  ['↓', ['Down'], '下'],
  ['⏎', ['Enter'], '回车'],
  ['Esc', ['Escape'], 'Esc（中断）'],
  ['Tab', ['Tab'], 'Tab'],
  ['⇧Tab', ['BTab'], 'Shift+Tab（切换模式）'],
  ['^C', ['C-c'], 'Ctrl+C'],
];

/** Ticks things in menus; only there while one is up. */
const SPACE_KEY: (typeof QUICK_KEYS)[number] = ['空格', ['Space'], '空格（勾选、切换）'];
/** Slash commands offered while typing "/". Interactive ones open a menu in the TUI. */
export const SLASH: [string, string, boolean][] = [
  ['/model', '切换模型', true],
  ['/permissions', '权限规则（允许/拒绝哪些工具）', true],
  ['/usage', '套餐用量和额度', true],
  ['/context', '上下文占用明细', true],
  ['/rewind', '撤回：回到之前某条消息（可连代码一起撤销）', true],
  ['/compact', '压缩上下文（可附加说明）', false],
  ['/clear', '清空对话，开始新会话', false],
  ['/status', '版本、账号、模型等状态', true],
  ['/config', '设置', true],
  ['/cost', '本次会话花费', false],
  ['/mcp', 'MCP 服务器', true],
  ['/agents', '子 agent 管理', true],
  ['/resume', '切换到其他历史会话', true],
  ['/memory', '编辑 CLAUDE.md 记忆', true],
  ['/hooks', 'Hooks 配置', true],
  ['/init', '为项目生成 CLAUDE.md', false],
  ['/review', '代码审查', false],
  ['/rename', '重命名会话', false],
  ['/export', '导出对话', true],
  ['/doctor', '检查安装和配置', true],
  ['/login', '登录 / 切换账号', true],
  ['/help', '所有命令', true],
];

/** Slash commands offered while typing "/" in AGY. Interactive ones open a menu in the TUI. */
export const AGY_SLASH: [string, string, boolean][] = [
  ['/model', '切换模型和推理强度', true],
  ['/usage', '账号额度与用量', true],
  ['/compact', '压缩上下文（释放空间）', false],
  ['/clear', '清空对话，开始新会话', false],
  ['/conversations', '切换或管理历史对话', true],
  ['/plan', '进入计划模式', false],
  ['/btw', '旁路提问（不打断当前任务）', false],
  ['/artifact', '查看和审阅文档产物', true],
  ['/agents', '查看可用子 agent', true],
  ['/mcp', 'MCP 服务器管理', true],
  ['/add-dir', '添加目录到工作区', false],
  ['/changelog', '查看版本更新日志', true],
  ['/help', '命令与快捷键帮助', true],
];

const CODEX_SLASH: [string, string, boolean][] = [
  ['/model', '切换模型与推理强度', true],
  ['/permissions', '查看或切换权限/沙箱模式', true],
  ['/status', '查看会话状态与配置', true],
  ['/compact', '压缩上下文，释放空间', false],
  ['/new', '开始一个新的 Codex 对话', false],
  ['/diff', '查看当前工作区变更', true],
  ['/review', '审查当前代码改动', false],
  ['/mcp', 'MCP 服务器管理', true],
];

const slashList = (agent?: SessionInfo['agent']) => (agent === 'agy' ? AGY_SLASH : agent === 'codex' ? CODEX_SLASH : SLASH);

/** A slash command without arguments that opens a menu in the TUI: best handled in the terminal. */
export function isInteractive(text: string, agent?: SessionInfo['agent']): boolean {
  const m = /^\s*(\/[\w-]+)\s*$/.exec(text);
  return !!m && slashList(agent).some(([c, , interactive]) => c === m[1] && interactive);
}

export function Composer(props: {
  sessionId: number;
  status: Status;
  /** offer Claude Code slash commands */
  slash?: boolean;
  agent?: SessionInfo['agent'];
  onInteractive?: () => void;
  onQueuePending: (text: string, now: boolean) => { key: number; clientMsgId: string } | null;
  /** the choices the agent waits for are above as buttons */
  choosing?: boolean;
  /** Claude Code's suggested next message: shown in the empty box, sent as is with 发送 / Enter */
  suggestion?: string;
}) {
  const { sessionId, status, onQueuePending } = props;
  const draftKey = `tw:draft:${sessionId}`;
  const [text, setText] = useState(() => store.get(draftKey) || '');
  const [err, setErr] = useState('');
  const ta = useRef<HTMLTextAreaElement>(null);
  const coarse = coarsePointer;
  // phones: the quick keys stay folded until needed (or the agent waits for something that isn't shown as buttons)
  const [showKeys, setShowKeys] = useState(!coarse);
  const inMenu = status === 'waiting' && !props.choosing;
  const keysOpen = showKeys || inMenu;

  useEffect(() => setText(store.get(draftKey) || ''), [draftKey]);
  // a suggestion in the empty box is sized like text, so it isn't cut off
  const hintText = !text ? props.suggestion || '' : '';
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    if (hintText) el.value = hintText;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, hintText ? 120 : 220) + 'px';
    if (hintText) el.value = '';
  }, [text, hintText]);

  const update = (v: string) => {
    setText(v);
    store.set(draftKey, v || null);
  };

  // Files go into the message as paths, where the cursor was: picked on the host, or uploaded
  // from this device first (the picker / file dialog takes the focus, so the cursor is kept).
  const caret = useRef<{ start: number; end: number; text: string } | null>(null);
  const keepCaret = () => {
    const el = ta.current;
    caret.current = el ? { start: el.selectionStart, end: el.selectionEnd, text: el.value } : null;
  };
  const insertPaths = (paths: string[]) => insertText(paths.map(quotePath).join(' '));
  const insertText = (what: string) => {
    const el = ta.current;
    // the conversation was left meanwhile: into its draft
    const cur = el?.value ?? store.get(draftKey) ?? '';
    const c = caret.current;
    // the kept cursor if nothing changed since; else where the cursor is now, or the end
    const [start, end] = c && c.text === cur ? [c.start, c.end] : el && document.activeElement === el ? [el.selectionStart, el.selectionEnd] : [cur.length, cur.length];
    const before = cur.slice(0, start);
    const after = cur.slice(end);
    const piece = (before && !/\s$/.test(before) ? ' ' : '') + what + (/\n$/.test(what) ? '' : !after || !/^\s/.test(after) ? ' ' : '');
    const next = before + piece + after;
    const pos = before.length + piece.length;
    update(next);
    caret.current = { start: pos, end: pos, text: next }; // the next one goes after this one
    requestAnimationFrame(() => {
      const t = ta.current;
      if (!t) return;
      t.focus();
      t.setSelectionRange(pos, pos);
    });
  };
  const up = useUploads<{ path?: string; rel?: string; name?: string }>(`/_tw/api/sessions/${sessionId}/upload`, (d, name) =>
    insertPaths([markdownForUpload(d.name || name, (d.rel || d.path)!)]),
  );
  const upload = up.add;
  const fileInput = useRef<HTMLInputElement>(null);
  const [attachMenu, setAttachMenu] = useState(false);
  const [picker, setPicker] = useState(false);
  const [docs, setDocs] = useState(false);
  // from the library: into the box, or as a file if it would fill it
  const insertDoc = (d: Doc) => {
    setAttachMenu(false);
    setDocs(false);
    if (d.content.length > DOC_INLINE) upload([new File([d.content], `${d.title}.md`, { type: 'text/markdown' })]);
    else insertText(docText(d));
  };
  const uploadRef = useRef(upload);
  uploadRef.current = upload;

  // files dragged from this computer onto the conversation: uploaded, their paths go into the box
  const root = useRef<HTMLDivElement>(null);
  const canUpload = props.agent !== 'bash';
  useEffect(() => {
    const pane = root.current?.closest('.chat') as HTMLElement | null;
    if (!pane || !canUpload) return;
    return onFileDrop(pane, (list, folders) => {
      keepCaret();
      uploadRef.current(list, folders);
    });
  }, [sessionId, canUpload]);
  const uploading = up.busy;
  const hint = !text.trim() && !uploading ? props.suggestion || '' : '';
  // screenshots pasted into the box are uploaded too
  const onPaste = (e: ClipboardEvent) => {
    const pasted = pastedFiles(e.clipboardData);
    if (!pasted.length) return;
    e.preventDefault();
    keepCaret();
    upload(pasted);
  };

  // optimistic: clear the box and enqueue into the per-session strict FIFO sendQueue so rapid
  // sends or flaky networks never reorder or concatenate messages.
  // now: Claude Code's "send now" (Ctrl+X Ctrl+S) / AGY's Alt+M, into the conversation right away
  // given: sent instead of what is in the box, which stays
  const send = (now = false, given?: string) => {
    const raw = given ?? (text.trim() ? text : hint);
    // Codex and Claude switch to shell mode when a message starts with "!" (old image drafts)
    const msg = props.agent === 'bash' ? raw : withoutLeadingImageBang(raw);
    if (!msg.trim() || (uploading && given === undefined)) return;
    setErr('');
    if (given === undefined) update('');
    // slash commands don't show up as chat messages: no placeholder bubble for them
    // /commands and !shell lines never show up as a message of yours in the log
    // (a path like /mnt/data/... is a message, not a command)
    const isCommand = /^\s*(!|\/[\w:-]+(\s|$))/.test(msg);
    const pendingMeta = isCommand ? null : onQueuePending(msg, now);
    const key = pendingMeta?.key ?? Date.now() + Math.random();
    const clientMsgId = pendingMeta?.clientMsgId ?? newClientMsgId();
    const slashInteractive = !!(props.slash && isInteractive(msg, props.agent));
    sendQueue.enqueue({
      sessionId,
      key,
      clientMsgId,
      text: msg,
      now,
      onPhase: (phase, error, unsure) => {
        if (pendingMeta) {
          applySendPhase(sessionId, key, phase, error, unsure);
        } else if (phase === 'failed') {
          setErr(error || '发送失败');
          if (given !== undefined) return;
          setText((cur) => {
            const restored = cur ? cur : msg;
            store.set(draftKey, restored || null);
            return restored;
          });
        }
        if (phase === 'sent' && slashInteractive) props.onInteractive?.();
      },
    });
  };

  const key = (keys: string[]) => api('POST', `/_tw/api/sessions/${sessionId}/keys`, { keys }).catch((e) => setErr(e.message));
  // interrupt what the agent is doing: Esc for Claude Code / Codex, Ctrl+C in a shell
  // only while working: while it waits for a choice, Esc would cancel the question instead
  const running = status === 'busy';
  const stop = () => key(props.agent === 'bash' ? ['C-c'] : ['Escape']);
  // the suggestion into the box, cursor at the end, to edit it (phones have no Tab key)
  const takeHint = () => {
    update(hint);
    requestAnimationFrame(() => {
      const el = ta.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(hint.length, hint.length);
    });
  };

  // when the first key of Ctrl+X Ctrl+S came; Ctrl+X with text selected is still cut
  const chord = useRef(0);
  const canSendNow = props.agent === 'claude' || props.agent === 'agy';
  const onKeyDown = (e: KeyboardEvent) => {
    if (canSendNow && e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing) {
      const k = e.key.toLowerCase();
      const el = e.target as HTMLTextAreaElement;
      if (props.agent === 'claude' && k === 'x' && el.selectionStart === el.selectionEnd) {
        e.preventDefault();
        chord.current = Date.now();
        return;
      }
      if ((props.agent === 'claude' && k === 's' && Date.now() - chord.current < 2000) || e.key === 'Enter') {
        e.preventDefault();
        chord.current = 0;
        send(true);
        return;
      }
    }
    if (props.agent === 'agy' && e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'm' && running && !e.isComposing) {
      e.preventDefault();
      if (text.trim()) send(true);
      else key(['M-m']);
      return;
    }
    chord.current = 0;
    if (e.key === 'Escape' && running && !e.isComposing) {
      e.preventDefault();
      stop();
      return;
    }
    // Tab (or → at the start) takes the suggestion into the box to edit it
    if (hint && (e.key === 'Tab' || e.key === 'ArrowRight') && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      takeHint();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && !coarse) {
      e.preventDefault();
      send();
    }
  };

  // "/mo" → suggestions; only while the box holds a single command word
  const slashMatch = props.slash ? /^\/([\w-]*)$/.exec(text) : null;
  const suggestions = slashMatch ? slashList(props.agent).filter(([c]) => c.startsWith('/' + slashMatch[1])).slice(0, 8) : [];

  return (
    <div class="composer" ref={root}>
      {suggestions.length > 0 && (
        <div class="slash-list">
          {suggestions.map(([cmd, desc, interactive]) => (
            <button
              key={cmd}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                update(cmd + (interactive ? '' : ' '));
                ta.current?.focus();
              }}
            >
              <b>{cmd}</b>
              <span class="dim">{desc}</span>
              {interactive && <span class="tag">菜单</span>}
            </button>
          ))}
        </div>
      )}
      {keysOpen && (
        <div class="keys">
          {(inMenu ? QUICK_KEYS.flatMap((k) => (k[0] === '⏎' ? [k, SPACE_KEY] : [k])) : QUICK_KEYS).map(([label, keys, title]) => (
            <button key={label} title={title} class={status === 'waiting' && /^\d$/.test(label) ? 'hot' : ''} onMouseDown={(e) => e.preventDefault()} onClick={() => (hint && (label === 'Tab' || label === '⏎') ? takeHint() : key(keys))}>
              {label}
            </button>
          ))}
        </div>
      )}
      {err && <div class="error small">{err}</div>}
      <UploadChips up={up} />
      <div class="input-row">
        {coarse && (
          <button class={`icon-btn ${keysOpen ? 'on' : ''}`} aria-label="快捷键" onMouseDown={(e) => e.preventDefault()} onClick={() => setShowKeys((v) => !v)}>
            <Icon.keys />
          </button>
        )}
        {props.agent !== 'bash' && (
          <>
            <button
              class="icon-btn attach"
              aria-label="添加资料或文件"
              title="资料库里的常用信息、服务器上的文件，或从本机上传（也可以直接粘贴截图）"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                keepCaret();
                setAttachMenu(true);
              }}
            >
              <Icon.clip />
            </button>
            {attachMenu && (
              <Modal title="添加到消息" onClose={() => setAttachMenu(false)}>
                <div class="sheet-list">
                  <DocShortcuts onPick={insertDoc} onAll={() => (setAttachMenu(false), setDocs(true))} />
                  <button onClick={() => (setAttachMenu(false), setPicker(true))}>
                    服务器上的文件<span class="check dim">选文件或文件夹</span>
                  </button>
                  <button onClick={() => (setAttachMenu(false), fileInput.current?.click())}>
                    从本机上传<span class="check dim">图片、文档等</span>
                  </button>
                </div>
                <p class="dim small">选中的内容会插入输入框的光标处，文件插入的是路径。本机文件也可以直接拖到对话里。</p>
              </Modal>
            )}
            {docs && (
              <DocsModal
                draft={text}
                onClose={() => setDocs(false)}
                onInsert={insertDoc}
                onSend={(d) => {
                  setDocs(false);
                  send(false, docText(d).trimEnd());
                }}
              />
            )}
            {picker && (
              <Modal title="选择文件" class="picker" onClose={() => setPicker(false)}>
                <FilesView
                  target={{
                    api: `/_tw/api/sessions/${sessionId}`,
                    key: `pick${sessionId}`,
                    global: false,
                    onPick: (p) => {
                      setPicker(false);
                      insertPaths([p]);
                    },
                  }}
                />
              </Modal>
            )}
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const el = e.target as HTMLInputElement;
                if (el.files?.length) upload(el.files);
                el.value = '';
              }}
            />
          </>
        )}
        <div class="ta-wrap">
          <textarea
            ref={ta}
            rows={1}
            onPaste={onPaste}
            value={text}
            class={hint ? 'has-hint' : ''}
            placeholder={
              hint
                ? coarse
                  ? hint
                  : `${hint}　（Enter 发送，Tab 补全）`
                : coarse
                  ? '输入消息'
                  : running && props.agent === 'claude'
                    ? '输入消息，Enter 发送（排队），Ctrl+X Ctrl+S 立即插入对话'
                    : running && props.agent === 'agy'
                      ? '输入消息，Enter 发送（排队），Ctrl+Enter / Alt+M 立即插入对话'
                      : '输入消息，Enter 发送，Shift+Enter 换行'
            }
            onInput={(e) => update((e.target as HTMLTextAreaElement).value)}
            onKeyDown={onKeyDown}
          />
          {hint && (
            <button class="take-hint" aria-label="补全" title="把建议填进输入框修改（Tab）" onMouseDown={(e) => e.preventDefault()} onClick={takeHint}>
              补全
            </button>
          )}
        </div>
        {running && (
          <button class={`stop ${coarse ? 'round' : ''}`} aria-label="停止" title="停止当前输出（Esc）" onMouseDown={(e) => e.preventDefault()} onClick={stop}>
            <span class="stop-square" />
            {!coarse && '停止'}
          </button>
        )}
        {running && canSendNow && (
          <button
            class={`now ${coarse ? 'round' : ''}`}
            aria-label="立即插入"
            title={props.agent === 'agy' ? '立即插入对话，不等这一轮做完（Ctrl+Enter / Alt+M）' : '立即插入对话，不等这一轮做完（Ctrl+X Ctrl+S）'}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => send(true)}
            disabled={uploading || !text.trim()}
          >
            {coarse ? <Icon.zap /> : '立即插入'}
          </button>
        )}
        <button class={`primary send ${coarse ? 'round' : ''}`} aria-label="发送" onMouseDown={(e) => e.preventDefault()} onClick={() => send()} disabled={uploading || (!text.trim() && !hint)}>
          {coarse ? <Icon.send /> : '发送'}
        </button>
      </div>
    </div>
  );
}
