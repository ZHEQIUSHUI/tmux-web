// The strips around a conversation: above it the project it belongs to, below it what went wrong or stands still.
import { useState } from 'preact/hooks';
import { api, type ProjectRoleKey, type SessionInfo } from './api';
import { AGENT_LABEL } from './lib';
import { type ChatState } from './agent-state';

export interface ProjectChatCtx {
  projectId: number;
  projectName: string;
  roleTitle: string;
  roleKey: ProjectRoleKey;
}

export function ProjectChatBar({ ctx, onOpenProject }: { ctx: ProjectChatCtx; onOpenProject?: (projectId: number) => void }) {
  return (
    <div class="proj-chat-bar">
      <button type="button" class="proj-chat-back" onClick={() => onOpenProject?.(ctx.projectId)} title={`返回项目「${ctx.projectName}」`}>
        ← 项目：{ctx.projectName}
      </button>
      <span class={`proj-chat-role tag role-${ctx.roleKey}`}>{ctx.roleTitle}</span>
    </div>
  );
}

export function ChatBanners({ id, session, state, error, setError, online, projectCtx, onOpenAlarms }: {
  id: number;
  session: SessionInfo;
  state: ChatState;
  error: string;
  setError: (e: string) => void;
  online: boolean;
  projectCtx: ProjectChatCtx | null;
  onOpenAlarms?: (projectId: number, add?: boolean) => void;
}) {
  // its program has ended: all of the session is started again, on with the conversation
  const [reviving, setReviving] = useState(false);
  const revive = async () => {
    if (session.adopted && !confirm(`重启会关闭原 tmux 会话「${session.tmux}」并重新创建，对话会接着来。确定重启？`)) return;
    setReviving(true);
    await api('POST', `/_tw/api/sessions/${id}/restart`, {}).catch((e) => setError(e.message));
    setReviving(false);
  };
  return (
    <>
      {error && (
        <div class="banner error" onClick={() => setError('')}>
          {error}
        </div>
      )}
      {!online && <div class="banner">连接中断，正在重连…</div>}
      {online && state.status === 'dead' && !session.deleting && (
        <div class="banner error">
          {AGENT_LABEL[session.agent]} 已退出，消息送不进去。重启后会接着原来的对话
          {session.access === 'control' && (
            <>
              {' '}
              <button type="button" class="small-btn" disabled={reviving} onClick={() => void revive()}>
                {reviving ? '重启中…' : '重启'}
              </button>
            </>
          )}
        </div>
      )}
      {online && state.status === 'offline' && !session.deleting && <div class="banner error">主机离线{state.error ? `：${state.error}` : ''}，恢复后会自动重连</div>}
      {state.autoContinue && (state.autoContinue.nextAt || state.autoContinue.paused) && (
        <div class="banner ac-banner">
          <div class="ac-banner-text">
            {state.autoContinue.nextAt ? (
              <>
                <b>检测到 API 错误</b> · 约 {Math.max(1, Math.ceil((state.autoContinue.nextAt - Date.now()) / 60000))} 分钟后自动发送「{state.autoContinue.prompt.slice(0, 24)}」
                {state.autoContinue.maxRetries > 0 ? `（第 ${state.autoContinue.attempts + 1}/${state.autoContinue.maxRetries} 次）` : ''}
              </>
            ) : (
              <>
                <b>检测到 API 错误</b> · 已达连续自动重试上限（{state.autoContinue.maxRetries} 次）
              </>
            )}
            {state.autoContinue.apiError && <span class="ac-banner-err">{state.autoContinue.apiError}</span>}
          </div>
          {session.access === 'control' && (
            <div class="ac-banner-ops">
              <button
                type="button"
                class="primary small-btn"
                onClick={() => api('POST', `/_tw/api/sessions/${id}/auto-continue/action`, { action: 'send-now' }).catch((e) => setError(e.message))}
              >
                立即发送
              </button>
              {state.autoContinue.nextAt && (
                <button
                  type="button"
                  class="ghost small"
                  onClick={() => api('POST', `/_tw/api/sessions/${id}/auto-continue/action`, { action: 'cancel' }).catch((e) => setError(e.message))}
                >
                  取消本次
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {state.autoContinue && !state.autoContinue.inProject && state.autoContinue.apiError && !state.autoContinue.nextAt && !state.autoContinue.paused && (
        <div class="banner ac-banner">
          <div class="ac-banner-text">
            <b>出错停下了</b> · 可以直接再发一条让它继续
            <span class="ac-banner-err">{state.autoContinue.apiError}</span>
          </div>
        </div>
      )}
      {state.autoContinue?.inProject && state.autoContinue.apiError && (
        <div class="banner ac-banner">
          <div class="ac-banner-text">
            <b>检测到 API 错误</b> · {state.autoContinue.alarmSet ? '由项目的定时看板处理' : '项目里还没有设自动继续'}
            <span class="ac-banner-err">{state.autoContinue.apiError}</span>
          </div>
          {projectCtx && (
            <div class="ac-banner-ops">
              <button type="button" class="ghost small" onClick={() => onOpenAlarms?.(projectCtx.projectId, !state.autoContinue?.alarmSet)}>
                {state.autoContinue.alarmSet ? '定时看板' : '设置自动继续'}
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
}
