import { useCallback, useEffect, useState } from 'preact/hooks';
import { api, type Notice, type SessionInfo, type Status } from './api';
import { AGENT_LABEL, ago, fullName } from './lib';
import { Modal } from './ui';

export interface FeedChoice {
  n: number;
  label: string;
  selected?: boolean;
  checked?: boolean;
  custom?: boolean;
}

export interface FeedChoices {
  question: string;
  options: FeedChoice[];
  arrow?: boolean;
  multi?: boolean;
}

export interface FeedActive {
  id: number;
  name: string;
  member?: { title: string; project: string };
  agent: SessionInfo['agent'];
  status: Status;
  host: string;
  cwd: string;
  access: 'view' | 'control';
  activityAt: number;
  error?: string;
  preview: string;
  choices: FeedChoices | null;
}

interface FeedData {
  active: FeedActive[];
  notices: Notice[];
}

type Filter = 'all' | 'report' | 'done' | 'waiting' | 'auto' | 'error';

const KIND_LABEL: Record<Notice['kind'], string> = {
  report: '项目汇报',
  done: '已完成',
  waiting: '待确认',
  offline: '离线',
  ended: '已结束',
  auto: '自动重试',
};

/**
 * Global Agents Feed (inspired by Orca's Agents feed):
 * - Pins sessions currently waiting for input (with inline quick-reply choices) and busy sessions.
 * - Lists recent completion / blocking / offline events chronologically with reply previews.
 */
export function FeedModal({
  refreshKey,
  onPick,
  onPickProject,
  onSeen,
  onClose,
}: {
  refreshKey: number;
  onPick: (sessionId: number, loc?: { messageId?: string; offset?: number }) => void;
  onPickProject?: (projectId: number) => void;
  onSeen: (latestId: number) => void;
  onClose: () => void;
}) {
  const [data, setData] = useState<FeedData | null>(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const [acting, setActing] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setErr('');
    try {
      const res = await api<FeedData>('GET', '/_tw/api/feed');
      setData(res);
      const maxId = res.notices.reduce((m, n) => (n.id > m ? n.id : m), 0);
      if (maxId) onSeen(maxId);
    } catch (e: any) {
      setErr(e.message || '加载失败');
    } finally {
      setLoading(false);
    }
  }, [onSeen]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const pickChoice = async (item: FeedActive, opt: FeedChoice) => {
    const ch = item.choices;
    if (!ch || item.access !== 'control') return;
    if (opt.custom || ch.multi) {
      onPick(item.id);
      return;
    }
    setActing(item.id);
    try {
      const keys = ch.arrow
        ? (() => {
            const cur = ch.options.find((x) => x.selected)?.n ?? 1;
            const diff = opt.n - cur;
            const moves = Array.from({ length: Math.min(18, Math.abs(diff)) }, () => (diff > 0 ? 'Down' : 'Up'));
            return [...moves, 'Enter'];
          })()
        : [String(opt.n)];
      await api('POST', `/_tw/api/sessions/${item.id}/keys`, { keys });
      setTimeout(() => void load(), 600);
    } catch (e: any) {
      setErr(e.message || '发送按键失败');
    } finally {
      setActing(null);
    }
  };

  const waiting = (data?.active || []).filter((a) => a.status === 'waiting');
  const busy = (data?.active || []).filter((a) => a.status === 'busy');
  const offline = (data?.active || []).filter((a) => a.status === 'offline');
  const notices = [...(data?.notices || [])].reverse().filter((n) => {
    if (filter === 'all') return true;
    if (filter === 'report') return n.kind === 'report';
    if (filter === 'done') return n.kind === 'done';
    if (filter === 'waiting') return n.kind === 'waiting';
    if (filter === 'auto') return n.kind === 'auto';
    return n.kind === 'offline' || n.kind === 'ended';
  });

  return (
    <Modal title="全局动态" class="feed-modal" onClose={onClose}>
      <div class="feed-bar">
        <div class="tabs feed-tabs">
          {(
            [
              ['all', '全部'],
              ['report', '项目汇报'],
              ['done', '已完成'],
              ['waiting', '待确认'],
              ['auto', '自动重试'],
              ['error', '异常'],
            ] as [Filter, string][]
          ).map(([k, label]) => (
            <button key={k} class={filter === k ? 'on' : ''} onClick={() => setFilter(k)}>
              {label}
            </button>
          ))}
        </div>
        <button class="ghost small" disabled={loading} onClick={() => void load()}>
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>
      {err && <p class="error small">{err}</p>}
      {!data && !err && <p class="dim small pad">加载中…</p>}
      {data && (
        <div class="feed-body">
          {waiting.length > 0 && (filter === 'all' || filter === 'waiting') && (
            <div class="feed-sec">
              <div class="feed-sec-title">
                <span class="dot waiting" /> 需要你确认（{waiting.length}）
              </div>
              {waiting.map((w) => (
                <div key={w.id} class="feed-card waiting">
                  <div class="feed-card-head">
                    <button type="button" class="feed-title-btn" onClick={() => onPick(w.id)}>
                      <b>{fullName(w)}</b>
                      <span class={`tag ${w.agent}`}>{AGENT_LABEL[w.agent]}</span>
                    </button>
                    <span class="dim small">{w.host}</span>
                  </div>
                  {w.choices?.question && <div class="feed-q">{w.choices.question}</div>}
                  {w.choices && w.choices.options.length > 0 ? (
                    <div class="feed-choices">
                      {w.choices.options.slice(0, 6).map((o) => (
                        <button
                          key={o.n}
                          type="button"
                          class={`small-btn${o.selected ? ' primary' : ''}`}
                          disabled={w.access !== 'control' || acting === w.id}
                          onClick={() => void pickChoice(w, o)}
                          title={o.custom || w.choices?.multi ? '打开会话继续操作' : '直接发送此选项'}
                        >
                          <b>{o.n}.</b> {o.label}
                        </button>
                      ))}
                    </div>
                  ) : (
                    w.preview && <pre class="feed-preview">{w.preview}</pre>
                  )}
                  <div class="feed-foot">
                    <button type="button" class="link" onClick={() => onPick(w.id)}>
                      打开会话 →
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {busy.length > 0 && filter === 'all' && (
            <div class="feed-sec">
              <div class="feed-sec-title">
                <span class="dot busy" /> 正在运行（{busy.length}）
              </div>
              {busy.map((b) => (
                <button key={b.id} type="button" class="feed-card busy clickable" onClick={() => onPick(b.id)}>
                  <div class="feed-card-head">
                    <span class="feed-title-text">
                      <b>{fullName(b)}</b>
                      <span class={`tag ${b.agent}`}>{AGENT_LABEL[b.agent]}</span>
                    </span>
                    <span class="dim small">{ago(b.activityAt)}</span>
                  </div>
                  {b.preview && <pre class="feed-preview">{b.preview.split('\n').slice(-3).join('\n')}</pre>}
                </button>
              ))}
            </div>
          )}

          {offline.length > 0 && (filter === 'all' || filter === 'error') && (
            <div class="feed-sec">
              <div class="feed-sec-title">
                <span class="dot offline" /> 主机离线（{offline.length}）
              </div>
              {offline.map((o) => (
                <button key={o.id} type="button" class="feed-card err clickable" onClick={() => onPick(o.id)}>
                  <div class="feed-card-head">
                    <span class="feed-title-text">
                      <b>{fullName(o)}</b>
                      <span class="dim small">{o.host}</span>
                    </span>
                    <span class="tag">离线</span>
                  </div>
                  {o.error && <div class="feed-text dim">{o.error}</div>}
                </button>
              ))}
            </div>
          )}

          <div class="feed-sec">
            <div class="feed-sec-title">最近记录</div>
            {!notices.length ? (
              <p class="dim small pad">暂时没有新的动态记录。当会话完成回复或等待确认时会出现在这里。</p>
            ) : (
              notices.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  class={`feed-card notice clickable kind-${n.kind}`}
                  onClick={() => {
                    if (n.projectId && onPickProject) {
                      onClose();
                      onPickProject(n.projectId);
                    } else {
                      onPick(
                        n.sessionId,
                        n.messageId || n.offset !== undefined ? { messageId: n.messageId, offset: n.offset } : undefined,
                      );
                    }
                  }}
                >
                  <div class="feed-card-head">
                    <span class="feed-title-text">
                      <span class={`dot ${n.kind === 'done' || n.kind === 'report' ? 'idle' : n.kind === 'waiting' ? 'waiting' : n.kind === 'auto' ? 'busy' : 'offline'}`} />
                      <b>{n.kind === 'report' && n.title ? `${n.session} · ${n.title}` : n.session}</b>
                      <span class={`tag kind-${n.kind}`}>{KIND_LABEL[n.kind]}</span>
                    </span>
                    <span class="dim small">{ago(n.at)}</span>
                  </div>
                  {n.text && <div class="feed-text">{n.text}</div>}
                  {n.projectId ? (
                    <span class="feed-jump dim small">点击查看项目汇报 ↗</span>
                  ) : (
                    (n.messageId || n.offset !== undefined) && <span class="feed-jump dim small">点击定位到该消息 ↗</span>
                  )}
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
