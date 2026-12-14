/** Opt-in coordination for existing memory libraries on a trusted local disk.
 * This is NOT a store-owner check or a connection-to-file attestation.
 */
import { lstatSync, realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { openDb } from './db-open.mjs'
import { acquireStoreWriterLease } from './store-writer-lease.mjs'

export const memoryWriterLeaseDir = () => process.env.WHALE_MEMORY_WRITER_LEASE_DIR

const error = code => Object.assign(new Error('Memory writer coordination: ' + code), { code })
function targetOf(path) {
  try {
    const canonical = realpathSync.native(path)
    const entry = lstatSync(canonical, { bigint:true })
    return entry.isFile() && entry.nlink === 1n && entry.ino !== 0n
      ? {canonical,deviceId:String(entry.dev),fileId:String(entry.ino)} : null
  } catch { return null }
}
const sameTarget = (a,b) => a && b &&
  a.canonical === b.canonical && a.deviceId === b.deviceId && a.fileId === b.fileId

export function openMemoryWriterDb(path, options = {}) {
  const lockDir = options.lockDir ?? memoryWriterLeaseDir()
  if (options.readOnly === true || lockDir === undefined) return openDb(path, options)
  const target = targetOf(path)
  if (!target) throw error('WHALE_WRITER_TARGET_UNAVAILABLE')
  const lease = acquireStoreWriterLease({ lockDir, identity:target })
  if (lease.status !== 'held') throw error(lease.status === 'busy' ? 'WHALE_WRITER_BUSY' : 'WHALE_WRITER_LEASE_UNAVAILABLE')
  let db, closeDb
  try {
    if (!lease.isHeld() || !sameTarget(target, targetOf(path))) throw error('WHALE_WRITER_TARGET_CHANGED')
    const uri = pathToFileURL(target.canonical)
    uri.searchParams.set('mode','rw') // Never create an empty replacement.
    db = openDb(uri.href,options)
    closeDb = db.close.bind(db)
    if (!lease.isHeld() || !sameTarget(target, targetOf(path))) throw error('WHALE_WRITER_TARGET_CHANGED')
  } catch (cause) {
    try { closeDb?.() } catch {
      lease.retain()
      throw error('WHALE_WRITER_CLOSE_FAILED')
    }
    if (!lease.release()) throw error('WHALE_WRITER_LEASE_CLEANUP_FAILED')
    throw typeof cause?.code === 'string' && cause.code.startsWith('WHALE_WRITER_')
      ? cause : error('WHALE_WRITER_OPEN_FAILED')
  }

  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    process.off('exit',onExit)
    try { closeDb() } catch {
      lease.retain()
      throw error('WHALE_WRITER_CLOSE_FAILED')
    }
    if (!lease.release()) throw error('WHALE_WRITER_LEASE_CLEANUP_FAILED')
  }
  const onExit = () => {
    try { close() } catch {
      console.error('[whale-memory] writer cleanup failed; claim retained where possible')
      if (!process.exitCode) process.exitCode = 1
    }
  }
  Object.defineProperties(db,{ close:{value:close}, [Symbol.dispose]:{value:close} })
  process.once('exit',onExit)
  return db
}
