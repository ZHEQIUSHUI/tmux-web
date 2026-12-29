/** Longer than this goes to the agent as a file instead of filling the message box. */
export const DOC_INLINE = 4000;

/** How a document reads inside a message: its title says what it is. */
export const docText = (d: { title: string; content: string }) => (d.content.includes('\n') ? `【${d.title}】\n${d.content}\n` : `${d.title}：${d.content}`);
