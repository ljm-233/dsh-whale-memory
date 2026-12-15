import assert from 'node:assert/strict'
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
