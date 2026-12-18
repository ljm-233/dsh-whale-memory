import assert from 'node:assert/strict'
import test from 'node:test'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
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

test('Web handover metadata and receipts are owner-only and recheck permission at response commit', async () => {
  const { registerRoutes } = await import('../lib/surface/routes.mjs')
  const { createCompactionReminder } = await import('../lib/surface/compaction-reminder.mjs')
  const id='session-a'
  const session={id,header:{},seq:9}
  let grant=Object.freeze([id]), reads=0, release
  const routes=new Map()
  const readCompactionReminder=createCompactionReminder({
    enabled:()=>true,sessionIds:()=>grant,getSession:key=>key===id?session:undefined,
  })
  const hold = () => { reads++; return new Promise(ok=>{release=ok}) }
  registerRoutes({ inject(_deps, cb) {
    cb({ effect: install => install(), webServer: { register(spec) { routes.set(spec.path,spec) } } })
  } }, { readCompactionReminder, readWorkFileReceipt:hold, readHandoverStatus:hold })
  const receiptRoute=routes.get('/dsh-whale-memory/work-file-receipt')
  const statusRoute=routes.get('/dsh-whale-memory/handover-reminder')
  const activeOwner=()=>({principal:{kind:'owner'},signal:new AbortController().signal})
  const call = async (route, method, peer, sid=id) => {
    const result = {}
    await route.handler({ method, url: route.path + '?session=' + sid, headers: { 'x-whale-receipt-check': '1' } }, {
      writeHead(code, headers) { Object.assign(result,{ code, headers }); return this },
      end(body) { result.body = body && JSON.parse(body) },
    }, peer)
    return result
  }
  const readyReceipt={compactionSeq:8,revision:1,files:[]}
  const readyStatus={seq:null,receiptSeq:8,receiptRevision:1}
  for(const route of [receiptRoute,statusRoute]) {
    assert.equal(route.auth,'required')
    const empty=route===receiptRoute ? {receipt:null} : {seq:null,receiptSeq:null,receiptRevision:null}
    const ready=route===receiptRoute ? readyReceipt : readyStatus
    const body=route===receiptRoute ? {receipt:ready} : ready
    const get=(peer=activeOwner())=>call(route,'GET',peer)
    const before=reads
    assert.equal((await get({principal:{kind:'guest'}})).code,403)
    assert.equal((await get(owner)).code,403,'owner peer without a trusted lifetime')
    assert.equal((await get({ ...owner, signal: AbortSignal.abort() })).code,403)
    assert.equal((await call(route,'POST',activeOwner())).code,405)
    assert.deepEqual((await call(route,'GET',activeOwner(),'session-b')).body,empty)
    assert.equal(reads,before)
    const okay=get()
    release(ready)
    assert.deepEqual((await okay).body,body)
    for(const state of ['revoked','regranted','new-revision','peer-aborted','peer-replaced','peer-principal-replaced']){
      const lifetime=new AbortController()
      const peer={principal:{kind:'owner'},signal:lifetime.signal}
      const pending=get(peer)
      // A read already produced trusted metadata. Check again even if the
      // permission changes after its completion but before the HTTP write.
      release(ready)
      if(state==='revoked' || state==='regranted')grant=Object.freeze([])
      if(state==='regranted')grant=Object.freeze([id])
      if(state==='new-revision')session.seq++
      if(state==='peer-aborted')lifetime.abort()
      if(state==='peer-replaced')peer.signal=new AbortController().signal
      if(state==='peer-principal-replaced')peer.principal={kind:'owner'} // same role and signal, new identity
      const result=await pending
      assert.equal(result.headers['cache-control'],'no-store',state)
      if(state.startsWith('peer-')) {
        assert.equal(result.code,403,state)
        assert.equal(result.body,undefined,state)
      } else {
        assert.equal(result.code,200,state)
        assert.deepEqual(result.body,empty,state)
      }
      grant=Object.freeze([id])
    }
  }
})

const reminderPath='/dsh-whale-memory/handover-reminder'
const verifiedEvents=[
  {seq:3,type:'compaction/summary',data:{compactionId:'fixture',shadowedRange:{start:1,end:2}}},
  {seq:4,type:'user/message',data:{source:{kind:'compact-checkpoint',compactionId:'fixture'}},
    sourceEventSeqs:[3],surfaceOp:{op:'replace',startSeq:1,endSeq:2}},
  {seq:5,type:'compaction/end',data:{compactionId:'fixture'}},
]
async function plainReminderGet(route,id,peer) {
  const result={}
  await route.handler({method:'GET',url:reminderPath+'?session='+id}, {
    writeHead(code,headers) { Object.assign(result,{code,headers});return this },
    end(body) { result.body=body && JSON.parse(body) },
  },peer)
  assert.equal(result.headers['cache-control'],'no-store')
  return {code:result.code,body:result.body}
}

test('plain reminder GET only returns the verified sequence and blanks it on reauthorization', async () => {
  const { registerRoutes } = await import('../lib/surface/routes.mjs')
  const { createCompactionReminder } = await import('../lib/surface/compaction-reminder.mjs')
  const id='session-a'
  const peer={...owner,signal:new AbortController().signal}
  let grant=Object.freeze([id]), route, release
  const session={id,seq:6,header:{},readEvents:()=>new Promise(ok=>{release=ok})}
  const readCompactionReminder=createCompactionReminder({
    enabled:()=>true,sessionIds:()=>grant,getSession:key=>key===id?session:undefined,
  })
  registerRoutes({inject(_deps,cb){
    cb({effect:install=>install(),webServer:{register(spec){if(spec.path===reminderPath)route=spec}}})
  }},{
    readCompactionReminder,
    readHandoverStatus(){assert.fail('plain metadata GET must not request receipt status')},
    readWorkFileReceipt(){assert.fail('plain metadata GET must not request a receipt')},
  })
  const before=plainReminderGet(route,id,peer)
  release(verifiedEvents)
  grant=Object.freeze([])
  grant=Object.freeze([id])
  assert.deepEqual(await before,{code:200,body:{seq:null}})
  assert.deepEqual(await plainReminderGet(route,id,peer),{code:200,body:{seq:5}})
})

test('a disposed activation cannot return its pending plain reminder after remount', async t => {
  const { apply } = await import('../lib/index.mjs')
  const id='session-a'
  const dir=mkdtempSync(join(tmpdir(),'whale-owner-activation-'))
  const cleanups=[]
  t.after(() => {
    for (const close of cleanups.reverse()) close()
    rmSync(dir,{recursive:true,force:true})
  })
  const peer={...owner,signal:new AbortController().signal}
  const grant=Object.freeze([id])
  let journalReads=0, release
  const session={id,seq:6,header:{},readEvents(){
    return ++journalReads===1 ? new Promise(ok=>{release=ok}) : verifiedEvents
  }}
  const config={compactionHandoverEnabled:true,compactionHandoverSessionIds:grant}
  function mount() {
    let route, dispose
    apply({
      get(name) {
        if(name==='profileContext')return {dir}
        if(name==='sessions')return {get:key=>key===id?session:undefined}
      },
      inject(deps,cb) {
        if(deps.includes('webServer'))cb({
          effect:install=>install(),
          webServer:{register(spec){if(spec.path===reminderPath)route=spec}},
        })
      },
      on(){},
      effect(install,label){
        if(label==='dsh-whale-memory: db close')cleanups.push(dispose=install())
      },
    },config)
    assert.equal(typeof dispose,'function')
    assert.equal(typeof route?.handler,'function')
    return {route,dispose}
  }

  const original=mount()
  const pending=plainReminderGet(original.route,id,peer)
  assert.equal(journalReads,1)
  original.dispose()
  const current=mount()
  // Keep the owner, same allowlist object, session, header and event sequence.
  // Only the immutable identity of the plugin activation has changed.
  assert.deepEqual(await plainReminderGet(current.route,id,peer),{code:200,body:{seq:5}})
  release(verifiedEvents)
  assert.deepEqual(await pending,{code:200,body:{seq:null}})
  assert.equal(journalReads,2)
})
