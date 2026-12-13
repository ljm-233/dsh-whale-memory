import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCompactionHandover, HANDOVER_COMMAND } from '../lib/surface/compaction-handover-command.mjs'
import { isAmbiguousHandover } from '../lib/domain/compaction-handover.mjs'

const id='session-01234567-abcd'
const row=(seq,type,data)=>({seq,type,data})
const transaction=(seq,compactionId)=>[
 row(seq,'compaction/summary',{compactionId,shadowedRange:{start:1,end:2}}),
 {...row(seq+1,'user/message',{source:{kind:'compact-checkpoint',compactionId}}),sourceEventSeqs:[seq],surfaceOp:{op:'replace',startSeq:1,endSeq:2}},
 row(seq+2,'compaction/end',{compactionId}),
]
const result=(seq,sourceEventSeq)=>row(seq,'command/done',{commandId:'receipt',kind:'success',sourceEventSeq})
const invocation=(seq,name=HANDOVER_COMMAND)=>row(seq,'command/run',{commandId:'receipt',name,source:{kind:'user'}})
const message=text=>({content:[{type:'text',text}]})
function fixture(t,{section}={}) {
 const workspaceRoot=mkdtempSync(join(tmpdir(),'whale-native-unit-'))
 t.after(()=>rmSync(workspaceRoot,{recursive:true,force:true}))
 writeFileSync(join(workspaceRoot,'guide.md'),'A'.repeat(200))
 writeFileSync(join(workspaceRoot,'private.md'),'PRIVATE_DIARY')
 const catalog=[{role:'guide',path:'guide.md'},{role:'handover',path:'missing.md',section},{role:'voice',path:'private.md'}]
 let allowed=[id]
 const create=()=>createCompactionHandover({enabled:true,sessionIds:()=>allowed,workspaceRoot,catalog})
 const register=()=>create().register({register:command=>command})
 const user=(events,overrides={})=>({id,seq:events.at(-1)?.seq??0,readEvents:(start,end)=>events.filter(x=>x.seq>start&&x.seq<=end),...overrides})
 const run=(def,session,extra={})=>def.handler({agent:{session},rawInput:'',attachments:[],...extra})
 return {workspaceRoot,register,user,run,restrict:()=>{allowed=[]}}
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
