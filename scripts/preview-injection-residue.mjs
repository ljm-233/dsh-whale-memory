#!/usr/bin/env node
import { lstatSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { GENERATED_INPUT_PREFIXES } from '../lib/domain/generated-input.mjs'

function args(argv) {
  const result = new Map()
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i], value = argv[i + 1]
    if (!['--snapshot', '--space'].includes(flag) || typeof value !== 'string' ||
        value.startsWith('--') || !value.trim() || result.has(flag)) throw Error('invalid-args')
    result.set(flag, value)
  }
  if (result.size !== 2) throw Error('invalid-args')
  return { snapshot: resolve(result.get('--snapshot')), space: result.get('--space').trim() }
}
function present(file) {
  try { lstatSync(file); return true }
  catch (error) { if (error?.code === 'ENOENT') return false; throw error }
}
function detached(snapshot) {
  const entry = lstatSync(snapshot)
  if (!entry.isFile() || entry.nlink !== 1) throw Error('invalid-snapshot')
  const canonical = realpathSync.native(snapshot)
  for (const tail of ['-wal', '-shm', '-journal']) {
    if (present(canonical + tail)) throw Error('snapshot-has-sidecar')
  }
  return canonical
}
function preview({ snapshot, space }) {
  const file = detached(snapshot)
  // Immutable SQLite URI forbids writes and sidecar creation. Do not use this
  // on the active database: it deliberately ignores transactions in a WAL.
  const uri = pathToFileURL(file)
  uri.searchParams.set('mode','ro')
  uri.searchParams.set('immutable','1')
  const db = new DatabaseSync(uri.href,{readOnly:true})
  try {
    const columns = new Set(db.prepare("PRAGMA table_info('entries')").all().map(row => row.name))
    if (!['u','a','space'].every(name => columns.has(name))) throw Error('unsupported-schema')
    const report = db.prepare(`WITH prefixes(prefix, n) AS (
      SELECT value, key FROM json_each(?)
    ), candidates AS (
      SELECT p.prefix, e.u, e.a FROM prefixes AS p JOIN entries AS e
      ON e.space COLLATE BINARY = ? AND substr(e.u,1,length(p.prefix)) = p.prefix
    )
    SELECT p.prefix, COUNT(c.u) AS matches, COUNT(DISTINCT c.u COLLATE BINARY) AS distinctUserTexts,
      COALESCE(SUM(CASE WHEN length(CAST(trim(c.a, char(9)||char(10)||char(13)||' ') AS BLOB)) > 0 THEN 1 ELSE 0 END),0) AS withAssistant
    FROM prefixes AS p LEFT JOIN candidates AS c ON c.prefix=p.prefix
    GROUP BY p.n,p.prefix ORDER BY p.n`).all(JSON.stringify(GENERATED_INPUT_PREFIXES),space)
    const distinct = db.prepare(`SELECT COUNT(DISTINCT u COLLATE BINARY) AS n FROM entries
      WHERE space COLLATE BINARY = ? AND EXISTS (SELECT 1 FROM json_each(?) WHERE substr(u,1,length(value))=value)`).get(space,JSON.stringify(GENERATED_INPUT_PREFIXES)).n
    const scoped = db.prepare('SELECT COUNT(*) AS n FROM entries WHERE space COLLATE BINARY = ?').get(space).n
    const normalized=report.map(row=>({
      prefix:row.prefix, matches:row.matches, distinctUserTexts:row.distinctUserTexts,
      withAssistant:row.withAssistant, withoutAssistant:row.matches-row.withAssistant,
    }))
    // The known prefixes are disjoint. Verify counts still represent unique
    // rows if a later writer change introduces overlapping prefixes.
    const uniqueRows = db.prepare(`SELECT COUNT(*) AS n FROM entries
      WHERE space COLLATE BINARY = ? AND EXISTS (SELECT 1 FROM json_each(?) WHERE substr(u,1,length(value))=value)`).get(space,JSON.stringify(GENERATED_INPUT_PREFIXES)).n
    if (normalized.reduce((n,row)=>n+row.matches,0)!==uniqueRows) throw Error('overlapping-prefixes')
    return { mode:'snapshot-read-only', scopedEntries:scoped, matchedRows:uniqueRows, distinctUserTexts:distinct,
      withAssistant:normalized.reduce((n,row)=>n+row.withAssistant,0), prefixes:normalized,
      classification:'prefix-candidates-not-deletion-approval',
      // Legacy entries do not attest who generated the stored input.
      provenance:{ authority:'unavailable', unknownRows:uniqueRows, verifiedGeneratedRows:null } }
  } finally { db.close() }
}
try {
  console.log(JSON.stringify(preview(args(process.argv.slice(2))),null,2))
} catch (error) {
  const messages = {
    'invalid-args':'用法：node scripts/preview-injection-residue.mjs --snapshot <独立 SQLite 快照路径> --space <空间>',
    'invalid-snapshot':'快照必须是单链接普通文件，不能是链接。',
    'snapshot-has-sidecar':'发现 SQLite 附属文件；请先用 SQLite 备份生成独立快照。',
    'unsupported-schema':'快照不包含受支持的 entries(u,a,space) 结构。',
    'overlapping-prefixes':'检测到重叠前缀，停止统计以免重复计数。',
  }
  console.error(messages[error?.message] ?? '无法读取快照；检查文件是否存在、是否为有效 SQLite 快照。')
  process.exitCode=1
}
