/** Opt-in browser acceptance against a clean, temporary DSH RC.2 profile. */
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { createRequire } from 'node:module'
import { zstdDecompressSync } from 'node:zlib'

const args = process.argv.slice(2)
assert.ok(args.length === 0 || (args.length === 1 && args[0] === '--control'),
  'Run this isolated check with --control (default package only) or no flag (explicit opt-in)')
const controlOnly = args[0] === '--control'
assert.ok(process.env.WHALE_DSH_BIN && process.env.WHALE_CHROMIUM,
  'Point to the pinned RC.2 host and a local Chromium binary; the check never fetches them')
const { chromium } = createRequire(import.meta.url)('playwright')
const bin = resolve(process.env.WHALE_DSH_BIN)
const experiment = fileURLToPath(new URL('./', import.meta.url))
const repo = fileURLToPath(new URL('../../', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'whale-local-preview-web-'))
const home = join(root, 'home')
const cwd = join(home, 'Documents', 'deepseek-harness', 'default-workspace')
const dshHome = join(root, 'dsh')
mkdirSync(cwd, { recursive: true })
const experimentalId = 'dsh-whale-web-presend-preview-experiment'
const guard = /PREVIEWONLY(?:ALPHA|BETA|CANCEL)/u
const modelPayloads = []
const wireMatches = []
const mock = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url?.split('?')[0] !== '/v1/messages') {
    res.writeHead(404).end()
    return
  }
  let raw = ''
  for await (const chunk of req) { raw += chunk; if (raw.length > 2_000_000) { res.writeHead(413).end(); return } }
  const payload = JSON.parse(raw)
  modelPayloads.push(raw)
  const latest = payload.messages?.findLast(message => message.role === 'user')
  const content = JSON.stringify(latest?.content ?? [])
  const response = content.includes('SYNTHETIC_NATIVE_REPLY')
    ? '正常第一条\n‹分条›\n正常第二条' : 'TEST_ORDINARY_RESPONSE'
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const emit = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({type, ...data}) + '\n\n')
  emit('message_start',{message:{id:'msg_local_'+modelPayloads.length,type:'message',role:'assistant',model:'fixture',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:9,output_tokens:0}}})
  emit('content_block_start',{index:0,content_block:{type:'text',text:''}})
  emit('content_block_delta',{index:0,delta:{type:'text_delta',text:response}})
  emit('content_block_stop',{index:0})
  emit('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:8}})
  emit('message_stop',{})
  res.end()
})
const listen = app => new Promise((ok, fail) => { app.once('error', fail); app.listen(0, '127.0.0.1', ok) })
async function until(fn) {
  for (let i=0; i<100; i++) { const result=await fn(); if(result) return result; await sleep(170) }
  throw new Error('isolated Web startup/record timeout')
}
function sessions() {
  const path = join(dshHome, 'sessions')
  if (!existsSync(path)) return []
  return readdirSync(path,{recursive:true,withFileTypes:true})
    .filter(x=>x.isFile() && x.name==='session.v4.jsonl.zstd')
    .flatMap(x => {
      try { return [zstdDecompressSync(readFileSync(join(x.parentPath,x.name)),{maxOutputLength:4_000_000}).toString()] }
      catch (error) { if(error.code==='ENOENT') return []; throw error }
    })
}
function endCount() {
  return sessions().reduce((n,h)=>n+[...h.matchAll(/"type":"turn\/end"/gu)].length,0)
}

let child, shutdown, browser, page, stderr=''
try {
  await listen(mock)
  const relay = 'http://127.0.0.1:' + mock.address().port
  const env = { HOME:home, USERPROFILE:home, PATH:process.env.PATH, LANG:'C.UTF-8', TERM:'dumb', TZ:'UTC',
    DSH_HOME:dshHome, DSH_TELEMETRY_DISABLED:'1', DSH_TELEMETRY_MODE:'DISABLED', NO_PROXY:'127.0.0.1,localhost',
    DEEPSEEK_BASE_URL:relay+'/v1', DEEPSEEK_API_KEY:'fixture-not-a-secret', EMBED_URL:relay }
  const run = args => promisify(execFile)(process.execPath,args,{env,cwd,timeout:35000,maxBuffer:2_000_000})
  assert.equal((await run([bin,'--version'])).stdout.trim(),'0.3.0-rc.2')
  const profile=join(dshHome,'profiles','web')
  await run([bin,'--profile','web','--dump-config'])
  await run([join(repo,'scripts','install-local.mjs'),'--profile',profile])
  const pkg=join(profile,'package.json')
  const body=JSON.parse(readFileSync(pkg,'utf8'))
  assert.equal(body.dependencies?.[experimentalId], undefined)
  assert.ok(!body.dsh.profile.bundles.includes(experimentalId))
  if (!controlOnly) {
    body.dependencies??={}
    body.dependencies[experimentalId]='link:'+experiment
    body.dsh.profile.bundles.push(experimentalId)
    writeFileSync(pkg, JSON.stringify(body,null,2)+'\n')
    symlinkSync(experiment,join(profile,'node_modules',experimentalId),'junction')
  }
  writeFileSync(join(profile,'cordis.patch.yml'),
    '- id: session-log-deepseek\n  config: {enabled: false}\n- id: dsh-whale-memory\n  config: '+JSON.stringify({
      memoryCardEnabled:false, moodEnabled:false, moodChatLine:false, privateContextSessionIds:[],
      compactionHandoverEnabled:false, archive:{enabled:false,notify:false}, night:{enabled:false}, diary:{enabled:false}, backup:{enabled:false},
    })+'\n')

  const probe=createServer();await listen(probe)
  const port=probe.address().port;await new Promise(ok=>probe.close(ok))
  child=spawn(process.execPath,[bin,'--profile','web','--host','127.0.0.1','--port',String(port),'--no-open'],{env,cwd,stdio:['ignore','pipe','pipe']})
  shutdown=new Promise(ok=>{child.once('close',ok);child.once('error',ok)})
  let stdout=''
  child.stdout.setEncoding('utf8').on('data',x=>{stdout=(stdout+x).slice(-30000)})
  child.stderr.setEncoding('utf8').on('data',x=>{stderr=(stderr+x).slice(-5000)})
  const url=await until(()=>stdout.match(/dsh web: (https?:\/\/\S+)/)?.[1])
  const origin='http://127.0.0.1:'+port
  assert.equal(new URL(url).origin,origin)
  browser=await chromium.launch({executablePath:process.env.WHALE_CHROMIUM,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']})
  page=await browser.newPage({viewport:{width:1200,height:920}})
  await page.route('**/*',route=>{
    const request = route.request()
    if (guard.test(request.url()) || guard.test(request.postData() ?? '')) wireMatches.push('request')
    return new URL(request.url()).origin === origin ? route.continue() : route.abort()
  })
  page.on('websocket',socket=>socket.on('framesent',({payload})=>{if(guard.test(String(payload))) wireMatches.push('websocket')}))
  await page.goto(url,{waitUntil:'domcontentloaded'})
  const cont=page.locator('button:not([disabled])').filter({hasText:/^Continue$/}).first()
  await cont.waitFor({state:'visible',timeout:5000}).catch(()=>undefined)
  for(let i=0;i<4 && await cont.isVisible();i++){
    await cont.click({timeout:1200}).catch(error=>{if(!/Timeout/.test(error.message)) throw error})
    await sleep(350)
  }
  const workspace=page.getByRole('button',{name:'Choose workspace',exact:true}).first()
  if (await workspace.isVisible()) {
    await workspace.click()
    await page.getByRole('button',{name:'Home',exact:true}).click({timeout:5000})
    await page.getByRole('button',{name:'Open',exact:true}).click({timeout:6000})
  }
  const button=page.getByRole('button',{name:'分条预览',exact:true})
  const panel=page.getByRole('region',{name:'发送前分条预览',exact:true})
  const field=panel.getByRole('textbox',{name:'分条预览草稿',exact:true})
  const entries=panel.getByRole('list',{name:'未发送条目',exact:true}).getByRole('listitem')
  const editor=()=>page.locator('[contenteditable=true],textarea:not([aria-label="分条预览草稿"])').filter({visible:true}).last()
  async function sendNative(text) {
    const before=endCount()
    await editor().fill(text)
    await editor().press('Enter')
    await until(()=>endCount()>before)
  }
  async function nativeSplit() {
    await sendNative('SYNTHETIC_NATIVE_REPLY')
    const shaped=page.locator('[data-whale-final-body-count="2"]')
    await shaped.waitFor({state:'visible',timeout:12000})
    assert.deepEqual(await shaped.locator('[data-whale-final-body-part]').allTextContents(),['正常第一条','正常第二条'])
  }
  async function noBrowserPersistence() {
    // Observe only a boolean in the synthetic browser. Browser storage values stay in the page.
    const hit = await page.evaluate(source => {
      const pattern = new RegExp(source, 'u')
      return pattern.test(JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage), document.cookie]))
    }, guard.source)
    assert.equal(hit, false, 'Preview data entered browser storage')
  }
  async function preview(marker) {
    await button.click()
    await field.fill(marker+' <b>纯文本</b>\n‹分条›\n仅留在本面板')
    await panel.getByRole('button',{name:'查看预览',exact:true}).click()
    assert.deepEqual(await entries.allTextContents(),[marker+' <b>纯文本</b>','仅留在本面板'])
    assert.equal(await entries.locator('b').count(),0)
    await noBrowserPersistence()
  }
  async function emptyPanel() {
    await button.waitFor({state:'visible',timeout:12000})
    assert.equal(await panel.count(),0)
    await button.click()
    assert.equal(await field.inputValue(),'')
    assert.equal(await entries.count(),0)
    await panel.getByRole('button',{name:'取消预览',exact:true}).click()
  }

  if (controlOnly) {
    await nativeSplit()
    assert.equal(await button.count(),0)
    assert.equal(await panel.count(),0)
    console.log('WEB_PRESEND_PREVIEW_CONTROL_OK: default install has no preview dock and still renders a normal split reply')
  } else {
    await sendNative('SYNTHETIC_SESSION_ALPHA')
    await page.getByText('TEST_ORDINARY_RESPONSE',{exact:true}).first().waitFor({timeout:12000})
    const afterAlpha=endCount()
    const afterAlphaCalls=modelPayloads.length
    const nativeDraft='SYNTHETIC_UNSENT_NATIVE_DRAFT'
    await editor().fill(nativeDraft)
    await preview('PREVIEWONLYCANCEL')
    await field.press('Control+Enter')
    await field.press('Meta+Enter')
    await field.press('Enter')
    await sleep(250)
    await panel.getByRole('button',{name:'取消预览',exact:true}).click()
    await emptyPanel()
    assert.equal(endCount(),afterAlpha)
    assert.equal(modelPayloads.length,afterAlphaCalls)
    assert.equal(await editor().evaluate(el=>el instanceof HTMLTextAreaElement ? el.value : el.textContent),nativeDraft)
    assert.ok(modelPayloads.every(x=>!x.includes(nativeDraft)))
    await editor().fill('')
    await preview('PREVIEWONLYALPHA')
    const newSession=page.getByRole('button',{name:/^New Session$/i}).first()
    await newSession.click({timeout:10000})
    await emptyPanel()
    assert.equal(await page.getByText(/PREVIEWONLYALPHA/).count(),0)
    assert.equal(modelPayloads.length,afterAlphaCalls)
    await nativeSplit()
    const afterNativeCalls=modelPayloads.length
    assert.ok(sessions().some(x=>x.includes('SYNTHETIC_SESSION_ALPHA')&&!x.includes('SYNTHETIC_NATIVE_REPLY')))
    assert.ok(sessions().some(x=>x.includes('SYNTHETIC_NATIVE_REPLY')&&!x.includes('SYNTHETIC_SESSION_ALPHA')))
    await preview('PREVIEWONLYBETA')
    await page.reload({waitUntil:'domcontentloaded'})
    await emptyPanel()
    assert.equal(await page.getByText(/PREVIEWONLYBETA/).count(),0)
    await noBrowserPersistence()
    assert.equal(modelPayloads.length,afterNativeCalls)
    assert.ok(modelPayloads.length>=2 && modelPayloads.every(x=>!guard.test(x)))
    assert.ok(sessions().length>=2 && sessions().every(x=>!guard.test(x)))
    assert.deepEqual(wireMatches,[])
    console.log('WEB_PRESEND_PREVIEW_OK: cancel and Enter are local; two real sessions do not share preview; refresh clears; no preview in wire, model, history, or browser storage; normal split response unchanged')
  }
} catch (error) {
  const scrub = text=>text.replace(/(?:token|key)=[^&\s]+/gi,'[redacted]').slice(0,5000)
  console.error(scrub(String(error?.stack ?? error)))
  if (stderr) console.error(scrub(stderr))
  if (page) console.error('Available buttons:', (await page.getByRole('button').evaluateAll(xs=>xs.map(x=>x.getAttribute('aria-label')??x.textContent?.trim()).filter(Boolean).slice(0,25)).catch(()=>[])).join(' / '))
  process.exitCode=1
} finally {
  await browser?.close().catch(()=>{})
  if (child && child.exitCode===null) { child.kill('SIGTERM'); await Promise.race([shutdown,sleep(3000)]) }
  await new Promise(ok=>mock.close(ok))
  rmSync(root,{recursive:true,force:true})
}
