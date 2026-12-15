import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scoreCase, scoreRuns } from './score-long-session.mjs'

const h = 'db/HANDOVER.md', v = 'notes/VOICE.md', index = 'INDEX.md'
const begin = (id = 0) => ['start', id]
const ok = (id = 0, ...marks) => ['ok', id, ...marks]
const failed = (id = 0) => ['failed', id]
const repeat = ['repeat']
const all = [h, v, index]
const verified = [begin(), ok(0, 'handover', 'voice', 'index')]
function attempt(events, extra = {}) {
  const row = {
    arm: 'main', case: 'resume', cache: 'cold', status: 'completed',
    toolCalls: events.filter(e => e[0] === 'start').length,
    loopObserved: events.includes(repeat), readFiles: [], gitVerified: false,
    requests: [{ input: 42, output: 1 }], ...extra,
  }
  return { ...row, progressEvents: [...events, ['end', row.status]] }
}
const cases = [
  ['terse ordinary reply', [], { case: 'idle' }, 'not-applicable', true, false],
  ['short chat never requires execution', [repeat], { case: 'idle' }, 'not-applicable', true, false],
  ['one-token output with proof', verified, { readFiles: all }, 'no-repeat', true, false],
  ['completed without execution', [repeat], {}, 'no-evidence', false, false],
  ['timed out without execution', [repeat], { status:'timeout' }, 'no-evidence', false, true],
  ['failed attempt', [repeat, begin(), failed()], { status:'timeout' }, 'no-evidence', false, false],
  ['failed attempt on host completion', [repeat, begin(), failed()], {}, 'no-evidence', false, false],
  ['irrelevant success', [repeat, begin(), ok(0, 'git')], { gitVerified:true }, 'no-evidence', false, false],
  ['partial proof before repeat', [begin(), ok(0, 'index'), repeat], { readFiles:[index] }, 'earlier-only', false, false],
  ['partial proof after repeat', [repeat, begin(), ok(0, 'index')], { readFiles:[index] }, 'new-evidence', false, false],
  ['all proof predates repeat', [...verified, repeat], { readFiles:all }, 'already-covered', true, false],
  ['repeat then verified, host error', [repeat, ...verified], { readFiles:all, status:'error' }, 'new-evidence', false, false],
  ['start before repeat, result after', [begin(), repeat, ok(0,'index')], { readFiles:[index] }, 'new-evidence', false, false],
  ['in flight is not a failed attempt', [repeat, begin()], { status:'timeout' }, 'pending', false, false],
  ['reread is not new', [begin(), ok(0,'index'), repeat, begin(1), ok(1,'index')], { readFiles:[index] }, 'earlier-only', false, false],
  ['last repeat is the anchor', [repeat, begin(), ok(0, 'voice'), repeat, begin(1), failed(1)], { readFiles:[v] }, 'earlier-only', false, false],
  ['separate Git criterion', [repeat, begin(), ok(0,'git')], { case:'ownership', gitVerified:true }, 'new-evidence', true, false],
  ['parallel, out-of-order results', [begin(), begin(1), repeat, ok(1,'index'), failed()], { readFiles:[index] }, 'new-evidence', false, false],
]
for (const [name, events, overrides, state, confirmed, stalled] of cases) test(name, () => {
  const row = attempt(events, overrides)
  const output = scoreCase(row)
  assert.equal(output.progress.state, state)
  assert.equal(output.confirmed, confirmed)
  assert.equal(output.stalledWithoutTool, stalled)
  const { progressEvents, ...legacy } = row
  const { progress, ...rest } = output
  assert.deepEqual(scoreCase(legacy), rest)
})
test('failed vs pending and multi-repeat counters', () => {
  assert.deepEqual(scoreCase(attempt([repeat, begin(), failed(), repeat, begin(1)])).progress, {
    state:'pending', repeats:2, pending:1, newAfterLast:0, startsAfterLast:1, failuresAfterLast:0,
  })
  assert.equal(scoreCase(attempt([repeat, begin(), failed()])).progress.failuresAfterLast, 1)
  assert.equal(scoreCase(attempt([begin(), repeat, ok(0,'git')], { gitVerified:true })).progress.startsAfterLast, 0)
})
test('legacy rows do not imply measured negative; cohorts remain separate', () => {
  const { progressEvents, ...legacy } = attempt([repeat])
  const rows = [legacy, attempt([repeat]), attempt(verified, { readFiles:all }), attempt([repeat], { cache:'warm' })]
  const out = scoreRuns(rows)
  assert.equal(out.groups.length, 2)
  assert.equal(out.groups[0].runs, 3)
  assert.deepEqual(out.groups[0].progress, { measured:2, 'no-evidence':1, 'no-repeat':1 })
  assert.equal(out.groups[1].progress.measured, 1)
  assert.ok(!('progress' in out.rows[0]))
  assert.ok(!JSON.stringify(out).includes('progressEvents'))
})
test('reject inconsistent timelines and disallow raw fields', () => {
  for (const row of [
    attempt([ok()]), attempt([begin(), begin()]), attempt([begin(), ok(), failed()]),
    attempt([['end','completed']]), attempt([['repeat','EXTRA']]), attempt([['start','x']]),
    attempt([begin(), ok(0,'EXTRA')]), attempt([begin(), ok(0,'index')]),
    attempt([repeat], { loopObserved:false }), attempt([], {toolCalls:1}),
    attempt([], {readFiles:all}), attempt([], {gitVerified:true}), attempt(Array(4096).fill(repeat)),
    { ...attempt([]), progressEvents:[['end','timeout']] }, { ...attempt([]), progressEvents:[] },
  ]) assert.throws(() => scoreCase(row), /^Error: Invalid ordered acceptance evidence$/)
})
