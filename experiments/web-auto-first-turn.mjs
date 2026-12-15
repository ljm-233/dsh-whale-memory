/**
 * Opt-in, Linux only. From a source checkout, use the same isolated, preinstalled
 * Node 24, DSH and Playwright 1.61.1/Chromium as the pinned RC Web checks:
 *
 * WHALE_EXPECTED_DSH_VERSION=0.3.0-rc.2 NODE_PATH="$fixture/node_modules" \
 * WHALE_DSH_BIN="$fixture/node_modules/@deepseek-ai/dsh/lib/bin.js" \
 * node experiments/web-auto-first-turn.mjs --synthetic
 *
 * Repeat with RC.1's fixture/version. WHALE_CHROMIUM may point at the matching
 * local browser. Nothing is installed into a live profile. No model API key,
 * existing session or document required. No automatic read is the expected
 * boundary: only owner action may load the two registered synthetic files.
 *
 * Pressure uses real padding and a simulated usage sample; this is not a
 * benchmark for natural context limits or a test of a model's recall.
 */
import assert from 'node:assert/strict'
import {execFile,spawn} from 'node:child_process'
import {createServer} from 'node:http'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {setTimeout as sleep} from 'node:timers/promises'
import {zstdDecompressSync} from 'node:zlib'
import { createRequire } from 'node:module'

assert.ok(process.argv.length===3&&process.argv[2]==='--synthetic','opt in with --synthetic')
assert.equal(process.platform,'linux','only the Linux Web fixture has been verified')
assert.ok(process.env.WHALE_DSH_BIN,'provide an isolated pinned DSH executable')
const expectedVersion=process.env.WHALE_EXPECTED_DSH_VERSION
assert.ok(['0.3.0-rc.1','0.3.0-rc.2'].includes(expectedVersion),'use official RC.1 or RC.2')
const started=Date.now()
const chromium=createRequire(import.meta.url)('playwright').chromium
const bin=resolve(process.env.WHALE_DSH_BIN)
const repo=fileURLToPath(new URL('../',import.meta.url))
const root=mkdtempSync(join(tmpdir(),'whale-web-recall-'))
const home=join(root,'home'), cwd=join(home,'Documents','deepseek-harness','default-workspace'), dshHome=join(root,'dsh')
mkdirSync(cwd,{recursive:true})
// Put the registered root inside the disposable workspace so the host's ordinary
// file-view permission can be tested without broadening it.
const catalogRoot=join(cwd,'已登记的工作资料 #100%')
mkdirSync(join(catalogRoot,'db'),{recursive:true})
const seen=[]
let loopbackBytes=0
let pulse=null
const marker='AUTO_PRESSURE_REGISTERED_INDEX_SENTINEL'
const handoverMarker='AUTO_PRESSURE_HANDOVER_TASK'
const mock=createServer(async(req,res)=>{
  if(req.url==='/health'){res.writeHead(200).end();return}
  if(req.method!=='POST'||req.url?.split('?')[0]!=='/v1/messages'){res.writeHead(404).end();return}
  let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>2_000_000){res.writeHead(413).end();return}}
  loopbackBytes+=Buffer.byteLength(raw)
  const payload=JSON.parse(raw)
  seen.push(payload)
  const ordinary=payload.messages?.findLast(m=>m.role==='user')?.content
     ?.some(b=>b.type==='text'&&b.text.startsWith('AUTO_PRESSURE_ORDINARY_TURN_8 '))
  // Drive the stock preset with a single, slightly over-threshold synthetic usage sample.
  // No plugin configuration override, forged events, provider overflow, or model change.
  const window=1_048_576, output=payload.max_tokens, headroom=65_536
  const threshold=payload.model==='deepseek-flash'&&Number.isSafeInteger(output)&&output>0
    ?Math.floor(Math.min(window*0.8,window-output-headroom)):null
  const inputTokens=ordinary&&threshold>0 ? threshold+128:9
  if(ordinary&&inputTokens>9) pulse={model:payload.model,window,output,headroom,threshold,inputTokens,retainTokens:Math.floor((window-output)*0.16)}
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  const send=(type,x)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...x})+'\n\n')
  send('message_start',{message:{id:'msg_auto_'+seen.length,type:'message',role:'assistant',model:'fixture',content:[],
   stop_reason:null,stop_sequence:null,usage:{input_tokens:inputTokens,output_tokens:0}}})
  send('content_block_start',{index:0,content_block:{type:'text',text:''}})
  send('content_block_delta',{index:0,delta:{type:'text_delta',text:'DSH_MOCK_OK'}})
  send('content_block_stop',{index:0});send('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:5}})
  send('message_stop',{});res.end()
})
const listen=(srv)=>new Promise((ok,fail)=>{srv.once('error',fail);srv.listen(0,'127.0.0.1',ok)})
const until=async(fn,checks=225)=>{for(let i=0;i<checks;i++){const r=await fn();if(r)return r;await sleep(200)}throw new Error('isolated readiness timeout')}
let browser,page,child,shutdown,stage='boot'
try{
 await listen(mock)
 const relay='http://127.0.0.1:'+mock.address().port
 // The child has a clean environment and a local-only model. Refuse any
 // accidental non-loopback host TCP connection before resolving a hostname.
 const guard=join(root,'local-only.cjs')
 writeFileSync(guard, `
   const { Socket } = require('node:net')
   const connect=Socket.prototype.connect
   Socket.prototype.connect=function(...args) {
     const first=Array.isArray(args[0])?args[0][0]:args[0]
     const host=typeof first==='object'?first?.host:typeof args[1]==='string'?args[1]:undefined
     if (host && host!=='127.0.0.1' && host!=='::1') throw new Error('fixture permits loopback TCP only')
     return connect.apply(this,args)
   }
 `)
 const nodeArgs=['--require',guard]
 const env={HOME:home,PATH:process.env.PATH,LANG:'C.UTF-8',TERM:'dumb',TZ:'UTC',DSH_HOME:dshHome,
  DSH_TELEMETRY_DISABLED:'1',DSH_TELEMETRY_MODE:'DISABLED',NO_PROXY:'127.0.0.1,localhost',
  DEEPSEEK_BASE_URL:relay+'/v1',DEEPSEEK_API_KEY:'not-a-credential',EMBED_URL:relay}
 const run=args=>promisify(execFile)(process.execPath,[...nodeArgs,...args],{env,cwd,timeout:35000,maxBuffer:2_000_000})
 const version=(await run([bin,'--version'])).stdout.trim()
 assert.equal(version,expectedVersion,'wrong DSH binary for this lane')
 const profile=join(dshHome,'profiles','web')
 await run([bin,'--profile','web','--dump-config'])
 await run([join(repo,'scripts','install-local.mjs'),'--profile',profile])
 const indexBytes=Buffer.from('# 合成登记指引\n'+marker+'\n')
 const handoverBytes=Buffer.from('## 当前状态\n- 当前任务：'+handoverMarker+'\n- 停在哪：自动压力试验\n- 下一步：核对显式读取回执\n')
 writeFileSync(join(catalogRoot,'INDEX.md'),indexBytes)
 writeFileSync(join(catalogRoot,'db','HANDOVER.md'),handoverBytes)
 writeFileSync(join(cwd,'INDEX.md'),'WORKSPACE_COPY_DO_NOT_READ\n')
 mkdirSync(join(cwd,'db'));writeFileSync(join(cwd,'db','HANDOVER.md'),'HANDOVER_NAV_CHECK_ONLY\n')
 const config={memoryCardEnabled:false,moodEnabled:false,moodChatLine:false,privateContextSessionIds:[],
  compactionHandoverEnabled:true,compactionHandoverSessionIds:[],compactionHandoverRoot:catalogRoot,
  compactionHandoverCatalog:[{role:'guide',path:'INDEX.md'},{role:'handover',path:'db/HANDOVER.md',section:'当前状态'}],
  archive:{enabled:false,notify:false},night:{enabled:false},diary:{enabled:false},backup:{enabled:false}}
 const patch=extra=>writeFileSync(join(profile,'cordis.patch.yml'),
  '- id: session-log-deepseek\n  config: {enabled: false}\n- id: dsh-whale-memory\n  config: '+JSON.stringify({...config,...extra})+'\n')
 patch({})
 const probe=createServer();await listen(probe);const port=probe.address().port;await new Promise(ok=>probe.close(ok))
 child=spawn(process.execPath,[...nodeArgs,bin,'--profile','web','--host','127.0.0.1','--port',String(port),'--no-open'],{env,cwd,stdio:['ignore','pipe','ignore']})
 shutdown=new Promise(ok=>{child.once('close',ok);child.once('error',ok)})
 let stdout=''
 child.stdout.setEncoding('utf8').on('data',x=>{stdout=(stdout+x).slice(-32000)})
 stage='host Web URL'
 const url=await until(()=>stdout.match(/dsh web: (https?:\/\/\S+)/)?.[1],200)
 const origin='http://127.0.0.1:'+port
 assert.equal(new URL(url).origin,origin)
 stage='Chromium startup'
 browser=await chromium.launch({executablePath:process.env.WHALE_CHROMIUM,headless:true,
   env:{HOME:home,PATH:process.env.PATH,LANG:'C.UTF-8',TZ:'UTC'},
   args:['--disable-dev-shm-usage','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
 stage='browser isolation'
 page=await browser.newPage({serviceWorkers:'block',viewport:{width:1200,height:920}})
 await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort())
 await page.routeWebSocket('**/*',ws=>{
   if(new URL(ws.url()).origin===origin.replace('http:','ws:')) ws.connectToServer()
   else void ws.close()
 })
 stage='open local Web UI'
 await page.goto(url,{waitUntil:'domcontentloaded'})
 stage='dismiss normal synthetic onboarding'
 const accept=page.locator('button:not([disabled])').filter({hasText:/^Continue$/}).first()
 await accept.waitFor({state:'visible',timeout:30000}).catch(()=>undefined)
 for(let i=0;i<4 && await accept.isVisible();i++){
   await accept.click({timeout:2500}).catch(err=>{if(err.name!=='TimeoutError')throw err})
   await sleep(350)
 }
 const workspace=page.getByRole('button',{name:'Choose workspace',exact:true}).first()
 if(await workspace.isVisible()){
   stage='click workspace'
   await workspace.click()
   stage='workspace home'
   await page.getByRole('button',{name:'Home',exact:true}).click()
   stage='workspace open'
   await page.getByRole('button',{name:'Open',exact:true}).click()
 }
 const status=()=>page.evaluate(async()=>{
   const r=await fetch('/dsh-whale-memory/status')
   return r.ok?(await r.json().catch(()=>null)):null
 })
 stage='owner status ready'
 await until(async()=>Boolean((await status())?.context))
 const editor=page.locator('[contenteditable=true],textarea').filter({visible:true}).last()
 stage='send initial benign turn'
 await editor.fill('WEB_RECALL_SETUP')
 await editor.press('Enter')
 await page.getByText('DSH_MOCK_OK',{exact:true}).first().waitFor()
 const locator=()=> {
   const sr=join(dshHome,'sessions')
   if(!existsSync(sr))return
   const files=readdirSync(sr,{recursive:true,withFileTypes:true}).filter(x=>x.isFile()&&x.name==='session.v4.jsonl.zstd')
   for(const f of files){
      const rows=zstdDecompressSync(readFileSync(join(f.parentPath,f.name)),{maxOutputLength:4_000_000})
        .toString().trim().split('\n').map(JSON.parse)
      if(rows.some(e=>e.type==='user/message'&&e.data?.source?.kind==='user'&&e.data?.content?.some(x=>x.text==='WEB_RECALL_SETUP')))
        return {sid:rows[0].id,events:rows}
   }
 }
 stage='durable initial turn'
 const {sid}=await until(locator)
 const hint=page.getByRole('complementary',{name:'压缩交接提醒'})
 const receiptOf=()=>page.evaluate(async id=>{
   const r=await fetch('/dsh-whale-memory/work-file-receipt?session='+encodeURIComponent(id))
   return {status:r.status,body:await r.json()}
 },sid)
 const counts=()=>locator()?.events??[]
 const matching=events=>{
   for(const finish of events.filter(e=>e.type==='compaction/end'&&e.data?.error===undefined&&Number.isSafeInteger(e.data?.turn)&&e.data?.sourceCommandId===undefined).reverse()){
     const id=finish.data.compactionId
     const start=events.find(e=>e.type==='compaction/start'&&e.data?.compactionId===id)
     const summary=events.find(e=>e.type==='compaction/summary'&&e.data?.compactionId===id)
     const checkpoint=events.find(e=>e.type==='user/message'&&e.data?.source?.kind==='compact-checkpoint'&&e.data.source.compactionId===id)
     if(start?.data?.turn===finish.data.turn&&start.data?.sourceCommandId===undefined&&summary&&summary.data.sourceCommandId===undefined&&
       checkpoint?.seq===summary.seq+1&&checkpoint.sourceEventSeqs?.includes(summary.seq)&&checkpoint.surfaceOp?.op==='replace'&&
       checkpoint.surfaceOp.startSeq===summary.data.shadowedRange?.start&&checkpoint.surfaceOp.endSeq===summary.data.shadowedRange?.end&&
       start.seq<summary.seq&&checkpoint.seq<finish.seq) return {start,summary,checkpoint,finish}
   }
 }
 patch({compactionHandoverSessionIds:[sid]})
 assert.deepEqual(await receiptOf(),{status:200,body:{receipt:null}})
 assert.equal(await hint.count(),0)
 stage='ordinary pressure workload'
 let automatic,turnsSent=0
 const initialSeen=seen.length
 for(let i=1;i<=11&&!automatic;i++){
   stage='pressure input '+i
   const previous=counts().filter(e=>e.type==='turn/end').length
   const input='AUTO_PRESSURE_ORDINARY_TURN_'+i+' '+('synthetic catalog ledger alpha bravo cedar orbit. '.repeat(1850))
   await editor.fill(input);await editor.press('Enter')
   stage='pressure turn '+i+' durable completion'
   await until(()=>counts().filter(e=>e.type==='turn/end').length>previous)
   turnsSent++
   const snapshot=counts()
   automatic=matching(snapshot)
   if(i>=8||automatic) console.log('AUTO_PRESSURE_PROGRESS '+JSON.stringify({version,turnsSent,loggedLastInput:snapshot.findLast(e=>e.type==='assistant/message')?.data.usage?.inputTokens,durableOrdinaryChars:snapshot.filter(e=>e.type==='user/message'&&e.data.source?.kind==='user').reduce((n,e)=>n+e.data.content.reduce((j,x)=>j+(x.text?.length??0),0),0),matched:Boolean(automatic)}))
 }
 const summaryFailures=counts().filter(e=>e.type==='compaction/end'&&e.data.error!==undefined).length
 console.log('AUTO_PRESSURE_OBSERVED '+JSON.stringify({version,ordinaryTurns:turnsSent,validAutomatic:Boolean(automatic),summaryFailures,pulse,routeModels:[...new Set(seen.map(r=>r.model))],providerCallsDuringPressure:seen.length-initialSeen,loopbackBytes}))
 assert.ok(pulse,'the designated loopback request did not use the validated stock model cap')
 assert.ok(automatic,'bounded ordinary workload plus one synthetic usage sample did not yield a successful automatic compaction')
 // The stock Web logger may suppress the info line; use durable event and route evidence.
 const durable=counts(),headers=durable.filter(e=>e.type==='request/header')
 const routes=new Set(headers.map(e=>e.data.header.config.provider+'/'+e.data.header.config.model))
 assert.deepEqual([...routes],['deepseek-official/'+pulse.model],'must not switch model or provider')
 assert.ok(seen.every(request=>request.model===pulse.model),'the successful loopback mock does not inject overflow')
 const metered=durable.find(e=>e.type==='assistant/message'&&e.data.usage?.inputTokens===pulse.inputTokens)
 assert.ok(metered&&metered.seq<automatic.start.seq,'real durable model usage must precede compaction')
 const turns=durable.filter(e=>e.type==='turn/end')
 assert.ok(turns.every(e=>e.data.reason?.kind==='completed'),'ordinary turns must complete without provider errors')
 assert.equal(turns.at(-1)?.data.turn,automatic.finish.data.turn,'automatic compaction must occur within the ensuing ordinary user turn')
 assert.equal(summaryFailures,0)
 const automaticEnds=durable.filter(e=>e.type==='compaction/end'&&e.data.error===undefined&&e.data.sourceCommandId===undefined).length
 assert.equal(automaticEnds,1)
 console.log('AUTO_PRESSURE_DURABLE_OK '+JSON.stringify({version,automaticEnds,meteredSeq:metered.seq,latestCompactionSeq:automatic.finish.seq,latestTurn:automatic.finish.data.turn,oneRoute:true}))
 assert.ok(!counts().some(e=>e.type==='command/run'||e.type==='tool/call'),'no file read or command before the explicit owner action')
 assert.ok(seen.length>=initialSeen+turnsSent+1,'pressure must include a real local summarizer request')
 await hint.getByRole('button',{name:'查看交接'}).waitFor()
 assert.equal(await hint.count(),1)
 assert.deepEqual(await receiptOf(),{status:200,body:{receipt:null}})
 assert.doesNotMatch(JSON.stringify(seen),/AUTO_PRESSURE_REGISTERED_INDEX_SENTINEL|AUTO_PRESSURE_HANDOVER_TASK|已登记的工作资料/)
 console.log('WEB_AUTO_PRESSURE_RECEIPT_ABSENT_OK '+JSON.stringify({version,reminder:true,receipt:null,readCommandsBeforeClick:0}))

 // This is the first new ordinary model turn after the pressure-triggering turn has ended.
 stage='first subsequent model turn'
 const beforeNextProvider=seen.length
 const beforeNextEvents=counts()
 const beforeNextSeq=beforeNextEvents.at(-1).seq
 const beforeNextTurns=beforeNextEvents.filter(e=>e.type==='turn/end').length
 const nextInput='AUTO_FIRST_MODEL_TURN_CHECK: 请给虚构项目一个具体核对步骤，先别改任何文件。'
 await editor.fill(nextInput);await editor.press('Enter')
 await until(()=>counts().filter(e=>e.type==='turn/end').length>beforeNextTurns)
 const freshEvents=counts().filter(e=>e.seq>beforeNextSeq)
 const newTurns=freshEvents.filter(e=>e.type==='turn/end')
 const sent=freshEvents.filter(e=>e.type==='user/message'&&e.data.source?.kind==='user')
 assert.equal(newTurns.length,1)
 assert.ok(newTurns[0].data.turn>automatic.finish.data.turn&&newTurns[0].data.reason?.kind==='completed')
 assert.equal(sent.length,1)
 assert.ok(sent[0].data.content.some(b=>b.type==='text'&&b.text===nextInput))
 assert.ok(!freshEvents.some(e=>['compaction/start','command/run','tool/call'].includes(e.type)),
   'the first subsequent model turn must not compact again, execute handover, or read a catalog file')
 const followupCalls=seen.slice(beforeNextProvider)
 const followup=followupCalls.filter(req=>req.messages?.findLast(m=>m.role==='user')?.content
   ?.some(b=>b.type==='text'&&b.text===nextInput))
 assert.equal(followupCalls.length,1,'one first-turn provider request only')
 assert.equal(followup[0]?.model,pulse.model)
 assert.equal(followup.length,1,'the new turn must reach the same loopback model as an actual request')
 const requestWire=JSON.stringify(followup[0])
 assert.match(requestWire,/<compacted-summary>/,'the new model turn must receive the host checkpoint')
 assert.doesNotMatch(JSON.stringify(followupCalls),
   /AUTO_PRESSURE_REGISTERED_INDEX_SENTINEL|AUTO_PRESSURE_HANDOVER_TASK|已登记的工作资料|先看 INDEX 和交接/,
   'no Web reminder or registered content/path in first post-compaction model payload')
 await hint.getByRole('button',{name:'查看交接'}).waitFor()
 assert.equal(await hint.count(),1)
 assert.deepEqual(await receiptOf(),{status:200,body:{receipt:null}})
 console.log('WEB_AUTO_FIRST_NEXT_MODEL_TURN_OK '+JSON.stringify({version,compactionEnd:automatic.finish.seq,
   compactionTurn:automatic.finish.data.turn,nextCompletedTurn:newTurns[0].data.turn,promptWithCheckpoint:true,
   matchingLoopbackRequests:followup.length,toolCalls:0,reminder:true,receipt:null}))
 stage='explicit handover'
 const beforeClick=seen.length
 const doneCount=counts().filter(e=>e.type==='command/done').length
 await hint.getByRole('button',{name:'查看交接'}).click()
 const done=await until(()=>{
   const entries=counts().filter(e=>e.type==='command/done')
   return entries.length>doneCount?entries.at(-1):null
 })
 const command=counts().find(e=>e.type==='command/run'&&e.data.commandId===done.data.commandId)
 stage='handover command name'
 assert.equal(command?.data.name,'whale-handover')
 stage='compaction source and file receipt'
 assert.equal(done.data.kind,'success')
 assert.equal(done.data.sourceEventSeq,automatic.finish.seq)
 assert.match(done.data.text,new RegExp(marker))
 assert.match(done.data.text,new RegExp(handoverMarker))
 assert.equal(seen.length,beforeClick,'the explicit handover command must not call the model')
 const {status:receiptStatus,body:{receipt}}=await receiptOf()
 assert.equal(receiptStatus,200)
 assert.equal(receipt.compactionSeq,automatic.finish.seq)
 assert.deepEqual(receipt.files.map(f=>[f.path,f.scope,f.bytes]),[
   ['INDEX.md','prefix',indexBytes.length],['db/HANDOVER.md','section-snapshot',handoverBytes.length],
 ])
 await hint.waitFor({state:'hidden'})
 console.log('WEB_AUTO_PRESSURE_EXPLICIT_RECEIPT_OK '+JSON.stringify({version,compaction:{startSeq:automatic.start.seq,summarySeq:automatic.summary.seq,replacementSeq:automatic.checkpoint.seq,endSeq:automatic.finish.seq,turn:automatic.finish.data.turn},ordinaryTurns:turnsSent,receiptFiles:receipt.files.length,providerCallsAfterExplicitClick:seen.length-beforeClick,loopbackBytes,elapsedMs:Date.now()-started}))
}catch(error){
 // Never print a browser URL, command line, body, request, path or credential.
 console.error('WEB_AUTO_FIRST_TURN_FAILED',JSON.stringify({stage,kind:error?.name,timeout:error?.message==='isolated readiness timeout',code:String(error?.code??'').match(/^[A-Z0-9_]+$/)?.[0],op:error?.operator,networkCode:error?.message?.match(/net::ERR_[A-Z_]+/)?.[0],hostExit:child?.exitCode,loopbackCalls:seen.length,elapsedMs:Date.now()-started}))
 process.exitCode=1
}finally{
 await browser?.close().catch(()=>{process.exitCode=1})
 if(child&&shutdown){child.kill('SIGTERM');const k=setTimeout(()=>child.kill('SIGKILL'),4000);await shutdown;clearTimeout(k)}
 mock.closeAllConnections(); await new Promise(ok=>mock.close(ok))
 rmSync(root,{recursive:true,force:true})
}
