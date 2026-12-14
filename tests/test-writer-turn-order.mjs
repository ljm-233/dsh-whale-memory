import assert from 'node:assert/strict'
import { createHeartbeat } from '../lib/domain/heartbeat.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { listFacts } from '../lib/core/facts.mjs'
import { openMemory } from '../lib/core/schema.mjs'
import { createWriter } from '../lib/writer.mjs'

const before = '我叫深海小鲸甲'
const after = '我叫深海小鲸乙'
const deferred = () => Promise.withResolvers()

function fixture(t, embed, admit) {
  let scope = 'default'
  const dir = mkdtempSync(join(tmpdir(), 'whale-turn-order-'))
  const db = openMemory({ memoryDir: dir, dbPath: join(dir, 'memory.db'), config: {}, space: () => scope })
  t.after(() => { db.close(); rmSync(dir, { recursive:true, force:true }) })
  const writer = createWriter({ db, space: () => scope, embed, admit })
  let seq = 0
  const flush = (text, space = 'default') => {
    scope = space
    const id = String(++seq)
    writer.setUser(text, '', id)
    return writer.flush(id)
  }
  return { db, writer, flush, facts: (space) => listFacts(db, { space }).map(x => x.f) }
}

test('same-space slow embedding cannot make an older fact replace a later turn', async t => {
  const slow = deferred()
  const starts = []
  const { db, flush, facts } = fixture(t, ([s]) => {
    starts.push(s)
    return s === before ? slow.promise : null
  })
  const a = flush(before)
  const b = flush(after)
  assert.deepEqual(starts, [before, after], 'embeddings still start concurrently')
  slow.resolve(null)
  await Promise.all([a, b])
  assert.deepEqual(facts(), [after])
  assert.deepEqual(db.prepare('SELECT u FROM entries ORDER BY id').all().map(r => r.u), [before, after])
})

test('waiting for a turn in one space does not hold up a different space', async t => {
  const slow = deferred()
  const { flush, facts } = fixture(t, ([s]) => s === before ? slow.promise : null)
  const waiting = flush(before)
  try {
    await flush(after, 'independent-space')
    assert.deepEqual(facts('independent-space'), [after])
    assert.deepEqual(facts(), [])
  } finally { slow.resolve(null); await waiting }
})

test('failed embedding and admission drops do not strand later turns', async t => {
  const slow = deferred()
  const { flush, facts } = fixture(t, ([s]) => s === before ? slow.promise : null,
    (s) => s === before ? 'drop' : '')
  const a = flush(before)
  const b = flush(after)
  slow.reject(new Error('synthetic embedding unavailable'))
  await Promise.all([a, b])
  assert.deepEqual(facts(), [after])
})

test('failed saving still rejects its caller, without blocking the rest of the queue', async t => {
  const slow = deferred()
  const { db, flush, facts } = fixture(t, ([s]) => s === before ? slow.promise : null)
  db.exec("CREATE TRIGGER fixture_reject_first BEFORE INSERT ON entries WHEN new.u = '我叫深海小鲸甲' BEGIN SELECT RAISE(ABORT, 'fixture write error'); END")
  const a = flush(before)
  const rejection = assert.rejects(a, /fixture write error/)
  const b = flush(after)
  slow.resolve(null)
  await Promise.all([rejection, b])
  assert.deepEqual(facts(), [after])
})

test('graceful close drains completed turns without waiting for embeddings or duplicating them', async t => {
  const slow = deferred()
  const { db, writer, flush, facts } = fixture(t, ([s]) => s === before ? slow.promise : [new Float32Array([1, 0])])
  const a = flush(before)
  const b = flush(after)
  writer.setUser('still in progress', '', 'incomplete')
  await Promise.resolve() // the newer embedding is ready, but its commit still waits
  writer.stop()
  writer.stop()
  assert.deepEqual(facts(), [after])
  const rows = () => db.prepare('SELECT u,length(vec) AS bytes FROM entries ORDER BY id').all().map(r => [r.u,r.bytes])
  assert.deepEqual(rows(), [[before,null], [after,8]])
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entry_evidence').get().n,2)
  slow.resolve([new Float32Array([3, 0])])
  await Promise.all([a,b,writer.flush('incomplete'),flush('not accepted after close')])
  assert.deepEqual(rows(), [[before,null], [after,8]])
})

test('a queued turn failing during graceful close does not lose the next completed turn', async t => {
  const slow = deferred()
  const { db, writer, flush, facts } = fixture(t, ([s]) => s === before ? slow.promise : null)
  db.exec("CREATE TRIGGER fixture_reject_close BEFORE INSERT ON entries WHEN new.u = '我叫深海小鲸甲' BEGIN SELECT RAISE(ABORT, 'fixture close write error'); END")
  const a = flush(before)
  const b = flush(after)
  assert.deepEqual(writer.stop(),{failed:1})
  assert.deepEqual(facts(),[after])
  slow.reject(new Error('late mock vector failure'))
  await Promise.all([a,b])
  assert.deepEqual(facts(),[after])
})

test('shutdown closes only after draining and reports a close failure once', () => {
  const trace=[]
  const cleanup=Object.assign(new Error('fixture close failure'),{code:'WHALE_WRITER_LEASE_CLEANUP_FAILED'})
  const heartbeat=createHeartbeat({
    db:{close(){trace.push('close');throw cleanup}},
    cfg:{autoConsolidate:()=>false}, nightly:{}, dayKeyOf:()=>'', beforeClose(){trace.push('drain')},
  })
  assert.throws(heartbeat.dispose,error=>error===cleanup)
  assert.doesNotThrow(heartbeat.dispose)
  assert.deepEqual(trace,['drain','close'])
})

test('shutdown still closes after a drain failure and preserves both outcomes', () => {
  const trace=[]
  const closeError=new Error('fixture native close failure')
  const heartbeat=createHeartbeat({
    db:{close(){trace.push('close');throw closeError}},
    cfg:{autoConsolidate:()=>false}, nightly:{}, dayKeyOf:()=>'', beforeClose(){trace.push('drain');return {failed:1}},
  })
  assert.throws(heartbeat.dispose,error=>error instanceof AggregateError
    && error.errors[0]?.code==='WHALE_WRITER_DRAIN_FAILED' && error.errors[1]===closeError)
  assert.deepEqual(trace,['drain','close'])
})
