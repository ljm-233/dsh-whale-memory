/** Read explicitly approved references from the already-open original store.
 * The caller must resolve trusted session access for every read. This is not
 * an admission system, a migration, or a model-facing tool. */
import { createHash } from 'node:crypto'

const categories = new Set(['experience','fact','preference','commitment'])
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex')
export const legacyRowDigest = ({id,space,t,u}) => digest([id,space,t,u])
export const legacyReferenceGrant = (partition,category,rowDigest) => digest([partition,category,rowDigest])

export function createLegacyContinuityReader({db, resolveAccess, readReferences, now = Date.now}) {
  return (sessionId,{keyword='',resume=false}={}) => {
    try {
      if (typeof sessionId !== 'string' || !sessionId) return []
      const access = resolveAccess(sessionId)
      if (access?.kind !== 'private' || typeof access.partition !== 'string' || !access.partition
          || typeof access.space !== 'string' || !access.space || !Array.isArray(access.history)
          || access.history.length === 0 || access.history.length > 1000) return []
      if (typeof keyword !== 'string') return []
      const term = keyword.trim()
      if (!resume && (!term || term.length > 120)) return []
      const references = readReferences()
      if (!Array.isArray(references) || references.length > 1000) return []
      const grants = new Set(access.history)
      const selected = references.filter(ref=>ref && ref.partition===access.partition && grants.has(ref.grant))
      if (selected.length === 0 || selected.length > 200) return []
      const rowById = db.prepare('SELECT id,u,t,space FROM entries WHERE id=? AND space=?')
      const at=now()
      if (!Number.isFinite(at)) return []
      const rows=[]
      const seen=new Set()
      for (const ref of selected) {
        if (!Number.isSafeInteger(ref.id) || ref.id<1 || seen.has(ref.id) || !categories.has(ref.category)
            || (resume && ref.category!=='commitment')) continue
        const row=rowById.get(ref.id,access.space)
        if (!row || !Number.isSafeInteger(row.t) || row.t>at || typeof row.u!=='string'
            || !row.u.trim() || row.u.length>1000 || /<dsh_im_|<@/iu.test(row.u)
            || (!resume && !row.u.includes(term))) continue
        const hash=legacyRowDigest(row)
        if (hash!==ref.rowDigest || ref.grant!==legacyReferenceGrant(access.partition,ref.category,hash)) continue
        seen.add(row.id)
        rows.push({id:'旧库#'+row.id,category:ref.category,u:row.u,t:row.t,
          citation:'旧库 entries#'+row.id+' · 明确批准'})
      }
      return rows.sort((a,b)=>b.t-a.t).slice(0,resume?1:2)
    } catch { return [] }
  }
}
