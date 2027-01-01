// A menu on the agent's screen, as buttons.
import { useState } from 'preact/hooks';
import { api, type SessionInfo } from './api';
import { coarsePointer } from './lib';
import { type ChatState, type Choices } from './agent-state';

/**
 * A menu on screen: show it as buttons; supports numbered, arrow, multi-select, and Other custom text.
 * There only as long as the menu is: what was being filled in goes with it.
 */
export function ChoiceMenu({ id, session, state, sendKeys, setError }: { id: number; session: SessionInfo; state: ChatState; sendKeys: (keys: string[]) => Promise<unknown>; setError: (e: string) => void }) {
  const [customChoice, setCustomChoice] = useState<{ n: number; text: string } | null>(null);
  const pickChoice = async (o: Choices['options'][number]) => {
    const ch = state.choices;
    if (!ch) return;
    if (o.custom && !ch.multi) {
      setCustomChoice({ n: o.n, text: '' });
      return;
    }
    if (ch.arrow || ch.multi) {
      const cur = ch.options.find((x) => x.selected)?.n ?? 1;
      const diff = o.n - cur;
      const moves = Array.from({ length: Math.min(18, Math.abs(diff)) }, () => (diff > 0 ? 'Down' : 'Up'));
      await sendKeys([...moves, ch.multi ? 'Space' : 'Enter']);
    } else {
      await sendKeys([String(o.n)]);
    }
  };
  const submitCustomChoice = async (e: Event) => {
    e.preventDefault();
    const ch = state.choices;
    if (!ch || !customChoice || !customChoice.text.trim()) return;
    const text = customChoice.text.trim();
    const targetN = customChoice.n;
    setCustomChoice(null);
    if (ch.arrow) {
      const cur = ch.options.find((x) => x.selected)?.n ?? 1;
      const diff = targetN - cur;
      const moves = Array.from({ length: Math.min(18, Math.abs(diff)) }, () => (diff > 0 ? 'Down' : 'Up'));
      await sendKeys([...moves, 'Enter']);
    } else {
      await sendKeys([String(targetN)]);
    }
    await new Promise((r) => setTimeout(r, 200));
    await api('POST', `/_tw/api/sessions/${id}/input`, { text }).catch((err) => setError(err.message));
  };
  if (!state.choices) return null;
  return (
    <>
      <div class="live-head">
        <span class="dot waiting" />
        {state.choices.multi ? '等待你选择（可多选，勾选后点确认）' : '等待你选择'}
      </div>
      {state.choices.question && <div class="choice-q">{state.choices.question}</div>}
      <div class="choices">
        {state.choices.options.map((o) => (
          <button
            key={o.n}
            class={`${o.selected ? 'sel' : ''} ${o.checked ? 'checked' : ''}`}
            disabled={session.access !== 'control'}
            onClick={() => void pickChoice(o)}
          >
            <b>{o.checked !== undefined ? (o.checked ? '☑' : '☐') : state.choices?.arrow ? (o.selected ? '›' : o.n) : o.n}</b>
            <span>{o.label}</span>
          </button>
        ))}
      </div>
      {state.choices.multi && session.access === 'control' && (
        <div class="choice-multi-foot">
          <button type="button" class="primary small-btn" onClick={() => sendKeys(['Enter'])}>
            确认提交
          </button>
        </div>
      )}
      {customChoice && session.access === 'control' && (
        <form class="choice-custom" onSubmit={submitCustomChoice}>
          <input
            value={customChoice.text}
            onInput={(e) => setCustomChoice({ ...customChoice, text: (e.target as HTMLInputElement).value })}
            placeholder="输入自定义回复，回车发送…"
            autoFocus={!coarsePointer}
          />
          <button type="submit" class="primary small-btn" disabled={!customChoice.text.trim()}>
            发送
          </button>
          <button type="button" class="small-btn" onClick={() => setCustomChoice(null)}>
            取消
          </button>
        </form>
      )}
      {state.preview && (
        <details class="raw">
          <summary>查看原始画面</summary>
          <pre>{state.preview}</pre>
        </details>
      )}
    </>
  );
}
