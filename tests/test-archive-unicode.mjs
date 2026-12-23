import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {registerArchiveTools} from '../lib/surface/tools-archive.mjs'
const db = new DatabaseSync(':memory:')
db.exec('CREATE TABLE entries(id INTEGER PRIMARY KEY,u TEXT NOT NULL,a TEXT NOT NULL,t INTEGER,space TEXT)')
const ins=db.prepare('INSERT INTO entries VALUES(?,?,?,?,?)')
const fixtures=['A🐳B','🐳🐟','中文鲸','A🐳B𠮷C👪','a'.repeat(15999)+'🐳Z','before\0TAIL','','a'.repeat(1999)+'🐳Z']
for (let i=0;i<fixtures.length;i++)ins.run(i+1,fixtures[i],'',i+1,'default')
const excerpts=[
 ['a'.repeat(199)+'🐳'+'a'.repeat(100), ''],
 ['a'.repeat(199)+'𠮷'+'a'.repeat(100), ''],
 ['a'.repeat(30)+'🐳'+'a'.repeat(65)+'KEY'+'b'.repeat(200), 'KEY'],
 ['a'.repeat(30)+'𠮷'+'a'.repeat(65)+'KEY'+'b'.repeat(200), 'KEY'],
]
for(let i=0;i<excerpts.length;i++)ins.run(20+i,excerpts[i][0],'',20+i,'default')
ins.run(99,'foreign🐳','',99,'elsewhere')
const registry=new Map()
registerArchiveTools({inject:(_,f)=>f({tools:{register:t=>registry.set(t.name,t)}})},{defineTool:s=>s,db,spaceOf:()=>'default'})
const read=registry.get('memory_read'),find=registry.get('memory_find')
const snapshot=JSON.stringify(db.prepare('SELECT * FROM entries ORDER BY id').all())
const assertCleanUTF8=s=>{assert(s.isWellFormed(),'split a Unicode surrogate pair');assert.equal(Buffer.from(s).toString('utf8'),s)}
for(let i=0;i<fixtures.length;i++)for(const limit of [1,2,3,4,7,15999,16000,2.5,undefined]){
  test('complete text fixture '+i+', requested size '+limit,()=>{
    const f=fixtures[i];let n=0,parts=[],pages=0
    do{
      const page=read.execute({id:i+1,offset:n,limit})
      assert.equal(page.missing,false);assert.equal(page.id,i+1)
      assert(Number.isInteger(page.offset));assert.equal(page.offset,n)
      assertCleanUTF8(page.text);assertCleanUTF8(read.output.render({},page)[0].text)
      assert.equal(page.total,f.length);assert(page.text.length<=16000)
      if(limit===1)assert(page.text.length<=2)
      else if(limit!==undefined)assert(page.text.length<=Math.floor(limit))
      parts.push(Buffer.from(page.text).toString('utf8'))
      if(page.nextOffset!==null){assert(Number.isInteger(page.nextOffset));assert(page.nextOffset>n);assert.equal(page.nextOffset,n+page.text.length)}
      n=page.nextOffset;pages++;assert(pages<=f.length+2)
    }while(n!==null)
    assert.equal(parts.join(''),f)
  })
}
for(let i=0;i<excerpts.length;i++)test('excerpt boundary '+i,()=>{
  const item=find.execute({query:excerpts[i][1]}).items.find(x=>x.id===20+i)
  assert(item);assertCleanUTF8(item.excerpt);assert(item.excerpt.length<=202)
  if(excerpts[i][1])assert(item.excerpt.includes(excerpts[i][1]))
  assertCleanUTF8(find.output.render({}, {count:1,items:[item],hint:''})[0].text)
})
test('offset inside a surrogate pair reports actual corrected offset',()=>{
  const page=read.execute({id:1,offset:2,limit:1})
  assert.equal(page.offset,1);assert.equal(page.text,'🐳');assert.equal(page.nextOffset,3)
})
test('offset and limit fractional values are normalized to integer code units',()=>{
  const page=read.execute({id:1,offset:2.9,limit:1.8})
  assert.equal(page.offset,1);assert.equal(page.text,'🐳');assert.equal(page.nextOffset,3)
})
test('offset past end returns empty existing page',()=>{
  const page=read.execute({id:1,offset:999,limit:1})
  assert.equal(page.offset,4);assert.equal(page.total,4);assert.equal(page.text,'');assert.equal(page.nextOffset,null);assert.equal(page.missing,false)
})
test('scope filtering, empty row, and missing row stay distinct',()=>{
 assert.equal(read.execute({id:99}).missing,true)
 assert.equal(read.execute({id:999}).missing,true)
 assert.equal(read.execute({id:7}).missing,false)
 assert.equal(read.execute({id:7}).text,'')
})
test('all operations preserved exact database rows',()=>{
 assert.equal(JSON.stringify(db.prepare('SELECT * FROM entries ORDER BY id').all()),snapshot)
 db.close()
})
