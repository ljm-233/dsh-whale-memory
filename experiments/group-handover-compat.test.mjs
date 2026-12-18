// Isolated compatibility bench. This file is not loaded by any runtime.
import assert from 'node:assert/strict'
import test from 'node:test'

const ALIAS = /^\/(?:group-handover|群交接)(?=\s|$)/iu
const COMMAND = 'group-handover'
const deny = () => ({ kind: 'unavailable' })

function resolve({ readBindings, publicSnapshot, sessionId }) {
  if (typeof sessionId !== 'string' || !sessionId) return null
  const inventory = readBindings()
  if (inventory?.complete !== true || !Array.isArray(inventory.matches)) return null
  const matches = inventory.matches.filter(row => row?.sessionId === sessionId)
  if (matches.length !== 1) return null
  const binding = matches[0]
  if (binding.channel !== 'qq' || binding.chatType !== 'group' ||
      typeof binding.botId !== 'string' || !binding.botId || typeof binding.groupId !== 'string' || !binding.groupId) return null
  const token = binding.bindingRevision
  if (typeof token !== 'string' || !token || typeof inventory.generation !== 'string' || !inventory.generation) return null
  const snapshot = publicSnapshot()
  if (!snapshot || snapshot.approved !== true || typeof snapshot.revision !== 'string' || !snapshot.revision ||
      snapshot.botId !== binding.botId || snapshot.groupId !== binding.groupId ||
      snapshot.sessionId !== binding.sessionId || snapshot.bindingRevision !== token) return null
  const lines = [snapshot.progress, snapshot.status, snapshot.next]
  if (lines.some(line => typeof line !== 'string' || line.trim() === '' || [...line].length > 60 || /[\u0000-\u001f\u007f]/u.test(line))) return null
  return {
    proof: JSON.stringify([sessionId, binding.botId, binding.groupId, token, inventory.generation, snapshot.revision, ...lines]),
    binding,
    lines,
  }
}

async function web({ attachedSession, isOwner, beforeDisplay = async () => {}, ...deps }) {
  if (isOwner() !== true) return deny()
  const sessionId = attachedSession()
  if (!sessionId) return deny()
  const first = resolve({ ...deps, sessionId })
  if (!first) return deny()
  await beforeDisplay()
  const current = resolve({ ...deps, sessionId })
  if (isOwner() !== true || attachedSession() !== sessionId || current?.proof !== first.proof) return deny()
  return { kind: 'web-only', lines: current.lines }
}

async function qq({ event, allowed, prompt, beforeReply = async () => {}, ...deps }) {
  const text = typeof event.text === 'string' ? event.text.trim() : ''
  const alias = ALIAS.exec(text)
  if (!alias) return prompt(text)
  if (event.addressed !== true || alias[0].length !== text.length || event.quoted ||
      event.attachments?.length || event.chatType !== 'group' || !event.messageId) return deny()
  if (allowed(COMMAND) !== true) return deny()
  const sessionId = event.committedSessionId
  if (!sessionId) return deny()
  const first = resolve({ ...deps, sessionId })
  if (!first || first.binding.botId !== event.botId || first.binding.groupId !== event.groupId) return deny()
  await beforeReply()
  const current = resolve({ ...deps, sessionId })
  if (allowed(COMMAND) !== true || current?.proof !== first.proof) return deny()
  // Describe a passive reply; do not dispatch, resolve a target, or execute a command.
  return { kind: 'passive-reply-plan', messageId: event.messageId, lines: current.lines }
}

const lines = ['合成工作：检查交接', '合成状态：已通过', '合成下一步：复核']
function fixture() {
  const binding = { channel: 'qq', chatType: 'group', botId: 'fixture-bot', groupId: 'fixture-group',
    sessionId: 'fixture-original', bindingRevision: 'fixture-bind-1' }
  const state = {
    inventory: { complete: true, generation: 'fixture-host-1', matches: [binding] },
    owner: true, commandGranted: true, selected: binding.sessionId, model: [],
    snapshot: { ...binding, approved: true, revision: 'fixture-snapshot-1',
      progress: lines[0], status: lines[1], next: lines[2] },
  }
  const deps = {
    readBindings: () => state.inventory,
    publicSnapshot: () => state.snapshot,
    attachedSession: () => state.selected,
    isOwner: () => state.owner,
    allowed: command => command === COMMAND && state.commandGranted,
    prompt: text => { state.model.push(text); return { kind: 'ordinary' } },
  }
  const event = { addressed: true, chatType: 'group', botId: binding.botId, groupId: binding.groupId,
    committedSessionId: binding.sessionId, messageId: 'fixture-message', text: '/group-handover' }
  return { state, deps, event, binding }
}

test('Web owner on the original session and both group aliases see the same approved lines', async () => {
  const { state, deps, event } = fixture()
  assert.deepEqual(await web(deps), { kind: 'web-only', lines })
  for (const text of ['/group-handover', '/群交接']) {
    assert.deepEqual(await qq({ ...deps, event: { ...event, text } }), {
      kind: 'passive-reply-plan', messageId: event.messageId, lines,
    })
  }
  assert.deepEqual(state.model, [])
})

test('quote, files, arguments, and non-addressed group input never become model prompts', async () => {
  const { state, deps, event } = fixture()
  for (const change of [
    { quoted: true }, { attachments: ['fixture'] }, { text: '/群交接 more' }, { addressed: false },
  ]) assert.deepEqual(await qq({ ...deps, event: { ...event, ...change } }), deny())
  assert.deepEqual(state.model, [])
  assert.deepEqual(await qq({ ...deps, event: { ...event, text: '普通合成对话' } }), { kind: 'ordinary' })
  assert.deepEqual(state.model, ['普通合成对话'])
})

test('both views refuse missing, incomplete, multiple, private, and differently bound routes', async () => {
  for (const mode of ['missing', 'incomplete', 'multiple', 'private', 'rebound']) {
    const { state, deps, event, binding } = fixture()
    if (mode === 'missing') state.inventory = null
    if (mode === 'incomplete') state.inventory.complete = false
    if (mode === 'multiple') state.inventory.matches.push({ ...binding, groupId: 'fixture-other' })
    if (mode === 'private') binding.chatType = 'private'
    if (mode === 'rebound') binding.bindingRevision = 'fixture-bind-2'
    assert.deepEqual(await web(deps), deny(), mode)
    assert.deepEqual(await qq({ ...deps, event }), deny(), mode)
    assert.deepEqual(state.model, [])
  }
})

test('Web owner authorization and QQ command permission remain separate', async () => {
  const { state, deps, event } = fixture()
  state.owner = false
  assert.deepEqual(await web(deps), deny())
  assert.equal((await qq({ ...deps, event })).kind, 'passive-reply-plan')
  state.commandGranted = false
  state.owner = true
  assert.deepEqual(await qq({ ...deps, event: { ...event, text: '/群交接' } }), deny())
  assert.equal((await web(deps)).kind, 'web-only')
  assert.deepEqual(state.model, [])
})

test('in-flight rebind, restart and grant revocation invalidate a projected reply', async () => {
  for (const mode of ['rebound', 'restart', 'permission', 'snapshot']) {
    const { state, deps, event, binding } = fixture()
    const beforeReply = () => {
      if (mode === 'rebound') binding.bindingRevision = 'fixture-bind-2'
      if (mode === 'restart') state.inventory.generation = 'fixture-host-2'
      if (mode === 'permission') state.commandGranted = false
      if (mode === 'snapshot') state.snapshot = null
    }
    assert.deepEqual(await qq({ ...deps, event, beforeReply }), deny(), mode)
    assert.deepEqual(state.model, [])
  }
})

test('Web switching, owner revocation and limits never return partial content', async () => {
  for (const mode of ['switch', 'owner', 'length', 'control']) {
    const { state, deps } = fixture()
    const beforeDisplay = () => {
      if (mode === 'switch') state.selected = 'fixture-other-session'
      if (mode === 'owner') state.owner = false
      if (mode === 'length') state.snapshot.status = '长'.repeat(61)
      if (mode === 'control') state.snapshot.status = '合成\n另起一行'
    }
    assert.deepEqual(await web({ ...deps, beforeDisplay }), deny(), mode)
  }
})

test('a recognized QQ command is tied to the original provider message and committed bot/group/session', async () => {
  const { state, deps, event } = fixture()
  for (const change of [
    { messageId: null }, { botId: 'fixture-other-bot' }, { groupId: 'fixture-other-group' },
    { committedSessionId: null }, { committedSessionId: 'fixture-other-session' },
  ]) assert.deepEqual(await qq({ ...deps, event: { ...event, ...change } }), deny())
  assert.deepEqual(state.model, [])
})
