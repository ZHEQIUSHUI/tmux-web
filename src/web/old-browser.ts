// What pdf.js calls and older phones don't have (its "legacy" build leaves these out): Chrome before
// 119–128, Safari before 17.4–18. Imported first by the PDF view and again by its worker, which has
// globals of its own. Nothing is replaced where the browser has it.

const add = (o: any, name: string, value: (...a: any[]) => any) => {
  if (o && typeof o[name] !== 'function') Object.defineProperty(o, name, { value, writable: true, configurable: true });
};

add(Promise, 'withResolvers', function (this: PromiseConstructor) {
  let resolve: unknown, reject: unknown;
  const promise = new this((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
});
add(URL, 'parse', (url: string, base?: string) => {
  try {
    return new URL(url, base);
  } catch {
    return null;
  }
});
add(AbortSignal, 'any', (signals: Iterable<AbortSignal>) => {
  const c = new AbortController();
  for (const s of signals) {
    if (s.aborted) {
      c.abort(s.reason);
      break;
    }
    s.addEventListener('abort', () => c.abort(s.reason), { once: true, signal: c.signal });
  }
  return c.signal;
});
add(ArrayBuffer.prototype, 'transferToFixedLength', function (this: ArrayBuffer, size = this.byteLength) {
  const to = new Uint8Array(size);
  to.set(new Uint8Array(this, 0, Math.min(size, this.byteLength)));
  return to.buffer;
});
for (const C of [Response, Blob])
  add(C.prototype, 'bytes', async function (this: Response) {
    return new Uint8Array(await this.arrayBuffer());
  });
