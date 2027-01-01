// What isn't in the conversation yet: messages just sent, and those of other agents that wait to be typed in.
import { useEffect, useState } from 'preact/hooks';
import { api, type SessionInfo, type WaitingMail } from './api';
import { AGENT_LABEL } from './lib';
import { type Pending } from './pending';
import { sendQueue } from './send-queue';
import { type ChatState } from './agent-state';
import { ChatContent } from './chat-message';

/** Messages from other agents that wait to be typed in. */
export function useWaitingMail(id: number, n: number) {
  const [list, setList] = useState<WaitingMail[]>([]);
  useEffect(() => {
    if (!n) return setList([]);
    let gone = false;
    const load = () =>
      void api<WaitingMail[]>('GET', `/_tw/api/sessions/${id}/mail`).then((l) => !gone && setList((old) => (JSON.stringify(old) === JSON.stringify(l) ? old : l)), () => {});
    load();
    const t = setInterval(load, 5000);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [id, n]);
  return [list, setList] as const;
}

export function PendingBubbles({ id, session, state, pending, resend, forget }: { id: number; session: SessionInfo; state: ChatState; pending: Pending[]; resend: (p: Pending) => void; forget: (p: Pending) => void }) {
  return (
    <>
      {pending.map((p) => (
        <div key={p.key} class={`msg user pending${p.lost ? ' lost' : p.retrying ? ' retrying' : ''}`}>
          <div class="bubble">
            <ChatContent sid={id} text={p.text} />
            {p.lost ? (
              <span class="pending-tag lost">
                <span class="why">{p.unsure ? p.error : p.error ? `发送失败：${p.error}` : `${AGENT_LABEL[session.agent]} 好像没收到这条`}</span>
                <button onClick={() => resend(p)}>{p.unsure ? '再发一次' : '重发'}</button>
                <button onClick={() => forget(p)}>不要了</button>
              </span>
            ) : p.retrying ? (
              <span class="pending-tag retrying">
                网络异常，正在重试…
                <button onClick={() => sendQueue.poke(id)}>立即重试</button>
                <button onClick={() => forget(p)}>取消</button>
              </span>
            ) : p.queued ? (
              <span class="pending-tag queued">
                等待上一条发出…
                <button onClick={() => forget(p)}>取消</button>
              </span>
            ) : (
              <span class="pending-tag">{!p.sent ? '发送中…' : state.status === 'busy' ? '已发送，忙完手头这一步就会读' : '已发送'}</span>
            )}
          </div>
        </div>
      ))}
    </>
  );
}

export function MailBubbles({ id, session, state, mail, setMail, setError, onOpenTerminal }: {
  id: number;
  session: SessionInfo;
  state: ChatState;
  mail: WaitingMail[];
  setMail: ReturnType<typeof useWaitingMail>[1];
  setError: (e: string) => void;
  onOpenTerminal: () => void;
}) {
  const canPush = (m: WaitingMail) => session.access === 'control' && !m.sent;
  const mailNow = (uid?: string) => void api<WaitingMail[]>('POST', `/_tw/api/sessions/${session.id}/mail/now`, { uid }).then(setMail, (e) => setError(e.message));
  return (
    <>
      {mail.map((m, i) => (
        <div key={m.uid} class={`msg user pending mail${m.sent ? ' delivered' : ''}`}>
          <div class="bubble">
            <div class="from-name">来自 {m.from}</div>
            <ChatContent sid={id} text={m.text} />
            <span class={`pending-tag queued${m.stuck ? ' stuck' : ''}`}>
              {m.sent ? (
                <span>✓ 已送达，{m.why || '等它读'}</span>
              ) : (
                <span>
                  <b>未送达</b>，{m.why || '马上送达'}
                  {Date.now() - m.at > 60_000 && `，已等 ${Math.floor((Date.now() - m.at) / 60_000)} 分钟`}
                </span>
              )}
              {canPush(m) && m.paused && (
                <button onClick={() => api('POST', `/_tw/api/sessions/${id}/mail/continue`).catch((e) => setError(e.message))}>继续</button>
              )}
              {m.stuck && <button onClick={onOpenTerminal}>打开终端</button>}
              {canPush(m) && state.status !== 'dead' && !m.paused && !m.stuck && (
                <button onClick={() => mailNow(m.uid)} title="现在就插入对话">
                  直接发送
                </button>
              )}
              {canPush(m) && state.status !== 'dead' && !m.stuck && mail.filter(canPush).length > 1 && i === mail.length - 1 && <button onClick={() => mailNow()}>全部直接发送</button>}
              {canPush(m) && (
                <button
                  onClick={() =>
                    api('DELETE', `/_tw/api/sessions/${id}/mail/${m.uid}`).then(
                      () => setMail((l) => l.filter((x) => x.uid !== m.uid)),
                      (e) => setError(e.message),
                    )
                  }
                >
                  取消
                </button>
              )}
            </span>
          </div>
        </div>
      ))}
    </>
  );
}
