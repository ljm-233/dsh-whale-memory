import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openMemory} from '../lib/core/schema.mjs'
import {createWriter} from '../lib/writer.mjs'
import {clamp} from '../lib/clamp-boundary.mjs'
test('stored rows/evidence do not split valid surrogate pairs',async()=>{
 const d=mkdtempSync(join(tmpdir(),'whale-unicode-writer-'));let db
 try{
  db=openMemory({memoryDir:d,dbPath:':memory:',config:{},space:()=> 'default'})
  const wr=createWriter({db,space:()=> 'default',embed:async()=>[null],hotMax:()=>10000})
  const expected=(s,n)=>[...clamp(s,n)].filter(x=>x.isWellFormed()).join('')
  const cases=[]
  for(const cap of [300,500])for(const shift of [-3,-2,-1,0,1,2,3])for(const cp of ['🐳','𠮷'])for(const sep of ['','；','\n']){
   let p='甲'.repeat(cap-2+shift)
   if(sep){const k=Math.floor(cap*.8);p=p.slice(0,k)+sep+p.slice(k+1)}
   cases.push(p+cp+'乙'.repeat(20))
  }
  cases.push(...[299,300,301,499,500,501].map(n=>'甲'.repeat(n)),'甲…',' '.repeat(501)+'我喜欢青柠汽水','甲'.repeat(298)+'🦈','乙'.repeat(498)+'🦈')
  const errors=[];let assertions=0
  for(const s of cases){
   wr.setUser(s,'synthetic');wr.setAssistant(s);await wr.flush()
   const e=db.prepare('SELECT id,u,a FROM entries ORDER BY id DESC LIMIT 1').get()
   const ev=db.prepare('SELECT source_kind,source FROM entry_evidence WHERE entry_id=? ORDER BY source_kind').all(e.id)
   assert.deepEqual(ev.map(x=>x.source_kind),['assistant','user'])
   for(const [val,want,kind,cap] of [[e.u,expected(s,300),'u',300],[e.a,expected(s,300),'a',300],...ev.map(x=>[x.source,expected(s,500).trim(),x.source_kind+' evidence',500])]){
    assertions++
    if(val!==want||val.length>cap||!val.isWellFormed())errors.push({kind,cap,len:val.length,replacement:val.includes('\uFFFD')})
   }
  }
  assert.equal(cases.length,94);assert.equal(assertions,376);assert.deepEqual(errors,[])
 }finally{db?.close();rmSync(d,{recursive:true,force:true})}
})
