import { recentVerifiedCompaction } from '../domain/compaction-handover.mjs'
import { HANDOVER_COMMAND } from './compaction-handover-command.mjs'

/** Only status for an already attached, explicitly allowed session. No catalog or DB. */
export function createCompactionReminder({ enabled, sessionIds, getSession }) {
  const bySession = new WeakMap()
  const eligible = header => header && typeof header === 'object' && !Array.isArray(header)
    && !header.parentSession && !header.origin && !header.isSeeded
  // DSH volatile arrays are immutable snapshots. A later grant of the same
  // IDs is not the grant under which the pending read started.
  const captureAccess = (id, signal) => {
    try {
      if (signal?.aborted || typeof id !== 'string' || !/^session-[a-f0-9-]{1,90}$/i.test(id)
          || enabled() !== true) return null
      const grant = sessionIds()
      if (!Array.isArray(grant) || !Object.isFrozen(grant) || !grant.includes(id)) return null
      const session = getSession(id)
      const header = session?.header
      const seq = session?.seq
      if (session?.id !== id || !eligible(header) || !Number.isSafeInteger(seq) || seq < 0) return null
      const isCurrent = () => {
        try {
          return !signal?.aborted && enabled() === true && sessionIds() === grant
            && getSession(id) === session && session.id === id && session.header === header
            && eligible(header) && session.seq === seq
        } catch { return false }
      }
      return { session, seq, isCurrent }
    } catch { return null }
  }

  const readReminder = async (id, signal, project) => {
    const access = captureAccess(id, signal)
    if (!access) return null
    const { session, seq, isCurrent } = access
    try {
      let read = bySession.get(session)
      if (read?.seq !== seq || !read) {
        read = { seq, result: recentVerifiedCompaction(session, HANDOVER_COMMAND) }
        bySession.set(session, read)
      }
      const event = await read.result
      if (!event || !isCurrent()) return null
      // Reuse the same verified session revision for owner diagnostics.
      if (project) return project(session, event)
      return event.viewed ? null : event.seq
    } catch { return null }
  }

  // HTTP adds its own await. Recheck the original access again at response commit.
  return Object.assign(readReminder, { captureAccess })
}
