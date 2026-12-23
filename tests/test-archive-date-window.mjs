import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { registerArchiveTools } from '../lib/surface/tools-archive.mjs'

function fixture() {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE entries(id INTEGER PRIMARY KEY,u TEXT NOT NULL,a TEXT NOT NULL,t INTEGER,space TEXT)')
  const ins = db.prepare('INSERT INTO entries VALUES(?,?,?,?,?)')
  const add = (id, t, space = 'default') => ins.run(id, '日期线索', '合成回答', t, space)
  // A month/leap-day, spring DST, fall DST, and midnight-forward DST day.
  const days = [[2024, 1, 29], [2024, 2, 10], [2024, 10, 3], [2018, 10, 4]]
  for (const [i, [y,m,d]] of days.entries()) {
    const start = new Date(y,m,d).getTime()
    const end = new Date(y,m,d+1).getTime()
    const base = 1 + i * 10
    add(base,start-1); add(base+1,start); add(base+2,end-1); add(base+3,end)
    add(base+4,start,'foreign'); add(base+5,end-1,'default ')
  }
  // Date constructor's years 0–99 special case must not alter requested year.
  const ancient = new Date(2000,2,1); ancient.setFullYear(99)
  add(51,ancient.getTime()); add(52,new Date(1999,2,1).getTime())
  const apia = new Date(2011,11,31).getTime(); add(61,apia); add(62,apia-1)
  let reads = 0
  const registry = new Map()
  registerArchiveTools({
    inject: (_, fn) => fn({tools:{register: spec => registry.set(spec.name,spec)}}),
  }, { defineTool: s=>s, db:{prepare(sql){reads++;return db.prepare(sql)}}, spaceOf:()=> 'default' })
  const find=registry.get('memory_find')
  const invoke=args=>find.execute(args)
  const snapshot=JSON.stringify(db.prepare('SELECT * FROM entries ORDER BY id').all())
  return { db, invoke, get reads(){return reads}, find, snapshot, days }
}

for (const [i,[from,to]] of [
  ['2024-02-29','2024-03-01'], ['2024-03-10','2024-03-11'],
  ['2024-11-03','2024-11-04'], ['2018-11-04','2018-11-05'],
].entries()) test('local half-open '+from,()=>{
  const f=fixture()
  try {
    const base=1+i*10
    const result=f.invoke({from,to,query:'日期线索',limit:20})
    assert.deepEqual(result.items.map(x=>x.id),[base+2,base+1])
    assert.equal(result.count,2)
    assert.equal(JSON.stringify(f.db.prepare('SELECT * FROM entries ORDER BY id').all()),f.snapshot)
  } finally {f.db.close()}
})

test('omitted and blank bounds retain current behavior',()=>{
  const f=fixture()
  try{
    const a=f.invoke({query:'日期线索',limit:20})
    assert.deepEqual(f.invoke({query:'日期线索',from:' ',to:null,limit:20}),a)
    assert(a.items.length>0)
    assert(a.items.every(x=> ![5,6,15,16,25,26,35,36].includes(x.id)))
  }finally{f.db.close()}
})

test('single valid bound applies even when other is omitted',()=>{
  const f=fixture()
  try{
    const a=f.invoke({from:'2024-11-03'})
    assert.deepEqual(a.items.map(x=>x.id),[24,23,22])
    const b=f.invoke({to:'2024-11-04',limit:20})
    assert(b.items.some(x=>x.id===23))
    assert(!b.items.some(x=>x.id===24))
  }finally{f.db.close()}
})

test('actual requested year below 100, not 1900 + year',()=>{
  const f=fixture()
  try {assert.deepEqual(f.invoke({from:'0099-03-01',to:'0099-03-02'}).items.map(x=>x.id),[51])}
  finally{f.db.close()}
})

for (const value of ['tomorrow','2024-2-01','2024-00-01','2024-13-01','2026-02-29','2024-04-31','2024-01-00','2024-01-32','2024-01-01T00:00:00','not a date',0,[],{}]) {
  for(const side of ['from','to']) test('invalid '+side+' '+JSON.stringify(value),()=>{
    const f=fixture()
    try{
      const result=f.invoke({[side]:value,query:'日期线索'})
      assert.equal(result.count,0)
      assert.deepEqual(result.items,[])
      assert(f.find.output.render({},result)[0].text.includes('无效日期'))
      assert.equal(f.reads,0)
    }finally{f.db.close()}
  })
}

test('Pacific/Apia whole skipped day is invalid, valid elsewhere',()=>{
  const f=fixture()
  try {
    const result=f.invoke({from:'2011-12-30',to:'2011-12-31'})
    if(new Date(2011,11,30).getDate()!==30){
      assert.equal(result.count,0)
      assert(f.find.output.render({},result)[0].text.includes('无效日期'))
      assert.equal(f.reads,0)
    } else assert.deepEqual(result.items.map(x=>x.id),[62])
  } finally{f.db.close()}
})
test('inverted interval explains error instead of silent no-hit',()=>{
  const f=fixture()
  try{
    const result=f.invoke({from:'2024-03-11',to:'2024-03-10'})
    assert.deepEqual(result.items,[])
    assert(f.find.output.render({},result)[0].text.includes('起始日期晚于结束日期'))
    assert.equal(f.reads,0)
  }finally{f.db.close()}
})
test('equal endpoints give genuinely empty interval',()=>{
  const f=fixture()
  try{
    const result=f.invoke({from:'2024-03-10',to:'2024-03-10'})
    assert.equal(result.count,0)
    assert(!f.find.output.render({},result)[0].text.includes('无效日期'))
  }finally{f.db.close()}
})
