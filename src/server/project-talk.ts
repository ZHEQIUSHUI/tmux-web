// What was said in a project, a page at a time: its events, and the messages of its members.
import { db, type MailRow, type ProjectEventRow } from './db.js';
import type { ProjectTimelineEntry } from './project-types.js';

/** Where a page ends: the entry it starts before. The key settles those of the same moment. */
export interface TalkMark {
  at: number;
  key: string;
}

export const parseTargets = (raw: string): string[] => {
  try {
    const v = JSON.parse(raw || '[]');
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
};

/** The last `limit` before `before` (or of all), oldest first, and whether there are any before those. */
export function projectTalk(projectId: number, sessionIds: number[], before: TalkMark | null, limit: number): { items: ProjectTimelineEntry[]; more: boolean } {
  // both in one and the same order, so that nothing is lost or shown twice between two pages
  const page = (table: string, key: string, where: string) =>
    db.prepare(`select *, ${key} as k from ${table} where ${where} and (created_at < ? or (created_at = ? and ${key} < ?)) order by created_at desc, k desc limit ?`);
  const mark = [before?.at ?? Number.MAX_SAFE_INTEGER, before?.at ?? Number.MAX_SAFE_INTEGER, before?.key ?? '', limit + 1];
  const events = page('project_events', "('event-' || id)", 'project_id = ?').all(projectId, ...mark) as (ProjectEventRow & { k: string })[];
  const marks = sessionIds.map(() => '?').join(',');
  const mails = sessionIds.length ? (page('agent_mail', "('mail-' || uid)", `(from_id in (${marks}) or to_id in (${marks}))`).all(...sessionIds, ...sessionIds, ...mark) as (MailRow & { k: string })[]) : [];
  const all: ProjectTimelineEntry[] = [
    ...events.map((e) => ({ key: e.k, source: 'event' as const, kind: e.kind, title: e.title, from: e.from_name, targets: parseTargets(e.targets), text: e.content, at: e.created_at })),
    ...mails.map((m) => ({
      key: m.k,
      source: 'mail' as const,
      kind: 'mail' as const,
      title: '',
      from: m.from_name,
      fromId: m.from_id,
      system: m.from_id === null && /^项目(通知|会议|决策|巡检|闹钟|定时)?「/.test(m.from_name),
      to: m.to_name,
      toId: m.to_id,
      text: m.text,
      status: m.status,
      ask: !!m.ask,
      at: m.created_at,
    })),
  ].sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : 1));
  return { items: all.slice(-limit), more: all.length > limit };
}
