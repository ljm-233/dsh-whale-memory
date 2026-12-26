import assert from 'node:assert/strict'
import test from 'node:test'
import { createSelfCompact } from '../lib/domain/self-compact.mjs'

const commandId = 'fixture-command'
const compactId = 'fixture-compaction'
const checkpoint = { type: 'user/message', seq: 11,
  data: { source: { kind: 'compact-checkpoint', compactionId: compactId } },
  sourceEventSeqs: [10], surfaceOp: { op: 'replace', startSeq: 1, endSeq: 4 } }
const events = [
  { type: 'command/run', seq: 9, data: { name: 'compact', commandId, source: { kind: 'user' } } },
  { type: 'compaction/summary', seq: 10,
    data: { compactionId: compactId, sourceCommandId: commandId, shadowedRange: { start: 1, end: 4 } } },
  checkpoint,
  { type: 'compaction/end', seq: 12, data: { compactionId: compactId } },
  { type: 'command/done', seq: 13, data: { commandId, kind: 'success', sourceEventSeq: 10 } },
]
const success = { commandId, result: { kind: 'success', sourceEventSeq: 10 } }

function fixture(execution, history = []) {
  const calls = { reads: 0, stats: [], events: [] }
  const compact = createSelfCompact({
    db: { prepare: () => ({ run: (...data) => { calls.events.push(data) } }) },
    bumpStat: name => calls.stats.push(name),
    getCommands: () => ({ execute: async () => execution }),
    getAgents: () => ({ list: () => [{ session: {
      id: 'session-fixture', seq: (history.at(-1)?.seq ?? -1) + 1,
      readEvents(start, end) {
        calls.reads++
        return history.filter(event => event.seq >= start && event.seq < end)
      },
    } }] }),
  })
  return { compact, calls }
}

test('a returned DSH command error never increments compaction success or reads history', async () => {
  const { compact, calls } = fixture({ commandId, result: { kind: 'error', text: 'synthetic-private-looking text' } })
  assert.deepEqual(await compact(), { ok: false, reason: 'compaction-command-failed' })
  assert.deepEqual(calls, { reads: 0, stats: [], events: [] })
})

test('a successful no-op without a summary is not a successful compaction', async () => {
  const { compact, calls } = fixture({ commandId, result: { kind: 'success', text: 'synthetic no-op' } })
  assert.deepEqual(await compact(), { ok: false, reason: 'compaction-not-confirmed' })
  assert.deepEqual(calls, { reads: 0, stats: [], events: [] })
})

test('only a matching durable summary, replacement and clean completion count as success', async () => {
  const { compact, calls } = fixture(success, events)
  assert.deepEqual(await compact(), { ok: true })
  assert.deepEqual(calls.stats, ['selfCompact'])
  assert.equal(calls.events.length, 1)
  assert.equal(calls.reads, 1)
  assert.equal(calls.events[0][1], 'session-fixture')
})

test('unrelated summary, wrong replacement or failed end do not confirm this command', async () => {
  for (const history of [
    events.map(event => event.type === 'compaction/summary'
      ? { ...event, data: { ...event.data, sourceCommandId: 'another-command' } } : event),
    events.filter(event => event !== checkpoint),
    events.map(event => event.type === 'compaction/end'
      ? { ...event, data: { ...event.data, error: 'synthetic failure' } } : event),
    events.filter(event => event.type !== 'command/run'),
  ]) {
    const { compact, calls } = fixture(success, history)
    assert.deepEqual(await compact(), { ok: false, reason: 'compaction-not-confirmed' })
    assert.deepEqual(calls.stats, [])
    assert.deepEqual(calls.events, [])
  }
})

test('unavailable or unsupported host result never treats unknown formats as success', async () => {
  for (const [execution, reason] of [
    [undefined, 'command-not-found'],
    [null, 'unsupported-command-result'],
    [{ kind: 'success', sourceEventSeq: 10 }, 'unsupported-command-result'],
    [{ commandId, result: { kind: 'future' } }, 'unsupported-command-result'],
    [{ commandId, result: { kind: 'success', sourceEventSeq: '10' } }, 'compaction-not-confirmed'],
  ]) {
    const { compact, calls } = fixture(execution, events)
    assert.deepEqual(await compact(), { ok: false, reason })
    assert.deepEqual(calls, { reads: 0, stats: [], events: [] })
  }
})
