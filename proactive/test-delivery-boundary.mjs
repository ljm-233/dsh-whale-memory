import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { apply, hasFreshEvents } from './lib/index.mjs'

const root = mkdtempSync(join(tmpdir(), 'whale-delivery-'))
const dbPath = join(root, 'memory.db')
const db = new DatabaseSync(dbPath)
db.exec('CREATE TABLE events (at INTEGER, session TEXT, kind TEXT)')
db.prepare('INSERT INTO events VALUES (?,?,?)').run(3000, 'other-session', 'user')
db.prepare('INSERT INTO events VALUES (?,?,?)').run(3500, 'bound-session', 'assistant')
db.close()
assert.equal(hasFreshEvents(0, dbPath, { sessionId: 'bound-session' }), false)
assert.equal(hasFreshEvents(0, dbPath, { sessionId: 'other-session' }), true)
assert.equal(hasFreshEvents(0, ''), null)

function mount(config) {
  const routes = new Map(), listeners = [], cleanup = []
  let sends = 0
  const effect = (setup) => {
    const teardown = setup()
    if (typeof teardown === 'function') cleanup.push(teardown)
  }
  const ctx = {
    effect,
    on: (event, callback) => { if (event === 'session/event') listeners.push(callback) },
    inject: (deps, setup) => {
      if (deps.includes('dshIm')) setup({ dshIm: { send: async () => { sends++; throw new Error('network not allowed in tests') } } })
      if (deps.includes('webServer')) setup({ effect, webServer: { register: (route) => { routes.set(route.path, route.handler) } } })
    },
  }
  apply(ctx, config)
  const request = (path, method) => new Promise((done, fail) => {
    const res = { writeHead: () => res, end: (data) => done(JSON.parse(data)) }
    Promise.resolve(routes.get(path)({ method }, res)).catch(fail)
  })
  return {
    preview: () => request('/dsh-proactive-message/send', 'POST'),
    status: () => request('/dsh-proactive-message/status', 'GET'),
    message: (id) => listeners.forEach(fn => fn({ id }, { type: 'user/message', data: { source: { kind: 'user' } } })),
    verifyNoSends: () => assert.equal(sends, 0),
    close: () => cleanup.forEach(fn => fn()),
  }
}

try {
  const base = { botId: 'fixture-bot', targetId: 'fixture-target', memoryDb: dbPath, quietStart: 0, quietEnd: 0, silenceHours: 0 }
  for (const [cfg, reason] of [
    [{ ...base, targetSessionId: 'bound-session', statePath: join(root,'default') }, 'preview-only'],
    [{ ...base, deliveryEnabled: true, statePath: join(root,'unbound') }, 'unbound-target'],
    [{ ...base, deliveryEnabled: true, targetSessionId: 'bound-session', statePath: join(root,'scoped') }, 'no-target-user-event'],
  ]) {
    const app = mount(cfg)
    try {
      app.message('other-session')
      assert.equal((await app.status()).state.lastUserMessageAt, null)
      assert.deepEqual(await app.preview(), { sent: false, preview: true, eligible: false, reason })
      app.verifyNoSends()
    } finally { app.close() }
  }
  const eligible = mount({ ...base, deliveryEnabled: true, targetSessionId: 'other-session', statePath: join(root,'ready') })
  try {
    const preview = await eligible.preview()
    assert.equal(preview.sent, false)
    assert.equal(preview.eligible, true)
    assert.equal(preview.preview, true)
    eligible.verifyNoSends()
  } finally { eligible.close() }
} finally { rmSync(root, { recursive: true, force: true }) }
console.log('OK delivery boundary: opt-in, exact bound user session, non-sending preview')
