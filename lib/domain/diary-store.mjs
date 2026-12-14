import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const denied = reason => () => ({ reason, token: '' })

// SQLite arbitrates one owner even across processes opening the same file via
// different names. Canonical location in the token prevents cloning the
// profile and DB together into a different location from inheriting consent.
export function bindDiaryStore({ db, dbPath, profileDir, instanceId, custom, allowCustom }) {
  if (!profileDir || !instanceId) return denied('profile-unavailable')
  if (custom && !allowCustom) return denied('custom-store-not-confirmed')
  try {
    const profile = realpathSync(profileDir)
    const file = realpathSync(dbPath)
    const main = db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')
    if (!main?.file || realpathSync(main.file) !== file) return denied('store-handle-mismatch')
    if (!custom && file !== join(profile, 'whale-memory', 'memory.db')) return denied('unexpected-default-store')
    const start = statSync(file, { bigint: true })
    if (!start.isFile() || start.nlink !== 1n || start.ino === 0n) return denied('store-identity-unverified')
    const token = digest([instanceId, profile, file])
    const key = 'diaryStoreOwnerV1'
    const lookup = db.prepare('SELECT v FROM meta WHERE k=?')
    // Don't adopt provenance from an experimental or restored unbound store.
    // Released 0.29.0 legacy diaries have a separate table and are untouched.
    db.prepare(`INSERT OR IGNORE INTO meta(k,v) SELECT ?,?
      WHERE NOT EXISTS (SELECT 1 FROM diary_entry_source)
      AND NOT EXISTS (SELECT 1 FROM scoped_diary)`).run(key, token)
    if (lookup.get(key)?.v !== token) return denied('store-owner-unverified')
    return () => {
      try {
        const current = statSync(dbPath, { bigint: true })
        if (current.dev !== start.dev || current.ino !== start.ino || current.nlink !== 1n ||
            realpathSync(dbPath) !== file || realpathSync(profileDir) !== profile) {
          return { reason: 'store-changed', token: '' }
        }
        if (lookup.get(key)?.v !== token) return { reason: 'store-owner-unverified', token: '' }
        return { reason: 'ready', token }
      } catch { return { reason: 'store-identity-unverified', token: '' } }
    }
  } catch { return denied('store-identity-unverified') }
}
