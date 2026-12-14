/** Owner-run, filename-only preview. Never a model tool or background scan. */
import { lstatSync, opendirSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const LIMITS = Object.freeze({ entries: 4000, depth: 8, matches: 12 })
const protectedName = /^(?:diar(?:y|ies)|journals?|private|secrets?|logs?|backups?|archives?)(?:[._ -]|$)|日记|日誌|日志|私密|私有|隐私|隱私|备份|備份/iu
const fileType = /\.(?:md|txt)$/iu
const validPart = part => part && !part.startsWith('.') && !/[ .]$/u.test(part) &&
  !/[:*?"<>|\u0000-\u001f\u007f]/u.test(part) && !protectedName.test(part)
const segments = value => {
  if (typeof value !== 'string' || !value || value.length > 320) return null
  const parts = value.split(/[/\\]/u)
  return parts.every(validPart) ? parts : null
}
const keyOf = value => {
  const nfc = value.normalize('NFC')
  return process.platform === 'win32' ? nfc.toLowerCase() : nfc
}
const matchesName = (a,b) => keyOf(a) === keyOf(b)
const isUnder = (a,b) => keyOf(a) === keyOf(b) || keyOf(a).startsWith(keyOf(b)+'/')

function checkedDirectory(root, parts) {
  let area = root
  for (const part of parts) {
    area = join(area, part)
    if (!lstatSync(area).isDirectory()) return null
  }
  return realpathSync.native(area) === area ? area : null
}

export function previewWorkFile({ root, scopes, name, previous, limits = {} } = {}) {
  if (typeof root !== 'string' || !isAbsolute(root)) throw new TypeError('root must be absolute')
  if (!Array.isArray(scopes) || !scopes.length || scopes.length > 8) throw new TypeError('provide 1–8 explicit work subdirectories')
  const roots = scopes.map(value => segments(value)?.join('/'))
  if (roots.some(x=>!x) || roots.some((x,i)=>roots.some((y,j)=>i!==j && isUnder(x,y)))) {
    throw new TypeError('work subdirectories must be distinct and nonoverlapping')
  }
  const requested = segments(name)
  if (requested?.length !== 1 || !fileType.test(name)) throw new TypeError('provide an allowed .md or .txt basename')
  const expected = previous === undefined ? null : segments(previous)
  if (previous !== undefined && (!expected || !matchesName(expected.at(-1),name))) {
    throw new TypeError('previous path must be relative and name the same file')
  }
  const budget = Object.fromEntries(Object.entries(LIMITS).map(([key,max]) => {
    const value = limits[key]
    return [key, Number.isInteger(value) && value >= 0 ? Math.min(max,value) : max]
  }))
  const result = { status:'incomplete', complete:false, candidates:[], examined:0, limits:budget, reasons:[] }
  let base
  try {
    base = realpathSync.native(root)
    if (!lstatSync(base).isDirectory()) throw new Error()
  } catch { return {...result,reasons:['root-unavailable']} }

  let slots = 0, total = 0
  const issues = new Set()
  function walk(relative, depth, selected = false) {
    if (slots >= budget.entries) { issues.add('entry-budget'); return }
    if (depth > budget.depth) { issues.add('depth-budget'); return }
    const parts = relative.split('/')
    let dir
    try {
      const path = checkedDirectory(base, parts)
      if (!path) { if (selected) issues.add('scope-unavailable'); return }
      dir = opendirSync(path, {bufferSize:16})
      while (slots < budget.entries) {
        const entry = dir.readSync()
        if (!entry) return
        ++slots
        if (!validPart(entry.name) || entry.isSymbolicLink()) continue
        const child = relative+'/'+entry.name
        if (entry.isDirectory()) { walk(child,depth+1); continue }
        if (!entry.isFile() || !matchesName(entry.name,name)) continue
        // Verify the exact candidate with metadata only; a file isn't opened.
        try {
          const next = join(path,entry.name)
          const info = lstatSync(next,{bigint:true})
          if (!info.isFile() || info.nlink !== 1n || realpathSync.native(next) !== next) continue
          ++total
          // Keep output deterministic regardless of traversal order.
          result.candidates.push(child)
          result.candidates.sort()
          if(result.candidates.length > budget.matches) result.candidates.pop()
        } catch { issues.add('candidate-unavailable') }
      }
      issues.add('entry-budget')
    } catch { issues.add(selected ? 'scope-unavailable' : 'directory-unavailable') }
    finally { dir?.closeSync() }
  }
  for (const scope of roots) walk(scope,0,true)
  result.examined = slots
  if (total > budget.matches) issues.add('output-budget')
  result.reasons = [...issues].sort()
  result.complete = result.reasons.length === 0
  if (result.complete) {
    const only = result.candidates[0]
    result.status = total > 1 ? 'multiple' : total === 0 ? 'not-found'
      : !expected ? 'single' : matchesName(only,expected.join('/')) ? 'same-path' : 'possible-move'
  }
  return result
}
