import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const cli = fileURLToPath(new URL('./file-volume-preview-example.mjs', import.meta.url))
const parser = fileURLToPath(new URL('./file-volume-preview.mjs', import.meta.url))
const select = (fixture, style = 'heading', month = '2026-12') =>
  ['--fixture', fixture, '--month', month, '--style', style]

function invoke(args, options = {}) {
  const child = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=' + cli, '--allow-fs-read=' + parser, cli, ...args,
  ], { encoding: 'utf8', timeout: 5000, ...options })
  assert.ifError(child.error)
  assert.equal(child.signal, null)
  return child
}

function jsonResult(args, options) {
  const r = invoke(args, options)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stderr, '')
  const result = JSON.parse(r.stdout)
  assert.deepEqual(Object.keys(result), ['counts', 'segments', 'undatedRanges'])
  const { counts, segments, undatedRanges } = result
  assert.deepEqual(Object.keys(counts), ['sourceBytes', 'keepBytes', 'archiveBytes', 'archiveMonths'])
  let offset = 0
  for (const range of segments) {
    assert.deepEqual(Object.keys(range), ['start', 'end', 'destination'])
    const { start, end, destination } = range
    assert.equal(start, offset)
    assert.ok(end > start)
    assert.ok(destination === 'keep' || /^[0-9]{4}-[0-9]{2}$/.test(destination))
    offset = end
  }
  assert.equal(offset, counts.sourceBytes)
  assert.equal(counts.keepBytes + counts.archiveBytes, counts.sourceBytes)
  assert.doesNotMatch(r.stdout, /sourceSha|合成|synthetic\.md/)
  for (const range of undatedRanges) {
    assert.deepEqual(Object.keys(range), ['start', 'end', 'kind'])
    assert.equal(segments.some(s => s.destination === 'keep' && range.start >= s.start && range.end <= s.end), true)
  }
  return result
}

test('only returns counts and ranges for an explicitly selected synthetic Markdown shape', () => {
  const args = select('cross-month')
  const plan = jsonResult(args)
  assert.deepEqual(plan.segments.map(s => s.destination), ['keep', '2026-11', 'keep'])
  assert.deepEqual(plan.undatedRanges.map(s => s.kind), ['preamble', 'section'])
  assert.equal(plan.counts.archiveMonths, 1)
  assert.deepEqual(jsonResult(args), plan)
  assert.deepEqual(jsonResult(select('bullet-ledger', 'bullet')).segments.map(s => s.destination), ['2026-11', 'keep'])
  const allPast = jsonResult(select('bullet-ledger', 'bullet', '2027-01'))
  assert.equal(allPast.counts.archiveMonths, 2)
  assert.equal(allPast.counts.keepBytes, 0)
})

test('rejects unselected formats and enables an exact pointer only with explicit opt-in', () => {
  for (const args of [select('mixed-markers'), select('terminal-pointer'), select('cross-month', 'bullet')]) {
    const r = invoke(args)
    assert.equal(r.status, 3)
    assert.equal(r.stdout, '')
    assert.equal(r.stderr, 'No plan for the selected synthetic fixture and format.\n')
  }
  const past = invoke(select('cross-month', 'heading', '2026-10'))
  assert.equal(past.status, 3)
  assert.equal(past.stdout, '')
  const explicit = jsonResult([...select('terminal-pointer'), '--keep-archive-pointer'])
  assert.deepEqual(explicit.segments.map(s => s.destination), ['2026-11', 'keep'])
  assert.deepEqual(explicit.undatedRanges.map(s => s.kind), ['archive-pointer'])
})

test('refuses real-looking argument forms, ignores stdin, and cannot read or write a scratch file', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'volume-cli-synthetic-'))
  try {
    const file = resolve(scratch, 'synthetic private ledger.md')
    const sentinel = Buffer.from('PRIVATE_LOOKING_SYNTHETIC_SENTINEL')
    writeFileSync(file, sentinel)
    const cases = [
      [], [file], select(file), select('https://example.invalid/ledger.md'), select('constructor'),
      ['--fixture', 'cross-month', '--fixture', 'cross-month', '--month', '2026-12'],
      [...select('cross-month'), file], ['--path', file, '--month', '2026-12', '--style', 'heading'],
      ['--stdin', file, '--month', '2026-12', '--style', 'heading'],
      ['--fixture=cross-month', '--month', '2026-12', '--style', 'heading', file],
      [...select('cross-month'), '--fixture'], select('cross-month', 'heading', '2026-12\n'),
    ]
    for (const args of cases) {
      const r = invoke(args, { cwd: scratch })
      assert.equal(r.status, 2)
      assert.equal(r.stdout, '')
      assert.equal(r.stderr, 'Invalid synthetic preview selection.\n')
    }
    assert.deepEqual(jsonResult(select('cross-month'), { cwd: scratch, input: sentinel }), jsonResult(select('cross-month')))
    assert.deepEqual(readdirSync(scratch), ['synthetic private ledger.md'])
    assert.deepEqual(readFileSync(file), sentinel)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
