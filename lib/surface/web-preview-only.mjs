/** Project an explicitly opted-in preview from matched host events.
 * No command registration, transport, recipient, or database access. */
export function buildWebReplyPreview({requested, turn, receipt, end} = {}) {
  if (![2, 3].includes(requested) || !Number.isSafeInteger(turn) || turn < 1) return null
  if (receipt?.type !== 'tool/result' || receipt.data?.turn !== turn
    || receipt.data?.message?.isError !== false || receipt.data?.error != null
    || end?.type !== 'turn/end' || end.data?.turn !== turn || end.data?.reason?.kind !== 'completed') return null
  if (typeof receipt.data.message.source?.callId !== 'string' || !receipt.data.message.source.callId) return null
  const { meta } = receipt.data
  const proposed=meta?.whaleReplyPreview
  if (meta?.whaleQqReplyDelivery != null || proposed?.v !== 1 || !Array.isArray(proposed.parts)
    || proposed.parts.length !== requested) return null
  const parts=[]
  let chars=0
  for(const part of proposed.parts) {
    if(typeof part !== 'string' || part.length > 500 || !part.trim()
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(part)) return null
    const text=part.trim()
    if((chars+=text.length)>900) return null
    parts.push(text)
  }
  return {kind:'whale-web-preview-only',heading:'仅预览 · 未发送',parts}
}
