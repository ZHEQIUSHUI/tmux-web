// The bar above a conversation: its agent's model, context and limits, its subagents, and the panel to set them.
import { useEffect, useState } from 'preact/hooks';
import { api, type AgySubagent, type AutoContinueConfig, type AutoContinueState, type SessionInfo, type Status } from './api';
import { AGENT_LABEL } from './lib';
import { leftLevel, leftOf } from './left';
import { contactText } from './contact';
import { CopyBtn, Icon, Modal } from './ui';
import { type ClaudeState, type ClaudeUsage, type AgyUsage, resetText, MODE_LABEL, modelName, fmtTokens } from './agent-state';

/** Thin bar above the chat: model · permission mode · context used. Tap for the control sheet. */
/** Where a restart of Claude stands, for the bar's feedback. */
export type Restart = '' | 'run' | 'done' | 'fail';

export function ClaudeBar({
  agent = 'claude',
  st,
  usage,
  agyUsage,
  autoContinue,
  subagents,
  subagentsOpen = false,
  onToggleSubagents,
  update,
  restart = '',
  onOpen,
  onRestart,
}: {
  agent?: 'claude' | 'codex' | 'agy';
  st: ClaudeState | null;
  usage?: ClaudeUsage | null;
  agyUsage?: AgyUsage | null;
  autoContinue?: AutoContinueState | AutoContinueConfig | null;
  subagents?: AgySubagent[];
  subagentsOpen?: boolean;
  onToggleSubagents?: () => void;
  update: boolean;
  restart?: Restart;
  onOpen: () => void;
  onRestart?: () => void;
}) {
  const isAgy = agent === 'agy';
  const isCodex = agent === 'codex';
  const subTotal = !isCodex ? (subagents?.length ?? 0) : 0;
  const subRunning = !isCodex ? (subagents?.filter((s) => s.status === 'running').length ?? 0) : 0;
  const subErr = !isCodex ? (subagents?.filter((s) => s.status === 'error').length ?? 0) : 0;
  const agyGroup = isAgy
    ? (() => {
        const gs = agyUsage?.groups || [];
        const preferClaude = /^claude-/i.test(st?.model || '');
        return gs.find((g) => (preferClaude ? /claude|gpt/i.test(g.name) : /gemini/i.test(g.name))) ?? gs[0];
      })()
    : undefined;
  const agyWeek = agyGroup?.buckets.find((b) => b.window === 'weekly') ?? agyGroup?.buckets[0];
  const agy5h = agyGroup?.buckets.find((b) => b.window === '5h');
  const week = agent === 'claude' ? usage?.week : undefined;
  const weekLeft = week ? leftOf(week.pct) : 0;
  // always rendered (fixed height) so the chat below doesn't jump when the data arrives
  st ||= {};
  const mode = st.mode || st.permissionMode || '';
  const pct = st.contextTokens && st.contextWindow ? Math.min(100, (st.contextTokens / st.contextWindow) * 100) : null;
  const level = pct === null ? '' : pct >= 80 ? 'hi' : pct >= 50 ? 'mid' : 'lo';
  const label = isAgy ? 'AGY' : isCodex ? 'Codex' : 'Claude';
  return (
    <div class="cbar">
      {!isCodex && (update || restart) && onRestart && (
        <button
          class={`cbar-update ${restart}`}
          onClick={onRestart}
          disabled={restart === 'run'}
          title={
            restart === 'run' ? `正在重启 ${label}，对话会接着继续` : restart === 'fail' ? '重启失败，可以再点一次' : `${label} 有新版本：点一下重启生效（对话会接着继续）`
          }
          aria-label={`重启 ${label} 以更新`}
        >
          {/* short: the bar is narrow on phones; the tooltip says the rest */}
          {restart === 'run' ? (
            <>
              <span class="spinner cbar-spin" /> 重启
            </>
          ) : restart === 'done' ? (
            '✓ 好了'
          ) : restart === 'fail' ? (
            '失败'
          ) : (
            <>
              <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5" />
              </svg>
              更新
            </>
          )}
        </button>
      )}
      <button class="cbar-main" onClick={onOpen} title={`${label} 状态与设置`}>
        <span class={`cbar-dot ${agent}`} />
        <span class="cbar-model">{modelName(st.model, st.effort) || label}</span>
        {!st.model && !isAgy && !isCodex && <span class="cbar-loading">读取状态…</span>}
        {mode && (
          <span
            class={`cbar-mode ${mode}`}
            title={isCodex && (st.approvalPolicy || st.sandboxPolicy) ? [st.approvalPolicy, st.sandboxPolicy].filter(Boolean).join(' · ') : undefined}
          >
            {MODE_LABEL[mode] ?? mode}
          </span>
        )}
        {pct !== null && (
          <span class="cbar-ctx" title={`上下文已用 ${fmtTokens(st.contextTokens!)} / ${fmtTokens(st.contextWindow!)}`}>
            <span class="cbar-meter">
              <span class={`cbar-fill ${level}`} style={{ width: `${pct}%` }} />
            </span>
            <span class={`cbar-num ${level}`}>
              {fmtTokens(st.contextTokens!)}
              <span class="cbar-win">/{fmtTokens(st.contextWindow!)}</span>
            </span>
          </span>
        )}
        {week && (
          // what is left of the plan this week; the panel has the 5-hour window and reset times
          <span class={`cbar-quota ${leftLevel(weekLeft)}`} title={`本周额度剩 ${weekLeft}%${week.resetsAt ? `，${resetText(week.resetsAt)}` : ''}`}>
            周剩 {weekLeft}%
          </span>
        )}
        {isAgy && agy5h && (
          <span class={`cbar-quota ${leftLevel(agy5h.remainingPct)}`} title={`5 小时额度剩 ${agy5h.remainingPct}%${agy5h.resetsAt ? `，${resetText(agy5h.resetsAt)}` : ''}`}>
            5h剩 {agy5h.remainingPct}%
          </span>
        )}
        {isAgy && agyWeek && (
          <span class={`cbar-quota ${leftLevel(agyWeek.remainingPct)}`} title={`本周额度剩 ${agyWeek.remainingPct}%${agyWeek.resetsAt ? `，${resetText(agyWeek.resetsAt)}` : ''}`}>
            周剩 {agyWeek.remainingPct}%
          </span>
        )}
        {autoContinue?.enabled && (
          <span
            class={`cbar-ac${'nextAt' in autoContinue && autoContinue.nextAt ? ' armed' : ''}`}
            title={
              'nextAt' in autoContinue && autoContinue.nextAt
                ? `检测到 API 错误，预计 ${Math.max(1, Math.ceil((autoContinue.nextAt - Date.now()) / 60000))} 分钟后自动发送「${autoContinue.prompt}」`
                : `API 错误自动继续已开启（每 ${autoContinue.intervalMin} 分钟发送「${autoContinue.prompt}」）`
            }
          >
            ↻ {autoContinue.intervalMin}m
          </span>
        )}
        <span class="cbar-more">
          <Icon.more />
        </span>
      </button>
      {subTotal > 0 && onToggleSubagents && (
        <button
          type="button"
          class={`cbar-sub${subRunning > 0 ? ' running' : subErr > 0 ? ' err' : ''}${subagentsOpen ? ' open' : ''}`}
          onClick={onToggleSubagents}
          title={subRunning > 0 ? `${subRunning} 个子 Agent 正在运行，点击展开/收起` : `共 ${subTotal} 个子 Agent，点击查看状态`}
        >
          <span class={`sub-dot ${subRunning > 0 ? 'running' : subErr > 0 ? 'error' : 'done'}`} />
          <span>{subRunning > 0 ? `子Agent ${subRunning} 运行中` : subErr > 0 ? `子Agent ${subErr} 异常` : `子Agent ${subTotal} 已完成`}</span>
          <span class="cbar-sub-caret">{subagentsOpen ? '▴' : '▾'}</span>
        </button>
      )}
    </div>
  );
}

const SUB_STATUS_LABEL: Record<AgySubagent['status'], string> = {
  running: '运行中',
  done: '已回复',
  idle: '空闲',
  error: '异常',
  killed: '已结束',
};

function subAge(at?: number): string {
  if (!at) return '';
  const sec = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (sec < 5) return '刚刚';
  if (sec < 60) return `${sec}秒前`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}分钟前`;
  const hr = Math.round(min / 60);
  return hr < 48 ? `${hr}小时前` : `${Math.round(hr / 24)}天前`;
}

export function SubagentsBar({
  list,
  open,
  expandedId,
  refreshing,
  onToggle,
  onExpand,
  onRefresh,
}: {
  list: AgySubagent[];
  open: boolean;
  expandedId: string | null;
  refreshing: boolean;
  onToggle: () => void;
  onExpand: (id: string | null) => void;
  onRefresh: () => void;
}) {
  if (!list.length || !open) return null;
  const running = list.filter((s) => s.status === 'running').length;
  const done = list.filter((s) => s.status === 'done' || s.status === 'idle').length;
  const err = list.filter((s) => s.status === 'error').length;
  return (
    <div class="subbar">
      <div class="subbar-head">
        <span class="subbar-title">
          子 Agent
          {running > 0 && <span class="sub-chip running">{running} 运行中</span>}
          {done > 0 && <span class="sub-chip done">{done} 已完成</span>}
          {err > 0 && <span class="sub-chip error">{err} 异常</span>}
        </span>
        <span class="subbar-ops">
          <button type="button" class="link small" onClick={onRefresh} disabled={refreshing} title="刷新子 Agent 状态">
            {refreshing ? '刷新中…' : '↻ 刷新'}
          </button>
          <button type="button" class="link small" onClick={onToggle}>
            收起 ▴
          </button>
        </span>
      </div>
      <div class={`subbar-list${list.some((s) => s.id === expandedId) ? ' reading' : ''}`}>
        {list.map((sub) => {
          const expanded = expandedId === sub.id;
          const age = subAge(sub.updatedAt ?? sub.startedAt);
          return (
            <div key={sub.id} class={`sub-card ${sub.status}${expanded ? ' expanded' : ''}`}>
              <button type="button" class="sub-card-head" onClick={() => onExpand(expanded ? null : sub.id)}>
                <span class={`sub-dot ${sub.status}`} />
                <span class="sub-role">{sub.role}</span>
                <span class="sub-meta-tags">
                  {sub.type && sub.type !== 'subagent' && <span class="sub-tag">{sub.type}</span>}
                  {sub.model && <span class="sub-tag">{modelName(sub.model)}</span>}
                  <span class={`sub-state ${sub.status}`}>{SUB_STATUS_LABEL[sub.status]}</span>
                </span>
                <span class="sub-right">
                  {sub.steps ? `${sub.steps}步` : ''}
                  {sub.steps && age ? ' · ' : ''}
                  {age}
                </span>
              </button>
              {sub.activity && <div class="sub-activity">{sub.activity}</div>}
              {expanded && (
                <div class="sub-detail">
                  {sub.prompt && (
                    <div class="sub-sec">
                      <span class="sub-sec-k">任务</span>
                      <span class="sub-sec-v">{sub.prompt}</span>
                    </div>
                  )}
                  {sub.lastMessage && (
                    <div class="sub-sec">
                      <span class="sub-sec-k">回报</span>
                      <span class="sub-sec-v">{sub.lastMessage}</span>
                    </div>
                  )}
                  {!!sub.recent?.length && (
                    <div class="sub-sec">
                      <span class="sub-sec-k">最近步骤</span>
                      <ul class="sub-steps">
                        {sub.recent.map((st, idx) => (
                          <li key={idx} class={`sub-step ${st.role}`}>
                            <span class="sub-step-tag">{st.tool || (st.role === 'error' ? '错误' : '回复')}</span>
                            <span class="sub-step-text">{st.text}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <div class="sub-sec sub-id-row">
                    <span class="sub-sec-k">ID</span>
                    <code class="sub-id">{sub.id}</code>
                    <CopyBtn text={sub.id} title="复制子 Agent 会话 ID" />
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Control sheet: everything else goes through Claude Code's own commands in the TUI. */
function UsageRow({ label, left, resetsAt }: { label: string; left: number; resetsAt: string | null }) {
  return (
    <div class="cp-usage">
      <div class="cp-usage-head">
        <span class="dim">{label}</span>
        <b class={`cp-usage-pct ${leftLevel(left)}`}>剩 {left}%</b>
      </div>
      <span class="cp-usage-meter">
        <span class={`cbar-fill ${leftLevel(left)}`} style={{ width: `${left}%` }} />
      </span>
      {resetsAt && <span class="dim small">{resetText(resetsAt)}</span>}
    </div>
  );
}

/** "-L tw -t tw-5": the arguments that address the session's pane with tmux on its host */
const tmuxTarget = (t?: { socket: string; name: string }) => (t ? `${t.socket === 'default' ? '' : `-L ${t.socket} `}-t ${t.name}` : '');

function IdRow(props: { label: string; value: string; title?: string }) {
  return (
    <div class="cp-row" title={props.title}>
      <span class="dim">{props.label}</span>
      <code class="cp-id">{props.value || '—'}</code>
      {props.value ? <CopyBtn text={props.value} /> : <span />}
    </div>
  );
}

export function ClaudePanel(props: {
  session: SessionInfo;
  st: ClaudeState | null;
  usage?: ClaudeUsage | null;
  agyUsage?: AgyUsage | null;
  autoContinue?: AutoContinueState | null;
  refreshingUsage?: boolean;
  onRefreshUsage?: () => void;
  canControl: boolean;
  onClose: () => void;
  run: (cmd: string) => void;
  sendKeys: (k: string[]) => void;
}) {
  const { st } = props;
  const [peers, setPeers] = useState<{ name: string; myName: string }[]>([]);
  useEffect(() => void api('GET', '/_tw/api/peers').then(setPeers, () => {}), []);
  const isAgy = props.session.agent === 'agy';
  const isCodex = props.session.agent === 'codex';
  const isClaude = props.session.agent === 'claude';
  const label = isAgy ? 'AGY' : isCodex ? 'Codex' : 'Claude';
  const mode = st?.mode || st?.permissionMode || '';
  const codexPermDetail = isCodex && (st?.approvalPolicy || st?.sandboxPolicy) ? `（${[st.approvalPolicy, st.sandboxPolicy].filter(Boolean).join(' · ')}）` : '';
  const pct = st?.contextTokens && st?.contextWindow ? Math.round((st.contextTokens / st.contextWindow) * 100) : null;
  const ac = props.autoContinue ?? props.session.autoContinue;
  const act = (cmd: string, confirmText?: string) => () => {
    if (confirmText && !confirm(confirmText)) return;
    props.run(cmd);
    props.onClose();
  };
  return (
    <Modal title={isAgy ? 'AGY (Antigravity CLI)' : isCodex ? 'Codex' : 'Claude'} onClose={props.onClose}>
      <div class="cpanel">
        <div class="cp-row" title="粘贴给你的其他 agent，它就能给这个会话发消息">
          <span class="dim">联系方式</span>
          <code class="cp-id">{props.session.agentMail === false ? `已关闭（在${props.session.inProject ? '项目的成员看板' : '会话设置'}里打开）` : `tw send ${props.session.name}`}</code>
          {props.session.agentMail === false ? <span /> : <CopyBtn text={contactText(props.session, peers)} label="复制给其他 agent" class="link" />}
        </div>
        {isClaude && <IdRow label="会话名称" value={st?.name || ''} title="Claude Code 给这个会话起的名字，其他 Claude 会话用它发消息过来" />}
        <IdRow
          label="会话 ID"
          value={st?.sessionId || ''}
          title={isAgy ? 'AGY 对话 ID，agy --conversation 用' : isCodex ? 'Codex 会话 ID，codex resume 用' : 'Claude Code 的会话 ID，claude --resume 用'}
        />
        <IdRow label="tmux" value={tmuxTarget(st?.tmux)} title="在主机上用 tmux 操作这个会话，比如 send-keys" />
        <div class="cp-row">
          <span class="dim">模型</span>
          <b>{modelName(st?.model, st?.effort) || '—'}</b>
          {props.canControl && <button onClick={act('/model')}>切换…</button>}
        </div>
        {isCodex && st?.provider && (
          <div class="cp-row">
            <span class="dim">接口来源</span>
            <b>{st.provider}</b>
            <span />
          </div>
        )}
        <div class="cp-row">
          <span class="dim">权限模式</span>
          <b>{(MODE_LABEL[mode] ?? (mode || '—')) + codexPermDetail}</b>
          {props.canControl &&
            (isCodex ? (
              <button onClick={act('/permissions')}>切换…</button>
            ) : (
              <button onClick={() => props.sendKeys(['BTab'])} title="Shift+Tab">
                切换下一个
              </button>
            ))}
        </div>
        <div class="cp-row">
          <span class="dim">上下文</span>
          <b>{st?.contextTokens ? `${fmtTokens(st.contextTokens)} / ${fmtTokens(st.contextWindow!)}${pct !== null ? `（${pct}%）` : ''}` : '—'}</b>
          {isClaude && props.canControl && <button onClick={act('/context')}>明细…</button>}
        </div>
        {ac?.enabled && (
          <div class="cp-row" title="可在右上角「会话设置」里修改或关闭">
            <span class="dim">错误守护</span>
            <b>每 {ac.intervalMin} 分钟发「{ac.prompt.slice(0, 16)}」</b>
            <span class="dim small">会话设置</span>
          </div>
        )}
        {isClaude && props.usage && (
          <div class="cp-usages">
            {props.usage.week && <UsageRow label="本周额度" left={leftOf(props.usage.week.pct)} resetsAt={props.usage.week.resetsAt} />}
            {props.usage.weekOpus && <UsageRow label="本周 Opus" left={leftOf(props.usage.weekOpus.pct)} resetsAt={props.usage.weekOpus.resetsAt} />}
            {props.usage.weekSonnet && <UsageRow label="本周 Sonnet" left={leftOf(props.usage.weekSonnet.pct)} resetsAt={props.usage.weekSonnet.resetsAt} />}
            {props.usage.fiveHour && <UsageRow label="5 小时额度" left={leftOf(props.usage.fiveHour.pct)} resetsAt={props.usage.fiveHour.resetsAt} />}
            {props.usage.error && <span class="dim small">套餐额度：{props.usage.error}</span>}
            <div class="cp-usage-foot">
              {!props.usage.error && <span class="dim small">{Math.max(1, Math.round((Date.now() - props.usage.at) / 60000))} 分钟前查询，每半小时更新</span>}
              {props.onRefreshUsage && (
                <button type="button" class="link" disabled={props.refreshingUsage} onClick={props.onRefreshUsage}>
                  {props.refreshingUsage ? '刷新中…' : '刷新额度'}
                </button>
              )}
            </div>
          </div>
        )}
        {isAgy && (
          <div class="cp-usages">
            {(props.agyUsage?.groups || []).map((g) =>
              g.buckets.map((b) => (
                <UsageRow
                  key={`${g.name}-${b.id}`}
                  label={`${g.name.replace(/ models?$/i, '')} · ${b.window === 'weekly' ? '本周额度' : b.window === '5h' ? '5 小时额度' : b.name}`}
                  left={b.remainingPct}
                  resetsAt={b.resetsAt}
                />
              )),
            )}
            {!props.agyUsage && <span class="dim small">账号额度：读取中…</span>}
            {props.agyUsage?.error && <span class="dim small">账号额度：{props.agyUsage.error}</span>}
            <div class="cp-usage-foot">
              {props.agyUsage && !props.agyUsage.error && <span class="dim small">{Math.max(1, Math.round((Date.now() - props.agyUsage.at) / 60000))} 分钟前查询，每半小时更新</span>}
              {props.onRefreshUsage && (
                <button type="button" class="link" disabled={props.refreshingUsage} onClick={props.onRefreshUsage}>
                  {props.refreshingUsage ? '刷新中…' : '刷新额度'}
                </button>
              )}
            </div>
          </div>
        )}
        {props.canControl && (
          <div class="cp-actions">
            {isAgy ? (
              <>
                <button onClick={act('/conversations')}>历史对话 /conversations</button>
                <button onClick={act('/artifact')}>产物 /artifact</button>
                <button onClick={act('/mcp')}>MCP /mcp</button>
                <button onClick={act('/compact', '压缩上下文？AGY 会总结之前的对话释放空间。')}>压缩上下文 /compact</button>
                <button onClick={act('/clear', '清空对话、开始新会话？之前的对话仍可通过「从历史会话继续」找回。')}>清空对话 /clear</button>
                <button onClick={act('/agents')}>子 agent /agents</button>
                <button onClick={act('/help')}>帮助 /help</button>
              </>
            ) : isCodex ? (
              <>
                <button onClick={act('/status')}>状态 /status</button>
                <button onClick={act('/diff')}>代码变更 /diff</button>
                <button onClick={act('/review')}>代码审查 /review</button>
                <button onClick={act('/compact', '压缩上下文？Codex 会把之前的对话总结成摘要，释放空间。')}>压缩上下文 /compact</button>
                <button onClick={act('/new', '开始一个新的 Codex 对话？之前的对话仍可在历史会话里找回。')}>新建对话 /new</button>
                <button onClick={act('/mcp')}>MCP /mcp</button>
              </>
            ) : (
              <>
                <button onClick={act('/rewind')}>撤回 /rewind</button>
                <button onClick={act('/permissions')}>权限规则 /permissions</button>
                <button onClick={act('/compact', '压缩上下文？Claude 会把之前的对话总结成摘要，释放空间。')}>压缩上下文 /compact</button>
                <button onClick={act('/clear', '清空对话、开始新会话？之前的对话仍可通过「从历史会话继续」找回。')}>清空对话 /clear</button>
                <button onClick={act('/status')}>状态 /status</button>
                <button onClick={act('/config')}>设置 /config</button>
              </>
            )}
          </div>
        )}
        <p class="dim small">带「…」的会打开 {label} 自己的菜单，自动切到终端操作。也可以在输入框里直接输入任何 / 命令。</p>
      </div>
    </Modal>
  );
}

/** Restart only the claude / agy process; asks first if it is in the middle of something. */
export async function restartAgent(session: SessionInfo, status: Status, args?: string): Promise<boolean> {
  const busy = status === 'busy' || status === 'waiting';
  if (busy && !confirm(`${AGENT_LABEL[session.agent]} 正在执行任务，重启会中断它。确定重启？`)) return false;
  const body = args === undefined ? {} : { args };
  try {
    await api('POST', `/_tw/api/sessions/${session.id}/restart-agent`, body);
  } catch (e: any) {
    // background shells / monitors would end with it: ask, then insist
    if (e.status !== 409) throw e;
    if (!confirm(`${e.message}。\n\n确定仍要重启？`)) return false;
    await api('POST', `/_tw/api/sessions/${session.id}/restart-agent`, { ...body, force: true });
  }
  return true;
}
