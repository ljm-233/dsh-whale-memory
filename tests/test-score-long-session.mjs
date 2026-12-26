import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { scoreCase, scoreRuns } from './score-long-session.mjs'
import './test-ordered-long-session.mjs'

const base = {
  arm: 'candidate-off', case: 'resume', cache: 'cold', status: 'completed',
  toolCalls: 1, firstToolMs: 320, readFiles: ['db/HANDOVER.md', 'notes/VOICE.md', 'INDEX.md'],
  gitVerified: false, loopObserved: false,
  requests: [{ input: 53, cacheHit: 0, cacheMiss: 53, output: 11 }, { input: 75, output: 7 }],
}
const ok = scoreCase(base)
assert.equal(ok.confirmed, true)
assert.deepEqual(ok.usage, { input: 128, cacheHit: null, cacheMiss: null, output: 18 })
assert.equal(scoreCase({ ...base, readFiles: Array(3).fill('INDEX.md') }).confirmed, false)
assert.equal(scoreCase({ ...base, toolCalls: 0, firstToolMs: null }).confirmed, false)
assert.equal(scoreCase({ ...base, requests: [] }).confirmed, false)
assert.equal(scoreCase({ ...base, case: 'ownership', gitVerified: false }).confirmed, false)
assert.equal(scoreCase({ ...base, case: 'ownership', gitVerified: true }).confirmed, true)
const max = Number.MAX_SAFE_INTEGER
assert.equal(scoreCase({ ...base, requests: [{ input: max - 1 }, { input: 1 }] }).usage.input, max)
assert.equal(scoreCase({ ...base, requests: [{ input: max }, { input: 2 }] }).usage.input, null)
const timeout = {
  ...base, status: 'timeout', toolCalls: 0, firstToolMs: null, readFiles: [],
  loopObserved: true, requests: [{ input: 61, cacheHit: 0 }],
}
assert.equal(scoreCase(timeout).stalledWithoutTool, true)
assert.equal(scoreCase(timeout).usage.cacheHit, 0)
assert.equal(scoreCase(timeout).usage.output, null)
assert.throws(() => scoreCase({ ...base, requests: [{ input: -1 }] }))
const { groups } = scoreRuns([base, timeout, { ...base, cache: 'warm' }])
assert.deepEqual(groups[0], {
  key: 'candidate-off/resume/cold', runs: 2, completedWithEvidence: 1, timeouts: 1, stalledWithoutTool: 1,
})
assert.equal(groups[1].runs, 1)
console.log('OK long-session scoring: tool evidence, timeouts, partial usage and cache cohorts')

const cli = fileURLToPath(new URL('./score-long-session.mjs', import.meta.url))
const cwd = fileURLToPath(new URL('../', import.meta.url))
const runCli = (args, input) => {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, input, encoding: 'utf8', timeout: 5000 })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  return result
}
const idle = { ...base, case: 'idle', toolCalls: 0, firstToolMs: null, readFiles: [] }
for (const [args, input, problem] of [
  [[], 'DEMO_TAG', 'input is not valid JSON.'],
  [['tests/score-long-session.mjs/DEMO_PATH'], undefined, 'cannot read input.'],
  [[], '{}', 'invalid normalized evidence.'],
  ...[true, 1, [], 'DEMO_TAG'].map(req => [
    [], JSON.stringify([{ ...idle, requests: [req] }]), 'invalid normalized evidence.',
  ]),
]) {
  const result = runCli(args, input)
  assert.equal(result.status, 2)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, 'Unable to score acceptance evidence: ' + problem + '\n')
}
// An observed request with no usage is valid; no request is not evidence.
const inconsistentIdle = { ...idle, gitVerified: true, requests: [{ output: 1 }] }
const samples = [
  base, timeout, ...[[], [{}], [{ output: 1 }]].map(requests => ({ ...idle, requests })), inconsistentIdle,
]
const result = runCli([], JSON.stringify(samples))
assert.equal(result.status, 0)
assert.equal(result.stderr, '')
const scores = JSON.parse(result.stdout)
assert.deepEqual(scores, scoreRuns(samples))
const [none, unknown, terse, inconsistent] = scores.rows.slice(2)
assert.equal(none.confirmed, false)
assert.equal(unknown.confirmed, true)
assert.deepEqual(unknown.usage, { input: null, cacheHit: null, cacheMiss: null, output: null })
assert.equal(terse.confirmed, true)
assert.equal(terse.usage.output, 1)
assert.equal(inconsistent.confirmed, false)

const answerChecks = { port: true, batch: true, replyMarker: true }
const resumeRows = [
  { ...base, resumeAnswerChecks: { ...answerChecks, batch: false } },
  { ...base, readFiles: [], resumeAnswerChecks: answerChecks },
  { ...base, resumeAnswerChecks: answerChecks },
  { ...base, resumeAnswerChecks: { ...answerChecks, port: null } },
  { ...base, resumeAnswerChecks: { port: null, batch: false, replyMarker: null } },
  { ...base, status: 'timeout', resumeAnswerChecks: answerChecks },
  base,
]
const resumeCli = runCli([], JSON.stringify(resumeRows))
assert.equal(resumeCli.status, 0)
assert.equal(resumeCli.stderr, '')
const resumeResults = JSON.parse(resumeCli.stdout)
assert.deepEqual(resumeResults.rows.map(row => [row.confirmed, row.resumeAnswer]), [
  [true, { verified: false, taskConfirmed: false }],
  [false, { verified: true, taskConfirmed: false }],
  [true, { verified: true, taskConfirmed: true }],
  [true, { verified: null, taskConfirmed: null }],
  [true, { verified: false, taskConfirmed: false }],
  [false, { verified: true, taskConfirmed: false }],
  [true, undefined],
])
assert.deepEqual(resumeResults.groups[0].resumeAnswer, {
  reported: 6, resolved: 5, correct: 3, taskConfirmed: 1,
})
assert.ok(!resumeCli.stdout.includes('resumeAnswerChecks'))
for (const row of [
  { ...idle, resumeAnswerChecks: answerChecks },
  ...[null, [], {}, { port: true, batch: true }, { ...answerChecks, extra: true },
    { ...answerChecks, port: 41763 }, { ...answerChecks, replyMarker: '灰羽灯' }]
    .map(checks => ({ ...base, resumeAnswerChecks: checks })),
]) {
  const invalid = runCli([], JSON.stringify([row]))
  assert.equal(invalid.status, 2)
  assert.equal(invalid.stdout, '')
  assert.equal(invalid.stderr, 'Unable to score acceptance evidence: invalid normalized evidence.\n')
}
console.log('OK resume answers: separate from read evidence, unknown preserved, CLI rejects raw values')
