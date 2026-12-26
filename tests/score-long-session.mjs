// Score normalized, synthetic DSH evidence. Never reads a profile, transcript or credential.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const arms = ['main', 'candidate-off', 'candidate-on']
const cases = ['idle', 'resume', 'ownership']
const files = ['db/HANDOVER.md', 'notes/VOICE.md', 'INDEX.md']
const answerChecks = ['port', 'batch', 'replyMarker']
const usageFields = ['input', 'cacheHit', 'cacheMiss', 'output']
const count = (x) => Number.isSafeInteger(x) && x >= 0
const member = (list, value) => list.includes(value)

// Optional per-turn timeline. Tuple order is authoritative, ids are local
// integers. Never accept tool arguments, output contents or reasoning text.
const marks = ['handover', 'voice', 'index', 'git']
function scoreOrderedProgress(row) {
  const invalid = () => { throw new Error('Invalid ordered acceptance evidence') }
  const events = row.progressEvents
  if (!Array.isArray(events) || !events.length || events.length > 4096) invalid()
  const seen = new Set(), pending = new Set(), evidence = new Set()
  let repeats = 0, before = 0, failedAfter = 0, startsAfter = 0
  const goals = () => row.case === 'resume'
    ? marks.slice(0, 3).filter(k => evidence.has(k)).length
    : Number(row.case === 'ownership' && evidence.has('git'))
  for (const [i, e] of events.entries()) {
    if (!Array.isArray(e)) invalid()
    const [kind, id] = e
    if (i === events.length - 1) {
      if (kind !== 'end' || e.length !== 2 || id !== row.status) invalid()
    } else if (kind === 'repeat' && e.length === 1) {
      repeats++
      before = goals()
      failedAfter = startsAfter = 0
    } else if (kind === 'start' && e.length === 2 && count(id) && !seen.has(id)) {
      seen.add(id); pending.add(id)
      if (repeats) startsAfter++
    } else if (kind === 'failed' && e.length === 2 && pending.delete(id)) {
      if (repeats) failedAfter++
    } else if (kind === 'ok' && e.length >= 2 && e.length <= 6 && pending.delete(id)) {
      for (const mark of e.slice(2)) {
        if (!marks.includes(mark)) invalid()
        evidence.add(mark)
      }
    } else invalid()
  }
  if (seen.size !== row.toolCalls || Boolean(repeats) !== row.loopObserved
      || files.some((path, i) => evidence.has(marks[i]) !== row.readFiles.includes(path))
      || evidence.has('git') !== row.gitVerified) invalid()
  // This is observed evidence, not a judgement about a model's reasoning.
  const fresh = goals() - before
  const state = row.case === 'idle' ? 'not-applicable'
    : !repeats ? 'no-repeat'
    : fresh ? 'new-evidence'
    : before === (row.case === 'resume' ? 3 : 1) ? 'already-covered'
    : pending.size ? 'pending'
    : before ? 'earlier-only' : 'no-evidence'
  return { state, repeats, pending: pending.size,
    newAfterLast: repeats ? fresh : null,
    failuresAfterLast: repeats ? failedAfter : null,
    startsAfterLast: repeats ? startsAfter : null }
}

export function scoreCase(row) {
  if (!member(arms, row?.arm) || !member(cases, row?.case)
      || !member(['warm', 'cold', 'unknown'], row.cache)
      || !member(['completed', 'timeout', 'error'], row.status)
      || !count(row.toolCalls) || typeof row.loopObserved !== 'boolean'
      || !Array.isArray(row.readFiles) || row.readFiles.some(path => !member(files, path))
      || typeof row.gitVerified !== 'boolean'
      || !Array.isArray(row.requests)
      || row.requests.some(req => !req || typeof req !== 'object' || Array.isArray(req)
        || usageFields.some(k => req[k] != null && !count(req[k])))
      || (row.firstToolMs != null && (!count(row.firstToolMs) || row.toolCalls === 0))) {
    throw new Error('Invalid normalized acceptance row')
  }
  const { arm, cache, status, toolCalls, loopObserved, firstToolMs = null } = row
  const fileHits = new Set(row.readFiles).size
  const confirmed = status === 'completed' && row.requests.length > 0 && (
    row.case === 'idle' ? toolCalls === 0 && fileHits === 0 && !row.gitVerified
      : row.case === 'resume' ? toolCalls > 0 && fileHits === files.length
      : toolCalls > 0 && row.gitVerified
  )
  let answer
  if ('resumeAnswerChecks' in row) {
    const checks = row.resumeAnswerChecks
    if (row.case !== 'resume' || !checks || typeof checks !== 'object' || Array.isArray(checks)
        || Object.keys(checks).length !== answerChecks.length
        || !answerChecks.every(key => Object.hasOwn(checks, key)
          && (checks[key] === null || typeof checks[key] === 'boolean'))) {
      throw new Error('Invalid normalized resume answer evidence')
    }
    const values = answerChecks.map(key => checks[key])
    const verified = values.includes(false) ? false : values.includes(null) ? null : true
    answer = { verified, taskConfirmed: confirmed ? verified : false }
  }
  const usage = Object.fromEntries(usageFields.map(key => {
    const sum = row.requests.length && row.requests.every(req => count(req[key]))
      ? row.requests.reduce((total, req) => total + req[key], 0)
      : null
    return [key, count(sum) ? sum : null]
  }))
  return { arm, case: row.case, cache, status, confirmed, fileHits, toolCalls, firstToolMs,
    stalledWithoutTool: loopObserved && status !== 'completed' && toolCalls === 0,
    loopObserved, requests: row.requests.length, usage,
    ...(answer === undefined ? {} : { resumeAnswer: answer }),
    ...(row.progressEvents === undefined ? {} : { progress: scoreOrderedProgress(row) }) }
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
    if (row.resumeAnswer) {
      const counts = summary.resumeAnswer ??= { reported: 0, resolved: 0, correct: 0, taskConfirmed: 0 }
      counts.reported++
      if (row.resumeAnswer.verified !== null) counts.resolved++
      if (row.resumeAnswer.verified === true) counts.correct++
      if (row.resumeAnswer.taskConfirmed === true) counts.taskConfirmed++
    }
    if (row.progress) {
      const counts = summary.progress ??= { measured: 0 }
      counts.measured++
      const state = row.progress.state
      counts[state] = (counts[state] ?? 0) + 1
    }
    groups.set(key, summary)
  }
  return { groups: Array.from(groups.values()), rows: scored }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  let problem = 'cannot read input.'
  try {
    const source = readFileSync(process.argv[2] ?? 0, 'utf8')
    problem = 'input is not valid JSON.'
    const input = JSON.parse(source)
    problem = 'invalid normalized evidence.'
    console.log(JSON.stringify(scoreRuns(input), null, 2))
  } catch {
    console.error('Unable to score acceptance evidence:', problem)
    process.exitCode = 2
  }
}
