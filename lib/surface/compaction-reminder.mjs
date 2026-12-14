import { recentVerifiedCompaction } from '../domain/compaction-handover.mjs'
import { HANDOVER_COMMAND } from './compaction-handover-command.mjs'

/** Only status for an already attached, explicitly allowed session. No catalog or DB. */
export function createCompactionReminder({ enabled, sessionIds, getSession }) {
  const bySession = new WeakMap()
  const allowed = id => {
    if (typeof id !== 'string' || !/^session-[a-f0-9-]{1,90}$/i.test(id) || enabled() !== true) return false
    const ids = sessionIds()
    return Array.isArray(ids) && ids.includes(id)
  }
  return async (id, signal, project) => {
    if (signal?.aborted || !allowed(id)) return null
    try {
      const session = getSession(id)
      if (!session || session.id !== id || !session.header
          || session.header.parentSession || session.header.origin || session.header.isSeeded) return null
      const seq = session.seq
      let read = bySession.get(session)
      if (read?.seq !== seq || !read) {
        read = { seq, result: recentVerifiedCompaction(session, HANDOVER_COMMAND) }
        bySession.set(session, read)
      }
      const event = await read.result
      if (signal?.aborted || !allowed(id) || getSession(id) !== session || session.seq !== seq
          || !event) return null
      // Reuse the same verified session revision for owner diagnostics.
      if (project) return project(session, event)
      return event.viewed ? null : event.seq
    } catch { return null }
  }
}
