import type { SessionRow } from '../src/server/db.js';
import { Screen, type AgentStatus } from '../src/server/screen.js';
import { setLiveForTest } from '../src/server/sessions.js';

export const SEP = '─'.repeat(40);
/** what was typed into which */
export const typed: { id: number; text: string }[] = [];
/** A session as the rest of the server sees it, in the state a test says. */
export async function fakeLive(row: SessionRow, status: AgentStatus, lines = [SEP, '❯ ', SEP]) {
  const screen = new Screen(80, 24);
  screen.write(Buffer.from(lines.join('\r\n')));
  await screen.flush();
  const s: any = {
    row, status, screen, alive: true, host: null, typedAt: 0, choices: null, preview: '', error: '', apiError: '',
    serializeInput: async (_: unknown, fn: () => Promise<void>) => fn(),
    isGone: async () => status === 'dead',
    typeIn: async (text: string) => void typed.push({ id: row.id, text }),
    confirmSubmitted: async () => {},
    autoContinueState: () => ({}),
  };
  setLiveForTest(s);
  return s;
}
