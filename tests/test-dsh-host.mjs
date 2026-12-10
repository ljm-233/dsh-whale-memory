/** Real DSH headless process, loopback-only mock, disposable profiles and SQLite. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { openMemory } from '../lib/core/schema.mjs'

const dsh = process.env.WHALE_DSH_BIN
assert.ok(dsh, 'Set WHALE_DSH_BIN to @deepseek-ai/dsh/lib/bin.js')
const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const root = mkdtempSync(join(tmpdir(), 'whale-dsh-ci-'))
const home = join(root, 'home')
const dshHome = join(root, 'harness')
const cwd = join(root, 'work')
const requestLog = []
const required = ['DOC_HANDOVER_CI', 'DOC_VOICE_CI', 'DOC_INDEX_CI', 'example.cpp']
const toolInput = {
  description: 'Read synthetic files and verify nested repository',
  command: 'cat db/HANDOVER.md notes/VOICE.md INDEX.md; git -C body/native3 rev-parse --show-toplevel; git -C body/native3 ls-files --error-unmatch -- example.cpp',
}
const hasBash = (body) => body.tools?.some((t) => t.name === 'bash')
const server = createServer(async (req, res) => {
  try {
    if (req.method !== 'POST' || req.url?.split('?')[0] !== '/v1/messages') {
      res.writeHead(404).end()
      return
    }
    let raw = ''
    for await (const chunk of req) {
      raw += chunk
      if (raw.length > 2_000_000) { res.writeHead(413).end(); return }
    }
    const body = JSON.parse(raw)
    requestLog.push(body)
    const last = body.messages?.at(-1)?.content ?? []
    const project = hasBash(body) && JSON.stringify(body.messages ?? []).includes('PROJECT_CHECK_CI')
    const toolDone = Array.isArray(last) && last.some((x) => x.type === 'tool_result')
    const tool = project && !toolDone
    const done = toolDone && required.every((x) => JSON.stringify(last).includes(x))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const emit = (type, fields = {}) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
    emit('message_start', { message: {
      id: 'msg_ci', type: 'message', role: 'assistant', model: body.model, content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 },
    } })
    emit('content_block_start', { index: 0, content_block: tool
      ? { type: 'tool_use', id: 'toolu_ci', name: 'bash', input: {} } : { type: 'text', text: '' } })
    emit('content_block_delta', { index: 0, delta: tool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(toolInput) }
      : { type: 'text_delta', text: project ? (done ? 'PROJECT_OK' : 'PROJECT_MISSING') : 'FRESH_OK' } })
    emit('content_block_stop', { index: 0 })
    emit('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } })
    emit('message_stop')
    res.end()
  } catch {
    if (!res.headersSent) res.writeHead(500)
    res.end()
  }
})

function run(command, args, env) {
  return new Promise((ok, fail) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore','pipe','pipe'] })
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c })
    child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c })
    const timer = setTimeout(() => child.kill('SIGKILL'), 50_000)
    child.once('error', (e) => { clearTimeout(timer); fail(e) })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) ok(stdout)
      else fail(new Error(command + ' exited ' + (code ?? signal) + '\n' + stdout.slice(-2000) + '\n' + stderr.slice(-2500)))
    })
  })
}

try {
  for (const p of [join(home,'.dsh','im','memory'), join(cwd,'db'), join(cwd,'notes'), join(cwd,'body','native3')]) {
    mkdirSync(p, { recursive: true })
  }
  writeFileSync(join(home,'.dsh','im','memory','PREFERENCE.md'), 'LEGACY_PROFILE_MUST_NOT_APPEAR')
  writeFileSync(join(cwd,'db','HANDOVER.md'), required[0])
  writeFileSync(join(cwd,'notes','VOICE.md'), required[1])
  writeFileSync(join(cwd,'INDEX.md'), required[2])
  writeFileSync(join(cwd,'body','native3','example.cpp'), '// synthetic only\n')
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(0,'127.0.0.1',ok) })
  const url = 'http://127.0.0.1:' + server.address().port + '/v1'
  // Do not forward CI credentials, proxy settings, existing profiles or tokens.
  const env = {
    HOME: home, PATH: process.env.PATH, LANG: 'C.UTF-8', TERM: 'dumb', TZ: 'UTC', DSH_HOME: dshHome,
    DSH_TELEMETRY_DISABLED: '1', DSH_TELEMETRY_MODE: 'DISABLED',
    NO_PROXY: 'localhost,127.0.0.1', DEEPSEEK_BASE_URL: url, DEEPSEEK_API_KEY: 'local-fixture-not-a-secret',
    EMBED_URL: url,
  }
  const node = process.execPath
  await run('git',['init','-q',cwd],env)
  await run('git',['init','-q',join(cwd,'body','native3')],env)
  await run('git',['-C',join(cwd,'body','native3'),'add','--','example.cpp'],env)
  const invoke = (args) => run(node,[resolve(dsh),...args],env)
  for (const [name,card,project] of [['test-off',false,true],['test-on',true,true],['test-friend',true,false]]) {
    await invoke(['--profile',name,'--from-default-profile','headless','--dump-config'])
    const profile=join(dshHome,'profiles',name)
    await run(node,[join(repo,'scripts','install-local.mjs'),'--profile',profile],env)
    writeFileSync(join(profile,'cordis.patch.yml'), [
      '- id: session-log-deepseek', '  config:', '    enabled: false',
      '- id: dsh-whale-memory', '  config:', '    memoryCardEnabled: ' + card,
      ...(project ? ['    workspaceRoot: ' + JSON.stringify(cwd), '    memoryCardAudience: profile'] : []),
      '    privateHandover: OWNER_HANDOVER_FIXTURE_NEVER_LEAK',
      '    moodEnabled: false', '    backup: { enabled: false }', '    diary: { enabled: false }',
      '    night: { enabled: false }', '    archive: { enabled: false, notify: false }', '',
    ].join('\n'))
    const memoryDir=join(profile,'whale-memory'), dbPath=join(memoryDir,'memory.db')
    if (project) {
      const db=openMemory({memoryDir,dbPath,config:{},space:()=> 'default'})
      writeFileSync(join(memoryDir,'PREFERENCE.md'), 'PRIVATE_PROFILE_FIXTURE_NEVER_INJECT')
      try {
        db.prepare('INSERT INTO diary(day,text,created_at) VALUES(?,?,?)').run('2026-01-01','SYNTHETIC_CARD_ONLY_'+name,1)
      } finally { db.close() }
    }
    const prompt=project ? 'PROJECT_CHECK_CI '+name : 'FRESH_PROFILE_CI'
    const requestStart=requestLog.length
    const output=await invoke(['--profile',name,'--json','--permission-mode','read-only','--approval-policy','never',prompt])
    const events=output.split('\n').filter((s)=>s.startsWith('{')).map((s)=>JSON.parse(s))
    assert.equal(events.findLast((e)=>e.type==='final')?.text,project ? 'PROJECT_OK' : 'FRESH_OK',name)
    if (project) {
      const event=events.find((e)=>e.type==='tool_result')
      assert.equal(event?.status,'completed',name)
      assert.ok(event.result.includes(join(cwd,'body','native3')),name+' must prove the nested Git root')
      for (const text of required) assert.ok(event.result.includes(text),name)
    } else assert.ok(!events.some((e)=>e.type==='tool_call'),name)
    const requests=requestLog.slice(requestStart).filter(hasBash)
    assert.ok(requests.length,name+' no main provider request')
    for (const payload of requests) {
      const wire=JSON.stringify(payload)
      assert.match(wire,/工作文件导航/,name)
      assert.doesNotMatch(wire,/LEGACY_PROFILE_MUST_NOT_APPEAR|PRIVATE_PROFILE_FIXTURE_NEVER_INJECT|OWNER_HANDOVER_FIXTURE_NEVER_LEAK|米鱼|Miyu/,name)
      assert.equal(wire.includes('SYNTHETIC_CARD_ONLY_'),card && project,name+' dynamic card visibility')
      if (!project) assert.match(wire,/未配置工作区资料/,name)
    }
    const db=new DatabaseSync(dbPath,{readOnly:true})
    try { assert.ok(db.prepare('SELECT 1 FROM entries WHERE u=?').get(prompt),name+' must write to its own profile database') }
    finally { db.close() }
    console.log('OK '+name+': provider payload, tool results and per-profile storage')
  }
} finally {
  server.closeAllConnections()
  await new Promise((done)=>server.close(done))
  rmSync(root,{recursive:true,force:true})
}
