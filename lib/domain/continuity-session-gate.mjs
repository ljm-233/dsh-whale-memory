/** Per-read authorization for the original-store pilot. Host session metadata
 * must come from the trusted entry point, not from model arguments or text.
 * Unknown origins are denied. This module does not register an entry point. */
import { createHash } from 'node:crypto'
import { createLegacyContinuityReader } from './continuity-legacy-reader.mjs'

const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const instancePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const grantPattern = /^[0-9a-f]{64}$/u
const validText = (v,n=120) => typeof v==='string' && v.length>0 && v.length<=n && v.trim()===v

export function legacySessionPartition({profileKey,instanceId,space,relation,revision}) {
  return digest([digest([profileKey,instanceId]),space,'private',relation,revision])
}

export function createAuthorizedLegacyContinuity({
  db, profileKey, instanceId, checkStore, getHostSession, getPolicy, now,
}) {
  function resolveAccess(sessionId) {
    if (!profileKey || !instancePattern.test(instanceId??'') || checkStore() !== true) return null
    const host=getHostSession(sessionId)
    if (host?.id!==sessionId || host.kind!=='private' || host.signal?.aborted) return null
    const p=getPolicy()
    if (p?.enabled!==true || p.instanceId!==instanceId || !validText(p.space) || host.space!==p.space
        || !Array.isArray(p.approvedSessions) || p.approvedSessions.length>1000 || !p.approvedSessions.includes(sessionId)
        || !Array.isArray(p.bindings) || p.bindings.length>1000
        || !Array.isArray(p.grants) || p.grants.length>1000) return null
    const matches=p.bindings.filter(row=>row?.session===sessionId)
    if (matches.length!==1) return null
    const binding=matches[0]
    if (binding.kind!=='private' || binding.space!==p.space || !validText(binding.relation)
        || !validText(binding.revision)) return null
    return {
      kind:'private',space:p.space,
      partition:legacySessionPartition({profileKey,instanceId,space:p.space,relation:binding.relation,revision:binding.revision}),
      history:p.grants.filter(grant=>typeof grant==='string' && grantPattern.test(grant)),
      references:p.references,
    }
  }

  return (sessionId,query)=>{
    try {
      const access=resolveAccess(sessionId)
      if (!access) return []
      // Use the same policy snapshot for grants and references; never cache it
      // across calls. A retained callback is denied immediately on revocation.
      return createLegacyContinuityReader({db,resolveAccess:()=>access,readReferences:()=>access.references,now})(sessionId,query)
    } catch { return [] }
  }
}
