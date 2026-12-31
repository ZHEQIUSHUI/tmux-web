// How much of a plan is left: said, drawn and colored the same wherever it shows (the bar over the chat, the
// agent's panel, the member board). Claude and Codex count what is used, AGY what is left.

/** percent left, of percent used */
export const leftOf = (used: number) => Math.max(0, Math.min(100, Math.round(100 - used)));

/** little left: hi (red) */
export const leftLevel = (left: number) => (left <= 10 ? 'hi' : left <= 30 ? 'mid' : 'lo');
