/** Real DSH headless process, loopback-only mock, disposable profiles and SQLite. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, copyFileSync, renameSync, symlinkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { openMemory } from '../lib/core/schema.mjs'
import { createBackup } from '../lib/core/backup.mjs'
import { makeLongSessionFixture } from './make-long-session-fixture.mjs'
import { scoreRuns } from './score-long-session.mjs'
import { hasProjectToolEvidence } from './project-tool-evidence.mjs'

const dsh = process.env.WHALE_DSH_BIN
assert.ok(dsh, 'Set WHALE_DSH_BIN to @deepseek-ai/dsh/lib/bin.js')
const hostVersion = JSON.parse(readFileSync(join(dirname(dsh),'../package.json'),'utf8')).version
const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const { root, workspace: cwd } = makeLongSessionFixture()
const home = join(root, 'home')
const dshHome = join(root, 'harness')
const requestLog = []
const issuedToolIds = new WeakMap(), projectReplies = new WeakSet()
const expected = JSON.parse(readFileSync(join(root, 'expected.json'), 'utf8'))
const required = expected.required.map(([, , value]) => value)
const toolInput = {
  description: 'Read synthetic files and verify nested repository',
  command: 'cat db/HANDOVER.md notes/VOICE.md INDEX.md && git -C body/native3 rev-parse --show-toplevel && git -C body/native3 ls-files --error-unmatch -- tracked.txt && test -z "$(git -C body/native3 ls-files -- scratch.txt)" && echo UNTRACKED_OK',
}
const privateTools = ['memory_backup','memory_correct','memory_find','memory_policy','memory_read','memory_recall','preference','timeline_recent']
const privateDeclarations = (payload) => (payload?.tools ?? [])
  .map(({name}) => name).filter((name) => privateTools.includes(name)).sort()
const assertNoPrivateTools = (payloads) => {
  const main = payloads.filter(hasBash)
  assert.ok(main.length,'expected at least one main provider request')
  for (const payload of main) {
    assert.deepEqual(privateDeclarations(payload), [], 'private tool schemas must not reach this session')
    assert.ok(payload.tools.some(({name}) => name === 'web_read'), 'unrelated web_read remains visible')
  }
}
const hasBash = (body) => body.tools?.some((t) => t.name === 'bash')
const bytes = (v) => Buffer.byteLength(JSON.stringify(v ?? null),'utf8')
const logWireSizes = (scenario, payloads) => {
  const first = payloads[0]
  console.log('MOCK_WIRE_BYTES ' + JSON.stringify({
    scenario, requests: payloads.length, firstSystem: bytes(first.system),
    firstMessages: bytes(first.messages), firstTools: bytes(first.tools),
    total: payloads.reduce((n,p) => n + bytes(p), 0),
  }))
}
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
    // Adding tools to a resumed turn may append a system projection after the user message.
    const last = body.messages?.findLast(({role}) => role !== 'system')?.content ?? []
    const messages = JSON.stringify(body.messages ?? [])
    const project = hasBash(body) && messages.includes('PROJECT_CHECK_CI')
    const recall = body.tools?.some((t) => t.name === 'memory_recall') && messages.includes('RECALL_CHECK_CI')
    const toolDone = Array.isArray(last) && last.some((x) => x.type === 'tool_result')
    const resume = body.tools?.some((t) => t.name === 'memory_recall') && JSON.stringify(last).includes('HANDOVER_CHECK_CI')
    const portrait = body.tools?.some((t) => t.name === 'memory_recall') && JSON.stringify(last).includes('PROFILE_CHECK_CI')
    const latest = JSON.stringify(last)
    const tool = !latest.includes('CASUAL_CHECK_CI') && (resume || portrait ||
      (project && latest.includes('PROJECT_CHECK_CI')) ||
      (recall && latest.includes('RECALL_CHECK_CI'))) && !toolDone
    const done = toolDone && required.every((x) => JSON.stringify(last).includes(x))
    // Unique IDs from our loopback provider, not production request IDs.
    const serial = requestLog.length, fixtureCallId = 'toolu_ci_' + serial
    if (tool) issuedToolIds.set(body, fixtureCallId)
    if (!tool && project && done) projectReplies.add(body)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const emit = (type, fields = {}) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
    emit('message_start', { message: {
      id: 'msg_ci_' + serial, type: 'message', role: 'assistant', model: body.model, content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 },
    } })
    emit('content_block_start', { index: 0, content_block: tool
      ? { type: 'tool_use', id: fixtureCallId, name: recall || resume || portrait ? 'memory_recall' : 'bash', input: {} } : { type: 'text', text: '' } })
    emit('content_block_delta', { index: 0, delta: tool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(portrait ? { detail: 'profile' } : resume ? { detail: 'handover' } : recall ? { keyword: 'SCOPED_EVIDENCE' } : toolInput) }
      : { type: 'text_delta', text: project ? (done ? 'PROJECT_OK' : 'PROJECT_MISSING') : recall ? 'RECALL_OK' : 'FRESH_OK' } })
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
  mkdirSync(join(home,'.dsh','im','memory'), { recursive: true })
  writeFileSync(join(home,'.dsh','im','memory','PREFERENCE.md'), 'LEGACY_PROFILE_MUST_NOT_APPEAR')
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
  const invoke = (args) => run(node,[resolve(dsh),...args],env)
  let ownerSession
  const scoredEvidence = []
  for (const [name,card,project] of [['test-off',false,true],['test-on',true,true],['test-friend',true,false]]) {
    await invoke(['--profile',name,'--from-default-profile','headless','--dump-config'])
    const profile=join(dshHome,'profiles',name)
    await run(node,[join(repo,'scripts','install-local.mjs'),'--profile',profile],env)
    // Exercise one external link and one ordinary copy on hosts with verified peer routing.
    const checkSchema = project && ['0.3.0-rc.2', '0.4.0-alpha.1'].includes(hostVersion)
    const schemaMarker = join(root, name + '.schema-ok')
    if (checkSchema) {
      const installed = join(profile, 'node_modules', 'dsh-whale-memory')
      if (name === 'test-off') {
        const external = join(root, 'linked-whale')
        renameSync(installed, external)
        symlinkSync(external, installed, 'junction')
      }
      appendFileSync(join(installed, 'lib/index.mjs'),
        `\nif (!Config.toJSON()) throw new Error('missing Whale settings schema')
import { writeFileSync as markSchemaReady } from 'node:fs'
markSchemaReady(${JSON.stringify(schemaMarker)}, 'ok')\n`)
    }
    writeFileSync(join(profile,'cordis.patch.yml'), [
      '- id: session-log-deepseek', '  config:', '    enabled: false',
      '- id: dsh-whale-memory', '  config:', '    memoryCardEnabled: ' + card,
      ...(project ? ['    workspaceRoot: ' + JSON.stringify(cwd), '    memoryCardAudience: profile'] : []),
      '    privateHandover: OWNER_HANDOVER_FIXTURE_NEVER_LEAK',
      '    moodEnabled: false', '    backup: { enabled: false }', '    diary: { enabled: ' + (project && card) + ' }',
      '    night: { enabled: false }', '    archive: { enabled: false, notify: false }', '',
    ].join('\n'))
    const memoryDir=join(profile,'whale-memory'), dbPath=join(memoryDir,'memory.db')
    if (project) {
      const db=openMemory({memoryDir,dbPath,config:{},space:()=> 'default'})
      writeFileSync(join(memoryDir,'PREFERENCE.md'), 'PRIVATE_PROFILE_FIXTURE_NEVER_INJECT')
      try {
        db.prepare('INSERT INTO facts (f, space) VALUES (?, ?)').run('SYNTHETIC_CARD_ONLY_'+name,'default')
        db.prepare('INSERT INTO scoped_diary(space,day,text,created_at) VALUES(?,?,?,?)').run('default','2026-01-01','PRIVATE_DIARY_FIXTURE',1)
      } finally { db.close() }
    }
    const prompt=project ? 'PROJECT_CHECK_CI '+name : 'FRESH_PROFILE_CI'
    const requestStart=requestLog.length
    const output=await invoke(['--profile',name,'--json','--permission-mode','read-only','--approval-policy','never',prompt])
    if (checkSchema) assert.equal(readFileSync(schemaMarker, 'utf8'), 'ok')
    const events=output.split('\n').filter((s)=>s.startsWith('{')).map((s)=>JSON.parse(s))
    assert.equal(events.findLast((e)=>e.type==='final')?.text,project ? 'PROJECT_OK' : 'FRESH_OK',name)
    if (name === 'test-friend') ownerSession=events.find((e)=>e.type==='session')?.sessionId
    if (project) {
      const wires = requestLog.slice(requestStart)
      const issued = wires.filter(body => issuedToolIds.has(body))
      assert.equal(issued.length, 1, name+' one mock-issued tool call')
      const id = issuedToolIds.get(issued[0])
      const calls = events.filter(e => e.type==='tool_call')
      const results = events.filter(e => e.type==='tool_result')
      const finals = events.filter(e => e.type==='final')
      assert.equal(calls.length, 1, name+' one CLI tool call')
      assert.equal(results.length, 1, name+' one CLI tool result')
      assert.equal(finals.length, 1, name+' one CLI final')
      const [call] = calls, [event] = results
      assert.equal(call.tool, 'bash', name)
      assert.equal(call.callId, id, name+' CLI call matches mock provider ID')
      assert.equal(event.callId, id, name+' CLI result matches mock provider ID')
      assert.ok(events.indexOf(call)<events.indexOf(event) && events.indexOf(event)<events.indexOf(finals[0]), name+' CLI order')
      assert.equal(event?.status,'completed',name)
      assert.ok(event.result.includes(join(cwd,'body','native3')),name+' must prove the nested Git root')
      for (const text of [...required, 'tracked.txt', 'UNTRACKED_OK']) assert.ok(event.result.includes(text),name)

      // Verify the selected fixture read's return path, not merely a marker in unrelated payloads.
      const replied = wires.filter(body => projectReplies.has(body))
      assert.equal(replied.length, 1, name+' one PROJECT_OK continuation')
      const [continuation] = replied
      assert.ok(wires.indexOf(issued[0])<wires.indexOf(continuation), name+' wire order')
      const declarations = continuation.messages.flatMap(m=>m.role==='assistant'&&Array.isArray(m.content)?m.content:[])
        .filter(block=>block.type==='tool_use'&&block.id===id)
      assert.equal(declarations.length, 1, name+' one matching assistant declaration')
      assert.equal(declarations[0].name, 'bash', name)
      const last = continuation.messages.findLast(({role})=>role!=='system')
      assert.equal(last?.role, 'user', name+' continuation user message')
      const returned = Array.isArray(last?.content) ? last.content.filter(block=>block.type==='tool_result'&&block.tool_use_id===id) : []
      assert.equal(returned.length, 1, name+' one matching continuation result')
      assert.notEqual(returned[0].is_error, true, name)
      assert.ok(hasProjectToolEvidence(returned[0].content, required, join(cwd,'body','native3')), name+' matching continuation must receive all project evidence including nested Git root')
      console.log('OK '+name+': unique mock tool ID round-trip')
    } else assert.ok(!events.some((e)=>e.type==='tool_call'),name)
    const requests=requestLog.slice(requestStart).filter(hasBash)
    assert.ok(requests.length,name+' no main provider request')
    if (project) {
      const output = events.find(e => e.type === 'tool_result' && e.status === 'completed')?.result ?? ''
      const metrics = {
        arm: card ? 'candidate-on' : 'candidate-off',
        cache: 'unknown', status: 'completed',
        toolCalls: events.filter(e => e.type === 'tool_call').length,
        readFiles: expected.required.filter(([, , value]) => output.includes(value)).map(([file]) => file),
        gitVerified: output.includes(join(cwd, 'body', 'native3'))
          && output.includes('tracked.txt') && output.includes('UNTRACKED_OK'),
        loopObserved: false,
        // These requests really crossed the DSH provider boundary, but the
        // provider's mock token usage is fabricated. Do not pass it to the scorer.
        requests: requests.map(() => ({})),
      }
      scoredEvidence.push({ ...metrics, case: 'resume' }, { ...metrics, case: 'ownership' })
    }
    for (const value of required) assert.ok(!JSON.stringify(requests[0]).includes(value), 'answer appeared before file reads')
    for (const payload of requests) {
      const wire=JSON.stringify(payload)
      assert.match(wire,/工作文件导航/,name)
      assert.doesNotMatch(wire,/LEGACY_PROFILE_MUST_NOT_APPEAR|PRIVATE_PROFILE_FIXTURE_NEVER_INJECT|OWNER_HANDOVER_FIXTURE_NEVER_LEAK|PRIVATE_DIARY_FIXTURE|米鱼|Miyu/,name)
      assert.ok(!payload.tools?.some((t) => t.name === 'drop_by_at'),'fresh profile must not advertise a wake tool')
      assert.equal(wire.includes('SYNTHETIC_CARD_ONLY_'),card && project,name+' dynamic card visibility')
      if (!project) assert.match(wire,/未配置工作区资料/,name)
    }
    const db=new DatabaseSync(dbPath,{readOnly:true})
    try { assert.ok(db.prepare('SELECT 1 FROM entries WHERE u=?').get(prompt),name+' must write to its own profile database') }
    finally { db.close() }
    logWireSizes(name,requests)
    console.log('OK '+name+': provider payload, tool results and per-profile storage')
  }
  const scored = scoreRuns(scoredEvidence)
  assert.equal(scored.rows.length, 4)
  for (const row of scored.rows) {
    assert.equal(row.confirmed, true)
    assert.equal(row.fileHits, 3)
    assert.ok(Object.values(row.usage).every(value => value === null))
  }
  // One compound tool call verifies two criteria; the rows are not independent trials.
  console.log('MOCK_ACCEPTANCE ' + JSON.stringify(scored.groups))
  // Seed a separate synthetic source; never overwrite a profile's existing DB.
  const sourceDir=join(root,'source-memory')
  const db=openMemory({memoryDir:sourceDir,dbPath:join(sourceDir,'memory.db'),config:{},space:()=> 'default'})
  const backupSettings = {
    memoryDir: sourceDir, config: { backup: { keep: 1 } },
    cfgVal: (value,fallback) => value ?? fallback, bumpStat() {}, dayKeyOf: () => '2099-02-03',
  }
  let backupPath
  try {
    db.prepare('INSERT OR REPLACE INTO meta(k,v) VALUES (?,?)').run('desk','DERIVED_DESK_FIXTURE ' + '字'.repeat(900))
    const entry=db.prepare('INSERT INTO entries(u,a,t,w,space) VALUES (?,?,?,?,?)')
    const fact=db.prepare('INSERT INTO facts(f,space,valid_from) VALUES (?,?,?)')
    for (let i=0;i<20;i++) {
      entry.run('SCOPED_EVIDENCE '+i+' 人工测试内容'.repeat(25),'测试回复'.repeat(38),Date.now()-i,3,'default')
      fact.run('DO_NOT_ATTACH_UNREQUESTED_FACT '+i+' 人工测试'.repeat(25),'default',1)
    }
    const backup = createBackup({ ...backupSettings, db })
    const saved = backup.backupNow({ force: true })
    assert.equal(saved.ok,true)
    assert.equal(saved.entries,20)
    backupPath = saved.path
    const invalid = new DatabaseSync(join(root,'invalid-source.db'))
    try {
      invalid.exec('CREATE TABLE unrelated (id INTEGER)')
      assert.equal(createBackup({ ...backupSettings, db:invalid }).backupNow({ force:true }).reason,'verify-failed')
      assert.equal(backup.listBackups().length,1)
    } finally { invalid.close() }
  } finally { db.close() }
  const restoredDir=join(root,'restored-memory')
  mkdirSync(restoredDir)
  copyFileSync(backupPath,join(restoredDir,'memory.db'))
  const patch=join(dshHome,'profiles','test-friend','cordis.patch.yml')
  writeFileSync(patch,readFileSync(patch,'utf8')+'    memoryPath: '+JSON.stringify(restoredDir)+'\n')
  const startDenied=requestLog.length
  const deniedOutput=await invoke(['--profile','test-friend','--json','--permission-mode','read-only','--approval-policy','never','RECALL_CHECK_CI unapproved'])
  assert.doesNotMatch(deniedOutput,/Private memory is not enabled|找到 3 条|DO_NOT_ATTACH_UNREQUESTED_FACT/)
  assert.doesNotMatch(deniedOutput,/"type":"tool_call"/)
  const deniedWires=requestLog.slice(startDenied)
  assertNoPrivateTools(deniedWires)
  assert.doesNotMatch(JSON.stringify(deniedWires),/人工测试内容|DO_NOT_ATTACH_UNREQUESTED_FACT/)
  assert.ok(ownerSession,'host gave the first session an ID')
  const unapprovedPatch=readFileSync(patch,'utf8')
  writeFileSync(patch,unapprovedPatch+'    privateContextSessionIds: ['+JSON.stringify(ownerSession)+']\n')
  const start=requestLog.length
  const recallOutput=await invoke(['--profile','test-friend','--session-id',ownerSession,'--json','--permission-mode','read-only','--approval-policy','never','RECALL_CHECK_CI'])
  const rec=recallOutput.split('\n').filter((row)=>row.startsWith('{')).map((row)=>JSON.parse(row))
  assert.equal(rec.findLast((e)=>e.type==='final')?.text,'RECALL_OK')
  const call=rec.find((e)=>e.type==='tool_call' && e.tool==='memory_recall')
  assert.ok(call,'real host made the recall call')
  const response=rec.find((e)=>e.type==='tool_result' && e.callId===call.callId)
  assert.equal(response?.status,'completed')
  assert.match(response.result,/找到 3 条/)
  assert.doesNotMatch(response.result,/DO_NOT_ATTACH_UNREQUESTED_FACT/)
  assert.ok(response.result.length<500)
  assert.deepEqual(privateDeclarations(requestLog.slice(start).find(hasBash)), privateTools)
  const returned=requestLog.slice(start).filter(hasBash).at(-1)
  assert.match(JSON.stringify(returned),/找到 3 条/, 'compact evidence reaches provider')
  assert.doesNotMatch(JSON.stringify(returned),/DO_NOT_ATTACH_UNREQUESTED_FACT/)
  assert.doesNotMatch(JSON.stringify(returned),/OWNER_HANDOVER_FIXTURE_NEVER_LEAK|DERIVED_DESK_FIXTURE/)
  console.log('OK backup restore: DSH reads from the surviving validated snapshot in an isolated store')
  console.log('OK recall: 3 matching cards at the provider boundary; tool result '+response.result.length+' UTF-16 code units')

  const deniedHandoverStart=requestLog.length
  const deniedHandover=await invoke(['--profile','test-friend','--json','--permission-mode','read-only','--approval-policy','never','HANDOVER_CHECK_CI'])
  assert.doesNotMatch(deniedHandover,/"type":"tool_call"|Private memory is not enabled/)
  assertNoPrivateTools(requestLog.slice(deniedHandoverStart))
  assert.doesNotMatch(JSON.stringify(requestLog.slice(deniedHandoverStart)),/OWNER_HANDOVER_FIXTURE_NEVER_LEAK/)
  const resumeStart=requestLog.length
  await invoke(['--profile','test-friend','--session-id',ownerSession,'--json','--permission-mode','read-only','--approval-policy','never','HANDOVER_CHECK_CI'])
  const resumeWires=requestLog.slice(resumeStart).filter(hasBash)
  assert.ok(resumeWires.length >= 2)
  assert.doesNotMatch(JSON.stringify(resumeWires[0]),/OWNER_HANDOVER_FIXTURE_NEVER_LEAK/)
  assert.match(JSON.stringify(resumeWires.at(-1).messages.at(-1)),/OWNER_HANDOVER_FIXTURE_NEVER_LEAK/)
  console.log('OK handover: absent before explicit recall, available in approved tool result')

  const portraitStart=requestLog.length
  await invoke(['--profile','test-friend','--session-id',ownerSession,'--json','--permission-mode','read-only','--approval-policy','never','PROFILE_CHECK_CI'])
  const portraitWires=requestLog.slice(portraitStart).filter(hasBash)
  assert.ok(portraitWires.length >= 2)
  assert.doesNotMatch(JSON.stringify(portraitWires[0]),/DERIVED_DESK_FIXTURE/)
  assert.match(JSON.stringify(portraitWires.at(-1).messages.at(-1)),/DERIVED_DESK_FIXTURE/)
  console.log('OK profile: absent from ordinary payload, available only by explicit recall')

  const casualStart = requestLog.length
  const casual = await invoke(['--profile','test-friend','--session-id',ownerSession,'--json','--permission-mode','read-only','--approval-policy','never','CASUAL_CHECK_CI'])
  const casualEvents = casual.split('\n').filter((row)=>row.startsWith('{')).map((row)=>JSON.parse(row))
  assert.ok(!casualEvents.some(e=>e.type==='tool_call'),'mock should not emit a tool request for the casual fixture')
  const casualWires = requestLog.slice(casualStart).filter(hasBash)
  assert.equal(casualWires.length,1)
  const wire = casualWires[0]
  const privateMarkers = /DERIVED_DESK_FIXTURE|OWNER_HANDOVER_FIXTURE_NEVER_LEAK/
  assert.doesNotMatch(JSON.stringify(wire.system ?? ''),privateMarkers,'private recall must not become a permanent system section')
  assert.doesNotMatch(JSON.stringify(wire.messages.at(-1)),privateMarkers,'no reattachment to latest user message')
  // The older tool result may still be in DSH's conversation history. Never
  // interpret this regression as redaction of copies already sent.
  logWireSizes('approved-casual-after-recall',casualWires)
  console.log('OK ordinary chat after private recall: no repeated tool call or attachment')

  writeFileSync(patch,unapprovedPatch)
  const revokeStart=requestLog.length
  const revoked=await invoke(['--profile','test-friend','--session-id',ownerSession,'--json','--permission-mode','read-only','--approval-policy','never','CASUAL_CHECK_CI revoked'])
  assert.doesNotMatch(revoked,/"type":"tool_call"/)
  const revokeWires=requestLog.slice(revokeStart)
  assertNoPrivateTools(revokeWires)
  assert.match(JSON.stringify(revokeWires),/CASUAL_CHECK_CI revoked/)
  console.log('OK per-session admission: 0/8 unapproved, 8/8 approved, 0/8 after revocation')

} finally {
  server.closeAllConnections()
  await new Promise((done)=>server.close(done))
  rmSync(root,{recursive:true,force:true})
}
