// Review-only domain core: no database, model, or prompt integration.
const signals = new Map([
  ['今天想安静一会儿', { kind: 'quiet', text: '对方刚才想安静一会儿' }],
  ['想缓一缓', { kind: 'pause', text: '对方刚才想缓一缓' }],
  ['想聊点轻松的', { kind: 'light', text: '对方刚才想聊点轻松的' }],
])
const lifetime = 30 * 60_000
const capacity = 256
const id = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 256
const keyFor = access => access?.authorized === true && access.visibility === 'private' &&
  [access.instanceId, access.scopeId, access.sessionId].every(id)
  ? JSON.stringify([access.instanceId, access.scopeId, access.sessionId]) : null

// Only a trusted host should create access and provenance objects from the inbound turn.
export function createInteractionCues({ now = Date.now } = {}) {
  let mode = 'off'
  const cues = new Map()

  function configure({ enabled = false, mode: next = 'panel' } = {}) {
    mode = enabled === true && (next === 'panel' || next === 'tone') ? next : 'off'
    if (mode === 'off') cues.clear()
  }

  function clear(access) {
    const key = keyFor(access)
    return key !== null && cues.delete(key)
  }

  function record(access, event) {
    const key = keyFor(access)
    if (mode === 'off' || key === null || event?.provenance !== 'current-user-message' ||
        !id(event.messageId) || typeof event.text !== 'string' || event.text.length > 100) return false
    const text = event.text.trim().replace(/[。！!]$/u, '')
    if (text === '清除互动线索') return clear(access)
    const signal = signals.get(text)
    const at = now()
    if (!signal || !Number.isSafeInteger(at)) return false
    cues.delete(key)
    cues.set(key, { kind: signal.kind, text: signal.text, messageId: event.messageId, at })
    if (cues.size > capacity) cues.delete(cues.keys().next().value)
    return true
  }

  function inspect(access) {
    const key = keyFor(access)
    const item = key === null ? null : cues.get(key)
    if (!item) return null
    const time = now()
    if (!Number.isSafeInteger(time) || time < item.at || time - item.at >= lifetime) {
      cues.delete(key)
      return null
    }
    return { ...item, expiresAt: item.at + lifetime }
  }

  function hint(access, { social = false, explicitFormat = false } = {}) {
    if (mode !== 'tone' || social !== true || explicitFormat !== false) return ''
    const item = inspect(access)
    return item ? `互动线索（可忽略）：${item.text}。以当前请求为准。` : ''
  }

  return { configure, clear, record, inspect, hint }
}
