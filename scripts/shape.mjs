import { createHash } from 'node:crypto';
import fs from 'node:fs';

/** Changes whenever src/web/api.ts does, where the shapes of all answers are written down: what the page has kept of older ones is then dropped. */
export const shape = (file = 'src/web/api.ts') => createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 10);
