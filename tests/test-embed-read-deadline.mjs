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
  for (const [i, bad] of [[], ['1'], [null], [NaN], [Infinity], [1e40], [0,-0], [1e-60,-1e-60], '12', {length:1,0:1}].entries()) {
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

test('invalid historical vectors fall back to lexical recall without changing saved bytes', async () => {
  const { createScorer } = await import('../lib/domain/recall-score.mjs')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(':memory:')
  try {
    const text = '蓝色风筝约定在北岸放飞'
    db.exec('CREATE TABLE saved(id INTEGER PRIMARY KEY, u TEXT, vec BLOB)')
    const put = db.prepare('INSERT INTO saved(u,vec) VALUES(?,?)')
    const get = db.prepare('SELECT id,u,vec FROM saved WHERE id=?')
    const query = { hotIds:new Set(), emotions:[], cues:[], text, queryVec:new Float32Array([1,0]), now:1000, limit:1 }
    const {scoreCold} = createScorer({})
    const score = row => scoreCold({...query, cold:[{...row, t:1000, w:1}]}).scored.map(x=>x.s)
    const reference = score({u:text, vec:null})
    assert.equal(reference.length, 1)
    // A valid orthogonal embedding is not a lexical match; do not disable vector scoring.
    assert.deepEqual(score({u:text, vec:Buffer.from('000000000000803f','hex')}), [])
    for (const hex of ['0000c07f00000000', '0000807f00000000', '0000008000000000', '000102']) {
      const id = put.run(text, Buffer.from(hex,'hex')).lastInsertRowid
      assert.deepEqual(score(get.get(id)), reference, hex)
      assert.equal(Buffer.from(get.get(id).vec).toString('hex'), hex)
    }
  } finally { db.close() }
})

test('invalid historical vectors do not relax the writable maintenance boundary', async t => {
  const { createConsolidator } = await import('../lib/domain/consolidate.mjs')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE entries(id INTEGER PRIMARY KEY,u TEXT,a TEXT,t INTEGER,w REAL,vec BLOB,hot INTEGER,space TEXT); CREATE TABLE entry_evidence(entry_id INTEGER,source TEXT,source_kind TEXT,created INTEGER)')
  const put = db.prepare('INSERT INTO entries VALUES(?,?,?,?,?,?,0,?)')
  put.run(1, '短', '旧坏向量的对话', 1, 1, Buffer.from('010203','hex'), 'default')
  put.run(2, '完整原话甲', '回答甲', 2, 1, Buffer.from('0000803f00000000','hex'), 'default')
  put.run(3, '完整原话乙', '回答乙', 3, 1, Buffer.from('0000803f00000000','hex'), 'default')
  for (let id = 1; id <= 3; id++) db.prepare('INSERT INTO entry_evidence VALUES(?,?,?,?)').run(id, '证据' + id, 'user', id)
  const snapshot = () => [db.prepare('SELECT * FROM entries ORDER BY id').all(), db.prepare('SELECT * FROM entry_evidence ORDER BY entry_id').all()]
  const original = snapshot()
  let tx = 0, stamps = 0, backups = 0
  // Use the actual no-LLM consolidation path and transaction wrapper, with a simulated snapshot receipt.
  const { consolidateNow } = createConsolidator({
    db: { prepare: sql => db.prepare(sql), exec: sql => { if (sql.startsWith('BEGIN')) tx++; return db.exec(sql) } },
    getLlm: () => null, space: () => 'default',
    backupNow: () => { backups++; return { ok:true } }, bumpStat: () => { stamps++ },
  })
  await assert.rejects(() => consolidateNow(), RangeError)
  assert.equal(backups, 1)
  assert.equal(tx, 0)
  assert.equal(stamps, 0)
  assert.deepEqual(snapshot(), original)
})
