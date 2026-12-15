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

const githubEnv = {
  GITHUB_ACTIONS: 'true',
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: 'owner/repo',
  GITHUB_RUN_ID: '42',
}

test('a rerun uses the latest job and retains successful jobs not re-run', () => {
  const row = (name, id, run_attempt, conclusion) => ({ name, id, run_attempt, status: 'completed', conclusion })
  const first = [row('Linux <core>', 2, 1, 'success'), row('macOS', 1, 1, 'cancelled')]
  const second = [row('macOS', 3, 2, 'success')]
  const summary = renderSummary([{ jobs: second }, { jobs: first }], { portable: { result: 'success' } }, githubEnv)
  assert.match(summary, /Linux &lt;core&gt; \| Passed \| 1/)
  assert.match(summary, /Linux &lt;core&gt; \| Passed \| 1 \| \[View job\]\(https:\/\/github\.com\/owner\/repo\/actions\/runs\/42\/job\/2\)/)
  assert.match(summary, /macOS \| Passed \| 2 \| \[View job\]\(https:\/\/github\.com\/owner\/repo\/actions\/runs\/42\/job\/3\)/)
  assert.doesNotMatch(summary, /\/job\/1\)/)
  assert.doesNotMatch(summary, /macOS \| Cancelled/)
})

test('missing job metadata leaves only the real workflow result', () => {
  const summary = renderSummary([], { gate: { result: 'failure' } })
  assert.match(summary, /Individual job records unavailable/)
  assert.match(summary, /gate \| failure/)
  assert.doesNotMatch(summary, /\| Passed \|/)
})

test('does not link outside a valid public GitHub Actions context', () => {
  const goodJob = { name: 'Core', id: 3, status: 'completed', conclusion: 'success' }
  const fallback = (job, env) => {
    const summary = renderSummary([{ jobs: [job] }], {}, env)
    assert.ok(summary.includes('Core | Passed | — | — |'))
    assert.doesNotMatch(summary, /View job/)
  }
  fallback(goodJob, undefined)
  fallback(goodJob, { ...githubEnv, GITHUB_ACTIONS: 'false' })
  fallback(goodJob, { ...githubEnv, GITHUB_SERVER_URL: 'https://example.invalid' })
  fallback(goodJob, { ...githubEnv, GITHUB_REPOSITORY: 'owner/..' })
  fallback(goodJob, { ...githubEnv, GITHUB_RUN_ID: '42/7' })
  for (const id of [undefined, '3', -3, 3.5, Number.MAX_SAFE_INTEGER + 1]) {
    fallback({ ...goodJob, id }, githubEnv)
  }
})
