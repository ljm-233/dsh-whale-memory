/**
 * 记忆备份：VACUUM INTO 快照 + 当场校验 + 轮转。
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, join, isAbsolute, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { openDb } from './db-open.mjs'

const dailySuffix = /^-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.db$/u
// Match generated daily/labelled files only; other files are not ours to rotate.
const publishedName = /^memory-(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[\w-]+-[0-9]+)(?:-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.db$/u
const canonicalDir = dir => {
  try { return realpathSync.native(dir) } catch { return resolve(dir) }
}
import { BACKUP_KEEP } from '../constants.mjs'

/** Published VACUUM snapshots are standalone files: inspect without touching sidecars. */
function verifySnapshot(path) {
  const stat = lstatSync(path)
  if (!stat.isFile()) return { ok:false, detail:'not-a-snapshot' }
  if (stat.size === 0) return { ok:false, corrupt:true, detail:'not-a-snapshot' }
  const url = pathToFileURL(path)
  url.searchParams.set('immutable','1')
  const copy = openDb(url.href, { readOnly:true, timeout:5000 })
  try {
    const verdict = String(Object.values(copy.prepare('PRAGMA integrity_check').get() ?? {})[0] ?? '')
    if (verdict !== 'ok') return { ok:false, corrupt:verdict !== '', detail:verdict }
    return { ok:true, entries:copy.prepare('SELECT COUNT(*) c FROM entries').get().c, bytes:stat.size }
  } finally { copy.close() }
}

function classifySnapshot(path) {
  try {
    const result = verifySnapshot(path)
    return result.ok ? 'verified' : result.corrupt === true ? 'corrupt' : 'unknown'
  } catch (error) {
    // SQLITE_CORRUPT / SQLITE_NOTADB, including extended result codes.
    // Missing schema, unavailable files and I/O errors are not corruption proof.
    const code = Number.isInteger(error?.errcode) ? error.errcode & 0xff : -1
    return code === 11 || code === 26 ? 'corrupt' : 'unknown'
  }
}

function snapshotIdentity(stat) {
  return stat.isFile() ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : null
}
const readSnapshotIdentity = path => snapshotIdentity(lstatSync(path, { bigint: true }))

/**
 * 造一对备份函数，绑到某一份记忆库上。
 *
 * @param {object} deps
 * @param {object} deps.db 记忆库
 * @param {string} deps.memoryDir 记忆目录
 * @param {Function} deps.cfgVal 读配置
 * @param {object} deps.config 插件配置
 * @param {Function} deps.bumpStat 计一次数
 * @param {Function} deps.dayKeyOf 本地日期键
 * @returns {{backupNow:Function, listBackups:Function, backupDir:Function, backupKeep:Function, backupEnabled:Function}}
 */
export function createBackup(deps) {
  const { db, memoryDir, cfgVal, config, bumpStat, dayKeyOf, backupOwner = '' } = deps

  const backupCfg = () => (config.backup && typeof config.backup === 'object' ? config.backup : {})
  const backupEnabled = () => cfgVal(backupCfg().enabled, true) !== false
  const backupKeep = () => Math.min(365, Math.max(1, cfgVal(backupCfg().keep, BACKUP_KEEP)))
  const backupDir = () => {
    const raw = String(cfgVal(backupCfg().dir, '') ?? '').trim()
    if (raw === '') return join(memoryDir, 'backups')
    // Old flat custom directories may contain several libraries' snapshots.
    // Never adopt or rotate them. This scopes new backups, not DB admission.
    const key = createHash('sha256').update(JSON.stringify([canonicalDir(memoryDir), backupOwner])).digest('hex')
    return join(isAbsolute(raw) ? raw : resolve(memoryDir, raw), 'store-' + key)
  }

  const snapshots = (dir, forRotation = false) => readdirSync(dir, { withFileTypes: true })
    .filter((entry) => forRotation ? publishedName.test(entry.name) : entry.isFile() && /^memory-.*\.db$/u.test(entry.name))
    .flatMap(({ name: file }) => {
      try {
        const path = join(dir,file)
        if (forRotation) {
          const stat = lstatSync(path, { bigint: true })
          return [{ file, at: Number(stat.mtimeNs) / 1e6, identity:snapshotIdentity(stat) }]
        }
        const stat = statSync(path)
        return [{ file, bytes: stat.size, at: stat.mtimeMs }]
      } catch { return forRotation ? [{ file, at: -Infinity, identity: null }] : [] }
    })
    .sort((a, b) => b.at - a.at || b.file.localeCompare(a.file))

  const backupNow = (opts = {}) => {
    if (!backupEnabled() && opts.force !== true) return { ok: false, reason: 'disabled' }

    const dir = backupDir()
    const day = dayKeyOf()
    const label = String(opts.label ?? '').replace(/[^\w-]/gu, '')
    const stem = label === '' ? `memory-${day}` : `memory-${label}-${Date.now()}`
    const target = join(dir, `${stem}.db`)
    let stage, path, entries, bytes
    let reason = 'prepare-failed'
    try {
      mkdirSync(dir, { recursive: true })
      const hasDailyTarget = label === '' && existsSync(target)
      const isUsable = file => {
        try { return verifySnapshot(file).ok } catch { return false }
      }
      const primaryUsable = hasDailyTarget && isUsable(target)
      if (label === '' && opts.force !== true) {
        if (primaryUsable) return { ok:false, reason:'already-today', path:target }
        const alternatives = snapshots(dir).filter(({file}) => file.startsWith(stem) && dailySuffix.test(file.slice(stem.length)))
        for (const {file} of alternatives.slice(0,8)) {
          const candidate = join(dir,file)
          if (isUsable(candidate)) return { ok:false, reason:'already-today', path:candidate }
        }
        if (hasDailyTarget || alternatives.length) return { ok:false, reason:'existing-backup-invalid', path:target }
      }

      // The staging directory is on the same filesystem and invisible to retention.
      stage = mkdtempSync(join(dir, '.whale-stage-'))
      const stagedPath = join(stage, 'snapshot.db')
      const sqlPath = stagedPath.replace(/\\/gu, '/').replace(/'/gu, "''")
      reason = 'vacuum-failed'
      db.exec(`VACUUM INTO '${sqlPath}'`)

      reason = 'verify-failed'
      const verified = verifySnapshot(stagedPath)
      if (!verified.ok) return { ok:false, reason:'integrity-failed', detail:verified.detail }
      entries = verified.entries
      bytes = verified.bytes

      // Only prune files observed before publishing this backup. The new copy
      // always occupies one retention slot, regardless of its filename or mtime.
      reason = 'publish-failed'
      const existing = snapshots(dir, true)
      path = existsSync(target) ? join(dir, `${stem}-${randomUUID()}.db`) : target
      renameSync(stagedPath, path)
      const older = existing.filter(({file}) => file !== basename(path))
      const keepOlder = Math.trunc(backupKeep() - 1)
      if (older.length > keepOlder) {
        // Publish first. Only confirmed corrupt copies can be excluded from
        // retention; if anything is inconclusive, retain all older copies.
        try {
          const unchanged = ({file, identity}) => identity !== null && readSnapshotIdentity(join(dir,file)) === identity
          const good = []
          const conclusive = older.every(entry => {
            if (!unchanged(entry)) return false
            const health = classifySnapshot(join(dir,entry.file))
            if (health === 'verified') good.push(entry)
            return health !== 'unknown'
          })
          if (conclusive && older.every(unchanged)) {
            for (const entry of good.slice(keepOlder)) {
              if (!unchanged(entry)) break
              try { rmSync(join(dir,entry.file)) } catch { /* keep extra copies when deletion fails */ }
            }
          }
        } catch { /* no rotation if a prior copy cannot be verified; new backup already published */ }
      }
    } catch (error) {
      return { ok: false, reason, detail: String(error?.message ?? error) }
    } finally {
      if (stage) try { rmSync(stage, { recursive: true, force: true }) } catch { /* leave unpublished staging isolated */ }
    }
    try { bumpStat('backup') } catch { /* statistics do not determine backup success */ }
    return { ok: true, path, bytes, entries }
  }

  const listBackups = () => {
    try { return snapshots(backupDir()) } catch { return [] }
  }

  return { backupNow, listBackups, backupDir, backupKeep, backupEnabled }
}
