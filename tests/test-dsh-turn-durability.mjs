/** Exact DSH host, no production state: a local embedding responds after the final model reply. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

assert.ok(process.env.WHALE_DSH_BIN, 'Set WHALE_DSH_BIN to the pinned host')
const bin = resolve(process.env.WHALE_DSH_BIN)
const repo = fileURLToPath(new URL('../', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'whale-headless-durability-'))
const home = join(root, 'home'), dshHome = join(root, 'dsh')
const profile = 'durability-probe', profileDir = join(dshHome, 'profiles', profile)
const prompt = 'SYNTHETIC_DURABILITY_PROBE'
const failCleanup = process.argv.includes('--simulate-lease-cleanup-failure')
const coordinated = failCleanup || process.argv.includes('--coordinated')
let embedRequests = 0
const server = createServer(async (req, res) => {
  try {
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    let raw = ''
    for await (const chunk of req) {
      raw += chunk
      if (raw.length > 2_000_000) { res.writeHead(413).end(); return }
    }
    const body = JSON.parse(raw)
    if (req.url === '/embed') {
      if (body.texts?.includes(prompt)) embedRequests++
      res.writeHead(200, { 'content-type':'application/json' }).flushHeaders()
      await new Promise(done => setTimeout(done, 1400))
      if (!res.destroyed) res.end(JSON.stringify({ vectors:body.texts.map(() => [1,0]) }))
      return
    }
    if (req.url !== '/v1/messages') { res.writeHead(404).end(); return }
    res.writeHead(200, { 'content-type':'text/event-stream' })
    const emit = (type, fields) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
    emit('message_start', { message:{ id:'turn_durability', type:'message', role:'assistant', model:body.model, content:[], stop_reason:null, stop_sequence:null,
      usage:{ input_tokens:1, output_tokens:0 } } })
    emit('content_block_start', { index:0, content_block:{ type:'text', text:'' } })
    emit('content_block_delta', { index:0, delta:{ type:'text_delta', text:'DURABILITY_OK' } })
    emit('content_block_stop', { index:0 })
    emit('message_delta', { delta:{ stop_reason:'end_turn', stop_sequence:null }, usage:{ output_tokens:1 } })
    emit('message_stop')
    res.end()
  } catch {
    if (!res.headersSent) res.writeHead(500)
    res.end()
  }
})
try {
  mkdirSync(join(home, 'Documents', 'deepseek-harness', 'default-workspace'), { recursive:true })
  await new Promise((done, fail) => { server.once('error',fail); server.listen(0,'127.0.0.1',done) })
  const url = 'http://127.0.0.1:' + server.address().port
  const env = { PATH:process.env.PATH, HOME:home, DSH_HOME:dshHome, TZ:'UTC', TERM:'dumb', LANG:'C.UTF-8',
    DEEPSEEK_BASE_URL:url+'/v1', DEEPSEEK_API_KEY:'synthetic-loopback-only',
    DSH_TELEMETRY_DISABLED:'1', DSH_TELEMETRY_MODE:'DISABLED', EMBED_URL:url, NO_PROXY:'localhost,127.0.0.1' }
  const run = (args) => promisify(execFile)(process.execPath, args, { cwd:root, env, timeout:40000 })
  const version = (await run([bin, '--version'])).stdout.trim()
  if (process.env.WHALE_EXPECTED_DSH_VERSION) {
    assert.equal(version, process.env.WHALE_EXPECTED_DSH_VERSION, 'wrong DSH binary for this lane')
  }
  await run([bin,'--profile',profile,'--from-default-profile','headless','--dump-config'])
  await run([join(repo,'scripts','install-local.mjs'),'--profile',profileDir])
  writeFileSync(join(profileDir,'cordis.patch.yml'), [
    '- id: session-log-deepseek','  config:','    enabled: false',
    '- id: dsh-whale-memory','  config:','    memoryCardEnabled: false','    moodEnabled: false',
    '    backup: { enabled: false }','    diary: { enabled: false }','    night: { enabled: false }','',
  ].join('\n'))
  const extra = []
  let registry
  if (coordinated) {
    const memoryDir = join(profileDir,'whale-memory')
    mkdirSync(memoryDir,{recursive:true})
    const seed = new DatabaseSync(join(memoryDir,'memory.db'))
    try { seed.exec('CREATE TABLE synthetic_seed (id INTEGER)') } finally { seed.close() }
    registry = join(root,'lease-fixture')
    mkdirSync(registry)
    env.WHALE_MEMORY_WRITER_LEASE_DIR = realpathSync.native(registry)
    if (failCleanup) {
      const inject = join(root,'fail-lease-cleanup.mjs')
      writeFileSync(inject,`import fs from 'node:fs';
        import {syncBuiltinESMExports} from 'node:module';
        const unlink=fs.unlinkSync;
        fs.unlinkSync=(path,...args)=>{
          if(String(path).endsWith('.lease')) throw Object.assign(new Error('synthetic unlink failure'),{code:'EPERM'});
          return unlink(path,...args);
        };
        syncBuiltinESMExports();`)
      extra.push('--import',pathToFileURL(inject).href)
    }
  }
  const { stdout, stderr } = await run([...extra,bin,'--profile',profile,'--json','--permission-mode','read-only','--approval-policy','never',prompt])
  const events = stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
  assert.equal(events.findLast(e => e.type === 'final')?.text,'DURABILITY_OK')
  assert.ok(embedRequests >= 1,'the synthetic slow embedding must be requested')
  assert.doesNotMatch(stderr,/对话落库失败|database is not open/u)
  if (coordinated) {
    assert.equal(readdirSync(registry).filter(name=>name.endsWith('.lease')).length, failCleanup ? 1 : 0)
    if (failCleanup) assert.match(stderr+'\n'+stdout,/WHALE_WRITER_LEASE_CLEANUP_FAILED/)
    else assert.doesNotMatch(stderr+'\n'+stdout,/WHALE_WRITER_.*FAILED/)
  }
  const db = new DatabaseSync(join(profileDir,'whale-memory','memory.db'),{ readOnly:true })
  try {
    const rows = db.prepare('SELECT id,a,length(vec) AS vecBytes FROM entries WHERE u=?').all(prompt)
    assert.equal(rows.length,1,'the completed turn must survive host disposal exactly once')
    assert.equal(rows[0].a,'DURABILITY_OK')
    assert.equal(db.prepare('SELECT count(*) AS n FROM entry_evidence WHERE entry_id=?').get(rows[0].id).n,2)
    console.log(`TURN_DURABILITY_OK: retained once at graceful DSH ${version} exit; vector present = `+(rows[0].vecBytes !== null)
      +'; coordinated='+coordinated+'; cleanupFailureReported='+failCleanup)
  } finally { db.close() }
} finally {
  server.closeAllConnections()
  await new Promise(done => server.close(done))
  rmSync(root,{ recursive:true, force:true })
}
