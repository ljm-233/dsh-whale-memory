import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {registerArchiveTools} from '../lib/surface/tools-archive.mjs'

test('memory_find matches literal case-sensitive text in requested stored side only',async t=>{
  const db=new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE entries(id INTEGER PRIMARY KEY, u TEXT NOT NULL, a TEXT NOT NULL, t INTEGER NOT NULL, space TEXT NOT NULL)')
    const insert=db.prepare('INSERT INTO entries VALUES(?,?,?,?,?)')
    const rows=[
      [1,'SYNTHETIC_USER AbC 50% foo_bar','SYNTHETIC_REPLY',100,'default'],
      [2,'SYNTHETIC_OTHER','SYNTHETIC_ASSIST AbC 50% foo_bar',200,'default'],
      [3,'SYNTHETIC_BOTH AbC','SYNTHETIC_BOTH AbC',300,'default'],
      [4,'SYNTHETIC_DECOY abc 500 fooXbar','reply',400,'default'],
      [5,'SYNTHETIC_FOREIGN AbC 50% foo_bar','forbidden AbC',500,'other'],
      [6,'','SYNTHETIC_ME AbC',600,'default'],
      [7,'SYNTHETIC_ONLY_USER AbC','',700,'default'],
      [8,'SYNTHETIC_LITERAL !','SYNTHETIC_ASSISTANT %_',800,'default'],
      [9,'中文鲸🐳NUL\0TAIL','合成回应',900,'default'],
    ]
    for(const row of rows)insert.run(...row)
    const registry=new Map()
    registerArchiveTools({inject:(_deps,c)=>c({tools:{register:t=>registry.set(t.name,t)}})},
      {defineTool:s=>s,db,spaceOf:()=> 'default'})
    const find=registry.get('memory_find')
    const read=registry.get('memory_read')
    const snapshot=JSON.stringify(db.prepare('SELECT * FROM entries ORDER BY id').all())
    const cases=[
      [{query:'AbC',who:'any'},[7,6,3,2,1]],
      [{query:'AbC',who:'user'},[7,3,1]],
      [{query:'AbC',who:'me'},[6,3,2]],
      [{query:'abc'},[4]],
      [{query:'50%'},[2,1]],
      [{query:'foo_bar'},[2,1]],
      [{query:'%_'},[8]],
      [{query:'!',who:'user'},[8]],
      [{query:'中文鲸🐳'},[9]],
      [{query:'TAIL'},[9]],
      [{query:'SYNTHETIC_ASSIST',who:'user'},[]],
      [{query:'SYNTHETIC_USER',who:'me'},[]],
      [{query:'AbC',who:'user',limit:1,offset:1},[3]],
      [{query:'AbC',who:'me',limit:1,offset:1},[3]],
      [{query:'',who:'user'},[9,8,7,4,3,2,1]],
      [{query:'',who:'me'},[9,8,6,4,3,2,1]],
    ]
    for(const [args, expected] of cases) await t.test(JSON.stringify(args),()=>{
      const result=find.execute(args)
      assert.deepEqual(result.items.map(r=>r.id),expected,JSON.stringify(args))
      assert.equal(result.count,expected.length)
      for(const item of result.items){
        const row=rows.find(r=>r[0]===item.id)
        assert(row&&row[4]==='default')
        if(args.who==='user'){assert.equal(item.excerpt,row[1]);assert.equal(item.who,'他')}
        if(args.who==='me'){assert.equal(item.excerpt,row[2]);assert.equal(item.who,'我')}
      }
    })
    assert.equal(read.execute({id:5}).missing,true)
    assert.match(read.execute({id:1}).text,/SYNTHETIC_USER AbC 50% foo_bar/)
    assert.equal(JSON.stringify(db.prepare('SELECT * FROM entries ORDER BY id').all()),snapshot)
  }finally{db.close()}
})
