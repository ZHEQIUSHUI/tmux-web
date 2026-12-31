// What went wrong while a part of the page was drawn, in words that can be put in a screenshot: what kind of error and
// where in our code. Never what the data was: some errors quote it.

/** Written by the browser itself, and naming only pieces of the code. */
const KNOWN = [
  /^Cannot (read|set) propert(y|ies) (of|'[^']*' of) (undefined|null)( \((reading|setting) '[^']*'\))?$/,
  /^[\w$.()[\]?]+ is not (a function|a constructor|defined|iterable)$/,
  /^(undefined|null) is not (an object|a function|a constructor|iterable) ?\(?(evaluating|near) '[^'"]*'\)?$/,
  /^Can't find variable: [\w$]+$/,
  /^[\w$.()[\]?]+ is (undefined|null)$/,
  /^Maximum call stack size exceeded\.?$/,
  /^Invalid (time value|array length|date)$/i,
];

/** `TypeError: Cannot read properties of undefined (reading 'map')`, then `at P (main-ABC.js:1:2345)` for each step. */
export function tellFault(e: unknown): string {
  const err = (e && typeof e === 'object' ? e : {}) as { name?: unknown; message?: unknown; stack?: unknown };
  const name = typeof err.name === 'string' && /^\w{1,40}$/.test(err.name) ? err.name : '错误';
  const said = typeof err.message === 'string' ? err.message : '';
  const what = KNOWN.some((k) => k.test(said)) ? `${name}: ${said}` : `${name}（原话可能带有内容，没有显示）`;
  const at: string[] = [];
  // (Chrome puts the message above the steps; it may have several lines)
  const steps = typeof err.stack === 'string' ? err.stack.replace(said, '') : '';
  for (const line of steps.split('\n')) {
    // Chrome: `    at fn (https://host/_tw/assets/x.js:1:2)`; Safari and Firefox: `fn@https://host/_tw/assets/x.js:1:2`
    const m = /^\s*(?:at (?:(?:async |new )*([\w$.]+) [^(]*\(|)|([\w$.]*)@)(?:https?|capacitor|file):\/\/\S*\/([\w.-]+\.m?js):(\d+):(\d+)\)?$/.exec(line);
    if (m) at.push(`${m[1] || m[2] || ''} ${m[3]}:${m[4]}:${m[5]}`.trim());
    if (at.length === 6) break;
  }
  return [what, ...at].join('\n');
}
