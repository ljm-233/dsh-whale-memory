/** Owner-run lookup of explicitly registered work documents. No file-body reads. */
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

export const maxPurposeCatalogBytes = 128 * 1024
const caps = { scopes: 8, entries: 320, labels: 8, depth: 10, candidates: 12 }
const sensitive = /^(?:diar(?:y|ies)|journals?|private|secrets?|logs?|backups?|archives?)(?:[._ -]|$)|日记|日記|日志|日誌|私密|私有|隐私|隱私|备份|備份/u
const device = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/u
const label = value => typeof value === 'string'
  ? value.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ')
  : ''
const pathKey = value => process.platform === 'win32' ? value.toLowerCase() : value

function workPath(value) {
  if (typeof value !== 'string' || value.length > 320) return null
  const parts = value.split('/')
  if (parts.length > caps.depth || parts.some(part => {
    const safe = part.normalize('NFKC').toLowerCase()
    return !safe || safe.startsWith('.') || /^[ ]|[ .]$/u.test(safe) ||
      /[/\\:*?"<>|\p{Cc}\p{Cf}]/u.test(safe) || sensitive.test(safe) || device.test(safe)
  })) return null
  return parts
}

function verifyPath(root, parts) {
  let path = root
  try {
    for (const [i, part] of parts.entries()) {
      path = join(path, part)
      const stat = lstatSync(path)
      const expected = i < parts.length - 1 ? stat.isDirectory() : stat.isFile() && stat.nlink === 1
      // lstat never follows a final symlink; a canonical path mismatch fails closed.
      if (!expected || pathKey(realpathSync.native(path)) !== pathKey(path)) return false
    }
    return true
  } catch {
    return false
  }
}

export function previewWorkFilePurpose({ root, scopes, catalog, query } = {}) {
  const q = label(query)
  if (typeof root !== 'string' || !isAbsolute(root)) throw new TypeError('Provide an absolute workspace root')
  if (typeof query !== 'string' || query.length > 120 || [...q].length < 2 || /[\p{Cc}\p{Cf}]/u.test(q)) {
    throw new TypeError('Provide a purpose phrase (2–120 characters)')
  }
  if (!Array.isArray(scopes) || !scopes.length || scopes.length > caps.scopes) {
    throw new TypeError('Provide up to 8 explicit work subdirectories')
  }
  const scopePaths = scopes.map(scope => workPath(scope)?.join('/'))
  if (scopePaths.some(scope => !scope)) throw new TypeError('Invalid or protected work subdirectory')

  if (!Array.isArray(catalog) || catalog.length > caps.entries) throw new TypeError('Expected a catalog of up to 320 entries')
  const seen = new Set()
  const matches = []
  for (const entry of catalog) {
    const parts = workPath(entry?.path)
    const purposes = entry?.purposes
    if (!parts || !/\.(md|txt)$/iu.test(parts.at(-1)) ||
      !scopePaths.some(scope => pathKey(entry.path).startsWith(pathKey(scope) + '/')) ||
      seen.has(pathKey(entry.path))) {
      throw new TypeError('Catalog contains an invalid, duplicate, protected or out-of-scope path')
    }
    if (!Array.isArray(purposes) || !purposes.length || purposes.length > caps.labels ||
      purposes.some(value => typeof value !== 'string' || value.length > 120 ||
        [...label(value)].length < 2 || /[\p{Cc}\p{Cf}]/u.test(label(value)))) {
      throw new TypeError('Catalog entries must have 1–8 short purpose labels')
    }
    seen.add(pathKey(entry.path))
    if (purposes.some(purpose => label(purpose).includes(q))) matches.push(entry.path)
  }

  const result = { status: 'not-found', matched: matches.length, candidates: [], truncated: false }
  if (!matches.length) return result

  const base = resolve(root)
  try {
    if (!lstatSync(base).isDirectory() || pathKey(realpathSync.native(base)) !== pathKey(base)) throw new Error()
  } catch {
    return { ...result, status: 'root-unavailable' }
  }
  result.truncated = matches.length > caps.candidates
  result.candidates = matches.sort().slice(0, caps.candidates).map(path => ({
    path,
    available: verifyPath(base, path.split('/')),
  }))
  result.status = matches.length > 1 ? 'multiple' : result.candidates[0].available ? 'single' : 'unavailable'
  return result
}
