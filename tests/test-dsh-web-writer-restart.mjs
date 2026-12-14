/** Official RC.1/RC.2 Web host; all paths and messages are disposable. */
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { openMemory } from '../lib/core/schema.mjs'

assert.ok(process.env.WHALE_DSH_BIN)
const bin=resolve(process.env.WHALE_DSH_BIN)
const repo=fileURLToPath(new URL('../',import.meta.url))
const {chromium}=createRequire(import.meta.url)('playwright')
const root=mkdtempSync(join(tmpdir(),'whale DSH web %# '))
const home=join(root,'home'), dshHome=join(root,'dsh')
const cwd=join(home,'Documents','deepseek-harness','default-workspace')
const registry=join(root,'只用于测试的登记'), memoryDir=join(root,'临时记忆 #%')
const dbPath=join(memoryDir,'memory.db')
const prompt='SYNTHETIC_WEB_SHUTDOWN_TURN', answer='WEB_SHUTDOWN_OK'
const otherPrompt='SYNTHETIC_OTHER_PROFILE_NO_WRITE'
let releaseEmbedding, embeddingPending=false, modelRequests=0
const suspendedEmbedding=new Promise(ok=>{releaseEmbedding=ok})
const mock=createServer(async(req,res)=>{
 try{
  if(req.url==='/health')return res.writeHead(200).end()
  if(req.method!=='POST')return res.writeHead(405).end()
  let raw=''
  for await(const chunk of req){raw+=chunk;if(raw.length>2e6)return res.writeHead(413).end()}
  const body=JSON.parse(raw)
  if(req.url==='/embed'){
   if(body.texts?.includes(prompt)){embeddingPending=true;await suspendedEmbedding}
   if(!res.destroyed)res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({vectors:body.texts.map(()=>[1,0])}))
   return
  }
  if(req.url?.split('?')[0]!=='/v1/messages')return res.writeHead(404).end()
  modelRequests++
  res.writeHead(200,{'content-type':'text/event-stream'})
  const emit=(type,fields={})=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n')
  emit('message_start',{message:{id:'msg_stop_'+modelRequests,type:'message',role:'assistant',model:body.model,content:[],
    stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:0}}})
  emit('content_block_start',{index:0,content_block:{type:'text',text:''}})
  emit('content_block_delta',{index:0,delta:{type:'text_delta',text:answer}})
  emit('content_block_stop',{index:0})
  emit('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:1}})
  emit('message_stop')
  res.end()
 }catch{if(!res.headersSent)res.writeHead(500);res.end()}
})
const listen=s=>new Promise((ok,fail)=>{s.once('error',fail);s.listen(0,'127.0.0.1',ok)})
const until=async(fn)=>{for(let i=0;i<100;i++){const r=await fn();if(r)return r;await sleep(150)}throw Error('isolated readiness timeout')}
const active=new Set()
let browser
async function stop(host, expectGraceful=true) {
 await host.page?.context().close()
 host.child.kill('SIGTERM')
 const kill=setTimeout(()=>host.child.kill('SIGKILL'),5000)
 try {
  const [code,signal]=await host.closed
  if(expectGraceful){
   assert.equal(signal,null)
   assert.equal(code,0)
   assert.doesNotMatch(host.stderr(),/WHALE_.*FAILED|database is not open/)
  }
 } finally {clearTimeout(kill);active.delete(host)}
}
try{
 mkdirSync(cwd,{recursive:true});mkdirSync(registry)
 openMemory({memoryDir,dbPath,config:{},space:()=> 'default'}).close()
 await listen(mock)
 const loop='http://127.0.0.1:'+mock.address().port
 const env={HOME:home,PATH:process.env.PATH,LANG:'C.UTF-8',TERM:'dumb',TZ:'UTC',DSH_HOME:dshHome,
  DSH_TELEMETRY_DISABLED:'1',DSH_TELEMETRY_MODE:'DISABLED',NO_PROXY:'127.0.0.1,localhost',
  DEEPSEEK_BASE_URL:loop+'/v1',DEEPSEEK_API_KEY:'isolated-placeholder',EMBED_URL:loop,
  WHALE_MEMORY_WRITER_LEASE_DIR:realpathSync.native(registry)}
 const run=args=>promisify(execFile)(process.execPath,args,{env,cwd,timeout:45000,maxBuffer:2e6})
 const version=(await run([bin,'--version'])).stdout.trim()
 assert.match(version,/^0\.3\.0-rc\.[12]$/, 'Unsupported host for writer restart verification')
 if(process.env.WHALE_EXPECTED_DSH_VERSION){
  assert.equal(version,process.env.WHALE_EXPECTED_DSH_VERSION,'wrong DSH binary for this lane')
 }
 for(const name of ['web','contender']){
  await run([bin,'--profile',name,...(name==='web'?[]:['--from-default-profile','headless']),'--dump-config'])
  const path=join(dshHome,'profiles',name)
  await run([join(repo,'scripts','install-local.mjs'),'--profile',path])
  writeFileSync(join(path,'cordis.patch.yml'),[
   '- id: session-log-deepseek','  config: {enabled: false}','- id: dsh-whale-memory',
   '  config: '+JSON.stringify({memoryPath:memoryDir,memoryCardEnabled:false,moodEnabled:false,
    backup:{enabled:false},night:{enabled:false},diary:{enabled:false},archive:{enabled:false,notify:false}}),''
  ].join('\n'))
 }
 browser=await chromium.launch({executablePath:process.env.WHALE_CHROMIUM,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']})
 const start=async(needsEditor=true)=>{
  const probe=createServer();await listen(probe);const port=probe.address().port;await new Promise(ok=>probe.close(ok))
  const origin='http://127.0.0.1:'+port
  const child=spawn(process.execPath,[bin,'--profile','web','--host','127.0.0.1','--port',String(port),'--no-open'],{env,cwd,stdio:['ignore','pipe','pipe']})
  let stdout='',err=''
  child.stdout.setEncoding('utf8').on('data',s=>{stdout=(stdout+s).slice(-32000)})
  child.stderr.setEncoding('utf8').on('data',s=>{err=(err+s).slice(-4000)})
  const host={child,closed:new Promise(ok=>child.once('close',(...a)=>ok(a))),stderr:()=>err}
  active.add(host)
  const url=await until(()=>{assert.equal(child.exitCode,null,'isolated Web startup failed');return stdout.match(/dsh web: (https?:\/\/\S+)/)?.[1]})
  assert.equal(new URL(url).origin,origin)
  const page=await browser.newPage({viewport:{width:1200,height:880}})
  host.page=page
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort())
  await page.goto(url,{waitUntil:'domcontentloaded'})
  const button=page.locator('button:not([disabled])').filter({hasText:/^Continue$/}).first()
  await button.waitFor({state:'visible',timeout:2500}).catch(()=>{})
  for(let i=0;i<4&&await button.isVisible();i++){await button.click({timeout:1200}).catch(()=>{});await sleep(250)}
  const workspace=page.getByRole('button',{name:'Choose workspace',exact:true}).first()
  if(needsEditor && await workspace.isVisible()){
   await workspace.click()
   await page.getByRole('button',{name:'Home',exact:true}).click({timeout:5000})
   await page.getByRole('button',{name:'Open',exact:true}).click({timeout:6000})
  }
  await until(()=>page.evaluate(async()=>{
   const r=await fetch('/dsh-whale-memory/status');return r.ok&&Boolean((await r.json()).context)
  }))
  return host
 }
 const first=await start()
 assert.equal(readdirSync(registry).length,1)
 const contested=await run([bin,'--profile','contender','--json','--permission-mode','read-only','--approval-policy','never',otherPrompt])
  .catch(e=>{if(e.killed||e.signal)throw e;return {stdout:e.stdout,stderr:e.stderr}})
 assert.match(contested.stderr+'\n'+contested.stdout,/WHALE_WRITER_BUSY/)
 assert.equal(readdirSync(registry).length,1)
 const editor=first.page.locator('[contenteditable=true],textarea').filter({visible:true}).last()
 await editor.fill(prompt,{timeout:8000});await editor.press('Enter')
 await first.page.getByText(answer,{exact:true}).first().waitFor({timeout:16000})
 await until(()=>embeddingPending)
 await stop(first)
 assert.deepEqual(readdirSync(registry),[])
 releaseEmbedding()
 const reloaded=await start(false)
 assert.equal(readdirSync(registry).length,1)
 const db=new DatabaseSync(dbPath,{readOnly:true})
 try{
  const rows=db.prepare('SELECT a,length(vec) bytes FROM entries WHERE u=?').all(prompt)
  assert.equal(rows.length,1)
  assert.equal(rows[0].a,answer)
  assert.equal(rows[0].bytes,null,'assert the turn drained while its vector was still pending')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM entries WHERE u=?').get(otherPrompt).n,0)
 }finally{db.close()}
 await stop(reloaded)
 assert.deepEqual(readdirSync(registry),[])
 console.log('WEB_WRITER_RESTART_OK version='+version+': second profile refused, completed turn stored once with embedding pending, lease released and same profile restarted')
}finally{
 releaseEmbedding()
 for(const host of active){try{await stop(host,false)}catch{}}
 await browser?.close()
 mock.closeAllConnections();await new Promise(ok=>mock.close(ok))
 rmSync(root,{recursive:true,force:true})
}
