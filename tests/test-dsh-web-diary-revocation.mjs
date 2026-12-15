/** Web diary approval and revocation; synthetic input and loopback model only. */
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
import { diaryFixtureWorkspaceAction, diaryWebFixtureEnvironment } from './helpers/diary-web-fixture-env.mjs'

const diagnose=process.env.WHALE_DIARY_VERIFY_PROOF==='fixed-v1'
const verifyStage=stage=>{if(diagnose)console.log('WHALE51_VERIFY_STAGE: '+stage)}
verifyStage('web-entered')
assert.ok(process.env.WHALE_DSH_BIN)
const chromium=createRequire(import.meta.url)('playwright').chromium
const bin=resolve(process.env.WHALE_DSH_BIN)
verifyStage('dependencies-ready')
const repo=fileURLToPath(new URL('../',import.meta.url))
const root=mkdtempSync(join(tmpdir(),'whale-web-recall-'))
const home=join(root,'home'), cwd=join(home,'Documents','deepseek-harness','default-workspace'), dshHome=join(root,'dsh')
const tempDir=join(root,'fixture-tmp')
mkdirSync(cwd,{recursive:true})
mkdirSync(tempDir,{recursive:true})
const seen=[]
const marker='SYNTHETIC_DIARY_ONLY_SUNSTONE'
const cancelledMarker='CANCELLED_DIARY_FIXTURE'
let pendingDiary
let releaseDiary
let blankNextDiary=false
const mock=createServer(async(req,res)=>{
  if(req.url==='/health'){res.writeHead(200).end(); return}
  if(req.method!=='POST'||req.url?.split('?')[0]!=='/v1/messages'){res.writeHead(404).end();return}
  let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>2_000_000){res.writeHead(413).end();return}}
  const payload=JSON.parse(raw)
  seen.push(payload)
  const text=JSON.stringify(payload)
  const diaryRequest=text.includes('这一天你记下的对话')
  let output=diaryRequest ? marker : 'DSH_MOCK_OK'
  if(diaryRequest&&pendingDiary){
    const gate=pendingDiary
    pendingDiary=undefined
    gate.started()
    await gate.finish
    output=cancelledMarker
  }else if(diaryRequest&&blankNextDiary){
    blankNextDiary=false
    output=' \t\n  '
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  const send=(type,x)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...x})+'\n\n')
  send('message_start',{message:{id:'msg_fixture_'+seen.length,type:'message',role:'assistant',model:'fixture',content:[],
   stop_reason:null,stop_sequence:null,usage:{input_tokens:9,output_tokens:0}}})
  send('content_block_start',{index:0,content_block:{type:'text',text:''}})
  send('content_block_delta',{index:0,delta:{type:'text_delta',text:output}})
  send('content_block_stop',{index:0})
  send('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:5}})
  send('message_stop',{});res.end()
})
const listen=(srv)=>new Promise((ok,fail)=>{srv.once('error',fail);srv.listen(0,'127.0.0.1',ok)})
const until=async(fn)=>{for(let i=0;i<80;i++){const r=await fn();if(r)return r;await sleep(200)}throw new Error('isolated readiness timeout')}
let browser,page,child,shutdown
const stopHost=async()=>{
 if(child&&shutdown){child.kill('SIGTERM');const k=setTimeout(()=>child.kill('SIGKILL'),4000);await shutdown;clearTimeout(k)}
}
try{
 await listen(mock)
 const relay='http://127.0.0.1:'+mock.address().port
 const env=diaryWebFixtureEnvironment({home,dshHome,tempDir,relay})
 if(process.platform==='win32'){
  // These are the nested, disposable Home directories used by the Web children.
  mkdirSync(env.APPDATA,{recursive:true})
  mkdirSync(env.LOCALAPPDATA,{recursive:true})
 }
 const run=args=>promisify(execFile)(process.execPath,args,{env,cwd,windowsHide:true,timeout:35000,maxBuffer:2_000_000})
 const probeScript="const os=require('node:os'); console.log(JSON.stringify([os.homedir(),os.tmpdir()]))"
 const [seenHome,seenTemp]=JSON.parse((await run(['-e',probeScript])).stdout)
 assert.equal(resolve(seenHome),resolve(home),'fixture child must resolve the isolated OS home')
 assert.equal(resolve(seenTemp),resolve(tempDir),'fixture child must resolve the isolated OS temp')
 verifyStage('child-env-ok')
 const version=(await run([bin,'--version'])).stdout.trim()
 const expected=process.env.WHALE_EXPECTED_DSH_VERSION ?? '0.3.0-rc.1'
 assert.ok(['0.3.0-rc.1','0.3.0-rc.2'].includes(expected), 'expected supported Web host version')
 assert.equal(version,expected)
 verifyStage('host-version-ok')
 const profile=join(dshHome,'profiles','web')
 await run([bin,'--profile','web','--dump-config'])
 await run([join(repo,'scripts','install-local.mjs'),'--profile',profile])
 verifyStage('plugin-installed')
 const config={memoryCardEnabled:true,memoryCardAudience:'approved',moodEnabled:false,moodChatLine:false,privateContextSessionIds:[],memoryPath:join(root,'独立 自定义库'),
  archive:{enabled:false,notify:false},night:{enabled:false},diary:{enabled:true,bindCustomStore:true,hour:23},backup:{enabled:false}}
 // RC.2 Windows asks the OS for its known Documents folder independently of USERPROFILE.
 // Keep automatic creation inside the fixture; never rely on the runner account's Known Folder.
 const workspacePatch=expected==='0.3.0-rc.2'
  ? '- id: workspace-controller\n  config: '+JSON.stringify({documentsDirectory:join(home,'Documents')})+'\n'
  : ''
 const patch=extra=>writeFileSync(join(profile,'cordis.patch.yml'),
  workspacePatch+'- id: session-log-deepseek\n  config: {enabled: false}\n- id: compaction-basic\n  config: {retainTokens: 64}\n- id: dsh-whale-memory\n  config: '+JSON.stringify({...config,...extra})+'\n')
 patch({})
 const probe=createServer();await listen(probe);const port=probe.address().port;await new Promise(ok=>probe.close(ok))
 const startHost=async(first=false)=>{
  child=spawn(process.execPath,[bin,'--profile','web','--host','127.0.0.1','--port',String(port),'--no-open'],{env,cwd,windowsHide:true,stdio:['ignore','pipe','ignore']})
  shutdown=new Promise(ok=>{child.once('close',ok);child.once('error',ok)})
  let stdout=''
  child.stdout.setEncoding('utf8').on('data',x=>{stdout=(stdout+x).slice(-32000)})
  const url=await until(()=>stdout.match(/dsh web: (https?:\/\/\S+)/)?.[1])
  const origin='http://127.0.0.1:'+port
  assert.equal(new URL(url).origin,origin)
  if(first)verifyStage('host-loopback-ready')
  const args=process.platform==='linux'?['--no-sandbox','--disable-dev-shm-usage']:[]
  browser=await chromium.launch({executablePath:process.env.WHALE_CHROMIUM,headless:true,args,env})
  if(first)verifyStage('browser-launched')
  page=await browser.newPage({viewport:{width:1200,height:920},locale:'en-US',serviceWorkers:'block'})
  await page.context().route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort())
  const navigation=await page.goto(url,{waitUntil:'domcontentloaded'})
  assert.ok(navigation?.ok(),'fixture Web must return a successful document response')
  assert.equal(new URL(page.url()).origin,origin)
  if(first)verifyStage('page-loaded')
  const continueButton=page.locator('button:not([disabled])').filter({hasText:/^Continue$/}).first()
  await continueButton.waitFor({state:'visible',timeout:5000}).catch(()=>undefined)
  for(let i=0;i<4 && await continueButton.isVisible();i++){
   await continueButton.click({timeout:1200}).catch(err=>{if(!/Timeout/.test(err.message))throw err})
   await sleep(350)
  }
  const workspace=page.getByRole('button',{name:'Choose workspace',exact:true}).first()
  {
   const expected='Default workspace'
   await workspace.waitFor({state:'visible',timeout:8000})
   const defaultLabel=workspace.getByText(expected,{exact:true}).first()
   const label=async()=> await defaultLabel.isVisible() ? expected :
     (await workspace.innerText({timeout:1000}).catch(()=>'')).trim()
   const initial=diaryFixtureWorkspaceAction({label:await label(),expected,allowCreate:first})
   assert.notEqual(initial,'unverified','unexpected current fixture workspace')
   if(initial!=='keep'){
    await workspace.click()
    const saved=page.getByRole('menuitem',{name:expected,exact:true}).first()
    const add=page.getByRole('menuitem',{name:'Add workspace…',exact:true}).first()
    const dialog=page.getByRole('dialog',{name:'Select Workspace Directory'}).first()
    const operation=await until(async()=>{
     const step=diaryFixtureWorkspaceAction({label:await label(),expected,opened:true,
      hasSaved:await saved.isVisible(),hasDialog:await dialog.isVisible(),
      hasAdd:await add.isVisible(),allowCreate:first})
     assert.notEqual(step,'unverified','unexpected fixture workspace while selecting')
     return step==='wait'?false:step
    })
    if(operation==='choose-saved')await saved.click({timeout:6000})
    else if(operation==='open-add'||operation==='adopt-owned'){
     if(operation==='open-add')await add.click({timeout:5000})
     await dialog.waitFor({timeout:8000})
     await dialog.getByRole('button',{name:'Edit path',exact:true}).click({timeout:5000})
     const pathField=dialog.getByRole('textbox',{name:'Edit path',exact:true})
     await pathField.fill(cwd)
     await pathField.press('Enter')
     await dialog.getByRole('button',{name:'Open',exact:true}).click({timeout:6000})
    }
   }
   await defaultLabel.waitFor({state:'visible',timeout:15000})
  }
  await page.locator('[data-composer-input][contenteditable="true"]').first().waitFor({timeout:15000})
  if(first)verifyStage('workspace-flow-done')
 }
 await startHost(true)
 const status=()=>page.evaluate(async()=>{
   const r=await fetch('/dsh-whale-memory/status')
   return r.ok?(await r.json().catch(()=>null)):null
 })
 await until(async()=>Boolean((await status())?.context))
 verifyStage('chromium-ready')
 const editor=page.locator('[contenteditable=true],textarea').filter({visible:true}).last()
 await editor.fill('WEB_RECALL_SETUP',{timeout:8000})
 await editor.press('Enter')
 await page.getByText('DSH_MOCK_OK',{exact:true}).first().waitFor({timeout:16000})
 const locator=(setup='WEB_RECALL_SETUP')=> {
   const sr=join(dshHome,'sessions')
   if(!existsSync(sr))return
   const files=readdirSync(sr,{recursive:true,withFileTypes:true}).filter(x=>x.isFile()&&x.name==='session.v4.jsonl.zstd')
   for(const f of files){
      const rows=zstdDecompressSync(readFileSync(join(f.parentPath,f.name)),{maxOutputLength:4_000_000})
        .toString().trim().split('\n').map(JSON.parse)
      if(rows.some(e=>e.type==='user/message'&&e.data?.source?.kind==='user'&&e.data?.content?.some(x=>x.text===setup)))
        return {sid:rows[0].id,events:rows}
   }
 }
 const normalFixturePath=value=>process.platform==='win32' ? resolve(value).toLowerCase() : resolve(value)
 const assertFixtureWorkspace=({events})=>{
  const reported=events[0]?.cwd
  assert.ok(typeof reported==='string'&&reported.length>0,'fixture session header supplies its workspace')
  assert.ok(normalFixturePath(reported)===normalFixturePath(cwd),'session must use the isolated fixture workspace')
 }
 const initial=await until(locator)
 assertFixtureWorkspace(initial)
 const {sid}=initial
 verifyStage('diary-entered')

 const day=new Date().toISOString().slice(0,10)
 const statusReady=async n=>until(async()=>{
  const w=await status()
  return w?.context?.approvedContextSessions===n
 })
 const counts=()=>locator()?.events??[]
 const say=async text=>{
  const before=counts().filter(e=>e.type==='turn/end').length
  const start=seen.length
  await editor.fill(text);await editor.press('Enter')
  await until(()=>counts().filter(e=>e.type==='turn/end').length>before)
  const hit=seen.slice(start).find(w=>w.messages?.some(m=>m.role==='user'&&m.content?.some(b=>b.text===text)))
  assert.ok(hit,'expected a provider request for the selected turn')
  return hit
 }
 const diaryCall=()=>page.evaluate(async day=>{
  const r=await fetch('/dsh-whale-memory/diary',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({day})})
  return r.ok ? r.json() : {http:r.status}
 },day)
 patch({privateContextSessionIds:[sid]})
 await statusReady(1)
 await say('DIARY_AUTHORIZED_SOURCE')
 const result=await diaryCall()
 assert.equal(result.written,true,JSON.stringify(result))
 assert.equal(result.text,marker)
 const generation=seen.find(w=>JSON.stringify(w.messages).includes('这一天你记下的对话'))
 assert.ok(generation)
 assert.match(JSON.stringify(generation),/DIARY_AUTHORIZED_SOURCE/)
 assert.doesNotMatch(JSON.stringify(generation),/WEB_RECALL_SETUP/)
 const readDiary=()=>page.evaluate(async()=>{
   const res=await fetch('/dsh-whale-memory/diary')
   return res.ok ? await res.json() : {http:res.status}
 })
 const visible=await readDiary()
 assert.ok(visible.items?.some(item=>item.text===marker),'owner positive control: a real diary was written and can be viewed')
 // #76: exercise an actually attempted but blank force-write before changing authorization.
 const beforeBlank=seen.length
 blankNextDiary=true
 assert.deepEqual(await diaryCall(),{written:false,day,reason:'model-empty-or-unavailable'})
 assert.equal(blankNextDiary,false,'the mock provider must have consumed the blank reply')
 assert.equal(seen.length,beforeBlank+1,'exactly one provider request for the attempted write')
 assert.deepEqual(await readDiary(),visible,'a blank reply must leave the owner history unchanged')
 console.log('WEB_DIARY_BLANK_NO_OVERWRITE_OK: one blank reply did not change the owner history')
 const approved=await say('ORDINARY_APPROVED_WEB_ROUND')
 assert.ok(!JSON.stringify(approved).includes(marker),'approved chat must not project diary text')
 patch({privateContextSessionIds:[]})
 await statusReady(0)
 const revoked=await say('ORDINARY_REVOKED_WEB_ROUND')
 assert.ok(!JSON.stringify(revoked).includes(marker),'the same session must not replay any diary projection')
 const noGenerationAfterRevocation=seen.length
 const afterRevocation=await readDiary()
 const persistedDay=afterRevocation.items?.find(item=>item.day===day)
 assert.ok(persistedDay,'the owner must still see the written day immediately after session revocation')
 assert.equal(persistedDay.text,marker)
 assert.equal(persistedDay.source,'scoped')
 const blocked=await diaryCall()
 assert.equal(blocked.written,false)
 assert.equal(blocked.reason,'not-authorized')
 assert.equal(seen.length,noGenerationAfterRevocation,'owner history and denied generation must not call the model')
 const afterBlocked=await readDiary()
 assert.deepEqual(afterBlocked.items?.find(item=>item.day===day),persistedDay,
   'the denied supplement must not change the owner history')
 console.log('WEB_DIARY_IMMEDIATE_REVOCATION_OK: owner GET remains available; POST denied without a model request or diary change')
 patch({privateContextSessionIds:[sid]})
 await statusReady(1)
 assert.ok(!JSON.stringify(await say('ORDINARY_REAPPROVED_WEB_ROUND')).includes(marker))
 const started=Promise.withResolvers()
 const finish=Promise.withResolvers()
 releaseDiary=finish.resolve
 pendingDiary={started:started.resolve,finish:finish.promise}
 const waiting=diaryCall()
 await Promise.race([started.promise, waiting.then(result=>{throw new Error('expected a pending diary model request: '+JSON.stringify(result))})])
 patch({privateContextSessionIds:[]})
 await statusReady(0)
 patch({privateContextSessionIds:[sid]})
 await statusReady(1)
 releaseDiary()
 assert.deepEqual(await waiting,{written:false,day,reason:'not-authorized'})
 assert.deepEqual((await readDiary()).items?.find(item=>item.day===day),persistedDay,
   'restoring the original grant must not let the old output replace history')
 const fresh=await diaryCall()
 assert.equal(fresh.written,true)
 assert.equal(fresh.text,marker)
 console.log('WEB_DIARY_GENERATION_OK: restored grant leaves the cancelled result unwritten and accepts a new request')
 patch({space:'work',privateContextSessionIds:[sid]})
 await until(async()=>(await status())?.diaryStatus==='wrong-space')
 assert.equal((await readDiary()).http,403)
 assert.equal((await diaryCall()).http,403)
 assert.ok(!JSON.stringify(await say('ORDINARY_WORK_SPACE')).includes(marker))
 patch({space:'default',privateContextSessionIds:[sid]})
 await until(async()=>(await status())?.diaryStatus==='ready')
 await browser.close()
 await stopHost()
 await startHost()
 await statusReady(1)
 const history=await readDiary()
 assert.ok(history.items?.some(item=>item.day===day&&item.text===marker&&item.source==='scoped'))
 const second='SECOND_SESSION_AFTER_RESTART'
 const freshEditor=page.locator('[contenteditable=true],textarea').filter({visible:true}).last()
 await freshEditor.fill(second,{timeout:8000})
 await freshEditor.press('Enter')
 await until(()=>locator(second)?.events.some(e=>e.type==='turn/end'))
 const workSession=locator(second)
 assertFixtureWorkspace(workSession)
 assert.notEqual(workSession.sid,sid,'fresh browser must exercise a separate session')
 assert.ok(seen.some(w=>JSON.stringify(w.messages).includes(second)))
 assert.ok(!JSON.stringify(seen).includes(marker),'diary text must never enter provider requests')
 console.log('WEB_DIARY_REVOCATION_OK: owner history survives restart; work space denied; ordinary chats in both sessions free of diary text')

}catch(e){
 const safe=String(e?.message??e).replace(/token=[^&\s]+/g,'token=[redacted]')
 console.error(safe)
 process.exitCode=1
}finally{
 releaseDiary?.()
 await browser?.close()
 await stopHost()
 mock.closeAllConnections(); await new Promise(ok=>mock.close(ok))
 rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:100})
}
