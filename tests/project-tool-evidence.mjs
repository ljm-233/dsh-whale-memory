// Verify the text that actually crossed the tool-result wire boundary.
// The Messages tool_result content is a string or a list of content blocks.
export function hasProjectToolEvidence(content, required, gitRoot) {
  const texts = typeof content === 'string' ? [content] : Array.isArray(content)
    ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text)
    : []
  // The fixed fixture command prints these three values on their own lines.
  // Treat each text block as its own text; never reconstruct split lines or inspect metadata.
  const lines = new Set(texts.flatMap(text => text.split(/\r?\n/)))
  return required.every(marker => texts.some(text => text.includes(marker)))
    && [gitRoot, 'tracked.txt', 'UNTRACKED_OK'].every(line => lines.has(line))
}
