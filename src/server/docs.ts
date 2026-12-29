import { db, type UserRow } from './db.js';
import { HttpError } from './http.js';

/**
 * A person's library of things they keep telling agents (addresses, conventions, how-tos): picked from
 * the message box instead of being looked up and typed again.
 */
db.exec(`
create table if not exists docs (
  id integer primary key,
  owner_id integer not null references users(id) on delete cascade,
  title text not null,
  category text not null default '',
  content text not null,
  secret integer not null default 0,
  pinned integer not null default 0,
  used_at integer not null default 0,
  created_at integer not null,
  updated_at integer not null
);
create index if not exists docs_owner on docs (owner_id);
`);

interface DocRow {
  id: number;
  owner_id: number;
  title: string;
  category: string;
  content: string;
  secret: number;
  pinned: number;
  used_at: number;
  created_at: number;
  updated_at: number;
}

const MAX_DOCS = 1000;
const MAX_CONTENT = 200_000;
const PREVIEW = 160;

const all = db.prepare<[number], DocRow>('select * from docs where owner_id = ? order by pinned desc, max(used_at, created_at) desc, id desc');
const one = db.prepare<[number, number], DocRow>('select * from docs where id = ? and owner_id = ?');
const insert = db.prepare(
  'insert into docs (owner_id, title, category, content, secret, pinned, created_at, updated_at) values (@owner_id, @title, @category, @content, @secret, @pinned, @now, @now)',
);
const update = db.prepare('update docs set title = @title, category = @category, content = @content, secret = @secret, pinned = @pinned, updated_at = @now where id = @id');
const used = db.prepare('update docs set used_at = ? where id = ?');
const remove = db.prepare('delete from docs where id = ? and owner_id = ?');

/** As listed: the start of the text only, and nothing of a secret one. */
const listed = (d: DocRow) => ({
  id: d.id,
  title: d.title,
  category: d.category,
  preview: d.secret ? '' : d.content.replace(/\s+/g, ' ').trim().slice(0, PREVIEW),
  length: d.content.length,
  secret: !!d.secret,
  pinned: !!d.pinned,
  updatedAt: d.updated_at,
});

function docOf(user: UserRow, id: unknown): DocRow {
  const d = one.get(Number(id), user.id);
  if (!d) throw new HttpError(404, '没有这份资料');
  return d;
}

/** Pinned first, then the last used; `query`: every word must be in the title, category or text. */
export function listDocs(user: UserRow, query = '') {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return all
    .all(user.id)
    .filter((d) => {
      const text = `${d.title}\n${d.category}\n${d.content}`.toLowerCase();
      return words.every((w) => text.includes(w));
    })
    .map(listed);
}

/** The whole text, to edit it or (`use`) to give it to an agent. */
export function readDoc(user: UserRow, id: unknown, use = false) {
  const d = docOf(user, id);
  if (use) used.run(Date.now(), d.id);
  return { ...listed(d), content: d.content };
}

/** Creates one, or changes the given fields of `id`. */
export function saveDoc(user: UserRow, b: Record<string, unknown>, id?: unknown) {
  const old = id === undefined ? undefined : docOf(user, id);
  const text = (v: unknown, kept: string) => (typeof v === 'string' ? v : kept);
  const flag = (v: unknown, kept: number) => (typeof v === 'boolean' ? Number(v) : kept);
  const content = text(b.content, old?.content ?? '').replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '');
  if (!content) throw new HttpError(400, '内容不能为空');
  if (content.length > MAX_CONTENT) throw new HttpError(413, `内容太长（上限 ${MAX_CONTENT / 10000} 万字）`);
  const title = text(b.title, old?.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!title) throw new HttpError(400, '标题不能为空');
  const row = {
    title,
    category: text(b.category, old?.category ?? '').replace(/\s+/g, ' ').trim().slice(0, 20),
    content,
    secret: flag(b.secret, old?.secret ?? 0),
    pinned: flag(b.pinned, old?.pinned ?? 0),
    now: Date.now(),
  };
  if (old) {
    update.run({ ...row, id: old.id });
    return readDoc(user, old.id);
  }
  if (all.all(user.id).length >= MAX_DOCS) throw new HttpError(400, `资料最多 ${MAX_DOCS} 份`);
  return readDoc(user, insert.run({ ...row, owner_id: user.id }).lastInsertRowid);
}

export function deleteDoc(user: UserRow, id: unknown) {
  if (!remove.run(Number(id), user.id).changes) throw new HttpError(404, '没有这份资料');
}
