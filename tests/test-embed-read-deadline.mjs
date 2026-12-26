import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EMBED_TIMEOUT_MS } from '../lib/constants.mjs'
import { embedTexts } from '../lib/vector.mjs'

const untilAbort = (signal) => new Promise((_, reject) => {
  if (signal.aborted) reject(signal.reason)
  else signal.addEventListener('abort', () => reject(signal.reason), { once:true })
})

test('the same deadline covers both response headers and reading the result', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] })
  let signal
  const parsing = Promise.withResolvers()
  t.mock.method(globalThis,'fetch',async (_,opts) => {
    signal = opts.signal
    return { ok:true, json:() => { parsing.resolve(); return untilAbort(signal) } }
  })
  const pending = embedTexts(['mock response body'])
  await parsing.promise
  t.mock.timers.tick(EMBED_TIMEOUT_MS - 1)
  assert.equal(signal.aborted,false)
  t.mock.timers.tick(1)
  assert.equal(signal.aborted,true)
  assert.equal(await pending,null)
})

test('a header delay still returns null at the existing deadline', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] })
  let signal
  t.mock.method(globalThis,'fetch',(_,opts) => {
    signal = opts.signal
    return untilAbort(signal)
  })
  const pending = embedTexts(['mock response headers'])
  t.mock.timers.tick(EMBED_TIMEOUT_MS)
  assert.equal(signal.aborted,true)
  assert.equal(await pending,null)
})

test('a normal embedding completes and clears its deadline, and a cache hit does not refetch',async t => {
  t.mock.timers.enable({ apis:['setTimeout'] })
  let signal
  const request = t.mock.method(globalThis,'fetch',async (_,opts) => {
    signal = opts.signal
    return {ok:true,json:async()=>({vectors:[[1,0]]})}
  })
  const got=await embedTexts(['fast fake vector'])
  assert.deepEqual(got.map(x=>Array.from(x)),[[1,0]])
  t.mock.timers.tick(EMBED_TIMEOUT_MS + 10)
  assert.equal(signal.aborted,false)
  assert.deepEqual(await embedTexts(['fast fake vector']),got)
  assert.equal(request.mock.callCount(),1)
})

test('non-success and malformed responses degrade without caching a failure',async t => {
  let parseCount=0
  let call=0
  t.mock.method(globalThis,'fetch',async () => {
    call++
    if (call === 1) return {ok:false,json:async()=>{parseCount++; return {vectors:[[2,0]]}}}
    if (call === 2) return {ok:true,json:async()=>{parseCount++;throw new SyntaxError('synthetic invalid JSON')}}
    return {ok:true,json:async()=>{parseCount++;return {vectors:[[2,0]]}}}
  })
  assert.equal(await embedTexts(['retry synthetic embedding']),null)
  assert.equal(parseCount,0)
  assert.equal(await embedTexts(['retry synthetic embedding']),null)
  assert.deepEqual((await embedTexts(['retry synthetic embedding'])).map(x=>Array.from(x)),[[2,0]])
  assert.equal(parseCount,2)
})

test('batch partition and failure contract stay unchanged',async t => {
  const counts=[]
  t.mock.method(globalThis,'fetch',async (_,opts) => {
    counts.push(JSON.parse(opts.body).texts.length)
    return {ok:true,json:async()=>({vectors:Array.from({length:counts.length===1?8:0},()=>[1,0])})}
  })
  assert.equal(await embedTexts(Array.from({length:9},(_,i)=>'synthetic '+i)),null)
  assert.deepEqual(counts,[8,1])
})

test('a body that exceeds its budget releases the same-space writer queue and preserves the turns',async t => {
  const { openMemory } = await import('../lib/core/schema.mjs')
  const { createWriter } = await import('../lib/writer.mjs')
  const root=mkdtempSync(join(tmpdir(),'whale-embed-queue-'))
  const db=openMemory({memoryDir:root,dbPath:join(root,'memory.db'),config:{},space:()=> 'default'})
  t.after(()=>{ db.close(); rmSync(root,{recursive:true,force:true}) })
  const parsing=Promise.withResolvers()
  const later=Promise.withResolvers()
  t.mock.timers.enable({apis:['setTimeout']})
  t.mock.method(globalThis,'fetch',async (_,opts)=>{
    const [input]=JSON.parse(opts.body).texts
    return {ok:true,json:()=>{
      if(input==='earlier body') {
        parsing.resolve()
        return untilAbort(opts.signal)
      }
      later.resolve()
      return {vectors:[[1,0]]}
    }}
  })
  const writer=createWriter({db,space:()=> 'default'})
  writer.setUser('earlier body','','r1')
  const first=writer.flush('r1')
  writer.setUser('later body','','r2')
  const second=writer.flush('r2')
  await Promise.all([parsing.promise,later.promise])
  await Promise.resolve()
  t.mock.timers.tick(EMBED_TIMEOUT_MS)
  await Promise.all([first,second])
  const rows=db.prepare('SELECT u,length(vec) AS bytes FROM entries ORDER BY id').all()
  assert.deepEqual(rows.map(x=>x.u),['earlier body','later body'])
  assert.deepEqual(rows.map(x=>x.bytes),[null,8])
})

test('invalid vectors never poison a retry with the same text', async t => {
  let result
  t.mock.method(globalThis, 'fetch', async () => ({ ok:true, json:async () => result }))
  for (const [i, bad] of [[], ['1'], [null], [NaN], [Infinity], [1e40], '12', {length:1,0:1}].entries()) {
    const key = ['invalid shape ' + i]
    result = { vectors:[bad] }
    assert.equal(await embedTexts(key), null)
    result = { vectors:[[0,.5,-1]], dims:3 }
    assert.deepEqual(await embedTexts(key), [new Float32Array([0,.5,-1])])
  }
})

test('dimension mismatch rejects the entire call, including across chunks', async t => {
  let result
  t.mock.method(globalThis, 'fetch', async () => ({ ok:true, json:async () => result.shift() }))
  result = [{vectors:[[1,0]],dims:3}, {vectors:[[1],[1,0]]},
    {vectors:Array(8).fill([1,0])}, {vectors:[[1]]}]
  for (const n of [1,2,9]) assert.equal(await embedTexts(Array(n).fill('dimension mismatch')), null)
  assert.equal(result.length, 0)
})

test('bad embeddings keep evidence, allow lexical recall and leave existing vectors intact', async t => {
  const { openMemory } = await import('../lib/core/schema.mjs')
  const { createWriter } = await import('../lib/writer.mjs')
  const { tidyMemory } = await import('../lib/tidy.mjs')
  const { createCardSources } = await import('../lib/domain/recall-assoc.mjs')
  const { createScorer } = await import('../lib/domain/recall-score.mjs')
  const memoryDir = mkdtempSync(join(tmpdir(),'whale-vector-'))
  const space = () => 'default'
  const db = openMemory({memoryDir,dbPath:join(memoryDir,'memory.db'),config:{},space})
  t.after(() => { db.close(); rmSync(memoryDir,{recursive:true,force:true}) })
  let vector = [1,0]
  t.mock.method(globalThis,'fetch',async () => ({ok:true,json:async()=>({vectors:[vector]})}))
  const writer = createWriter({db,space})
  const write = async u => {
    writer.setUser(u,'','turn')
    writer.setAssistant('合成回复','turn')
    await writer.flush('turn')
  }
  await write('蓝色风筝约定在北岸放飞')
  const stored = () => db.prepare('SELECT vec FROM entries ORDER BY id LIMIT 1').get().vec
  const original = stored()
  assert.equal(original.length,8)
  db.exec('UPDATE entries SET hot=0')
  vector = [1e40,0]
  const cards = createCardSources({db,memoryDir,space,recentPairs:()=>3,scorer:createScorer({})})
  assert.ok(await cards.associate('fixture','蓝色风筝约定在北岸放飞了吗'))
  await write('合成消息')
  const row = () => db.prepare('SELECT u,a,length(vec) AS bytes FROM entries ORDER BY id DESC LIMIT 1').get()
  const evidence = () => db.prepare('SELECT source,source_kind FROM entry_evidence ORDER BY rowid DESC LIMIT 2').all()
  assert.deepEqual(Object.values(row()),['合成消息','合成回复',null])
  const before = evidence()
  assert.deepEqual(before.map(Object.values),[['合成回复','assistant'],['合成消息','user']])
  assert.equal((await tidyMemory(db,{embedTexts})).failed,1)
  assert.equal(row().bytes,null)
  vector = [0,.5]
  assert.equal((await tidyMemory(db,{embedTexts})).filled,1)
  assert.deepEqual(Object.values(row()),['合成消息','合成回复',8])
  assert.deepEqual(evidence(),before)
  assert.deepEqual(stored(),original)
})
