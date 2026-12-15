import assert from 'node:assert/strict'
import test from 'node:test'
import { tmpdir } from 'node:os'
import { admitWebOwner, registerOwnerRoute, sendOwnerDiagnostics } from '../lib/surface/web-owner.mjs'
import { registerTools } from '../lib/surface/tools.mjs'

const owner = { principal: { kind: 'owner' } }
test('owner admission trusts the host session and rejects missing or revoked identity', () => {
  const request = {}
  const ctx = { get: () => ({ admit: arg => {
    assert.equal(arg, request)
    return { peer: owner }
  } }) }
  assert.deepEqual(admitWebOwner(ctx, request), { code: 200, peer: owner })
  assert.equal(admitWebOwner({}, request).code, 403)
  assert.equal(admitWebOwner(ctx, request, { principal: { kind: 'guest' } }).code, 403)
  assert.equal(admitWebOwner(ctx, request, { ...owner, signal: AbortSignal.abort() }).code, 403)
  assert.equal(admitWebOwner({ get: () => ({ admit: () => ({ rejection: 401 }) }) }, request).code, 401)
})
test('owner route asks the host for authentication and does not run the handler for guest peers', () => {
  let route, count = 0
  registerOwnerRoute({ webServer: { register(spec) { route = spec } } }, {
    path: '/test', handler() { count++ },
  })
  const response = { writeHead(code) { this.code = code; return this }, end() {} }
  assert.equal(route.auth, 'required')
  route.handler({}, response, { principal: { kind: 'guest' } })
  assert.equal(response.code, 403)
  assert.equal(count, 0)
  route.handler({}, response, owner)
  assert.equal(count, 1)
})
test('diagnostic responses only commit for an active owner', () => {
  const send = peer => {
    const result = {}
    sendOwnerDiagnostics({}, {}, {
      writeHead(code, headers) { Object.assign(result, { code, headers }); return this },
      end(body) { result.body = body },
    }, peer, { diagnostic: 'synthetic' })
    return result
  }
  const ok = send(owner)
  assert.equal(ok.code, 200)
  assert.equal(ok.headers['cache-control'], 'no-store')
  assert.deepEqual(JSON.parse(ok.body), { diagnostic: 'synthetic' })
  for (const peer of [undefined, { principal: { kind: 'guest' } }, { ...owner, signal: AbortSignal.abort() }]) {
    assert.deepEqual(send(peer), { code: 403, headers: { 'cache-control': 'no-store' }, body: undefined })
  }
})
test('revoking a synthetic memory edit while embedding is pending cancels the write', async () => {
  let tool, allowed = true, embedStarts = 0, release
  const pending = new Promise(resolve => { release = resolve })
  registerTools({ on() {}, inject(_names, callback) { callback({ tools: {}, effect: install => install() }) } }, {
    registerTool(_tools, spec) {
      if (spec.name === 'memory_correct') tool = spec
      return () => {}
    },
    db: { prepare() { assert.fail('no persistence is permitted for a revoked edit') } },
    embedTexts: async () => { embedStarts++; return pending },
    canEdit: () => allowed,
  })
  const edit = tool.execute({ id: 1, correction: 'synthetic corrected text' }, { agent: { id: 'fixture' } })
  assert.equal(embedStarts, 1)
  allowed = false
  release([[1, 0]])
  assert.deepEqual(await edit, { ok: false, reason: 'not-authorized' })
})

import { openMemory } from '../lib/core/schema.mjs'
import { correctEntry, retractEntry } from '../lib/core/entries.mjs'
test('scoped edits can only change records in their own space', () => {
  const db = openMemory({ memoryDir: tmpdir(), dbPath: ':memory:' })
  try {
    const make = db.prepare("INSERT INTO entries(u,a,t,w,emo,hot,space) VALUES(?,?,1,1,'[]',1,?)")
    const other = Number(make.run('synthetic other', '', 'other').lastInsertRowid)
    const current = Number(make.run('synthetic own', '', 'default').lastInsertRowid)
    assert.deepEqual(correctEntry(db, { id: other, text: 'edited', space: 'default' }), { ok: false, reason: 'not-found' })
    assert.deepEqual(retractEntry(db, { id: other, space: 'default' }), { ok: false, reason: 'not-found' })
    assert.equal(correctEntry(db, { id: current, text: 'edited', space: 'default' }).ok, true)
    assert.equal(db.prepare('SELECT u FROM entries WHERE id=?').get(other).u, 'synthetic other')
  } finally { db.close() }
})

test('file-read receipt needs an owner GET and never enters a shared route', async () => {
  const { registerRoutes } = await import('../lib/surface/routes.mjs')
  let route, reads = 0
  registerRoutes({ inject(_deps, cb) {
    cb({ effect: install => install(), webServer: { register(spec) {
      if (spec.path === '/dsh-whale-memory/work-file-receipt') route = spec
    } } })
  } }, {
    readWorkFileReceipt(id) {
      reads++
      return id === 'session-a' ? { compactionSeq: 8, files: [] } : null
    },
  })
  assert.equal(route.auth, 'required')
  const call = async (method, peer, id = 'session-a') => {
    const result = {}
    await route.handler({ method, url: route.path + '?session=' + id }, {
      writeHead(code, headers) { Object.assign(result,{ code, headers }); return this },
      end(body) { result.body = body && JSON.parse(body) },
    }, peer)
    return result
  }
  assert.equal((await call('GET', { principal: { kind: 'guest' } })).code, 403)
  assert.equal((await call('GET', { ...owner, signal: AbortSignal.abort() })).code, 403)
  assert.equal((await call('POST', owner)).code, 405)
  assert.equal(reads, 0)
  assert.deepEqual((await call('GET', owner, 'session-b')).body, { receipt: null })
  const ok = await call('GET', owner)
  assert.deepEqual(ok.body, { receipt: { compactionSeq: 8, files: [] } })
  assert.equal(ok.headers['cache-control'], 'no-store')
  assert.equal(reads, 2)
})
