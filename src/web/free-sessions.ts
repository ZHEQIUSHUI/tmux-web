// Which of the sessions there are can join a project.
import type { SessionInfo } from './api';

/** Those one may type in, with an agent, in no project and not about to be deleted: first of `hostId`, then the latest. */
export function freeSessions(sessions: SessionInfo[], projects: { members: { sessionId: number | null }[] }[], hostId: number | null): { list: SessionInfo[]; none: string } {
  const taken = new Set(projects.flatMap((p) => p.members.map((m) => m.sessionId)));
  const mine = sessions.filter((s) => s.agent !== 'bash' && s.access === 'control');
  const list = mine
    .filter((s) => !s.deleting && !taken.has(s.id))
    .sort((a, b) => Number(b.hostId === hostId) - Number(a.hostId === hostId) || b.activityAt - a.activityAt);
  const going = mine.filter((s) => s.deleting).length;
  const why = [mine.length - going && `${mine.length - going} 个已在别的项目里`, going && `${going} 个在等待删除`].filter(Boolean).join('，');
  return { list, none: list.length ? '' : mine.length ? `没有可用的现有会话：${why}` : '没有可用的现有会话：普通终端和只能查看的会话不能选' };
}
