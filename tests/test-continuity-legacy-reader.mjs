import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { createLegacyContinuityReader, legacyReferenceGrant, legacyRowDigest } from '../lib/domain/continuity-legacy-reader.mjs'

test('original SQLite stays byte-identical: trusted grants, partition, revocation, and invalidated source',async t=>{
  const root=mkdtempSync(join(tmpdir(),'legacy-reader-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const file=join(root,'memory.db')
  const old=process.env.WHALE_HISTORY_029
  const seed = old
    ? (await import(pathToFileURL(join(old,'lib/core/schema.mjs')))).openMemory({dbPath:file,memoryDir:root,config:{},space:()=> 'default'})
    : new DatabaseSync(file)
  if (!old) seed.exec('CREATE TABLE entries(id INTEGER PRIMARY KEY,u TEXT,a TEXT,t INTEGER,space TEXT)')
  const contents=[
    {id:1,u:'蓝鲸巡检',t:10,space:'private-work'},
    {id:2,u:'完成蓝鲸报告',t:12,space:'private-work'},
    {id:3,u:'蓝鲸另一个空间',t:14,space:'other'},
    {id:4,u:'蓝鲸未授权',t:15,space:'private-work'},
  ]
  const insert=seed.prepare('INSERT INTO entries(id,u,a,t,space) VALUES(?,?,?,?,?)')
  for(const r of contents) insert.run(r.id,r.u,'synthetic assistant text not exposed',r.t,r.space)
  // This fixture explicitly freezes the old schema in rollback-journal mode.
  // The reader itself borrows a connection; it does not open a WAL store.
  seed.exec('PRAGMA journal_mode=DELETE')
  seed.close()
  const bytes=readFileSync(file)
  const before=readdirSync(root).sort()
  const db=new DatabaseSync(file,{readOnly:true})
  try {
    const partition='approved-work-relation'
    const reference=(row,category)=>{
      const rowDigest=legacyRowDigest(row)
      return {id:row.id,category,partition,rowDigest,grant:legacyReferenceGrant(partition,category,rowDigest)}
    }
    const refs=[reference(contents[0],'fact'),reference(contents[1],'commitment'),reference(contents[2],'fact')]
    let history=refs.map(x=>x.grant)
    const read=createLegacyContinuityReader({
      db,readReferences:()=>refs,now:()=>20,
      resolveAccess:sid=>sid==='private'
        ? {kind:'private',partition,space:'private-work',history}
        : sid==='group' ? {kind:'group',partition,space:'private-work',history} : null,
    })
    assert.deepEqual(read('private',{keyword:'蓝鲸'}).map(r=>r.u),['完成蓝鲸报告','蓝鲸巡检'])
    assert.deepEqual(read('private',{resume:true}).map(r=>r.u),['完成蓝鲸报告'])
    assert.deepEqual(read('private',{}),[])
    assert.deepEqual(read('group',{keyword:'蓝鲸'}),[])
    assert.deepEqual(read('unknown',{keyword:'蓝鲸'}),[])
    history=[refs[1].grant]
    assert.deepEqual(read('private',{keyword:'蓝鲸'}).map(r=>r.u),['完成蓝鲸报告'])
    refs[1].rowDigest='0'.repeat(64)
    assert.deepEqual(read('private',{resume:true}),[])
  } finally {db.close()}
  assert.deepEqual(readFileSync(file),bytes)
  assert.deepEqual(readdirSync(root).sort(),before)
})
