import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'

let plugin
const createElement = (type, props, ...children) => ({ type, props, children })
runInNewContext(readFileSync(new URL('./client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load: ({ factory }) => { plugin = factory(() => ({ createElement })) } } },
})
const { parsePreviewDraft: parse } = plugin.__test
test('parses only explicit separators in 2–3 user-supplied parts; plain text is preserved', () => {
  assert.deepEqual(Array.from(parse('灯塔\r\n‹分条›\r\n<em>只作文字</em>\r\n尾行').parts), ['灯塔', '<em>只作文字</em>\n尾行'])
  assert.deepEqual(Array.from(parse('甲\n‹分条›\n乙\n‹分条›\n丙').parts), ['甲','乙','丙'])
  for (const input of ['一条而已', '甲 ‹分条› 乙', '甲\n‹分条›\n', '甲\n‹分条›\n乙\n‹分条›\n丙\n‹分条›\n丁'])
    assert.ok(parse(input).error)
})
test('rejects oversized and control-character drafts instead of displaying part of them', () => {
  assert.ok(parse('甲' + String.fromCharCode(0) + '\n‹分条›\n乙').error)
  assert.ok(parse('甲'.repeat(501) + '\n‹分条›\n乙').error)
  assert.ok(parse('甲'.repeat(451) + '\n‹分条›\n' + '乙'.repeat(450)).error)
  assert.ok(parse('字'.repeat(1101)).error)
})
test('registers only a session-keyed dock contribution, with no preview on missing binding', () => {
  let options, render
  plugin.apply({ slots: { inject: (name, setup) => {
    assert.equal(name, 'conversation.input.dock'); return setup()
  }, register: (x, fn) => { options=x; render=fn } } })
  assert.equal(options.name, 'conversation.input.dock')
  assert.equal(render(options.inject(undefined)), null)
  assert.equal(render(options.inject('session-a')).props.key, 'session-a')
  assert.equal(render(options.inject('session-b')).props.key, 'session-b')
})

test('an older or unavailable Web surface does not register or fall back to another UI slot', () => {
  assert.doesNotThrow(() => plugin.apply({}))
  assert.doesNotThrow(() => plugin.apply({ slots: { register: () => assert.fail('no slot injection service') } }))
  let registrations = 0
  plugin.apply({ slots: {
    inject: (name, _setup) => { assert.equal(name, 'conversation.input.dock') },
    register: () => { registrations++ },
  } })
  assert.equal(registrations,0,'host without the dock never activates the setup callback')
})
