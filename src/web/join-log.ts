import type { ProjectTimelineEntry } from './api';

export interface Log {
  items: ProjectTimelineEntry[];
  /** there are some before these */
  more: boolean;
}

/** What is shown, with what came in since. If that doesn't join on, there may be some missing between: then only the new. */
export function joinLog(cur: Log, last: ProjectTimelineEntry[], more: boolean): Log {
  const had = new Map(cur.items.map((e) => [e.key, e]));
  if (!last.some((e) => had.has(e.key))) return { items: last, more };
  const first = cur.items[0];
  const reaches = last.some((e) => e.key === first.key);
  for (const e of last) had.set(e.key, e);
  return { items: [...had.values()].sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : 1)), more: reaches ? more : cur.more };
}
