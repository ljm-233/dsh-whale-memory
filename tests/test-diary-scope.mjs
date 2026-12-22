import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, copyFileSync, linkSync, symlinkSync, existsSync, writeFileSync, lstatSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { loadInstanceId } from '../lib/domain/instance-identity.mjs'
import { createConfigView } from '../lib/config-view.mjs'
import { openMemory } from '../lib/core/schema.mjs'
import { createDiary } from '../lib/diary.mjs'
import { createHeartbeat } from '../lib/domain/heartbeat.mjs'
import { clamp } from '../lib/format.mjs'


// Windows does not allow removing a directory that still contains open SQLite handles.
// Use one cleanup hook so closing the handles always precedes directory removal.
function diaryFixture(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const handles = []
  t.after(() => {
    const errors = []
    for (const db of handles.reverse()) {
      try { if (db.isOpen) db.close() } catch (err) { errors.push(err) }
    }
    if (errors.length) throw new AggregateError(errors, 'Unable to close diary fixture databases')
    rmSync(root, { recursive: true, force: true })
  })
  return { root, keep(db) { handles.push(db); return db } }
}

test('two profiles isolate manual backfill and scheduled diaries from other spaces, legacy and corpus', async t => {
  const { root, keep } = diaryFixture(t, 'whale-diary-')
  const originalHome = process.env.HOME
  process.env.HOME = root
  t.after(() => { if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome })
  const corpusDir = join(root, '.dsh', 'group-corpus')
  mkdirSync(corpusDir, { recursive: true })
  const corpus = new DatabaseSync(join(corpusDir, 'corpus.db'))
  const now = new Date('2026-03-12T12:00:00')
  corpus.exec('CREATE TABLE messages(sender_name,text,kind,sent_at)')
  corpus.prepare('INSERT INTO messages VALUES(?,?,?,?)').run('fixture', 'SHARED_GROUP', 'human', +now)
  corpus.close()
  t.mock.timers.enable({ apis: ['setInterval','Date'], now: +now })

  for (const id of ['alpha', 'beta']) {
    const sid = id + '-private'
    const config = { instanceLabel: '同名鱼', ...(id === 'alpha' ? { memoryPath: join(root, 'custom', id) } : {}), privateContextSessionIds: [sid], diary: { hour: 0, bindCustomStore: id === 'alpha' }, night: { enabled: false } }
    const cfg = createConfigView({ config, profileDir: join(root, id) })
    const db = keep(openMemory({ ...cfg, config, space: cfg.activeSpace }))
    cfg.initDiaryStore(db, loadInstanceId(cfg.identityDir))
    const insert = db.prepare('INSERT INTO entries(space,u,a,t) VALUES(?,?,?,?)')
    for (const day of ['2026-03-11','2026-03-12','2026-03-13']) {
      const tag = db.prepare('INSERT INTO diary_entry_source VALUES(?,?)')
      const at = +new Date(day + 'T10:00:00')
      for (const space of ['default', 'work']) tag.run(insert.run(space, id + '_' + space + '_' + day, '', at).lastInsertRowid, sid)
      insert.run('default', 'UNVERIFIED_DEFAULT', '', at)
      tag.run(insert.run('default', 'REVOKED_SOURCE', '', at).lastInsertRowid, 'revoked')
    }
    db.prepare('INSERT INTO diary VALUES(?,?,?)').run('2026-03-12', 'UNKNOWN_LEGACY', 0)
    const inputs = []
    let revokeDuringModel = false
    const diary = createDiary({ db, diaryApproval: cfg.diaryApproval, diarySessionIds: cfg.diarySessionIds, diaryGeneration: cfg.diaryGeneration, bumpStat() {}, clamp,
      async askModel(prompt) {
        inputs.push(prompt)
        if (revokeDuringModel) config.diary.enabled = false
        return 'safe-' + id + '-' + inputs.length
      },
    })
    const heartbeat = createHeartbeat({ cfg, db, ...diary, nightly: { run: () => ({ ok:true }) },
      consolidateNow: async () => ({}), backupNow: () => ({ok:true}), bumpStat() {} })
    try {
      assert.equal((await diary.writeDiary(undefined, {force:true})).reason, 'not-authorized')
      config.diary.enabled = true
      config.space = 'work'
      t.mock.timers.tick(600000)
      assert.equal((await diary.writeDiary(undefined, {force:true})).reason, 'not-authorized')
      assert.equal(inputs.length, 0)
      config.space = 'default'
      assert.ok((await diary.writeDiary('2026-03-13')).written)
      assert.ok((await diary.writeDiary('2026-03-11')).written)
      assert.doesNotMatch(inputs[1], /safe-|2026-03-13/)
      t.mock.timers.tick(600000)
      await new Promise(setImmediate)
      assert.equal(inputs.length, 3)
      assert.ok(inputs[2].includes(id + '_default_2026-03-12'))
      assert.doesNotMatch(inputs[2], /safe-/)
      assert.equal(db.prepare("SELECT text FROM scoped_diary WHERE day='2026-03-11'").get().text, 'safe-' + id + '-2')
      assert.doesNotMatch(inputs[2], /2026-03-13/)
      assert.doesNotMatch(inputs.join('\n'), new RegExp(['UNKNOWN_LEGACY','SHARED_GROUP','UNVERIFIED_DEFAULT','REVOKED_SOURCE','_work_',id === 'alpha' ? 'beta' : 'alpha'].join('|')))
      assert.equal((await diary.writeDiary()).reason, 'already')
      assert.equal(db.prepare('SELECT text FROM diary').get().text, 'UNKNOWN_LEGACY')
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM scoped_diary').get().n, 3)
      revokeDuringModel = true
      assert.equal((await diary.writeDiary(undefined, {force:true})).reason, 'not-authorized')
      assert.equal(db.prepare("SELECT text FROM scoped_diary WHERE day='2026-03-12'").get().text, 'safe-' + id + '-3')
      t.mock.timers.tick(600000)
      assert.equal(inputs.length, 4)
      config.diary.enabled = true
      revokeDuringModel = false
      config.privateContextSessionIds = ['revoked']
      assert.ok((await diary.writeDiary('2026-03-12',{force:true})).written)
      assert.match(inputs.at(-1), /REVOKED_SOURCE/)
      assert.doesNotMatch(inputs.at(-1), /safe-|_default_|UNVERIFIED_DEFAULT/)
      const shared = createConfigView({ config:{diary:{enabled:true},memoryPath:cfg.memoryDir}, profileDir:join(root,'outsider') })
      shared.initDiaryStore(db, loadInstanceId(shared.identityDir))
      assert.equal(shared.diaryStatus(), 'custom-store-not-confirmed')
      assert.equal(shared.diaryAllowed(), false)
    } finally { heartbeat.dispose() }
  }
})

test('a missed diary is not a success; a later tick can write and failed backfill preserves it', async t => {
  const { root, keep } = diaryFixture(t, 'whale-diary-empty-')
  const config = { diary: { enabled: true, hour: 22 }, privateContextSessionIds: ['approved'], night: { enabled: false } }
  const cfg = createConfigView({ config, profileDir: root })
  const db = keep(openMemory({ ...cfg, config, space: cfg.activeSpace }))
  cfg.initDiaryStore(db, loadInstanceId(cfg.identityDir))
  const day = '2026-12-31'
  const source = db.prepare('INSERT INTO entries(space,u,a,t) VALUES(?,?,?,?)')
    .run('default', 'SYNTHETIC_SOURCE', '', +new Date(day + 'T10:00:00'))
  db.prepare('INSERT INTO diary_entry_source VALUES(?,?)').run(source.lastInsertRowid, 'approved')
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: +new Date(day + 'T21:49:00') })
  const tick = async () => { t.mock.timers.tick(600000); await new Promise(setImmediate) }
  const snapshot = () => [
    db.prepare('SELECT * FROM scoped_diary').all(), db.prepare('SELECT * FROM diary_source_scope').all(),
  ]
  let calls = 0, writes = 0
  const replies = [null, 'VALID_DIARY', '   ', null]
  const diary = createDiary({
    db, diaryApproval: cfg.diaryApproval, diarySessionIds: cfg.diarySessionIds,
    diaryGeneration: cfg.diaryGeneration, bumpStat() { ++writes }, clamp,
    askModel: async () => replies[calls++],
  })
  const heartbeat = createHeartbeat({ cfg, db, ...diary, nightly: {}, backupNow() {}, bumpStat() {} })
  try {
    await tick() // 21:59
    assert.equal(calls, 0)
    await tick() // 22:09, no model
    assert.equal(calls, 1)
    assert.equal(writes, 0)
    assert.deepEqual(snapshot(), [[], []])
    await tick() // 22:19, model available
    const saved = snapshot()
    assert.equal(saved[0][0].text, 'VALID_DIARY')
    assert.equal(saved[1][0].approval, cfg.diaryApproval())
    await tick()
    assert.equal(calls, 2, 'valid diary suppresses further scheduled calls')
    const failed = await diary.writeDiary(day, { force: true })
    assert.deepEqual(failed, { written: false, day, reason: 'model-empty-or-unavailable' })
    let allowed = true
    const pending = diary.writeDiary(day, { force: true, requestAllowed: () => allowed })
    allowed = false
    assert.equal((await pending).reason, 'not-authorized', 'revocation takes precedence over an empty reply')
    assert.equal(calls, 4)
    assert.equal(writes, 1)
    assert.deepEqual(snapshot(), saved)
  } finally { heartbeat.dispose() }
})

test('count-only diary status is not a completed diary, but ordinary prose still saves', async t => {
  const { root, keep } = diaryFixture(t, 'whale-diary-count-only-')
  const config = { diary: { enabled: true }, privateContextSessionIds: ['approved'] }
  const cfg = createConfigView({ config, profileDir: root })
  const db = keep(openMemory({ ...cfg, config, space: cfg.activeSpace }))
  cfg.initDiaryStore(db, loadInstanceId(cfg.identityDir))
  const day = '2026-12-31'
  const source = db.prepare('INSERT INTO entries(space,u,a,t) VALUES(?,?,?,?)')
    .run('default', 'SYNTHETIC_SOURCE', '', +new Date(day + 'T10:00:00'))
  db.prepare('INSERT INTO diary_entry_source VALUES(?,?)').run(source.lastInsertRowid, 'approved')
  let calls = 0, writes = 0, revoke = false
  const prose = '我记下 3 段；今天也整理了书桌。'
  const replies = ['我记下 3 段', ' 我记下3段。 ', '我记下 42 段.', prose, '我记下 3 段', '我记下 3 段']
  const diary = createDiary({
    db, diaryApproval: cfg.diaryApproval, diarySessionIds: cfg.diarySessionIds,
    diaryGeneration: cfg.diaryGeneration, bumpStat() { ++writes }, clamp,
    askModel: async () => {
      const reply = replies[calls++]
      if (revoke) config.diary.enabled = false
      return reply
    },
  })
  const snapshot = () => [
    db.prepare('SELECT * FROM scoped_diary').all(),
    db.prepare('SELECT * FROM diary_source_scope').all(),
  ]
  for (let i = 0; i < 3; ++i) {
    assert.deepEqual(await diary.writeDiary(day), { written: false, day, reason: 'model-placeholder' })
    assert.deepEqual(snapshot(), [[], []])
    assert.equal(writes, 0)
  }
  assert.deepEqual(await diary.writeDiary(day), { written: true, day, text: prose })
  const saved = snapshot()
  assert.equal(saved[0][0].text, prose)
  assert.equal(saved[1][0].approval, cfg.diaryApproval())
  assert.equal((await diary.writeDiary(day)).reason, 'already')
  assert.equal(calls, 4)
  assert.equal(writes, 1)
  assert.deepEqual(await diary.writeDiary(day, { force: true }), { written: false, day, reason: 'model-placeholder' })
  assert.deepEqual(snapshot(), saved)
  assert.equal(writes, 1)
  revoke = true
  assert.deepEqual(await diary.writeDiary(day, { force: true }), { written: false, day, reason: 'not-authorized' })
  assert.deepEqual(snapshot(), saved)
  assert.equal(calls, 6)
  assert.equal(writes, 1)
})

test('placeholder guard examines the full reply before applying the existing diary cap', async t => {
  const { root, keep } = diaryFixture(t, 'whale-diary-count-cap-')
  const config = { diary: { enabled: true }, privateContextSessionIds: ['approved'] }
  const cfg = createConfigView({ config, profileDir: root })
  const db = keep(openMemory({ ...cfg, config, space: cfg.activeSpace }))
  cfg.initDiaryStore(db, loadInstanceId(cfg.identityDir))
  const day = '2026-12-31'
  const source = db.prepare('INSERT INTO entries(space,u,a,t) VALUES(?,?,?,?)')
    .run('default', 'SYNTHETIC_SOURCE', '', +new Date(day + 'T10:00:00'))
  db.prepare('INSERT INTO diary_entry_source VALUES(?,?)').run(source.lastInsertRowid, 'approved')
  const prefix = '我记下 ' + '1'.repeat(393) + ' 段。'
  assert.equal(prefix.length, 400)
  const diary = createDiary({
    db, diaryApproval: cfg.diaryApproval, diarySessionIds: cfg.diarySessionIds,
    diaryGeneration: cfg.diaryGeneration, bumpStat() {}, clamp,
    askModel: async () => prefix + '今天也整理了书桌。',
  })
  assert.deepEqual(await diary.writeDiary(day), { written: true, day, text: prefix })
  assert.equal(db.prepare('SELECT text FROM scoped_diary').get().text, prefix)
})

test('pending diary entries remain cancelled across permission and space changes', async t => {
  const { root, keep } = diaryFixture(t, 'whale-diary-generation-')
  const config = { space: 'default', diary: { enabled: true }, privateContextSessionIds: ['approved'] }
  const cfg = createConfigView({ config, profileDir: root })
  const db = keep(openMemory({ ...cfg, config, space: cfg.activeSpace }))
  cfg.initDiaryStore(db, loadInstanceId(cfg.identityDir))
  const day = '2026-03-12'
  const source = db.prepare('INSERT INTO entries(space,u,a,t) VALUES(?,?,?,?)')
    .run('default', 'SYNTHETIC_SOURCE', '', +new Date(day + 'T10:00:00'))
  db.prepare('INSERT INTO diary_entry_source VALUES(?,?)').run(source.lastInsertRowid, 'approved')
  const currentText = () => db.prepare('SELECT text FROM scoped_diary WHERE day=?').get(day)?.text
  const model = []
  const diary = createDiary({
    db, diaryApproval: cfg.diaryApproval, diarySessionIds: cfg.diarySessionIds,
    diaryGeneration: cfg.diaryGeneration, bumpStat() {}, clamp,
    askModel(prompt) {
      assert.match(prompt, /SYNTHETIC_SOURCE/)
      return new Promise(resolve => model.push(resolve))
    },
  })
  const generate = () => diary.writeDiary(day, {force: true})
  const changes = [
    { path: ['privateContextSessionIds'], set: allowed => { config.privateContextSessionIds = allowed ? ['approved'] : [] } },
    { path: ['diary','enabled'], set: allowed => { config.diary.enabled = allowed } },
    { path: ['space'], set: allowed => { config.space = allowed ? 'default' : 'work' } },
  ]
  for (const [index, {path, set}] of changes.entries()) {
    const oldApproval = cfg.diaryApproval()
    const previous = currentText()
    const stale = generate()
    assert.equal((await generate()).reason, 'in-progress')
    set(false); cfg.diaryConfigUpdated([path])
    assert.equal((await generate()).reason, 'not-authorized')
    set(true); cfg.diaryConfigUpdated([path])
    assert.equal(cfg.diaryApproval(), oldApproval, 'restoring values does not change stable provenance')
    const fresh = generate()
    assert.equal(model.length, 2, 'a new grant may start a fresh generation without waiting on the cancelled one')
    model.shift()('cancelled-result')
    assert.deepEqual(await stale, { written: false, day, reason: 'not-authorized' })
    assert.equal(currentText(), previous)
    assert.equal((await generate()).reason, 'in-progress', 'a stale completion must not remove the fresh lock')
    cfg.diaryConfigUpdated([['diary','hour'], ['budgetChars']])
    model.shift()('fresh-result-' + index)
    assert.equal((await fresh).written, true)
    assert.equal(currentText(), 'fresh-result-' + index)
  }
  const stopped = generate()
  cfg.disposeDiaryGeneration()
  model.shift()('disposed-result')
  assert.equal((await stopped).reason, 'not-authorized')
  assert.equal(currentText(), 'fresh-result-2')
  assert.equal((await generate()).reason, 'not-authorized')
})

test('host turn intake tags only approved default-space messages and does not revive a cancelled grant', async () => {
  const { createWriterFor } = await import('../lib/domain/writer-wire.mjs')
  const { createTurnRecorder } = await import('../lib/domain/turns.mjs')
  const root = mkdtempSync(join(tmpdir(), 'whale-diary-turn-'))
  const config = { diary: { enabled: true }, privateContextSessionIds: ['private-fixture'] }
  const cfg = createConfigView({ config, profileDir: root })
  const db = openMemory({ ...cfg, config, space: cfg.activeSpace })
  cfg.initDiaryStore(db, loadInstanceId(cfg.identityDir))
  try {
    let onEmbed
    const approve = ids => {
      config.privateContextSessionIds = ids
      cfg.diaryConfigUpdated([['privateContextSessionIds']])
    }
    const writer = createWriterFor({ db, config, cfg, embed: async () => {
      await onEmbed?.()
      return []
    }, bumpStat() {} })
    const recorder = createTurnRecorder({db,writer,cfg,associate: async () => {}})
    const sample = async (id, text, requestContext) => {
      const session = {id, requestContext}
      recorder.handleSessionEvent(session,{type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text}]}})
      await writer.flush(id)
    }
    await sample('private-fixture','APPROVED')
    await sample('other-fixture','UNAPPROVED')
    await sample('private-fixture','GROUP', () => ({conversationKey:'group:fixture'}))
    await sample('private-fixture','GROUP_WITH_OPAQUE_ID', () => ({conversationKey:'group:dm-fixture'}))
    await sample('private-fixture','GROUP_WITH_EXPLICIT_KIND', () => ({conversationKey:'qq:fixture',kind:'group'}))
    await sample('private-fixture','PRIVATE', () => ({conversationKey:'c2c:fixture'}))
    config.space = 'work'
    await sample('private-fixture','OTHER_SPACE')
    config.space = 'default'
    config.diary.enabled = false
    await sample('private-fixture','DISABLED')
    config.diary.enabled = true
    onEmbed = () => approve([])
    await sample('private-fixture','REVOKED_BEFORE_WRITE')
    approve(['private-fixture'])
    const paused = Promise.withResolvers()
    const started = Promise.withResolvers()
    onEmbed = () => { started.resolve(); return paused.promise }
    const queued = sample('private-fixture','OLD_AUTHORIZATION_PENDING')
    await started.promise
    approve([])
    approve(['private-fixture'])
    paused.resolve()
    await queued
    onEmbed = undefined
    await sample('private-fixture','NEW_AUTHORIZATION_ALLOWED', () => ({conversationKey:'c2c:fixture'}))
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entries').get().n,11, 'ordinary history persists independently')
    assert.deepEqual(db.prepare('SELECT u FROM entries JOIN diary_entry_source ON id=entry_id ORDER BY id').all().map(row => row.u),
      ['APPROVED','PRIVATE','NEW_AUTHORIZATION_ALLOWED'])
  } finally { db.close(); rmSync(root,{recursive:true,force:true}) }
})

test('ordinary snapshot export preserves legacy behavior without sharing scoped diary text', t => {
  const { root, keep } = diaryFixture(t, 'whale-diary-export-')
  const memoryDir = join(root, 'store')
  const dbPath = join(memoryDir, 'memory.db')
  const db = keep(openMemory({ memoryDir, dbPath, config: {} }))
  db.prepare('INSERT INTO diary(day,text,created_at) VALUES(?,?,?)')
    .run('2026-03-11', 'LEGACY_DIARY_EXPORT_FIXTURE', 1)
  db.prepare('INSERT INTO scoped_diary(space,day,text,created_at) VALUES(?,?,?,?)')
    .run('default', '2026-03-12', 'SCOPED_DIARY_EXPORT_FIXTURE', 2)
  db.close()
  const out = join(root, 'fixture export')
  const script = fileURLToPath(new URL('../scripts/export-memory.mjs', import.meta.url))
  const result = JSON.parse(execFileSync(process.execPath, [script, '--db', dbPath, '--out', out], {encoding:'utf8'}))
  assert.equal(result.ok, true)
  assert.equal(result.counts.diary, 1)
  const md = readFileSync(join(out, 'memory.md'), 'utf8')
  const json = readFileSync(join(out, 'memory.json'), 'utf8')
  for (const body of [md,json]) {
    assert.match(body, /LEGACY_DIARY_EXPORT_FIXTURE/)
    assert.doesNotMatch(body, /SCOPED_DIARY_EXPORT_FIXTURE/)
  }
  const readback = keep(new DatabaseSync(dbPath, {readOnly: true}))
  assert.equal(readback.prepare('SELECT text FROM scoped_diary WHERE space=?').get('default').text, 'SCOPED_DIARY_EXPORT_FIXTURE')
})

test('snapshot export refuses unreadable sections without creating or overwriting outputs', t => {
  const { root, keep } = diaryFixture(t, 'whale-export-errors-')
  const script = fileURLToPath(new URL('../scripts/export-memory.mjs', import.meta.url))
  const source = [
    ['facts', 'CREATE TABLE facts(id,f)'],
    ['diary', 'CREATE TABLE diary(day,text)'],
    ['scenes', 'CREATE TABLE scenes(topic,body,n,updated)'],
    ['entries', 'CREATE TABLE entries(id,u,a,t,w,emo,hot,space)'],
    ['stats', 'CREATE TABLE stats(k,v)'],
    ['meta', 'CREATE TABLE meta(k,v)'],
  ]
  for (const [kind, schema, section] of [
    ...source.map(([name]) => [name, source.filter(([key]) => key !== name).map(([, sql]) => sql), name]),
    ['unrelated', ['CREATE TABLE unrelated(v)'], 'facts'],
    ['old-entries', source.map(([name, sql]) => name === 'entries'
      ? "CREATE TABLE entries(id,u,a,t,w,emo,hot); INSERT INTO entries VALUES(1,'SYNTHETIC','ANSWER',1,1,'[]',1)" : sql), 'entries'],
    ['invalid-emo', [...source.map(([, sql]) => sql), "INSERT INTO entries VALUES(1,'SYNTHETIC','ANSWER',1,1,'[INVALID',1,'default')"], 'entries'],
  ]) {
    const path = join(root, kind + '.db')
    const db = keep(new DatabaseSync(path))
    db.exec(schema.join(';'))
    db.close()
    const before = createHash('sha256').update(readFileSync(path)).digest('hex')
    const out = join(root, kind + '-fresh')
    const result = spawnSync(process.execPath, [script, '--db', path, '--out', out], { encoding: 'utf8', env: {...process.env, NODE_NO_WARNINGS: '1'} })
    assert.equal(result.status, 2, kind)
    assert.equal(result.stdout, '', kind)
    assert.deepEqual(JSON.parse(result.stderr), {ok: false, reason: 'source-read-failed', section}, kind)
    assert.equal(existsSync(out), false, kind)
    // Existing snapshots must survive a failed export byte-for-byte.
    mkdirSync(out)
    for (const name of ['memory.json', 'memory.md']) writeFileSync(join(out, name), 'UNCHANGED')
    const repeat = spawnSync(process.execPath, [script, '--db', path, '--out', out], { encoding: 'utf8', env: {...process.env, NODE_NO_WARNINGS: '1'} })
    assert.equal(repeat.status, 2, kind)
    for (const name of ['memory.json', 'memory.md']) assert.equal(readFileSync(join(out, name), 'utf8'), 'UNCHANGED', kind)
    assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), before, kind)
  }
})

test('a valid empty current store is still a successful zero-count snapshot', t => {
  const { root, keep } = diaryFixture(t, 'whale-export-empty-')
  const memoryDir = join(root, 'store')
  const dbPath = join(memoryDir, 'memory.db')
  const db = keep(openMemory({ memoryDir, dbPath, config: {} }))
  db.close()
  const out = join(root, 'export')
  const script = fileURLToPath(new URL('../scripts/export-memory.mjs', import.meta.url))
  const before = createHash('sha256').update(readFileSync(dbPath)).digest('hex')
  const result = JSON.parse(execFileSync(process.execPath, [script, '--db', dbPath, '--out', out], { encoding: 'utf8' }))
  assert.equal(result.ok, true)
  assert.deepEqual(result.counts, {entries: 0, facts: 0, diary: 0, scenes: 0})
  assert.equal(existsSync(join(out, 'memory.md')), true)
  assert.equal(JSON.parse(readFileSync(join(out, 'memory.json'), 'utf8')).persona, '')
  assert.equal(createHash('sha256').update(readFileSync(dbPath)).digest('hex'), before)
})

test('dedicated custom databases work independently; neither copies nor shared files inherit approval', async t => {
  const { root, keep } = diaryFixture(t, 'whale-diary-bind-')
  const profile = name => join(root, 'profiles', name)
  const connect = (name, memoryPath, opts = {}) => {
    const config = { instanceLabel: '同名鱼', memoryPath, diary: { enabled: true, bindCustomStore: true },
      privateContextSessionIds: ['same-session-label', 'another-private'] }
    const cfg = createConfigView({ config, profileDir: profile(name) })
    const db = keep(openMemory({ ...cfg, config, space: cfg.activeSpace }))
    const persistedId = loadInstanceId(cfg.identityDir)
    const id = opts.id ?? persistedId
    cfg.initDiaryStore(db, id)
    return { db, cfg, id }
  }
  const a = connect('a', join(root, 'a', 'db'))
  const b = connect('b', join(root, 'b', 'db'))
  for (const [name, {db,cfg}] of [['a',a],['b',b]]) {
    assert.equal(cfg.diaryStatus(), 'ready')
    const e = db.prepare('INSERT INTO entries(space,u,a,t) VALUES(?,?,?,?)').run('default', 'OWN_' + name, '', +new Date('2026-03-12T10:00:00'))
    db.prepare('INSERT INTO diary_entry_source VALUES(?,?)').run(e.lastInsertRowid,'another-private')
    const diary = createDiary({db, diaryApproval: cfg.diaryApproval, diarySessionIds: cfg.diarySessionIds, diaryGeneration: cfg.diaryGeneration, bumpStat(){}, clamp,
      async askModel(prompt) { assert.match(prompt, new RegExp('OWN_' + name)); assert.doesNotMatch(prompt, new RegExp('OWN_' + (name === 'a' ? 'b' : 'a'))); return 'SAFE' },
    })
    assert.equal((await diary.writeDiary('2026-03-12')).written, true)
  }
  assert.notEqual(a.cfg.diaryApproval(), b.cfg.diaryApproval())
  assert.equal(connect('a',a.cfg.memoryDir).cfg.diaryApproval(), a.cfg.diaryApproval())
  a.cfg.initDiaryStore(b.db, a.id)
  assert.equal(a.cfg.diaryStatus(), 'store-handle-mismatch')
  assert.equal(a.cfg.diaryApproval(), '')
  a.cfg.initDiaryStore(a.db, a.id)
  const intruder = connect('other-profile', a.cfg.memoryDir, { id: a.id })
  assert.equal(intruder.cfg.diaryStatus(), 'store-owner-unverified')
  assert.equal(intruder.cfg.diaryApproval(), '')
  a.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const copyDir = join(root, 'copied')
  mkdirSync(copyDir)
  copyFileSync(a.cfg.dbPath, join(copyDir, 'memory.db'))
  assert.equal(connect('a',copyDir).cfg.diaryStatus(), 'store-owner-unverified')
})

test('reauthorized custom diary only uses its own still eligible messages', async t => {
  const { root, keep } = diaryFixture(t, 'whale-diary-reauthorize-')
  const { createWriterFor } = await import('../lib/domain/writer-wire.mjs')
  const { createTurnRecorder } = await import('../lib/domain/turns.mjs')
  const sid = 'shared-private-label', oldDay = '2026-03-11', day = '2026-03-12'
  const at = date => +new Date(date + 'T12:00:00')
  t.mock.timers.enable({ apis: ['Date'], now: at(day) })

  function profile(name) {
    const config = { instanceLabel: 'same name', memoryPath: join(root, 'stores', name, 'same-name'),
      diary: { enabled: true, bindCustomStore: true }, privateContextSessionIds: [sid] }
    const cfg = createConfigView({ config, profileDir: join(root, 'profiles', name) })
    const db = keep(openMemory({ ...cfg, config, space: cfg.activeSpace }))
    cfg.initDiaryStore(db, loadInstanceId(cfg.identityDir))
    assert.equal(cfg.diaryStatus(), 'ready')
    db.prepare('INSERT INTO diary VALUES(?,?,?)').run(oldDay, 'LEGACY_' + name, at(oldDay))
    db.prepare("INSERT INTO scoped_diary VALUES('default',?,?,?)").run(oldDay, 'SCOPED_' + name, at(oldDay))
    db.prepare('INSERT INTO diary_source_scope VALUES(?,?)').run(oldDay, cfg.diaryApproval())
    return { db, cfg, config }
  }
  const a = profile('a'), b = profile('b')
  assert.notEqual(a.cfg.diaryApproval(), b.cfg.diaryApproval())
  const aSource = a.db.prepare('INSERT INTO entries(space,u,a,t) VALUES(?,?,?,?)')
    .run('default', 'AUTHORIZED_OTHER_STORE', '', at(oldDay)).lastInsertRowid
  a.db.prepare('INSERT INTO diary_entry_source VALUES(?,?)').run(aSource, sid)

  const history = (db, date) => [
    db.prepare('SELECT * FROM diary WHERE day=?').get(date),
    db.prepare('SELECT * FROM scoped_diary WHERE day=?').get(date),
    db.prepare('SELECT * FROM diary_source_scope WHERE day=?').get(date),
  ]
  const sources = db => db.prepare(`SELECT e.u, p.session_id FROM entries e
    LEFT JOIN diary_entry_source p ON e.id=p.entry_id ORDER BY e.id`).all().map(row => [row.u, row.session_id])
  const snapshotA = () => [
    history(a.db, oldDay), history(a.db, day), sources(a.db),
    a.db.prepare("SELECT v FROM meta WHERE k='diaryStoreOwnerV1'").get(),
  ]
  const beforeA = snapshotA()
  const beforeB = history(b.db, oldDay)
  const prompts = []
  const diary = createDiary({ db: b.db, diaryApproval: b.cfg.diaryApproval, diarySessionIds: b.cfg.diarySessionIds,
    diaryGeneration: b.cfg.diaryGeneration, bumpStat() {}, clamp,
    async askModel(prompt) { prompts.push(prompt); return 'B_NEW_DIARY' },
  })
  let onEmbed
  const writer = createWriterFor({ db: b.db, config: b.config, cfg: b.cfg, embed: async () => {
    await onEmbed?.()
    return []
  }, bumpStat() {} })
  const recorder = createTurnRecorder({ db: b.db, writer, cfg: b.cfg, associate: async () => {} })
  const session = { id: sid, requestContext: () => ({ conversationKey: 'c2c:fixture' }) }
  const sample = async text => {
    recorder.handleSessionEvent(session, { type: 'user/message', data: { source: { kind: 'user' }, content: [{type:'text',text}] } })
    await writer.flush(sid)
  }
  const approve = ids => {
    b.config.privateContextSessionIds = ids
    b.cfg.diaryConfigUpdated([['privateContextSessionIds']])
  }

  await sample('B_PREVIOUSLY_APPROVED')
  // Backfill the older date separately: it must not have an eligible B message.
  t.mock.timers.setTime(at(oldDay))
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  onEmbed = () => { started.resolve(); return release.promise }
  const pending = sample('B_CANCELLED_INTAKE')
  try {
    await Promise.race([started.promise, pending.then(() => assert.fail('expected pending ordinary write'))])
    approve([])
    approve([sid])
  } finally {
    release.resolve()
    await pending
    onEmbed = undefined
  }
  assert.equal(b.cfg.diaryStatus(), 'ready')
  assert.deepEqual(sources(b.db), [['B_PREVIOUSLY_APPROVED', sid], ['B_CANCELLED_INTAKE', null]])
  assert.deepEqual(await diary.writeDiary(oldDay, {force:true}), { written: false, day: oldDay, reason: 'empty' })
  assert.deepEqual(prompts, [])
  assert.deepEqual(history(b.db, oldDay), beforeB)

  t.mock.timers.setTime(at(day) + 1)
  await sample('B_CURRENT_APPROVED')
  assert.deepEqual(await diary.writeDiary(day, {force:true}), { written: true, day, text: 'B_NEW_DIARY' })
  assert.equal(prompts.length, 1)
  assert.deepEqual(prompts[0].split('\n').slice(1, -1), ['B_PREVIOUSLY_APPROVED', 'B_CURRENT_APPROVED'])
  assert.equal(history(b.db, day)[1].text, 'B_NEW_DIARY')
  assert.deepEqual(history(b.db, oldDay), beforeB)
  assert.deepEqual(snapshotA(), beforeA, 'the other store must be unchanged on both dates')
})

test('a directory alias shares the correct owner only, including an NTFS junction', async t => {
  const { root, keep } = diaryFixture(t, '日记 隔离 #% ')
  const dir = join(root,'自定义 库 #%')
  const alias = join(root,'库链接 #')
  const configFor = memoryPath => ({memoryPath,diary:{enabled:true,bindCustomStore:true},privateContextSessionIds:['approved']})
  const profile = name => join(root,'配置信息',name)
  const create = (name,memoryPath,id) => {
    const config = configFor(memoryPath)
    const cfg = createConfigView({config,profileDir:profile(name)})
    const db = keep(openMemory({...cfg,config,space:cfg.activeSpace}))
    cfg.initDiaryStore(db,id ?? loadInstanceId(cfg.identityDir))
    return {cfg,db}
  }
  const a = create('a',dir)
  const ownerId = loadInstanceId(a.cfg.identityDir)
  assert.equal(a.cfg.diaryStatus(),'ready')
  symlinkSync(dir,alias,process.platform==='win32' ? 'junction' : 'dir')
  const same = create('a',alias,ownerId)
  assert.equal(same.cfg.diaryApproval(),a.cfg.diaryApproval(),'the same owner may use a canonical directory alias')
  mkdirSync(profile('other'),{recursive:true})
  const other = create('other',alias,ownerId)
  assert.equal(other.cfg.diaryStatus(),'store-owner-unverified')
  assert.equal(other.cfg.diaryApproval(),'')
  let requests = 0
  const diary = createDiary({db:other.db,diaryApproval:other.cfg.diaryApproval,diarySessionIds:other.cfg.diarySessionIds,diaryGeneration:other.cfg.diaryGeneration,
    bumpStat(){},clamp,async askModel(){requests++;return 'UNEXPECTED'}})
  assert.equal((await diary.writeDiary('2026-03-12',{force:true})).reason,'not-authorized')
  assert.equal(requests,0)
  assert.equal(a.db.prepare('SELECT COUNT(*) AS n FROM scoped_diary').get().n,0)
})

test('a persisted hard link denies binding before diary data is used, even on Windows', t => {
  const { root, keep } = diaryFixture(t, '日记 硬链接 #% ')
  const config={memoryPath:join(root,'独立 记忆库'),diary:{enabled:true,bindCustomStore:true},privateContextSessionIds:['approved']}
  const cfg=createConfigView({config,profileDir:join(root,'profile')})
  openMemory({...cfg,config,space:cfg.activeSpace}).close()
  const aliasDir=join(root,'别名')
  mkdirSync(aliasDir)
  linkSync(cfg.dbPath,join(aliasDir,'memory.db'))
  // Open only the canonical name; never create a second SQLite WAL namespace.
  const db=keep(new DatabaseSync(cfg.dbPath))
  cfg.initDiaryStore(db,loadInstanceId(cfg.identityDir))
  assert.equal(cfg.diaryStatus(),'store-identity-unverified')
  assert.equal(cfg.diaryApproval(),'')
  assert.equal(db.prepare("SELECT v FROM meta WHERE k='diaryStoreOwnerV1'").get(),undefined)
})

test('POSIX live hard link revokes an already bound diary handle', {skip:process.platform === 'win32'}, t => {
  const { root, keep } = diaryFixture(t, 'whale-diary-alias-')
  const configFor = dir => ({memoryPath:dir,diary:{enabled:true,bindCustomStore:true},privateContextSessionIds:['approved']})
  const make = (profile,dir) => {
    const config = configFor(dir)
    const cfg = createConfigView({config,profileDir:join(root,profile)})
    const db = keep(openMemory({...cfg,config,space:cfg.activeSpace}))
    cfg.initDiaryStore(db,loadInstanceId(cfg.identityDir))
    return cfg
  }
  const a = make('a',join(root,'db'))
  const dirAlias = join(root,'alias')
  symlinkSync(a.memoryDir,dirAlias,'dir')
  assert.equal(make('b',dirAlias).diaryStatus(),'store-owner-unverified')
  const hardDir = join(root,'hard')
  mkdirSync(hardDir)
  linkSync(a.dbPath,join(hardDir,'memory.db'))
  // SQLite must never open two independent WAL namespaces for hard-linked files.
  // The live owner's check detects the alias without opening its pathname.
  assert.equal(a.diaryStatus(),'store-changed')
  assert.equal(a.diaryApproval(),'')
})

test('owner diary routes deny a mismatched custom store without changing either diary, then recover', async t => {
  const { apply } = await import('../lib/index.mjs')
  const { root } = diaryFixture(t, 'whale-diary-routes-')
  const day = '2026-03-12', session = 'shared-session-label'
  const profileDir = name => join(root, 'profiles', name)
  const storeDir = name => join(root, 'stores', name, 'same-name')
  const peers = ['a', 'b']
  // /status probes the optional embedding service. Never contact it in this test.
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false }))

  function withDb(path, visit, readOnly = true) {
    const db = new DatabaseSync(path, { readOnly })
    try { return visit(db) } finally { db.close() }
  }
  const instanceId = name => withDb(join(profileDir(name), 'whale-memory', 'instance.db'),
    db => db.prepare('SELECT id FROM instance_identity WHERE slot=1').get().id)
  // Logical diary records and provenance, not SQLite/WAL bytes or unrelated plugin state.
  const digest = name => withDb(join(storeDir(name), 'memory.db'), db => {
    const binding = db.prepare("SELECT v FROM meta WHERE k='diaryStoreOwnerV1'").get()
    const scope = db.prepare('SELECT * FROM diary_source_scope ORDER BY day').all()
    assert.ok(binding?.v && scope.length === 1)
    return createHash('sha256').update(JSON.stringify([
      binding, scope, db.prepare('SELECT * FROM diary ORDER BY day').all(),
      db.prepare('SELECT * FROM scoped_diary ORDER BY day').all(),
      db.prepare('SELECT * FROM diary_entry_source ORDER BY entry_id').all(),
      db.prepare('SELECT id,space,u,a,t FROM entries ORDER BY id').all(),
    ])).digest('hex')
  })

  async function withProfile(profile, store, visit) {
    const routes = new Map(), disposers = []
    const calls = { prepared: 0, streamed: 0 }
    const services = {
      agents: { list: () => [{ session: { requestContext: () => ({ provider: 'fixture', model: 'fixture' }) } }] },
      llm: { async prepareCall() {
        calls.prepared++
        return { config: {}, async *stream() {
          calls.streamed++
          yield { type: 'text-delta', text: 'FIXTURE_DIARY_' + profile }
        } }
      } },
      webServer: { register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      } },
    }
    const ctx = {
      get: name => name === 'profileContext' ? { dir: profileDir(profile) } : undefined,
      on() {},
      effect(start) {
        const end = start()
        if (typeof end === 'function') disposers.push(end)
        return end
      },
      inject(names, use) {
        if (names.every(name => Object.hasOwn(services, name))) use({ ...ctx, ...services })
      },
    }
    async function request(endpoint, method = 'GET') {
      const route = routes.get('/dsh-whale-memory/' + endpoint)
      assert.equal(route?.auth, 'required')
      const req = Readable.from(method === 'POST' ? [JSON.stringify({ day })] : [])
      Object.assign(req, { method, url: route.path })
      const result = {}
      await route.handler(req, {
        writeHead(code) { result.status = code; return this },
        end(body) { result.body = body === undefined ? undefined : JSON.parse(body) },
      }, { principal: { kind: 'owner' } })
      return result
    }
    try {
      apply(ctx, {
        instanceLabel: 'same name', memoryPath: storeDir(store), workspaceRoot: root,
        preferencePath: join(profileDir(profile), 'PREFERENCE.md'), memoryCardEnabled: false, moodEnabled: false,
        diary: { enabled: true, bindCustomStore: true }, privateContextSessionIds: [session], night: { enabled: false },
      })
      return await visit(request, calls)
    } finally {
      while (disposers.length) disposers.pop()()
    }
  }

  const history = {}
  for (const name of peers) {
    await withProfile(name, name, async (request, calls) => {
      const status = await request('status')
      assert.equal(status.status, 200)
      assert.equal(status.body.diaryStatus, 'ready')
      assert.equal(status.body.diary, 0)
      withDb(join(storeDir(name), 'memory.db'), db => {
        const source = db.prepare('INSERT INTO entries(space,u,a,t) VALUES(?,?,?,?)')
          .run('default', 'FIXTURE_SOURCE_' + name, '', +new Date(day + 'T12:00:00'))
        db.prepare('INSERT INTO diary_entry_source VALUES(?,?)').run(source.lastInsertRowid, session)
      }, false)
      const written = await request('diary', 'POST')
      assert.deepEqual(written, { status: 200, body: { day, written: true, text: 'FIXTURE_DIARY_' + name } })
      assert.deepEqual(calls, { prepared: 1, streamed: 1 })
      history[name] = await request('diary')
      assert.equal(history[name].status, 200)
      assert.equal(history[name].body.total, 1)
      assert.equal(history[name].body.items[0].text, 'FIXTURE_DIARY_' + name)
    })
  }
  const ids = peers.map(instanceId), before = peers.map(digest)
  assert.notEqual(ids[0], ids[1])
  await withProfile('b', 'a', async (request, calls) => {
    const status = await request('status')
    assert.equal(status.status, 200)
    assert.equal(status.body.diaryStatus, 'store-owner-unverified')
    assert.ok(!Object.hasOwn(status.body, 'diary') && !Object.hasOwn(status.body.stats, 'diary'))
    assert.ok(!/FIXTURE_(?:SOURCE|DIARY)_[ab]/.test(JSON.stringify(status.body)), 'unexpected diary or source text')
    for (const method of ['GET', 'POST']) {
      assert.deepEqual(await request('diary', method), { status: 403, body: undefined })
    }
    assert.deepEqual(calls, { prepared: 0, streamed: 0 })
  })
  assert.deepEqual(peers.map(instanceId), ids)
  assert.deepEqual(peers.map(digest), before)
  await withProfile('b', 'b', async (request, calls) => {
    const status = await request('status')
    assert.equal(status.status, 200)
    assert.equal(status.body.diaryStatus, 'ready')
    assert.equal(status.body.diary, 1)
    assert.equal(status.body.stats.diary, 1)
    assert.deepEqual(await request('diary'), history.b)
    assert.deepEqual(calls, { prepared: 0, streamed: 0 })
  })
  assert.deepEqual(peers.map(instanceId), ids)
  assert.deepEqual(peers.map(digest), before)
})

function outputFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'whale-export-output-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'memory.db')
  const db = new DatabaseSync(source)
  try {
    db.exec(`CREATE TABLE facts(id,f);
      CREATE TABLE diary(day,text);
      CREATE TABLE scenes(topic,body,n,updated);
      CREATE TABLE entries(id,u,a,t,w,emo,hot,space);
      CREATE TABLE stats(k,v);
      CREATE TABLE meta(k,v);
      INSERT INTO facts VALUES(1,'fixture fact');`)
  } finally { db.close() }
  const original = createHash('sha256').update(readFileSync(source)).digest('hex')
  const out = join(root, 'out')
  const run = () => spawnSync(process.execPath, [
    fileURLToPath(new URL('../scripts/export-memory.mjs', import.meta.url)), '--db', source, '--out', out,
  ], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } })
  return { source, original, out, run }
}

for (const name of ['memory.json', 'memory.md']) {
  for (const kind of ['directory', 'hardlink', 'symlink']) {
    test(`export refuses ${kind} at ${name} before either output is written`, { skip: kind === 'symlink' && process.platform === 'win32' ? 'Windows symbolic link privilege not assumed' : false }, t => {
      const { source, original, out, run } = outputFixture(t)
      mkdirSync(out)
      const other = name === 'memory.json' ? 'memory.md' : 'memory.json'
      writeFileSync(join(out, other), 'prior snapshot')
      const target = join(out, name)
      if (kind === 'directory') mkdirSync(target)
      else if (kind === 'hardlink') linkSync(source, target)
      else symlinkSync(source, target, 'file')
      const result = run()
      assert.equal(createHash('sha256').update(readFileSync(source)).digest('hex'), original, 'source bytes unchanged')
      assert.equal(readFileSync(join(out, other), 'utf8'), 'prior snapshot', 'other output untouched')
      assert.equal(result.status, 2, result.stderr)
      assert.equal(result.stdout, '')
      assert.deepEqual(JSON.parse(result.stderr), { ok: false, reason: 'unsafe-output-entry', file: name })
      const entry = lstatSync(target)
      if (kind === 'directory') assert.ok(entry.isDirectory())
      if (kind === 'hardlink') assert.ok(entry.isFile() && entry.nlink >= 2)
      if (kind === 'symlink') assert.ok(entry.isSymbolicLink())
    })
  }
}

test('export creates fresh ordinary files and can overwrite both regular snapshots', t => {
  const { source, original, out, run } = outputFixture(t)
  for (let i = 0; i < 2; ++i) {
    if (i) {
      writeFileSync(join(out, 'memory.json'), 'prior JSON')
      writeFileSync(join(out, 'memory.md'), 'prior Markdown')
    }
    const result = run()
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).ok, true)
    assert.deepEqual(JSON.parse(readFileSync(join(out, 'memory.json'), 'utf8')).facts, ['fixture fact'])
    assert.match(readFileSync(join(out, 'memory.md'), 'utf8'), /fixture fact/)
    assert.equal(createHash('sha256').update(readFileSync(source)).digest('hex'), original)
  }
})
