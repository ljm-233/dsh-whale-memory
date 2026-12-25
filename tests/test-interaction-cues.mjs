import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createInteractionCues } from '../lib/domain/interaction-cues.mjs'

const access = Object.freeze({
  authorized: true, visibility: 'private', instanceId: 'fish-1', scopeId: 'owner', sessionId: 'chat-1',
})
const selfReport = Object.freeze({ provenance: 'current-user-message', messageId: 'm-1', text: ' 想聊点轻松的。 ' })
const social = { social: true }

test('defaults off; the panel can inspect an explicitly captured source but does not inject', () => {
  const cues = createInteractionCues({ now: () => 100 })
  assert.equal(cues.record(access, selfReport), false)
  cues.configure({ enabled: true })
  assert.equal(cues.record(access, selfReport), true)
  assert.deepEqual(cues.inspect(access), { kind: 'light', text: '对方刚才想聊点轻松的', messageId: 'm-1', at: 100, expiresAt: 1800100 })
  assert.equal(cues.hint(access, social), '')
  cues.configure({ enabled: true, mode: 'tone' })
  assert.match(cues.hint(access, social), /可忽略/u)
  assert.equal(cues.hint(access), '')
  assert.equal(cues.hint(access, { ...social, explicitFormat: true }), '')
})

test('neither copied text nor generated/retrieved sources establish a cue', () => {
  const cues = createInteractionCues()
  cues.configure({ enabled: true })
  for (const provenance of ['assistant-message', 'retrieved-record', 'generated-summary', undefined]) {
    assert.equal(cues.record(access, { ...selfReport, provenance }), false)
  }
  assert.equal(cues.record(access, { ...selfReport, text: '他说想聊点轻松的' }), false)
  assert.equal(cues.record(access, { ...selfReport, messageId: '' }), false)
  assert.equal(cues.inspect(access), null)
})

test('cue access stays scoped to the authorized private conversation and fish', () => {
  const cues = createInteractionCues()
  cues.configure({ enabled: true, mode: 'tone' })
  cues.record(access, selfReport)
  const invalid = [{ instanceId: 'fish-2' }, { scopeId: 'other' }, { sessionId: 'chat-2' },
    { authorized: false }, { visibility: 'group' }, { scopeId: '' }]
  for (const change of invalid) {
    const other = { ...access, ...change }
    assert.equal(cues.inspect(other), null)
    assert.equal(cues.hint(other, social), '')
  }
  assert.equal(cues.record({ ...access, visibility: 'group' }, selfReport), false)
  const copy = cues.inspect(access)
  copy.text = 'mutated'
  assert.notEqual(cues.inspect(access).text, copy.text)
})

test('expiration, clock rollback, disable and revocation clear stored cues', () => {
  let time = 1000
  const cues = createInteractionCues({ now: () => time })
  cues.configure({ enabled: true })
  cues.record(access, selfReport)
  time += 30 * 60_000 - 1
  assert.ok(cues.inspect(access))
  time += 1
  assert.equal(cues.inspect(access), null)
  cues.record(access, selfReport)
  time -= 1
  assert.equal(cues.inspect(access), null)
  cues.record(access, selfReport)
  assert.equal(cues.clear(access), true)
  assert.equal(cues.inspect(access), null)
  cues.record(access, selfReport)
  assert.equal(cues.record(access, { ...selfReport, text: '清除互动线索。' }), true)
  cues.record(access, selfReport)
  cues.configure()
  cues.configure({ enabled: true })
  assert.equal(cues.inspect(access), null)
})

test('bounded storage discards the oldest retained session', () => {
  const cues = createInteractionCues()
  cues.configure({ enabled: true })
  cues.record(access, selfReport)
  for (let i = 0; i < 256; i++) cues.record({ ...access, sessionId: `fresh-${i}` }, selfReport)
  assert.equal(cues.inspect(access), null)
  assert.ok(cues.inspect({ ...access, sessionId: 'fresh-255' }))
})
