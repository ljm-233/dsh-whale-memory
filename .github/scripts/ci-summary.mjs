import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const terminalStep = job => job.steps?.find(step =>
  ['failure', 'timed_out'].includes(step.conclusion))

export function explainJob(job) {
  const hasStarted = Boolean(job.runner_name || job.steps?.length)
  if (job.status !== 'completed') {
    return hasStarted ? 'Still running' : 'Not run / waiting for a runner'
  }
  const step = terminalStep(job)
  switch (job.conclusion) {
    case 'success': return 'Passed'
    case 'cancelled': return hasStarted ? 'Cancelled after assignment' : 'Cancelled before runner assignment'
    case 'skipped': return 'Skipped / not run'
    case 'failure':
      if (step) return `Failed at: ${step.name}`
      return hasStarted ? 'Job failed; no failing step reported' : 'Job failed before any runner or step was reported'
    case 'timed_out': return step ? `Timed out at: ${step.name}` : 'Timed out'
    default: return `Completed without passing: ${job.conclusion ?? 'unknown'}`
  }
}

const cell = value => String(value ?? '')
  .replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;')
  .replace(/\|/gu, '&#124;').replace(/[\r\n]+/gu, ' ')

function jobLink(job, env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_SERVER_URL !== 'https://github.com') return '—'
  const repo = env.GITHUB_REPOSITORY
  const run = env.GITHUB_RUN_ID
  if (typeof repo !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(repo) ||
      repo.endsWith('/.') || repo.endsWith('/..') ||
      typeof run !== 'string' || !/^[1-9]\d*$/.test(run) ||
      !Number.isSafeInteger(job.id) || job.id <= 0) return '—'
  return `[View job](https://github.com/${repo}/actions/runs/${run}/job/${job.id})`
}

export function renderSummary(pages, needs = {}, env = {}) {
  const latest = new Map()
  for (const page of pages) {
    for (const job of page?.jobs ?? []) {
      if (!job?.name || job.name === 'CI outcome summary (informational)') continue
      const previous = latest.get(job.name)
      const attempt = Number(job.run_attempt ?? 1)
      if (!previous || attempt > Number(previous.run_attempt ?? 1) ||
          (attempt === Number(previous.run_attempt ?? 1) && Number(job.id ?? 0) > Number(previous.id ?? 0))) {
        latest.set(job.name, job)
      }
    }
  }
  const rows = ['## CI outcomes', '',
    'This report does not pass or replace any check. Cancellation metadata does not identify who or what cancelled a job.', '']
  if (latest.size) {
    rows.push('| Job | Result | Attempt | Details |', '| --- | --- | --- | --- |')
    for (const [name, job] of [...latest].sort(([a], [b]) => a.localeCompare(b))) {
      rows.push(`| ${cell(name)} | ${cell(explainJob(job))} | ${cell(job.run_attempt ?? '—')} | ${jobLink(job, env)} |`)
    }
    rows.push('')
  } else {
    rows.push('Individual job records unavailable. Only dependency-level conclusions are shown below.', '')
  }
  rows.push('| Workflow lane | GitHub conclusion |', '| --- | --- |')
  for (const [name, info] of Object.entries(needs)) {
    rows.push(`| ${cell(name)} | ${cell(info?.result ?? 'unknown')} |`)
  }
  rows.push('', 'If the entire run is cancelled before this reporter starts, inspect its Jobs tab.', '')
  return rows.join('\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let pages = []
  try {
    const parsed = JSON.parse(readFileSync(process.argv[2], 'utf8'))
    pages = Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    // A reporting transport error must not obscure the underlying check outcomes.
  }
  process.stdout.write(renderSummary(pages, JSON.parse(process.env.CI_LANE_RESULTS ?? '{}'), process.env))
}
