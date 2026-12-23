import type { SessionInfo } from './api';

/** What to paste to another agent so that it can reach this session. */
export function contactText(s: Pick<SessionInfo, 'name' | 'agent' | 'host' | 'cwd' | 'note'>, peers: { name: string; myName: string }[] = []): string {
  const agent = s.agent === 'claude' ? 'Claude' : s.agent === 'codex' ? 'Codex' : 'AGY';
  const name = `'${s.name.replace(/'/g, `'\\''`)}'`;
  return (
    `我的另一个 agent 会话「${s.name}」（${agent}，主机 ${s.host}，目录 ${s.cwd}${s.note ? `，备注：${s.note.replace(/\s+/g, ' ')}` : ''}）。\n` +
    `要联系它，在命令行运行：~/.local/bin/tw send ${name} '内容'\n` +
    peers.map((p) => `如果你在设备「${p.name}」上：~/.local/bin/tw send '${p.myName}/${name.slice(1)} '内容'\n`).join('') +
    `要等它回答，把 send 换成 ask。send 的回复会作为新消息出现在你的对话里，不用等待或反复查询。`
  );
}
