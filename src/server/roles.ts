import { db, type ProjectMemberRow, type UserRow } from './db.js';
import { HttpError } from './http.js';

/**
 * Duties a person adds to the built-in ones, for all their projects. A duty of theirs is known by its
 * name: that is what stands in project_members.role_keys, so one that was deleted still reads right.
 */
db.exec(`
create table if not exists project_roles (
  id integer primary key,
  owner_id integer not null references users(id) on delete cascade,
  name text not null,
  duty text not null,
  agent text not null,
  worktree integer not null default 0,
  subagents integer not null default 1,
  created_at integer not null
);
create index if not exists project_roles_owner on project_roles (owner_id);
`);

export interface OwnRole {
  id: number;
  owner_id: number;
  name: string;
  duty: string;
  agent: 'agy' | 'claude' | 'codex';
  worktree: number;
  subagents: number;
}

const MAX_ROLES = 30;
const all = db.prepare<[number], OwnRole>('select * from project_roles where owner_id = ? order by id');
const insert = db.prepare('insert into project_roles (owner_id, name, duty, agent, worktree, subagents, created_at) values (@owner_id, @name, @duty, @agent, @worktree, @subagents, @now)');
const update = db.prepare('update project_roles set name = @name, duty = @duty, agent = @agent, worktree = @worktree, subagents = @subagents where id = @id');
const remove = db.prepare('delete from project_roles where id = ? and owner_id = ?');
const membersOf = db.prepare<[number], ProjectMemberRow>('select m.* from project_members m join projects p on p.id = m.project_id where p.owner_id = ?');
const setKeys = db.prepare('update project_members set role_key = ?, role_keys = ? where id = ?');

export const ownRoles = (ownerId: number): OwnRole[] => all.all(ownerId);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Adds one, or changes the given fields of `id`. `taken`: names that mean a built-in duty. */
export function saveRole(user: UserRow, b: Record<string, unknown>, taken: (name: string) => boolean, id?: unknown): OwnRole {
  const mine = ownRoles(user.id);
  const old = id === undefined ? undefined : mine.find((r) => r.id === Number(id));
  if (id !== undefined && !old) throw new HttpError(404, '没有这项职责');
  const name = typeof b.name === 'string' ? b.name.trim() : (old?.name ?? '');
  if (!name) throw new HttpError(400, '请给职责起个名字');
  if (name.length > 12) throw new HttpError(400, '职责名最多 12 个字');
  // (it is written in lists and on command lines)
  if (!/^[\p{L}\p{N}_-]+$/u.test(name) || name.startsWith('-')) throw new HttpError(400, '职责名只能用文字、数字、- 和 _，不能有空格或标点');
  if (taken(name)) throw new HttpError(409, `「${name}」是自带的职责，换个名字`);
  if (mine.some((r) => r !== old && same(r.name, name))) throw new HttpError(409, `已经有「${name}」这项职责了`);
  const duty = typeof b.duty === 'string' ? b.duty.replace(/\r\n?/g, '\n').trim().slice(0, 1500) : (old?.duty ?? '');
  if (!duty) throw new HttpError(400, '请写明这项职责负责什么');
  if (!old && mine.length >= MAX_ROLES) throw new HttpError(400, `自己加的职责最多 ${MAX_ROLES} 项`);
  const flag = (v: unknown, was: number) => (typeof v === 'boolean' ? Number(v) : was);
  const row = {
    name,
    duty,
    agent: b.agent === 'agy' || b.agent === 'claude' || b.agent === 'codex' ? b.agent : (old?.agent ?? 'claude'),
    worktree: flag(b.worktree, old?.worktree ?? 0),
    subagents: flag(b.subagents, old?.subagents ?? 1),
  };
  return db.transaction(() => {
    if (!old) {
      const added = Number(insert.run({ ...row, owner_id: user.id, now: Date.now() }).lastInsertRowid);
      return ownRoles(user.id).find((r) => r.id === added)!;
    }
    update.run({ ...row, id: old.id });
    if (old.name !== name) {
      const next = (k: string) => (k === old.name ? name : k);
      for (const m of membersOf.all(user.id)) {
        const keys = m.role_keys.split(',');
        if (m.role_key === old.name || keys.includes(old.name)) setKeys.run(next(m.role_key), keys.map(next).join(','), m.id);
      }
    }
    return { ...old, ...row };
  })();
}

/** Members that have it keep it, with the text they were given. */
export function removeRole(user: UserRow, id: unknown): void {
  if (!remove.run(Number(id), user.id).changes) throw new HttpError(404, '没有这项职责');
}
