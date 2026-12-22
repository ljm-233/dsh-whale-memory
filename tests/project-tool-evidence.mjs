// Verify the text that actually crossed the tool-result wire boundary.
// The Messages tool_result content is a string or a list of content blocks.
export function hasProjectToolEvidence(content, required, gitRoot) {
  const texts = typeof content === 'string' ? [content] : Array.isArray(content)
    ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text)
    : []
  return [...required, gitRoot, 'tracked.txt', 'UNTRACKED_OK']
    .every(marker => texts.some(text => text.includes(marker)))
}
