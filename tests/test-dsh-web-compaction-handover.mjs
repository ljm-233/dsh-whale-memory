/** Pinned DSH RC Web: two real compactions, native read-only handover, loopback model.
 * WHALE_TEST_HANDOVER_PROFILE_ROOT=1 checks the disposable profile/workspace
 * split (#39) with the handover command only. No host read tool crosses roots.
 */
import assert from 'node:assert/strict'
import {execFile,spawn} from 'node:child_process'
import {createServer} from 'node:http'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {join,resolve,sep} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {setTimeout as sleep} from 'node:timers/promises'
import {zstdDecompressSync} from 'node:zlib'
import { createRequire } from 'node:module'

assert.ok(process.env.WHALE_DSH_BIN)
const chromium=createRequire(import.meta.url)('playwright').chromium
const bin=resolve(process.env.WHALE_DSH_BIN)
const repo=fileURLToPath(new URL('../',import.meta.url))
const root=mkdtempSync(join(tmpdir(),'whale-web-recall-'))
const home=join(root,'home'), cwd=join(home,'Documents','deepseek-harness','default-workspace'), dshHome=join(root,'dsh')
const profile=join(dshHome,'profiles','web')
mkdirSync(cwd,{recursive:true})
const useProfileRoot=process.env.WHALE_TEST_HANDOVER_PROFILE_ROOT==='1'
const useRootAlias=process.env.WHALE_TEST_HANDOVER_ROOT_ALIAS==='1'
// The default fixture keeps the root in the workspace for the normal host read
// tool. The #39 fixture exercises only the registered handover command instead.
const catalogRoot=useProfileRoot?profile:join(cwd,'已登记的工作资料 #100%')
const aliasName='登记目录入口 #100%'
const configuredRoot=useRootAlias?join(cwd,aliasName):catalogRoot
const seen=[]
const checkpointPrefix='WEB_FIXTURE_CHECKPOINT_'
let summaryRequests=0
const directText=part=>part?.type==='text'&&typeof part.text==='string'
const textBlocks=content=>(Array.isArray(content)?content:[])
  .filter(directText).map(part=>part.text).join('\n')
const checkpointOpen='<compacted-summary>'
const checkpointClose='</compacted-summary>'
const lastTextIndex=content=>Array.isArray(content)?content.findLastIndex(directText):-1
// The pinned host can flush a system update after the final user message.
const lastNonSystemIndex=wire=>wire.messages?.findLastIndex(message=>message?.role!=='system')??-1
const lastUserText=wire=>{
  const last=wire.messages?.[lastNonSystemIndex(wire)]
  if(last?.role==='user') return last.content?.[lastTextIndex(last.content)]?.text
}
const compactDirective='You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.'
const isSummaryRequest=wire=>{
  const text=lastUserText(wire)
  return text?.startsWith(compactDirective+'\n')===true &&
    text.includes('\n- Output only the checkpoint text: do not call any tool.\n')
}
function checkpointBefore(content,end=content.length){
  for(let i=end-3;i>=0;i--){
    const [open,body,close]=content.slice(i,i+3)
    if(directText(open)&&directText(body)&&directText(close)&&close.text===checkpointClose&&
      (open.text===checkpointOpen||open.text.endsWith('\n\n'+checkpointOpen))) return body.text
  }
}
function newestCheckpointBeforeInput(wire,input){
  const lastIndex=lastNonSystemIndex(wire)
  const last=wire.messages?.[lastIndex]
  if(last?.role!=='user'||!Array.isArray(last.content)) return
  const isInput=part=>directText(part)&&part.text===input
  // The host can append ordinary context to the same user message after input.
  const index=last.content.findIndex(isInput)
  if(index<0||last.content.findLastIndex(isInput)!==index||
    checkpointBefore(last.content.slice(index+1))!==undefined) return
  for(let i=lastIndex;i>=0;i--){
    const message=wire.messages[i]
    if(message.role!=='user'||!Array.isArray(message.content)) continue
    const found=checkpointBefore(message.content,i===lastIndex?index:message.content.length)
    if(found!==undefined) return found
  }
}
function checkCheckpointMatcher(){
  const text=value=>({type:'text',text:value})
  const user=(...content)=>({role:'user',content})
  const frame=marker=>[text(checkpointOpen),text(marker),text(checkpointClose)]
  const input='你好', fresh=checkpointPrefix+2, old=checkpointPrefix+1
  const now=text(input), before=frame(old), current=frame(fresh)
  const find=(...messages)=>newestCheckpointBeforeInput({messages},input)
  assert.equal(find(user(...before),user(...current),user(now)),fresh)
  assert.equal(find(user(...before,...current,now)),fresh)
  const systemUpdate={role:'system',content:before}
  const assistantTail={role:'assistant',content:[text('tail')]}
  assert.equal(find(user(...current,now),systemUpdate),fresh)
  const hostContext=[text('x'.repeat(1193)),text('y'.repeat(2516))]
  assert.equal(find(user(...current),assistantTail,user(now,...hostContext),systemUpdate),fresh)
  assert.equal(find(user(...current,now,...hostContext)),fresh)
  assert.equal(find(user(...current,now,...hostContext,now)),undefined)
  assert.equal(find(user(...current,now,...hostContext,...before)),undefined)
  assert.equal(find(user(...current,now),assistantTail,systemUpdate),undefined)
  assert.equal(find(user(now)),undefined)
  assert.equal(find(user(...before,now)),old)
  assert.equal(find(user(...current,...before,now)),old)
  assert.equal(find(user(now,...current)),undefined)
  assert.equal(find(user(current[0],text('gap'),...current.slice(1),now)),undefined)
  assert.equal(find({role:'system',content:current},user({type:'tool_result',content:current},now)),undefined)
  const directive=text(compactDirective+'\n- Output only the checkpoint text: do not call any tool.\n')
  assert.equal(isSummaryRequest({messages:[user(directive)]}),true)
  assert.equal(isSummaryRequest({messages:[user(directive),systemUpdate]}),true)
  assert.equal(isSummaryRequest({messages:[user(directive),assistantTail,systemUpdate]}),false)
  assert.equal(isSummaryRequest({messages:[user(directive,now)]}),false)
  assert.equal(isSummaryRequest({messages:[user({type:'tool_result',content:[directive]})]}),false)
}
const inlineInput='WEB_INLINE_CODE_SPLIT'
const continuityInput='只查看登记 INDEX 的下一步编号，再报告结果。'
const continuityTool='read', continuityToolId='toolu_work_continuity'
const continuityFile=join(catalogRoot,'INDEX.md')
const inlineParts=['打开 `USER.md`。','再看 `foo_bar.js`。','读完就好。']
const mock=createServer(async(req,res)=>{
  if(req.url==='/health'){res.writeHead(200).end(); return}
  if(req.method!=='POST'||req.url?.split('?')[0]!=='/v1/messages'){res.writeHead(404).end();return}
  let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>2_000_000){res.writeHead(413).end();return}}
  const payload=JSON.parse(raw)
  seen.push(payload)
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  const send=(type,x)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...x})+'\n\n')
  send('message_start',{message:{id:'msg_fixture_'+seen.length,type:'message',role:'assistant',model:'fixture',content:[],
   stop_reason:null,stop_sequence:null,usage:{input_tokens:9,output_tokens:0}}})
  const content=payload.messages?.findLast(entry=>entry.role==='user')?.content ?? []
  const explicitlyRequested=content.some(part=>part.type==='text'&&part.text===continuityInput)
  const toolResult=content.find(part=>part.type==='tool_result'&&part.tool_use_id===continuityToolId)
  const useTool=!useProfileRoot&&explicitlyRequested&&!toolResult&&payload.tools?.some(tool=>tool.name===continuityTool)
  // This deterministic test responder can continue only from the real host result.
  // It does not read the file itself and never chooses a tool on unrelated turns.
  const action=toolResult&&!toolResult.is_error&&JSON.stringify(toolResult.content??"").match(/CONTINUITY_ACTION_[A-Z]+/)?.[0]
  send('content_block_start',{index:0,content_block:useTool
    ? {type:'tool_use',id:continuityToolId,name:continuityTool,input:{}}
    : {type:'text',text:''}})
  const text=isSummaryRequest(payload) ? checkpointPrefix+(++summaryRequests)
    : action ? '合成下一步：'+action : toolResult ? 'FIXTURE_MISSING_TOOL_EVIDENCE'
    : content.some(part=>part.type==='text'&&part.text===inlineInput)
      ? inlineParts.join('\n\n‹分条›\n\n') : 'DSH_MOCK_OK'
  send('content_block_delta',{index:0,delta:useTool
    ? {type:'input_json_delta',partial_json:JSON.stringify({file_path:continuityFile,limit:8})}
    : {type:'text_delta',text}})
  send('content_block_stop',{index:0})
  send('message_delta',{delta:{stop_reason:useTool?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:5}})
  send('message_stop',{});res.end()
})
const listen=(srv)=>new Promise((ok,fail)=>{srv.once('error',fail);srv.listen(0,'127.0.0.1',ok)})
const until=async(fn)=>{for(let i=0;i<80;i++){const r=await fn();if(r)return r;await sleep(200)}throw new Error('isolated readiness timeout')}
let browser,page,child,shutdown
try{
 checkCheckpointMatcher()
 assert.ok(!useProfileRoot||!useRootAlias,'run the profile and root-alias fixtures separately')
 await listen(mock)
 const relay='http://127.0.0.1:'+mock.address().port
 const env={HOME:home,PATH:process.env.PATH,LANG:'C.UTF-8',TERM:'dumb',TZ:'UTC',DSH_HOME:dshHome,
  DSH_TELEMETRY_DISABLED:'1',DSH_TELEMETRY_MODE:'DISABLED',NO_PROXY:'127.0.0.1,localhost',
  DEEPSEEK_BASE_URL:relay+'/v1',DEEPSEEK_API_KEY:'not-a-credential',EMBED_URL:relay}
 const run=args=>promisify(execFile)(process.execPath,args,{env,cwd,timeout:35000,maxBuffer:2_000_000})
 const version=(await run([bin,'--version'])).stdout.trim()
 assert.equal(version,process.env.WHALE_EXPECTED_DSH_VERSION ?? '0.3.0-rc.1','wrong DSH binary for this lane')
 await run([bin,'--profile','web','--dump-config'])
 await run([join(repo,'scripts','install-local.mjs'),'--profile',profile])
 mkdirSync(join(catalogRoot,'db'),{recursive:true})
 if(useRootAlias) symlinkSync(catalogRoot,configuredRoot,process.platform==='win32'?'junction':'dir')
 if(useProfileRoot){
   const workspace=realpathSync.native(cwd)
   const installedProfile=realpathSync.native(profile)
   assert.notEqual(installedProfile,workspace)
   assert.ok(!installedProfile.startsWith(workspace+sep)&&!workspace.startsWith(installedProfile+sep),'fixture roots must be disjoint')
 }
 writeFileSync(join(catalogRoot,'INDEX.md'),'# 开机\nINDEX_NAV_CHECK_ONLY\n')
 writeFileSync(join(cwd,'INDEX.md'),'WORKSPACE_COPY_DO_NOT_READ\n')
 mkdirSync(join(cwd,'db'));writeFileSync(join(cwd,'db','HANDOVER.md'),'HANDOVER_NAV_CHECK_ONLY\n')
 const config={memoryCardEnabled:false,moodEnabled:false,moodChatLine:false,privateContextSessionIds:[],
  compactionHandoverEnabled:true,compactionHandoverSessionIds:[],compactionHandoverRoot:configuredRoot,
  compactionHandoverCatalog:[{role:'guide',path:'INDEX.md'},{role:'handover',path:'db/HANDOVER.md',section:'当前状态'}],
  archive:{enabled:false,notify:false},night:{enabled:false},diary:{enabled:false},backup:{enabled:false}}
 const patch=extra=>writeFileSync(join(profile,'cordis.patch.yml'),
  '- id: session-log-deepseek\n  config: {enabled: false}\n- id: compaction-basic\n  config: {retainTokens: 64}\n- id: dsh-whale-memory\n  config: '+JSON.stringify({...config,...extra})+'\n')
 patch({})
 const probe=createServer();await listen(probe);const port=probe.address().port;await new Promise(ok=>probe.close(ok))
 child=spawn(process.execPath,[bin,'--profile','web','--host','127.0.0.1','--port',String(port),'--no-open'],{env,cwd,stdio:['ignore','pipe','ignore']})
 shutdown=new Promise(ok=>{child.once('close',ok);child.once('error',ok)})
 let stdout=''
 child.stdout.setEncoding('utf8').on('data',x=>{stdout=(stdout+x).slice(-32000)})
 const url=await until(()=>stdout.match(/dsh web: (https?:\/\/\S+)/)?.[1])
 const origin='http://127.0.0.1:'+port
 assert.equal(new URL(url).origin,origin)
 browser=await chromium.launch({executablePath:process.env.WHALE_CHROMIUM,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']})
 page=await browser.newPage({viewport:{width:1200,height:920}})
 await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort())
 if(useProfileRoot)await page.routeWebSocket('**/*',ws=>{
   if(new URL(ws.url()).origin===origin.replace('http:','ws:'))ws.connectToServer()
   else void ws.close()
 })
 await page.goto(url,{waitUntil:'domcontentloaded'})
 const continueButton=page.locator('button:not([disabled])').filter({hasText:/^Continue$/}).first()
 await continueButton.waitFor({state:'visible',timeout:5000}).catch(()=>undefined)
 for(let i=0;i<4 && await continueButton.isVisible();i++){
  await continueButton.click({timeout:1200}).catch(err=>{if(!/Timeout/.test(err.message))throw err})
  await sleep(350)
 }
 const workspace=page.getByRole('button',{name:'Choose workspace',exact:true}).first()
 if(await workspace.isVisible()){
   await workspace.click()
   await page.getByRole('button',{name:'Home',exact:true}).click({timeout:5000})
   await page.getByRole('button',{name:'Open',exact:true}).click({timeout:6000})
 }
 const status=()=>page.evaluate(async()=>{
   const r=await fetch('/dsh-whale-memory/status')
   return r.ok?(await r.json().catch(()=>null)):null
 })
 await until(async()=>Boolean((await status())?.context))
 // Check the CLI against this actual authenticated host; fixtures only, no cookies printed.
 const verifyScript=join(repo,'scripts','verify-endpoints.mjs')
 const verifyEnv={...env,WHALE_VERIFY_PORT:String(port),WHALE_VERIFY_COOKIE:''}
 const runVerify=env=>promisify(execFile)(process.execPath,[verifyScript],{env,cwd,timeout:15000})
 await assert.rejects(runVerify(verifyEnv), error=>{
   assert.equal(error.code,2)
   assert.equal((error.stdout.match(/端点功能未验证/g)??[]).length,3)
   return true
 })
 const ownerCookies=(await page.context().cookies(origin)).map(({name,value})=>name+'='+value).join('; ')
 assert.ok(ownerCookies.length>0)
 const ownerVerify=await runVerify({...verifyEnv,WHALE_VERIFY_COOKIE:ownerCookies})
 assert.match(ownerVerify.stdout,/运行中的插件已响应/)
 console.log('VERIFY_WEB_AUTH_OK: anonymous 401 incomplete, owner selfcheck and all three endpoints pass')
 const editor=page.locator('[contenteditable=true],textarea').filter({visible:true}).last()
 await editor.fill('WEB_RECALL_SETUP',{timeout:8000})
 await editor.press('Enter')
 await page.getByText('DSH_MOCK_OK',{exact:true}).first().waitFor({timeout:16000})
 const locator=(marker='WEB_RECALL_SETUP')=> {
   const sr=join(dshHome,'sessions')
   if(!existsSync(sr))return
   const files=readdirSync(sr,{recursive:true,withFileTypes:true}).filter(x=>x.isFile()&&x.name==='session.v4.jsonl.zstd')
   for(const f of files){
      const rows=zstdDecompressSync(readFileSync(join(f.parentPath,f.name)),{maxOutputLength:4_000_000})
        .toString().trim().split('\n').map(JSON.parse)
      if(rows.some(e=>e.type==='user/message'&&e.data?.source?.kind==='user'&&e.data?.content?.some(x=>x.text===marker)))
        return {sid:rows[0].id,events:rows}
   }
 }
 const {sid}=await until(locator)
 const hint=page.getByRole('complementary',{name:'压缩交接提醒'})
 const receiptPane=page.getByRole('complementary',{name:'工作文件读取诊断'})
 const receiptPath='/dsh-whale-memory/work-file-receipt?session='
 const receiptOf=session=>page.evaluate(async url=>(await fetch(url)).json(),receiptPath+session)
 const encodePath=path=>JSON.stringify(path).slice(1,-1)
 const registeredRoot=encodePath(realpathSync.native(catalogRoot))
 const canonicalParentAlias=join(realpathSync.native(cwd),aliasName)
 const configuredAliases=useRootAlias?[...new Set([configuredRoot,canonicalParentAlias])].map(encodePath):[]
 const receiptPaths=[registeredRoot,...configuredAliases]
 const workspaceCopies=[join(cwd,'INDEX.md'),join(cwd,'db','HANDOVER.md')]
 const assertNoWorkspaceCopy=text=>workspaceCopies.forEach(path=>assert.ok(!text.includes(path),'must not resolve to workspace copy'))
 const assertNoReceiptPath=(value,explanation)=>{
   const wire=JSON.stringify(value)
   assert.ok(receiptPaths.every(path=>!wire.includes(path)),explanation)
 }
 const reminderStatus=session=>page.evaluate(async id=>{
  const r=await fetch('/dsh-whale-memory/handover-reminder?session='+encodeURIComponent(id))
  return r.ok?await r.json():{http:r.status}
 },session)
 assert.deepEqual(await reminderStatus(sid),{seq:null})
 assert.deepEqual(await reminderStatus('session-f0'),{seq:null})
 assert.equal(await hint.count(),0)
 assert.match(sid,/^session-[a-f0-9-]+$/i)
 async function slash(line){
   const n=locator().events.filter(e=>e.type==='command/done').length
   await editor.fill(line)
   await editor.press('Enter')
   if((locator().events.filter(e=>e.type==='command/done').length)===n && (await editor.textContent().catch(()=>''))?.trim()===line) await editor.press('Enter')
   return until(()=>{const es=locator().events.filter(e=>e.type==='command/done');return es.length>n?es.at(-1):null})
 }
 {
   const before=seen.length
   const denied=await slash('/whale-handover')
   assert.equal(denied.data.kind,'error')
   assert.match(denied.data.text,/没有获准/)
   assert.equal(seen.length,before)
 }
 const conversation=id=>page.locator('[data-conversation-session="'+id+'"]:visible').first()
 const selectSession=async id=>{
   await page.locator('[data-row-key="session:'+id+'"]:visible').first().click({timeout:8000})
   await conversation(id).waitFor({state:'visible',timeout:8000})
 }
 const otherSetup='WEB_RECEIPT_OTHER_SESSION'
 await page.getByRole('button',{name:/^New Session$/i}).first().click({timeout:8000})
 await conversation(sid).waitFor({state:'hidden',timeout:8000})
 await editor.fill(otherSetup);await editor.press('Enter')
 const {sid:otherSid}=await until(()=>{
   const loaded=locator(otherSetup)
   return loaded?.events.some(event=>event.type==='turn/end')?loaded:null
 })
 assert.notEqual(otherSid,sid,'the Web view must open a real second session')
 assert.match(otherSid,/^session-[a-f0-9-]+$/i)
 await conversation(otherSid).waitFor({state:'visible',timeout:8000})
 await selectSession(sid)
 const grants=[sid,otherSid]
 patch({compactionHandoverSessionIds:grants})
 {
   await until(async()=>/未找到最近成功/.test((await slash('/whale-handover')).data.text))
   assert.equal((await status())?.context?.approvedContextSessions,0)
 }
 const counts=()=>locator()?.events??[]
 const say=async text=>{
   const n=counts().filter(e=>e.type==='turn/end').length
   await editor.fill(text);await editor.press('Enter')
   await until(()=>counts().filter(e=>e.type==='turn/end').length>n)
   const hit=seen.filter(w=>w.messages?.some(m=>m.role==='user'&&m.content?.some(b=>b.type==='text'&&b.text===text))).at(-1)
   assert.ok(hit,'captured model payload for selected synthetic turn')
   return hit
 }
 const compact=async marker=>{
   const n=counts().filter(e=>e.type==='command/done').length
   await editor.fill('/compact')
   await editor.press('Enter')
   if((counts().filter(e=>e.type==='command/done').length)===n && (await editor.textContent().catch(()=>''))?.trim()==='/compact') await editor.press('Enter')
   const ev=await until(()=>{const es=counts().filter(e=>e.type==='command/done');return es.length>n?es.at(-1):null})
   const run=counts().find(e=>e.type==='command/run'&&e.data?.commandId===ev.data?.commandId)
   assert.equal(run?.data.name,'compact')
   assert.equal(ev.data.kind,'success')
   const summary=counts().find(e=>e.type==='compaction/summary'&&e.data?.sourceCommandId===ev.data?.commandId)
   assert.ok(summary,'actual compact has no summary: '+String(ev.data?.text??''))
   assert.equal(ev.data.sourceEventSeq,summary.seq)
   assert.equal(textBlocks(summary.data.summary),marker,'durable summary must be from this compaction')
   const replacement=counts().find(e=>e.seq===summary.seq+1)
   assert.equal(replacement?.type,'user/message')
   assert.equal(replacement.data?.source?.kind,'compact-checkpoint')
   assert.equal(replacement.data.source.compactionId,summary.data.compactionId)
   assert.ok(replacement.sourceEventSeqs?.includes(summary.seq))
   assert.deepEqual(replacement.surfaceOp,{
     op:'replace',startSeq:summary.data.shadowedRange.start,endSeq:summary.data.shadowedRange.end,
   })
   assert.equal(replacement.data.content.length,3)
   assert.equal(checkpointBefore(replacement.data.content),marker)
   const finish=counts().find(e=>e.type==='compaction/end'&&e.data?.compactionId===summary.data?.compactionId)
   assert.ok(finish&&finish.seq>replacement.seq&&!finish.data?.error,'actual compact did not finish')
   return {summarySeq:summary.seq,endSeq:finish.seq}
 }
 const traces=[]
 for(let block=1;block<=2;block++){
   for(let i=0;i<3;i++) await say('继续修虚构项目第'+block+'段第'+i+'步：'+('修订目录，核对交接并记录变更。'.repeat(40)))
   const marker=checkpointPrefix+block
   const c=await compact(marker)
   assert.equal(summaryRequests,block,'one summarization request per compaction')
   const callsAfterCompact=seen.length
   await hint.getByRole('button',{name:'查看交接'}).waitFor({timeout:8500})
   assert.equal(await hint.count(),1)
   assert.equal(seen.length,callsAfterCompact)
   assert.deepEqual(await reminderStatus(sid),{seq:c.endSeq})
   assert.equal((await fetch(origin+'/dsh-whale-memory/handover-reminder?session='+sid)).status,401)
   if(block===2){
     assert.deepEqual(await page.evaluate(async url=>(await fetch(url)).json(),receiptPath+sid),{receipt:null})
     patch({compactionHandoverSessionIds:[]})
     await hint.waitFor({state:'hidden',timeout:8500})
     assert.deepEqual(await reminderStatus(sid),{seq:null})
     patch({compactionHandoverSessionIds:grants})
     await hint.getByRole('button',{name:'查看交接'}).waitFor({timeout:8500})
     assert.equal(seen.length,callsAfterCompact)
   }
   writeFileSync(join(catalogRoot,'db','HANDOVER.md'),[
     '# 旧介绍','OLD_HEADER_DO_NOT_DISPLAY',('旧导言。'.repeat(550)),
     '## 当前状态','- 当前任务：HANDOVER_TASK_'+block,'- 停在哪：HANDOVER_STOP_'+block,'- 下一步：HANDOVER_NEXT_'+block,
     '## 历史','OLD_HISTORY_DO_NOT_DISPLAY',
   ].join('\n'))
   const firstTurnStart=counts().at(-1).seq
   assert.equal(seen.length,callsAfterCompact,'waiting for the handover UI must not call the model')
   const firstRequestStart=seen.length
   const greeting=block===1?'你好':'嗨'
   await say(greeting)
   const firstRequests=seen.slice(firstRequestStart)
   assert.equal(firstRequests.length,1,'first ordinary turn must not add a provider round trip')
   assert.equal(newestCheckpointBeforeInput(firstRequests[0],greeting),marker,
     'the latest checkpoint must precede the current direct user input')
   assert.equal(summaryRequests,block,'a greeting must not be answered as a summarization request')
   const [chat]=firstRequests
   assert.ok(!counts().some(e=>e.seq>firstTurnStart&&['command/run','tool/call'].includes(e.type)),
     'the first ordinary turn must not open a file or run the handover command')
   assert.equal(await receiptPane.count(),0,'no receipt pane before an owner read')
   assert.doesNotMatch(JSON.stringify(chat),/INDEX_NAV_CHECK_ONLY|HANDOVER_(?:TASK|STOP|NEXT)|压缩接续 #/)
   const beforeView=await say('请继续核对虚构工作 '+block+'，只给检查建议')
   assert.doesNotMatch(JSON.stringify(beforeView),/INDEX_NAV_CHECK_ONLY|HANDOVER_(?:TASK|STOP|NEXT)|压缩接续 #/)
   {
     const before=seen.length
     const endCount=counts().filter(e=>e.type==='turn/end').length
     await editor.fill('那接下来呢？');await editor.press('Enter')
     await until(()=>counts().filter(e=>e.type==='turn/end').length>endCount)
     assert.equal(seen.length,before,'ambiguous text reached the model')
     if(block===1) {
       const guide=join(catalogRoot,'INDEX.md'), handover=join(catalogRoot,'db','HANDOVER.md')
       const guideBytes=readFileSync(guide), handoverBytes=readFileSync(handover)
       rmSync(handover)
       await hint.getByRole('button',{name:'查看交接'}).click()
       await hint.getByRole('button',{name:'打开失败，再试一次'}).waitFor({timeout:5000})
       await receiptPane.getByRole('button',{name:'查看实际读取路径'}).click()
       await receiptPane.getByText(realpathSync.native(guide),{exact:true}).waitFor({timeout:5000})
       assert.doesNotMatch(await receiptPane.innerText(),/HANDOVER\.md/)
       assertNoWorkspaceCopy(await receiptPane.innerText())
       assert.equal(seen.length,before)
       rmSync(guide)
       const beforeRetry=counts().filter(e=>e.type==='command/done').length
       await hint.getByRole('button',{name:'打开失败，再试一次'}).click()
       const retried=await until(()=>{const e=counts().filter(x=>x.type==='command/done');return e.length>beforeRetry?e.at(-1):null})
       assert.equal(retried.data.kind,'error')
       if(useProfileRoot){
         assert.match(retried.data.text,/INDEX\.md.*找不到；不按同名替代/)
         assert.match(retried.data.text,/db\/HANDOVER\.md.*找不到；不按同名替代/)
         assert.doesNotMatch(retried.data.text,/WORKSPACE_COPY_DO_NOT_READ|HANDOVER_NAV_CHECK_ONLY/)
       }
       await receiptPane.waitFor({state:'hidden',timeout:5000})
       assert.deepEqual(await page.evaluate(async url=>(await fetch(url)).json(),receiptPath+sid),{receipt:null})
       writeFileSync(guide,guideBytes)
       writeFileSync(handover,handoverBytes)
       console.log('WEB_PARTIAL_RECEIPT_OK: failed handover can diagnose its actual reads, zero-read retry clears the receipt')
     }
     const eventsBefore=counts().at(-1).seq
     const doneCount=counts().filter(e=>e.type==='command/done').length
     await hint.getByRole('button',{name:block===1?'打开失败，再试一次':'查看交接'}).click()
     const shown=await until(()=>{const e=counts().filter(x=>x.type==='command/done');return e.length>doneCount?e.at(-1):null})
     await hint.waitFor({state:'hidden',timeout:6500})
     assert.deepEqual(await reminderStatus(sid),{seq:null})
     assert.equal(shown.data.kind,'success')
     assert.equal(shown.data.sourceEventSeq,c.endSeq)
     assert.match(shown.data.text,/INDEX_NAV_CHECK_ONLY/)
     for(const field of ['TASK','STOP','NEXT'])assert.match(shown.data.text,new RegExp('HANDOVER_'+field+'_'+block))
     assert.doesNotMatch(shown.data.text,/OLD_HEADER|OLD_HISTORY|WORKSPACE_COPY_DO_NOT_READ/)
     await page.getByText('压缩交接 #'+c.endSeq+'（只读）',{exact:false}).first().waitFor({timeout:5000})
     assert.equal((await fetch(origin+receiptPath+sid)).status,401)
     const diagnosticHeaders=await page.evaluate(async url=>{
       const r=await fetch(url)
       return {status:r.status,cache:r.headers.get('cache-control')}
     },receiptPath+sid)
     assert.deepEqual(diagnosticHeaders,{status:200,cache:'no-store'})
     assert.notEqual(sid,'session-f0')
     assert.deepEqual(await page.evaluate(async url=>(await fetch(url)).json(),receiptPath+'session-f0'),{receipt:null})
     assertNoReceiptPath(shown,'the stored command event must not carry the absolute receipt path')
     const registeredGuide=join(catalogRoot,'INDEX.md')
     const originalGuide=readFileSync(registeredGuide)
     const snapshot=await receiptOf(sid)
     if(useRootAlias||useProfileRoot)assert.deepEqual(snapshot.receipt.files.map(({resolvedPath})=>resolvedPath),[
       realpathSync.native(registeredGuide),realpathSync.native(join(catalogRoot,'db','HANDOVER.md')),
     ])
     if(useRootAlias){
       assert.notEqual(realpathSync.native(configuredRoot),canonicalParentAlias)
       assert.equal(realpathSync.native(configuredRoot),realpathSync.native(catalogRoot))
       const receiptWire=JSON.stringify(snapshot.receipt)
       assert.ok(configuredAliases.every(path=>!receiptWire.includes(path)),'receipt must show the actual root, not the configured alias')
     }
     assert.deepEqual(snapshot.receipt.files.map(({path,scope,bytes})=>[path,scope,bytes]),[
       ['INDEX.md','prefix',originalGuide.length],
       ['db/HANDOVER.md','section-snapshot',readFileSync(join(catalogRoot,'db','HANDOVER.md')).length],
     ])
     if(block===1) writeFileSync(registeredGuide,'CHANGED_AFTER_READ_'.repeat(110))
     await receiptPane.getByRole('button',{name:'查看实际读取路径'}).click()
     await receiptPane.getByText(realpathSync.native(join(catalogRoot,'INDEX.md')),{exact:true}).waitFor({timeout:5000})
     await receiptPane.getByText(realpathSync.native(join(catalogRoot,'db','HANDOVER.md')),{exact:true}).waitFor({timeout:5000})
     assert.doesNotMatch(await receiptPane.innerText(),/HANDOVER_TASK|INDEX_NAV_CHECK_ONLY/)
     assertNoWorkspaceCopy(await receiptPane.innerText())
     if(block===1){
       // Same host and grant: reload leaves the panel collapsed, but the actual read remains valid.
       const beforeReload=seen.length
       const beforeReloadSeq=counts().at(-1).seq
       await page.reload({waitUntil:'domcontentloaded'})
       await conversation(sid).waitFor({state:'visible',timeout:12000})
       await page.getByText('压缩交接 #'+c.endSeq+'（只读）',{exact:false}).first().waitFor({timeout:12000})
       const reveal=receiptPane.getByRole('button',{name:'查看实际读取路径'})
       await reveal.waitFor({state:'visible',timeout:8500})
       assert.equal(await receiptPane.locator('code').count(),0,'reload must not automatically display paths')
       await reveal.click()
       const realGuide=realpathSync.native(registeredGuide)
       await receiptPane.getByText(realGuide,{exact:true}).waitFor({timeout:5000})
       assert.deepEqual(await receiptOf(sid),snapshot,'reopening must use the original receipt, not the changed file')

       // Both real sessions have the same unchanged grant snapshot; B has performed no handover.
       const [bStatus]=await Promise.all([page.waitForResponse(response=>{
         const url=new URL(response.url())
         return url.origin===origin&&url.pathname==='/dsh-whale-memory/handover-reminder'&&url.searchParams.get('session')===otherSid
           &&response.request().headers()['x-whale-receipt-check']==='1'&&response.ok()
       },{timeout:8500}),selectSession(otherSid)])
       assert.deepEqual(await bStatus.json(),{seq:null,receiptSeq:null,receiptRevision:null})
       assert.deepEqual(await receiptOf(otherSid),{receipt:null})
       assert.equal(await receiptPane.count(),0,'the second session must not show the first receipt')
       assert.equal(await page.getByText(realGuide,{exact:true}).count(),0)
       assert.deepEqual(await receiptOf(sid),snapshot,'switching views must not revoke a still-valid read')
       await selectSession(sid)
       assert.equal(seen.length,beforeReload,'reload, reopen and navigation must not reach the model')
       assert.ok(!counts().some(e=>e.seq>beforeReloadSeq&&['command/run','command/done','turn/start','tool/call','request/header'].includes(e.type)),
         'reopening must not execute the command or start a native read')
       writeFileSync(registeredGuide,originalGuide)
       console.log('WEB_RECEIPT_LIVE_NAVIGATION_OK: reload reopens the same receipt on demand, not in the second real session')
     }else{
       patch({compactionHandoverSessionIds:[]})
       await receiptPane.waitFor({state:'hidden',timeout:8500})
       assert.deepEqual(await page.evaluate(async url=>(await fetch(url)).json(),receiptPath+sid),{receipt:null})
       patch({compactionHandoverSessionIds:grants})
       await until(async()=>/本轮已查看/.test((await slash('/whale-handover')).data.text))
       assert.deepEqual(await page.evaluate(async url=>(await fetch(url)).json(),receiptPath+sid),{receipt:null})
       await page.reload({waitUntil:'domcontentloaded'})
       // Do not accept an empty loading screen as proof the pane is gone.
       await page.getByText('压缩交接 #'+c.endSeq+'（只读）',{exact:false}).first().waitFor({timeout:12000})
       assert.equal(locator().sid,sid,'reload must reopen the same already-viewed session')
       await receiptPane.waitFor({state:'hidden',timeout:8500})
       assert.deepEqual(await page.evaluate(async url=>(await fetch(url)).json(),receiptPath+sid),{receipt:null})
       console.log('WEB_RECEIPT_RELOAD_OK: no-store, unrelated session empty, reauthorized original still has no old receipt after reload')
     }
     const repeat=await slash('/whale-handover')
     assert.match(repeat.data.text,/本轮已查看/)
     assert.doesNotMatch(repeat.data.text,/INDEX_NAV_CHECK_ONLY|HANDOVER_(?:NAV_CHECK_ONLY|TASK|STOP|NEXT)/)
     assert.equal(seen.length,before)
     assert.ok(!counts().some(e=>e.seq>eventsBefore&&['turn/start','tool/call','request/header'].includes(e.type)))
     traces.push({...c,excerptOnce:true,ambiguousModelRequests:0,commandModelRequests:0,commandToolCalls:0})
   }
 }
 const resumed=await say('继续盘点这个仓库')
 assert.doesNotMatch(JSON.stringify(resumed),/INDEX_NAV_CHECK_ONLY|HANDOVER_(?:NAV_CHECK_ONLY|TASK|STOP|NEXT)/)
 assert.equal(traces.length,2)
 const requestsBeforeInline=seen.length
 await say(inlineInput)
 const shaped=page.locator('[data-whale-final-body-count="3"]')
 await shaped.waitFor({state:'visible',timeout:8000})
 assert.deepEqual(await shaped.locator('[data-whale-final-body-part]').allTextContents(),inlineParts.map(x=>x.replaceAll('`','')))
 assert.deepEqual(await shaped.locator('code').allTextContents(),['USER.md','foo_bar.js'])
 assert.doesNotMatch(await page.locator('body').innerText(),/‹分条›/)
 assert.equal(seen.length,requestsBeforeInline+1,'showing the bubbles must not invoke the model again')
 console.log('WEB_INLINE_CODE_SPLIT_OK: three visible bubbles, two native code elements, no raw delimiters')
 assertNoReceiptPath(seen,'absolute receipt paths must not reach any provider request')
 console.log('WEB_RECEIPT_PROVENANCE_OK: original recorded bytes unchanged after file edit, no absolute registered path in command events or provider payloads')
 if(useRootAlias) console.log('WEB_RECEIPT_ROOT_ALIAS_OK:',process.platform==='win32'?'NTFS junction':'POSIX symlink analogue',
   'receipt shows canonical source, not configured alias or same-name copy; before explicit file read neither absolute path enters provider payloads')

 if(useProfileRoot){
  const toolCallEventsInFixtureSessions={}
  for(const [scope,session,expected] of [['primary',locator(),sid],['secondary',locator(otherSetup),otherSid]]){
   assert.equal(session?.sid,expected,'checked the selected fixture session')
   assert.ok(session.events.some(event=>event.type==='turn/end'),'fixture session has a completed turn')
   toolCallEventsInFixtureSessions[scope]=session.events.filter(event=>event.type==='tool/call').length
  }
  assert.deepEqual(toolCallEventsInFixtureSessions,{primary:0,secondary:0},'no host tool call events in either fixture session')
  assert.doesNotMatch(JSON.stringify(seen),/WORKSPACE_COPY_DO_NOT_READ|HANDOVER_NAV_CHECK_ONLY|INDEX_NAV_CHECK_ONLY|HANDOVER_(?:TASK|STOP|NEXT)_/)
  assert.equal(readFileSync(join(cwd,'INDEX.md'),'utf8'),'WORKSPACE_COPY_DO_NOT_READ\n')
  assert.equal(readFileSync(join(cwd,'db','HANDOVER.md'),'utf8'),'HANDOVER_NAV_CHECK_ONLY\n')
  console.log('WEB_RECEIPT_PROFILE_ROOT_OK',JSON.stringify({version,compactions:traces.length,
    genuineProfileReceipts:true,missingRegisteredFilesNoFallback:true,workspaceCopiesUnchanged:true,toolCallEventsInFixtureSessions,modelEndpointConfigured:'loopback-stub'}))
 }else{
  // Keep this after the receipt-only checks: a separately requested host read can
  // naturally expose its own argument and output in tool history, unlike a receipt.
  const nextAction='CONTINUITY_ACTION_CHECK'
  const selectedBytes=Buffer.from('# 合成登记正本\n下一步编号：'+nextAction+'\n')
  writeFileSync(continuityFile,selectedBytes)
  const copyPath=join(cwd,'INDEX.md'), copyBytes=readFileSync(copyPath)
  assert.equal((await receiptOf(sid)).receipt,null,'no stale receipt after the second round')
  const beforeTask=seen.length
  const beforeTaskSeq=counts().at(-1).seq
  await say(continuityInput)
  const taskCalls=seen.slice(beforeTask)
  assert.ok(taskCalls[0]?.tools?.some(tool=>tool.name===continuityTool),'the standard host read must be exposed in this fixture')
  assert.equal(taskCalls.length,2,'expect one tool-selecting request and one result request')
  assertNoReceiptPath(taskCalls[0],'before an explicit read the provider must not have the receipt path')
  assert.ok(!JSON.stringify(taskCalls[0]).includes(nextAction),'before its tool result the model fixture cannot know the action')
  assert.ok(!taskCalls[0].tools?.some(tool=>tool.name==='memory_recall'),'handover authorization must not expose private recall')
  const taskEvents=counts().filter(e=>e.seq>beforeTaskSeq)
  assert.equal(taskEvents.filter(e=>e.type==='tool/call').length,1,'exactly one explicitly requested tool call')
  const results=taskCalls[1].messages?.findLast(entry=>entry.role==='user')?.content
  const result=results?.find(part=>part.type==='tool_result'&&part.tool_use_id===continuityToolId)
  assert.ok(result&&!result.is_error,'native file view must actually return a result')
  assert.match(JSON.stringify(result.content),new RegExp(nextAction))
  assert.doesNotMatch(JSON.stringify(result.content),/WORKSPACE_COPY_DO_NOT_READ/)
  await page.getByText('合成下一步：'+nextAction,{exact:true}).waitFor({timeout:6000})
  assert.deepEqual(readFileSync(continuityFile),selectedBytes)
  assert.deepEqual(readFileSync(copyPath),copyBytes)
  assert.equal((await receiptOf(sid)).receipt,null,'a normal host view is not an automatic handover receipt')

  const beforePlain=seen.length
  const beforePlainSeq=counts().at(-1).seq
  const plain=await say('这次只聊一句普通的话，不需要看文件。')
  assert.equal(seen.length,beforePlain+1,'no additional provider round trip for a routine turn')
  assert.ok(!counts().some(e=>e.seq>beforePlainSeq&&e.type==='tool/call'),'no automatic reread')
  // Prior tool results may naturally remain in message history. Only check fresh
  // projection/system channels, request count, tool events and reminder state.
  assert.ok(!JSON.stringify([plain.system,plain.messages?.filter(m=>m.role==='system'),plain.tools]).includes(nextAction))
  assert.deepEqual(await reminderStatus(sid),{seq:null},'no repeating reminder for the viewed compaction')
  await hint.waitFor({state:'hidden',timeout:3000})
  assert.equal((await receiptOf(sid)).receipt,null)
  console.log('WEB_EXPLICIT_CONTINUITY_OK: exact registered file selected once; next step derived from tool result, no background reread, repeated reminder, or fresh evidence injection')

  console.log(JSON.stringify({version,realCompactions:traces,explicitWorkAccepted:true,configuredRootBeatsWorkspaceCopy:true,visibleReminderPerCompaction:2,ordinaryAndSpecificWorkBeforeViewNoAutomaticExcerpts:true,modelEndpointConfigured:'loopback-stub'}))
 }

}catch(e){
 const safe=String(e?.message??e).replace(/token=[^&\s]+/g,'token=[redacted]')
 console.error(safe)
 if(page) console.error((await page.locator('body').innerText().catch(()=>'' )).slice(-1300))
 process.exitCode=1
}finally{
 await browser?.close()
 if(child&&shutdown){child.kill('SIGTERM');const k=setTimeout(()=>child.kill('SIGKILL'),4000);await shutdown;clearTimeout(k)}
 mock.closeAllConnections(); await new Promise(ok=>mock.close(ok))
 rmSync(root,{recursive:true,force:true})
}
