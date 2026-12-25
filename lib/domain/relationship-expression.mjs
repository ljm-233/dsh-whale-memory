// Review-only domain core. Keep categorical samples, never reply or request text.
const choices = new Set(['off', 'auto', 'brief', 'reflective'])
const suggestions = Object.freeze({
  brief: '可以简洁一点，也可以留白',
  reflective: '如果合适，可以多展开一点',
})
const maxRelationships = 256
const maxSamples = 64
const lifetime = 30 * 86400_000
const id = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 256

function scopeFor(access) {
  if (access?.authorized !== true || access.visibility !== 'private' ||
      ![access.instanceId, access.relationshipId, access.sessionId].every(id) ||
      !Array.isArray(access.authorizedSessionIds) ||
      !access.authorizedSessionIds.includes(access.sessionId)) return null
  return JSON.stringify([access.instanceId, access.relationshipId])
}

function measure(content) {
  if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text' ||
      typeof content[0]?.text !== 'string' || content[0].text.length > 440) return null
  const text = content[0].text.trim()
  if (!text || /[\r\n`#*|{}<>「」“”"]|^[-+>\d]|https?:|按要求|格式|指令/u.test(text)) return null
  const length = Array.from(text).length
  return length <= 25 ? 'brief' : length >= 60 && length <= 220 ? 'reflective' : null
}

// The host supplies trusted authorization and eligibility facts, not values from model output.
export function createRelationshipExpression({ now = Date.now } = {}) {
  const relationships = new Map()
  let enabled = false

  function configure({ enabled: next = false } = {}) {
    enabled = next === true
    if (!enabled) relationships.clear()
  }

  function clear(access) {
    const key = scopeFor(access)
    return key !== null && relationships.delete(key)
  }

  function setChoice(access, choice) {
    const key = scopeFor(access)
    if (key === null || !choices.has(choice)) return false
    if (choice === 'off') return clear(access)
    if (!enabled) return false
    relationships.delete(key)
    relationships.set(key, { mode: choice, selectedBySession: access.sessionId, samples: new Map() })
    if (relationships.size > maxRelationships) relationships.delete(relationships.keys().next().value)
    return true
  }

  function revokeSession(access, sessionId) {
    const key = scopeFor(access)
    if (key === null || !id(sessionId)) return false
    const relationship = relationships.get(key)
    if (!relationship) return false
    if (relationship.selectedBySession === sessionId) return relationships.delete(key)
    return relationship.samples.delete(sessionId)
  }

  function active(access) {
    const key = enabled ? scopeFor(access) : null
    if (key === null) return null
    const item = relationships.get(key)
    if (!item) return null
    const members = new Set(access.authorizedSessionIds)
    if (!members.has(item.selectedBySession)) {
      relationships.delete(key)
      return null
    }
    const time = now()
    for (const [session, sample] of item.samples) {
      if (!members.has(session) || !Number.isSafeInteger(time) || time < sample.at || time - sample.at >= lifetime) {
        item.samples.delete(session)
      }
    }
    return item
  }

  function inspect(access) {
    const item = active(access)
    if (!item) return null
    if (item.mode !== 'auto') return { mode: item.mode, tendency: item.mode, samples: 0 }
    const count = { brief: 0, reflective: 0 }
    for (const sample of item.samples.values()) count[sample.vote]++
    const total = item.samples.size
    const tendency = ['brief', 'reflective'].find(vote => count[vote] >= 3 && count[vote] * 4 >= total * 3) ?? null
    return { mode: 'auto', tendency, samples: total }
  }

  function sample(access, turn) {
    if (turn?.provenance !== 'current-assistant-reply' || turn.social !== true ||
        turn.guided !== false || turn.toolsUsed !== false || turn.hintShown !== false ||
        turn.explicitFormat !== false || turn.explicitInstanceStyle !== false) return false
    const item = active(access)
    if (item?.mode !== 'auto' || item.samples.has(access.sessionId)) return false
    const vote = measure(turn.content)
    const at = now()
    if (!vote || !Number.isSafeInteger(at)) return false
    item.samples.set(access.sessionId, { vote, at })
    if (item.samples.size > maxSamples) item.samples.delete(item.samples.keys().next().value)
    return true
  }

  function hint(access, { social = false, explicitFormat = false, explicitInstanceStyle = false } = {}) {
    if (social !== true || explicitFormat !== false || explicitInstanceStyle !== false) return ''
    const tendency = inspect(access)?.tendency
    return tendency ? `表达倾向（可忽略）：${suggestions[tendency]}。以当前请求和任务要求为准。` : ''
  }

  return { configure, clear, setChoice, revokeSession, inspect, sample, hint }
}
