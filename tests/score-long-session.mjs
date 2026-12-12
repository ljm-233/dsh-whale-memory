// Score normalized, synthetic DSH evidence. Never reads a profile, transcript or credential.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const arms = ['main', 'candidate-off', 'candidate-on']
const cases = ['idle', 'resume', 'ownership']
const files = ['db/HANDOVER.md', 'notes/VOICE.md', 'INDEX.md']
const usageFields = ['input', 'cacheHit', 'cacheMiss', 'output']
const count = (x) => Number.isSafeInteger(x) && x >= 0
const member = (list, value) => list.includes(value)

export function scoreCase(row) {
  if (!member(arms, row?.arm) || !member(cases, row?.case)
      || !member(['warm', 'cold', 'unknown'], row.cache)
      || !member(['completed', 'timeout', 'error'], row.status)
      || !count(row.toolCalls) || typeof row.loopObserved !== 'boolean'
      || !Array.isArray(row.readFiles) || row.readFiles.some(path => !member(files, path))
      || typeof row.gitVerified !== 'boolean'
      || !Array.isArray(row.requests)
      || row.requests.some(req => !req || usageFields.some(k => req[k] != null && !count(req[k])))
      || (row.firstToolMs != null && (!count(row.firstToolMs) || row.toolCalls === 0))) {
    throw new Error('Invalid normalized acceptance row')
  }
  const { arm, cache, status, toolCalls, loopObserved, firstToolMs = null } = row
  const fileHits = new Set(row.readFiles).size
  const confirmed = status === 'completed' && row.requests.length > 0 && (
    row.case === 'idle' ? toolCalls === 0 && fileHits === 0
      : row.case === 'resume' ? toolCalls > 0 && fileHits === files.length
      : toolCalls > 0 && row.gitVerified
  )
  const usage = Object.fromEntries(usageFields.map(key => [
    key, row.requests.length && row.requests.every(req => count(req[key]))
      ? row.requests.reduce((total, req) => total + req[key], 0)
      : null,
  ]))
  return { arm, case: row.case, cache, status, confirmed, fileHits, toolCalls, firstToolMs,
    stalledWithoutTool: loopObserved && status !== 'completed' && toolCalls === 0,
    loopObserved, requests: row.requests.length, usage }
}

export function scoreRuns(rows) {
  if (!Array.isArray(rows)) throw new Error('Expected a JSON array')
  const groups = new Map()
  const scored = rows.map(scoreCase)
  for (const row of scored) {
    const key = [row.arm, row.case, row.cache].join('/')
    const summary = groups.get(key) ?? { key, runs: 0, completedWithEvidence: 0, timeouts: 0, stalledWithoutTool: 0 }
    summary.runs++
    if (row.confirmed) summary.completedWithEvidence++
    if (row.status === 'timeout') summary.timeouts++
    if (row.stalledWithoutTool) summary.stalledWithoutTool++
    groups.set(key, summary)
  }
  return { groups: Array.from(groups.values()), rows: scored }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const input = JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8'))
    console.log(JSON.stringify(scoreRuns(input), null, 2))
  } catch (error) {
    console.error('Unable to score acceptance evidence:', error.message)
    process.exitCode = 2
  }
}
