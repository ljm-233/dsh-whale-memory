import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRelationshipExpression } from '../lib/domain/relationship-expression.mjs'

const sessions = Object.freeze(['one', 'two', 'three', 'four', 'five'])
const access = (sessionId = 'one', changes = {}) => ({
  authorized: true, visibility: 'private', instanceId: 'fish-1', relationshipId: 'friend-1',
  sessionId, authorizedSessionIds: sessions, ...changes,
})
const clean = Object.freeze({
  provenance: 'current-assistant-reply', social: true, guided: false, toolsUsed: false, hintShown: false,
  explicitFormat: false, explicitInstanceStyle: false,
})
const brief = [{ type: 'text', text: '刚到家，先歇会儿' }]
const reflective = [{ type: 'text', text: '刚好遇见一场雨，回来的路上路灯亮得很早，照在水面上像一串摆歪了的橘子。回家以后也不赶时间，想先坐一会儿，把今天想说的话慢慢说完。' }]
const social = { social: true }

test('default off; manual choices are reversible and have lower priority than current formatting or style', () => {
  const expression = createRelationshipExpression()
  assert.equal(expression.setChoice(access(), 'brief'), false)
  expression.configure({ enabled: true })
  assert.equal(expression.setChoice(access(), 'invalid'), false)
  assert.equal(expression.setChoice(access(), 'brief'), true)
  assert.deepEqual(expression.inspect(access()), { mode: 'brief', tendency: 'brief', samples: 0 })
  assert.match(expression.hint(access(), social), /可忽略.*简洁/u)
  assert.equal(expression.hint(access()), '')
  assert.equal(expression.hint(access(), { ...social, explicitFormat: true }), '')
  assert.equal(expression.hint(access(), { ...social, explicitInstanceStyle: true }), '')
  assert.equal(expression.setChoice(access(), 'off'), true)
  assert.equal(expression.inspect(access()), null)
  expression.setChoice(access(), 'reflective')
  expression.configure()
  expression.configure({ enabled: true })
  assert.equal(expression.inspect(access()), null)
})

test('auto requires three distinct sessions and 75 percent agreement', () => {
  const expression = createRelationshipExpression()
  expression.configure({ enabled: true })
  expression.setChoice(access(), 'auto')
  for (const session of sessions.slice(0, 3)) {
    assert.equal(expression.sample(access(session), { ...clean, content: brief }), true)
    assert.equal(expression.sample(access(session), { ...clean, content: brief }), false)
  }
  assert.deepEqual(expression.inspect(access()), { mode: 'auto', tendency: 'brief', samples: 3 })
  assert.equal(expression.sample(access('four'), { ...clean, content: reflective }), true)
  assert.deepEqual(expression.inspect(access()), { mode: 'auto', tendency: 'brief', samples: 4 })
  assert.equal(expression.sample(access('five'), { ...clean, content: reflective }), true)
  assert.deepEqual(expression.inspect(access()), { mode: 'auto', tendency: null, samples: 5 })
  expression.setChoice(access(), 'reflective')
  assert.equal(expression.inspect(access()).samples, 0)
  expression.setChoice(access(), 'auto')
  assert.deepEqual(expression.inspect(access()), { mode: 'auto', tendency: null, samples: 0 })
})

test('guided, projected, technical, tool-assisted or malformed turns cannot vote', () => {
  const expression = createRelationshipExpression()
  expression.configure({ enabled: true })
  expression.setChoice(access(), 'auto')
  for (const change of [{ provenance: 'stored-reply' }, { social: false }, { guided: true },
    { toolsUsed: true }, { hintShown: true }, { explicitFormat: true }, { explicitInstanceStyle: true },
    { guided: undefined }, { content: [...brief, ...brief] }, { content: [{ type: 'text', text: '按要求\n分两条' }] }]) {
    assert.equal(expression.sample(access(), { ...clean, content: brief, ...change }), false)
  }
  assert.equal(expression.inspect(access()).samples, 0)
  assert.equal(expression.sample(access(), { ...clean, content: brief }), true)
})

test('authorization is isolated and membership changes discard samples, not merely hide them', () => {
  const expression = createRelationshipExpression()
  expression.configure({ enabled: true })
  expression.setChoice(access(), 'auto')
  for (const session of sessions.slice(0, 3)) expression.sample(access(session), { ...clean, content: brief })
  for (const change of [{ instanceId: 'fish-2' }, { relationshipId: 'friend-2' }, { visibility: 'group' },
    { authorized: false }, { authorizedSessionIds: ['two'] }]) {
    assert.equal(expression.inspect(access('one', change)), null)
    assert.equal(expression.hint(access('one', change), social), '')
  }
  assert.deepEqual(expression.inspect(access('one', { authorizedSessionIds: ['one', 'two'] })),
    { mode: 'auto', tendency: null, samples: 2 })
  assert.equal(expression.inspect(access()).samples, 2)
  assert.equal(expression.revokeSession(access(), 'two'), true)
  assert.equal(expression.inspect(access()).samples, 1)
  assert.equal(expression.revokeSession(access(), 'one'), true)
  assert.equal(expression.inspect(access()), null)
})

test('categorical samples expire and clock rollback drops stale samples', () => {
  let time = 2000
  const expression = createRelationshipExpression({ now: () => time })
  expression.configure({ enabled: true })
  expression.setChoice(access(), 'auto')
  expression.sample(access(), { ...clean, content: brief })
  time += 30 * 86400_000 - 1
  assert.equal(expression.inspect(access()).samples, 1)
  time += 1
  assert.equal(expression.inspect(access()).samples, 0)
  expression.sample(access(), { ...clean, content: brief })
  time -= 1
  assert.equal(expression.inspect(access()).samples, 0)
})

test('sample and relationship capacities bound process memory', () => {
  const expression = createRelationshipExpression()
  expression.configure({ enabled: true })
  const manySessions = Array.from({ length: 65 }, (_, i) => `s-${i}`)
  const many = session => access(session, { authorizedSessionIds: manySessions })
  expression.setChoice(many(manySessions[0]), 'auto')
  for (const session of manySessions) expression.sample(many(session), { ...clean, content: brief })
  assert.equal(expression.inspect(many(manySessions[0])).samples, 64)
  for (let i = 0; i < 256; i++) expression.setChoice(access('one', { relationshipId: `new-${i}` }), 'brief')
  assert.equal(expression.inspect(access()), null)
})
