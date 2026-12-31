import crypto from 'node:crypto';
import { db, q, type SessionRow } from './db.js';

const key = (() => {
  db.prepare("insert or ignore into meta (key, value) values ('mail_key', ?)").run(crypto.randomBytes(32).toString('hex'));
  return (db.prepare("select value from meta where key = 'mail_key'").get() as { value: string }).value;
})();
const sign = (row: SessionRow) => crypto.createHmac('sha256', key).update(`${row.id}:${row.created_at}`).digest('hex').slice(0, 40);

/** What a session shows to say which one it is; kept as an option of its tmux session, where only its own user can read it. */
export const sessionToken = (row: SessionRow) => `${row.id}.${sign(row)}`;

export function sessionOfToken(token: string): SessionRow | null {
  const [id, mac] = token.split('.');
  const row = q.sessionById.get(Number(id) || 0);
  if (!row || !mac) return null;
  const want = Buffer.from(sign(row));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  const owner = q.userById.get(row.owner_id);
  return owner && !owner.disabled ? row : null;
}
