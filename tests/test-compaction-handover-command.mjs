import { createCompactionReminder } from '../lib/surface/compaction-reminder.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCompactionHandover, HANDOVER_COMMAND } from '../lib/surface/compaction-handover-command.mjs'
import { isAmbiguousHandover } from '../lib/domain/compaction-handover.mjs'

const id='session-01234567-abcd'
const grant = (...ids) => Object.freeze(ids)
const row=(seq,type,data)=>({seq,type,data})
const transaction=(seq,compactionId)=>[
 row(seq,'compaction/summary',{compactionId,shadowedRange:{start:1,end:2}}),
 {...row(seq+1,'user/message',{source:{kind:'compact-checkpoint',compactionId}}),sourceEventSeqs:[seq],surfaceOp:{op:'replace',startSeq:1,endSeq:2}},
 row(seq+2,'compaction/end',{compactionId}),
]
const result=(seq,sourceEventSeq)=>row(seq,'command/done',{commandId:'receipt',kind:'success',sourceEventSeq})
const invocation=(seq,name=HANDOVER_COMMAND)=>row(seq,'command/run',{commandId:'receipt',name,source:{kind:'user'}})
const message=text=>({content:[{type:'text',text}]})
function fixture(t,{section,additionalIds=[]}={}) {
 const workspaceRoot=mkdtempSync(join(tmpdir(),'whale-native-unit-'))
 t.after(()=>rmSync(workspaceRoot,{recursive:true,force:true}))
 writeFileSync(join(workspaceRoot,'guide.md'),'A'.repeat(200))
 writeFileSync(join(workspaceRoot,'private.md'),'PRIVATE_DIARY')
 const catalog=[{role:'guide',path:'guide.md'},{role:'handover',path:'missing.md',section},{role:'voice',path:'private.md'}]
 let allowed=[id,...additionalIds]
 const create=()=>createCompactionHandover({enabled:true,sessionIds:()=>allowed,workspaceRoot,catalog})
 const register=()=>create().register({register:command=>command})
 const user=(events,overrides={})=>({id,seq:(events.at(-1)?.seq??-1)+1,readEvents:(start,end)=>events.filter(x=>x.seq>=start&&x.seq<end),...overrides})
 const run=(def,session,extra={})=>def.handler({agent:{session},rawInput:'',attachments:[],...extra})
 return {workspaceRoot,create,register,user,run,restrict:()=>{allowed=[]},restore:()=>{allowed=[id,...additionalIds]}}
}

test('ambiguous continuation is separate from a new, concrete request',()=>{
 for(const q of ['接下来呢？','继续上次任务','上次做到哪里？']) assert.ok(isAmbiguousHandover(message(q)))
 for(const q of ['继续修构建脚本','只核对目录第二项，先别改','你好']) assert.ok(!isAmbiguousHandover(message(q)))
})

test('read-only result is bounded; newer compaction reads again, durable receipt survives re-registration',async t=>{
 const {register,user,run}=fixture(t)
 const command=register()
 assert.equal(command.recordInput,false)
 const first=transaction(3,'first')
 const session=user(first)
 const shown=await run(command,session)
 assert.equal(shown.sourceEventSeq,5)
 assert.match(shown.text,/A{150}"/)
 assert.match(shown.text,/找不到；不按同名替代/)
 assert.doesNotMatch(shown.text,/PRIVATE_DIARY|private\.md/)
 assert.match((await run(command,session)).text,/本轮已查看/)
 const done=[...first,invocation(6),result(7,5)]
 assert.match((await run(register(),user(done))).text,/本轮已查看/)
 assert.equal((await run(register(),user([...done,...transaction(8,'second')]))).sourceEventSeq,10)
})

test('zero registered reads do not consume the current compaction',async t=>{
 const {workspaceRoot,user,run}=fixture(t)
 const guide=join(workspaceRoot,'guide.md')
 rmSync(guide)
 const grant=Object.freeze([id])
 const handover=createCompactionHandover({
  enabled:true,sessionIds:()=>grant,workspaceRoot,catalog:[{role:'guide',path:'guide.md'}],
 })
 const command=handover.register({register:def=>def})
 const events=transaction(3,'first'), session=user(events,{header:{}})
 const status=createCompactionReminder({enabled:()=>true,sessionIds:()=>grant,getSession:()=>session})
 const missed=await run(command,session)
 assert.equal(missed.kind,'error')
 assert.match(missed.text,/找不到；不按同名替代/)
 assert.equal(Object.hasOwn(missed,'sourceEventSeq'),false)
 assert.equal(handover.readReceipt(session,5),null)
 events.push(invocation(6),row(7,'command/done',{commandId:'receipt',...missed}))
 session.seq=8
 assert.equal(await status(id),5)
 writeFileSync(guide,'RESTORED_REGISTERED_GUIDE')
 const shown=await run(command,session)
 assert.equal(shown.kind,'success')
 assert.equal(shown.sourceEventSeq,5)
 assert.match(shown.text,/RESTORED_REGISTERED_GUIDE/)
 const receipt=handover.readReceipt(session,5)
 assert.equal(receipt.revision,1)
 assert.deepEqual(receipt.files.map(({path,scope,bytes})=>[path,scope,bytes]),[
  ['guide.md','prefix',Buffer.byteLength('RESTORED_REGISTERED_GUIDE')],
 ])
 assert.match((await run(command,session)).text,/本轮已查看/)
 assert.equal(handover.readReceipt(session,5),receipt)
})

test('authorization, input and successful owned transaction are required',async t=>{
 const {register,user,run,restrict}=fixture(t)
 const command=register(), events=transaction(3,'first')
 assert.equal((await run(command,user(events,{id:'session-bbbb'}))).kind,'error')
 assert.equal((await run(command,user(events,{inheritedEventCount:5}))).kind,'error')
 assert.equal((await run(command,user(events.slice(0,-1)))).kind,'error')
 assert.equal((await run(command,user(events),{rawInput:'guide.md'})).kind,'error')
 assert.equal((await run(command,user(events),{attachments:[{}]})).kind,'error')
 restrict()
 assert.equal((await run(command,user(events))).kind,'error')
})

test('a quoted marker or a different command cannot count as having viewed the handover',async t=>{
 const {register,user,run}=fixture(t)
 const events=[...transaction(3,'first'),row(6,'user/message',message('压缩交接 #5（只读）')),invocation(7,'other-command'),result(8,5)]
 assert.equal((await run(register(),user(events))).sourceEventSeq,5)
})

test('invalid registered progress is not consumed and can be corrected in the same compaction',async t=>{
 const {workspaceRoot,register,user,run}=fixture(t,{section:'当前状态'})
 const command=register(), session=user(transaction(3,'first'))
 assert.match((await run(command,session)).text,/修正资料后可以重试/)
 writeFileSync(join(workspaceRoot,'missing.md'),'## 当前状态\n- 当前任务：验收\n- 停在哪：已压缩\n- 下一步：核对回执\n')
 const shown=await run(command,session)
 assert.equal(shown.sourceEventSeq,5)
 assert.match(shown.text,/下一步："核对回执"/)
 assert.match((await run(command,session)).text,/本轮已查看/)
})

test('Web reminder is a sequence only, once available until the verified receipt',async t=>{
 const events=transaction(3,'first')
 let enabled=true, allowed=grant(id), reads=0
 let session={id,header:{isSeeded:false},seq:6,readEvents:(start,end)=>{
  reads++;return events.filter(x=>x.seq>=start&&x.seq<end)
 }}
 const read=createCompactionReminder({enabled:()=>enabled,sessionIds:()=>allowed,getSession:()=>session})
 assert.equal(await read('session-ee'),null)
 assert.equal(reads,0)
 assert.equal(await read(id),5);assert.equal(await read(id),5)
 assert.equal(reads,1,'same session revision is not reread')
 enabled=false;assert.equal(await read(id),null);assert.equal(reads,1);enabled=true
 events.push(invocation(6),result(7,5));session.seq=8
 assert.equal(await read(id),null)
 events.push(...transaction(8,'second'));session.seq=11
 assert.equal(await read(id),10)
 allowed=grant();assert.equal(await read(id),null)
 allowed=grant(id)
 session={...session,header:{isSeeded:true}}
 assert.equal(await read(id),null)
})

test('Web reminder is suppressed for abort, session replacement or revocation during read',async()=>{
 for(const kind of ['abort','replace','revoke','regrant','disabled','changed-header']){
  const abort=new AbortController()
  let allowed=grant(id), enabled=true, release
  let session={id,header:{isSeeded:false},seq:6,readEvents:()=>new Promise(ok=>{release=ok})}
  const read=createCompactionReminder({enabled:()=>enabled,sessionIds:()=>allowed,getSession:()=>session})
  const result=read(id,abort.signal)
  if(kind==='abort')abort.abort()
  if(kind==='replace')session={...session}
  if(kind==='revoke' || kind==='regrant')allowed=grant()
  if(kind==='regrant')allowed=grant(id)
  if(kind==='disabled')enabled=false
  if(kind==='changed-header')session.header={origin:{}}
  release(transaction(3,'first'))
  assert.equal(await result,null,kind)
  if(kind==='regrant') assert.equal(await read(id,abort.signal),5)
 }
})

test('Web reminder fails closed when its immutable authorization snapshot is missing', async () => {
 let reads=0, allowed=[id]
 const session={id,header:{},seq:6,readEvents(){reads++;return transaction(3,'first')}}
 const read=createCompactionReminder({enabled:()=>true,sessionIds:()=>allowed,getSession:()=>session})
 assert.equal(await read(id),null)
 allowed=null
 assert.equal(await read(id),null)
 assert.equal(reads,0)
 allowed=grant(id)
 assert.equal(await read(id),5)
 assert.equal(reads,1)
})

test('receipt records the actual bounded read, not same-name copies or a recreated session', async t => {
 const {workspaceRoot,create,user,run,restrict}=fixture(t)
 const profile=join(workspaceRoot,'profile')
 mkdirSync(profile)
 writeFileSync(join(profile,'guide.md'),'PROFILE_COPY_NOT_READ')
 const handover=create(), command=handover.register({register:def=>def})
 const session=user(transaction(3,'first'))
 assert.equal(handover.readReceipt(session,5),null)
 const result=await run(command,session)
 assert.doesNotMatch(result.text,/PROFILE_COPY_NOT_READ/)
 assert.ok(!result.text.includes(workspaceRoot))
 assert.deepEqual(handover.readReceipt(session,5),{compactionSeq:5,revision:1,files:[{
  slot:1,path:'guide.md',resolvedPath:realpathSync.native(join(workspaceRoot,'guide.md')),scope:'prefix',bytes:200,status:'read',
 }]})
 rmSync(join(workspaceRoot,'guide.md'))
 assert.match((await run(command,session)).text,/本轮已查看/)
 assert.equal(handover.readReceipt(session,5).files[0].bytes,200)
 assert.equal(handover.readReceipt({...session},5),null)
 restrict()
 assert.equal(handover.readReceipt(session,5),null)
})

function receiptReader(handover,session) {
 const snapshot=grant(id)
 const status=createCompactionReminder({enabled:()=>true,sessionIds:()=>snapshot,getSession:()=>session})
 return signal=>status(id,signal,(current,event)=>handover.readReceipt(current,event.seq))
}

test('receipt follows the last verified compaction, never an older read',async t=>{
 const {create,user,run}=fixture(t)
 const handover=create(), command=handover.register({register:def=>def})
 const events=transaction(3,'first'), session=user(events,{header:{}})
 const read=receiptReader(handover,session)
 await run(command,session)
 events.push(invocation(6),result(7,5));session.seq=8
 assert.equal((await read()).compactionSeq,5)
 events.push(...transaction(8,'second'));session.seq=11
 assert.equal(await read(),null)
 await run(command,session)
 assert.equal((await read()).compactionSeq,10)
})

test('an in-flight receipt cannot outlive revocation or a changed session revision',async t=>{
 for(const kind of ['abort','revoke','change']){
  const {create,user,run,restrict}=fixture(t)
  const handover=create(), command=handover.register({register:def=>def})
  const events=transaction(3,'first'), session=user(events,{header:{}})
  await run(command,session)
  const read=receiptReader(handover,session)
  let release
  session.readEvents=()=>new Promise(resolve=>{release=resolve})
  const abort = new AbortController()
  const pending=read(abort.signal)
  if(kind==='abort')abort.abort()
  else if(kind==='revoke')restrict()
  else session.seq++
  release(events)
  assert.equal(await pending,null)
 }
})

test('a fresh grant cannot resurrect paths even when nobody polled while revoked',async t=>{
 const {create,user,run,restrict,restore}=fixture(t)
 const handover=create(), command=handover.register({register:def=>def})
 const session=user(transaction(3,'first'),{header:{}})
 const read=receiptReader(handover,session)
 await run(command,session)
 assert.equal((await read()).compactionSeq,5)
 restrict();restore()
 assert.equal(await read(),null)
 assert.match((await run(command,session)).text,/本轮已查看/)
 assert.equal(await read(),null)
})

test('partial receipt is available after a read failure and a subsequent zero-read retry clears it',async t=>{
 const {workspaceRoot,create,user,run}=fixture(t,{section:'当前状态'})
 const handover=create(), command=handover.register({register:def=>def})
 const session=user(transaction(3,'first'),{header:{}})
 const read=receiptReader(handover,session)
 assert.equal((await run(command,session)).kind,'error')
 const first=await read()
 assert.equal(first.revision,1)
 assert.deepEqual(first.files.map(file=>file.path),['guide.md'])
 assert.equal((await run(command,session)).kind,'error')
 const second=await read()
 assert.equal(second.compactionSeq,first.compactionSeq)
 assert.notEqual(second.revision,first.revision)
 rmSync(join(workspaceRoot,'guide.md'))
 assert.equal((await run(command,session)).kind,'error')
 assert.equal(await read(),null)
})

test('authorized sessions with the same compaction sequence keep separate actual-read receipts',async t=>{
 const other='session-fedcba98-abcd'
 const {workspaceRoot,create,user,run}=fixture(t,{section:'当前状态',additionalIds:[other]})
 const handover=create(), command=handover.register({register:def=>def})
 const a=user(transaction(3,'a'),{header:{}})
 const b=user(transaction(3,'b'),{id:other,header:{}})
 const sessions=new Map([[id,a],[other,b]])
 const snapshot=grant(id,other)
 const status=createCompactionReminder({enabled:()=>true,sessionIds:()=>snapshot,getSession:key=>sessions.get(key)})
 const actual=key=>status(key,undefined,(current,event)=>handover.readReceipt(current,event.seq))
 assert.equal(await actual(id),null,'configured files are not themselves proof of reading')
 assert.equal((await run(command,a)).kind,'error','partly read: registered progress is missing')
 const first=await actual(id)
 assert.equal(first.compactionSeq,5)
 assert.deepEqual(first.files.map(({path,bytes})=>[path,bytes]),[['guide.md',200]])
 assert.equal(await actual(other),null,'a different allowed session has not actually read yet')
 writeFileSync(join(workspaceRoot,'guide.md'),'B'.repeat(300))
 assert.equal((await run(command,b)).kind,'error')
 const second=await actual(other)
 assert.equal(second.compactionSeq,first.compactionSeq)
 assert.deepEqual(second.files.map(({path,bytes})=>[path,bytes]),[['guide.md',300]])
 assert.deepEqual(await actual(id),first,'same sequence and same configured file must not swap session receipts')
})

test('configured directory alias resolves to the actual receipt source without following nested aliases',async t=>{
 const {workspaceRoot,user,run}=fixture(t)
 const actual=join(workspaceRoot,'登记资料'), configured=join(workspaceRoot,'配置入口')
 const copy=join(workspaceRoot,'工作区副本')
 mkdirSync(actual)
 mkdirSync(copy)
 const canonicalSentinel='REGISTERED_ALIAS_SOURCE'
 writeFileSync(join(actual,'INDEX.md'),canonicalSentinel)
 writeFileSync(join(copy,'INDEX.md'),'SAME_NAME_COPY_NOT_READ')
 // A Windows checkout uses junctions with absolute targets; on POSIX this is an analogue.
 const linkType=process.platform==='win32'?'junction':'dir'
 symlinkSync(actual,configured,linkType)
 symlinkSync(copy,join(actual,'linked-copy'),linkType)
 const actualPath=realpathSync.native(join(actual,'INDEX.md'))
 const canonicalParentAlias=join(realpathSync.native(workspaceRoot),'配置入口')
 assert.notEqual(actualPath,join(canonicalParentAlias,'INDEX.md'))
 assert.equal(realpathSync.native(join(configured,'INDEX.md')),actualPath)
 const grant=[id]
 const handover=createCompactionHandover({enabled:true,sessionIds:()=>grant,workspaceRoot:configured,
  catalog:[{role:'guide',path:'INDEX.md'},{role:'guide',path:'linked-copy/INDEX.md'}]})
 const command=handover.register({register:def=>def})
 const session=user(transaction(3,'alias'),{header:{}})
 const read=receiptReader(handover,session)
 assert.equal(await read(),null,'configuration itself must not mint an actual-read receipt')
 const output=await run(command,session)
 assert.equal(output.kind,'success',output.text)
 assert.match(output.text,/REGISTERED_ALIAS_SOURCE/)
 assert.match(output.text,/linked-copy\/INDEX\.md.*未能安全读取/)
 assert.doesNotMatch(output.text,/SAME_NAME_COPY_NOT_READ/)
 const outputWire=JSON.stringify(output)
 const privateDirs=new Set([actual,realpathSync.native(actual),configured,canonicalParentAlias,copy,realpathSync.native(copy)])
 for(const path of privateDirs) {
  assert.ok(!outputWire.includes(JSON.stringify(path).slice(1,-1)),'an actual, configured or copied absolute path must not enter the command result')
 }
 assert.deepEqual((await read()).files,[{slot:1,path:'INDEX.md',resolvedPath:actualPath,scope:'prefix',
  bytes:Buffer.byteLength(canonicalSentinel),status:'read'}])
 assert.equal(handover.readReceipt(session,10),null,'a different compaction must not reuse the alias receipt')
})

for (const [label,role,content] of [
  ['whitespace guide','guide',' \t\r\n　'],
  ['BOM-only guide','guide','\ufeff'],
  ['blank visible lines','guide','\n'.repeat(8)+'LATER_BODY'],
  ['whitespace header-only','handover',' \t\n　'],
 ]) test(label+' does not consume a compaction', async t => {
  const {workspaceRoot,user,run}=fixture(t)
  const path='empty.md'
  const file=join(workspaceRoot,path)
  writeFileSync(file,content)
  const ids=grant(id)
  const handover=createCompactionHandover({enabled:true,sessionIds:()=>ids,workspaceRoot,catalog:[{role,path}]})
  const command=handover.register({register:def=>def})
  const events=transaction(3,'first'),session=user(events,{header:{}})
  const reminder=createCompactionReminder({enabled:()=>true,sessionIds:()=>ids,getSession:()=>session})
  const missed=await run(command,session)
  assert.equal(missed.kind,'error',JSON.stringify([role,content]))
  assert.equal(Object.hasOwn(missed,'sourceEventSeq'),false)
  assert.equal(handover.readReceipt(session,5)?.files[0].status,'empty')
  events.push(invocation(6),row(7,'command/done',{commandId:'receipt',...missed}))
  session.seq=8
  assert.equal(await reminder(id),5)
  writeFileSync(file,'CORRECTED_TEXT')
  const shown=await run(command,session)
  assert.equal(shown.kind,'success')
  assert.equal(shown.sourceEventSeq,5)
  assert.match(shown.text,/CORRECTED_TEXT/)
  assert.equal(handover.readReceipt(session,5).files[0].status,'read')
})

test('a nonempty header-only handover retains its documented compatibility',async t=>{
 const {workspaceRoot,user,run}=fixture(t)
 writeFileSync(join(workspaceRoot,'header.md'),'OLD_HEADER')
 const ids=grant(id)
 const command=createCompactionHandover({enabled:true,sessionIds:()=>ids,workspaceRoot,
  catalog:[{role:'handover',path:'header.md'}]}).register({register:def=>def})
 const shown=await run(command,user(transaction(3,'first')))
 assert.equal(shown.kind,'success')
 assert.match(shown.text,/不能作为当前进度/)
 assert.match(shown.text,/OLD_HEADER/)
})
