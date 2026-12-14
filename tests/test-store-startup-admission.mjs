import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { admitExistingStore } from '../lib/core/store-startup-admission.mjs'

const pin = Object.freeze({ instanceId: randomUUID(), storeId: randomUUID() })
const marker = Object.freeze({ slot: 1, version: 1, ...pin })
const canonicalTarget = Object.freeze({ state: 'existing', canonical: true, links: 1, physicalIdentity: Symbol() })

function harness({ target = canonicalTarget, markers = [marker], checks = [true, true, true], error } = {}) {
  const calls = []
  const handle = Object.freeze({})
  const adapter = {
    probe: () => { calls.push('probe'); return target },
    openGuardedExisting: observed => {
      calls.push('open')
      assert.equal(observed, target)
      return handle
    },
    isGuardHeld: (connection, observed) => {
      assert.equal(connection, handle)
      assert.equal(observed, target)
      calls.push('guard')
      return checks.shift()
    },
    readMarkers: connection => {
      assert.equal(connection, handle)
      calls.push('marker')
      if (error) throw error
      return markers
    },
    close: connection => { assert.equal(connection, handle); calls.push('close') },
  }
  const initialize = connection => { assert.equal(connection, handle); calls.push('initialize') }
  return { calls, handle, adapter, initialize, run: (expected = pin) => admitExistingStore({ pin: expected, adapter, initialize }) }
}

test('without a durable pin, do not even inspect the target', () => {
  const h = harness()
  assert.deepEqual(h.run({ instanceId: pin.instanceId }), { status: 'denied', reason: 'owner-not-pinned' })
  assert.deepEqual(h.calls, [])
})

test('missing libraries need provisioning; do not open or silently create a fallback', () => {
  const h = harness({ target: { state: 'missing' } })
  assert.deepEqual(h.run(), { status: 'denied', reason: 'provisioning-required' })
  assert.deepEqual(h.calls, ['probe'])
})

test('shared links, noncanonical or unverified physical targets never open SQLite', () => {
  for (const changes of [{ links: 2 }, { links: 0 }, { canonical: false }, { physicalIdentity: undefined }, { state: 'ambiguous' }]) {
    const h = harness({ target: { ...canonicalTarget, ...changes } })
    assert.deepEqual(h.run(), { status: 'denied', reason: 'unverified-target' })
    assert.deepEqual(h.calls, ['probe'])
  }
})

test('unmarked, malformed, future-version and duplicate markers never migrate or register', () => {
  for (const [markers, reason] of [
    [[], 'owner-unrecorded'],
    [[marker, marker], 'invalid-owner-marker'],
    [[{ ...marker, version: 2 }], 'invalid-owner-marker'],
    [[{ ...marker, storeId: 'unknown' }], 'invalid-owner-marker'],
    [null, 'invalid-owner-marker'],
  ]) {
    const h = harness({ markers })
    assert.deepEqual(h.run(), { status: 'denied', reason })
    assert.deepEqual(h.calls, ['probe', 'open', 'guard', 'marker', 'close'])
  }
})

test('both the stable instance and independent store pin must match', () => {
  for (const changes of [{ instanceId: randomUUID() }, { storeId: randomUUID() }]) {
    const h = harness()
    assert.deepEqual(h.run({ ...pin, ...changes }), { status: 'denied', reason: 'owner-mismatch' })
    assert.deepEqual(h.calls, ['probe', 'open', 'guard', 'marker', 'close'])
  }
})

test('lost physical guard denies before metadata read or before initialization', () => {
  for (const [checks, calls] of [
    [[false], ['probe', 'open', 'guard', 'close']],
    [[true, false], ['probe', 'open', 'guard', 'marker', 'guard', 'close']],
  ]) {
    const h = harness({ checks })
    assert.deepEqual(h.run(), { status: 'denied', reason: 'unverified-connection' })
    assert.deepEqual(h.calls, calls)
  }
})

test('verifier errors are redacted and a failed guard close is reported separately', () => {
  const h = harness({ error: new Error('private fixture detail') })
  assert.deepEqual(h.run(), { status: 'denied', reason: 'verification-unavailable' })
  assert.deepEqual(h.calls, ['probe', 'open', 'guard', 'marker', 'close'])
  const failing = harness({ markers: [] })
  failing.adapter.close = () => { throw new Error('private fixture detail') }
  assert.deepEqual(failing.run(), { status: 'denied', reason: 'cleanup-failed' })
})

test('a valid pin initializes only the same guarded handle; initialization errors close it', () => {
  const h = harness()
  assert.deepEqual(h.run(), { status: 'admitted', connection: h.handle })
  assert.deepEqual(h.calls, ['probe', 'open', 'guard', 'marker', 'guard', 'initialize', 'guard'])
  const failing = harness()
  const error = new Error('initialization failed')
  assert.throws(() => admitExistingStore({ pin, adapter: failing.adapter, initialize() { throw error } }), error)
  assert.deepEqual(failing.calls, ['probe', 'open', 'guard', 'marker', 'guard', 'close'])
})

test('existing synthetic SQLite data without an owner remains byte-identical', t => {
  const root = mkdtempSync(join(tmpdir(), 'whale-store-startup-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'memory.db')
  const db = new DatabaseSync(file)
  db.exec("CREATE TABLE notes(body TEXT); INSERT INTO notes VALUES ('synthetic legacy')")
  db.close()
  const sha = () => createHash('sha256').update(readFileSync(file)).digest('hex')
  const before = sha()
  const stat = lstatSync(file)
  const target = { state: 'existing', links: stat.nlink, canonical: true, physicalIdentity: Symbol() }
  const read = []
  const adapter = {
    probe: () => target,
    // The test owns a stopped temp fixture; this is NOT a live host adapter.
    openGuardedExisting: () => new DatabaseSync(file, { readOnly: true }),
    isGuardHeld: () => true,
    readMarkers(conn) {
      read.push('owner marker only')
      assert.equal(conn.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get('whale_store_owner'), undefined)
      return []
    },
    close: conn => conn.close(),
  }
  for (const instanceId of [pin.instanceId, randomUUID()]) {
    assert.deepEqual(admitExistingStore({
      pin: { ...pin, instanceId }, adapter, initialize: () => assert.fail('must not start'),
    }), { status: 'denied', reason: 'owner-unrecorded' })
  }
  assert.deepEqual(read, ['owner marker only', 'owner marker only'])
  assert.equal(sha(), before)
  assert.deepEqual(readdirSync(root), ['memory.db'])
})

test('a guard lost during initialization never transfers the connection', () => {
  const h = harness({ checks: [true, true, false] })
  assert.deepEqual(h.run(), { status: 'denied', reason: 'unverified-connection' })
  assert.deepEqual(h.calls, ['probe', 'open', 'guard', 'marker', 'guard', 'initialize', 'guard', 'close'])
})

test('a failing post-initialization check is redacted, then closes the connection', () => {
  const h = harness()
  const guard = h.adapter.isGuardHeld
  h.adapter.isGuardHeld = (...args) => {
    if (h.calls.includes('initialize')) throw new Error('private test detail')
    return guard(...args)
  }
  assert.deepEqual(h.run(), { status: 'denied', reason: 'verification-unavailable' })
  assert.equal(h.calls.at(-1), 'close')
})
