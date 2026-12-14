import assert from 'node:assert/strict'
import { test } from 'node:test'
import { explainJob, renderSummary } from './ci-summary.mjs'

test('does not treat queued, skipped or unassigned cancelled runners as test failures', () => {
  assert.equal(explainJob({ status: 'queued', steps: [] }), 'Not run / waiting for a runner')
  assert.equal(explainJob({ status: 'completed', conclusion: 'skipped' }), 'Skipped / not run')
  assert.equal(explainJob({ status: 'completed', conclusion: 'cancelled', steps: [] }), 'Cancelled before runner assignment')
  assert.equal(explainJob({ status: 'completed', conclusion: 'cancelled', runner_name: 'runner' }), 'Cancelled after assignment')
})

test('names the failed step and distinguishes an error without a runner', () => {
  const job = { status: 'completed', conclusion: 'failure', steps: [{ name: 'Core tests', conclusion: 'failure' }] }
  assert.equal(explainJob(job), 'Failed at: Core tests')
  assert.equal(explainJob({ status: 'completed', conclusion: 'failure' }), 'Job failed before any runner or step was reported')
})

test('a rerun uses the latest job and retains successful jobs not re-run', () => {
  const row = (name, id, run_attempt, conclusion) => ({ name, id, run_attempt, status: 'completed', conclusion })
  const first = [row('Linux <core>', 2, 1, 'success'), row('macOS', 1, 1, 'cancelled')]
  const second = [row('macOS', 3, 2, 'success')]
  const summary = renderSummary([{ jobs: second }, { jobs: first }], { portable: { result: 'success' } })
  assert.match(summary, /Linux &lt;core&gt; \| Passed \| 1/)
  assert.match(summary, /macOS \| Passed \| 2/)
  assert.doesNotMatch(summary, /macOS \| Cancelled/)
})

test('missing job metadata leaves only the real workflow result', () => {
  const summary = renderSummary([], { gate: { result: 'failure' } })
  assert.match(summary, /Individual job records unavailable/)
  assert.match(summary, /gate \| failure/)
  assert.doesNotMatch(summary, /\| Passed \|/)
})
