/** A worker script, bundled beside the page under its own hashed name (see build.mjs); relative to it. */
declare module 'worker:*' {
  const url: string;
  export default url;
}
declare module 'pdfjs-dist/legacy/build/pdf.worker.mjs' {
  export const WorkerMessageHandler: unknown;
}
