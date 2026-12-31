import './old-browser';
import { readOffice } from './office';

addEventListener('message', async (e: MessageEvent) => {
  try {
    postMessage({ file: await readOffice(e.data.kind, e.data.bytes) });
  } catch (err: any) {
    postMessage({ error: err?.message || 'damaged' });
  }
});
