/**
 * Cross-process coordination for cooperating writers on a trusted local disk.
 * Not a physical SQLite handle proof. Never use this to stand in for the host
 * adapter's openGuardedExisting / isGuardHeld guarantees.
 */
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, openSync, realpathSync, unlinkSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const decimal = /^(?:0|[1-9][0-9]{0,39})$/
const keyOf = identity => {
  const { deviceId, fileId } = identity ?? {}
  if (typeof deviceId !== 'string' || typeof fileId !== 'string' ||
      !decimal.test(deviceId) || !decimal.test(fileId) || fileId === '0') return null
  return createHash('sha256').update(deviceId + ':' + fileId).digest('hex')
}

/** lockDir is pre-provisioned, canonical and shared by every cooperating writer. */
export function acquireStoreWriterLease({ lockDir, identity }) {
  const key = keyOf(identity)
  if (!key || typeof lockDir !== 'string' || !isAbsolute(lockDir)) return { status: 'unavailable' }
  let file, fd, made
  try {
    if (realpathSync.native(lockDir) !== lockDir || !lstatSync(lockDir).isDirectory()) return { status: 'unavailable' }
    file = join(lockDir, key + '.lease')
    try { fd = openSync(file, 'wx', 0o600) }
    catch (error) { return { status: error.code === 'EEXIST' ? 'busy' : 'unavailable' } }
    made = fstatSync(fd, { bigint:true })
    if (!made.isFile() || made.ino === 0n || made.nlink !== 1n) throw new Error('unverified lease')
  } catch {
    if (fd !== undefined) try { closeSync(fd) } catch { /* retain the claim on uncertainty */ }
    return { status: 'unavailable' }
  }
  const same = () => {
    try {
      const observed = lstatSync(file, { bigint:true })
      return observed.isFile() && observed.nlink === 1n && observed.dev === made.dev &&
        observed.ino === made.ino && observed.ctimeNs === made.ctimeNs
    } catch { return false }
  }
  let held = true
  return {
    status: 'held',
    isHeld: () => held && same(),
    // Never reclaim another process's claim, even if the former writer crashed.
    release() {
      if (!held) return false
      held = false
      try {
        closeSync(fd)
        if (!same()) return false
        unlinkSync(file)
        return true
      } catch { return false }
    },
    // Keep the marker if the host could not prove the database is closed.
    retain() {
      if (!held) return
      held = false
      try { closeSync(fd) } catch { /* do not remove marker */ }
    },
  }
}
