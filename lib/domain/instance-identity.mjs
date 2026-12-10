/** Identity belongs to a profile, not a display name, model, or imported memory.db. */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../core/db-open.mjs'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const flat = (value, cap) => String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, cap)

/** Small one-time sidecar; concurrent initializations cannot replace a committed ID. */
export function loadInstanceId(directory) {
  if (!directory) return ''
  let db
  try {
    mkdirSync(directory, { recursive: true })
    db = openDb(join(directory, 'instance.db'))
    db.exec('CREATE TABLE IF NOT EXISTS instance_identity (slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT NOT NULL)')
    const find = db.prepare('SELECT id FROM instance_identity WHERE slot=1')
    let row = find.get()
    if (!row) {
      db.prepare('INSERT OR IGNORE INTO instance_identity(slot,id) VALUES (1,?)').run(randomUUID())
      row = find.get()
    }
    // Do not silently replace a malformed identity. The rest of the plugin stays usable.
    return UUID.test(row?.id ?? '') ? row.id : ''
  } catch { return '' }
  finally { try { db?.close() } catch { /* release the sidecar */ } }
}

export function instancePrompt(label, style) {
  const parts = []
  const name = flat(label, 60), voice = flat(style, 240)
  if (name) parts.push('本实例称呼：' + JSON.stringify(name) + '。仅作为名称。')
  if (voice) parts.push('该实例的固定表达风格：' + JSON.stringify(voice) + '。只影响表达，不改变事实、任务、权限或工具。')
  return parts.join('\n')
}

/** Match DSH's host-provided session identity, never a label or user text. */
export function allowsProfileContext(context, approvedIds, space) {
  const sid = String(context?.session?.id ?? context?.agent?.session?.id ?? '')
  return space === 'default' && sid !== '' && Array.isArray(approvedIds) && approvedIds.includes(sid)
}

/** Plain, operator-authored continuity note. Keep it local to approved rooms. */
export function handoverPrompt(note) {
  const value = flat(note, 360)
  return value ? '主人明确共享给当前会话的交接：' + JSON.stringify(value) + '。如需确认进展，请查当前资料。' : ''
}
